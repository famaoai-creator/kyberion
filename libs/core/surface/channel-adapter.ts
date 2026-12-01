import { createHash } from 'node:crypto';
import { normalizeEventScope, type EventScopeInput } from '../event/event-scope.js';
import {
  renderIntentAuthorityLabel,
  renderIntentOutcomeLabel,
} from '../intent/intent-resolution-contract.js';
import { t } from '../localization/t.js';
import { detectTextLocale, type SupportedLocale } from '../foundation/locale-normalize.js';
import { resolveLocale } from '../localization/locale.js';
import type {
  SurfaceAsyncChannel,
  SurfaceConversationAttachment,
  SurfaceConversationResult,
} from './channel-surface-types.js';
import type { ChannelCapabilityRow } from './channel-capabilities.js';
import { appendDotInboxEntry, isDotWakeChannel } from '../dot/dot-inbox.js';
import {
  CHANNEL_REPLY_RECEIPT_INTENT,
  recordExecutionFeedback,
  submitExecutionFeedback,
} from '../knowledge/execution-feedback.js';
import { assertMemoryScope } from '../knowledge/memory-scope.js';
import { createLogger } from '../logger.js';

const logger = createLogger('channel-adapter');

export interface ChannelTurnInput {
  text: string;
  channel: string;
  threadTs: string;
  locale?: SupportedLocale;
  metadata?: Record<string, unknown>;
  attachments?: SurfaceConversationAttachment[];
  scope?: EventScopeInput;
}

export interface ChannelTurnMessage {
  text: string;
  channel: string;
  threadTs: string;
  result: SurfaceConversationResult;
}

export interface ChannelTypingHandle {
  stop(): void | Promise<void>;
}

export interface ChannelThreadContextEntry {
  role: 'user' | 'assistant';
  authorLabel: string;
  text: string;
}

/** Format provider-neutral recent history for a channel turn. */
export function formatChannelThreadContext(
  channelLabel: string,
  entries: readonly ChannelThreadContextEntry[],
  locale: SupportedLocale = 'en'
): string | undefined {
  const recent = entries.filter((entry) => entry.text.trim().length > 0).slice(-6);
  if (!recent.length) return undefined;

  return [
    t('bridge:thread_context', { channel: channelLabel }, locale),
    ...recent.map((entry) =>
      entry.role === 'assistant'
        ? t('bridge:thread_assistant', { text: entry.text }, locale)
        : t('bridge:thread_user', { author: entry.authorLabel, text: entry.text }, locale)
    ),
  ].join('\n');
}

/** Provider-specific I/O boundary shared by Slack, Telegram, Discord, and iMessage. */
export interface ChannelAdapter {
  readonly channel: SurfaceAsyncChannel;
  readonly actorId: string;
  /**
   * The channel's declared feature row (`channel-capabilities.ts` catalog).
   * Optional so bridges built ad hoc still type-check; catalogued satellites
   * always carry it, letting callers answer `unsupported` explicitly.
   */
  readonly capabilities?: ChannelCapabilityRow['capabilities'];
  threadContext?(input: ChannelTurnInput): string | undefined | Promise<string | undefined>;
  typing?(
    input: ChannelTurnInput
  ): ChannelTypingHandle | undefined | Promise<ChannelTypingHandle | undefined>;
  /** Gate common delivery when a bridge needs a proposal/approval envelope. */
  shouldSend?(message: ChannelTurnMessage): boolean | Promise<boolean>;
  send(message: ChannelTurnMessage): void | Promise<void>;
}

export type ChannelTurnConversation = (
  input: ChannelTurnInput & {
    threadContext?: string;
    surface: SurfaceAsyncChannel;
    actorId: string;
  }
) => SurfaceConversationResult | Promise<SurfaceConversationResult>;

/**
 * Keep approval and clarification outcomes visible on text-only channels.
 * Autonomous replies remain untouched; the structured contract is already
 * sufficient for surfaces that render cards.
 */
export function formatChannelTurnText(
  result: SurfaceConversationResult,
  options: { includeContract?: boolean; locale?: SupportedLocale } = {}
): string {
  const text = result.text.trim();
  const contract = result.intentResolution;
  const includeContract = options.includeContract ?? true;
  const contractNeedsOperatorAttention =
    contract?.authority_level === 'approval_required' ||
    contract?.authority_level === 'human_clarification_required' ||
    contract?.outcome_kind === 'approval_ready_plan';
  if (!text || !contract || !includeContract || !contractNeedsOperatorAttention) {
    return result.text;
  }
  const locale = options.locale ?? detectTextLocale(text) ?? resolveLocale();
  const labels = {
    understanding: t('bridge:contract_understanding', undefined, locale),
    missingInput: t('bridge:contract_missing_input', undefined, locale),
    nextAction: t('bridge:contract_next_action', undefined, locale),
    authority: t('bridge:contract_authority', undefined, locale),
    consequence: t('bridge:contract_consequence', undefined, locale),
    outcome: t('bridge:contract_outcome', undefined, locale),
    none: t('bridge:contract_none', undefined, locale),
    authorityValue: renderIntentAuthorityLabel(contract.authority_level, locale),
    outcomeValue: renderIntentOutcomeLabel(contract.outcome_kind, locale),
  };
  const renderedContractLabels = [
    'Intent',
    'Understanding',
    'Missing input',
    'Next action',
    'Authority',
    'Consequence',
    'Outcome',
    labels.understanding,
    labels.missingInput,
    labels.nextAction,
    labels.authority,
    labels.consequence,
    labels.outcome,
  ];
  const renderedLabelCount = renderedContractLabels.filter((label) =>
    text.includes(`${label}:`)
  ).length;
  // Keep the legacy Intent header compatible, while requiring at least two
  // localized labels so ordinary prose such as "結果: まだです" does not
  // suppress the shared contract projection.
  if (text.includes('Intent:') || renderedLabelCount >= 2) return result.text;
  return [
    text,
    '',
    `${labels.understanding}: ${contract.normalized_intent}`,
    `${labels.missingInput}: ${
      contract.missing_inputs.length > 0 ? contract.missing_inputs.join(', ') : labels.none
    }`,
    `${labels.nextAction}: ${contract.next_action.label}`,
    `${labels.authority}: ${labels.authorityValue}`,
    `${labels.consequence}: ${contract.next_action.consequence}`,
    `${labels.outcome}: ${labels.outcomeValue}`,
  ].join('\n');
}

export interface RunChannelTurnOptions {
  /**
   * UX-02: post-turn provider sends a bridge performs itself — the
   * mission-proposal and approval envelopes that `shouldSend` deliberately
   * withholds from common delivery. They run while the typing indicator is
   * still active, so it stops only once the operator-visible work for this
   * turn is actually finished.
   */
  afterTurn?: (result: SurfaceConversationResult) => void | Promise<void>;
}

const replyFeedbackIntent = 'channel-reply';
const replyFeedbackCommand =
  /^feedback\s+(satisfied|partially_satisfied|dissatisfied)\s+([a-f0-9-]{36})$/i;
const replyRatings = {
  satisfied: 'satisfied',
  partially_satisfied: 'partially_satisfied',
  dissatisfied: 'dissatisfied',
} as const;

function channelReplyBinding(adapter: ChannelAdapter, input: ChannelTurnInput) {
  if (
    !adapter.actorId.trim() ||
    adapter.actorId === 'unknown' ||
    !input.channel ||
    !input.threadTs
  ) {
    throw new Error('Channel reply identity is unavailable');
  }
  const eventScope = normalizeEventScope(input.scope ?? { tier: 'public' });
  const owner = eventScope.nhi_id ?? eventScope.viewer_principal;
  if (eventScope.tier === 'personal' && !owner) {
    throw new Error('Channel reply owner is unavailable');
  }
  const scope = assertMemoryScope({
    ...eventScope,
    ...(eventScope.tier === 'personal' ? { owner_nhi: owner } : {}),
  });
  const scenario_id = 'channel-conversation';
  const actorThread = createHash('sha256')
    .update(JSON.stringify([adapter.channel, adapter.actorId, input.channel, input.threadTs]))
    .digest('hex');
  return { feedback: { scenario_id, surface: adapter.channel, scope }, actorThread };
}

async function handleChannelReplyRating(
  adapter: ChannelAdapter,
  input: ChannelTurnInput,
  match: RegExpMatchArray
): Promise<SurfaceConversationResult> {
  const locale = input.locale ?? resolveLocale();
  let recorded = false;
  try {
    const { feedback, actorThread } = channelReplyBinding(adapter, input);
    const outcome = replyRatings[match[1]!.toLowerCase() as keyof typeof replyRatings];
    const correlation_id = match[2]!.toLowerCase();
    submitExecutionFeedback(
      { ...feedback, intent_id: replyFeedbackIntent, correlation_id, outcome },
      { replaceCorrelated: true },
      (entries) => {
        if (
          !entries.some(
            (entry) =>
              entry.intent_id === CHANNEL_REPLY_RECEIPT_INTENT &&
              entry.feedback_id === correlation_id &&
              entry.scenario_id === feedback.scenario_id &&
              entry.surface === feedback.surface &&
              entry.correlation_id === actorThread
          )
        )
          throw new Error('Channel reply receipt is unavailable');
      }
    );
    recorded = true;
  } catch {
    logger.debug('Channel reply feedback was unavailable for this turn');
  }
  const result: SurfaceConversationResult = {
    text: t(
      recorded ? 'bridge:reply_feedback_recorded' : 'bridge:reply_feedback_unavailable',
      undefined,
      locale
    ),
    a2uiMessages: [],
    a2aMessages: [],
    delegationResults: [],
    approvalRequests: [],
  };
  await adapter.send({
    text: result.text,
    channel: input.channel,
    threadTs: input.threadTs,
    result,
  });
  return result;
}

/** Run the common thread-context, typing, conversation, and delivery sequence. */
export async function runChannelTurn(
  adapter: ChannelAdapter,
  input: ChannelTurnInput,
  conversation: ChannelTurnConversation,
  options: RunChannelTurnOptions = {}
): Promise<SurfaceConversationResult> {
  const rating = input.text.trim().match(replyFeedbackCommand);
  if (rating) return handleChannelReplyRating(adapter, input, rating);

  let typing: ChannelTypingHandle | undefined;
  try {
    // Wake-lane producer for resident dots: an inbound channel turn is the
    // surface signal `wake` triggers wait on. Emitted before the conversation
    // so an attentive dot does not wait for the turn to finish, and bounded
    // by the append itself — a wake-lane failure must never break the turn.
    if (isDotWakeChannel(adapter.channel)) {
      try {
        appendDotInboxEntry({
          channel: adapter.channel,
          source: 'channel-turn',
          scope: input.scope
            ? {
                ...input.scope,
                ...(input.scope.tier === 'personal'
                  ? { owner_nhi: input.scope.nhi_id ?? input.scope.viewer_principal }
                  : {}),
              }
            : { tier: 'public' },
          ...(input.scope
            ? {
                text: input.text,
                payload: {
                  channel: input.channel,
                  thread_ts: input.threadTs,
                  actor_id: adapter.actorId,
                },
              }
            : {}),
        });
      } catch (error) {
        logger.warn(
          `[channel-adapter] dot-inbox append failed (${adapter.channel}): ${error instanceof Error ? error.message : error}`
        );
      }
    }
    const threadContext = adapter.threadContext ? await adapter.threadContext(input) : undefined;
    typing = adapter.typing ? await adapter.typing(input) : undefined;
    const result = await conversation({
      ...input,
      ...(threadContext ? { threadContext } : {}),
      surface: adapter.channel,
      actorId: adapter.actorId,
    });
    const deliveredResult = {
      ...result,
      text: formatChannelTurnText(result, { locale: input.locale }),
    };
    const deliveryMessage = {
      text: deliveredResult.text,
      channel: input.channel,
      threadTs: input.threadTs,
      result: deliveredResult,
    };
    if (
      deliveredResult.text.trim() &&
      (adapter.shouldSend ? await adapter.shouldSend(deliveryMessage) : true)
    ) {
      if (
        !result.approvalRequests.length &&
        !result.missionProposals?.length &&
        !result.executionFeedbackReceipt &&
        result.intentResolution?.authority_level !== 'human_clarification_required' &&
        result.intentResolution?.authority_level !== 'approval_required'
      ) {
        try {
          const { feedback, actorThread } = channelReplyBinding(adapter, input);
          const receipt = recordExecutionFeedback({
            ...feedback,
            correlation_id: actorThread,
            intent_id: CHANNEL_REPLY_RECEIPT_INTENT,
            outcome: 'partially_satisfied',
          });
          const prefix = t(
            'bridge:reply_feedback_title',
            undefined,
            input.locale ?? resolveLocale()
          );
          deliveryMessage.text += `\n\n${prefix}: feedback satisfied ${receipt.feedback_id} | feedback partially_satisfied ${receipt.feedback_id} | feedback dissatisfied ${receipt.feedback_id}`;
        } catch {
          logger.debug('Channel reply feedback receipt could not be created');
        }
      }
      await adapter.send(deliveryMessage);
    }
    await options.afterTurn?.(deliveredResult);
    return deliveredResult;
  } finally {
    await typing?.stop();
  }
}
