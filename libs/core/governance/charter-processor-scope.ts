/**
 * Whether the organization charter in force for a tenant admits one
 * inference processor (a model provider) for a payload of the tenant's
 * material. Shared by the reasoning-send gate (reasoning-egress-scope.ts)
 * and prompt-time recall into direct host sessions (host-session-recall.ts),
 * so both decide with one rule.
 *
 * A charter whose `information_flow` declares no `processor_ids` keeps the
 * plain provider-egress rules: the processor restriction applies only once
 * processors are explicitly scoped, and it cannot be inferred from an
 * attestation. Errors (for example two charters in force) propagate: callers
 * fail closed on them.
 */
import { findActiveCharter, loadCharterUsage } from './accountability-charter-registry.js';
import {
  evaluateInformationFlow,
  type Charter,
  type InformationCategory,
} from './accountability-charter.js';

export interface CharterProcessorScopeInput {
  tenant_slug: string;
  /** Provider id of the processor; undefined when the caller could not map it. */
  processor_id?: string;
  purpose: string;
  categories: readonly InformationCategory[];
  /** Missing attachment facts must not become an attachment-free request: pass -1. */
  attachment_count: number;
  /** Test seam: hermetic charter root. */
  rootDir?: string;
  now?: Date;
  /**
   * Binds the processor to the caller's transport (the reasoning gate checks
   * the endpoint against the provider descriptor). Returns a denial, if any.
   */
  bindProcessor?: (processorId: string | undefined) => string | undefined;
}

export interface CharterProcessorScopeDecision {
  /** The organization charter in force for the tenant, if any. */
  charter: Charter | null;
  /** Set when a processor-scoped charter does not admit the processor. */
  denial?: string;
}

export function evaluateCharterProcessorScope(
  input: CharterProcessorScopeInput
): CharterProcessorScopeDecision {
  const now = input.now ?? new Date();
  const options = input.rootDir ? { rootDir: input.rootDir } : {};
  const charter = findActiveCharter(
    { kind: 'organization', tenant_slug: input.tenant_slug },
    now,
    options
  );
  const flow = charter?.envelope.information_flow;
  if (!charter || !flow || flow.processor_ids === undefined) return { charter };
  const usage = loadCharterUsage(charter, now, options);
  if (usage.tripwires_hit.length)
    return {
      charter,
      denial: `active charter stop tripwire(s): ${usage.tripwires_hit.join(', ')}`,
    };
  const bound = input.bindProcessor?.(input.processor_id);
  if (bound) return { charter, denial: bound };
  const violations = evaluateInformationFlow(charter.envelope, {
    purpose: input.purpose,
    processor_id: input.processor_id ?? '',
    categories: input.categories.length ? [...input.categories] : ['unknown'],
    attachment_count: input.attachment_count,
  });
  return violations.length ? { charter, denial: violations.join('; ') } : { charter };
}
