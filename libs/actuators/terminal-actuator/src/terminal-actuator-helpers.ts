import { executeLlmDecideOp } from '@agent/core/semantic-decide';
import { ptyEngine } from '@agent/core/shell/pty-engine';
import { stripAuthorityEnvOverrides } from '@agent/core/authority';
import { encodeTerminalInput } from '@agent/core/shell/terminal-keys';
import { emitComputerSurfacePatch } from '@agent/core/virtual/computer-surface';
import * as pathResolver from '@agent/core/path-resolver';

import { retry, getRetryDefaults } from '@agent/core/async-utils';
import { resolveShellAdapter } from '@agent/core/platform-command-adapters';
import { HUMAN_ACTUATION_STATUS } from '@agent/core/contracts/human-actuation';
import { TerminalSecretPromptTracker } from './terminal-secret-prompt.js';
import { hasSealedPtyWriteSource, writeSealedToPty } from './terminal-secret-write.js';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import { ensureDefaultOpPreflight } from '@agent/core/pipeline/op-preflight-defaults';
import { assertSafeRepositoryPath } from '@agent/core/secure-io';
import { defineActuatorPipelineBase } from '@agent/core/actuator/actuator-sdk';
import * as path from 'node:path';

/**
 * Terminal-Actuator v0.2.0 [PROTOTYPE]
 * Provides virtual terminal sessions via PTY engine with Symbolic Keys and Log Slicing.
 */

const TERMINAL_MANIFEST_PATH = pathResolver.rootResolve(
  'libs/actuators/terminal-actuator/manifest.json'
);
const DEFAULT_TERMINAL_RETRY = getRetryDefaults('terminal-actuator:defaults');

export interface TerminalAction {
  action:
    | 'spawn'
    | 'poll'
    | 'write'
    | 'kill'
    | 'list'
    | 'resize'
    | 'resume'
    | 'llm_decide'
    | 'shell_command';
  params: {
    sessionId?: string;
    threadId?: string;
    persona?: string;
    shell?: string;
    args?: string[];
    cwd?: string;
    cmd?: string;
    text?: string;
    env?: Record<string, string>;
    data?: string;
    keys?: string[];
    /** PTY-02: take-once side-channel entry holding the value to type (never inline). */
    secret_channel_id?: string;
    /** PTY-02: sealed-material handle (SMAT-…) holding the value to type. */
    secret_handle_id?: string;
    /** PTY-02: press Enter after a sealed write (default true). */
    submit?: boolean;
    cols?: number;
    rows?: number;
    offset?: number;
    limit?: number;
    /** AR-07 llm_decide: what to decide about the observation. */
    goal?: string;
    /** AR-07 llm_decide: distilled observation (poll output tail etc.). */
    observation?: string;
    /** AR-07 llm_decide: selection mode — reply must be one of these. */
    options?: string[];
    on_degraded?: 'continue' | 'fail';
    degraded_threshold?: number;
    export_as?: string;
  };
}

export interface TerminalResult {
  status?: string;
  sessionId?: string;
  success?: boolean;
  sessions?: any[];
  messages?: any[];
  exitCode?: number;
  output?: string;
  nextOffset?: number;
  total?: number;
  [key: string]: any;
}

export interface ComputerInteractionAction {
  version: '0.1';
  kind: 'computer_interaction';
  session_id?: string;
  target?: {
    executor?: 'browser' | 'terminal' | 'system';
    terminal_session_id?: string;
  };
  action: {
    type:
      | 'spawn_terminal'
      | 'poll_terminal'
      | 'write_terminal'
      | 'kill_terminal'
      | 'list_terminal_sessions'
      | 'shell_command';
    shell?: string;
    args?: string[];
    cwd?: string;
    thread_id?: string;
    text?: string;
    key?: string;
    secret_channel_id?: string;
    secret_handle_id?: string;
    submit?: boolean;
    /** Ordered key sequence for write_terminal; takes precedence over `key`. */
    keys?: string[];
    timeout_ms?: number;
  };
}

const { buildRetryOptions: buildRetryOptions } = defineActuatorPipelineBase({
  manifestPath: TERMINAL_MANIFEST_PATH,
  retryDefaults: DEFAULT_TERMINAL_RETRY,
  retryFallbackCategories: ['network', 'rate_limit', 'timeout', 'resource_unavailable'],
});

/** PTY-01: sessions currently paused at a password-class prompt (per process). */
const secretPrompts = new TerminalSecretPromptTracker();

/** PTY-03: how much of the live buffer a `resume` peek inspects for a lingering prompt. */
const RESUME_BUFFER_TAIL_CHARS = 2000;

/** Test hook: forget remembered secret-prompt pauses. */
export function resetTerminalSecretPromptsForTests(): void {
  secretPrompts.clear();
}

function resolveTerminalCwd(rootDir: string, cwd: string | undefined): string {
  if (!cwd) return rootDir;
  const resolved = path.resolve(rootDir, cwd);
  if (resolved === rootDir) {
    throw new Error(
      `[RESOURCE_PATH_SCOPE] cwd "${cwd}" resolves to the repository root itself; ` +
        `pass a subdirectory (e.g. active/shared/tmp/<job>) as cwd instead.`
    );
  }
  return assertSafeRepositoryPath(resolved, {
    allowMissingLeaf: true,
  });
}

export async function handleAction(input: TerminalAction): Promise<TerminalResult> {
  if ((input as any).kind === 'computer_interaction') {
    return await handleComputerInteraction(input as unknown as ComputerInteractionAction);
  }
  ensureDefaultOpPreflight();
  const preflight = await runOpPreflight({
    op: `terminal:${input.action}`,
    params: input.params || {},
    source: 'actuator',
  });
  if (preflight.decision !== 'allow') {
    throw new Error(
      `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || `Operation terminal:${input.action} was not admitted.`}`
    );
  }
  const action = input.action;
  const params = preflight.input as TerminalAction['params'];
  const rootDir = pathResolver.rootDir();

  const handlers: Record<string, () => Promise<any>> = {
    spawn: async () => {
      const shell = params.shell || resolveShellAdapter().shell;
      const args = params.args || [];
      const cwd = resolveTerminalCwd(rootDir, params.cwd);
      // Caller-supplied env may not set execution authority (SYSTEM_ROLE, delegated role, …).
      // The PTY is driven by an agent: mark it so nothing inside it (e.g. a
      // pipeline run's Run Principal) mistakes the agent's TTY for a human.
      const env = {
        ...(stripAuthorityEnvOverrides(params.env) as Record<string, string>),
        KYBERION_RUN_ORIGIN: 'agent',
      };
      const sessionId = ptyEngine.spawn(shell, args, cwd, env, params.threadId);
      // Sessions are in-process PTY state: a one-shot call ends the process and
      // the session with it, so a separate invocation can never poll this id.
      // Report that honestly — 'created' is true, persistence is not.
      return {
        status: 'created',
        sessionId,
        persistent: false,
        session_scope: 'process',
        note: "PTY sessions live only inside this invocation; a separate spawn/poll call cannot reach this session. For a session that survives across calls, run spawn/poll/write as steps inside one pipeline envelope, or use the daemon-backed client ('pnpm terminal spawn ...' auto-starts the resident daemon).",
      };
    },

    poll: async () => {
      if (!params.sessionId) throw new Error('sessionId is required for poll action');
      if (!ptyEngine.get(params.sessionId)) {
        return {
          status: 'failed',
          error: `Terminal session ${params.sessionId} does not exist; list sessions or spawn a new terminal.`,
        };
      }
      const result = await retry(
        async () => ptyEngine.poll(params.sessionId, params.offset, params.limit),
        buildRetryOptions()
      );
      let messages: any[] = [];
      if (params.threadId && params.persona) {
        messages = ptyEngine.popMessages(params.threadId, params.persona);
      }
      const session = ptyEngine.get(params.sessionId);
      const sessionStatus = session?.status || 'unknown';
      // PTY-01: a password-class prompt is a human gate, not a failure. The
      // session stays alive; the poll reports the pause until it is answered.
      const secretPause = secretPrompts.observe(params.sessionId, result.output ?? '', {
        sessionRunning: sessionStatus === 'running',
      });
      if (secretPause) {
        return {
          ...result,
          status: secretPause.status,
          pause_kind: secretPause.pause_kind,
          pause: secretPause.pause,
          prompt: secretPause.prompt,
          session_status: sessionStatus,
          messages,
          exitCode: session?.exitCode,
        };
      }
      return {
        status: sessionStatus,
        ...result,
        messages,
        exitCode: session?.exitCode,
      };
    },

    resume: async () => {
      // PTY-03: explicit resume of a secret_prompt pause. Verifies the prompt
      // is gone (observation or live buffer tail) before clearing; otherwise
      // the pause stays and the caller is told why.
      if (!params.sessionId) throw new Error('sessionId is required for resume action');
      const session = ptyEngine.get(params.sessionId);
      if (!session) {
        return {
          status: 'failed',
          error: `Terminal session ${params.sessionId} does not exist; list sessions or spawn a new terminal.`,
        };
      }
      const peek =
        params.observation === undefined
          ? ptyEngine.poll(params.sessionId, 0).output.slice(-RESUME_BUFFER_TAIL_CHARS)
          : undefined;
      const outcome = secretPrompts.resume(params.sessionId, {
        observation: params.observation,
        bufferTail: peek,
        sessionRunning: session.status === 'running',
      });
      if (outcome.resumed || !outcome.was_paused) {
        return {
          status: session.status === 'running' ? 'running' : session.status,
          resumed: outcome.resumed,
          reason: outcome.reason,
          ...(outcome.source ? { source: outcome.source } : {}),
          session_status: session.status,
        };
      }
      return {
        status: HUMAN_ACTUATION_STATUS,
        pause_kind: 'secret_prompt',
        resumed: false,
        reason: outcome.reason,
        source: outcome.source,
        pause: outcome.pause?.pause,
        prompt: outcome.pause?.prompt,
        session_status: session.status,
        hint:
          outcome.reason === 'no_evidence'
            ? 'No new output to verify; re-run with --observation "<what the terminal shows now>" or answer the prompt via a sealed write.'
            : 'The terminal still shows a password-class prompt; answer it (pnpm terminal secret-stage → write) before resuming.',
      };
    },

    llm_decide: async () => {
      // AR-07 rollout: one in-loop decision about a distilled terminal
      // observation. The terminal actuator is action-based (no pipeline ctx),
      // so the caller passes the observation explicitly — poll first, decide
      // on the output tail. Selection over generation; a null decision is
      // reported as degraded, never thrown (unless on_degraded: 'fail').
      if (params.observation == null) {
        throw new Error('llm_decide requires params.observation (poll the session first)');
      }
      const decided = await executeLlmDecideOp({
        params,
        ctx: {},
        resolve: (value) => value,
        defaultFromKey: 'observation',
      });
      const exportAs = String(params.export_as || 'llm_decision');
      return {
        status: decided[exportAs] ? 'ok' : 'degraded',
        decision: decided[exportAs],
        degraded_reason: decided[`${exportAs}_degraded`],
      };
    },

    shell_command: async () =>
      handleComputerInteraction({
        version: '0.1',
        kind: 'computer_interaction',
        action: {
          type: 'shell_command',
          text: params.text || params.cmd,
          shell: params.shell,
          cwd: params.cwd,
          thread_id: params.threadId,
        },
      }),

    write: async () => {
      if (!params.sessionId) throw new Error('sessionId is required for write action');

      // PTY-02: sealed write — the value rides a take-once side-channel or a
      // sealed handle, never params/data/keys, and is absent from the result.
      if (hasSealedPtyWriteSource(params)) {
        if (params.data !== undefined || params.keys) {
          throw new Error(
            'sealed write (secret_channel_id/secret_handle_id) cannot be combined with data or keys'
          );
        }
        const sessionId = params.sessionId;
        const sealed = writeSealedToPty(
          {
            sessionId,
            secret_channel_id: params.secret_channel_id,
            secret_handle_id: params.secret_handle_id,
            submit: params.submit,
          },
          {
            isWritable: (id) => ptyEngine.get(id)?.status === 'running',
            write: (id, data) => ptyEngine.write(id, data),
            // Pipe-fallback sessions have no tty line discipline: CR would never submit.
            submitSequence: (id) =>
              ptyEngine.get(id)?.adapter?.supportsResize === false ? '\n' : '\r',
          }
        );
        if (sealed.success) secretPrompts.resolve(sessionId);
        return sealed;
      }

      let dataToWrite = '';
      if (params.keys) {
        dataToWrite = encodeTerminalInput(params.keys);
      } else if (params.data !== undefined) {
        dataToWrite = params.data;
      } else {
        throw new Error('data or keys is required for write action');
      }

      const success = ptyEngine.write(params.sessionId, dataToWrite);
      return success
        ? { success }
        : {
            success,
            status: 'failed',
            error: `Terminal session ${params.sessionId} is missing or exited; spawn a new terminal before writing.`,
          };
    },

    resize: async () => {
      if (!params.sessionId) throw new Error('sessionId is required for resize action');
      if (params.cols === undefined || params.rows === undefined) {
        throw new Error('cols and rows are required for resize action');
      }
      const success = ptyEngine.resize(params.sessionId, params.cols, params.rows);
      const session = ptyEngine.get(params.sessionId);
      return success
        ? { success }
        : {
            success,
            status: 'failed',
            error:
              session?.status === 'running' && session.adapter.supportsResize === false
                ? `Terminal session ${params.sessionId} uses a pipe fallback that cannot resize; use a native PTY environment for terminal dimensions.`
                : `Terminal session ${params.sessionId} is missing or exited; spawn a new terminal before resizing.`,
          };
    },

    kill: async () => {
      if (!params.sessionId) throw new Error('sessionId is required for kill action');
      const success = ptyEngine.kill(params.sessionId);
      return success
        ? { success }
        : {
            success,
            status: 'failed',
            error: `Terminal session ${params.sessionId} does not exist; list sessions to select an active terminal.`,
          };
    },

    list: async () => retry(async () => ({ sessions: ptyEngine.list() }), buildRetryOptions()),
  };
  const handler = handlers[action];
  if (!handler) throw new Error(`Unsupported terminal action: ${action}`);
  return handler();
}

async function handleComputerInteraction(
  input: ComputerInteractionAction
): Promise<TerminalResult> {
  const action = input.action;
  const sessionId = input.target?.terminal_session_id || input.session_id;

  const a = action as any;
  const handlers: Record<string, () => Promise<TerminalResult>> = {
    spawn_terminal: async () =>
      handleAction({
        action: 'spawn',
        params: {
          sessionId,
          threadId: a.thread_id,
          shell: a.shell,
          args: a.args,
          cwd: a.cwd,
        },
      } as TerminalAction).then((result) => {
        emitComputerSurfacePatch({
          sessionId: result.sessionId || sessionId || 'terminal-session',
          executor: 'terminal',
          status: String(result.status || 'created'),
          latestAction: action.type,
          detail: a.cwd || a.text || '',
        });
        return result;
      }),
    poll_terminal: async () => {
      if (!sessionId)
        throw new Error('session_id or target.terminal_session_id is required for poll_terminal');
      return handleAction({
        action: 'poll',
        params: {
          sessionId,
          limit: 4000,
        },
      } as TerminalAction).then((result) => {
        emitComputerSurfacePatch({
          sessionId,
          executor: 'terminal',
          status: String(result.status || 'unknown'),
          latestAction: action.type,
          detail: typeof result.output === 'string' ? result.output.slice(0, 160) : '',
        });
        return result;
      });
    },
    write_terminal: async () => {
      if (!sessionId)
        throw new Error('session_id or target.terminal_session_id is required for write_terminal');
      return handleAction({
        action: 'write',
        params: {
          sessionId,
          data: a.text,
          keys: a.keys?.length ? a.keys : a.key ? [a.key] : undefined,
          secret_channel_id: a.secret_channel_id,
          secret_handle_id: a.secret_handle_id,
          submit: a.submit,
        },
      } as TerminalAction).then((result) => {
        emitComputerSurfacePatch({
          sessionId,
          executor: 'terminal',
          status: result.success ? 'running' : 'error',
          latestAction: action.type,
          // Sealed writes must not leak anything value-shaped into the surface patch.
          detail:
            a.secret_channel_id || a.secret_handle_id
              ? '[sealed]'
              : a.text || a.keys?.join(' ') || a.key || '',
        });
        return result;
      });
    },
    kill_terminal: async () => {
      if (!sessionId)
        throw new Error('session_id or target.terminal_session_id is required for kill_terminal');
      return handleAction({
        action: 'kill',
        params: {
          sessionId,
        },
      } as TerminalAction).then((result) => {
        emitComputerSurfacePatch({
          sessionId,
          executor: 'terminal',
          status: result.success ? 'killed' : 'unknown',
          latestAction: action.type,
        });
        return result;
      });
    },
    list_terminal_sessions: async () =>
      retry(
        async () => ({
          status: 'listed',
          sessions: ptyEngine.list().map((id) => {
            const session = ptyEngine.get(id);
            return {
              sessionId: id,
              status: session?.status || 'unknown',
              exitCode: session?.exitCode,
              pid: session?.adapter.pid,
            };
          }),
        }),
        buildRetryOptions()
      ),
    shell_command: async () => {
      const shellAdapter = resolveShellAdapter();
      const shell = a.shell || shellAdapter.shell;
      const args = a.args && a.args.length > 0 ? a.args : [...shellAdapter.args, a.text || ''];
      return handleAction({
        action: 'spawn',
        params: {
          threadId: a.thread_id,
          shell,
          args,
          cwd: a.cwd,
        },
      } as TerminalAction).then((result) => {
        emitComputerSurfacePatch({
          sessionId: result.sessionId || 'terminal-session',
          executor: 'terminal',
          status: String(result.status || 'created'),
          latestAction: action.type,
          detail: a.text || '',
        });
        return result;
      });
    },
  };
  const handler = handlers[action.type];
  if (!handler) {
    throw new Error(
      `Unsupported computer interaction action for terminal-actuator: ${action.type}`
    );
  }
  return handler();
}
