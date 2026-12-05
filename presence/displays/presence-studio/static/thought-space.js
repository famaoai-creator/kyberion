/*
 * Browser entrypoint for Presence Studio `/thought-space` (Phase A-1 + A-2).
 * DOM built with createElement/textContent only (zero innerHTML).
 */
/* global document, window, navigator, fetch, EventSource, AbortController, FileReader, Image */
import { createSpeechPlayer } from '/shared-ui/speech-player.js';
import { mountThoughtSpaceCanvas } from '/shared-ui/thought-space.js';
import { createVoiceController } from '/shared-ui/voice-controller.js';

function detectLocale() {
  try {
    const prefsLocale = window.KyberionPrefs?.locale?.();
    if (prefsLocale === 'en' || prefsLocale === 'ja') return prefsLocale;
    const stored =
      window.localStorage?.getItem('kyberion.ui.locale') ??
      window.localStorage?.getItem('kyberion.locale');
    if (stored === 'en' || stored === 'ja') return stored;
  } catch {
    // ignore storage errors
  }
  return document.documentElement.getAttribute('lang') === 'en' ? 'en' : 'ja';
}

function getSelectedTenant() {
  try {
    const value = window.localStorage?.getItem('front-desk.tenant');
    return value ? value.trim() : '';
  } catch {
    return '';
  }
}

function setText(id, value) {
  const node = document.getElementById(id);
  if (node && typeof value === 'string') node.textContent = value;
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  return { ok: response.ok, status: response.status, body };
}

async function main() {
  const locale = detectLocale();
  document.documentElement.setAttribute('lang', locale);

  const [uiBundleRes, vocabRes] = await Promise.all([
    fetchJson(`/shared-ui/messages/${locale}.json`),
    fetchJson(`/api/thought-space/vocabulary?locale=${encodeURIComponent(locale)}`),
  ]);

  const uiMessages = uiBundleRes.ok ? uiBundleRes.body.messages : null;
  const vocab = vocabRes.ok ? vocabRes.body.texts : {};
  const label = (key) => vocab[`presence_studio:${key}`] ?? '';

  document.title = label('thought_space_page_title');
  setText('ts-title', label('thought_space_title'));
  setText('ts-subtitle', label('thought_space_subtitle'));
  setText('ts-back-home', label('thought_space_back_home'));
  setText('ts-transport-label', label('thought_space_transport_label'));
  setText('ts-opt-native', label('thought_space_transport_native'));
  setText('ts-opt-gemini', label('thought_space_transport_gemini'));
  setText('ts-local-only-label', label('thought_space_local_only'));
  setText('ts-transcript-heading', label('thought_space_transcript_heading'));
  setText('ts-table-btn', label('thought_space_synthesize_table'));
  setText('ts-flow-btn', label('thought_space_synthesize_flow'));
  setText('ts-chart-btn', label('thought_space_synthesize_chart'));
  setText('ts-sequence-btn', label('thought_space_synthesize_sequence'));
  setText('ts-sketch-btn', label('thought_space_synthesize_sketch'));
  setText('ts-image-btn', label('thought_space_add_image'));
  setText('ts-readout-btn', label('thought_space_voice_readout_on'));
  setText('ts-voice-status', label('thought_space_voice_idle'));
  setText('ts-send-btn', label('thought_space_send'));
  setText('ts-voice-btn', label('thought_space_voice_start'));
  setText('ts-interrupt-btn', label('thought_space_interrupt'));
  setText('ts-promote-heading', label('thought_space_promote_heading'));
  setText('ts-promote-decision', label('thought_space_promote_decision'));
  setText('ts-promote-mission', label('thought_space_promote_mission'));
  setText('ts-promote-agenda', label('thought_space_promote_agenda'));

  const inputEl = document.getElementById('ts-input');
  if (inputEl) inputEl.setAttribute('placeholder', label('thought_space_prompt_placeholder'));

  const tenant = getSelectedTenant();
  const created = await fetchJson('/api/thought-space/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      locale,
      ...(tenant ? { tenant } : {}),
    }),
  });
  if (!created.ok || !created.body?.session_id) return;

  const sessionId = created.body.session_id;
  const transportSelect = document.getElementById('ts-transport-select');
  const localOnlyBox = document.getElementById('ts-local-only');
  const transcriptEl = document.getElementById('ts-transcript');
  const focusBarEl = document.getElementById('ts-focus-bar');
  const actionStatusEl = document.getElementById('ts-action-status');
  const voiceStatusEl = document.getElementById('ts-voice-status');
  const readoutBtn = document.getElementById('ts-readout-btn');
  const voiceBtn = document.getElementById('ts-voice-btn');
  const imageInput = document.getElementById('ts-image-input');
  const sendBtn = document.getElementById('ts-send-btn');
  const canvasHost = document.getElementById('thought-space-canvas');
  let currentHistory = Array.isArray(created.body.history) ? [...created.body.history] : [];
  let lastRenderedRevision =
    typeof created.body.state?.revision === 'number' ? created.body.state.revision : -1;
  let statusClearTimer = null;
  let voiceReadoutEnabled = true;
  let activeTurnAbort = null;
  const sketchControllers = new Map();

  function showActionStatus(text) {
    if (!actionStatusEl || !text) return;
    if (statusClearTimer !== null) window.clearTimeout(statusClearTimer);
    actionStatusEl.textContent = text;
    actionStatusEl.hidden = false;
    statusClearTimer = window.setTimeout(() => {
      actionStatusEl.hidden = true;
      statusClearTimer = null;
    }, 3200);
  }

  function setVoiceStatus(text, tone = 'idle') {
    if (!voiceStatusEl) return;
    voiceStatusEl.textContent = text;
    voiceStatusEl.setAttribute('data-tone', tone);
  }

  let voiceController = null;

  const speechPlayer = createSpeechPlayer({
    synthesizeUrl: '/api/voice/synthesize',
    lang: locale,
    onState: (playerState) => {
      if (playerState === 'speaking') {
        setVoiceStatus(label('thought_space_voice_speaking'), 'active');
      } else if (playerState === 'idle' && voiceController?.state !== 'listening') {
        setVoiceStatus(label('thought_space_voice_idle'), 'idle');
      }
    },
  });

  if (readoutBtn) {
    readoutBtn.addEventListener('click', () => {
      voiceReadoutEnabled = !voiceReadoutEnabled;
      readoutBtn.setAttribute('aria-pressed', voiceReadoutEnabled ? 'true' : 'false');
      readoutBtn.textContent = label(
        voiceReadoutEnabled ? 'thought_space_voice_readout_on' : 'thought_space_voice_readout_off'
      );
      if (voiceReadoutEnabled) {
        void speechPlayer.unlock();
      } else {
        speechPlayer.stop();
      }
    });
  }

  if (transportSelect) {
    transportSelect.value = created.body.transport;
    const geminiOpt = document.getElementById('ts-opt-gemini');
    if (geminiOpt) geminiOpt.disabled = !created.body.gemini_live_available;
  }

  function renderTranscript(history, options = {}) {
    if (!transcriptEl) return;
    while (transcriptEl.firstChild) transcriptEl.removeChild(transcriptEl.firstChild);
    for (const entry of history) {
      const card = document.createElement('div');
      card.className = 'ps-ts-msg';
      card.setAttribute('data-role', entry.role);
      const body = document.createElement('div');
      body.textContent = entry.text;
      card.appendChild(body);
      if (entry.role === 'assistant' && entry.text) {
        const actions = document.createElement('div');
        actions.className = 'ps-ts-msg__actions';
        const replay = document.createElement('button');
        replay.type = 'button';
        replay.className = 'ps-ts-btn';
        replay.textContent = label('thought_space_replay_audio');
        replay.addEventListener('click', () => {
          void speechPlayer.unlock();
          void speechPlayer.speak(entry.text, { lang: locale });
        });
        actions.appendChild(replay);
        card.appendChild(actions);
      }
      transcriptEl.appendChild(card);
    }
    if (options.pendingText) {
      const card = document.createElement('div');
      card.className = 'ps-ts-msg';
      card.setAttribute('data-role', 'assistant');
      card.setAttribute('data-pending', 'true');
      card.textContent = options.pendingText;
      transcriptEl.appendChild(card);
    }
    if (options.errorText) {
      const card = document.createElement('div');
      card.className = 'ps-ts-msg';
      card.setAttribute('data-role', 'error');
      card.textContent = options.errorText;
      transcriptEl.appendChild(card);
    }
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }

  function updateFocusBar(state) {
    if (!focusBarEl || !state) return;
    const hover = state.attention?.hover_target;
    const pinnedId = state.attention?.pinned_ids?.[0];
    let targetLabel = '';
    if (hover?.kind === 'node') {
      targetLabel = state.nodes?.find((n) => n.id === hover.id)?.label ?? '';
    } else if (hover?.kind === 'shelf') {
      targetLabel = state.shelf?.find((s) => s.id === hover.id)?.title ?? '';
    } else if (pinnedId) {
      targetLabel = state.nodes?.find((n) => n.id === pinnedId)?.label ?? '';
    }
    if (targetLabel) {
      focusBarEl.textContent = `${label('thought_space_focus_prefix')}: ${targetLabel}`;
      focusBarEl.hidden = false;
    } else {
      focusBarEl.textContent = '';
      focusBarEl.hidden = true;
    }
  }

  function applyCanvasState(state, scrollLatestArtifact = false) {
    if (!state) return;
    const prevCount = canvasHost?.querySelectorAll('.kb-thought-space__artifact').length ?? 0;
    lastRenderedRevision =
      typeof state.revision === 'number' ? state.revision : lastRenderedRevision;
    canvasController.update(state);
    updateFocusBar(state);
    if (scrollLatestArtifact && canvasHost) {
      const artifacts = canvasHost.querySelectorAll('.kb-thought-space__artifact');
      if (artifacts.length > 0 && artifacts.length >= prevCount) {
        artifacts[artifacts.length - 1]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      }
    }
  }

  async function postAttention(payload, statusMessage = '') {
    const res = await fetchJson(
      `/api/thought-space/sessions/${encodeURIComponent(sessionId)}/attention`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    if (res.ok && res.body?.state) {
      applyCanvasState(res.body.state, Boolean(statusMessage));
      if (transportSelect && res.body.transport) transportSelect.value = res.body.transport;
      if (statusMessage) showActionStatus(statusMessage);
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  async function compressDataUrlIfNeeded(dataUrl) {
    if (dataUrl.length <= 650_000) return dataUrl;
    const img = await new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = dataUrl;
    });
    if (!img) return null;
    const maxDim = 1024;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((img.width || 640) * scale));
    canvas.height = Math.max(1, Math.round((img.height || 480) * scale));
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return null;
    ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
    const compressed = canvas.toDataURL('image/jpeg', 0.85);
    return compressed.length <= 740_000 ? compressed : null;
  }

  async function attachImageFile(file) {
    if (!file || !String(file.type || '').startsWith('image/')) {
      showActionStatus(label('thought_space_image_too_large'));
      return;
    }
    try {
      const rawUrl = await blobToDataUrl(file);
      const dataUrl = await compressDataUrlIfNeeded(rawUrl);
      if (!dataUrl) {
        showActionStatus(label('thought_space_image_too_large'));
        return;
      }
      await postAttention(
        {
          kind: 'add_media',
          title: file.name || label('thought_space_add_image'),
          media_url: dataUrl,
          media_mime: file.type,
        },
        label('thought_space_artifact_added')
      );
    } catch {
      showActionStatus(label('thought_space_image_too_large'));
    }
  }

  async function saveSketchToBoard(name) {
    const controller = sketchControllers.get(name);
    let dataUrl = '';
    if (controller && typeof controller.toBlob === 'function') {
      const blob = await controller.toBlob();
      dataUrl = await blobToDataUrl(blob);
    } else {
      const canvas = canvasHost?.querySelector(`.kb-sketch-board[data-name="${name}"] canvas`);
      if (canvas && typeof canvas.toDataURL === 'function') {
        dataUrl = canvas.toDataURL('image/png');
      }
    }
    const safeUrl = dataUrl ? await compressDataUrlIfNeeded(dataUrl) : null;
    if (!safeUrl) {
      showActionStatus(label('thought_space_image_too_large'));
      return;
    }
    await postAttention(
      {
        kind: 'add_media',
        title: label('thought_space_synthesize_sketch'),
        media_url: safeUrl,
        media_mime: 'image/png',
      },
      label('thought_space_artifact_added')
    );
  }

  const canvasController = mountThoughtSpaceCanvas(canvasHost, {
    initialState: created.body.state,
    messages: uiMessages,
    locale,
    onHoverConfirm: (target) => void postAttention({ kind: 'hover', target }),
    onHoverEnd: () => void postAttention({ kind: 'clear_hover' }),
    onTogglePin: (nodeId) => void postAttention({ kind: 'pin', node_id: nodeId }),
    onSwitchView: (view) => void postAttention({ kind: 'view', view }),
    onSwitchAttentionMode: (mode) => void postAttention({ kind: 'mode', mode }),
    onOpenShelf: (shelfId) => void postAttention({ kind: 'open_shelf', shelf_id: shelfId }),
    onCloseArtifact: (artifactId) =>
      void postAttention({ kind: 'close_artifact', artifact_id: artifactId }),
    onA2UIAction: (action) => {
      if (!action?.id) return;
      if (action.id === 'drawing.ready' && action.payload?.name && action.payload?.controller) {
        sketchControllers.set(String(action.payload.name), action.payload.controller);
      } else if (action.id === 'thought_space.save_sketch' && action.payload?.name) {
        void saveSketchToBoard(String(action.payload.name));
      } else if (action.id === 'thought_space.copy_cli' && action.payload?.command) {
        const cmd = String(action.payload.command);
        void navigator.clipboard?.writeText?.(cmd).catch(() => {});
        showActionStatus(label('thought_space_copied_ok'));
      }
    },
  });

  if (typeof EventSource !== 'undefined') {
    const stream = new EventSource(
      `/api/thought-space/sessions/${encodeURIComponent(sessionId)}/events`
    );
    stream.addEventListener('state', (evt) => {
      try {
        const nextState = JSON.parse(evt.data);
        if (typeof nextState?.revision === 'number' && nextState.revision <= lastRenderedRevision) {
          return;
        }
        applyCanvasState(nextState);
      } catch {
        // ignore malformed stream frame
      }
    });
  }

  let busy = false;
  async function submitText(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text || busy) return;
    busy = true;
    void speechPlayer.unlock();
    speechPlayer.stop();
    if (sendBtn) sendBtn.disabled = true;
    const optimisticHistory = [
      ...currentHistory,
      { id: `pending-${Date.now()}`, role: 'user', text },
    ];
    renderTranscript(optimisticHistory, {
      pendingText: label('thought_space_thinking'),
    });
    activeTurnAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
      const res = await fetchJson(
        `/api/thought-space/sessions/${encodeURIComponent(sessionId)}/turn`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          ...(activeTurnAbort ? { signal: activeTurnAbort.signal } : {}),
        }
      );
      if (res.ok) {
        if (Array.isArray(res.body?.history)) {
          currentHistory = res.body.history;
          renderTranscript(currentHistory);
        }
        if (res.body?.state) applyCanvasState(res.body.state);
        if (voiceReadoutEnabled && res.body?.reply) {
          void speechPlayer.speak(res.body.reply, { lang: locale });
        }
      } else {
        renderTranscript(optimisticHistory, {
          errorText: res.body?.error || label('thought_space_send_error'),
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        currentHistory = optimisticHistory;
        renderTranscript(currentHistory);
      } else {
        renderTranscript(optimisticHistory, {
          errorText: label('thought_space_send_error'),
        });
      }
    } finally {
      activeTurnAbort = null;
      busy = false;
      if (sendBtn) sendBtn.disabled = false;
      inputEl?.focus();
    }
  }

  document.getElementById('ts-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = inputEl?.value ?? '';
    if (inputEl) inputEl.value = '';
    void submitText(text);
  });

  inputEl?.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const text = inputEl.value;
      inputEl.value = '';
      void submitText(text);
    }
  });

  document.getElementById('ts-table-btn')?.addEventListener('click', () => {
    void postAttention(
      { kind: 'synthesize_visual', visual_kind: 'table' },
      label('thought_space_artifact_added')
    );
  });
  document.getElementById('ts-flow-btn')?.addEventListener('click', () => {
    void postAttention(
      { kind: 'synthesize_visual', visual_kind: 'flow' },
      label('thought_space_artifact_added')
    );
  });
  document.getElementById('ts-chart-btn')?.addEventListener('click', () => {
    void postAttention(
      { kind: 'synthesize_visual', visual_kind: 'chart' },
      label('thought_space_artifact_added')
    );
  });
  document.getElementById('ts-sequence-btn')?.addEventListener('click', () => {
    void postAttention(
      { kind: 'synthesize_visual', visual_kind: 'sequence' },
      label('thought_space_artifact_added')
    );
  });
  document.getElementById('ts-sketch-btn')?.addEventListener('click', () => {
    void postAttention(
      { kind: 'synthesize_visual', visual_kind: 'sketch' },
      label('thought_space_artifact_added')
    );
  });
  document.getElementById('ts-image-btn')?.addEventListener('click', () => {
    imageInput?.click();
  });
  imageInput?.addEventListener('change', () => {
    const file = imageInput.files?.[0];
    imageInput.value = '';
    if (file) void attachImageFile(file);
  });
  canvasHost?.addEventListener('dragover', (event) => {
    event.preventDefault();
  });
  canvasHost?.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file && String(file.type || '').startsWith('image/')) {
      event.preventDefault();
      void attachImageFile(file);
    }
  });
  document.getElementById('ts-interrupt-btn')?.addEventListener('click', () => {
    speechPlayer.stop();
    voiceController?.stop();
    activeTurnAbort?.abort();
    setVoiceStatus(label('thought_space_voice_stopped'), 'idle');
    void fetchJson(`/api/thought-space/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  });

  async function promote(target) {
    const res = await fetchJson(
      `/api/thought-space/sessions/${encodeURIComponent(sessionId)}/promote`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      }
    );
    if (res.ok && res.body?.state) {
      applyCanvasState(res.body.state, true);
      showActionStatus(label('thought_space_promote_copied'));
    }
  }
  document.getElementById('ts-promote-decision')?.addEventListener('click', () => {
    void promote('decision_record');
  });
  document.getElementById('ts-promote-mission')?.addEventListener('click', () => {
    void promote('mission_outcome');
  });
  document.getElementById('ts-promote-agenda')?.addEventListener('click', () => {
    void promote('customer_agenda');
  });

  const syncTransport = () => {
    void postAttention({
      kind: 'switch_transport',
      preferred: transportSelect?.value,
      local_only: Boolean(localOnlyBox?.checked),
    });
  };
  transportSelect?.addEventListener('change', syncTransport);
  localOnlyBox?.addEventListener('change', syncTransport);

  voiceController = createVoiceController({
    win: window,
    mode: 'dictation',
    continuous: true,
    meter: false,
    lang: locale === 'ja' ? 'ja-JP' : 'en-US',
    onState: (micState) => {
      if (voiceBtn) {
        const active = micState === 'listening' || micState === 'requesting';
        voiceBtn.textContent = label(
          active ? 'thought_space_voice_stop' : 'thought_space_voice_start'
        );
        voiceBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      if (micState === 'listening') {
        setVoiceStatus(label('thought_space_voice_listening'), 'active');
      } else if (micState === 'idle' && speechPlayer.state === 'idle') {
        setVoiceStatus(label('thought_space_voice_idle'), 'idle');
      }
    },
    onTranscript: ({ text, final }) => {
      if (!final) {
        if (inputEl && !busy) inputEl.value = text;
        setVoiceStatus(text, 'active');
        return;
      }
      if (inputEl) inputEl.value = '';
      if (text) void submitText(text);
    },
    onError: (code) => {
      if (code === 'not_supported') {
        setVoiceStatus(label('thought_space_voice_unsupported'), 'error');
        showActionStatus(label('thought_space_voice_unsupported'));
      } else if (code === 'permission_denied') {
        setVoiceStatus(label('thought_space_voice_denied'), 'error');
        showActionStatus(label('thought_space_voice_denied'));
      } else if (code !== 'aborted') {
        setVoiceStatus(label('thought_space_voice_idle'), 'idle');
      }
    },
  });

  if (voiceBtn) {
    if (voiceController.supported === false) {
      setVoiceStatus(label('thought_space_voice_unsupported'), 'idle');
    }
    voiceBtn.addEventListener('click', () => {
      void speechPlayer.unlock();
      speechPlayer.stop();
      if (voiceController.supported === false) {
        setVoiceStatus(label('thought_space_voice_unsupported'), 'error');
        showActionStatus(label('thought_space_voice_unsupported'));
        return;
      }
      if (voiceController.state === 'listening' || voiceController.state === 'requesting') {
        voiceController.stop();
      } else {
        void voiceController.start();
      }
    });
  }
}

void main();
