import { auditChain } from '@agent/core/governance/audit-chain';
import { executionAgentId } from '@agent/core/governance/execution-agent-id';
import {
  assertMemoryPromotionReviewReady,
  reviewMemoryPromotionCandidate,
  reviewMemoryPromotionQueue,
  type MemoryPromotionReview,
} from '@agent/core/knowledge/memory-promotion-review';
import {
  listMemoryPromotionCandidates,
  formatMemoryEvidenceRef,
  MEMORY_APPROVAL_CHANNELS,
  updateMemoryPromotionCandidateStatus,
  type MemoryApprovalChannel,
  type MemoryCandidate,
  type MemoryKnowledgeDomain,
} from '@agent/core/knowledge/memory-promotion-queue';
import type { HumanDecidedBy } from '@agent/core/mission/mission-types';
import {
  promoteMemoryCandidateToKnowledge,
  promotePersonalMemoryCandidates,
} from '@agent/core/knowledge/memory-promotion-workflow';
import {
  isMissionCandidate,
  resolvePromotionTargetRoot,
} from '@agent/core/knowledge/memory-promotion-git';
import { logger } from '@agent/core/core';
import { getRegisteredEnv } from '@agent/core/foundation/env';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import { getOptionValue } from './mission-cli-args.js';
import { ScriptExitError } from '../lib/harness.js';

import {
  requestLearningHumanApproval,
  requestScopedLearningApproval,
} from '@agent/core/knowledge/scoped-learning-approval';
import { isScopedLearningCandidate } from '@agent/core/knowledge/scoped-learning-domain';
import { resolveCliApprovalRequester } from '@agent/core/governance/cli-operator-principal';
import { pathResolver } from '@agent/core/path-resolver';
import { safeLstat, safeReadFile, safeReaddir } from '@agent/core/secure-io';
import * as path from 'node:path';

type Print = (value: unknown) => void;

function registeredEnv(name: string): string | undefined {
  return getRegisteredEnv<string>(name) as string | undefined;
}

function reviewForCli(candidateId: string, tenantSlug?: string): MemoryPromotionReview {
  const reviews = reviewMemoryPromotionCandidate(candidateId).filter((review) =>
    tenantSlug ? review.candidate.scope?.tenant_slug === tenantSlug : true
  );
  if (reviews.length === 0) {
    throw new Error(
      `Memory promotion candidate not found: ${candidateId}${tenantSlug ? ` (tenant=${tenantSlug})` : ''}`
    );
  }
  if (reviews.length > 1) {
    const scopes = reviews
      .map((review) => review.candidate.scope?.tenant_slug || 'legacy/global')
      .join(', ');
    throw new Error(
      `[MEMORY_PROMOTION_AMBIGUOUS] candidate '${candidateId}' exists in multiple scopes: ${scopes}; use --tenant-slug <slug>`
    );
  }
  return reviews[0];
}

export function listMemoryQueue(
  filterStatus?: 'queued' | 'approved' | 'rejected' | 'promoted',
  print: Print = () => undefined
) {
  const rows = reviewMemoryPromotionQueue(filterStatus);
  if (rows.length === 0) {
    logger.info(
      filterStatus
        ? `No memory promotion candidates with status "${filterStatus}".`
        : 'No memory promotion candidates in queue.'
    );
    return;
  }
  const header = `${'CANDIDATE_ID'.padEnd(30)} ${'STATUS'.padEnd(10)} ${'DECISION'.padEnd(17)} ${'BLOCKERS'.padEnd(8)} ${'RECORDS'.padEnd(8)} ${'KIND'.padEnd(18)} ${'TIER'.padEnd(13)} SOURCE`;
  print('');
  print(header);
  print('-'.repeat(header.length + 6));
  for (const review of rows) {
    const candidate = review.candidate;
    print(
      `${review.candidate_id.padEnd(30)} ${candidate.status.padEnd(10)} ${review.review_status.padEnd(17)} ${String(review.blockers.length).padEnd(8)} ${String(review.physical_record_count).padEnd(8)} ${candidate.proposed_memory_kind.padEnd(18)} ${candidate.sensitivity_tier.padEnd(13)} ${candidate.source_ref}`
    );
  }
  // Aging summary so review sweeps can see queue pressure without reading rows.
  const nowMs = Date.now();
  const ageDays = (iso: string | undefined) =>
    iso ? Math.max(0, (nowMs - Date.parse(iso)) / 86_400_000) : undefined;
  const queued = rows.filter((r) => r.candidate.status === 'queued');
  const oldestQueuedDays = Math.max(0, ...queued.map((r) => ageDays(r.candidate.queued_at) ?? 0));
  const blocked = rows.filter((r) => r.review_status === 'hold');
  print(
    `-- ${rows.length} row(s): queued=${queued.length} oldest_queued=${oldestQueuedDays.toFixed(1)}d blocked=${blocked.length} | review: pnpm mission memory-review <CANDIDATE_ID>`
  );
  print('');
}

export function showMemoryReview(
  candidateId: string,
  tenantSlug?: string,
  jsonOutput = false,
  print: Print = () => undefined
) {
  const review = reviewForCli(candidateId, tenantSlug);
  if (jsonOutput) {
    print(JSON.stringify(review, null, 2));
    return;
  }
  const candidate = review.candidate;
  print('');
  print(`Candidate: ${review.candidate_id}`);
  print(`Decision: ${review.review_status}`);
  print(`Summary: ${candidate.summary}`);
  print(`Curated record: ${candidate.curation ? candidate.curation.title : 'not yet curated'}`);
  print(`Source: ${candidate.source_type} / ${candidate.source_ref}`);
  print(`Kind: ${candidate.proposed_memory_kind} -> ${review.target_kind}`);
  print(`Target: ${review.target_path}`);
  print(`Tier: ${candidate.sensitivity_tier}`);
  print(`Scope: ${candidate.scope?.tenant_slug || 'legacy/global'}`);
  print(`Ratification required: ${review.approval_required ? 'yes' : 'no'}`);
  if (candidate.distill_experience) {
    print(
      `Distilled lesson: confidence=${candidate.distill_experience.confidence} | cue: ${candidate.distill_experience.cue}`
    );
    print(`  lesson: ${candidate.distill_experience.lesson}`);
    print(`  evidence: ${candidate.distill_experience.evidence}`);
  } else if (candidate.distill_experience_declined === true) {
    print('Distilled lesson: declined (no evidence-backed lesson emitted)');
  }
  print(`Physical records: ${review.physical_record_count}`);
  print(
    `Audit: ${review.audit.status}${review.audit.audit_id ? ` (${review.audit.audit_id})` : ''}`
  );
  print('Evidence:');
  for (const evidence of review.evidence) {
    print(`  - [${evidence.status}] ${evidence.ref}`);
  }
  if (review.blockers.length > 0) {
    print('Blockers:');
    for (const blocker of review.blockers) print(`  - ${blocker.code}: ${blocker.detail}`);
  }
  if (review.warnings.length > 0) {
    print('Warnings:');
    for (const warning of review.warnings) print(`  - ${warning}`);
  }
  print('');
  print(
    review.review_status === 'ready_to_approve'
      ? `Next: memory-approve <CANDIDATE_ID>${review.blockers.some((blocker) => blocker.code === 'missing_curation') ? ' --curation-json <JSON>' : ''} --note "<reason>"`
      : review.review_status === 'ready_to_promote'
        ? 'Next: memory-promote <CANDIDATE_ID> --note "<reason>"'
        : 'Next: resolve the blockers before approval or promotion.'
  );
}

/**
 * Resolve a candidate evidence_ref to a real file. Refs are recorded as
 * `active/missions/<tier>/<id>/...` but archived missions move under
 * `active/archive/missions/<tier>/<scope>/<id>/...`, so fall back to the
 * archive layout when the live path is gone.
 */
function resolveEvidenceRefPath(ref: string, rootDir?: string): string | undefined {
  const resolve = (ref: string) =>
    rootDir ? path.join(rootDir, ref) : pathResolver.rootResolve(ref);
  try {
    if (safeLstat(resolve(ref)).isFile()) return resolve(ref);
  } catch {
    // fall through to archive lookup
  }
  const match = /^active\/missions\/([^/]+)\/([^/]+)\/(.+)$/.exec(ref);
  if (!match) return undefined;
  const [, tier, missionId, rest] = match;
  const archiveTierRoot = resolve(`active/archive/missions/${tier}`);
  let scopes: string[] = [];
  try {
    scopes = safeReaddir(archiveTierRoot);
  } catch {
    return undefined;
  }
  for (const scope of scopes) {
    const candidate = path.join(archiveTierRoot, scope, missionId, rest);
    try {
      if (safeLstat(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Build the curation record from the candidate's own distillation.md — the
 * title/frontmatter, Summary section, and full body already carry the curated
 * lesson, and the evidence_refs must equal the candidate's original refs, so
 * a hand-written --curation-json duplicates information the queue has.
 */
export function buildCurationFromDistillation(
  candidate: MemoryCandidate,
  options: { rootDir?: string } = {}
): NonNullable<MemoryCandidate['curation']> | undefined {
  const distillRef = (candidate.evidence_refs || []).find((ref) =>
    /distillation\.md$/.test(String(ref))
  );
  if (!distillRef) return undefined;
  const filePath = resolveEvidenceRefPath(String(distillRef), options.rootDir);
  if (!filePath) return undefined;
  let text: string;
  try {
    text = String(safeReadFile(filePath, { encoding: 'utf8' }));
  } catch {
    return undefined;
  }
  const title = /^title:\s*"?([^"\n]+?)"?\s*$/m.exec(text)?.[1]?.trim();
  const summary = /##\s*Summary\s*\n+([\s\S]*?)(?:\n##|\n---|\s*$)/.exec(text)?.[1]?.trim();
  if (!title || !summary) return undefined;
  return {
    title,
    summary: summary.split('\n')[0].trim(),
    content: text,
    evidence_refs: candidate.evidence_refs.map(String),
  };
}

export function approveMemoryCandidate(
  candidateId: string,
  note?: string,
  tenantSlug?: string,
  knowledgeDomain?: MemoryKnowledgeDomain,
  ownerNhi?: string,
  curationJson?: string,
  decidedBy?: HumanDecidedBy,
  approvalChannel?: string,
  print: Print = () => undefined,
  approvalOptions: { requestApproval?: boolean; approvalRef?: string } = {}
) {
  if (!candidateId) {
    throw new ScriptExitError(
      1,
      'Usage: mission_controller memory-approve <CANDIDATE_ID> [--tenant-slug <SLUG>] [--knowledge-domain product|organization|personal] [--owner-nhi <NHI>] [--curation-json <JSON>] [--note <TEXT>] [--decided-by user:<member-id>] [--approval-channel steward|pr_review]'
    );
  }
  try {
    const channel = (approvalChannel?.trim() || 'steward') as MemoryApprovalChannel;
    if (!MEMORY_APPROVAL_CHANNELS.includes(channel)) {
      throw new Error(
        `--approval-channel must be one of: ${MEMORY_APPROVAL_CHANNELS.join(', ')} (got '${approvalChannel}').`
      );
    }
    const review = reviewForCli(candidateId, tenantSlug);
    const parsedCuration = curationJson
      ? parseSafeJsonInput(curationJson, 'memory candidate curation')
      : undefined;
    const explicitCuration =
      parsedCuration && typeof parsedCuration === 'object' && !Array.isArray(parsedCuration)
        ? (parsedCuration as NonNullable<MemoryCandidate['curation']>)
        : undefined;
    if (curationJson && !explicitCuration) throw new Error('Curation must be a JSON object.');
    // --curation-json stays the explicit path; when it is absent and
    // missing_curation is the blocker, reuse the distilled lesson instead of
    // forcing a hand-written copy of it.
    const curation =
      explicitCuration ??
      (review.blockers.some((blocker) => blocker.code === 'missing_curation')
        ? buildCurationFromDistillation(review.candidate)
        : undefined);
    if (!explicitCuration && curation) {
      print(
        'Curation: derived from the candidate distillation.md (use --curation-json to override).'
      );
    }
    // Fail fast with the FULL required-field list — the downstream queue
    // validator (ajv, allErrors off) reports only one missing property per
    // invocation, which turned approval into an error-driven loop.
    if (curation) {
      const missing: string[] = [];
      for (const key of ['title', 'summary', 'content'] as const) {
        if (typeof curation[key] !== 'string' || !curation[key].trim()) missing.push(key);
      }
      if (!Array.isArray(curation.evidence_refs) || curation.evidence_refs.length === 0) {
        missing.push('evidence_refs (non-empty array)');
      }
      if (missing.length > 0) {
        throw new Error(
          `--curation-json is missing required properties: ${missing.join(', ')}. ` +
            `Expected shape: {"title": "...", "summary": "...", "content": "...", "evidence_refs": ["<evidence path>", ...]}.`
        );
      }
    }
    const currentDomain = review.candidate.knowledge_domain;
    const selectedDomain = knowledgeDomain || currentDomain;
    if (
      review.candidate.source_type === 'mission' &&
      (!selectedDomain || selectedDomain === 'unclassified')
    ) {
      throw new Error(
        'Mission candidates require --knowledge-domain product|organization|personal before approval.'
      );
    }
    if (
      selectedDomain === 'product' &&
      (review.candidate.sensitivity_tier !== 'public' || review.candidate.scope)
    ) {
      throw new Error(
        'Product knowledge must be public and unscoped; create a separately reviewed, redacted public candidate instead of broadening tenant knowledge.'
      );
    }
    if (selectedDomain === 'personal' && review.candidate.sensitivity_tier !== 'personal') {
      throw new Error('Personal knowledge requires personal tier.');
    }
    const personalOwnerNhi = ownerNhi?.trim() || review.candidate.scope?.owner_nhi?.trim();
    if (selectedDomain === 'personal' && !personalOwnerNhi) {
      throw new Error('Personal knowledge requires --owner-nhi or an existing owner_nhi.');
    }
    const reviewForApproval = {
      ...review,
      blockers: review.blockers.filter(
        (blocker) =>
          blocker.code !== 'unclassified_domain' &&
          !(blocker.code === 'missing_curation' && curation) &&
          !(
            blocker.code === 'invalid_domain_scope' &&
            selectedDomain === 'personal' &&
            personalOwnerNhi
          )
      ),
    };
    assertMemoryPromotionReviewReady(reviewForApproval, 'approve');
    const effectiveCandidate: MemoryCandidate = {
      ...review.candidate,
      ...(selectedDomain ? { knowledge_domain: selectedDomain } : {}),
      ...(curation
        ? {
            curation: {
              ...curation,
              evidence_refs: curation.evidence_refs.map(formatMemoryEvidenceRef),
            },
          }
        : {}),
    };
    if (approvalOptions.requestApproval && approvalOptions.approvalRef)
      throw new Error('Use --request-approval or --approval-ref, not both.');
    if (approvalOptions.requestApproval) {
      const requester = () => resolveCliApprovalRequester({ legacy: 'memory-review-cli' });
      // Exact-scope organization SOPs use their publication-bound review; any
      // other candidate gets a human-only approval of its exact content (the
      // path for a candidate the running agent proposed and may not approve).
      const opened = isScopedLearningCandidate(effectiveCandidate)
        ? requestScopedLearningApproval({ candidate: effectiveCandidate, requester })
        : requestLearningHumanApproval({
            candidate: {
              ...effectiveCandidate,
              ...(selectedDomain === 'personal' && personalOwnerNhi
                ? {
                    scope: {
                      ...(review.candidate.scope || {}),
                      tier: 'personal' as const,
                      owner_nhi: personalOwnerNhi,
                    },
                  }
                : {}),
            },
            requester,
          });
      print(
        JSON.stringify(
          {
            ...opened,
            next:
              'Decide on the authenticated approval surface, then rerun memory-approve with identical curation and --approval-ref ' +
              opened.ref,
          },
          null,
          2
        )
      );
      return;
    }
    const updated = updateMemoryPromotionCandidateStatus({
      candidateId,
      status: 'approved',
      ...(approvalOptions.approvalRef ? { learningApprovalRef: approvalOptions.approvalRef } : {}),
      ...(selectedDomain ? { knowledgeDomain: selectedDomain } : {}),
      ratificationNote: note || 'Approved for promotion.',
      ...(review.candidate.scope ? { scope: review.candidate.scope } : {}),
      ...(selectedDomain === 'personal' && personalOwnerNhi
        ? {
            scopeUpdate: {
              ...(review.candidate.scope || {}),
              tier: 'personal' as const,
              owner_nhi: personalOwnerNhi,
            },
          }
        : {}),
      ...(decidedBy ? { decidedBy } : {}),
      ...(curation ? { curation } : {}),
      approvalChannel: channel,
    });
    if (!updated) throw new Error(`Memory promotion candidate not found: ${candidateId}`);
    logger.success(
      `✅ Memory candidate approved: ${updated.candidate_id}${channel === 'pr_review' ? ' (pr_review: ratified when the PR carrying the record reaches origin/main)' : ''}`
    );
  } catch (error) {
    throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
  }
}

export function rejectMemoryCandidate(
  candidateId: string,
  note?: string,
  tenantSlug?: string,
  allDuplicates = false,
  decidedBy?: HumanDecidedBy,
  print: Print = () => undefined
) {
  if (!candidateId) {
    throw new ScriptExitError(
      1,
      'Usage: mission_controller memory-reject <CANDIDATE_ID> [--tenant-slug <SLUG>] [--all-duplicates] [--note <TEXT>] [--decided-by user:<member-id>]'
    );
  }
  try {
    const review = reviewForCli(candidateId, tenantSlug);
    if (review.duplicate_count > 0 && !allDuplicates) {
      throw new Error(
        `[MEMORY_PROMOTION_DUPLICATES] ${candidateId} has ${review.physical_record_count} physical records; re-run with --all-duplicates to reject every record in this scope.`
      );
    }
    const updated = updateMemoryPromotionCandidateStatus({
      candidateId,
      status: 'rejected',
      ratificationNote: note || 'Rejected by operator review.',
      ...(review.candidate.scope ? { scope: review.candidate.scope } : {}),
      allMatching: allDuplicates,
      ...(decidedBy ? { decidedBy } : {}),
    });
    if (!updated) throw new Error(`Memory promotion candidate not found: ${candidateId}`);
    logger.success(`✅ Memory candidate rejected: ${updated.candidate_id}`);
  } catch (error) {
    throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Record an explicit operator override of a counterfactual rubric warn/poor
 * (IP-9). Does not mutate the simulation output — only emits a tamper-
 * evident audit event so reviewers can see who accepted the un-rubric'd
 * branch and why. Required by counterfactual-degradation-policy.json
 * for `warn` severity; forbidden for `poor` unless tenant_risk_officer
 * documents it separately.
 */
export function acceptRubricOverride(
  hypothesisOrBranchId: string,
  reason?: string,
  severity?: string,
  print: Print = () => undefined
) {
  if (!hypothesisOrBranchId) {
    throw new ScriptExitError(
      1,
      'Usage: mission_controller accept-with-override <HYPOTHESIS_OR_BRANCH_ID> --reason "<text>" [--severity warn|poor]'
    );
  }
  if (!reason) {
    throw new ScriptExitError(
      1,
      'accept-with-override requires --reason "<text>" — overrides without reasoning are not auditable.'
    );
  }
  const sev = (severity || 'warn').toLowerCase();
  if (!['warn', 'poor'].includes(sev)) {
    throw new ScriptExitError(1, '--severity must be warn or poor');
  }
  if (sev === 'poor') {
    logger.warn(
      "Override of 'poor' severity is not permitted by default per " +
        'counterfactual-degradation-policy.json; only proceed if tenant_risk_officer ' +
        'has documented the exception.'
    );
  }
  const missionId = registeredEnv('MISSION_ID') || getOptionValue('--mission-id') || '';
  const entry = auditChain.record({
    agentId: executionAgentId('mission_controller'),
    action: 'rubric.override_accepted',
    operation: `accept-with-override:${hypothesisOrBranchId}`,
    result: 'allowed',
    reason,
    metadata: {
      hypothesis_or_branch_id: hypothesisOrBranchId,
      severity: sev,
      mission_id: missionId || undefined,
      policy_ref: 'knowledge/product/governance/counterfactual-degradation-policy.json',
    },
    compliance: {
      framework: 'counterfactual-degradation-policy.json',
      control: `severity-${sev}-override`,
    },
  });
  logger.success(
    `✅ rubric.override_accepted recorded: ${entry.id} (severity=${sev}, branch=${hypothesisOrBranchId})`
  );
}

export async function promoteMemoryCandidate(
  candidateId: string,
  executionRole: 'mission_controller' | 'chronos_gateway' = 'mission_controller',
  note?: string,
  supersedes?: string,
  tenantSlug?: string,
  targetRoot?: string,
  print: Print = () => undefined
) {
  if (!candidateId) {
    throw new ScriptExitError(
      1,
      'Usage: mission_controller memory-promote <CANDIDATE_ID> [--tenant-slug <SLUG>] [--execution-role <mission_controller|chronos_gateway>] [--note <TEXT>] [--supersedes <PATH_OR_ID>] [--target-root <WORKTREE>]'
    );
  }
  try {
    const review = reviewForCli(candidateId, tenantSlug);
    assertMemoryPromotionReviewReady(review, 'promote');
    const result = await promoteMemoryCandidateToKnowledge({
      candidateId,
      executionRole,
      ratificationNote: note,
      supersedes,
      ...(review.candidate.scope ? { scope: review.candidate.scope } : {}),
      ...(targetRoot ? { targetRoot } : {}),
    });
    logger.success(
      `✅ Memory candidate promoted: ${result.candidate.candidate_id} -> ${result.promotedRef}${result.targetRoot ? ` (written in ${result.targetRoot})` : ''}`
    );
  } catch (error) {
    throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
  }
}

export async function promotePendingMemoryCandidates(
  input: {
    executionRole?: 'mission_controller' | 'chronos_gateway';
    dryRun?: boolean;
    note?: string;
    supersedes?: string;
    targetRoot?: string;
    /** Only promote candidates sourced from this mission (`mission:<ID>[:…]`). */
    missionId?: string;
  },
  print: Print = () => undefined
) {
  const executionRole = input.executionRole || 'mission_controller';
  const missionId = input.missionId?.trim().toUpperCase() || undefined;
  let externalTarget = false;
  if (input.targetRoot) {
    if (!missionId) {
      throw new ScriptExitError(
        1,
        '[PROMOTION_TARGET_ROOT] memory-promote-pending --target-root requires --mission <ID> — without it, approved candidates of every mission would be written into one PR worktree | next: re-run with --mission <MISSION_ID>'
      );
    }
    try {
      externalTarget = !resolvePromotionTargetRoot(input.targetRoot).sameAsCurrent;
    } catch (error) {
      throw new ScriptExitError(1, error instanceof Error ? error.message : String(error));
    }
  }
  const approved = listMemoryPromotionCandidates()
    .filter((row) => row.status === 'approved')
    // D8: facade-owned rows (organization learning, process improvement) promote through their facade.
    .filter((row) => !row.origin)
    .filter((row) => !missionId || isMissionCandidate(row, missionId))
    .sort((a, b) => a.queued_at.localeCompare(b.queued_at));
  // A sibling-worktree target only carries PR-reviewed product knowledge;
  // everything else stays approved for a promotion without --target-root.
  const pending = externalTarget
    ? approved.filter((row) => {
        const domain = row.knowledge_domain || 'organization';
        if (domain === 'product' && row.approval_channel === 'pr_review') return true;
        logger.info(
          `⏭️ skipped ${row.candidate_id} for --target-root (${domain}, approval_channel=${row.approval_channel || 'steward'}) — only pr_review product knowledge goes into a PR worktree; promote it without --target-root.`
        );
        return false;
      })
    : approved;

  if (pending.length === 0) {
    logger.info('No approved memory candidates to promote.');
  }

  let promoted = 0;
  let failed = 0;
  if (input.dryRun && pending.length > 0) {
    logger.info(`Dry run: ${pending.length} approved memory candidate(s) would be promoted.`);
    for (const row of pending) {
      try {
        const review = reviewForCli(row.candidate_id);
        print(
          `- ${row.candidate_id} (${row.proposed_memory_kind}, ${row.sensitivity_tier}) -> ${review.target_path}`
        );
        if (review.blockers.length > 0) {
          print(`  HOLD: ${review.blockers.map((blocker) => blocker.code).join(', ')}`);
        }
      } catch (error) {
        print(
          `- ${row.candidate_id} HOLD: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  } else {
    for (const row of pending) {
      try {
        const review = reviewForCli(row.candidate_id);
        assertMemoryPromotionReviewReady(review, 'promote');
        const result = await promoteMemoryCandidateToKnowledge({
          candidateId: row.candidate_id,
          executionRole,
          ratificationNote: input.note,
          supersedes: input.supersedes,
          ...(row.scope ? { scope: row.scope } : {}),
          ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
        });
        promoted += 1;
        logger.info(
          `🟢 promoted ${result.candidate.candidate_id} -> ${result.promotedRef}${result.targetRoot ? ` (written in ${result.targetRoot})` : ''}`
        );
      } catch (err: any) {
        failed += 1;
        logger.warn(`⚠️ failed to promote ${row.candidate_id}: ${err?.message || err}`);
      }
    }
  }
  const autopromote = await promotePersonalMemoryCandidates({
    executionRole,
    ratificationNote: input.note,
    dryRun: input.dryRun,
  });
  if (autopromote.enabled) {
    logger.info(
      `🟣 personal autopromote: considered=${autopromote.considered}, promoted=${autopromote.promoted.length}, skipped=${autopromote.skipped.length}`
    );
  }
  logger.success(`✅ Memory bulk promotion finished. promoted=${promoted}, failed=${failed}`);
}
