/**
 * Customer-room conversational avatar hearing panel (HR-05: 1a + 2a + 2b).
 *
 * Left pane: `ui:talking-avatar` (tenant-published `_avatar` frames or product
 * SVGs), delegation boundary banner, conversation log, quick-reply chips, text
 * input, mic dictation (2a), speech playback with lipsync (2a), and live voice
 * toggle (2b).
 * Right pane: hearing objective, live progress, auto-filled draft sheet (with
 * direct inline editing & spotlighting), follow-up escalation notes, and
 * "Review & submit" leading into the existing `/api/respond` confirmation flow.
 *
 * All UI copy comes from `t(key, params)` (zero hardcoded user strings) and all
 * HTTP calls go through the injected `fetchFn` (fetch-boundary clean).
 */
import type {
  KbAction,
  renderA2UI as RenderA2UIFn,
} from '../../../../../libs/shared-ui/vanilla/kyberion-ui.js';
import type { KbTalkingAvatarRuntimeController } from '../../../../../libs/shared-ui/vanilla/avatar.js';
import type {
  createSpeechPlayer as CreateSpeechPlayerFn,
  KbSpeechPlayer,
} from '../../../../../libs/shared-ui/vanilla/speech-player.js';
import type {
  createVoiceController as CreateVoiceControllerFn,
  KbVoiceController,
} from '../../../../../libs/shared-ui/vanilla/voice-controller.js';
import { converse, fetchAvatarExpression, requestLiveSession, type FetchFn } from './api.js';
import { createCallout } from './callout.js';
import { createLiveVoiceClient, type LiveVoiceClient } from './live-client.js';
import {
  mountCustomerThoughtBoard,
  type CustomerThoughtBoardHandle,
} from './thought-space-bridge.js';
import {
  applyDialoguePatches,
  describeValue,
  draftToSnapshot,
  emptyDraft,
  GENERAL_QUESTION_MAX,
  keepAvailable,
  type AvatarExpression,
  type DialogueDraftPatch,
  type DialogueDraftSnapshot,
  type Draft,
  type RoomLocale,
  type ScreenState,
  type ViewAttachment,
  type ViewEntry,
  type ViewOpen,
  screenForReason,
} from './model.js';

export interface ConversationTurnItem {
  role: 'assistant' | 'user';
  text: string;
}

export interface ConverseViewOptions {
  container: HTMLElement;
  view: ViewOpen;
  locale: RoomLocale;
  token: string;
  fetchFn: FetchFn;
  drafts: Map<string, Draft>;
  history?: ConversationTurnItem[];
  initialFocusEntryId?: string | null;
  initialSuggestedReplies?: string[];
  onFocusChange?: (entryId: string | null) => void;
  onSuggestedRepliesChange?: (replies: string[]) => void;
  getGeneralQuestion: () => string;
  setGeneralQuestion: (next: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  uiMessages?: Record<string, string>;
  resolveAttachmentUrl?: (attachment: ViewAttachment) => Promise<string | null>;
  attachmentsBlock: (entry: ViewEntry) => HTMLElement | null;
  linksBlock: (entry: ViewEntry) => HTMLElement | null;
  onProceedReview: () => void;
  onProgressChange: () => void;
  onFatalState: (state: ScreenState) => void;
}

export interface ConverseViewHandle {
  dispose(): void;
}

const DEFAULT_AVATAR_IMAGES: Record<string, string> = {
  neutral: '/assets/avatars/kyberion-neutral.svg',
  joy: '/assets/avatars/kyberion-joy.svg',
  thinking: '/assets/avatars/kyberion-thinking.svg',
  listening: '/assets/avatars/kyberion-listening.svg',
  blink: '/assets/avatars/kyberion-blink.svg',
};
const DEFAULT_MOUTH = { x: 0.5, y: 0.51, width: 0.16 };

function loadUiModule<T>(urlPath: string): Promise<T> {
  const target = urlPath;
  return import(target) as Promise<T>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountConverseView(opts: ConverseViewOptions): ConverseViewHandle {
  const {
    container,
    view,
    locale,
    token,
    fetchFn,
    drafts,
    getGeneralQuestion,
    setGeneralQuestion,
    t,
  } = opts;

  let disposed = false;
  let avatarController: KbTalkingAvatarRuntimeController | null = null;
  let speechPlayer: KbSpeechPlayer | null = null;
  let voiceController: KbVoiceController | null = null;
  let liveClient: LiveVoiceClient | null = null;
  const avatarBlobUrls: string[] = [];

  const history: ConversationTurnItem[] = opts.history ?? [];
  let focusEntryId: string | null =
    opts.initialFocusEntryId !== undefined
      ? opts.initialFocusEntryId
      : (view.entries[0]?.entry_id ?? null);
  let currentExpression: AvatarExpression =
    view.entries[0]?.presentation?.expression ?? 'listening';
  let avatarStatus: 'idle' | 'listening' | 'thinking' | 'speaking' | 'muted' | 'error' = 'idle';
  let suggestedReplies: string[] = opts.initialSuggestedReplies ?? [];
  let voiceReplyEnabled = true;
  let sendingTurn = false;
  let liveActive = false;
  let liveUserBuffer = '';

  const setFocusEntry = (next: string | null): void => {
    focusEntryId = next;
    opts.onFocusChange?.(next);
  };
  const setSuggestedReplies = (next: string[]): void => {
    suggestedReplies = next;
    opts.onSuggestedRepliesChange?.(next);
  };

  // Root 2-column grid
  const layout = el('div', 'cr-converse');
  const leftPane = el('section', 'kb-section cr-converse__left');
  const rightPane = el('section', 'kb-section cr-converse__right');
  layout.append(leftPane, rightPane);
  container.append(layout);

  // Left pane structure
  const avatarHeader = el('div', 'cr-avatar-head');
  const avatarStage = el('div', 'cr-avatar-stage');
  const avatarMeta = el('div', 'cr-avatar-meta');
  const statusPill = el('span', 'kb-status-pill', t('avatar_status_idle'));
  const voiceToggleBtn = el(
    'button',
    'kb-btn kb-btn--secondary cr-btn-compact',
    t('avatar_voice_on')
  );
  voiceToggleBtn.type = 'button';
  const stopAudioBtn = el(
    'button',
    'kb-btn kb-btn--secondary cr-btn-compact',
    t('avatar_stop_audio')
  );
  stopAudioBtn.type = 'button';
  stopAudioBtn.hidden = true;
  const liveBtn = el('button', 'kb-btn kb-btn--secondary cr-btn-compact', t('avatar_live_start'));
  liveBtn.type = 'button';
  const avatarControls = el('div', 'cr-avatar-controls');
  avatarControls.append(statusPill, voiceToggleBtn, stopAudioBtn, liveBtn);
  avatarMeta.append(el('p', 'kb-section__title', t('avatar_name')), avatarControls);
  avatarHeader.append(avatarStage, avatarMeta);

  const boundaryText =
    view.agenda.presentation?.delegation_boundary ?? t('avatar_delegation_default');
  const { box: boundaryBox, content: boundaryContent } = createCallout(
    document,
    'div',
    'cr-boundary',
    'info'
  );
  boundaryContent.append(el('p', 'kb-text kb-text--caption', boundaryText));

  const liveNotice = el('p', 'kb-text kb-text--caption cr-live-notice');
  liveNotice.hidden = true;

  const logList = el('div', 'cr-chat-log');
  logList.setAttribute('role', 'log');
  logList.setAttribute('aria-live', 'polite');

  const chipsWrap = el('div', 'cr-chips');
  const focusBanner = el('div', 'cr-focus-pill');
  focusBanner.hidden = true;
  const composer = el('form', 'cr-composer');
  const textInput = el('textarea', 'kb-input cr-composer__input');
  textInput.rows = 2;
  textInput.placeholder = t('avatar_input_placeholder');
  textInput.setAttribute('aria-label', t('avatar_input_placeholder'));
  const composerActions = el('div', 'cr-composer__actions');
  const micBtn = el('button', 'kb-btn kb-btn--secondary', t('avatar_mic_start'));
  micBtn.type = 'button';
  const sendBtn = el('button', 'kb-btn kb-btn--primary', t('avatar_send'));
  sendBtn.type = 'submit';
  composerActions.append(micBtn, sendBtn);
  composer.append(textInput, composerActions);

  leftPane.append(avatarHeader, boundaryBox, liveNotice, logList, chipsWrap, focusBanner, composer);

  // Right pane structure
  const sheetHead = el('div', 'cr-sheet-head');
  const sheetProgress = el('span', 'kb-status-pill cr-progress');
  sheetHead.append(el('h2', 'kb-section__title', t('avatar_sheet_heading')), sheetProgress);
  const progressBar = el('progress', 'cr-progress-bar');
  progressBar.max = Math.max(1, view.entries.length);
  progressBar.value = 0;
  const sheetHint = el('p', 'kb-text kb-text--caption', t('avatar_sheet_hint'));
  const { box: allFilledBox, content: allFilledContent } = createCallout(
    document,
    'div',
    'cr-all-filled',
    'success'
  );
  allFilledContent.append(el('p', 'kb-text kb-text--caption', t('avatar_all_filled_hint')));
  allFilledBox.hidden = true;
  const sheetList = el('div', 'kb-stack cr-sheet-list');
  sheetList.dataset.gap = 'sm';

  const paneTabs = el('div', 'cr-pane-tabs');
  const sheetTabBtn = el(
    'button',
    'kb-btn kb-btn--secondary cr-btn-compact',
    t('avatar_pane_sheet')
  );
  sheetTabBtn.type = 'button';
  sheetTabBtn.setAttribute('aria-pressed', 'true');
  const boardTabBtn = el(
    'button',
    'kb-btn kb-btn--secondary cr-btn-compact',
    t('avatar_pane_board')
  );
  boardTabBtn.type = 'button';
  boardTabBtn.setAttribute('aria-pressed', 'false');
  const compareBtn = el(
    'button',
    'kb-btn kb-btn--secondary cr-btn-compact',
    t('avatar_board_compare')
  );
  compareBtn.type = 'button';
  compareBtn.hidden = true;
  paneTabs.append(sheetTabBtn, boardTabBtn, compareBtn);
  const boardWrap = el('div', 'cr-board-host');
  boardWrap.hidden = true;
  let pointingTopic: string | null = null;
  let thoughtBoard: CustomerThoughtBoardHandle | null = null;

  const setRightPaneMode = (mode: 'sheet' | 'board'): void => {
    const isBoard = mode === 'board';
    sheetList.hidden = isBoard;
    boardWrap.hidden = !isBoard;
    compareBtn.hidden = !isBoard;
    sheetTabBtn.setAttribute('aria-pressed', isBoard ? 'false' : 'true');
    boardTabBtn.setAttribute('aria-pressed', isBoard ? 'true' : 'false');
    if (isBoard && !thoughtBoard) {
      thoughtBoard = mountCustomerThoughtBoard(boardWrap, {
        view,
        drafts,
        locale,
        uiMessages: opts.uiMessages,
        resolveAttachmentUrl: opts.resolveAttachmentUrl,
        getFocusEntryId: () => focusEntryId,
        onFocusEntry: (entryId) => {
          setFocusEntry(entryId);
          updateFocusStylesOnly();
        },
        onPointingTopic: (topic) => {
          pointingTopic = topic;
          if (topic) {
            focusBanner.textContent = `${t('avatar_board_focus_prefix')}: ${topic}`;
            focusBanner.hidden = false;
          } else {
            focusBanner.textContent = '';
            focusBanner.hidden = true;
          }
        },
        labels: {
          answered: t('avatar_board_answered'),
          compareTitle: t('avatar_board_compare'),
          columns: {
            topic: t('avatar_board_col_topic'),
            options: t('avatar_board_col_options'),
            draft: t('avatar_board_col_draft'),
          },
        },
      });
    } else if (isBoard) {
      thoughtBoard?.refresh();
    }
  };
  sheetTabBtn.addEventListener('click', () => setRightPaneMode('sheet'));
  boardTabBtn.addEventListener('click', () => setRightPaneMode('board'));
  compareBtn.addEventListener('click', () => {
    setRightPaneMode('board');
    thoughtBoard?.openComparison();
  });

  const escalationSection = el('div', 'cr-escalation');
  const escalationField = el('label', 'kb-field');
  escalationField.append(el('span', 'kb-field__label', t('avatar_escalation_heading')));
  const escalationArea = el('textarea', 'kb-input');
  escalationArea.rows = 3;
  escalationArea.maxLength = GENERAL_QUESTION_MAX;
  escalationArea.value = getGeneralQuestion();
  const escalationCounter = el(
    'span',
    'kb-text kb-text--caption cr-escalation__counter',
    t('avatar_escalation_counter', {
      count: escalationArea.value.length,
      max: GENERAL_QUESTION_MAX,
    })
  );
  const syncEscalationCounter = (): void => {
    escalationCounter.textContent = t('avatar_escalation_counter', {
      count: escalationArea.value.length,
      max: GENERAL_QUESTION_MAX,
    });
  };
  escalationArea.addEventListener('input', () => {
    setGeneralQuestion(escalationArea.value);
    syncEscalationCounter();
    proceedBtn.disabled =
      view.entries.filter(isEntryFilled).length === 0 && !escalationArea.value.trim();
    opts.onProgressChange();
  });
  escalationField.append(escalationArea, escalationCounter);
  escalationSection.append(escalationField);

  const reviewActionBar = el('div', 'cr-sheet-actions');
  const proceedBtn = el('button', 'kb-btn kb-btn--primary', t('avatar_proceed_review'));
  proceedBtn.type = 'button';
  proceedBtn.addEventListener('click', () => {
    stopActiveAudio();
    opts.onProceedReview();
  });
  reviewActionBar.append(proceedBtn);

  rightPane.append(
    sheetHead,
    progressBar,
    paneTabs,
    sheetHint,
    allFilledBox,
    sheetList,
    boardWrap,
    escalationSection,
    reviewActionBar
  );

  function stopActiveAudio(): void {
    try {
      speechPlayer?.stop();
    } catch {
      /* ignore */
    }
    try {
      voiceController?.stop();
    } catch {
      /* ignore */
    }
    try {
      liveClient?.stop();
      liveClient = null;
      liveActive = false;
      liveBtn.textContent = t('avatar_live_start');
    } catch {
      /* ignore */
    }
  }

  function updateAvatarVisual(): void {
    const labelKey =
      avatarStatus === 'listening'
        ? 'avatar_status_listening'
        : avatarStatus === 'thinking'
          ? 'avatar_status_thinking'
          : avatarStatus === 'speaking'
            ? 'avatar_status_speaking'
            : avatarStatus === 'muted'
              ? 'avatar_status_muted'
              : avatarStatus === 'error'
                ? 'avatar_status_error'
                : 'avatar_status_idle';
    statusPill.textContent = t(labelKey);
    stopAudioBtn.hidden = avatarStatus !== 'speaking';
    if (avatarController) {
      avatarController.setState(avatarStatus);
      avatarController.setExpression(currentExpression);
    }
  }

  function renderChatLog(): void {
    logList.replaceChildren();
    const turns: ConversationTurnItem[] =
      history.length > 0
        ? history
        : [
            {
              role: 'assistant',
              text: view.agenda.presentation?.opening_greeting ?? t('avatar_greeting_default'),
            },
          ];
    for (const turn of turns) {
      const bubble = el(
        'div',
        `cr-chat-bubble ${turn.role === 'assistant' ? 'cr-chat-bubble--assistant' : 'cr-chat-bubble--user'}`
      );
      bubble.append(el('p', 'kb-text cr-question', turn.text));
      if (turn.role === 'assistant' && history.length > 0) {
        const replay = el(
          'button',
          'kb-btn kb-btn--secondary cr-btn-compact cr-replay-btn',
          t('avatar_replay_audio')
        );
        replay.type = 'button';
        replay.addEventListener('click', () => {
          void speakReply(turn.text, true);
        });
        bubble.append(replay);
      }
      logList.append(bubble);
    }
    if (sendingTurn) {
      const thinking = el(
        'div',
        'cr-chat-bubble cr-chat-bubble--assistant cr-chat-bubble--thinking'
      );
      thinking.setAttribute('aria-busy', 'true');
      thinking.append(el('p', 'kb-text kb-text--muted', t('avatar_thinking_bubble')));
      logList.append(thinking);
    }
    logList.scrollTop = logList.scrollHeight;
  }

  function renderChips(): void {
    chipsWrap.replaceChildren();
    for (const replyText of suggestedReplies) {
      const chip = el('button', 'kb-btn kb-btn--secondary cr-chip', replyText);
      chip.type = 'button';
      chip.disabled = sendingTurn;
      chip.addEventListener('click', () => {
        void submitUtterance(replyText);
      });
      chipsWrap.append(chip);
    }
  }

  function draftSummaryText(entry: ViewEntry): string {
    const draft = drafts.get(entry.entry_id);
    if (!draft) return t('avatar_unanswered');
    if (draft.choice === 'keep') {
      const w = describeValue(entry, entry.current.value);
      return w.kind === 'text' ? t('choice_keep_with', { value: w.text }) : t('choice_keep');
    }
    if (draft.choice === 'approve') return t('approve');
    if (draft.choice === 'request_changes') {
      return `${t('request_changes')}${draft.comment ? `: ${draft.comment}` : ''}`;
    }
    if (draft.choice === 'reject') {
      return `${t('reject')}${draft.comment ? `: ${draft.comment}` : ''}`;
    }
    if (draft.choice === 'option' && draft.optionIndex !== undefined) {
      return entry.options[draft.optionIndex]?.label ?? t('avatar_unanswered');
    }
    if (entry.kind === 'ranking' && draft.ranking.length > 0) {
      return draft.ranking
        .map((idx) => entry.options[idx]?.label)
        .filter((s): s is string => Boolean(s))
        .join(' > ');
    }
    if (draft.text.trim()) return draft.text.trim();
    return t('avatar_unanswered');
  }

  function isEntryFilled(entry: ViewEntry): boolean {
    const d = drafts.get(entry.entry_id);
    if (!d) return false;
    if (d.choice === 'keep' || d.choice === 'approve') return true;
    if (d.choice === 'request_changes' || d.choice === 'reject') return Boolean(d.comment.trim());
    if (d.choice === 'option') return d.optionIndex !== undefined;
    if (entry.kind === 'ranking') return d.ranking.length > 0;
    return Boolean(d.text.trim());
  }

  function repliesForEntry(entry: ViewEntry): string[] {
    if (entry.presentation?.suggested_replies?.length) {
      return entry.presentation.suggested_replies;
    }
    if (entry.kind === 'choice' && entry.options.length > 0) {
      return entry.options.map((o) => o.label);
    }
    if (entry.kind === 'approval') {
      return [t('approve'), t('request_changes')];
    }
    return [];
  }

  function updateFocusStylesOnly(): void {
    for (const node of sheetList.querySelectorAll<HTMLElement>('.cr-sheet-item')) {
      const id = node.dataset.entry ?? '';
      const isFocused = id === focusEntryId;
      node.classList.toggle('cr-sheet-item--focus', isFocused);
      const badge = node.querySelector<HTMLElement>('.cr-sheet-item__badge');
      const entry = view.entries.find((e) => e.entry_id === id);
      if (badge && entry) {
        if (isFocused) {
          badge.textContent = t('avatar_focus_badge');
          badge.hidden = false;
        } else if (entry.requires_customer) {
          badge.textContent = t('needs_decision');
          badge.hidden = false;
        } else {
          badge.hidden = true;
        }
      }
      const spotlight = node.querySelector<HTMLElement>('.cr-sheet-spotlight');
      if (spotlight) spotlight.hidden = !isFocused;
    }
  }

  function renderSheet(): void {
    const filledCount = view.entries.filter(isEntryFilled).length;
    sheetProgress.textContent = t('avatar_progress', {
      answered: filledCount,
      total: view.entries.length,
    });
    progressBar.max = Math.max(1, view.entries.length);
    progressBar.value = filledCount;
    const allFilled = view.entries.length > 0 && filledCount === view.entries.length;
    allFilledBox.hidden = !allFilled;
    const hasGeneral = Boolean(getGeneralQuestion().trim());
    proceedBtn.disabled = filledCount === 0 && !hasGeneral;
    opts.onProgressChange();

    sheetList.replaceChildren();
    for (const entry of view.entries) {
      const focused = entry.entry_id === focusEntryId;
      const filled = isEntryFilled(entry);
      const card = el(
        'article',
        `cr-sheet-item${focused ? ' cr-sheet-item--focus' : ''}${filled ? ' cr-sheet-item--filled' : ''}`
      );
      card.dataset.entry = entry.entry_id;

      const head = el('div', 'cr-sheet-item__head');
      head.append(el('h3', 'kb-text cr-sheet-item__title', entry.question));
      const badge = el(
        'span',
        'kb-status-pill cr-sheet-item__badge',
        focused ? t('avatar_focus_badge') : entry.requires_customer ? t('needs_decision') : ''
      );
      badge.hidden = !focused && !entry.requires_customer;
      head.append(badge);
      card.append(head);

      const spotlight = el('div', 'cr-sheet-spotlight');
      const attachments = opts.attachmentsBlock(entry);
      if (attachments) spotlight.append(attachments);
      const links = opts.linksBlock(entry);
      if (links) spotlight.append(links);
      if (spotlight.childElementCount > 0) {
        spotlight.hidden = !focused;
        card.append(spotlight);
      }

      const draft = drafts.get(entry.entry_id) ?? emptyDraft();
      if (entry.kind === 'choice' && entry.options.length > 0) {
        const select = el('select', 'kb-input cr-sheet-select');
        select.setAttribute('aria-label', entry.question);
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = t('avatar_unanswered');
        select.append(emptyOpt);
        entry.options.forEach((opt, idx) => {
          const optEl = document.createElement('option');
          optEl.value = String(idx);
          optEl.textContent = opt.label;
          if (draft.choice === 'option' && draft.optionIndex === idx) optEl.selected = true;
          select.append(optEl);
        });
        if (keepAvailable(entry)) {
          const keepOpt = document.createElement('option');
          keepOpt.value = '__keep__';
          keepOpt.textContent = t('choice_keep');
          if (draft.choice === 'keep') keepOpt.selected = true;
          select.append(keepOpt);
        }
        select.addEventListener('change', () => {
          const nextDraft = drafts.get(entry.entry_id) ?? emptyDraft();
          if (select.value === '__keep__') {
            nextDraft.choice = 'keep';
            nextDraft.optionIndex = undefined;
          } else if (select.value === '') {
            nextDraft.choice = undefined;
            nextDraft.optionIndex = undefined;
          } else {
            nextDraft.choice = 'option';
            nextDraft.optionIndex = Number(select.value);
          }
          drafts.set(entry.entry_id, nextDraft);
          renderSheet();
        });
        card.append(select);
      } else if (entry.kind === 'approval') {
        const select = el('select', 'kb-input cr-sheet-select');
        select.setAttribute('aria-label', entry.question);
        for (const [val, labelText] of [
          ['', t('avatar_unanswered')],
          ['approve', t('approve')],
          ['request_changes', t('request_changes')],
          ['reject', t('reject')],
        ] as const) {
          const optEl = document.createElement('option');
          optEl.value = val;
          optEl.textContent = labelText;
          if ((draft.choice ?? '') === val) optEl.selected = true;
          select.append(optEl);
        }
        select.addEventListener('change', () => {
          const nextDraft = drafts.get(entry.entry_id) ?? emptyDraft();
          nextDraft.choice =
            select.value === 'approve' ||
            select.value === 'request_changes' ||
            select.value === 'reject'
              ? select.value
              : undefined;
          drafts.set(entry.entry_id, nextDraft);
          renderSheet();
        });
        card.append(select);
        if (draft.choice === 'request_changes' || draft.choice === 'reject') {
          const commentInput = el('input', 'kb-input');
          commentInput.type = 'text';
          commentInput.value = draft.comment;
          commentInput.placeholder = t('comment_placeholder');
          commentInput.setAttribute('aria-label', t('comment_required_label'));
          commentInput.addEventListener('input', () => {
            const nextDraft = drafts.get(entry.entry_id) ?? emptyDraft();
            nextDraft.comment = commentInput.value;
            drafts.set(entry.entry_id, nextDraft);
            const count = view.entries.filter(isEntryFilled).length;
            sheetProgress.textContent = t('avatar_progress', {
              answered: count,
              total: view.entries.length,
            });
            progressBar.value = count;
            allFilledBox.hidden = !(view.entries.length > 0 && count === view.entries.length);
            card.classList.toggle('cr-sheet-item--filled', isEntryFilled(entry));
            proceedBtn.disabled = count === 0 && !getGeneralQuestion().trim();
            opts.onProgressChange();
          });
          card.append(commentInput);
        }
      } else if (entry.kind === 'hearing') {
        const input = el('textarea', 'kb-input cr-sheet-textarea');
        input.rows = focused ? 3 : 2;
        input.value = draft.text;
        input.placeholder = t('avatar_unanswered');
        input.setAttribute('aria-label', entry.question);
        input.addEventListener('input', () => {
          const nextDraft = drafts.get(entry.entry_id) ?? emptyDraft();
          nextDraft.choice = undefined;
          nextDraft.text = input.value;
          drafts.set(entry.entry_id, nextDraft);
          const count = view.entries.filter(isEntryFilled).length;
          sheetProgress.textContent = t('avatar_progress', {
            answered: count,
            total: view.entries.length,
          });
          progressBar.value = count;
          allFilledBox.hidden = !(view.entries.length > 0 && count === view.entries.length);
          card.classList.toggle('cr-sheet-item--filled', isEntryFilled(entry));
          proceedBtn.disabled = count === 0 && !getGeneralQuestion().trim();
          opts.onProgressChange();
        });
        card.append(input);
      } else {
        card.append(el('p', 'kb-text kb-text--muted', draftSummaryText(entry)));
      }

      card.addEventListener('click', () => {
        if (focusEntryId !== entry.entry_id) {
          setFocusEntry(entry.entry_id);
          updateFocusStylesOnly();
          setSuggestedReplies(repliesForEntry(entry));
          renderChips();
        }
      });
      sheetList.append(card);
    }
    thoughtBoard?.refresh();
  }

  function currentSnapshots(): DialogueDraftSnapshot[] {
    const out: DialogueDraftSnapshot[] = [];
    for (const entry of view.entries) {
      const snap = draftToSnapshot(entry, drafts.get(entry.entry_id));
      if (snap) out.push(snap);
    }
    return out;
  }

  function appendEscalation(note: string): void {
    const trimmed = note.trim();
    if (!trimmed) return;
    const prev = getGeneralQuestion().trim();
    if (prev.includes(trimmed)) return;
    const next = prev ? `${prev}\n${trimmed}` : trimmed;
    setGeneralQuestion(next);
    escalationArea.value = next;
    syncEscalationCounter();
    opts.onProgressChange();
  }

  async function speakReply(text: string, force = false): Promise<void> {
    if ((!voiceReplyEnabled && !force) || !speechPlayer || liveActive || disposed) return;
    await speechPlayer.unlock();
    await speechPlayer.speak(text, {
      lang: locale,
    });
  }

  async function submitUtterance(rawText: string, silentUserTurn = false): Promise<void> {
    const text = rawText.trim();
    if (!text || sendingTurn || disposed) return;
    sendingTurn = true;
    sendBtn.disabled = true;
    sendBtn.textContent = t('avatar_sending');
    avatarStatus = 'thinking';
    currentExpression = 'thinking';
    updateAvatarVisual();
    renderChips();

    if (!silentUserTurn && text !== '__start__') {
      history.push({ role: 'user', text });
    }
    renderChatLog();

    const res = await converse(fetchFn, token, {
      content_hash: view.content_hash,
      utterance: text,
      focus_entry_id: focusEntryId,
      history: history.slice(-12),
      drafts: currentSnapshots(),
    });

    sendingTurn = false;
    sendBtn.disabled = false;
    sendBtn.textContent = t('avatar_send');
    if (disposed) return;

    const body = res.body;
    if (!body || body.ok !== true) {
      const reason = body?.reason;
      if (
        reason === 'stale_version' ||
        reason === 'closed' ||
        reason === 'expired' ||
        reason === 'revoked' ||
        reason === 'invalid_link'
      ) {
        opts.onFatalState(screenForReason(reason));
        return;
      }
      avatarStatus = 'error';
      updateAvatarVisual();
      history.push({ role: 'assistant', text: t('avatar_turn_error') });
      renderChatLog();
      renderChips();
      return;
    }

    const patches = Array.isArray(body.draft_patches)
      ? (body.draft_patches as DialogueDraftPatch[])
      : [];
    if (patches.length > 0) {
      applyDialoguePatches(view.entries, drafts, patches);
    }
    if (typeof body.escalation_note === 'string' && body.escalation_note.trim()) {
      appendEscalation(body.escalation_note);
    }
    if (body.focus_entry_id === null) {
      setFocusEntry(null);
    } else if (typeof body.focus_entry_id === 'string') {
      setFocusEntry(body.focus_entry_id);
    }
    const replyText = typeof body.reply_text === 'string' ? body.reply_text : '';
    if (replyText) {
      history.push({ role: 'assistant', text: replyText });
    }
    if (typeof body.expression === 'string') {
      currentExpression = body.expression as AvatarExpression;
    }
    setSuggestedReplies(
      Array.isArray(body.suggested_replies)
        ? body.suggested_replies.filter((s): s is string => typeof s === 'string')
        : []
    );
    avatarStatus = 'idle';
    updateAvatarVisual();
    renderChatLog();
    renderChips();
    renderSheet();
    if (
      !silentUserTurn &&
      (document.activeElement === document.body || document.activeElement === sendBtn)
    ) {
      textInput.focus();
    }
    if (replyText && text !== '__start__') {
      void speakReply(replyText);
    }
  }

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    const rawText = textInput.value.trim();
    if (!rawText) return;
    const text =
      pointingTopic && !boardWrap.hidden
        ? `${t('avatar_board_pointing_prefix', { topic: pointingTopic })}${rawText}`
        : rawText;
    textInput.value = '';
    if (liveActive && liveClient) {
      history.push({ role: 'user', text });
      liveUserBuffer = liveUserBuffer ? `${liveUserBuffer} ${text}` : text;
      renderChatLog();
      liveClient.sendText(text);
      return;
    }
    void speechPlayer?.unlock();
    void submitUtterance(text);
  });

  textInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      composer.requestSubmit();
    }
  });

  stopAudioBtn.addEventListener('click', () => {
    speechPlayer?.stop();
    avatarStatus = voiceReplyEnabled ? 'idle' : 'muted';
    updateAvatarVisual();
  });

  voiceToggleBtn.addEventListener('click', () => {
    voiceReplyEnabled = !voiceReplyEnabled;
    voiceToggleBtn.textContent = t(voiceReplyEnabled ? 'avatar_voice_on' : 'avatar_voice_off');
    if (!voiceReplyEnabled) {
      speechPlayer?.stop();
      avatarStatus = 'muted';
      updateAvatarVisual();
    } else {
      void speechPlayer?.unlock();
      avatarStatus = 'idle';
      updateAvatarVisual();
    }
  });

  async function toggleLiveVoice(): Promise<void> {
    if (liveActive && liveClient) {
      liveClient.stop();
      liveClient = null;
      liveActive = false;
      liveBtn.textContent = t('avatar_live_start');
      liveNotice.textContent = t('avatar_live_ended');
      liveNotice.hidden = false;
      if (liveUserBuffer.trim()) {
        const pending = liveUserBuffer.trim();
        liveUserBuffer = '';
        await submitUtterance(pending, true);
      }
      return;
    }

    liveBtn.disabled = true;
    liveNotice.textContent = t('avatar_live_connecting');
    liveNotice.hidden = false;
    const sessionRes = await requestLiveSession(fetchFn, token);
    liveBtn.disabled = false;
    if (disposed) return;

    const body = sessionRes.body;
    if (sessionRes.status === 501 || body?.reason === 'live_unavailable') {
      liveBtn.disabled = true;
      liveBtn.title = t('avatar_live_unsupported');
      liveNotice.textContent = t('avatar_live_unsupported');
      liveNotice.hidden = false;
      return;
    }
    if (!body || body.ok !== true || typeof body.ticket !== 'string') {
      liveNotice.textContent = t('avatar_live_unavailable');
      liveNotice.hidden = false;
      return;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsPath = typeof body.ws_path === 'string' ? body.ws_path : '/api/live';
    const wsUrl = `${proto}//${window.location.host}${wsPath}`;

    liveClient = createLiveVoiceClient({
      wsUrl,
      ticket: body.ticket,
      lipsync: avatarController,
      onState: (state) => {
        if (disposed) return;
        if (state === 'active') {
          liveActive = true;
          liveBtn.textContent = t('avatar_live_stop');
          liveNotice.textContent = t('avatar_live_active');
          liveNotice.hidden = false;
          avatarStatus = 'listening';
          updateAvatarVisual();
        } else if (state === 'idle') {
          liveActive = false;
          liveBtn.textContent = t('avatar_live_start');
          avatarStatus = 'idle';
          updateAvatarVisual();
        } else if (state === 'error') {
          liveActive = false;
          liveBtn.textContent = t('avatar_live_start');
          liveNotice.textContent = t('avatar_live_unavailable');
          liveNotice.hidden = false;
          avatarStatus = 'error';
          updateAvatarVisual();
        }
      },
      onTranscript: (role, text, final) => {
        if (disposed || !final) return;
        history.push({ role, text });
        renderChatLog();
        if (role === 'user') {
          liveUserBuffer = liveUserBuffer ? `${liveUserBuffer} ${text}` : text;
        }
      },
      onTurnComplete: () => {
        if (disposed || !liveUserBuffer.trim()) return;
        const chunk = liveUserBuffer.trim();
        liveUserBuffer = '';
        liveNotice.textContent = t('avatar_syncing_sheet');
        void converse(fetchFn, token, {
          content_hash: view.content_hash,
          utterance: chunk,
          focus_entry_id: focusEntryId,
          history: history.slice(-12),
          drafts: currentSnapshots(),
        }).then((syncRes) => {
          if (disposed) return;
          const syncBody = syncRes.body;
          if (syncBody && syncBody.ok === true) {
            const patches = Array.isArray(syncBody.draft_patches)
              ? (syncBody.draft_patches as DialogueDraftPatch[])
              : [];
            if (patches.length > 0) applyDialoguePatches(view.entries, drafts, patches);
            if (typeof syncBody.escalation_note === 'string' && syncBody.escalation_note.trim()) {
              appendEscalation(syncBody.escalation_note);
            }
            if (syncBody.focus_entry_id === null) {
              setFocusEntry(null);
            } else if (typeof syncBody.focus_entry_id === 'string') {
              setFocusEntry(syncBody.focus_entry_id);
            }
            renderSheet();
          }
          if (liveActive) liveNotice.textContent = t('avatar_live_active');
        });
      },
    });
    await liveClient.start();
  }

  liveBtn.addEventListener('click', () => {
    void toggleLiveVoice();
  });

  // Initialize UI kit modules, avatar frames, speech player & voice input asynchronously.
  async function initRuntime(): Promise<void> {
    try {
      const [uiMod, speechMod, voiceMod] = await Promise.all([
        loadUiModule<{ renderA2UI: typeof RenderA2UIFn }>('/js/ui/kyberion-ui.js'),
        loadUiModule<{ createSpeechPlayer: typeof CreateSpeechPlayerFn }>(
          '/js/ui/speech-player.js'
        ),
        loadUiModule<{ createVoiceController: typeof CreateVoiceControllerFn }>(
          '/js/ui/voice-controller.js'
        ),
      ]);
      if (disposed) return;

      const speakFetchImpl = (url: string, init?: Record<string, unknown>) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        let normalizedBody = rawBody;
        try {
          const parsed = JSON.parse(rawBody) as { text?: unknown; language?: unknown };
          const shortLang =
            typeof parsed.language === 'string' && parsed.language.toLowerCase().startsWith('ja')
              ? 'ja'
              : 'en';
          normalizedBody = JSON.stringify({ text: parsed.text ?? '', language: shortLang });
        } catch {
          /* keep rawBody */
        }
        return fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: normalizedBody,
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }) as unknown as Promise<Response>;
      };

      speechPlayer = speechMod.createSpeechPlayer({
        win: window,
        synthesizeUrl: '/api/speak',
        fetchImpl: speakFetchImpl,
        lang: locale,
        onState: (state) => {
          if (disposed || liveActive) return;
          avatarStatus = state === 'speaking' ? 'speaking' : voiceReplyEnabled ? 'idle' : 'muted';
          updateAvatarVisual();
        },
      });

      const mountAvatar = (images: Record<string, string>): void => {
        if (disposed) return;
        avatarController = null;
        uiMod.renderA2UI(
          avatarStage,
          [
            {
              id: 'cr-talking-avatar',
              type: 'ui:talking-avatar',
              props: {
                name: 'customer-hearing',
                label: t('avatar_name'),
                images,
                mouth: DEFAULT_MOUTH,
                mouth_mode: 'auto',
                size: 'lg',
                show_state: false,
                state: avatarStatus,
                expression: currentExpression,
              },
            },
          ],
          {
            locale,
            onAction: (action: KbAction) => {
              if (
                action.id === 'avatar.ready' &&
                action.payload &&
                typeof action.payload === 'object'
              ) {
                const payload = action.payload as { controller?: KbTalkingAvatarRuntimeController };
                if (payload.controller) {
                  avatarController = payload.controller;
                  speechPlayer?.setLipsync(avatarController);
                  updateAvatarVisual();
                }
              }
            },
          }
        );
      };

      // Render immediately with product SVGs so the avatar never waits on optional tenant assets.
      const images: Record<string, string> = { ...DEFAULT_AVATAR_IMAGES };
      mountAvatar(images);

      voiceController = voiceMod.createVoiceController({
        win: window,
        mode: 'dictation',
        lang: locale,
        continuous: false,
        meter: false,
        onState: (state) => {
          if (disposed) return;
          const listening =
            state === 'listening' || state === 'recording' || state === 'requesting';
          micBtn.textContent = t(listening ? 'avatar_mic_stop' : 'avatar_mic_start');
          if (listening) {
            avatarStatus = 'listening';
            updateAvatarVisual();
          }
        },
        onTranscript: ({ text, final }) => {
          if (disposed) return;
          textInput.value = text;
          if (final && text.trim()) {
            textInput.value = '';
            void submitUtterance(text);
          }
        },
        onError: () => {
          if (disposed) return;
          liveNotice.textContent = t('avatar_mic_unsupported');
          liveNotice.hidden = false;
        },
      });

      if (voiceController.supported === false) {
        micBtn.disabled = true;
        micBtn.title = t('avatar_mic_unsupported');
      }
      micBtn.addEventListener('click', () => {
        if (!voiceController) return;
        void speechPlayer?.unlock();
        if (voiceController.state === 'listening' || voiceController.state === 'recording') {
          voiceController.stop();
        } else {
          void voiceController.start();
        }
      });

      // Probe optional tenant-published avatar sequentially (respecting perAddressConcurrency).
      const neutralBlob = await fetchAvatarExpression(fetchFn, token, 'neutral');
      if (neutralBlob && !disposed) {
        const neutralUrl = URL.createObjectURL(neutralBlob);
        avatarBlobUrls.push(neutralUrl);
        images.neutral = neutralUrl;
        for (const expr of Object.keys(DEFAULT_AVATAR_IMAGES)) {
          if (expr === 'neutral' || disposed) continue;
          const blob = await fetchAvatarExpression(fetchFn, token, expr);
          if (blob && !disposed) {
            const url = URL.createObjectURL(blob);
            avatarBlobUrls.push(url);
            images[expr] = url;
          }
        }
        mountAvatar(images);
      }
    } catch {
      if (!disposed) {
        avatarStatus = 'error';
        updateAvatarVisual();
      }
    }
  }

  renderChatLog();
  renderChips();
  renderSheet();
  void initRuntime();
  if (history.length === 0) {
    void submitUtterance('__start__', true);
  }

  return {
    dispose() {
      disposed = true;
      stopActiveAudio();
      try {
        speechPlayer?.dispose();
      } catch {
        /* ignore */
      }
      try {
        voiceController?.dispose();
      } catch {
        /* ignore */
      }
      try {
        avatarController?.dispose();
      } catch {
        /* ignore */
      }
      try {
        thoughtBoard?.dispose();
      } catch {
        /* ignore */
      }
      for (const url of avatarBlobUrls) {
        URL.revokeObjectURL(url);
      }
      avatarBlobUrls.length = 0;
    },
  };
}
