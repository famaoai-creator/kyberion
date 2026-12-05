/**
 * Phase A-2: Non-mutating governed promotion draft builders for Shared Thought Space.
 *
 * Projects pinned/active `ThoughtSpaceState` nodes into structured review drafts for:
 * - `decision_record` (Decision Ledger / `kyberion why` input)
 * - `mission_outcome` (`Project -> Track -> Outcome -> Mission` kickoff draft)
 * - `customer_agenda` (`CustomerDecisionAgenda` draft for customer-room hearing)
 *
 * Each draft stays non-authoritative until a human reviews it and executes the
 * accompanying governed CLI / facade flow.
 */

import type { SupportedLocale } from '@agent/core/foundation/locale-normalize';
import { t as catalogT } from '@agent/core/t';
import type {
  ThoughtNode,
  ThoughtOpenedArtifact,
  ThoughtSpaceState,
} from '@agent/shared-interaction';

export const THOUGHT_SPACE_PROMOTION_TARGETS = [
  'decision_record',
  'mission_outcome',
  'customer_agenda',
] as const;
export type ThoughtSpacePromotionTarget = (typeof THOUGHT_SPACE_PROMOTION_TARGETS)[number];

export interface ThoughtSpacePromotionDraft {
  target: ThoughtSpacePromotionTarget;
  title: string;
  summary: string;
  cli_command: string;
  payload: Record<string, unknown>;
  a2ui_artifact: ThoughtOpenedArtifact;
}

function selectPrioritizedNodes(state: ThoughtSpaceState): ThoughtNode[] {
  const pinnedSet = new Set(state.attention.pinned_ids);
  const pinned = state.nodes.filter((node) => node.pinned || pinnedSet.has(node.id));
  const others = state.nodes.filter((node) => !node.pinned && !pinnedSet.has(node.id));
  return [...pinned, ...others].slice(0, 16);
}

function summarizeDraftTopic(state: ThoughtSpaceState, nodes: readonly ThoughtNode[]): string {
  return (
    state.running_summary.title ||
    nodes[0]?.label ||
    state.scope.project_id ||
    'Shared Thought Space alignment'
  );
}

function shellQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a governed, non-mutating lifecycle promotion draft + A2UI review artifact
 * from the active `ThoughtSpaceState`.
 */
export function buildThoughtSpacePromotionDraft(
  state: ThoughtSpaceState,
  target: ThoughtSpacePromotionTarget,
  options: { locale?: SupportedLocale; nowMs?: number } = {}
): ThoughtSpacePromotionDraft {
  const locale = options.locale ?? 'ja';
  const nowMs = options.nowMs ?? Date.now();
  const nodes = selectPrioritizedNodes(state);
  const topic = summarizeDraftTopic(state, nodes);
  const cmdLabel = catalogT(
    'presence_studio:thought_space_promote_command_label',
    undefined,
    locale
  );
  const copyLabel = catalogT('presence_studio:thought_space_copy_command', undefined, locale);

  const decisions = nodes.filter((n) => n.kind === 'decision');
  const requirements = nodes.filter((n) => n.kind === 'requirement');
  const risks = nodes.filter((n) => n.kind === 'risk');
  const questions = nodes.filter((n) => n.kind === 'question');

  if (target === 'decision_record') {
    const title = catalogT('presence_studio:thought_space_promote_decision', undefined, locale);
    const rationaleBullets =
      state.running_summary.bullets.length > 0
        ? state.running_summary.bullets
        : nodes.map((n) => `${n.kind}: ${n.label}`);
    const payload = {
      kind: 'decision_record_draft',
      title: topic,
      scope: state.scope,
      choices: decisions.map((d) => ({ id: d.id, statement: d.label, summary: d.summary })),
      requirements: requirements.map((r) => r.label),
      risks: risks.map((r) => r.label),
      rationale_bullets: rationaleBullets,
      evidence_refs: state.shelf.filter((s) => s.opened).map((s) => s.source_ref),
    };
    const cliCommand = `pnpm kyberion why ${shellQuoteSingle(topic)}`;
    return {
      target,
      title,
      summary: topic,
      cli_command: cliCommand,
      payload,
      a2ui_artifact: {
        id: `promote-decision-${nowMs}`,
        kind: 'a2ui',
        title,
        pinned: true,
        a2ui_messages: [
          {
            id: `pd-kv-${nowMs}`,
            type: 'ui:kv',
            props: {
              items: [
                { label: 'Topic', value: topic },
                { label: 'Decisions', value: String(decisions.length) },
                { label: 'Requirements', value: String(requirements.length) },
                { label: cmdLabel, value: cliCommand, mono: true },
              ],
            },
          },
          {
            id: `pd-list-${nowMs}`,
            type: 'ui:list',
            props: {
              variant: 'plain',
              items: nodes.slice(0, 8).map((n) => ({
                title: n.label,
                meta: n.summary ? `${n.kind} — ${n.summary}` : n.kind,
              })),
            },
          },
          {
            id: `pd-code-${nowMs}`,
            type: 'ui:code',
            props: { title: cmdLabel, language: 'bash', code: cliCommand },
          },
          {
            id: `pd-copy-${nowMs}`,
            type: 'ui:button',
            props: {
              label: copyLabel,
              variant: 'secondary',
              action: { id: 'thought_space.copy_cli', payload: { command: cliCommand } },
            },
          },
        ],
      },
    };
  }

  if (target === 'mission_outcome') {
    const title = catalogT('presence_studio:thought_space_promote_mission', undefined, locale);
    const recommendedShape =
      risks.length > 0 || requirements.length >= 2 || nodes.length >= 4
        ? 'mission'
        : 'task_session';
    const objective = state.running_summary.bullets[0] ?? topic;
    const payload = {
      kind: 'mission_outcome_draft',
      project_id: state.scope.project_id ?? null,
      track_id: state.scope.track_id ?? null,
      outcome_id: state.scope.outcome_id ?? null,
      objective,
      success_criteria: requirements.map((r) => r.label),
      risks: risks.map((r) => r.label),
      open_questions: questions.map((q) => q.label),
      recommended_work_shape: recommendedShape,
    };
    const cliCommand = `pnpm kyberion goal ${shellQuoteSingle(objective)}`;
    return {
      target,
      title,
      summary: objective,
      cli_command: cliCommand,
      payload,
      a2ui_artifact: {
        id: `promote-mission-${nowMs}`,
        kind: 'a2ui',
        title,
        pinned: true,
        a2ui_messages: [
          {
            id: `pm-kv-${nowMs}`,
            type: 'ui:kv',
            props: {
              items: [
                { label: 'Objective', value: objective },
                { label: 'Work shape', value: recommendedShape },
                { label: 'Criteria', value: String(requirements.length) },
                { label: 'Risks', value: String(risks.length) },
              ],
            },
          },
          {
            id: `pm-list-${nowMs}`,
            type: 'ui:list',
            props: {
              variant: 'plain',
              items: [...requirements, ...risks, ...questions, ...decisions]
                .slice(0, 8)
                .map((n) => ({
                  title: n.label,
                  meta: n.kind,
                })),
            },
          },
          {
            id: `pm-code-${nowMs}`,
            type: 'ui:code',
            props: { title: cmdLabel, language: 'bash', code: cliCommand },
          },
          {
            id: `pm-copy-${nowMs}`,
            type: 'ui:button',
            props: {
              label: copyLabel,
              variant: 'secondary',
              action: { id: 'thought_space.copy_cli', payload: { command: cliCommand } },
            },
          },
        ],
      },
    };
  }

  const title = catalogT('presence_studio:thought_space_promote_agenda', undefined, locale);
  const candidateNodes = [...questions, ...decisions, ...requirements, ...nodes].filter(
    (node, index, arr) => arr.findIndex((other) => other.id === node.id) === index
  );
  const entries = candidateNodes.slice(0, 6).map((node, index) => ({
    entry_id: `entry-${index + 1}`,
    kind: node.kind === 'decision' ? 'approval' : 'hearing',
    question: node.label,
    ...(node.summary ? { background: node.summary } : {}),
    requires_customer: true,
  }));
  const payload = {
    kind: 'customer_decision_agenda_draft',
    title: topic,
    locale,
    ...(state.scope.tenant_slug ? { tenant_slug: state.scope.tenant_slug } : {}),
    ...(state.scope.project_id ? { project_id: state.scope.project_id } : {}),
    objective: {
      statement: state.running_summary.bullets[0] ?? topic,
    },
    presentation: {
      default_mode: 'avatar',
    },
    entries,
  };
  const tenantFlag = state.scope.tenant_slug ? ` --tenant ${state.scope.tenant_slug}` : '';
  const cliCommand = `pnpm customer-decision draft --title ${shellQuoteSingle(topic)}${tenantFlag}`;
  return {
    target,
    title,
    summary: topic,
    cli_command: cliCommand,
    payload,
    a2ui_artifact: {
      id: `promote-agenda-${nowMs}`,
      kind: 'a2ui',
      title,
      pinned: true,
      a2ui_messages: [
        {
          id: `pa-table-${nowMs}`,
          type: 'ui:table',
          props: {
            columns: [
              { key: 'entry_id', label: 'ID' },
              { key: 'kind', label: 'Kind' },
              { key: 'question', label: 'Question' },
            ],
            rows: entries,
          },
        },
        {
          id: `pa-code-${nowMs}`,
          type: 'ui:code',
          props: {
            title: cmdLabel,
            language: 'json',
            code: JSON.stringify(payload, null, 2),
          },
        },
        {
          id: `pa-copy-${nowMs}`,
          type: 'ui:button',
          props: {
            label: copyLabel,
            variant: 'secondary',
            action: { id: 'thought_space.copy_cli', payload: { command: cliCommand } },
          },
        },
      ],
    },
  };
}
