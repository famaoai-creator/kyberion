/** Explicit standalone VCS host: request human decisions without asserting presence.
 * PR mutations run through the governed vcs-host seam (gh-cli by default,
 * github-rest where gh is absent); push stays on the git vcs-backend. */
import { pathResolver } from '../path-resolver.js';
import { gitPush, type VcsCommandResult, type VcsCommandRunner } from './git.js';
import {
  vcsHostOptionsForRunner,
  vcsHostPrCreate,
  vcsHostPrMerge,
  type VcsHostPrCreateParams,
  type VcsHostPrMergeParams,
} from './vcs-host-verbs.js';
import { computeApprovalPayloadHash } from '../governance/approval-presentation.js';
import {
  ExternalOperationApprovalRequired,
  hasExternalOperationAuthority,
  withExternalOperationAuthority,
  withExplicitExternalApprovalRequest,
} from '../governance/external-operation.js';
import { withInstalledOnboardingAuthority } from '../organization/onboarding-authority-runtime.js';
import { withRuntimeExternalOperationAuthority } from '../governance/external-operation-runtime.js';
import { currentScopeEnvelope } from '../scope-envelope.js';
import { resolveScopeContext } from '../scope-context.js';
import { writeScopedArtifact } from '../workforce/artifact-store.js';
import {
  withPrPublicationRuntime,
  withPrPublicationStoreAccess,
} from '../governance/pr-publication-runtime.js';

/** Provider selection stays with the approval host (it injects the runner-backed provider). */
type HostMutationParams<T> = Omit<T, 'provider' | 'hostProvider' | 'git'>;
export type PrPublicationParams = HostMutationParams<VcsHostPrCreateParams>;

export type VcsHostMutation =
  | { operation: 'pr_create'; params: PrPublicationParams }
  | { operation: 'pr_merge'; params: HostMutationParams<VcsHostPrMergeParams> }
  | {
      operation: 'push';
      params: { cwd: string; remote?: string; ref?: string; setUpstream?: boolean };
    };

export function vcsHostOperationId(
  operation: VcsHostMutation['operation']
): 'vcs:pr_create' | 'vcs:pr_merge' | 'vcs:push' {
  return `vcs:${operation}`;
}

/**
 * Lifetime of a host-mutation approval request. The invocation key below is a
 * payload hash, not a resumable pipeline run, so nothing resumes an abandoned
 * request: it lapses after a day (as pipeline approvals do) and a rerun opens
 * a fresh one.
 */
export const VCS_HOST_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Runtime authority a CLI step asks the host to install around the mutation
 * (step identity + bounded approval lifetime; the run id is the invocation
 * key). It is installed by whichever process runs the mutation — the
 * governance-root host for a linked worktree — so the installed onboarding
 * identity and charter are read from the same installation root. Trusted CLI
 * provenance only; never populate from an action parameter.
 */
export interface VcsHostRuntimeAuthority {
  stepId: string;
  approvalTtlMs?: number;
}

/**
 * Approval lifetime a CLI step may ask for: (0, VCS_HOST_APPROVAL_TTL_MS].
 * Anything else (absent, non-integer, zero, negative, longer) resolves to the
 * default day, so a malformed value can never yield an unbounded or longer-lived
 * human decision. The governance-root child applies the same rule.
 */
export function boundedVcsHostApprovalTtlMs(value: unknown): number {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= VCS_HOST_APPROVAL_TTL_MS
    ? value
    : VCS_HOST_APPROVAL_TTL_MS;
}

export interface VcsHostApprovalOptions {
  authority?: 'standalone' | 'existing_only';
  runtimeAuthority?: VcsHostRuntimeAuthority;
}

/** Host intent key. The resolved typed effect is additionally bound at admission. */
export function vcsHostInvocationId(mutation: VcsHostMutation): string {
  const { cwd: _cwd, ...params } = mutation.params;
  const {
    env: _env,
    bodyFile: _bodyFile,
    ...withoutCredentials
  } = params as typeof params & { env?: unknown; bodyFile?: string };
  return computeApprovalPayloadHash({ operation: mutation.operation, params: withoutCredentials });
}

export async function runVcsMutationWithApproval(
  mutation: VcsHostMutation,
  invocationId: string,
  print: (value: unknown) => void,
  runner?: VcsCommandRunner,
  options: VcsHostApprovalOptions = {}
): Promise<VcsCommandResult> {
  const operationId = vcsHostOperationId(mutation.operation);
  const label = mutation.operation === 'pr_create' ? '[pr:publish]' : `[vcs:${mutation.operation}]`;
  const scope = currentScopeEnvelope()?.identity ?? resolveScopeContext();
  const standingScope = scope.tenant_slug
    ? { kind: 'organization' as const, tenant_slug: scope.tenant_slug }
    : { kind: 'person' as const };
  let review: ReturnType<typeof writeScopedArtifact> | undefined;
  const execute = async (): Promise<VcsCommandResult> => {
    if (mutation.operation === 'push')
      return runner
        ? gitPush(mutation.params.cwd, mutation.params, runner)
        : gitPush(mutation.params.cwd, mutation.params);
    const host = vcsHostOptionsForRunner(
      {
        cwd: mutation.params.cwd,
        env: mutation.params.env,
        timeoutMs: mutation.params.timeoutMs,
      },
      runner
    );
    // The seam returns typed receipts; keep the established command envelope
    // (gh printed the PR URL on stdout) for existing callers.
    if (mutation.operation === 'pr_create') {
      const { cwd: _cwd, env: _env, timeoutMs: _timeout, ...params } = mutation.params;
      const created = await vcsHostPrCreate({ ...params, ...host });
      return { stdout: created.url, stderr: '', status: 0 };
    }
    const { cwd: _cwd, env: _env, timeoutMs: _timeout, ...params } = mutation.params;
    await vcsHostPrMerge({ ...params, ...host });
    return { stdout: '', stderr: '', status: 0 };
  };
  const withHostAuthority = (): Promise<VcsCommandResult> => {
    if (options.authority === 'existing_only') return execute();
    return withInstalledOnboardingAuthority(
      invocationId,
      () => {
        if (hasExternalOperationAuthority()) return execute();
        return withExternalOperationAuthority(
          (facts) => ({
            agentId: 'vcs-publication-cli',
            invocationId: computeApprovalPayloadHash({
              invocationId,
              operation: facts.operationId,
              effect: facts.effect,
              scope,
            }),
            hasHuman: false,
            ...(scope.tenant_slug ? { tenantSlug: scope.tenant_slug } : {}),
            standingScope,
          }),
          execute
        );
      },
      { bindEffectIdentity: true }
    );
  };
  const runtime = options.runtimeAuthority;
  const withStepAuthority = <T>(dispatch: () => T): T =>
    runtime
      ? withRuntimeExternalOperationAuthority(
          {
            stepId: runtime.stepId,
            runId: invocationId,
            approvalTtlMs: boundedVcsHostApprovalTtlMs(runtime.approvalTtlMs),
          },
          dispatch
        )
      : dispatch();
  try {
    return await withStepAuthority(() =>
      withPrPublicationRuntime(
        standingScope,
        invocationId,
        () =>
          withExplicitExternalApprovalRequest(
            {
              operationId,
              requestScope: scope,
              reviewArtifacts: (effect) => {
                const floor = scope.tenant_slug
                  ? `confidential/${scope.tenant_slug}`
                  : 'personal/shared';
                const family =
                  mutation.operation === 'pr_create' ? 'pr-publication' : 'vcs-publication';
                const name = `${family}/${invocationId}/${computeApprovalPayloadHash(effect)}.json`;
                const root = `active/shared/artifacts/${floor}`;
                const paths = [`${root}/evidence/${name}`, `${root}/artifacts-index.jsonl`];
                review = writeScopedArtifact(
                  {
                    scope: { tenant: scope.tenant_slug ?? 'shared' },
                    tier: scope.tenant_slug ? 'confidential' : 'personal',
                    artifact_class: 'evidence',
                    create_only: true,
                    reuse_identical: true,
                    name,
                    content: effect,
                  },
                  (write) => withPrPublicationStoreAccess('review-write', paths, paths, write)
                );
                return [review.repo_relative_path];
              },
            },
            withHostAuthority
          ),
        operationId
      )
    );
  } catch (error) {
    if (error instanceof ExternalOperationApprovalRequired && error.approval.requestId) {
      const rerun =
        mutation.operation === 'pr_create'
          ? 'pr create'
          : mutation.operation === 'pr_merge'
            ? 'pr merge'
            : mutation.operation;
      if (error.approval.requestStatus === 'rejected') {
        // A veto/denial is sticky for this exact payload — the record matches
        // until it expires. A changed payload announces a new request.
        print(`${label} Publication was denied: ${error.approval.requestId}`);
        print(
          `${label} The same ${rerun} payload stays blocked; a changed payload opens a new bounded request.`
        );
      } else if (error.approval.requestStatus === 'veto_window') {
        // HOTL notify tier: the request proceeds once its veto window elapses —
        // it is bounded-pending, not a blocking human gate. An operator may
        // approve to skip the wait or deny to veto the publication.
        print(`${label} Veto window open (bounded wait): ${error.approval.requestId}`);
        if (review) print(`${label} Review full publication: ${review.absolute_path}`);
        print(`${label} ${error.approval.message}`);
        print(
          `${label} Proceed now: pnpm kyberion approvals --approve ${error.approval.requestId} — veto: pnpm kyberion approvals --deny ${error.approval.requestId}. Once the notification is delivered, silence consents when the window elapses; rerun the same ${rerun} command then.`
        );
      } else {
        print(`${label} Human decision required: ${error.approval.requestId}`);
        if (review) print(`${label} Review full publication: ${review.absolute_path}`);
        print(`${label} ${error.approval.message}`);
        print(
          `${label} In a human terminal at ${pathResolver.rootDir()}: pnpm kyberion approvals --approve ${error.approval.requestId}`
        );
        print(
          `${label} After approval, rerun the same ${rerun} command. Changed source or review text requires a new decision.`
        );
      }
    }
    throw error;
  }
}

/** Compatibility entry point used by governed PR publication. */
export function publishWithApproval(
  publication: PrPublicationParams,
  invocationId: string,
  print: (value: unknown) => void,
  runner?: VcsCommandRunner
): Promise<VcsCommandResult> {
  return runVcsMutationWithApproval(
    { operation: 'pr_create', params: publication },
    invocationId,
    print,
    runner
  );
}
