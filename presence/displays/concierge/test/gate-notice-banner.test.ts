import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installFakeDom } from '../../../../libs/shared-ui/vanilla/fake-dom.test-support.js';
import { assertGateNoticeDidNotYank, createGateNotice } from '@agent/core/surface/gate-notice';

// APPR-02 / ONB-01/02: the shell banner announces a gate politely and never
// moves the operator. Every navigation entry point is spied; none may fire.

const nav = vi.hoisted(() => ({
  pathname: '/work',
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
  },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
  redirect: vi.fn(),
}));
vi.mock('../src/lib/use-concierge-i18n', () => ({
  useConciergeI18n: () => ({ locale: 'en', t: (key: string) => key }),
}));
import { GateNoticeBanner, GateNoticeBannerHost } from '../src/app/gate-notice-banner';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let dom: ReturnType<typeof installFakeDom>;
let client: typeof import('react-dom/client');
let unmount: (() => void) | undefined;
const history = { pushState: vi.fn(), replaceState: vi.fn(), back: vi.fn(), forward: vi.fn() };
const location = {
  href: 'http://localhost/work',
  protocol: 'http:',
  assign: vi.fn(),
  replace: vi.fn(),
};

beforeAll(async () => {
  dom = installFakeDom({
    history,
    location,
    sessionStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    localStorage: { getItem: () => null, setItem: vi.fn() },
  });
  client = await import('react-dom/client');
});
beforeEach(() => {
  nav.pathname = '/work';
  vi.clearAllMocks();
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});
afterAll(() => dom.restore());

const flush = () =>
  act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });

function stubApis(options: {
  total?: number;
  overdue?: number;
  byGateKind?: Record<string, number>;
  onboarded?: boolean;
  fail?: boolean;
}) {
  const fetchMock = vi.fn(async (url: string) => {
    if (options.fail) return json({ ok: false }, 500);
    if (url.startsWith('/api/v1/needs-you/summary')) {
      return json({
        ok: true,
        total: options.total ?? 0,
        overdue: options.overdue ?? 0,
        byReason: {},
        ...(options.byGateKind ? { byGateKind: options.byGateKind } : {}),
      });
    }
    if (url.startsWith('/api/me')) return json({ ok: true, onboarded: options.onboarded ?? true });
    return json({ ok: false }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function mountHost() {
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = client.createRoot(container as unknown as Element);
  act(() => root.render(createElement(GateNoticeBannerHost)));
  unmount = () => act(() => root.unmount());
  await flush();
  return container;
}

function navigationCalls(): string[] {
  const spies: Array<[string, { mock: { calls: unknown[][] } }]> = [
    ['router.push', nav.router.push],
    ['router.replace', nav.router.replace],
    ['router.back', nav.router.back],
    ['router.forward', nav.router.forward],
    ['router.refresh', nav.router.refresh],
    ['history.pushState', history.pushState],
    ['history.replaceState', history.replaceState],
    ['location.assign', location.assign],
    ['location.replace', location.replace],
  ];
  return spies.filter(([, spy]) => spy.mock.calls.length > 0).map(([name]) => name);
}

describe('GateNoticeBanner (presentational)', () => {
  it('is a polite status region with an opt-in link, and renders nothing when empty', () => {
    const notice = createGateNotice({
      id: 'n1',
      kind: 'human_actuation',
      severity: 'warn',
      title: 'CAPTCHA waiting',
      body: 'Solve it in the browser',
      source: 'browser-operator',
      cta: { label: 'Open', href: '/inbox' },
    });
    const markup = renderToStaticMarkup(
      createElement(GateNoticeBanner, { notices: [notice], locale: 'en' })
    );
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('data-gate-kind="human_actuation"');
    expect(markup).toContain('data-severity="warn"');
    expect(markup).toContain('href="/inbox"');
    expect(markup).toContain('CAPTCHA waiting');
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain('autofocus');
    expect(
      renderToStaticMarkup(createElement(GateNoticeBanner, { notices: [], locale: 'en' }))
    ).toBe('');
  });

  it('shows a command CTA as copyable text instead of a link', () => {
    const notice = createGateNotice({
      id: 'n2',
      kind: 'handoff_pending',
      severity: 'info',
      title: 'Resume when ready',
      source: 'browser-operator',
      cta: { label: 'Resume', command: 'pnpm kyberion browser delegate handoff resume BOD-1' },
    });
    const markup = renderToStaticMarkup(
      createElement(GateNoticeBanner, { notices: [notice], locale: 'en' })
    );
    expect(markup).toContain('<code>pnpm kyberion browser delegate handoff resume BOD-1</code>');
    expect(markup).not.toContain('<a ');
  });
});

describe('GateNoticeBannerHost — no yank', () => {
  it('announces needs-you and onboarding gates without any navigation', async () => {
    const fetchMock = stubApis({ total: 3, overdue: 1, onboarded: false });
    const container = await mountHost();
    const region = container.querySelector('[role="status"]');
    expect(region).not.toBeNull();
    expect(region!.getAttribute('aria-live')).toBe('polite');
    const kinds = container
      .querySelectorAll('[data-gate-kind]')
      .map((el) => el.getAttribute('data-gate-kind'));
    expect(kinds).toEqual(['needs_onboarding', 'approval_pending']);
    const hrefs = container.querySelectorAll('a').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/setup', '/inbox']);
    expect(region!.textContent).toContain('3 waiting for your decision');
    expect(fetchMock).toHaveBeenCalled();

    // The invariant: a gate arriving mid-task never moves the operator.
    expect(navigationCalls()).toEqual([]);
    expect(() => assertGateNoticeDidNotYank(navigationCalls())).not.toThrow();
  });

  it('announces a browser-operator confirm and a handoff as their own kinds (BR-P2-07)', async () => {
    stubApis({
      total: 3,
      overdue: 0,
      onboarded: true,
      byGateKind: { approval_pending: 1, browser_operator_confirm: 1, handoff_pending: 1 },
    });
    const container = await mountHost();
    expect(
      container.querySelectorAll('[data-gate-kind]').map((el) => el.getAttribute('data-gate-kind'))
    ).toEqual(['approval_pending', 'browser_operator_confirm', 'handoff_pending']);
    const text = container.querySelector('[role="status"]')!.textContent;
    expect(text).toContain('1 browser action waiting for your confirmation');
    expect(text).toContain('1 browser task waiting for you to step in');
    expect(container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual([
      '/inbox',
      '/inbox?reason=approval',
      '/inbox?reason=clarification',
    ]);
    expect(navigationCalls()).toEqual([]);
  });

  it('shows only the needs-you gate when onboarded, and nothing when nothing waits', async () => {
    stubApis({ total: 2, onboarded: true });
    let container = await mountHost();
    expect(
      container.querySelectorAll('[data-gate-kind]').map((el) => el.getAttribute('data-gate-kind'))
    ).toEqual(['approval_pending']);
    expect(navigationCalls()).toEqual([]);
    unmount?.();

    stubApis({ total: 0, onboarded: true });
    container = await mountHost();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(navigationCalls()).toEqual([]);
  });

  it('stays silent when the reads fail (advisory) and does not redirect', async () => {
    stubApis({ fail: true });
    const container = await mountHost();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(navigationCalls()).toEqual([]);
  });

  it('does not read or render on the destination route', async () => {
    nav.pathname = '/inbox';
    const fetchMock = stubApis({ total: 5, onboarded: false });
    const container = await mountHost();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(navigationCalls()).toEqual([]);
  });

  it('the yank assertion trips when a notice would navigate', () => {
    expect(() => assertGateNoticeDidNotYank(['router.push'])).toThrow(/GATE_NOTICE_YANK/);
  });
});
