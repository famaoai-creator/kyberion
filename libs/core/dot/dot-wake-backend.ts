/**
 * Dot wake backend resolution — decides, once per wake, whether the dot runs a
 * tool loop, a fenced delegated turn, or not at all.
 *
 * Failure modes this exists for (live wake ledger, 2026-10-03):
 *   - a long-lived process that never installed a backend holds the
 *     deterministic stub; a delegated stub turn "succeeds" with `[STUB]` text
 *     and was recorded as delivered — fake success. An unconfigured stub is
 *     now `unavailable` (a real failed wake), never a delivery.
 *   - a failover chain advertises `generateWithTools` from construction even
 *     when no tool-capable candidate can serve now; the loop then dies with
 *     "failed across 0 candidate(s)". `tool` is chosen only when a live tool
 *     candidate exists ({@link backendHasLiveToolCandidate}).
 */

import {
  backendHasLiveToolCandidate,
  getReasoningBackend,
  stubExplicitlyRequested,
  stubReasoningBackend,
} from '../reasoning/reasoning-backend.js';
import type { ReasoningBackend } from '../reasoning/reasoning-backend-contracts.js';
import { isReasoningRole } from '../reasoning/reasoning-route-resolver.js';
import type { DotCharter } from './dot-charter.js';
import {
  ADVISORY_PERMISSION_PROFILES,
  advisoryCandidateIdentifiers,
  anyCandidateAdmitsAdvisoryProfile,
  isAdvisoryDenialError,
} from '../provider/provider-permission-profiles.js';
import { resolveSandboxPolicy, withSandboxPolicy } from '../shell/sandbox-policy.js';

export type DotWakeBackend = Pick<
  ReasoningBackend,
  'generateWithTools' | 'delegateTask' | 'delegateTaskHandle'
> & { name?: string };

export type DotWakeBackendResolution =
  | { mode: 'tool'; backend: DotWakeBackend }
  | { mode: 'fence'; backend: DotWakeBackend }
  | { mode: 'unavailable'; reason: string };

export const DOT_WAKE_BACKEND_UNAVAILABLE =
  'no real reasoning backend in this process — next: run `pnpm reasoning:setup` (the supervisor re-selects backends every 30 min)';

/**
 * True for the process-default deterministic stub, unless the stub was asked
 * for (`KYBERION_REASONING_BACKEND=stub`) or the caller injected the backend
 * (tests, explicit hosts).
 */
export function dotBackendIsUnconfiguredStub(
  backend: DotWakeBackend,
  options: { injected?: boolean } = {}
): boolean {
  if (options.injected) return false;
  if (stubExplicitlyRequested()) return false;
  return backend === stubReasoningBackend || backend.name === 'stub';
}

export interface ResolveDotWakeBackendOptions {
  /** The backend was injected by the caller (tests / explicit host) — the stub guard does not apply. */
  injected?: boolean;
  /** Role whose chain answers the live-tool question; defaults to the charter authority role. */
  role?: string;
  /**
   * Looks up a backend by name for `charter.runtime.reasoning_backend`. When it
   * returns one, that backend is preferred over `backend`; absent or
   * unresolvable, the process backend is used.
   */
  backendFor?: (name: string) => DotWakeBackend | undefined;
}

/**
 * The reasoning role a Dot wake routes on. The charter's authority role is an
 * authorization identity (e.g. `organization_operator`); it doubles as the
 * reasoning role only when the route policy defines a role of that name, and
 * otherwise the wake routes on `default` instead of failing with
 * `Unknown reasoning role`.
 */
export function dotReasoningRole(charter: DotCharter): string {
  const authorityRole = charter.authority.authority_role;
  return isReasoningRole(authorityRole) ? authorityRole : 'default';
}

export function resolveDotWakeBackend(
  charter: DotCharter,
  backend?: DotWakeBackend,
  options: ResolveDotWakeBackendOptions = {}
): DotWakeBackendResolution {
  const preferredName = charter.runtime.reasoning_backend;
  const preferred = preferredName ? options.backendFor?.(preferredName) : undefined;
  const chosen: DotWakeBackend = preferred ?? backend ?? getReasoningBackend();
  if (dotBackendIsUnconfiguredStub(chosen, { injected: options.injected })) {
    return { mode: 'unavailable', reason: DOT_WAKE_BACKEND_UNAVAILABLE };
  }
  const role = options.role ?? dotReasoningRole(charter);
  if (chosen.generateWithTools && backendHasLiveToolCandidate(chosen, role)) {
    return { mode: 'tool', backend: chosen };
  }
  return { mode: 'fence', backend: chosen };
}

/**
 * Errors from a tool loop that never got a tool-capable provider: the wake can
 * still be served by a fenced delegated turn inside the same wake.
 */
export function isDotToolBackendUnavailableError(message: string): boolean {
  return /lacks generateWithTools|failed across 0 candidate|has no tool-capable backend/.test(
    message
  );
}

export async function runDelegatedWake(
  charter: DotCharter,
  backend: DotWakeBackend,
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const role = dotReasoningRole(charter);
  const identifiers = advisoryCandidateIdentifiers(backend);
  const deadline = Date.now() + timeoutMs;
  const budgetError = () => new Error(`delegated wake exceeded wall_clock budget ${timeoutMs}ms`);
  let lastError: unknown;
  // Keep the upstream advisory fallback, bounded by one deadline and the caller's lease.
  for (const profile of ADVISORY_PERMISSION_PROFILES) {
    signal?.throwIfAborted();
    if (identifiers.length && !anyCandidateAdmitsAdvisoryProfile(identifiers, profile)) {
      lastError = new Error(
        `[ADVISORY_BACKEND_DENIED] no failover candidate can project advisory profile "${profile}": ${identifiers.join(', ')}`
      );
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw budgetError();
    try {
      return await withSandboxPolicy(
        resolveSandboxPolicy({ mode: 'read-only', networkAccess: true }),
        async () => {
          signal?.throwIfAborted();
          const controller = new AbortController();
          const options = { advisory: true, profile, role, signal: controller.signal } as const;
          const handle = backend.delegateTaskHandle?.(prompt, undefined, options);
          const abort = (reason: Error) => {
            controller.abort(reason);
            if (handle) void handle.cancel(reason.message).catch(() => {});
          };
          const onAbort = () => abort(
            signal?.reason instanceof Error ? signal.reason : new Error('delegated wake cancelled')
          );
          const interrupted = new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener(
              'abort', () => reject(controller.signal.reason), { once: true }
            );
          });
          const timer = setTimeout(() => abort(budgetError()), remaining);
          timer.unref?.();
          try {
            signal?.addEventListener('abort', onAbort, { once: true });
            if (signal?.aborted) onAbort();
            return await Promise.race([
              interrupted,
              handle?.join() ?? (controller.signal.aborted
                ? interrupted
                : backend.delegateTask(prompt, undefined, options)),
            ]);
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
          }
        }
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (!isAdvisoryDenialError(error)) throw error;
      lastError = error;
    }
  }
  throw (
    lastError ??
    new Error('[ADVISORY_BACKEND_DENIED] no advisory permission profile could be attempted')
  );
}
