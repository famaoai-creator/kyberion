import { safeReadFile } from '@agent/core/secure-io';
import * as path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// Pure inbox / send helpers shared by the Side Panel and the service worker
// (tools/adf-replay-extension/bridge-inbox.js). They decide which controls an
// inbox card may show, so the "no approve button" and "observe_tab is never
// auto-answered" guarantees are pinned here.

type InboxModel = Record<string, any>;
let model: InboxModel;

const RID = 'BBR-12345678-1234-4234-8234-123456789abc';
const scrub = (value: unknown) =>
  String(value ?? '').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[REDACTED:EMAIL_ADDRESS]');

function request(kind: string, payload: any, overrides: Record<string, unknown> = {}) {
  return {
    request_id: RID,
    request_kind: kind,
    created_at: '2026-10-31T00:00:00.000Z',
    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    requested_by: { actor_id: 'agent-1' },
    scope: { tier: 'confidential', tenant_slug: 'acme' },
    payload,
    status: 'delivered',
    ...overrides,
  };
}

beforeAll(async () => {
  await import('../tools/adf-replay-extension/bridge-inbox.js');
  model = (globalThis as any).KyberionBridgeInbox;
});

describe('Browser Bridge inbox model', () => {
  it('offers respond / decline for observe and infer requests', () => {
    const observe = model.describeRequest(
      request('observe_tab', {
        purpose: '在庫を確認',
        mode: 'text',
        allowed_origins: ['https://shop.example'],
      })
    );
    expect(observe.controls).toEqual(['respond', 'decline']);
    expect(observe.lines.join('\n')).toContain('https://shop.example');
    expect(observe.scope).toBe('confidential / acme');
    expect(
      model.describeRequest(request('local_infer', { task: 'summarize', input: 'x' })).controls
    ).toEqual(['respond', 'decline']);
  });

  it('shows the approve command for approval_pending and never an approve control', () => {
    const view = model.describeRequest(
      request('notify', {
        level: 'approval_pending',
        title: '送信の承認',
        body: 'b',
        approval_request_id: 'APR-42',
      })
    );
    expect(view.command).toBe('pnpm kyberion approvals --approve APR-42');
    expect(view.controls).toEqual(['copy_command', 'dismiss']);
    expect(view.controls).not.toContain('respond');
    expect(view.controls).not.toContain('acknowledge');
    expect(view.levelLabel).toBe('承認待ち');

    const unsafe = model.describeRequest(
      request('notify', {
        level: 'approval_pending',
        title: 't',
        body: 'b',
        approval_request_id: 'APR-1; rm -rf /',
      })
    );
    expect(unsafe.command).toBeNull();
    expect(unsafe.controls).toEqual(['dismiss']);
  });

  it('shows copyable handoff resume for handoff_pending', () => {
    const cmd =
      'pnpm kyberion browser delegate handoff resume BOD-00000000-0000-4000-8000-000000000099 --observation "passkey or MFA completed"';
    const view = model.describeRequest(
      request('notify', {
        level: 'handoff_pending',
        title: 'パスキー／MFA の完了待ち',
        body: 'OS ダイアログを完了してから resume',
        resume_command: cmd,
      })
    );
    expect(view.command).toBe(cmd);
    expect(view.controls).toEqual(['copy_command', 'acknowledge']);
    expect(view.levelLabel).toBe('人手対応待ち');

    const bad = model.describeRequest(
      request('notify', {
        level: 'handoff_pending',
        title: 't',
        body: 'b',
        resume_command: 'rm -rf /',
      })
    );
    expect(bad.command).toBeNull();
    expect(bad.controls).toEqual(['acknowledge']);
  });

  it('acknowledges info / progress notices and spells out their level', () => {
    const progress = model.describeRequest(
      request('notify', {
        level: 'progress',
        title: 't',
        body: 'b',
        progress: { done: 2, total: 5 },
      })
    );
    expect(progress.controls).toEqual(['acknowledge']);
    expect(progress.levelLabel).toBe('進捗');
    expect(progress.lines).toContain('進捗: 2 / 5');
  });

  it('read-only approval summaries only ever offer copying the command', () => {
    const view = model.describeApproval({
      request_id: 'APR-9',
      title: 'Deploy',
      risk: 'high',
      approve_command: 'pnpm kyberion approvals --approve APR-9',
    });
    expect(view.controls).toEqual(['copy_command']);
    expect(view.riskLabel).toBe('高リスク');
  });

  it('offers capture form + decline for credential_capture (never auto)', () => {
    const view = model.describeRequest(
      request('credential_capture', {
        origin: 'https://www.satofull.jp',
        purpose: 'さとふるログイン',
        username_hint: 'donor@example.com',
      })
    );
    expect(view.kindLabel).toBe('サイト認証情報の入力');
    expect(view.controls).toEqual(['capture_form', 'decline']);
    expect(view.captureOrigin).toBe('https://www.satofull.jp');
    expect(view.usernameHint).toBe('donor@example.com');
    expect(
      model.isActionable(request('credential_capture', { origin: 'https://x.test', purpose: 'p' }))
    ).toBe(true);
    expect(
      model.shouldAutoRespond(
        request('credential_capture', { origin: 'https://x.test', purpose: 'p' }),
        true
      )
    ).toBe(false);
  });

  describe('gate kinds (APPR-04)', () => {
    it('classifies by request_kind / level / approval gate_kind, never by text', () => {
      expect(model.GATE_KINDS).toEqual([
        'browser_operator_confirm',
        'credential_capture',
        'handoff_pending',
        'approval_pending',
      ]);
      expect(model.gateKindOf(request('credential_capture', { origin: 'https://x.test' }))).toBe(
        'credential_capture'
      );
      expect(model.gateKindOf(request('notify', { level: 'handoff_pending' }))).toBe(
        'handoff_pending'
      );
      expect(model.gateKindOf(request('notify', { level: 'approval_pending' }))).toBe(
        'approval_pending'
      );
      expect(
        model.gateKindOf(request('notify', { level: 'info', title: 'mfa passkey' }))
      ).toBeNull();
      expect(model.gateKindOf(request('observe_tab', { purpose: 'approval' }))).toBeNull();
      expect(model.gateKindOfApproval({ gate_kind: 'browser_operator_confirm' })).toBe(
        'browser_operator_confirm'
      );
      expect(model.gateKindOfApproval({ title: 'browser-operator-confirm' })).toBe(
        'approval_pending'
      );
      expect(
        model.describeApproval({ request_id: 'A', gate_kind: 'browser_operator_confirm' }).gateKind
      ).toBe('browser_operator_confirm');
    });

    it('counts open gates once: an approval announced by a notify is not counted twice', () => {
      const gates = model.openGates(
        [
          request('notify', {
            level: 'approval_pending',
            approval_request_id: 'APR-1',
            title: 't',
          }),
          request('notify', {
            level: 'approval_pending',
            approval_request_id: 'APR-2',
            title: 't',
          }),
          request('credential_capture', { origin: 'https://x.test' }),
          // Expired requests never count.
          request(
            'credential_capture',
            { origin: 'https://x.test' },
            { expires_at: '2020-01-01T00:00:00.000Z' }
          ),
        ],
        [
          { request_id: 'APR-1', gate_kind: 'browser_operator_confirm' },
          { request_id: 'APR-2' },
          { request_id: 'APR-3' },
        ]
      );
      expect(gates.map((g: { kind: string; count: number }) => [g.kind, g.count])).toEqual([
        ['browser_operator_confirm', 1],
        ['credential_capture', 1],
        ['approval_pending', 2],
      ]);
      expect(model.gateBannerText(gates)).toBe(
        '受信で対応待ち: ブラウザ操作の確認待ち 1 件 / サイト認証情報の入力待ち 1 件 / 承認待ち 2 件'
      );
      expect(model.gateBannerText([])).toBe('');
    });
  });

  it('auto-responds only to local_infer, and only when opted in', () => {
    const infer = request('local_infer', { task: 'summarize', input: 'x' });
    const observe = request('observe_tab', { purpose: 'p', mode: 'text' });
    expect(model.shouldAutoRespond(infer, false)).toBe(false);
    expect(model.shouldAutoRespond(infer, undefined)).toBe(false);
    expect(model.shouldAutoRespond(infer, true)).toBe(true);
    expect(model.shouldAutoRespond(observe, true)).toBe(false);
  });

  it('counts actionable items for the badge and treats past expiry as expired', () => {
    const items = [
      request('observe_tab', { purpose: 'p', mode: 'text' }),
      request('local_infer', { task: 'summarize', input: 'x' }),
      request('notify', {
        level: 'approval_pending',
        title: 't',
        body: 'b',
        approval_request_id: 'A',
      }),
      request('notify', { level: 'info', title: 't', body: 'b' }),
    ];
    expect(model.badgeCount(items)).toBe(3);
    expect(model.isExpired({ expires_at: new Date(Date.now() - 1).toISOString() })).toBe(true);
    expect(model.isExpired({ expires_at: 'not a date' })).toBe(true);
    expect(model.remainingLabel(new Date(Date.now() - 1).toISOString())).toBe('期限切れ');
  });

  it('caps and scrubs WebMCP tools to names, descriptions and input keys', () => {
    const raw = Array.from({ length: 70 }, (_, index) => ({
      name: `t${index}`,
      description: `mail a${index}@example.com`,
      input_keys: Array.from({ length: 40 }, (_, key) => `k${key}`),
      execute: () => 'never',
    }));
    const { tools, truncated } = model.sanitizeWebMcpTools(raw, scrub);
    expect(tools).toHaveLength(50);
    expect(truncated).toBe(true);
    expect(tools[0]).toEqual({
      name: 't0',
      description: 'mail [REDACTED:EMAIL_ADDRESS]',
      input_keys: Array.from({ length: 32 }, (_, key) => `k${key}`),
    });
    expect(Object.keys(tools[0])).not.toContain('execute');
  });
});

describe('Browser Bridge send form', () => {
  const base = {
    mode: 'knowledge',
    tier: 'personal',
    title: 'Example',
    urlOrigin: 'https://example.com/path?q=1',
    text: '本文',
    selectionOnly: true,
  };

  it('defaults to personal and sends only the origin', () => {
    const built = model.buildSendPagePayload({ ...base, tier: undefined });
    expect(built.ok).toBe(true);
    expect(built.payload).toEqual({
      type: 'send_page',
      mode: 'knowledge',
      tier: 'personal',
      title: 'Example',
      url_origin: 'https://example.com',
      text: '本文',
      selection_only: true,
    });
  });

  it('requires a tenant for confidential and an explicit confirmation for public', () => {
    expect(model.buildSendPagePayload({ ...base, tier: 'confidential' }).ok).toBe(false);
    expect(
      model.buildSendPagePayload({ ...base, tier: 'confidential', tenantSlug: 'Acme' }).payload
    ).toMatchObject({ tier: 'confidential', tenant_slug: 'acme' });
    expect(model.buildSendPagePayload({ ...base, tier: 'public' }).ok).toBe(false);
    expect(
      model.buildSendPagePayload({ ...base, tier: 'public', confirmPublic: true }).payload
    ).toMatchObject({ tier: 'public', confirm_public: true });
  });

  it('rejects empty, oversized and non-http(s) sends', () => {
    expect(model.buildSendPagePayload({ ...base, text: '  ' }).ok).toBe(false);
    expect(model.buildSendPagePayload({ ...base, text: 'x'.repeat(30_001) }).ok).toBe(false);
    expect(model.buildSendPagePayload({ ...base, urlOrigin: 'file:///etc/passwd' }).ok).toBe(false);
    expect(model.buildSendPagePayload({ ...base, note: 'x'.repeat(1_001) }).ok).toBe(false);
  });
});

describe('Browser Bridge side panel inbox wiring', () => {
  const source = String(
    safeReadFile(path.resolve(__dirname, '../tools/adf-replay-extension/sidepanel.js'), {
      encoding: 'utf8',
    })
  );

  it('auto-answers through the model gate and keeps Built-in AI in the panel', () => {
    expect(source).toMatch(/InboxModel\.shouldAutoRespond\(item, inbox\.localInferAuto === true\)/);
    expect(source).toContain('aiAdapter().runLocalTask(');
    // observe_tab is answered only from the click handler, flagged as a user action.
    const observeCalls = source.match(/userAction: true/g) || [];
    expect(observeCalls).toHaveLength(1);
  });

  it('opens a sidepanel port so the service worker can fast-poll', () => {
    expect(source).toContain("chrome.runtime.connect({ name: 'sidepanel' })");
  });

  /**
   * Evaluate the real notice / gate-banner functions from sidepanel.js against
   * stub DOM elements and spies, so "never auto-switch tabs" is observed
   * behaviour rather than a comment in the source.
   */
  function loadNoticeHarness() {
    const extract = (name: string): string => {
      const start = source.indexOf(`function ${name}(`);
      expect(start, `function ${name} present`).toBeGreaterThanOrEqual(0);
      const end = source.indexOf('\n}\n', start);
      return source.slice(start, end + 3);
    };
    const el = () => ({
      textContent: '',
      className: '',
      hidden: false,
      classList: { toggle: vi.fn() },
    });
    const elements = {
      notice: el(),
      liveGateBanner: el(),
      liveGateBannerText: el(),
      liveGateOpenLive: el(),
      liveGateOpenInbox: el(),
      connectionSummary: el(),
    };
    const spies = {
      selectTab: vi.fn(),
      openProcedures: vi.fn(),
      tabsUpdate: vi.fn(),
      windowsUpdate: vi.fn(),
      focus: vi.fn(),
    };
    const factory = new Function(
      'elements',
      'state',
      'spies',
      `let lastGateNotice = '';
       let structuredGateText = '';
       let lastError = null;
       const InboxModel = globalThis.KyberionBridgeInbox;
       const selectTab = (...a) => spies.selectTab(...a);
       const openProcedures = (...a) => spies.openProcedures(...a);
       const chrome = { tabs: { update: spies.tabsUpdate }, windows: { update: spies.windowsUpdate } };
       ${[
         'isHostPermissionGate',
         'isMfaOrHandoffGate',
         'updateLiveGateBanner',
         'updateStructuredGateBanner',
         'showNotice',
         'updateConnectionSummary',
       ]
         .map(extract)
         .join('\n')}
       return { showNotice, updateStructuredGateBanner, getGate: () => lastGateNotice, getError: () => lastError };`
    );
    const api = factory(
      elements,
      { current: { connected: { origin: 'https://example.com' } } },
      spies
    ) as {
      showNotice: (message: string, kind?: string) => void;
      updateStructuredGateBanner: (requests: unknown[], approvals: unknown[]) => void;
      getGate: () => string;
      getError: () => string | null;
    };
    return { api, elements, spies };
  }

  it('never auto-switches tabs on gate notices: banner + CTA only (APPR-03)', () => {
    const { api, elements, spies } = loadNoticeHarness();

    api.showNotice('need_host_permission: https://example.com', 'error');
    expect(elements.liveGateBannerText.textContent).toContain('need_host_permission');
    expect(elements.liveGateOpenLive.hidden).toBe(false);
    expect(elements.liveGateOpenInbox.hidden).toBe(true);
    expect(elements.connectionSummary.textContent).toContain('要サイト許可');

    api.showNotice('mfa_in_progress: waiting for the passkey', 'info');
    expect(elements.liveGateOpenInbox.hidden).toBe(false);
    expect(elements.liveGateOpenLive.hidden).toBe(true);
    expect(elements.connectionSummary.textContent).toContain('人手対応待ち');

    // The gate banner survives an unrelated notice and clears only on success.
    api.showNotice('saved', 'info');
    expect(api.getGate()).toContain('mfa_in_progress');
    api.showNotice('done', 'success');
    expect(api.getGate()).toBe('');
    expect(elements.liveGateBannerText.textContent).toBe('');

    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  });

  it('banner covers approval, confirm, sign-in and handoff by structured kind, no tab switch (APPR-04)', () => {
    const { api, elements, spies } = loadNoticeHarness();
    const requests = [
      // Text that would fool a regex: the kind comes from request_kind / level only.
      request('notify', {
        level: 'info',
        title: 'passkey MFA handoff need_host_permission',
        body: '',
      }),
      request('credential_capture', { origin: 'https://shop.example', purpose: 'sign in' }),
      request('notify', {
        level: 'handoff_pending',
        title: 'Resume',
        body: '',
        resume_command: 'pnpm kyberion browser delegate handoff resume BOD-x --observation "x"',
      }),
      request('notify', {
        level: 'approval_pending',
        title: 'Submit',
        body: '',
        approval_request_id: 'APR-confirm',
      }),
    ];
    const approvals = [
      { request_id: 'APR-confirm', title: 'Submit', gate_kind: 'browser_operator_confirm' },
      { request_id: 'APR-plain', title: 'handoff resume passkey' },
    ];
    api.updateStructuredGateBanner(requests, approvals);
    const text = elements.liveGateBannerText.textContent;
    expect(text).toContain('ブラウザ操作の確認待ち 1 件');
    expect(text).toContain('サイト認証情報の入力待ち 1 件');
    expect(text).toContain('人手対応待ち 1 件');
    expect(text).toContain('承認待ち 1 件');
    // Opt-in CTA only: the inbox button is shown, nothing switched tabs.
    expect(elements.liveGateOpenInbox.hidden).toBe(false);
    expect(elements.liveGateOpenLive.hidden).toBe(true);
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();

    // Gates resolved → the banner empties.
    api.updateStructuredGateBanner([], []);
    expect(elements.liveGateBannerText.textContent).toBe('');
    expect(elements.liveGateOpenInbox.hidden).toBe(true);
  });

  it('a text gate (host permission) outranks the structured banner and clears back to it', () => {
    const { api, elements } = loadNoticeHarness();
    api.updateStructuredGateBanner(
      [request('credential_capture', { origin: 'https://x.test', purpose: 'p' })],
      []
    );
    expect(elements.liveGateBannerText.textContent).toContain('サイト認証情報の入力待ち');
    api.showNotice('need_host_permission: https://x.test', 'error');
    expect(elements.liveGateBannerText.textContent).toContain('need_host_permission');
    expect(elements.liveGateOpenLive.hidden).toBe(false);
    api.showNotice('done', 'success');
    expect(elements.liveGateBannerText.textContent).toContain('サイト認証情報の入力待ち');
  });

  it('restores the primary tab from session storage and keeps inert panels out of the tab order', () => {
    expect(source).toContain("PRIMARY_TAB_STORAGE_KEY = 'browserBridgePrimaryTab'");
    expect(source).toContain('chrome.storage.session.set');
    expect(source).toContain('chrome.storage.session.get(PRIMARY_TAB_STORAGE_KEY)');
    expect(source).toMatch(/panel\.hidden = !active/);
    expect(source).toMatch(/panel\.inert = !active/);
    expect(source).toContain('function openProcedures');
    expect(source).toContain('function updateConnectionSummary');
  });
});

describe('Browser Bridge inspection hand-off payload', () => {
  const inspection = {
    url: 'https://user:pw@example.com/form?token=abc#x',
    title: 'Form for jane@example.com',
    headings: [{ level: 'H2', text: 'Contact' }],
    inputs: [{ tag: 'INPUT', type: 'Email', name: 'mail', value: 'secret@example.com' }],
    buttons: [{ text: 'Send', disabled: true }, { text: '' }],
    links: [
      { text: 'Docs', href: 'https://example.com/docs?ref=1' },
      { text: 'Bad', href: 'javascript:alert(1)' },
    ],
    textExcerpt: 'Write to jane@example.com',
  };

  it('scrubs, bounds and strips values and query strings', () => {
    const built = model.buildSubmitInspectionPayload(inspection, scrub, 'ABC234');
    expect(built.ok).toBe(true);
    expect(built.payload.type).toBe('submit_inspection');
    expect(built.payload.pairing_code).toBe('ABC234');
    const sent = built.payload.inspection;
    expect(sent.url).toBe('https://example.com/form');
    expect(sent.origin).toBe('https://example.com');
    expect(sent.title).toBe('Form for [REDACTED:EMAIL_ADDRESS]');
    expect(sent.headings).toEqual([{ level: 'h2', text: 'Contact' }]);
    expect(sent.inputs).toEqual([{ tag: 'input', type: 'email', name: 'mail' }]);
    expect(sent.buttons).toEqual([{ text: 'Send', disabled: true }]);
    expect(sent.links).toEqual([{ text: 'Docs', href: 'https://example.com/docs' }]);
    expect(sent.textExcerpt).toBe('Write to [REDACTED:EMAIL_ADDRESS]');

    const many = model.buildSubmitInspectionPayload(
      { ...inspection, links: Array.from({ length: 100 }, () => inspection.links[0]) },
      scrub,
      'ABC234'
    );
    expect(many.payload.inspection.links).toHaveLength(40);
  });

  it('refuses without a scrubber or with a non-http page', () => {
    expect(model.buildSubmitInspectionPayload(inspection, undefined, 'ABC234').ok).toBe(false);
    expect(
      model.buildSubmitInspectionPayload(
        { ...inspection, url: 'file:///etc/passwd' },
        scrub,
        'ABC234'
      ).ok
    ).toBe(false);
    expect(model.buildSubmitInspectionPayload(null, scrub, 'ABC234').ok).toBe(false);
  });

  it('requires a well-formed pairing code', () => {
    expect(model.buildSubmitInspectionPayload(inspection, scrub, '').ok).toBe(false);
    expect(model.buildSubmitInspectionPayload(inspection, scrub, 'ABC23O').ok).toBe(false);
    expect(
      model.buildSubmitInspectionPayload(inspection, scrub, 'abc 234').payload.pairing_code
    ).toBe('ABC234');
    expect(model.normalizePairingCode('abc-234')).toBe('ABC234');
  });
});
