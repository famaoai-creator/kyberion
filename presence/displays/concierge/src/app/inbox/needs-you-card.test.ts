import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { NeedsYouItem } from '@agent/core/surface/needs-you';
import { resolveIaRedirect } from '../../lib/ia-routes';
import { learningReviewHref } from '../../lib/ops/knowledge-learning-client';
import {
  NeedsYouCard,
  customerDecisionCardHref,
  inboxLandingHash,
  resolveInboxAnchor,
} from './needs-you-card';

function approvalItem(id: string, group: NeedsYouItem[] = []): NeedsYouItem {
  return {
    id: `approval:external-operation/${id}`,
    reason: 'approval',
    title: { text: id },
    requester: { label: { text: 'Planner' }, agent: true },
    overdue: false,
    actions: ['approve', 'reject', 'later'],
    group_size: 1 + group.length,
    ...(group.length ? { group } : {}),
    approval: { id } as never,
  } as NeedsYouItem;
}

describe('resolveInboxAnchor (review UX-L6)', () => {
  const folded = approvalItem('a-2');
  const lead = approvalItem('a-1', [folded]);
  const other = approvalItem('b-1');

  it('lands on the card, or on the lead card of the folded group that holds it', () => {
    expect(resolveInboxAnchor([lead, other], new Set(), '#decide-approval-b-1')).toEqual({
      scrollTo: 'decide-approval-b-1',
    });
    expect(resolveInboxAnchor([lead, other], new Set(), '#decide-approval-a-2')).toEqual({
      scrollTo: 'decide-approval-a-1',
    });
  });

  it('reveals a card the viewer set aside before landing on it', () => {
    expect(resolveInboxAnchor([lead, other], new Set([other.id]), '#decide-approval-b-1')).toEqual({
      scrollTo: 'decide-approval-b-1',
      reveal: other.id,
    });
  });

  it('ignores an empty or unknown anchor', () => {
    expect(resolveInboxAnchor([lead], new Set(), '')).toBeNull();
    expect(resolveInboxAnchor([lead], new Set(), '#decide-approval-zzz')).toBeNull();
  });
});

describe('customerDecisionCardHref (review H2 / UX-M1)', () => {
  it("opens the tenant's customer-decision card on 組織", () => {
    expect(customerDecisionCardHref('famao-ai')).toBe('/org?tenant=famao-ai#customer-decisions');
    expect(customerDecisionCardHref()).toBe('/org#customer-decisions');
  });
});

describe('inboxLandingHash (?request= deep links)', () => {
  it('prefers the hash, else targets the approval named by ?request=', () => {
    expect(inboxLandingHash('#inbox-x', '?request=APR-1')).toBe('#inbox-x');
    expect(inboxLandingHash('', '?reason=approval&request=APR%201&mission=M-1')).toBe(
      '#decide-approval-APR%201'
    );
    expect(inboxLandingHash('', '?reason=approval')).toBe('');
    // A window without a location search (embedded / test hosts) lands nowhere.
    expect(inboxLandingHash(undefined, undefined)).toBe('');
  });

  it('lands a learning-review link straight on its approval card (no /ops hop)', () => {
    const href = learningReviewHref('terminal:req-42', 'candidate-key', 'famao-ai')!;
    expect(href.startsWith('/inbox?')).toBe(true);
    const [path, query] = href.split('?');
    expect(resolveIaRedirect(path, query)).toBeNull();
    const hash = inboxLandingHash('', query);
    expect(resolveInboxAnchor([approvalItem('req-42')], new Set(), hash)).toEqual({
      scrollTo: 'decide-approval-req-42',
    });
  });

  it('still lands a legacy /ops approvals link after the redirect', () => {
    const redirected = resolveIaRedirect(
      '/ops',
      'section=approvals&request=req-42&storageChannel=terminal'
    )!;
    expect(redirected.startsWith('/inbox?')).toBe(true);
    const hash = inboxLandingHash('', redirected.slice('/inbox'.length));
    expect(resolveInboxAnchor([approvalItem('req-42')], new Set(), hash)).toEqual({
      scrollTo: 'decide-approval-req-42',
    });
  });
});

it('shows submitted references and the missing criterion in the review card', () => {
  const item: NeedsYouItem = {
    id: 'review:INBOX-SEARCH',
    reason: 'review',
    title: { text: 'Search' },
    requester: { label: { text: 'Planner' }, agent: true },
    overdue: false,
    actions: ['request_changes', 'later'],
    group_size: 1,
    outcome: {
      entry_id: 'INBOX-SEARCH',
      title: 'Search',
      summary: '',
      artifact_paths: ['artifact:report'],
      status: 'unread',
      updated_at: '2026-11-29T09:00:00Z',
      project_deliverable: {
        id: 'DEL-SEARCH',
        phase_id: 'TRK-SEARCH',
        criteria: [
          { criterion: 'Matches archive', evidence_refs: ['artifact:checks'] },
          { criterion: 'Respects custody', evidence_refs: [] },
        ],
      },
    },
  };
  const html = renderToStaticMarkup(
    createElement(NeedsYouCard, {
      item,
      locale: 'ja',
      t: (key) => key,
      busy: false,
      onDecide: () => undefined,
      preview: { id: null, data: null, busy: false, error: null, toggle: () => undefined },
    })
  );
  expect(html).toContain('artifact:report');
  expect(html).toContain('フェーズ <code>TRK-SEARCH</code>');
  expect(html).toContain('artifact:checks');
  expect(html).toContain('Respects custody');
  expect(html).toContain('証拠が提出されていません');
  expect(html).not.toContain('納品物を受け入れる');
});

describe('NeedsYouCard — browser-operator gate (APPR-05)', () => {
  const render = (item: NeedsYouItem, onDecide = () => undefined) =>
    renderToStaticMarkup(
      createElement(NeedsYouCard, {
        item,
        locale: 'ja',
        t: (key) => key,
        busy: false,
        onDecide,
        onLater: () => undefined,
        preview: { id: null, data: null, busy: false, error: null, toggle: () => undefined },
      })
    );
  const gateItem = {
    id: 'operator-gate:BOD-1',
    reason: 'clarification',
    title: { text: 'Check the donation page' },
    requester: { label: { key: 'ia_inbox_requester_agent' }, agent: true },
    overdue: false,
    actions: ['later'],
    group_size: 1,
    operator_gate: {
      job_id: 'BOD-1',
      status: 'awaiting_human_actuation',
      title: 'Check the donation page',
      detail: 'captcha_challenge (widget): solve the CAPTCHA in the browser, then resume',
      kind: 'captcha',
      resume_command:
        'pnpm kyberion browser delegate handoff resume BOD-1 --observation "captcha solved"',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  } as NeedsYouItem;

  it('shows the pause and its copyable resume command, with no decision buttons', () => {
    const html = render(gateItem);
    expect(html).toContain('captcha_challenge (widget)');
    expect(html).toContain('<code>pnpm kyberion browser delegate handoff resume BOD-1');
    // The only control is "later": no approve / reject / continue / stop affordance.
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('あとで');
  });

  it('does not fall back to the failure card copy', () => {
    expect(render(gateItem)).not.toContain('exception');
  });
});
