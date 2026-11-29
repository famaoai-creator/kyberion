import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KbI18nProvider } from '@agent/shared-ui';
import { getUiMessageBundle } from '@agent/core';
import {
  fireEvent,
  installFakeDom,
  serializeFake,
  type FakeElement,
} from '../../../../libs/shared-ui/vanilla/fake-dom.test-support.js';
import { OnboardingRouteGuide } from '../src/app/settings/sections/OnboardingRouteGuide';
import { AutonomousLoopReadinessCard } from '../src/app/settings/sections/AutonomousLoopReadinessCard';
import { ProviderTierMatrix } from '../src/app/settings/sections/ProviderTierMatrix';
import { CliAccountProbePanel } from '../src/app/settings/sections/CliAccountProbePanel';
import { ProviderAttestationSection } from '../src/app/settings/sections/ProviderAttestationSection';
import { AutonomyProfileCard } from '../src/app/settings/sections/AutonomyProfileCard';
import { GovernanceSection } from '../src/app/settings/sections/GovernanceSection';
import { ReasoningSection } from '../src/app/settings/sections/ReasoningSection';
import { conciergeText, type ConciergeMessageKey } from '../src/lib/i18n';

const t = (key: ConciergeMessageKey, params?: Record<string, string | number>) =>
  conciergeText(key, 'en', params);
const ui = getUiMessageBundle('en');
const withKit = (element: ReactElement) =>
  createElement(KbI18nProvider, { locale: ui.locale, messages: ui.messages }, element);

const dom = installFakeDom({ sessionStorage: { getItem: () => null } });
afterAll(() => dom.restore());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountAndFlush(element: ReactElement) {
  const client = await import('react-dom/client');
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = client.createRoot(container as unknown as Element);
  await act(async () => {
    root.render(withKit(element));
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, unmount: () => act(async () => root.unmount()) };
}

function findButton(root: FakeElement, text: string): FakeElement | undefined {
  const buttons = root.querySelectorAll('button');
  return buttons.find((btn) => btn.textContent?.trim() === text);
}

describe('Concierge onboarding UX enhancements', () => {
  it('renders the 3 onboarding routes and navigates to target sections', async () => {
    const onNavigate = vi.fn();
    const { container, unmount } = await mountAndFlush(
      createElement(OnboardingRouteGuide, {
        locale: 'en',
        companyHref: '/setup/company?tenant=acme',
        onNavigate,
      })
    );
    try {
      const html = serializeFake(container);
      expect(html).toContain('1. Personal assistant');
      expect(html).toContain('2. AI company');
      expect(html).toContain('3. Existing organization / tenant');
      expect(html).toContain('/setup/company?tenant=acme');

      const profileBtn = findButton(container, 'Set up profile');
      expect(profileBtn).toBeTruthy();
      act(() => {
        fireEvent(profileBtn!, 'click');
      });
      expect(onNavigate).toHaveBeenCalledWith('#setup-profile');
      const orgBtn = findButton(container, 'Review members & authority');
      expect(orgBtn).toBeTruthy();
      act(() => {
        fireEvent(orgBtn!, 'click');
      });
      expect(onNavigate).toHaveBeenCalledWith('#settings-members');
    } finally {
      await unmount();
    }
  });

  it('renders autonomous loop readiness metrics and next_check callout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe('/api/setup/readiness?tenant=acme');
        return new Response(
          JSON.stringify({
            ok: true,
            autonomous_loop: {
              status: 'degraded',
              ready_for_unattended_loop: false,
              evaluated_at: '2026-11-29T06:00:00Z',
              heartbeats: { total: 2, healthy: 1, unhealthy_ids: ['chronos:stale'] },
              dots: {
                active_charters: 3,
                charter_load_errors: 0,
                recent_delivered: 4,
                recent_failed: 1,
                recent_rejected: 0,
              },
              memory_loop: { loop_status: 'healthy', window_days: 7 },
              factory: {
                tenant_slug: 'acme',
                ready: true,
                active_mandate_count: 2,
                graduated_actions: ['deploy'],
              },
              findings: ['1 dot wake failure(s)'],
              diagnostics: [
                {
                  code: 'unhealthy_heartbeats',
                  severity: 'blocker',
                  area: 'operations',
                  action: 'Run pnpm kyberion scheduler reconcile',
                },
              ],
              next_check: {
                code: 'unhealthy_heartbeats',
                severity: 'blocker',
                area: 'operations',
                action: 'Run pnpm kyberion scheduler reconcile',
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      })
    );

    const { container, unmount } = await mountAndFlush(
      createElement(AutonomousLoopReadinessCard, { locale: 'en', selectedTenant: 'acme' })
    );
    try {
      const html = serializeFake(container);
      const text = container.textContent ?? '';
      expect(html).toContain('Attention needed');
      expect(text).toContain('1 / 2');
      expect(text).toContain('chronos:stale');
      expect(text).toContain('3 active');
      expect(text).toContain('Run pnpm kyberion scheduler reconcile');
    } finally {
      await unmount();
    }
  });

  it('renders provider tier availability matrix cleanly', () => {
    const html = renderToStaticMarkup(
      withKit(
        createElement(ProviderTierMatrix, {
          t,
          availability: {
            tenant_slug: 'acme',
            tenant_source: 'argument',
            policy_status: 'ok',
            tiers: [
              {
                tier: 'public',
                usable: [{ provider: 'claude', basis: 'public' }],
                denied: [],
                note: 'public: claude',
              },
              {
                tier: 'confidential',
                usable: [{ provider: 'ollama', basis: 'local-only' }],
                denied: [{ provider: 'claude', reason: 'no training_use=none attestation' }],
                note: 'confidential: local-only (ollama)',
              },
            ],
          },
        })
      )
    );
    expect(html).toContain('LLM availability by data tier');
    expect(html).toContain('ollama (Local only)');
    expect(html).toContain('1 provider(s) denied');
    expect(html).toContain('no training_use=none attestation');
  });

  it('probes CLI accounts, prefills form, and registers reviewed plans with review_token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.startsWith('/api/tenant-attestation/cli-accounts') && !init?.method) {
          return new Response(
            JSON.stringify({
              ok: true,
              tenant: 'acme',
              review_token: 'a'.repeat(64) + '.claude',
              accounts: [
                {
                  provider: 'claude',
                  status: 'available',
                  account_type: 'oauth',
                  plan: 'max',
                  registration_status: 'would_register',
                },
                {
                  provider: 'codex',
                  status: 'unavailable',
                  account_type: null,
                  plan: null,
                  registration_status: 'cli_unavailable',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url === '/api/tenant-attestation/cli-accounts' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              tenant: 'acme',
              results: [{ provider: 'claude', plan: 'max', status: 'registered' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );
    const onPrefill = vi.fn();
    const onBatchRegistered = vi.fn(async () => {});
    const { container, unmount } = await mountAndFlush(
      createElement(CliAccountProbePanel, {
        tenant: 'acme',
        busy: false,
        t,
        onPrefill,
        onBatchRegistered,
      })
    );
    try {
      const detectBtn = findButton(container, 'Detect installed CLIs');
      expect(detectBtn).toBeTruthy();
      await act(async () => {
        fireEvent(detectBtn!, 'click');
      });
      await act(async () => {
        await Promise.resolve();
      });

      const html = serializeFake(container);
      expect(html).toContain('claude');
      expect(html).toContain('Ready to register');
      expect(html).toContain('max');

      const fillBtn = findButton(container, 'Fill form');
      expect(fillBtn).toBeTruthy();
      await act(async () => {
        fireEvent(fillBtn!, 'click');
      });
      expect(onPrefill).toHaveBeenCalledWith('claude', 'max');

      const checkbox =
        container
          .querySelectorAll('input')
          .find((el) => el.getAttribute('name') === 'cli_probe.confirm') ?? null;
      expect(checkbox).toBeTruthy();
      await act(async () => {
        (checkbox as unknown as { checked: boolean }).checked = true;
        fireEvent(checkbox!, 'click');
        fireEvent(checkbox!, 'change');
      });
      const registerBtn = findButton(container, 'Register reviewed plans');
      expect(registerBtn).toBeTruthy();
      await act(async () => {
        fireEvent(registerBtn!, 'click');
      });
      await act(async () => {
        await Promise.resolve();
      });

      const postCall = calls.find(
        (c) => c.url === '/api/tenant-attestation/cli-accounts' && c.init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall?.init?.body))).toEqual({
        tenant: 'acme',
        review_token: 'a'.repeat(64) + '.claude',
        accept: true,
      });
      expect(onBatchRegistered).toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });

  it('renders ProviderAttestationSection availability matrix and authority preview', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/members') {
          return new Response(
            JSON.stringify({
              ok: true,
              members: [{ member_id: 'owner-1', display_name: 'Owner One' }],
            }),
            { status: 200 }
          );
        }
        if (url.startsWith('/api/tenant-attestation?tenant=acme')) {
          return new Response(
            JSON.stringify({
              ok: true,
              tenant: 'acme',
              providers: ['claude', 'ollama'],
              attestations: {},
              availability: {
                tenant_slug: 'acme',
                tenant_source: 'argument',
                policy_status: 'ok',
                tiers: [
                  {
                    tier: 'confidential',
                    usable: [{ provider: 'ollama', basis: 'local-only' }],
                    denied: [{ provider: 'claude', reason: 'not attested' }],
                    note: 'confidential: local-only',
                  },
                ],
              },
              pending_requests: [],
            }),
            { status: 200 }
          );
        }
        if (url === '/api/tenant-attestation' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              decision: {
                status: 'delegated',
                delegation: { charter_id: 'CHT-42', scope_kind: 'organization' },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    const { container, unmount } = await mountAndFlush(
      createElement(ProviderAttestationSection, {
        t,
        tenants: [{ tenant_slug: 'acme', display_name: 'Acme' }],
        selectedTenant: 'acme',
      })
    );
    try {
      const html = serializeFake(container);
      expect(html).toContain('LLM availability by data tier');
      expect(html).toContain('Detect installed CLIs');
      expect(html).toContain('Check authority');
    } finally {
      await unmount();
    }
  });

  it('renders HOTL AutonomyProfileCard and GovernanceSection with effective tiers', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            approval_rules: [
              {
                id: 'secret-grant-access',
                intent_ids: ['secret.grant'],
                decision_types: [],
                min_assurance: 'A3',
                effective_tier: 'approve',
                hard_gate: true,
              },
              {
                id: 'vcs-publish',
                intent_ids: ['vcs.publish'],
                decision_types: [],
                min_assurance: 'A1',
                effective_tier: 'notify',
                hard_gate: false,
              },
            ],
            autonomy_profile: {
              policy_loaded: true,
              active_id: 'hotl_default',
              default_profile: 'hotl_default',
              notify_veto_window_minutes: 120,
              available_profiles: [
                { id: 'hotl_default', description: 'Autonomous-first (HOTL)' },
                { id: 'baseline', description: 'Legacy HITL' },
              ],
              rule_tiers: { 'vcs-publish': 'notify' },
              hard_gate: {
                intent_rules: ['secret-grant-access'],
                fallback_rules: ['fallback-dangerous-shell'],
                action_classes: ['secret_mutation'],
              },
              relaxed_escalations: ['score'],
            },
            members: [],
            current_identity: null,
            viewer_member_id: null,
          }),
          { status: 200 }
        );
      })
    );

    const { container, unmount } = await mountAndFlush(
      createElement(GovernanceSection, { t, selectedTenant: 'acme' })
    );
    try {
      expect(requestedUrls).toContain('/api/governance-overview?tenant=acme');
      const html = serializeFake(container);
      expect(html).toContain('HOTL autonomy profile');
      expect(html).toContain('hotl_default');
      expect(html).toContain('Veto window: 120 min');
      expect(html).toContain('Hard Gate');
      expect(html).toContain('Notify + Veto');
    } finally {
      await unmount();
    }
  });

  it('renders ReasoningSection local Ollama probe and executes probe-local', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/llm-selection') {
          return new Response(
            JSON.stringify({
              ok: true,
              preferences: { provider: 'ollama', model_id: 'qwen3:8b' },
              candidates: [
                {
                  provider: 'ollama',
                  display_name: 'Ollama',
                  status: 'ready',
                  selectable: true,
                  model_ids: ['qwen3:8b'],
                  reason: 'ready',
                  setup: { kind: 'endpoint', env_names: ['KYBERION_OLLAMA_URL'] },
                },
              ],
              task_model_routing: {
                default: { tier: 'standard', effort: 'medium', model_id: 'openai:gpt-5.6-terra' },
                feedback: { minimum_gain: 0.1, low_risk_trial_interval: 8 },
                phases: {
                  mechanical: { tier: 'small', effort: 'low', model_id: 'openai:gpt-5.6-luna' },
                  plan: { tier: 'large', effort: 'high', model_id: 'openai:gpt-5.6-sol' },
                },
              },
            }),
            { status: 200 }
          );
        }
        if (url === '/api/llm-selection/probe-local' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              probe: {
                status: 'passed',
                provider: 'ollama',
                model: 'qwen3:8b',
                next_step: 'The loopback endpoint returned 42.',
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    const { container, unmount } = await mountAndFlush(
      createElement(ReasoningSection, { locale: 'en' })
    );
    try {
      const btn = findButton(container, 'Test local Ollama');
      expect(btn).toBeTruthy();
      await act(async () => {
        fireEvent(btn!, 'click');
      });
      await act(async () => {
        await Promise.resolve();
      });
      const html = serializeFake(container);
      expect(html).toContain('Local test passed');
      expect(html).toContain('The loopback endpoint returned 42.');
      expect(html).toContain('Task model routing');
      expect(html).toContain('openai:gpt-5.6-sol');
      expect(html).toContain('pnpm kyberion reasoning stats --mission-id');
    } finally {
      await unmount();
    }
  });

  it('renders AutonomyProfileCard standalone with tier counts', () => {
    const html = renderToStaticMarkup(
      withKit(
        createElement(AutonomyProfileCard, {
          t,
          profile: {
            policy_loaded: true,
            active_id: 'hotl_default',
            default_profile: 'hotl_default',
            notify_veto_window_minutes: 120,
            available_profiles: [{ id: 'hotl_default' }],
            rule_tiers: { 'vcs-publish': 'notify' },
            hard_gate: {
              intent_rules: ['secret-grant-access'],
              fallback_rules: [],
              action_classes: ['secret_mutation'],
            },
            relaxed_escalations: [],
          },
          rules: [
            {
              id: 'secret-grant-access',
              intent_ids: ['secret.grant'],
              decision_types: [],
              min_assurance: 'A3',
              effective_tier: 'approve',
              hard_gate: true,
            },
            {
              id: 'vcs-publish',
              intent_ids: ['vcs.publish'],
              decision_types: [],
              min_assurance: 'A1',
              effective_tier: 'notify',
              hard_gate: false,
            },
          ],
        })
      )
    );
    expect(html).toContain('hotl_default');
    expect(html).toContain('Veto window: 120 min');
    expect(html).toContain('secret-grant-access');
  });
});
