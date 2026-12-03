const state = { current: null };

// Single-flight guard: native-host calls take seconds (node cold start), and
// without feedback users double-click — spawning concurrent hosts. One action
// at a time; the active button shows a busy spinner and label.
let actionBusy = false;
const builtInAiReady = new Set();
let lastScenarioCandidate = null;
let lastScenarioPageKey = null;
// A failed action's message stays visible until the NEXT successful action —
// re-renders from background broadcasts must not silently replace it with a
// stale success notice.
let lastError = null;

function bindAction(button, handler, options = {}) {
  button.addEventListener('click', async (event) => {
    if (actionBusy) {
      showNotice('処理中です。完了までお待ちください。', 'busy');
      return;
    }
    actionBusy = true;
    const originalLabel = button.textContent;
    button.classList.add('is-busy');
    button.disabled = true;
    if (options.busyLabel) button.textContent = options.busyLabel;
    showNotice(options.busyNotice || '実行しています…', 'busy');
    try {
      await handler(event);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      showNotice(lastError, 'error');
    } finally {
      actionBusy = false;
      button.classList.remove('is-busy');
      button.disabled = false;
      if (options.busyLabel) button.textContent = originalLabel;
      // Recompute managed disabled states (and the notice) from current state.
      render(state.current);
    }
  });
}

const PRIMARY_TAB_STORAGE_KEY = 'browserBridgePrimaryTab';
let lastGateNotice = '';
// Structured inbox gates (APPR-04): kinds counted from request_kind / notify level /
// approval gate_kind — never from notice text. Shown when no text gate is active.
let structuredGateText = '';

const elements = {
  connectionStatus: document.querySelector('#connection-status'),
  connectionTitle: document.querySelector('#connection-title'),
  connectionOrigin: document.querySelector('#connection-origin'),
  connectionSummary: document.querySelector('#connection-summary'),
  liveGateBanner: document.querySelector('#live-gate-banner'),
  liveGateBannerText: document.querySelector('#live-gate-banner-text'),
  liveGateOpenLive: document.querySelector('#live-gate-open-live'),
  liveGateOpenInbox: document.querySelector('#live-gate-open-inbox'),
  connectButton: document.querySelector('#connect-button'),
  mandateGrantBlock: document.querySelector('#mandate-grant-block'),
  mandateGrantButton: document.querySelector('#mandate-grant-button'),
  mandateGrantStatus: document.querySelector('#mandate-grant-status'),
  disconnectButton: document.querySelector('#disconnect-button'),
  startRecordingButton: document.querySelector('#start-recording-button'),
  resumeRecordingButton: document.querySelector('#resume-recording-button'),
  stopRecordingButton: document.querySelector('#stop-recording-button'),
  extractionModeButton: document.querySelector('#extraction-mode-button'),
  conditionalModeButton: document.querySelector('#conditional-mode-button'),
  discardLastButton: document.querySelector('#discard-last-button'),
  recordingCount: document.querySelector('#recording-count'),
  omittedCount: document.querySelector('#omitted-count'),
  recordingActions: document.querySelector('#recording-actions'),
  reviewSummary: document.querySelector('#review-summary'),
  reviewActions: document.querySelector('#review-actions'),
  finalizeReviewButton: document.querySelector('#finalize-review-button'),
  rejectDraftButton: document.querySelector('#reject-draft-button'),
  draftPreview: document.querySelector('#draft-preview'),
  handoffStatus: document.querySelector('#handoff-status'),
  handoffSteps: document.querySelector('#handoff-steps'),
  executionInputs: document.querySelector('#execution-inputs'),
  executionInputsFields: document.querySelector('#execution-inputs-fields'),
  procedureRegistration: document.querySelector('#procedure-registration'),
  procedureIdInput: document.querySelector('#procedure-id-input'),
  intentPhrasesInput: document.querySelector('#intent-phrases-input'),
  registerProcedureButton: document.querySelector('#register-procedure-button'),
  procedureRegistrationStatus: document.querySelector('#procedure-registration-status'),
  executionResults: document.querySelector('#execution-results'),
  observationBlock: document.querySelector('#observation-block'),
  observationSummary: document.querySelector('#observation-summary'),
  observationPreview: document.querySelector('#observation-preview'),
  reportQuestionInput: document.querySelector('#report-question-input'),
  generateReportButton: document.querySelector('#generate-report-button'),
  observationReportBody: document.querySelector('#observation-report-body'),
  preflightButton: document.querySelector('#preflight-button'),
  copyDraftButton: document.querySelector('#copy-draft-button'),
  requestExecutionButton: document.querySelector('#request-execution-button'),
  notice: document.querySelector('#notice'),
  // Intent tab
  intentInput: document.querySelector('#intent-input'),
  intentResolveButton: document.querySelector('#intent-resolve-button'),
  aiScenarioButton: document.querySelector('#ai-scenario-button'),
  aiScenarioStatus: document.querySelector('#ai-scenario-status'),
  aiScenarioResult: document.querySelector('#ai-scenario-result'),
  aiScenarioUseIntentButton: document.querySelector('#ai-scenario-use-intent-button'),
  aiRepairButton: document.querySelector('#ai-repair-button'),
  aiRepairStatus: document.querySelector('#ai-repair-status'),
  aiRepairResult: document.querySelector('#ai-repair-result'),
  aiPrepareButton: document.querySelector('#ai-prepare-button'),
  aiPrepareStatus: document.querySelector('#ai-prepare-status'),
  aiPageSummaryButton: document.querySelector('#ai-page-summary-button'),
  aiPageSummaryStatus: document.querySelector('#ai-page-summary-status'),
  aiPageSummary: document.querySelector('#ai-page-summary'),
  aiObservationSummaryButton: document.querySelector('#ai-observation-summary-button'),
  aiObservationSummaryStatus: document.querySelector('#ai-observation-summary-status'),
  aiObservationSummary: document.querySelector('#ai-observation-summary'),
  inspectPageButton: document.querySelector('#inspect-page-button'),
  inspectSendCliButton: document.querySelector('#inspect-send-cli-button'),
  inspectPairingRow: document.querySelector('#inspect-pairing-row'),
  inspectPairingInput: document.querySelector('#inspect-pairing-input'),
  inspectPageStatus: document.querySelector('#inspect-page-status'),
  inspectPageResult: document.querySelector('#inspect-page-result'),
  intentResult: document.querySelector('#intent-result'),
  intentOutcomeLabel: document.querySelector('#intent-outcome-label'),
  intentMatchedInfo: document.querySelector('#intent-matched-info'),
  intentProcedureId: document.querySelector('#intent-procedure-id'),
  intentConfidence: document.querySelector('#intent-confidence'),
  intentCandidates: document.querySelector('#intent-candidates'),
  intentExecuteButton: document.querySelector('#intent-execute-button'),
  intentRecordButton: document.querySelector('#intent-record-button'),
  intentRepairStatus: document.querySelector('#intent-repair-status'),
  intentRepairReason: document.querySelector('#intent-repair-reason'),
  intentRepairRecordButton: document.querySelector('#intent-repair-record-button'),
  intentRepairApplyButton: document.querySelector('#intent-repair-apply-button'),
  intentInputs: document.querySelector('#intent-inputs'),
  intentInputsFields: document.querySelector('#intent-inputs-fields'),
  intentRunButton: document.querySelector('#intent-run-button'),
  // Live tab: WebMCP discovery
  webmcpProbeButton: document.querySelector('#webmcp-probe-button'),
  webmcpStatus: document.querySelector('#webmcp-status'),
  webmcpTools: document.querySelector('#webmcp-tools'),
  // Inbox tab
  inboxTabCount: document.querySelector('#inbox-tab-count'),
  inboxStatus: document.querySelector('#inbox-status'),
  inboxLive: document.querySelector('#inbox-live'),
  inboxRefreshButton: document.querySelector('#inbox-refresh-button'),
  localInferAutoToggle: document.querySelector('#local-infer-auto-toggle'),
  inboxRequests: document.querySelector('#inbox-requests'),
  inboxEmpty: document.querySelector('#inbox-empty'),
  inboxApprovals: document.querySelector('#inbox-approvals'),
  inboxApprovalsEmpty: document.querySelector('#inbox-approvals-empty'),
  // Send tab
  sendLoadPageButton: document.querySelector('#send-load-page-button'),
  sendTenantRow: document.querySelector('#send-tenant-row'),
  sendTenantInput: document.querySelector('#send-tenant-input'),
  sendPublicConfirmRow: document.querySelector('#send-public-confirm-row'),
  sendPublicConfirm: document.querySelector('#send-public-confirm'),
  sendNoteLabel: document.querySelector('#send-note-label'),
  sendNoteInput: document.querySelector('#send-note-input'),
  sendSource: document.querySelector('#send-source'),
  sendPreview: document.querySelector('#send-preview'),
  sendSubmitButton: document.querySelector('#send-submit-button'),
  sendClearButton: document.querySelector('#send-clear-button'),
  sendResult: document.querySelector('#send-result'),
};

const PRIMARY_TABS = new Set(['live', 'inbox', 'send', 'procedures']);
const PROCEDURE_SUBTABS = new Set(['intent', 'record', 'review', 'run']);
const tabButtons = [...document.querySelectorAll('.primary-tabs .tab')];
const procTabButtons = [...document.querySelectorAll('.proc-tab-list .proc-tab')];

function wireTablist(buttons, onSelect) {
  buttons.forEach((tab, index) => {
    tab.addEventListener('click', () => onSelect(tab));
    tab.addEventListener('keydown', (event) => {
      const last = buttons.length - 1;
      const next =
        event.key === 'ArrowRight'
          ? (index + 1) % buttons.length
          : event.key === 'ArrowLeft'
            ? (index + last) % buttons.length
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? last
                : null;
      if (next === null) return;
      event.preventDefault();
      onSelect(buttons[next]);
      buttons[next].focus();
    });
  });
}

wireTablist(tabButtons, (tab) => selectTab(tab.dataset.tab));
wireTablist(procTabButtons, (tab) => selectProcedureSubTab(tab.dataset.procTab));
elements.liveGateOpenLive?.addEventListener('click', () => selectTab('live', { focusTab: true }));
elements.liveGateOpenInbox?.addEventListener('click', () => selectTab('inbox', { focusTab: true }));

// Intent tab wiring
bindAction(elements.intentResolveButton, resolveIntent, {
  busyLabel: '照合中',
  busyNotice: '登録済みの手順と照合しています…',
});
elements.intentInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !actionBusy) elements.intentResolveButton.click();
});
bindAction(
  elements.intentExecuteButton,
  () => startProcedure(state.current?.intentResolution?.best?.procedure_id),
  { busyLabel: '準備中…', busyNotice: '手順を準備しています…' }
);
bindAction(
  elements.intentRunButton,
  async () => {
    const procedureId = elements.intentInputs.dataset.procedureId;
    if (!procedureId) return showNotice('実行する手順が選択されていません。', 'error');
    if (
      !(await ensureHostPermission(
        state.current?.pendingProcedure?.origins || [state.current?.pendingProcedure?.origin]
      ))
    ) {
      return showNotice(
        'サイトへのアクセスが許可されませんでした。実行にはアクセス許可が必要です。',
        'error'
      );
    }
    openProcedures('run');
    await invoke('bridge:execute-procedure', {
      procedureId,
      origin: state.current?.connected?.origin,
      values: collectIntentInputValues(),
    });
  },
  { busyLabel: '実行中…', busyNotice: '手順を実行しています…' }
);
elements.intentRecordButton.addEventListener('click', () => {
  openProcedures('record');
  showNotice('Pattern A: 新しい操作を記録してください。');
});
elements.intentRepairRecordButton.addEventListener('click', () => {
  openProcedures('record');
  showNotice(
    '修正操作を記録してください。記録停止後、レビューで承認すると「修正を手順に反映」が押せます。'
  );
});
bindAction(
  elements.intentRepairApplyButton,
  async () => {
    const procedureId = state.current?.repairPending?.procedure_id;
    if (!procedureId) return showNotice('反映対象の修復がありません。', 'error');
    await invoke('bridge:apply-repair', { procedureId });
  },
  { busyLabel: '反映中…', busyNotice: '修正を手順に反映しています…' }
);

// #1: Pattern B start — ask the host what inputs are needed; if any, render
// fields and wait for the user before dispatching; otherwise execute directly.
async function startProcedure(procedureId) {
  if (!procedureId) return showNotice('実行する手順が選択されていません。', 'error');
  // Request the currently visible origin while the click's user activation is
  // definitely alive. A later target-origin request is only needed when the
  // procedure intentionally starts elsewhere.
  if (!(await ensureHostPermission())) {
    return showNotice(
      '現在のサイトへのアクセスが許可されませんでした。実行には許可が必要です。',
      'error'
    );
  }
  const prepared = await invoke('bridge:prepare-procedure', {
    procedureId,
    origin: state.current?.connected?.origin,
  });
  if (!prepared) return;
  const requestedOrigins = prepared.state?.pendingProcedure?.origins || [
    prepared.state?.pendingProcedure?.origin || state.current?.connected?.origin,
  ];
  if (!(await ensureHostPermission(requestedOrigins))) {
    return showNotice(
      '対象サイトへのアクセスが許可されませんでした。実行には対象 origin の許可が必要です。',
      'error'
    );
  }
  if (prepared.hasInputs) {
    renderIntentInputs(procedureId, prepared.inputs || []);
    showNotice('入力値を指定して「入力して実行」を押してください。');
    return;
  }
  openProcedures('run');
  await invoke('bridge:execute-procedure', {
    procedureId,
    origin: state.current?.connected?.origin,
    values: {},
  });
}

function renderIntentInputs(procedureId, inputs) {
  elements.intentInputs.dataset.procedureId = procedureId;
  elements.intentInputs.hidden = inputs.length === 0;
  elements.intentInputsFields.replaceChildren();
  inputs.forEach((input) => {
    const label = document.createElement('label');
    label.className = 'execution-input';
    const span = document.createElement('span');
    span.textContent = `${input.label}${input.optional ? '（任意）' : ''}`;
    const field = document.createElement('input');
    field.type = input.type === 'number' ? 'number' : input.type === 'date' ? 'date' : 'text';
    field.dataset.variable = input.name;
    field.autocomplete = 'off';
    label.append(span, field);
    elements.intentInputsFields.append(label);
  });
}

function collectIntentInputValues() {
  const values = {};
  elements.intentInputsFields.querySelectorAll('input[data-variable]').forEach((input) => {
    if (input.value) values[input.dataset.variable] = input.value;
  });
  return values;
}

bindAction(elements.connectButton, () => withHostPermission('bridge:connect-active-tab'), {
  busyLabel: '接続中…',
  busyNotice: 'タブに接続しています…',
});

// ---------------------------------------------------------------------------
// 委任サイトを一括許可: one Side Panel click grants Chrome host access for every
// origin of the approved, unexpired task mandates. Approval itself stays in the
// terminal (pnpm kyberion approvals); this only requests Chrome host permissions.
// Contract: native host `list_mandates` -> { ok, mandates: [{ mandate_id, label,
// origins: string[], expires_at, risk_profile }] } (approved + unexpired only).
// ---------------------------------------------------------------------------
let cachedMandateOrigins = [];
let cachedMandateLabel = '';
let mandateGrantInFlight = false;
let mandateListInFlight = false;
let mandateGrantResult = '';

function renderMandateGrant() {
  const count = cachedMandateOrigins.length;
  if (!elements.mandateGrantBlock) return;
  elements.mandateGrantBlock.hidden = count === 0;
  if (count > 0) {
    elements.mandateGrantStatus.textContent =
      mandateGrantResult || `${cachedMandateLabel}: ${count} サイト`;
  }
}

async function refreshMandates() {
  if (!elements.mandateGrantBlock || mandateListInFlight) return;
  mandateListInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'bridge:list-mandates' });
    const mandates = response?.ok && Array.isArray(response.mandates) ? response.mandates : [];
    cachedMandateOrigins = [
      ...new Set(
        mandates.flatMap((mandate) =>
          (Array.isArray(mandate?.origins) ? mandate.origins : []).filter(
            (origin) => typeof origin === 'string'
          )
        )
      ),
    ];
    cachedMandateLabel =
      mandates.length === 1 ? `委任 ${mandates[0].mandate_id}` : `委任 ${mandates.length} 件`;
  } catch {
    cachedMandateOrigins = [];
    cachedMandateLabel = '';
  } finally {
    mandateListInFlight = false;
  }
  renderMandateGrant();
}

// Not routed through bindAction/invoke: chrome.permissions.request must be the
// first async-capable call made synchronously inside the click handler.
elements.mandateGrantButton?.addEventListener('click', () => {
  if (mandateGrantInFlight) return;
  const patterns = permissionPatterns(cachedMandateOrigins);
  if (patterns.length === 0) {
    mandateGrantResult = '許可対象の委任サイトはありません。';
    renderMandateGrant();
    showNotice('許可対象の委任サイトはありません。', 'info');
    return;
  }
  mandateGrantInFlight = true;
  mandateGrantResult = '';
  elements.mandateGrantButton.disabled = true;
  // User gesture: request is issued synchronously, before any await.
  const request = chrome.permissions.request({ origins: patterns });
  void finishMandateGrant(request, patterns);
});

async function finishMandateGrant(request, patterns) {
  let granted = false;
  try {
    granted = await request;
  } catch {
    granted = false;
  }
  try {
    if (!granted) {
      mandateGrantResult = 'サイトへのアクセスが許可されませんでした。';
      renderMandateGrant();
      showNotice(
        '委任サイトへのアクセスが許可されませんでした。もう一度押して許可してください。',
        'error'
      );
      return;
    }
    mandateGrantResult = `${patterns.length} サイトへのアクセスを許可しました。`;
    renderMandateGrant();
    showNotice(`委任サイト ${patterns.length} 件へのアクセスを許可しました。`, 'success');
    // Connect the active tab only when it belongs to a granted origin.
    const activePatterns = permissionPatterns(await activeTabOrigins());
    if (activePatterns.length > 0 && activePatterns.every((p) => patterns.includes(p))) {
      await withHostPermission('bridge:connect-active-tab');
    }
    await refresh();
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), 'error');
  } finally {
    mandateGrantInFlight = false;
    elements.mandateGrantButton.disabled = false;
    renderMandateGrant();
  }
}

bindAction(elements.disconnectButton, () => invoke('bridge:disconnect'));
bindAction(elements.startRecordingButton, () => withHostPermission('bridge:start-recording'), {
  busyLabel: '開始中…',
});
bindAction(elements.resumeRecordingButton, () => withHostPermission('bridge:resume-recording'), {
  busyLabel: '再開中…',
});

// Request site access from the side panel (a valid user gesture) before any
// action that needs to inject the content script. Once granted, injection keeps
// working across navigations and reconnects — without it, activeTab only grants
// a single page and the connection breaks on the next navigation/tab switch.
function permissionPatterns(origins) {
  return [
    ...new Set(
      (origins || [])
        .map((origin) => {
          try {
            const url = new URL(origin);
            if (!['http:', 'https:'].includes(url.protocol)) return null;
            return `${url.protocol}//${url.host}/*`;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    ),
  ];
}

async function activeTabOrigins() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tabs[0]?.url;
    if (!url) return [];
    return [new URL(url).origin];
  } catch {
    return [];
  }
}

async function ensureHostPermission(origins = []) {
  const requestedOrigins = origins.filter(Boolean).length ? origins : await activeTabOrigins();
  const patterns = permissionPatterns(requestedOrigins);
  if (patterns.length === 0) return false;
  try {
    if (await chrome.permissions.contains({ origins: patterns })) return true;
    return await chrome.permissions.request({ origins: patterns });
  } catch {
    return false;
  }
}

async function withHostPermission(type) {
  const granted = await ensureHostPermission();
  if (!granted) {
    showNotice(
      '現在のサイトへのアクセスが許可されませんでした。記録・実行には許可が必要です。',
      'error'
    );
    return null;
  }
  if (isHostPermissionGate(lastGateNotice)) {
    lastGateNotice = '';
    updateLiveGateBanner('');
  }
  return invoke(type);
}
bindAction(elements.stopRecordingButton, async () => {
  const result = await invoke('bridge:stop-recording');
  if (result?.draft) openProcedures('review');
});
bindAction(elements.extractionModeButton, async () => {
  if (!(await ensureHostPermission())) {
    return showNotice('現在のサイトへのアクセスが許可されませんでした。', 'error');
  }
  await invoke('bridge:set-extraction-mode', {
    enabled: !state.current?.extractionMode,
  });
});
bindAction(elements.conditionalModeButton, async () => {
  if (!(await ensureHostPermission())) {
    return showNotice('現在のサイトへのアクセスが許可されませんでした。', 'error');
  }
  await invoke('bridge:set-conditional-mode', {
    enabled: !state.current?.conditionalMode,
  });
});
bindAction(elements.discardLastButton, () => invoke('bridge:discard-last-action'));
bindAction(elements.finalizeReviewButton, async () => {
  const result = await invoke('bridge:finalize-review');
  if (result?.state?.lastDraft?.review?.status === 'approved') openProcedures('run');
});
bindAction(elements.rejectDraftButton, () => invoke('bridge:reject-draft'));
bindAction(elements.copyDraftButton, copyApprovedDraft);
bindAction(elements.preflightButton, () => invoke('bridge:preflight-draft'), {
  busyLabel: 'preflight 中…',
  busyNotice: 'Kyberion preflight を実行しています（数秒かかります）…',
});
bindAction(
  elements.requestExecutionButton,
  () => invoke('bridge:request-execution', { values: collectInputValues() }),
  { busyLabel: '実行中…', busyNotice: '承認済み操作を実行しています…' }
);
bindAction(elements.registerProcedureButton, registerProcedure, {
  busyLabel: '登録中…',
  busyNotice: '個人用シナリオを登録しています…',
});
bindAction(
  elements.generateReportButton,
  async () => {
    const current = state.current;
    const procedureId =
      current?.execution?.observation?.procedure_id || current?.lastReport?.procedure_id;
    if (!procedureId) return showNotice('レポート対象の観測データがありません。', 'error');
    const question = elements.reportQuestionInput.value.trim().slice(0, 1000);
    await invoke('bridge:analyze-observation', {
      procedureId,
      ...(question ? { question } : {}),
    });
  },
  {
    busyLabel: '分析中…',
    busyNotice: '観測データを分析してレポートを生成しています（数十秒かかることがあります）…',
  }
);

bindAction(elements.aiScenarioButton, extractScenarioCandidate, {
  busyLabel: '抽出中…',
  busyNotice: 'redaction 済みのページからシナリオ候補を抽出しています…',
});
bindAction(elements.aiScenarioUseIntentButton, useScenarioCandidateAsIntent, {
  busyLabel: '設定中…',
  busyNotice: 'シナリオ候補を intent 入力へ設定しています…',
});
bindAction(elements.aiRepairButton, assessRepairTarget, {
  busyLabel: '確認中…',
  busyNotice: '現在ページの要素候補を AI で確認しています…',
});
bindAction(elements.aiPrepareButton, prepareBuiltInAi, {
  busyLabel: '準備中…',
  busyNotice: 'Chrome 内蔵 AI のモデルを準備しています…',
});
bindAction(elements.aiPageSummaryButton, summarizeCurrentPage, {
  busyLabel: '要約中…',
  busyNotice: 'Chrome 内蔵 AI でページを要約しています…',
});
bindAction(elements.aiObservationSummaryButton, summarizeCurrentObservation, {
  busyLabel: '要約中…',
  busyNotice: 'Chrome 内蔵 AI で抽出観測を要約しています…',
});
bindAction(elements.inspectPageButton, inspectCurrentPageDOM, {
  busyLabel: '解析中…',
  busyNotice: 'ページDOM要素を解析しています…',
});
bindAction(elements.inspectSendCliButton, sendInspectionToCli, {
  busyLabel: '送信中…',
  busyNotice: 'Kyberion CLIへ解析データを送信しています…',
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'bridge:state-changed') render(message.state);
  if (message?.type === 'bridge:send-draft-ready') receiveSendDraft(message.draft, true);
});

// Busy/label handling comes from bindAction — resolution may call the LLM
// (seconds of latency), so the button shows an explicit busy state.
async function resolveIntent() {
  const intent = elements.intentInput.value.trim();
  if (!intent) return showNotice('やりたいことを入力してください。', 'error');
  const response = await invoke('bridge:resolve-intent', { intent });
  if (response?.resolution) renderIntentResolution(intent, response.resolution);
}

function renderIntentResolution(intent, resolution) {
  elements.intentResult.hidden = false;
  elements.intentCandidates.hidden = true;
  elements.intentMatchedInfo.hidden = true;
  elements.intentExecuteButton.hidden = true;
  elements.intentRecordButton.hidden = true;
  elements.intentCandidates.replaceChildren();

  if (resolution.outcome === 'matched' && resolution.best) {
    elements.intentOutcomeLabel.textContent = '✓ 手順が見つかりました（Pattern B 実行可能）';
    elements.intentOutcomeLabel.className = 'intent-outcome is-matched';
    elements.intentMatchedInfo.hidden = false;
    elements.intentProcedureId.textContent = resolution.best.procedure_id;
    elements.intentConfidence.textContent = `信頼度 ${Math.round(resolution.best.confidence * 100)}%`;
    elements.intentExecuteButton.hidden = false;
  } else if (resolution.outcome === 'ambiguous') {
    elements.intentOutcomeLabel.textContent = '△ 複数の候補があります。選択してください。';
    elements.intentOutcomeLabel.className = 'intent-outcome is-ambiguous';
    elements.intentCandidates.hidden = false;
    (resolution.candidates || []).forEach((c) => {
      const li = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = c.procedure_id;
      const detail = document.createElement('small');
      detail.textContent = `信頼度 ${Math.round(c.confidence * 100)}% — ${c.reason || ''}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'decision-button';
      btn.textContent = 'この手順で実行';
      bindAction(btn, () => startProcedure(c.procedure_id), {
        busyLabel: '準備中…',
        busyNotice: '手順を準備しています…',
      });
      li.append(title, detail, btn);
      elements.intentCandidates.append(li);
    });
    elements.intentRecordButton.hidden = false;
  } else {
    elements.intentOutcomeLabel.textContent = '✗ 一致する手順がありません（Pattern A: 新規記録）';
    elements.intentOutcomeLabel.className = 'intent-outcome is-unmatched';
    elements.intentRecordButton.hidden = false;
  }
}

// Extracted-data block on the Run tab: shows what the last run captured and
// offers report generation; displays the latest report inline.
function renderObservation(current) {
  const observation = current?.execution?.observation;
  const report = current?.lastReport;
  elements.observationPreview.replaceChildren();
  if (!observation && !report) {
    elements.observationBlock.hidden = true;
    return;
  }
  elements.observationBlock.hidden = false;
  if (observation?.error) {
    elements.observationSummary.textContent = `抽出データの保存に失敗しました: ${observation.error}`;
  } else if (observation?.fieldCount) {
    elements.observationSummary.textContent = `抽出データ ${observation.fieldCount} 件を保存しました（${observation.procedure_id}）。蓄積された観測からレポートを生成できます。`;
    (observation.preview || []).forEach((field) => {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = field.name || 'field';
      const detail = document.createElement('small');
      detail.textContent = field.text || '（空）';
      item.append(title, detail);
      elements.observationPreview.append(item);
    });
  } else if (report) {
    elements.observationSummary.textContent = `最新レポート: ${report.procedure_id}（観測 ${report.observation_count} 件, ${report.report_ref}）`;
  }
  elements.generateReportButton.disabled = !(observation?.procedure_id || report?.procedure_id);
  if (report?.report) {
    elements.observationReportBody.hidden = false;
    elements.observationReportBody.textContent = report.report;
  } else {
    elements.observationReportBody.hidden = true;
    elements.observationReportBody.textContent = '';
  }
}

function renderRepairStatus(state) {
  const repair = state.repairPending;
  if (!repair) {
    elements.intentRepairStatus.hidden = true;
    return;
  }
  elements.intentRepairStatus.hidden = false;
  const reasonLabel =
    {
      mfa: 'MFA チャレンジ',
      new_popup: '新しいポップアップ',
      handoff: 'タブ遷移',
      ambiguity: 'UI 変更',
    }[repair.reason] || repair.reason;
  // The "apply repair" button appears once a corrective recording is finalized
  // (an approved draft) — it merges the correction into the failed procedure.
  const correctiveReady = state.lastDraft?.review?.status === 'approved';
  elements.intentRepairApplyButton.hidden = !correctiveReady;
  elements.intentRepairReason.textContent = correctiveReady
    ? `「${repair.procedure_id}」の step ${repair.anchor_step_index + 1}（${reasonLabel}）の修正記録が承認されました。「修正を手順に反映」で手順へマージできます。`
    : `「${repair.procedure_id}」の step ${repair.anchor_step_index + 1} で ${reasonLabel} が発生しました。修正操作を記録してください。`;
}

refresh();

void refreshBuiltInAiStatus();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshMandates();
});

async function refresh() {
  void refreshMandates();
  const response = await chrome.runtime.sendMessage({ type: 'bridge:get-state' });
  if (!response?.ok)
    return showNotice(response?.error || 'Browser Bridge の状態を取得できません。', 'error');
  render(response.state);
}

async function invoke(type, payload = {}) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) throw new Error(response?.error || '操作を完了できませんでした。');
    lastError = null;
    render(response.state || state.current);
    return response;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    showNotice(lastError, 'error');
    return null;
  }
}

function aiAdapter() {
  const adapter = globalThis.KyberionBuiltInAI;
  if (!adapter) throw new Error('Chrome Built-in AI adapter が読み込まれていません。');
  return adapter;
}

function aiAvailabilityLabel(value) {
  if (typeof value === 'string') {
    return (
      {
        available: '利用可能',
        downloadable: 'モデル取得可能',
        downloading: 'モデル取得中',
        unavailable: '利用不可',
        unsupported: 'APIなし',
      }[value] || value
    );
  }
  return value?.status === 'error' ? '確認エラー' : '不明';
}

async function refreshBuiltInAiStatus() {
  try {
    const result = await aiAdapter().availability();
    elements.aiScenarioStatus.textContent =
      `Prompt API: ${aiAvailabilityLabel(result.prompt)} / ` +
      `Summarizer API: ${aiAvailabilityLabel(result.summarizer)}`;
  } catch (error) {
    elements.aiScenarioStatus.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function getRedactedAiPageSource() {
  const response = await invoke('bridge:get-ai-page-source');
  if (!response?.source?.text) {
    throw new Error(lastError || 'ページの redaction 済みテキストがありません。');
  }
  return response.source;
}

async function ensureBuiltInAiReady(preferred, statusElement) {
  const key = preferred === 'prompt' ? 'chrome-prompt' : 'any';
  if (
    builtInAiReady.has(key) ||
    (key === 'any' &&
      (builtInAiReady.has('chrome-prompt') || builtInAiReady.has('chrome-summarizer')))
  ) {
    return;
  }
  statusElement.textContent = 'Chrome 内蔵 AI のモデルを準備しています…';
  const result = await aiAdapter().prepare({
    preferred,
    onProgress: (loaded) => updateAiProgress(statusElement, loaded),
  });
  builtInAiReady.add(result.provider);
}

function updateAiProgress(element, loaded) {
  if (!Number.isFinite(loaded)) return;
  element.textContent = `Chrome 内蔵 AI のモデルを準備中… ${Math.round(loaded * 100)}%`;
}

async function prepareBuiltInAi() {
  elements.aiPrepareStatus.textContent = 'モデルの状態を確認しています…';
  const result = await aiAdapter().prepare({
    onProgress: (loaded) => updateAiProgress(elements.aiPrepareStatus, loaded),
  });
  builtInAiReady.add(result.provider);
  elements.aiPrepareStatus.textContent = `準備完了: ${result.provider}`;
  await refreshBuiltInAiStatus();
}

async function summarizeCurrentPage() {
  await ensureBuiltInAiReady('any', elements.aiPageSummaryStatus);
  const source = await getRedactedAiPageSource();
  elements.aiPageSummary.hidden = false;
  elements.aiPageSummaryStatus.textContent = '要約を生成しています…';
  const result = await aiAdapter().summarize(source.text, {
    type: 'key-points',
    length: 'medium',
    onProgress: (loaded) => updateAiProgress(elements.aiPageSummaryStatus, loaded),
  });
  elements.aiPageSummary.textContent = result.text;
  elements.aiPageSummaryStatus.textContent = `ローカル生成: ${result.provider}${source.truncated ? '（本文は30,000文字まで）' : ''}`;
}

async function extractScenarioCandidate() {
  await ensureBuiltInAiReady('prompt', elements.aiScenarioStatus);
  const source = await getRedactedAiPageSource();
  elements.aiScenarioResult.hidden = false;
  elements.aiScenarioStatus.textContent = 'シナリオ候補を生成しています…';
  const result = await aiAdapter().extractScenarioCandidate({
    text: source.text,
    title: source.title,
    url: source.url,
    onProgress: (loaded) => updateAiProgress(elements.aiScenarioStatus, loaded),
  });
  lastScenarioCandidate = result.candidate;
  lastScenarioPageKey = pageKey(source.url);
  elements.aiScenarioResult.textContent = JSON.stringify(result.candidate, null, 2);
  elements.aiScenarioUseIntentButton.hidden = !lastScenarioCandidate.goal;
  elements.aiScenarioStatus.textContent =
    '候補を生成しました。実行可能な ADF ではありません。Review と preflight が必要です。' +
    (source.truncated ? ' 本文は30,000文字までです。' : '');
}

async function useScenarioCandidateAsIntent() {
  const goal = String(lastScenarioCandidate?.goal || '').trim();
  if (!goal) throw new Error('intent に設定できるシナリオ候補の目的がありません。');
  elements.intentInput.value = goal.slice(0, 1_000);
  elements.intentInput.focus();
  showNotice('候補を intent に設定しました。内容を確認して「解決」を押してください。');
}

function pageKey(value) {
  try {
    const url = new URL(String(value || ''));
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

async function assessRepairTarget() {
  const target = state.current?.repairPending?.target;
  if (!target)
    throw new Error('失敗した step の対象情報がありません。修正操作を記録してください。');
  await ensureBuiltInAiReady('prompt', elements.aiRepairStatus);
  const response = await invoke('bridge:get-ai-target-candidates');
  if (!response) throw new Error(lastError || '要素候補を取得できませんでした。');
  const candidates = response?.candidates || [];
  if (candidates.length === 0) throw new Error('現在ページに評価可能な要素候補がありません。');
  elements.aiRepairResult.hidden = false;
  elements.aiRepairStatus.textContent = '候補を評価しています…';
  const result = await aiAdapter().assessTargetCandidates({
    target,
    candidates,
    currentSnapshotHash: response.snapshot_hash,
    onProgress: (loaded) => updateAiProgress(elements.aiRepairStatus, loaded),
  });
  const selected = result.candidate_index === null ? null : candidates[result.candidate_index];
  elements.aiRepairResult.textContent = JSON.stringify(
    { ...result, selected_candidate: selected || null, candidates },
    null,
    2
  );
  const evaluatedCount = Number.isInteger(result.evaluated_candidate_count)
    ? result.evaluated_candidate_count
    : candidates.length;
  const coverage =
    response?.truncated || result.candidate_scope_truncated
      ? ` 候補は${evaluatedCount}/${response.candidateCount}件を評価しました。`
      : '';
  elements.aiRepairStatus.textContent = result.snapshot_mismatch
    ? '現在ページのsnapshotが記録時と異なります。候補は参考情報として確認し、修正操作を記録してください。' +
      coverage
    : result.decision === 'match' && selected
      ? '候補を特定しました。自動適用はせず、修正操作の記録と手順 → レビュー を行ってください。' +
        coverage
      : result.decision === 'match'
        ? '一致判定ですが候補 index がありません。自動操作は行いません。' + coverage
        : '一意な候補を特定できませんでした。自動操作は行いません。' + coverage;
}

async function summarizeCurrentObservation() {
  const observation = state.current?.execution?.observation;
  const fields = Array.isArray(observation?.preview) ? observation.preview : [];
  if (fields.length === 0) {
    throw new Error('要約する抽出観測がありません。先に extract_text_ref を実行してください。');
  }
  await ensureBuiltInAiReady('any', elements.aiObservationSummaryStatus);
  const text = fields.map((field) => `${field.name}: ${field.text}`).join('\n');
  elements.aiObservationSummary.hidden = false;
  elements.aiObservationSummaryStatus.textContent = '要約を生成しています…';
  const result = await aiAdapter().summarize(text, {
    type: 'key-points',
    length: 'medium',
    onProgress: (loaded) => updateAiProgress(elements.aiObservationSummaryStatus, loaded),
  });
  elements.aiObservationSummary.textContent = result.text;
  elements.aiObservationSummaryStatus.textContent = `ローカル生成: ${result.provider}`;
}

let lastInspectionData = null;

async function inspectCurrentPageDOM() {
  elements.inspectPageStatus.textContent = 'ページ要素を解析しています…';
  const response = await invoke('bridge:inspect-page');
  if (!response?.inspection) {
    throw new Error(lastError || 'ページ要素の解析に失敗しました。');
  }
  lastInspectionData = response.inspection;
  elements.inspectPageResult.hidden = false;
  elements.inspectSendCliButton.hidden = false;
  elements.inspectPairingRow.hidden = false;
  elements.inspectPageStatus.textContent = `解析完了: 入力欄 ${lastInspectionData.inputs.length} 件 / ボタン ${lastInspectionData.buttons.length} 件 / 見出し ${lastInspectionData.headings.length} 件 / リンク ${lastInspectionData.links.length} 件`;
  elements.inspectPageResult.textContent = JSON.stringify(lastInspectionData, null, 2);
}

// Hand-off goes through the native host (submit_inspection), never a loopback
// HTTP port (spec §4.2). The service worker re-inspects the connected tab and
// scrubs the result; the host re-validates and gives it to the waiting CLI.
async function sendInspectionToCli() {
  if (!lastInspectionData) {
    throw new Error('解析結果がありません。先に「ページ構造を解析」を実行してください。');
  }
  const pairingCode = InboxModel.normalizePairingCode(elements.inspectPairingInput.value);
  if (!pairingCode) {
    elements.inspectPageStatus.textContent =
      'CLI が表示したペアリングコード（6 文字）を入力してください。';
    elements.inspectPairingInput.focus();
    return;
  }
  elements.inspectPageStatus.textContent = 'Native Bridge 経由で Kyberion CLI へ送信中…';
  const response = await invoke('bridge:submit-inspection', { pairingCode });
  if (!response?.submitResult) {
    elements.inspectPageStatus.textContent = `送信エラー: ${lastError || '送信に失敗しました。'}`;
    return;
  }
  const result = response.submitResult;
  if (result.inspection) {
    lastInspectionData = result.inspection;
    elements.inspectPageResult.textContent = JSON.stringify(result.inspection, null, 2);
  }
  const scope = result.scope
    ? `${result.scope.tier}${result.scope.tenant_slug ? `/${result.scope.tenant_slug}` : ''}`
    : '';
  elements.inspectPairingInput.value = '';
  elements.inspectPageStatus.textContent = `✓ 待機中の Kyberion CLI へ解析データを送信しました${scope ? `（保存先: ${scope}）` : ''}。`;
}

function render(nextState) {
  state.current = nextState || { connected: null, recording: null, lastDraft: null, notice: null };
  const connected = state.current.connected;
  if (lastScenarioPageKey && pageKey(connected?.url) !== lastScenarioPageKey) {
    lastScenarioCandidate = null;
    lastScenarioPageKey = null;
    elements.aiScenarioResult.hidden = true;
    elements.aiScenarioUseIntentButton.hidden = true;
  }
  const recording = state.current.recording;
  const draft = state.current.lastDraft;
  const paused = Boolean(recording?.pausedReason);

  const gateText = String(lastError || state.current.notice || lastGateNotice || '');
  const hostGate = isHostPermissionGate(gateText);
  const mfaGate = isMfaOrHandoffGate(gateText);
  elements.connectionStatus.textContent = paused
    ? '一時停止中'
    : !connected
      ? '未接続'
      : hostGate
        ? '要サイト許可'
        : mfaGate
          ? '人手対応待ち'
          : '操作可能';
  elements.connectionStatus.classList.toggle(
    'is-connected',
    Boolean(connected) && !paused && !hostGate
  );
  elements.connectionStatus.classList.toggle('is-warn', hostGate || mfaGate || paused);
  elements.connectionTitle.textContent = connected
    ? connected.title || '名称のないタブ'
    : 'タブを接続してください';
  elements.connectionOrigin.textContent = connected
    ? connected.origin
    : 'http(s) の通常タブだけを接続できます。';
  updateConnectionSummary(connected, gateText);
  elements.connectButton.textContent = paused
    ? 'このタブへ再接続'
    : connected
      ? '接続を更新'
      : 'このタブを接続';
  elements.disconnectButton.disabled = !connected || Boolean(recording);
  elements.startRecordingButton.disabled = !connected || Boolean(recording);
  elements.resumeRecordingButton.disabled = !paused;
  elements.stopRecordingButton.disabled = !recording;
  elements.extractionModeButton.disabled = !recording || !connected;
  elements.extractionModeButton.textContent = state.current.extractionMode
    ? '分析対象モードを終了'
    : '分析対象モードを開始';
  elements.conditionalModeButton.disabled = !recording || !connected;
  elements.conditionalModeButton.textContent = state.current.conditionalMode
    ? '条件付きクリック対象モードを終了'
    : '条件付きクリック対象を選択';
  elements.discardLastButton.disabled = !recording?.actions?.length;

  const actions = recording?.actions || [];
  elements.recordingCount.textContent = `${actions.length} 操作`;
  elements.omittedCount.textContent = `秘密入力の除外: ${recording?.sensitiveInputOmitted || 0}`;
  renderRecordingActions(actions);
  renderReview(draft);
  renderHandoff(draft);
  renderRepairStatus(state.current);
  renderObservation(state.current);
  elements.aiScenarioButton.disabled = !connected;
  elements.aiScenarioUseIntentButton.disabled = !lastScenarioCandidate?.goal;
  elements.aiPageSummaryButton.disabled = !connected;
  elements.inspectPageButton.disabled = !connected;
  if (elements.webmcpProbeButton) elements.webmcpProbeButton.disabled = !connected;
  elements.aiRepairButton.disabled = !state.current.repairPending?.target;
  elements.aiObservationSummaryButton.disabled = !(
    state.current.execution?.observation?.preview || []
  ).length;
  if (lastError) {
    showNotice(lastError, 'error');
  } else if (recording?.pausedReason) {
    showNotice(recording.pausedReason, 'warn');
  } else {
    showNotice(state.current.notice || '', noticeKindFor(state.current));
  }
}

// Color the background-provided notice by the execution outcome it describes.
function noticeKindFor(current) {
  const status = current?.execution?.status;
  if (['failed', 'blocked', 'verification_failed', 'interrupted'].includes(status)) return 'error';
  if (status === 'completed') return 'success';
  if (status === 'running') return 'busy';
  return 'info';
}

function renderHandoff(draft) {
  elements.handoffSteps.replaceChildren();
  const execution = state.current?.execution || null;
  const approved = draft?.review?.status === 'approved';
  const approvedActions = approved ? approvedActionableActions(draft) : [];
  elements.copyDraftButton.disabled = !approved;
  elements.preflightButton.disabled = !approved;
  elements.requestExecutionButton.disabled = !approved || execution?.status === 'running';
  elements.procedureRegistration.hidden = !approved;
  elements.registerProcedureButton.disabled = !approved;
  // Disabled buttons swallow clicks silently — say why via tooltip.
  const disabledReason = approved ? '' : '手順 → レビュー で下書きを確定すると押せます';
  elements.copyDraftButton.title = disabledReason;
  elements.preflightButton.title = disabledReason;
  elements.requestExecutionButton.title =
    execution?.status === 'running' ? '実行中です' : disabledReason;
  elements.registerProcedureButton.title = disabledReason;
  const registration = state.current?.procedureRegistration;
  elements.procedureRegistrationStatus.textContent = registration?.procedure_id
    ? `登録済み: ${registration.procedure_id}（次回から手順 → 意図 で呼び出せます）`
    : '';

  renderInputFields(approvedActions);
  renderExecutionResults(execution);

  if (!draft) {
    elements.handoffStatus.textContent =
      '手順 → レビュー を確定すると、承認済み操作だけを含む handoff 下書きが準備されます。';
    appendHandoffStep('1. 操作を記録', 'pending');
    appendHandoffStep('2. 手順 → レビュー で承認または除外', 'pending');
    appendHandoffStep('3. Kyberion preflight', 'blocked');
    return;
  }
  if (!approved) {
    elements.handoffStatus.textContent =
      draft.review?.status === 'rejected'
        ? 'この下書きは拒否済みです。実行・preflight には進みません。'
        : '手順 → レビュー が未確定です。承認済み操作をまだ Kyberion へ渡しません。';
    appendHandoffStep(
      '1. 手順 → レビュー を確定',
      draft.review?.status === 'rejected' ? 'rejected' : 'pending'
    );
    appendHandoffStep('2. Kyberion preflight', 'blocked');
    return;
  }

  const highRisk = approvedActions.filter((action) => action.risk === 'high').length;
  elements.handoffStatus.textContent = `${approvedActions.length} 件の操作を承認済み（高リスク ${highRisk} 件）。Native Bridge 経由で preflight → 承認 → lease → Chrome 実行へ進みます。`;
  appendHandoffStep('1. 手順 → レビュー 確定', 'completed');
  appendHandoffStep(
    `2. Kyberion preflight (${approvedActions.length} 操作)`,
    execution?.preflight ? 'completed' : 'ready'
  );
  appendHandoffStep('3. 承認 + lease 発行', executionLeaseStatus(execution));
  appendHandoffStep('4. Chrome 実行', executionRunStatus(execution));
}

async function registerProcedure() {
  const procedureId = elements.procedureIdInput.value.trim();
  const intentPhrases = elements.intentPhrasesInput.value
    .split(/[\n,、]/)
    .map((phrase) => phrase.trim())
    .filter(Boolean);
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(procedureId)) {
    showNotice('シナリオ ID は英数字と . _ - の組み合わせで入力してください。', 'error');
    return;
  }
  if (intentPhrases.length === 0) {
    showNotice('呼び出し文を 1 件以上入力してください。', 'error');
    return;
  }
  const response = await invoke('bridge:promote-procedure', { procedureId, intentPhrases });
  if (response?.registration?.procedure_id) {
    showNotice(
      `個人用シナリオ「${response.registration.procedure_id}」を登録しました。手順 → 意図 から呼び出せます。`,
      'success'
    );
  }
}

function executionLeaseStatus(execution) {
  if (!execution) return 'ready';
  if (execution.status === 'approval_required') return 'pending';
  if (execution.lease) return 'completed';
  return 'ready';
}

function executionRunStatus(execution) {
  if (!execution) return 'blocked';
  if (execution.status === 'running') return 'ready';
  if (execution.status === 'completed') return 'completed';
  if (['failed', 'cancelled', 'blocked', 'verification_failed'].includes(execution.status))
    return 'rejected';
  return 'blocked';
}

function approvedActionableActions(draft) {
  const decisions = new Map(
    (draft.review?.decisions || []).map((entry) => [entry.action_id, entry.status])
  );
  return draft.actions.filter(
    (action) =>
      action.op !== 'sensitive_input_omitted' && decisions.get(action.action_id) === 'approved'
  );
}

function renderInputFields(approvedActions) {
  const fillActions = approvedActions.filter(
    (action) => action.op === 'fill_ref' && action.variable
  );
  elements.executionInputsFields.replaceChildren();
  if (fillActions.length === 0) {
    elements.executionInputs.hidden = true;
    return;
  }
  elements.executionInputs.hidden = false;
  const seen = new Set();
  fillActions.forEach((action) => {
    const name = action.variable.name;
    if (seen.has(name)) return;
    seen.add(name);
    const label = document.createElement('label');
    label.className = 'execution-input';
    const span = document.createElement('span');
    span.textContent = action.summary || name;
    const input = document.createElement('input');
    input.type = 'text';
    input.dataset.variable = name;
    input.autocomplete = 'off';
    label.append(span, input);
    elements.executionInputsFields.append(label);
  });
}

function collectInputValues() {
  const values = {};
  elements.executionInputsFields.querySelectorAll('input[data-variable]').forEach((input) => {
    if (input.value) values[input.dataset.variable] = input.value;
  });
  return values;
}

function renderExecutionResults(execution) {
  elements.executionResults.replaceChildren();
  if (!execution) return;

  // #4: segmented (multi-origin) progress — show which origin segment is running.
  if (execution.segment && execution.segment.segmentCount > 1) {
    const seg = document.createElement('li');
    seg.className = 'is-done';
    const t = document.createElement('strong');
    t.textContent = `セグメント ${execution.segment.segmentIndex + 1} / ${execution.segment.segmentCount}`;
    const d = document.createElement('small');
    d.textContent = execution.session?.origin
      ? `実行中: ${execution.session.origin.replace(/^https?:\/\//, '')}`
      : 'クロスサイト手順';
    seg.append(t, d);
    elements.executionResults.append(seg);
  }

  // #3: golden-scenario verdict, decided by the host.
  if (execution.golden) {
    const golden = execution.golden;
    const g = document.createElement('li');
    g.className =
      golden.verdict === 'pass' ? 'is-done' : golden.verdict === 'fail' ? 'is-high' : '';
    const t = document.createElement('strong');
    t.textContent =
      golden.verdict === 'pass'
        ? '✓ 成功条件を満たしました'
        : golden.verdict === 'fail'
          ? '✗ 成功条件を満たしていません'
          : golden.verdict === 'inconclusive'
            ? '– 成功条件は判定できませんでした'
            : '! 成功条件の判定に失敗しました';
    const d = document.createElement('small');
    const conditions = golden.conditions || [];
    const unmet = conditions.filter((c) => c.outcome === 'unmet');
    d.textContent =
      golden.verdict === 'pass'
        ? `${conditions.filter((c) => c.outcome === 'met').length} 条件 OK`
        : golden.verdict === 'fail'
          ? unmet.map((c) => `${c.kind}: ${c.detail}`).join(' / ')
          : golden.detail || conditions.map((c) => `${c.kind}: ${c.detail}`).join(' / ');
    g.append(t, d);
    elements.executionResults.append(g);
  }

  if (!execution.results?.length) return;
  execution.results.forEach((result, index) => {
    const item = document.createElement('li');
    item.className =
      result.status === 'done' ? 'is-done' : result.status === 'skipped' ? '' : 'is-high';
    const title = document.createElement('strong');
    title.textContent = `${index + 1}. ${result.op || ''}`;
    const detail = document.createElement('small');
    detail.textContent = `${result.status}${result.detail ? ` — ${result.detail}` : ''}`;
    item.append(title, detail);
    elements.executionResults.append(item);
  });
}

function appendHandoffStep(label, status) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = label;
  const detail = document.createElement('small');
  detail.textContent =
    status === 'completed'
      ? '完了'
      : status === 'ready'
        ? '準備完了'
        : status === 'rejected'
          ? '拒否済み'
          : status === 'blocked'
            ? 'Native Bridge 待ち'
            : '未完了';
  item.append(title, detail);
  elements.handoffSteps.append(item);
}

async function copyApprovedDraft() {
  const draft = state.current?.lastDraft;
  if (draft?.review?.status !== 'approved') return showNotice('承認済みの下書きがありません。');
  try {
    await navigator.clipboard.writeText(JSON.stringify(draft, null, 2));
    showNotice(
      '承認済み下書きをクリップボードへコピーしました。Kyberion Bridge の preflight 入力として渡せます。'
    );
  } catch {
    showNotice(
      'クリップボードへコピーできませんでした。手順 → レビュー の JSON 表示から確認してください。'
    );
  }
}

function renderRecordingActions(actions) {
  elements.recordingActions.replaceChildren();
  actions.forEach((action, index) => {
    elements.recordingActions.append(actionItem(action, `${index + 1}. ${action.summary}`));
  });
}

function renderReview(draft) {
  elements.reviewActions.replaceChildren();
  if (!draft?.review) {
    elements.reviewSummary.textContent =
      '記録を停止すると、ここに redaction 済みの下書きが表示されます。';
    elements.draftPreview.textContent = '';
    elements.finalizeReviewButton.disabled = true;
    elements.rejectDraftButton.disabled = true;
    return;
  }

  const decisions = new Map(draft.review.decisions.map((entry) => [entry.action_id, entry]));
  const actionable = draft.actions.filter((action) => action.op !== 'sensitive_input_omitted');
  const hasPending = actionable.some(
    (action) => decisions.get(action.action_id)?.status === 'pending'
  );
  const hasApproved = actionable.some(
    (action) => decisions.get(action.action_id)?.status === 'approved'
  );
  const final = ['approved', 'rejected'].includes(draft.review.status);
  elements.reviewSummary.textContent = reviewMessage(draft.review.status, hasPending, hasApproved);
  elements.finalizeReviewButton.disabled = final || hasPending || !hasApproved;
  elements.rejectDraftButton.disabled = final;
  elements.draftPreview.textContent = JSON.stringify(draft, null, 2);

  draft.actions.forEach((action, index) => {
    const decision = decisions.get(action.action_id) || { status: 'pending' };
    const item = actionItem(action, `${index + 1}. ${action.summary}`);
    const reviewState = document.createElement('small');
    reviewState.textContent = `Review: ${decision.status}`;
    item.append(reviewState);
    if (!final && action.op !== 'sensitive_input_omitted') {
      const controls = document.createElement('div');
      controls.className = 'review-controls';
      controls.append(
        decisionButton('承認', 'approved', action.action_id, decision.status === 'approved'),
        decisionButton('除外', 'rejected', action.action_id, decision.status === 'rejected')
      );
      item.append(controls);
    }
    elements.reviewActions.append(item);
  });
}

function actionItem(action, label) {
  const item = document.createElement('li');
  item.className =
    action.risk === 'sensitive' ? 'is-sensitive' : action.risk === 'high' ? 'is-high' : '';
  const title = document.createElement('strong');
  title.textContent = label;
  const detail = document.createElement('small');
  detail.textContent = `${action.op} / ${action.risk}${
    action.target?.dom_path ? ' / 構造位置 fallback（読み取り専用）' : ''
  }`;
  item.append(title, detail);
  return item;
}

function decisionButton(label, decision, actionId, selected) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = selected ? 'decision-button is-selected' : 'decision-button';
  button.textContent = label;
  button.addEventListener('click', () => invoke('bridge:review-action', { actionId, decision }));
  return button;
}

function reviewMessage(status, hasPending, hasApproved) {
  if (status === 'approved')
    return '下書きを確定しました。承認済み操作だけが pipeline candidate に含まれます。';
  if (status === 'rejected') return '下書きを拒否しました。実行対象にはなりません。';
  if (hasPending) return '各操作を承認または除外してください。値や秘密情報は記録されません。';
  return hasApproved
    ? '確定すると、承認済み操作だけが candidate に残ります。'
    : '操作をすべて除外する場合は、下書きを拒否してください。';
}

function setPanelActive(panel, active) {
  panel.classList.toggle('is-active', active);
  panel.hidden = !active;
  if ('inert' in panel) panel.inert = !active;
}

function selectTab(tabName, options = {}) {
  const name = PRIMARY_TABS.has(tabName) ? tabName : 'live';
  tabButtons.forEach((tab) => {
    const selected = tab.dataset.tab === name;
    tab.classList.toggle('is-active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  });
  document
    .querySelectorAll('main > .panel')
    .forEach((panel) => setPanelActive(panel, panel.dataset.panel === name));
  if (options.persist !== false) {
    try {
      chrome.storage.session.set({ [PRIMARY_TAB_STORAGE_KEY]: name });
    } catch (_) {
      /* session storage may be unavailable in tests */
    }
  }
  if (options.focusTab) {
    const active = tabButtons.find((tab) => tab.dataset.tab === name);
    active?.focus();
  }
}

function selectProcedureSubTab(subTab, options = {}) {
  const name = PROCEDURE_SUBTABS.has(subTab) ? subTab : 'intent';
  procTabButtons.forEach((tab) => {
    const selected = tab.dataset.procTab === name;
    tab.classList.toggle('is-active', selected);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  });
  document
    .querySelectorAll('.proc-panel')
    .forEach((panel) => setPanelActive(panel, panel.dataset.procPanel === name));
  if (options.focusTab) {
    const active = procTabButtons.find((tab) => tab.dataset.procTab === name);
    active?.focus();
  }
}

/** Open the 手順 primary tab and a nested Intent/Record/Review/Run sub-tab. */
function openProcedures(subTab = 'intent') {
  selectTab('procedures');
  selectProcedureSubTab(subTab, { focusTab: true });
}

function isHostPermissionGate(text) {
  return /need_host_permission/i.test(text);
}

function isMfaOrHandoffGate(text) {
  return /mfa_in_progress|handoff(?:_pending|\s+resume)?|passkey|パスキー|webauthn|セキュリティキー|security\s*key|二段階認証|ワンタイムパスワード|\bTOTP\b|authenticator app|認証アプリ|生体認証|\b(mfa|otp)\b|人手対応待ち/i.test(
    text
  );
}

function updateLiveGateBanner(message, kind = 'info') {
  const text = String(message || '').trim();
  const relevant = isHostPermissionGate(text) || isMfaOrHandoffGate(text);
  if (relevant) lastGateNotice = text;
  else if (!text || kind === 'success') lastGateNotice = '';
  const shown = lastGateNotice || structuredGateText;
  if (elements.liveGateBannerText) elements.liveGateBannerText.textContent = shown;
  elements.liveGateBanner?.classList.toggle('is-empty', !shown);
  const hostGate = isHostPermissionGate(lastGateNotice);
  const mfaGate = isMfaOrHandoffGate(lastGateNotice) || (!lastGateNotice && !!structuredGateText);
  if (elements.liveGateOpenLive) elements.liveGateOpenLive.hidden = !hostGate;
  if (elements.liveGateOpenInbox) elements.liveGateOpenInbox.hidden = !mfaGate;
}

/**
 * Banner for the gates the inbox already holds (approval, browser-operator
 * confirm, sign-in capture, handoff). Driven by structured kinds only; the
 * 受信 button is an opt-in CTA — nothing here switches tabs.
 */
function updateStructuredGateBanner(requests, approvals) {
  structuredGateText = InboxModel.gateBannerText(InboxModel.openGates(requests, approvals));
  updateLiveGateBanner(lastGateNotice);
}

function showNotice(message, kind = 'info') {
  if (kind === 'error') lastError = message;
  else lastError = null;
  elements.notice.textContent = message;
  elements.notice.className = `notice notice-${kind}${message ? '' : ' is-empty'}`;
  // Never auto-switch tabs — banner + optional CTA keep the operator in control.
  updateLiveGateBanner(message, kind);
  updateConnectionSummary(state.current?.connected, String(message || lastGateNotice || ''));
}

function updateConnectionSummary(connected, noticeText = '') {
  if (!elements.connectionSummary) return;
  const text = String(noticeText || lastGateNotice || '');
  if (!connected) {
    elements.connectionSummary.textContent =
      '未接続です。タブを接続すると、Kyberion からの操作を受けられます。';
    return;
  }
  if (isHostPermissionGate(text)) {
    elements.connectionSummary.textContent =
      '要サイト許可: 「このタブを接続」でこの origin へのアクセスを一度許可してください。';
    return;
  }
  if (isMfaOrHandoffGate(text)) {
    elements.connectionSummary.textContent =
      '人手対応待ち: OS のパスキー／MFA を完了し、受信タブの resume 案内を確認してください。';
    return;
  }
  elements.connectionSummary.textContent = `${connected.origin} に接続中。受信の依頼や control 操作を受けられます。`;
}

// ---------------------------------------------------------------------------
// 受信 (Inbox): requests from Kyberion, pulled by the service worker
// ---------------------------------------------------------------------------
//
// Nothing here answers an observe_tab request without a click on 「許可して応答」.
// local_infer runs Chrome Built-in AI in this panel (the document APIs are not
// available in the service worker) and may be answered automatically only when
// the per-session toggle is on. Approval notices are display-only: they show
// the CLI command; there is no approve control.

const InboxModel = globalThis.KyberionBridgeInbox;
let inboxState = null;
let renderedRequestsSignature = null;
let renderedApprovalsSignature = null;
const localInferInFlight = new Set();
// Auto-answer each local_infer request at most once (a host rejection must not loop).
const localInferAutoAttempted = new Set();
let mailboxPort = null;
let sendDraft = null;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function announce(message) {
  // Re-set so screen readers announce repeated messages too.
  elements.inboxLive.textContent = '';
  setTimeout(() => {
    elements.inboxLive.textContent = message;
  }, 50);
}

async function invokeInbox(type, payload = {}) {
  const response = await invoke(type, payload);
  if (response?.inbox) renderInbox(response.inbox);
  return response;
}

function connectMailboxPort() {
  try {
    mailboxPort = chrome.runtime.connect({ name: 'sidepanel' });
  } catch (_) {
    mailboxPort = null;
    setTimeout(connectMailboxPort, 2_000);
    return;
  }
  mailboxPort.onMessage.addListener((message) => {
    if (message?.type === 'bridge:inbox-changed') {
      renderInbox(message.inbox, message.newIds || []);
    }
  });
  // The service worker may be restarted by Chrome; reconnect so fast polling
  // resumes while this panel stays open.
  mailboxPort.onDisconnect.addListener(() => {
    mailboxPort = null;
    setTimeout(connectMailboxPort, 1_000);
  });
}

let inboxPreferredOnce = false;

function renderInbox(inbox, newIds = []) {
  if (!inbox) return;
  inboxState = inbox;
  const requests = (inbox.requests || []).filter((item) => !InboxModel.isExpired(item));
  const count = InboxModel.badgeCount(requests);
  elements.inboxTabCount.textContent = count > 0 ? String(count) : '';
  if (count > 0) elements.inboxTabCount.setAttribute('aria-label', `要対応 ${count} 件`);
  else elements.inboxTabCount.removeAttribute('aria-label');
  // Prefer 受信 on first paint when there is already something to decide.
  if (!inboxPreferredOnce && count > 0) {
    inboxPreferredOnce = true;
    selectTab('inbox', { persist: true });
  }
  elements.localInferAutoToggle.checked = inbox.localInferAuto === true;
  elements.inboxStatus.textContent = inbox.lastError
    ? `受信箱を確認できません: ${inbox.lastError}`
    : inbox.lastPolledAt
      ? `最終確認: ${new Date(inbox.lastPolledAt).toLocaleTimeString('ja-JP')}`
      : '受信箱を確認しています…';

  const requestsSignature = InboxModel.stableSignature(
    requests.map((item) => [item.request_id, item.status])
  );
  if (requestsSignature !== renderedRequestsSignature) {
    renderedRequestsSignature = requestsSignature;
    elements.inboxRequests.replaceChildren(...requests.map(inboxRequestCard));
    elements.inboxEmpty.hidden = requests.length > 0;
  }
  // Approvals ride along on every poll; rebuild only when they changed.
  const approvalsSignature =
    inbox.approvalsSignature || InboxModel.stableSignature(inbox.approvals);
  if (approvalsSignature !== renderedApprovalsSignature) {
    renderedApprovalsSignature = approvalsSignature;
    const approvals = inbox.approvals || [];
    elements.inboxApprovals.replaceChildren(...approvals.map(approvalCard));
    elements.inboxApprovalsEmpty.hidden = approvals.length > 0;
    elements.inboxApprovalsEmpty.textContent = inbox.approvalsUnavailable
      ? '承認待ちの一覧を取得できませんでした。'
      : '承認待ちはありません。';
    if (inbox.approvalsUnavailable) elements.inboxApprovalsEmpty.hidden = false;
  }

  updateStructuredGateBanner(requests, inbox.approvals || []);

  const fresh = requests.filter((item) => newIds.includes(item.request_id));
  if (fresh.length > 0) {
    const titles = fresh
      .map((item) => {
        const view = InboxModel.describeRequest(item);
        return `${view.kindLabel}${view.levelLabel ? `（${view.levelLabel}）` : ''}「${view.title}」`;
      })
      .join('、');
    announce(`Kyberion から新しい依頼が ${fresh.length} 件届きました: ${titles}`);
  }

  requests
    .filter(
      (item) =>
        InboxModel.shouldAutoRespond(item, inbox.localInferAuto === true) &&
        !localInferAutoAttempted.has(item.request_id)
    )
    .forEach((item) => {
      localInferAutoAttempted.add(item.request_id);
      void runLocalInfer(item, { auto: true });
    });
}

function controlButton(label, contextTitle, handler, options) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'decision-button';
  button.textContent = label;
  button.setAttribute('aria-label', `${label}: ${contextTitle}`);
  bindAction(button, handler, options);
  return button;
}

function inboxRequestCard(item) {
  const view = InboxModel.describeRequest(item);
  const li = document.createElement('li');
  li.className = `inbox-card${view.actionable ? ' is-actionable' : ''}`;
  li.dataset.requestId = view.request_id;
  const tag = document.createElement('span');
  tag.className = `inbox-tag${view.level === 'approval_pending' ? ' is-approval' : ''}`;
  // Kind and level are spelled out — never conveyed by colour alone.
  tag.textContent = view.levelLabel ? `${view.kindLabel} / ${view.levelLabel}` : view.kindLabel;
  const title = document.createElement('strong');
  title.textContent = view.title;
  const meta = document.createElement('small');
  meta.textContent = `依頼元: ${view.requester} ・ 区分: ${view.scope}`;
  li.append(tag, title, meta);
  view.lines.forEach((line) => {
    const detail = document.createElement('small');
    detail.textContent = line;
    li.append(detail);
  });
  const countdown = document.createElement('small');
  countdown.dataset.expiresAt = view.expiresAt || '';
  countdown.textContent = `期限: ${view.remaining}`;
  li.append(countdown);
  if (view.command) {
    const hint = document.createElement('small');
    hint.textContent = '承認はターミナルで次のコマンドを実行します（ここでは承認できません）:';
    const code = document.createElement('code');
    code.className = 'inbox-command';
    code.textContent = view.command;
    li.append(hint, code);
  }
  const controls = document.createElement('div');
  controls.className = 'review-controls';
  view.controls.forEach((control) => {
    if (control === 'respond') {
      controls.append(
        controlButton('許可して応答', view.title, () => respondToItem(item), {
          busyLabel: '応答中…',
          busyNotice:
            item.request_kind === 'local_infer'
              ? 'Chrome 内蔵 AI でローカル推論を実行しています…'
              : '現在のページを観測して応答しています…',
        })
      );
    } else if (control === 'decline') {
      controls.append(
        controlButton('拒否', view.title, () => declineItem(item), { busyLabel: '送信中…' })
      );
    } else if (control === 'acknowledge') {
      controls.append(
        controlButton('確認', view.title, () =>
          invokeInbox('bridge:respond-request', { requestId: item.request_id })
        )
      );
    } else if (control === 'copy_command') {
      controls.append(
        controlButton('コマンドをコピー', view.title, () => copyCommand(view.command))
      );
    } else if (control === 'dismiss') {
      controls.append(
        controlButton('表示を閉じる', view.title, () =>
          invokeInbox('bridge:dismiss-request', { requestId: item.request_id })
        )
      );
    }
  });
  if (view.controls.includes('capture_form')) {
    li.append(credentialCaptureForm(item, view));
  }
  li.append(controls);
  return li;
}

function credentialCaptureForm(item, view) {
  const form = document.createElement('form');
  form.className = 'credential-capture-form';
  form.setAttribute('autocomplete', 'on');
  const originHint = document.createElement('p');
  originHint.className = 'credential-capture-origin';
  originHint.textContent = `ログイン先: ${view.captureOrigin || item.payload?.origin || ''}`;
  const userLabel = document.createElement('label');
  userLabel.textContent = 'ユーザー名 / メール';
  const userInput = document.createElement('input');
  userInput.type = 'text';
  userInput.name = 'username';
  userInput.autocomplete = 'username';
  userInput.required = true;
  userInput.value = view.usernameHint || '';
  userLabel.append(userInput);
  const passLabel = document.createElement('label');
  passLabel.textContent = 'パスワード';
  const passInput = document.createElement('input');
  passInput.type = 'password';
  passInput.name = 'password';
  passInput.autocomplete = 'current-password';
  passInput.required = true;
  passLabel.append(passInput);
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'decision-button';
  submit.textContent = '密封して保存';
  const status = document.createElement('small');
  status.className = 'credential-capture-status';
  status.setAttribute('aria-live', 'polite');
  const next = document.createElement('div');
  next.className = 'credential-capture-next is-empty';
  form.append(originHint, userLabel, passLabel, submit, status, next);
  queueMicrotask(() => userInput.focus());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username || !password) {
      status.textContent = 'ユーザー名とパスワードを入力してください。';
      return;
    }
    submit.disabled = true;
    status.textContent = '密封ストアへ送信中…';
    void invokeInbox('bridge:register-credential', {
      requestId: item.request_id,
      username,
      password,
    })
      .then((response) => {
        userInput.value = '';
        passInput.value = '';
        const handle = response?.credential?.handle_id || '';
        const jobId = String(item.payload?.job_id || response?.credential?.job_id || '').trim();
        status.textContent = handle ? `保存しました（${handle}）` : '保存しました。';
        next.classList.remove('is-empty');
        next.replaceChildren();
        const lead = document.createElement('p');
        lead.className = 'credential-capture-origin';
        lead.textContent = jobId
          ? '次: login ロールを起動して密封 fill を実行してください。'
          : '次: delegate role spawn --as login のあと credential use で密封 fill。';
        next.append(lead);
        if (handle) {
          const useCmd = jobId
            ? `pnpm kyberion browser delegate role spawn ${jobId} --as login && pnpm kyberion browser delegate credential use ${jobId} --handle ${handle} --username-ref <ref> --password-ref <ref> --json`
            : `pnpm kyberion browser delegate credential use <BOD-...> --handle ${handle} --username-ref <ref> --password-ref <ref> --json`;
          const code = document.createElement('code');
          code.className = 'inbox-command';
          code.textContent = useCmd;
          next.append(code);
          next.append(
            controlButton('次のコマンドをコピー', 'credential next', () => copyCommand(useCmd))
          );
        }
        if (response?.inbox) renderInbox(response.inbox);
      })
      .catch((error) => {
        submit.disabled = false;
        status.textContent = error?.message || '保存に失敗しました。';
        userInput.focus();
      });
  });
  return form;
}

function approvalCard(approval) {
  const view = InboxModel.describeApproval(approval);
  const li = document.createElement('li');
  li.className = 'inbox-card';
  const tag = document.createElement('span');
  tag.className = 'inbox-tag is-approval';
  tag.textContent = `承認待ち / ${view.riskLabel}`;
  const title = document.createElement('strong');
  title.textContent = view.title || view.request_id;
  li.append(tag, title);
  if (view.command) {
    const code = document.createElement('code');
    code.className = 'inbox-command';
    code.textContent = view.command;
    const controls = document.createElement('div');
    controls.className = 'review-controls';
    controls.append(
      controlButton('コマンドをコピー', view.title || view.request_id, () =>
        copyCommand(view.command)
      )
    );
    li.append(code, controls);
  }
  return li;
}

async function copyCommand(command) {
  if (!command) return;
  try {
    await navigator.clipboard.writeText(command);
    showNotice('承認コマンドをコピーしました。ターミナルで実行してください。', 'success');
  } catch {
    showNotice('コピーできませんでした。表示されたコマンドを選択してコピーしてください。', 'error');
  }
}

async function respondToItem(item) {
  if (item.request_kind === 'observe_tab') {
    // Site access must be requested inside the click's user gesture.
    if (!(await ensureHostPermission())) {
      throw new Error('現在のサイトへのアクセスが許可されませんでした。観測には許可が必要です。');
    }
    const response = await invokeInbox('bridge:respond-request', {
      requestId: item.request_id,
      userAction: true,
    });
    if (response?.responded) announce('現在のページを観測して応答しました。');
    return;
  }
  if (item.request_kind === 'local_infer') {
    await runLocalInfer(item, { auto: false });
    return;
  }
  await invokeInbox('bridge:respond-request', { requestId: item.request_id });
}

async function declineItem(item) {
  const response = await invokeInbox('bridge:decline-request', { requestId: item.request_id });
  if (response?.responded) announce('依頼を拒否しました。');
}

async function runLocalInfer(item, { auto }) {
  if (localInferInFlight.has(item.request_id) || InboxModel.isExpired(item)) return;
  localInferInFlight.add(item.request_id);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(0, Date.parse(item.expires_at) - Date.now())
  );
  try {
    let result;
    try {
      result = await aiAdapter().runLocalTask({
        task: item.payload?.task,
        input: item.payload?.input,
        options: { ...(item.payload?.options || {}) },
        signal: controller.signal,
      });
    } catch (error) {
      // Expired while running: never answered.
      if (controller.signal.aborted) return;
      await invokeInbox('bridge:respond-request', {
        requestId: item.request_id,
        status: 'failed',
        error: `Chrome 内蔵 AI でローカル推論を実行できませんでした: ${errorMessage(error)}`.slice(
          0,
          1000
        ),
      });
      announce('ローカル推論を実行できなかったため、失敗として応答しました。');
      return;
    }
    const response = await invokeInbox('bridge:respond-request', {
      requestId: item.request_id,
      result,
    });
    if (response?.responded) {
      announce(
        auto ? 'ローカル推論依頼に自動で応答しました。' : 'ローカル推論の結果を応答しました。'
      );
      return;
    }
    // The result could not be sent (rejected or too large): answer `failed`
    // so the requester is not left waiting until the request expires.
    if (controller.signal.aborted) return;
    const failed = await invokeInbox('bridge:respond-request', {
      requestId: item.request_id,
      status: 'failed',
      error: `ローカル推論の結果を送信できませんでした: ${lastError || '不明なエラー'}`.slice(
        0,
        1000
      ),
    });
    if (failed?.responded) announce('ローカル推論の結果を送信できず、失敗として応答しました。');
  } finally {
    clearTimeout(timer);
    localInferInFlight.delete(item.request_id);
  }
}

elements.localInferAutoToggle.addEventListener('change', () => {
  void invokeInbox('bridge:set-local-infer-auto', {
    enabled: elements.localInferAutoToggle.checked,
  });
});
bindAction(elements.inboxRefreshButton, () => invokeInbox('bridge:poll-inbox'), {
  busyLabel: '確認中…',
  busyNotice: '受信箱を確認しています…',
});

// Countdown: update text in place (no rebuild, not a live region) and drop
// items as soon as they expire.
setInterval(() => {
  let expired = false;
  elements.inboxRequests.querySelectorAll('[data-expires-at]').forEach((node) => {
    const label = InboxModel.remainingLabel(node.dataset.expiresAt);
    node.textContent = `期限: ${label}`;
    if (label === '期限切れ') expired = true;
  });
  if (expired && inboxState) renderInbox(inboxState);
}, 1_000);

// ---------------------------------------------------------------------------
// 送信 (Send): page / selection → Kyberion (intent or knowledge)
// ---------------------------------------------------------------------------

function selectedRadio(name) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value;
}

function syncSendForm() {
  const tier = selectedRadio('send-tier') || 'personal';
  elements.sendTenantRow.hidden = tier !== 'confidential';
  elements.sendPublicConfirmRow.hidden = tier !== 'public';
  if (tier !== 'public') elements.sendPublicConfirm.checked = false;
  elements.sendNoteLabel.textContent =
    selectedRadio('send-mode') === 'knowledge'
      ? 'メモ（任意・1,000 文字まで）'
      : 'やりたいこと（intent として登録済みの手順と照合します・1,000 文字まで）';
  elements.sendSubmitButton.disabled = !sendDraft?.text;
}

document
  .querySelectorAll('input[name="send-tier"], input[name="send-mode"]')
  .forEach((input) => input.addEventListener('change', syncSendForm));

function receiveSendDraft(draft, focus) {
  if (!draft) return;
  if (draft.error && !draft.text) {
    sendDraft = null;
    elements.sendPreview.textContent = '';
    elements.sendSource.textContent = draft.error;
  } else {
    // Already scrubbed by the extension; scrub again before display.
    const scrub = globalThis.__kyberionPiiScrub;
    const text = typeof scrub === 'function' ? scrub(String(draft.text || '')) : '';
    sendDraft = { ...draft, text };
    elements.sendPreview.textContent = text;
    elements.sendSource.textContent = [
      draft.selection_only ? '選択範囲' : 'ページ本文',
      draft.title || '（タイトルなし）',
      draft.url_origin,
      `${text.length.toLocaleString('ja-JP')} 文字${draft.truncated ? '（上限で切り詰め）' : ''}`,
    ].join(' ・ ');
  }
  elements.sendResult.hidden = true;
  syncSendForm();
  if (focus) {
    selectTab('send');
    announce('送信フォームに下書きを入れました。内容を確認して送信してください。');
  }
}

bindAction(
  elements.sendLoadPageButton,
  async () => {
    const origin = state.current?.connected?.origin;
    if (!origin) throw new Error('先に接続タブから現在のページを接続してください。');
    const source = await getRedactedAiPageSource();
    receiveSendDraft(
      {
        url_origin: origin,
        title: source.title,
        text: source.text,
        truncated: source.truncated,
        selection_only: false,
      },
      false
    );
  },
  { busyLabel: '取り込み中…', busyNotice: 'ページ本文を PII 除去して取り込んでいます…' }
);

elements.sendClearButton.addEventListener('click', () => {
  sendDraft = null;
  elements.sendPreview.textContent = '';
  elements.sendSource.textContent = 'まだ本文がありません。';
  elements.sendResult.hidden = true;
  chrome.storage.session.set({ browserBridgeSendDraft: null }).catch(() => undefined);
  syncSendForm();
});

bindAction(
  elements.sendSubmitButton,
  async () => {
    const form = {
      mode: selectedRadio('send-mode'),
      tier: selectedRadio('send-tier'),
      tenantSlug: elements.sendTenantInput.value,
      confirmPublic: elements.sendPublicConfirm.checked,
      title: sendDraft?.title || '',
      urlOrigin: sendDraft?.url_origin,
      text: sendDraft?.text || '',
      selectionOnly: sendDraft?.selection_only === true,
      note: elements.sendNoteInput.value,
    };
    const checked = InboxModel.buildSendPagePayload(form);
    if (!checked.ok) throw new Error(checked.errors.join(' '));
    const response = await invoke('bridge:send-page', { form });
    if (response?.sendResult) renderSendResult(response.sendResult);
  },
  { busyLabel: '送信中…', busyNotice: 'Kyberion に送信しています…' }
);

function renderSendResult(result) {
  const box = elements.sendResult;
  box.replaceChildren();
  box.hidden = false;
  const heading = document.createElement('p');
  heading.className = 'intent-outcome';
  if (result.mode === 'intent') {
    heading.textContent = '送信しました（intent として照合）';
    box.append(heading);
    if (result.resolution) {
      // Reuse the Intent tab's resolution view and its Pattern B / A buttons.
      elements.intentInput.value = String(result.intent || '').slice(0, 1_000);
      renderIntentResolution(result.intent, result.resolution);
      const detail = document.createElement('p');
      detail.textContent =
        result.resolution.outcome === 'matched'
          ? '登録済みの手順が見つかりました。手順 → 意図 から Pattern B で実行できます。'
          : result.resolution.outcome === 'ambiguous'
            ? '候補が複数あります。手順 → 意図 で選んでください。'
            : '一致する手順はありません。手順 → 意図 から新しく記録できます。';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'secondary';
      open.textContent = '手順タブで続ける';
      open.addEventListener('click', () => openProcedures('intent'));
      box.append(detail, open);
    }
    return;
  }
  const ingest = result.ingest || {};
  const labels = {
    committed: 'ナレッジに登録しました',
    staged: '取り込み待ちの場所に置きました',
    not_committed: '置きましたが、ナレッジにはまだ登録されていません',
    failed: 'ナレッジへの登録に失敗しました',
  };
  heading.textContent = labels[ingest.status] || `状態: ${ingest.status || '不明'}`;
  box.append(heading);
  const lines = [
    result.staged_ref ? `置き場所: ${result.staged_ref}` : '',
    ingest.detail ? String(ingest.detail) : '',
    ingest.error ? `理由: ${ingest.error}` : '',
  ].filter(Boolean);
  lines.forEach((line) => {
    const p = document.createElement('p');
    p.textContent = line;
    box.append(p);
  });
  if (ingest.next) {
    const hint = document.createElement('p');
    hint.textContent = '次に実行するコマンド:';
    const code = document.createElement('code');
    code.className = 'inbox-command';
    code.textContent = String(ingest.next);
    box.append(hint, code);
  }
}

// ---------------------------------------------------------------------------
// Live tab: WebMCP tools the page exposes (read-only discovery)
// ---------------------------------------------------------------------------

bindAction(
  elements.webmcpProbeButton,
  async () => {
    const response = await invoke('bridge:probe-webmcp');
    const result = response?.webmcp;
    if (!result) return;
    const tools = result.tools || [];
    elements.webmcpTools.replaceChildren(
      ...tools.map((tool) => {
        const li = document.createElement('li');
        const name = document.createElement('strong');
        name.textContent = tool.name;
        li.append(name);
        if (tool.description) {
          const description = document.createElement('small');
          description.textContent = tool.description;
          li.append(description);
        }
        const keys = document.createElement('small');
        keys.textContent = `入力項目: ${(tool.input_keys || []).join(', ') || 'なし'}`;
        li.append(keys);
        return li;
      })
    );
    elements.webmcpStatus.textContent = result.error
      ? `確認できませんでした: ${result.error}`
      : !result.supported
        ? 'このページは WebMCP の AI ツールを公開していません（またはこの Chrome が未対応です）。'
        : tools.length === 0
          ? 'WebMCP は利用できますが、公開されているツールはありません。'
          : `${tools.length} 件のツールを公開しています（Kyberion はツールを呼び出しません）。${result.truncated ? '先頭 50 件のみ表示しています。' : ''}`;
  },
  { busyLabel: '確認中…', busyNotice: 'ページが公開している AI ツールを確認しています…' }
);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

syncSendForm();
connectMailboxPort();
setInterval(() => {
  try {
    mailboxPort?.postMessage({ type: 'keepalive' });
  } catch (_) {
    // reconnect happens on disconnect
  }
}, 20_000);

async function restorePrimaryTab() {
  try {
    const stored = await chrome.storage.session.get(PRIMARY_TAB_STORAGE_KEY);
    const name = stored?.[PRIMARY_TAB_STORAGE_KEY];
    if (PRIMARY_TABS.has(name)) {
      selectTab(name, { persist: false });
      return;
    }
  } catch (_) {
    /* ignore */
  }
  selectTab('live', { persist: false });
}

void restorePrimaryTab()
  .then(() =>
    chrome.runtime.sendMessage({ type: 'bridge:get-inbox' }).then((response) => {
      if (response?.ok) renderInbox(response.inbox);
    })
  )
  .catch(() => undefined);

chrome.runtime
  .sendMessage({ type: 'bridge:get-send-draft' })
  .then((response) => {
    const draft = response?.ok ? response.draft : null;
    if (!draft) return;
    // A draft prepared just now came from the context menu that opened us.
    const fresh = Date.now() - Date.parse(draft.prepared_at || '') < 15_000;
    receiveSendDraft(draft, fresh);
  })
  .catch(() => undefined);
