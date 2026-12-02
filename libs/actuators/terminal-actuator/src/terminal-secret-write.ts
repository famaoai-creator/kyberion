/**
 * Sealed PTY write (PTY-02).
 *
 * The plaintext reaches the PTY only through a secret side-channel entry
 * (`secret_channel_id`, take-once) or a sealed-material handle
 * (`secret_handle_id`, opened inside `withSealedMaterial`). The value never
 * appears in params, the return value, the poll output path, logs, or audit —
 * only the channel/handle id and the target session do.
 */
import { auditChain } from '@agent/core/governance/audit-chain';
import { withSealedMaterial } from '@agent/core/secret/sealed-material';
import { takeSecretSideChannel } from '@agent/core/secret/secret-side-channel';
import { encodeTerminalInput } from '@agent/core/shell/terminal-keys';
import { TERMINAL_SECRET_CHANNEL_PURPOSE } from './terminal-secret-prompt.js';

/** `scope.target` a sealed-material handle must carry to be accepted by a PTY write. */
export const TERMINAL_SEALED_MATERIAL_TARGET = 'terminal-pty';

export interface SealedPtyWriteParams {
  sessionId: string;
  secret_channel_id?: string;
  secret_handle_id?: string;
  /** Press Enter after the value (default true). */
  submit?: boolean;
}

export interface SealedPtyWriteDeps {
  /** True while the session exists and is running — checked BEFORE the secret is consumed. */
  isWritable: (sessionId: string) => boolean;
  write: (sessionId: string, data: string) => boolean;
  /**
   * Bytes that submit a line for this session. A native PTY translates CR to
   * newline itself; a pipe fallback does not and needs LF. Defaults to Enter.
   */
  submitSequence?: (sessionId: string) => string;
  audit?: (entry: { operation: string; result: 'completed' | 'failed'; reason?: string }) => void;
  now?: Date;
}

export interface SealedPtyWriteResult {
  success: boolean;
  status?: 'failed';
  error?: string;
  /** Never the value: which sealed source supplied it. */
  secret_source: { kind: 'side_channel' | 'sealed_handle'; id: string };
  sealed: true;
}

export function hasSealedPtyWriteSource(params: {
  secret_channel_id?: string;
  secret_handle_id?: string;
}): boolean {
  return Boolean(params.secret_channel_id || params.secret_handle_id);
}

function defaultAudit(entry: {
  operation: string;
  result: 'completed' | 'failed';
  reason?: string;
}) {
  auditChain.record({
    agentId: 'terminal-actuator',
    action: 'terminal.secret_write',
    operation: entry.operation,
    result: entry.result,
    ...(entry.reason ? { reason: entry.reason } : {}),
  });
}

/** Strip anything value-shaped from an error before it is reported or audited. */
function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Our own error tags carry ids only; keep the first line, drop the rest.
  return message.split('\n')[0].slice(0, 200);
}

export function writeSealedToPty(
  params: SealedPtyWriteParams,
  deps: SealedPtyWriteDeps
): SealedPtyWriteResult {
  if (params.secret_channel_id && params.secret_handle_id) {
    throw new Error('[TERMINAL_SECRET_WRITE] pass secret_channel_id or secret_handle_id, not both');
  }
  const source: SealedPtyWriteResult['secret_source'] = params.secret_channel_id
    ? { kind: 'side_channel', id: params.secret_channel_id }
    : { kind: 'sealed_handle', id: String(params.secret_handle_id) };
  const audit = deps.audit ?? defaultAudit;
  const operation = `session=${params.sessionId} source=${source.kind}:${source.id}`;
  const fail = (error: string): SealedPtyWriteResult => {
    audit({ operation, result: 'failed', reason: error });
    return { success: false, status: 'failed', error, secret_source: source, sealed: true };
  };

  // Do not burn a take-once secret on a session that cannot receive it.
  if (!deps.isWritable(params.sessionId)) {
    return fail(
      `Terminal session ${params.sessionId} is missing or exited; spawn a new terminal before writing.`
    );
  }

  const enter =
    params.submit === false
      ? ''
      : (deps.submitSequence?.(params.sessionId) ?? encodeTerminalInput(['Enter']));
  let delivered = false;
  try {
    if (source.kind === 'side_channel') {
      const value = takeSecretSideChannel(
        source.id,
        TERMINAL_SECRET_CHANNEL_PURPOSE,
        deps.now ?? new Date()
      );
      delivered = deps.write(params.sessionId, `${value}${enter}`);
    } else {
      delivered = withSealedMaterial(
        source.id,
        { target: TERMINAL_SEALED_MATERIAL_TARGET },
        (value) => deps.write(params.sessionId, `${value}${enter}`),
        deps.now ?? new Date()
      );
    }
  } catch (error) {
    return fail(safeReason(error));
  }
  if (!delivered) {
    return fail(
      `Terminal session ${params.sessionId} stopped accepting input before the sealed value was written.`
    );
  }
  audit({ operation, result: 'completed' });
  return { success: true, secret_source: source, sealed: true };
}
