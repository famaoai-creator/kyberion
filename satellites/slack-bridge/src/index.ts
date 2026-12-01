import { App, LogLevel } from '@slack/bolt';
import { installProcessGuards } from '@agent/core/process-guards';
import { defineScript, isDirectScript } from '@agent/core/script-harness';
import { getRegisteredEnvText, setRegisteredEnv } from '@agent/core/foundation';

// IP-08 Task 6: record unhandled rejections/exceptions in this long-lived process.
installProcessGuards('slack-bridge');
import { logger } from '@agent/core/core';
import { resolveOperatorLocale } from '@agent/core/surface/operator-identity';
import { deriveReplyLocale, runWithReplyLocale } from '@agent/core/locale';
import { appendStimulus } from '@agent/core/stimuli-journal';
import {
  emitChannelSurfaceEvent,
  recordSlackDelivery,
  recordSlackSurfaceArtifact,
} from '@agent/core/surface/surface-artifact-store';
import { resolveServiceBinding } from '@agent/core/service/service-binding';
import {
  prepareSlackSurfaceArtifact,
  runSurfaceMessageConversation,
} from '@agent/core/surface/channel-surface';
import {
  formatChannelThreadContext,
  runChannelTurn,
  type ChannelAdapter,
  type ChannelTypingHandle,
  type RunChannelTurnOptions,
} from '@agent/core/surface/channel-adapter';
import { channelCapabilityRow } from '@agent/core/surface/channel-capabilities';
import type { SurfaceConversationResult } from '@agent/core/surface/channel-surface-types';
import { recordSlackKnowledgeReaction } from '@agent/core/knowledge/knowledge-feedback-loop';
import {
  createSurfaceOutboxDrainGuard,
  drainSurfaceOutbox,
} from '@agent/core/surface/surface-delivery';
import { deriveSlackDelegationReceiver } from '@agent/core/surface/surface-runtime-router';
import {
  buildSlackOnboardingBlocks,
  buildSlackOnboardingModal,
  handleSlackOnboardingTurn,
  isEnvironmentInitialized,
  parseSlackOnboardingAction,
} from '@agent/core/integrations/slack-onboarding';
import {
  buildMissionIssuanceReply,
  clearSlackMissionProposalState,
  getSlackMissionProposalState,
  isSlackMissionConfirmation,
  isSlackMissionRejection,
  issueSlackMissionFromProposal,
  saveSlackMissionProposalState,
} from '@agent/core/surface/surface-mission-proposals';
import {
  buildSlackApprovalAskWhyBlocks,
  buildSlackApprovalBlocks,
  buildSlackChangeRequestModal,
  createSlackApprovalRequest,
  parseSlackApprovalAction,
  parseSlackAskWhyAction,
} from '@agent/core/integrations/slack-approval-ui';
import {
  applySurfaceApprovalDecision,
  resolveSurfaceApprovalAskWhy,
  resolveSurfaceApprovalReply,
} from '@agent/core/surface/surface-approval-ui';
import {
  parseSlackCardAction,
  parseSlackChangeRequestSubmission,
  SLACK_CHANGE_REQUEST_BLOCK_ID,
  SLACK_CHANGE_REQUEST_CALLBACK_ID,
} from '@agent/core/integrations/slack-approval-ui';
import {
  buildSlackMissionProposalBlocks,
  parseSlackMissionProposalAction,
  slackMissionProposalFallbackText,
} from '@agent/core/integrations/slack-mission-proposal-ui';
import { dispatchPresenceFrame } from '@agent/core/presence-bridge';
import { startBridgePollLoop } from '../../shared/bridge-poll-loop.js';
import {
  buildBridgeEmptyReplyText,
  chunkSurfaceMessage,
  postBridgeError,
  sendSurfaceTextWithFallback,
} from '@agent/shared-interaction/bridge-error-reply';
import { resolveCustomerBinding } from '@agent/core/customer-channel-binding';
import { runCustomerConversation } from '@agent/core/customer-conversation';
import {
  decideChannelEngagement,
  evaluateChannelApprovalAuthority,
  resolveChannelModePolicy,
  type ChannelModePolicy,
} from '@agent/core/surface/channel-mode-policy';
import {
  speakerCan,
  type ChannelSpeakerPrincipal,
} from '@agent/core/surface/channel-speaker-principal';
import {
  createSlackBotUserIdResolver,
  ensureSlackApprovalAuthority,
  answerSlackTeamChannelCommand,
  issueSlackThreadMission,
  resolveSlackTeamTurn,
  runInTeamTurnContext,
  slackTextConfirmer,
  evaluateSlackChannelActorAccess,
  isSlackOwnerOnboardingActor,
  slackBotParticipatesInThread,
  withSlackChannelDirective,
} from './team-channel.js';

export {
  createSlackBotUserIdResolver,
  ensureSlackApprovalAuthority,
  handleSlackTeamChannelCommand,
  evaluateSlackChannelActorAccess,
  isSlackOwnerOnboardingActor,
  slackBotParticipatesInThread,
  withSlackChannelDirective,
} from './team-channel.js';
import { renderIntentAuthorityLabel } from '@agent/core/intent/intent-resolution-contract';
import {
  buildAutomationSlackModal,
  extractAutomationSlackFormValues,
  parseAutomationSlackModalMetadata,
} from '@agent/shared-interaction/automation-blueprint-slack';
import {
  findAutomationBlueprint,
  parseAutomationSlashRequest,
  registerAutomationBlueprint,
} from '@agent/core/automation-blueprint';
import { t } from '@agent/core/t';

type SlackClient = InstanceType<typeof App>['client'];
type SlackModalView = NonNullable<Parameters<SlackClient['views']['open']>[0]['view']>;

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readValueAt(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function readStringAt(value: unknown, path: readonly string[]): string {
  const resolved = readValueAt(value, path);
  return typeof resolved === 'string' ? resolved : '';
}

/**
 * Slack Sensory Satellite (Socket Mode) v1.0
 * Ingests Slack messages as GUSP v2.0 Stimuli.
 */

const SLACK_SURFACE_AGENT_ID = 'slack-surface-agent';

function recordSlackConversationOutcome(params: {
  correlationId: string;
  channel: string;
  threadTs: string;
  sourceText: string;
  route: 'surface' | 'nerve';
  outcome: 'approval_request' | 'mission_proposal' | 'plain_reply' | 'empty_reply';
  approvalCount?: number;
  missionProposalCount?: number;
}) {
  emitChannelSurfaceEvent('slack_bridge', 'slack', 'events', {
    correlation_id: params.correlationId,
    decision: 'conversation_outcome_recorded',
    why: 'Slack bridge recorded the post-conversation outcome so operator surfaces can distinguish proposal, approval, and plain reply paths.',
    policy_used: 'slack_surface_agent_v1',
    agent_id: params.route === 'nerve' ? 'nerve-agent' : SLACK_SURFACE_AGENT_ID,
    resource_id: params.threadTs,
    slack_channel: params.channel,
    thread_ts: params.threadTs,
    route: params.route,
    outcome: params.outcome,
    approval_count: params.approvalCount || 0,
    mission_proposal_count: params.missionProposalCount || 0,
    source_text: params.sourceText.slice(0, 240),
  });
}

interface SlackThreadMessage {
  text?: unknown;
  bot_id?: unknown;
  user?: unknown;
  username?: unknown;
  ts?: unknown;
}

interface SlackThreadRepliesClient {
  conversations?: {
    replies?: (input: {
      channel: string;
      ts: string;
      limit: number;
    }) => Promise<{ messages?: SlackThreadMessage[] }>;
  };
}

interface SlackReactionClient {
  reactions: {
    add(input: { channel: string; timestamp: string; name: string }): Promise<unknown>;
    remove(input: { channel: string; timestamp: string; name: string }): Promise<unknown>;
  };
}

/**
 * UX-02: Slack has no bot typing API, so use a short-lived reaction as the
 * provider-specific typing handle. Creating the handle is deliberately part
 * of `runChannelTurn` after thread context has been resolved; a failed history
 * lookup must not leave an orphaned 👀 reaction on the user's message.
 */
export async function createSlackTypingHandle(
  client: SlackReactionClient,
  channel: string,
  timestamp: string
): Promise<ChannelTypingHandle> {
  let added = false;
  try {
    await client.reactions.add({ channel, timestamp, name: 'eyes' });
    added = true;
  } catch (reactionErr: unknown) {
    logger.warn(`[SlackBridge] typing reaction failed: ${errorDetail(reactionErr)}`);
  }

  return {
    async stop() {
      if (!added) return;
      added = false;
      try {
        await client.reactions.remove({ channel, timestamp, name: 'eyes' });
      } catch {
        // The reaction may already be gone; this is cosmetic state.
      }
    },
  };
}

export async function collectSlackThreadContext(
  client: SlackThreadRepliesClient,
  channel: string,
  threadTs: string,
  currentTs: string
): Promise<string | undefined> {
  if (threadTs === currentTs || !client.conversations?.replies) return undefined;

  try {
    const response = await client.conversations.replies({ channel, ts: threadTs, limit: 8 });
    const entries = (response.messages || [])
      .filter((message) => String(message.ts || '') !== currentTs)
      .map((message) => ({
        role: message.bot_id ? ('assistant' as const) : ('user' as const),
        authorLabel: String(message.username || message.user || 'unknown'),
        text: String(message.text || ''),
      }));
    return formatChannelThreadContext('Slack', entries, resolveOperatorLocale());
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`⚠️ [SlackBridge] Failed to fetch thread history: ${message}`);
    return undefined;
  }
}

export interface SlackChannelTurnRequest {
  text: string;
  channel: string;
  threadTs: string;
  correlationId: string;
  receivedAt: string;
  actorId: string;
  forcedReceiver?: string;
  metadata?: Record<string, unknown>;
  /** Team Channel: the channel's conversation-mode policy (absent = owner_direct). */
  channelPolicy?: ChannelModePolicy;
  /** Team Channel P1: the resolved speaker (member principal, role, capabilities). */
  channelSpeaker?: ChannelSpeakerPrincipal;
}

/**
 * Run one Slack turn on the shared channel adapter.
 *
 * The conversation callback MUST forward `threadContext`: Slack collects it
 * from `conversations.replies` via the adapter, and dropping it here silently
 * made every threaded Slack reply context-free (unlike Telegram/Discord).
 */
export function runSlackChannelTurn(
  adapter: ChannelAdapter,
  request: SlackChannelTurnRequest,
  options: RunChannelTurnOptions = {}
): Promise<SurfaceConversationResult> {
  const { scope, askOnly, isolation } = resolveSlackTeamTurn(
    request.channelPolicy,
    request.channelSpeaker
  );
  return runChannelTurn(
    adapter,
    {
      text: request.text,
      channel: request.channel,
      threadTs: request.threadTs,
      locale: resolveOperatorLocale(),
      ...(scope ? { scope } : {}),
    },
    ({ threadContext }) =>
      runInTeamTurnContext(isolation, () =>
        runSurfaceMessageConversation({
          surface: 'slack',
          text: request.text,
          channel: request.channel,
          threadTs: request.threadTs,
          correlationId: request.correlationId,
          receivedAt: request.receivedAt,
          actorId: request.actorId,
          senderAgentId: 'kyberion:slack-bridge',
          agentId: SLACK_SURFACE_AGENT_ID,
          forcedReceiver: request.forcedReceiver,
          threadContext: withSlackChannelDirective(
            request.channelPolicy,
            threadContext,
            request.channelSpeaker
          ),
          ...(scope ? { scope } : {}),
          ...(askOnly ? { workAuthority: 'ask_only' as const } : {}),
          ...(isolation ? { isolation } : {}),
          delegationSummaryInstruction:
            'Below are delegated responses. Produce the final Slack reply in the user language. Keep it concise and channel-appropriate. Do not emit any A2A blocks.',
          metadata: request.metadata,
        })
      ),
    options
  );
}

async function postOnboardingReply(
  client: SlackClient,
  channel: string,
  threadTs: string,
  text: string,
  completed: boolean
) {
  const blocks = completed ? undefined : buildSlackOnboardingBlocks(channel, threadTs);
  return postSlackTextWithBlocks(client, { channel, thread_ts: threadTs, text, blocks });
}

async function postSlackTextWithBlocks(
  client: SlackClient,
  params: { channel: string; thread_ts?: string; text: string; blocks?: unknown[] }
) {
  return sendSurfaceTextWithFallback({
    surface: 'slack',
    text: params.text,
    send: ({ text, format }) =>
      client.chat.postMessage({
        ...params,
        text,
        ...(format === 'plain' ? { blocks: undefined, mrkdwn: false } : {}),
      }),
  });
}

async function postSlackText(
  client: SlackClient,
  params: { channel: string; thread_ts?: string; text: string }
) {
  let response;
  for (const chunk of chunkSurfaceMessage(params.text, 'slack')) {
    response = await sendSurfaceTextWithFallback({
      surface: 'slack',
      text: chunk,
      send: ({ text, format }) =>
        client.chat.postMessage({
          ...params,
          text,
          ...(format === 'plain' ? { mrkdwn: false } : {}),
        }),
    });
  }
  return response;
}

/**
 * Text replies to approval and decision cards (`承認` / `異議` / `appr:<id>:reject` …).
 * Autonomy cards arrive through the outbox as plain text without buttons, so
 * this is the only way to object to one from Slack. Returns null for ordinary
 * messages; the caller must have authorized the sender already.
 */
export function resolveSlackApprovalText(params: {
  channel: string;
  threadTs: string;
  text: string;
  actorId: string;
  channelPolicy?: ChannelModePolicy;
  channelSpeaker?: ChannelSpeakerPrincipal;
}): string | null {
  const policy = params.channelPolicy;
  // Team channels record the member principal (user:<id>) as the decider.
  const authority =
    policy?.mode === 'team'
      ? evaluateChannelApprovalAuthority(policy, params.actorId, {
          ...(params.channelSpeaker ? { speaker: params.channelSpeaker } : {}),
        })
      : undefined;
  const resolved = resolveSurfaceApprovalReply({
    surface: 'slack',
    channel: params.channel,
    threadTs: params.threadTs,
    text: params.text,
    decidedBy: authority?.decidedBy || params.actorId,
    locale: resolveOperatorLocale(),
    ...(policy
      ? {
          canDecide: () =>
            (authority ?? evaluateChannelApprovalAuthority(policy, params.actorId)).allowed,
        }
      : {}),
  });
  return resolved.handled ? resolved.reply || '' : null;
}

async function postApprovalRequest(
  client: SlackClient,
  params: {
    channel: string;
    threadTs: string;
    correlationId: string;
    requestedBy: string;
    draft: {
      title: string;
      summary: string;
      details?: string;
      severity?: 'low' | 'medium' | 'high';
    };
    sourceText?: string;
    intentResolution?: import('@agent/core/intent/intent-resolution-contract').IntentResolutionContract;
  }
) {
  const record = createSlackApprovalRequest(params);
  const locale = resolveOperatorLocale();
  return postSlackTextWithBlocks(client, {
    channel: params.channel,
    thread_ts: params.threadTs,
    text: [
      `${t('bridge:approval_heading', { surface: 'Slack' }, locale)}: ${record.title}`,
      ...(params.intentResolution
        ? [
            `${t('bridge:contract_authority', undefined, locale)}: ${renderIntentAuthorityLabel(
              params.intentResolution.authority_level,
              locale
            )}`,
            `${t('bridge:contract_next_action', undefined, locale)}: ${params.intentResolution.next_action.label}`,
          ]
        : []),
    ].join('\n'),
    blocks: buildSlackApprovalBlocks(record, params.intentResolution, locale),
  });
}

async function reflectSlackPresence(params: {
  status: string;
  expression: string;
  subtitle: string;
  transcript?: Array<{ speaker: string; text: string }>;
}) {
  try {
    await dispatchPresenceFrame({
      agentId: SLACK_SURFACE_AGENT_ID,
      title: 'Presence Studio',
      status: params.status,
      expression: params.expression,
      subtitle: params.subtitle,
      transcript: params.transcript || [],
    });
  } catch (error: unknown) {
    logger.warn(
      `⚠️ [SlackBridge] Presence reflect failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function automationRegistrationReply(
  registration: ReturnType<typeof registerAutomationBlueprint>
): string {
  const locale = resolveOperatorLocale();
  const scheduled = registration.scheduled;
  if (!scheduled) {
    return t('bridge:automation_missing_bindings', undefined, locale);
  }
  const cron = scheduled.trigger.cron;
  if (!cron) {
    return t(
      'bridge:automation_registration_failed',
      { detail: 'the schedule is missing a cron expression' },
      locale
    );
  }
  const timezone = scheduled.trigger.timezone ? ` (${scheduled.trigger.timezone})` : '';
  const delivery = scheduled.deliver_to
    ? ` → ${scheduled.deliver_to.surface}:${scheduled.deliver_to.channel}`
    : '';
  return [
    t('bridge:automation_registered', { name: scheduled.name }, locale),
    t('bridge:automation_registered_cron', { cron, timezone, delivery }, locale),
  ].join('\n');
}

async function postAutomationReply(
  client: SlackClient,
  params: { channel: string; user: string; threadTs?: string; text: string }
): Promise<void> {
  await client.chat.postEphemeral({
    channel: params.channel,
    user: params.user,
    text: params.text,
    ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
  });
}

function formatSlackMissionIssuedReply(
  issued: Awaited<ReturnType<typeof issueSlackMissionFromProposal>>
): string {
  return buildMissionIssuanceReply(issued, {
    locale: resolveOperatorLocale(),
    includeDetails: true,
  });
}

async function processSlackOutbox(client: SlackClient) {
  return drainSurfaceOutbox(
    'slack',
    async (message) => {
      const response = await postSlackText(client, {
        channel: message.channel,
        thread_ts: message.thread_ts || undefined,
        text: message.text,
      });
      if (!response) throw new Error('Slack outbox delivery returned no response.');
      recordSlackDelivery(
        message.correlation_id,
        message.channel,
        message.thread_ts,
        response.ts,
        message.source
      );
    },
    { includeTenantNamespaces: true }
  );
}

const runSlackOutbox = createSurfaceOutboxDrainGuard('slack');

async function start(_args: string[] = []) {
  if (!getRegisteredEnvText('MISSION_ROLE')) {
    setRegisteredEnv('MISSION_ROLE', 'slack_bridge');
  }
  const binding = resolveServiceBinding('slack', 'secret-guard');
  const appToken = binding.appToken;
  const botToken = binding.accessToken;

  if (!appToken || !botToken) {
    logger.error('❌ Missing Slack service binding (access token or app token).');
    process.exitCode = 1;
    return;
  }

  const app = new App({
    token: botToken,
    appToken: appToken,
    socketMode: true,
    logLevel: LogLevel.INFO,
  });
  const resolveBotUserId = createSlackBotUserIdResolver(app.client);

  // HA-03: register a schedule from the same Blueprint contract used by the
  // question/slash/form preview surfaces. The bridge only handles Slack
  // authorization and transport; validation and registry writes stay in core.
  app.command('/kyberion', async ({ ack, command, client, respond }) => {
    await ack();
    const actorId = readStringAt(command, ['user_id']);
    const channel = readStringAt(command, ['channel_id']);
    try {
      const access = evaluateSlackChannelActorAccess(channel, actorId).access;
      if (!access.allowed)
        throw new Error(`Unauthorized Slack automation request: ${access.reason}`);
      if (!channel || !actorId)
        throw new Error('Slack automation request is missing actor or channel.');

      const request = parseAutomationSlashRequest(readStringAt(command, ['text']));
      const entry = findAutomationBlueprint(request.blueprint_id);
      const values: Record<string, string> = { ...request.values };
      const deliverySlot = entry.blueprint.delivery?.channel_slot;
      if (deliverySlot && !Object.hasOwn(values, deliverySlot)) values[deliverySlot] = channel;

      if (request.open_form) {
        const triggerId = readStringAt(command, ['trigger_id']);
        if (!triggerId) throw new Error('Slack automation form requires a trigger_id.');
        await client.views.open({
          trigger_id: triggerId,
          view: buildAutomationSlackModal(
            entry.blueprint,
            {
              blueprint_id: entry.blueprint.blueprint_id,
              pipeline_ref: entry.blueprint.pipeline_ref,
              channel,
              thread_ts: '',
              actor_id: actorId,
            },
            values
            // Core owns the provider-neutral modal shape; this is the single
            // typed Slack API boundary for that already-validated payload.
          ) as unknown as SlackModalView,
        });
        return;
      }

      const registration = registerAutomationBlueprint(entry, values);
      await respond({
        response_type: 'ephemeral',
        text: automationRegistrationReply(registration),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await respond({
        response_type: 'ephemeral',
        text: t('bridge:automation_registration_failed', { detail }, resolveOperatorLocale()),
      });
    }
  });

  app.view('kyberion_automation_submit', async ({ ack, body, view, client }) => {
    await ack();
    let metadata;
    let actorId = '';
    try {
      metadata = parseAutomationSlackModalMetadata(readStringAt(view, ['private_metadata']));
      actorId = readStringAt(body, ['user', 'id']);
      if (actorId !== metadata.actor_id) throw new Error('Slack automation modal actor mismatch.');
      const access = evaluateSlackChannelActorAccess(metadata.channel, actorId).access;
      if (!access.allowed)
        throw new Error(`Unauthorized Slack automation request: ${access.reason}`);

      const entry = findAutomationBlueprint(metadata.blueprint_id);
      if (entry.blueprint.pipeline_ref !== metadata.pipeline_ref) {
        throw new Error('Slack automation modal pipeline reference mismatch.');
      }
      const values = extractAutomationSlackFormValues(
        entry.blueprint,
        readValueAt(view, ['state', 'values'])
      );
      const deliverySlot = entry.blueprint.delivery?.channel_slot;
      if (deliverySlot && !Object.hasOwn(values, deliverySlot))
        values[deliverySlot] = metadata.channel;
      const registration = registerAutomationBlueprint(entry, values);
      await postAutomationReply(client, {
        channel: metadata.channel,
        user: actorId,
        threadTs: metadata.thread_ts,
        text: automationRegistrationReply(registration),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const canNotify =
        metadata?.channel &&
        metadata?.actor_id &&
        actorId === metadata.actor_id &&
        evaluateSlackChannelActorAccess(metadata.channel, actorId).access.allowed;
      if (canNotify && metadata) {
        await postAutomationReply(client, {
          channel: metadata.channel,
          user: metadata.actor_id,
          threadTs: metadata.thread_ts,
          text: t('bridge:automation_registration_failed', { detail }, resolveOperatorLocale()),
        });
      } else {
        logger.error(`❌ [SlackBridge] Automation modal handling failed: ${detail}`);
      }
    }
  });

  startBridgePollLoop({
    name: 'slack-outbox',
    intervalMs: 3000,
    poll: () => runSlackOutbox(() => processSlackOutbox(app.client)),
    onError: (err: unknown) => {
      logger.error(`❌ [SlackBridge] Outbox poll failed: ${errorDetail(err)}`);
    },
  });

  // 1. Listen for messages
  app.message(async ({ message, client }) =>
    // IT-02: replies follow the language the user wrote in (explicit locale still wins).
    runWithReplyLocale(
      deriveReplyLocale({ text: 'text' in message ? message.text : undefined }),
      async () => {
        // Only process text messages (ignore edits, deletes, etc. for now)
        if (!('text' in message) || !message.text) return;
        if (message.subtype) return; // Ignore bot messages or other subtypes
        const threadTs =
          'thread_ts' in message && typeof message.thread_ts === 'string'
            ? message.thread_ts
            : message.ts;
        const team =
          'team' in message && typeof message.team === 'string' ? message.team : undefined;
        const channelType =
          'channel_type' in message && typeof message.channel_type === 'string'
            ? message.channel_type
            : undefined;
        const artifact = prepareSlackSurfaceArtifact({
          user: message.user,
          text: message.text,
          channel: message.channel,
          ts: message.ts,
          threadTs,
          team,
          channelType,
        });

        // E2E-06: bound customer channels run in customer mode BEFORE any operator
        // processing — customers must never reach the operator brain.
        const customerBinding = resolveCustomerBinding('slack', message.channel);
        if (customerBinding) {
          try {
            const conversation = await runCustomerConversation({
              binding: customerBinding,
              text: message.text,
              actorId: message.user,
              threadTs,
              correlationId: `slack-${message.ts}`,
            });
            if (conversation.text) {
              await postSlackText(client, {
                channel: message.channel,
                thread_ts: threadTs,
                text: conversation.text,
              });
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            logger.error(`❌ [SlackBridge] Customer conversation failed: ${detail}`);
            await postBridgeError({
              conversationKey: `slack-customer:${message.channel}:${threadTs}`,
              err,
              surface: 'slack',
              locale: customerBinding.binding.language || 'ja',
              post: (text) =>
                postSlackText(client, { channel: message.channel, thread_ts: threadTs, text }),
            });
          }
          return;
        }

        const { policy: channelPolicy, access } = evaluateSlackChannelActorAccess(
          message.channel,
          message.user || ''
        );
        if (!access.allowed) {
          logger.warn(
            `[SlackBridge] Ignored unauthorized message from sender: ${message.user || 'unknown'} (${access.reason}, mode=${channelPolicy.mode})`
          );
          return;
        }
        const botUserId = channelPolicy.rules.requireMention ? await resolveBotUserId() : undefined;
        const engagement = await decideChannelEngagement(channelPolicy, {
          text: message.text,
          agentUserId: botUserId,
          isThreadReply: threadTs !== message.ts,
          agentParticipatesInThread: () =>
            slackBotParticipatesInThread(client, message.channel, threadTs, botUserId),
        });
        if (!engagement.respond) return;
        const channelSpeaker = access.speaker;
        const messageText = engagement.text;
        if (!messageText) return;

        // Team Channel P2: thread commands are answered before approvals or the model.
        const commandParams = { policy: channelPolicy, speaker: channelSpeaker, threadTs };
        const postReply = (text: string) =>
          postSlackText(client, { channel: message.channel, thread_ts: threadTs, text });
        if (await answerSlackTeamChannelCommand({ ...commandParams, text: messageText }, postReply))
          return;

        try {
          const approvalReply = resolveSlackApprovalText({
            channel: message.channel,
            threadTs,
            text: messageText,
            actorId: message.user || 'unknown',
            channelPolicy,
            ...(channelSpeaker ? { channelSpeaker } : {}),
          });
          if (approvalReply !== null) {
            await postSlackText(client, {
              channel: message.channel,
              thread_ts: threadTs,
              text: approvalReply,
            });
            return;
          }
        } catch (err) {
          logger.error(`❌ [SlackBridge] Approval reply handling failed: ${errorDetail(err)}`);
          return;
        }

        // 3. Physical Ingestion (Evidence-as-State)
        try {
          logger.info(
            `📥 [SlackBridge] Ingesting stimulus ${artifact.stimulus.id} from ${message.user}`
          );
          recordSlackSurfaceArtifact(artifact);
          // SB-02: written as the journal's store-writer role (infrastructure_sentinel),
          // so the append keeps working inside any other in-process assumption.
          appendStimulus(artifact.stimulus);

          const initialized = isEnvironmentInitialized();
          // Operator onboarding shapes the owner's identity: never from a team channel.
          if (!initialized && channelPolicy.mode !== 'owner_direct') {
            logger.warn(
              `[SlackBridge] Workspace not initialized — team channel ${message.channel} stays silent | complete onboarding in the owner channel`
            );
            return;
          }

          if (artifact.shouldAck || !initialized) {
            await client.chat.postMessage({
              channel: message.channel,
              thread_ts: threadTs,
              text: initialized
                ? artifact.ackText
                : 'Received. This workspace is not initialized yet, so I will switch to onboarding mode.',
            });
          }

          if (!initialized) {
            const onboarding = handleSlackOnboardingTurn({
              channel: message.channel,
              threadTs,
              text: messageText,
            });

            const response = await postOnboardingReply(
              client,
              message.channel,
              threadTs,
              onboarding.replyText,
              onboarding.completed
            );
            recordSlackDelivery(
              artifact.correlationId,
              message.channel,
              threadTs,
              response.ts,
              'system'
            );
            return;
          }

          const pendingMissionProposal = getSlackMissionProposalState(message.channel, threadTs);
          const mayDecideProposal = () =>
            evaluateChannelApprovalAuthority(channelPolicy, message.user || '', {
              ...(channelSpeaker ? { speaker: channelSpeaker } : {}),
            }).allowed;
          const isProposalDecision =
            pendingMissionProposal &&
            (isSlackMissionRejection(messageText) || isSlackMissionConfirmation(messageText));
          // Confirming or cancelling a mission proposal is approval-class: team
          // channels need an approver.
          if (isProposalDecision && !mayDecideProposal()) {
            await postSlackText(client, {
              channel: message.channel,
              thread_ts: threadTs,
              text: t('bridge:mission_proposal_not_authorized', undefined, resolveOperatorLocale()),
            });
            return;
          }
          if (pendingMissionProposal && isSlackMissionRejection(messageText)) {
            clearSlackMissionProposalState(message.channel, threadTs);
            const response = await client.chat.postMessage({
              channel: message.channel,
              thread_ts: threadTs,
              text: t('bridge:mission_proposal_cancelled', undefined, resolveOperatorLocale()),
            });
            recordSlackDelivery(
              artifact.correlationId,
              message.channel,
              threadTs,
              response.ts,
              'system'
            );
            return;
          }
          if (pendingMissionProposal && isSlackMissionConfirmation(messageText)) {
            const confirmedBy = slackTextConfirmer(
              channelPolicy,
              message.user || '',
              channelSpeaker
            );
            const issued = await issueSlackThreadMission(
              message.channel,
              threadTs,
              pendingMissionProposal,
              confirmedBy
            );
            clearSlackMissionProposalState(message.channel, threadTs);
            const response = await client.chat.postMessage({
              channel: message.channel,
              thread_ts: threadTs,
              text: formatSlackMissionIssuedReply(issued),
            });
            recordSlackDelivery(
              artifact.correlationId,
              message.channel,
              threadTs,
              response.ts,
              'system'
            );
            return;
          }

          const forcedReceiver = deriveSlackDelegationReceiver(messageText);
          const route = forcedReceiver === 'nerve-agent' ? 'nerve' : 'surface';
          await reflectSlackPresence({
            status: 'thinking',
            expression: 'thinking',
            subtitle: 'Slack Surface is preparing a reply.',
            transcript: [{ speaker: 'Slack User', text: messageText }],
          });
          const channelAdapter: ChannelAdapter = {
            channel: 'slack',
            actorId: message.user,
            capabilities: channelCapabilityRow('slack')?.capabilities,
            threadContext: () =>
              collectSlackThreadContext(client, message.channel, threadTs, message.ts),
            typing: () => createSlackTypingHandle(client, message.channel, message.ts),
            shouldSend: ({ result }) =>
              !result.missionProposals?.length && result.approvalRequests.length === 0,
            send: async ({ text }) => {
              const response = await postSlackText(client, {
                channel: message.channel,
                thread_ts: threadTs,
                text,
              });
              if (!response) throw new Error('Slack delivery returned no response.');
              recordSlackDelivery(
                artifact.correlationId,
                message.channel,
                threadTs,
                response.ts,
                route
              );
            },
          };
          // The `'text' in message` narrowing above is lost inside the afterTurn
          // closure under the per-package strict tsconfig; capture the text once.
          const sourceText = messageText;
          await runSlackChannelTurn(
            channelAdapter,
            {
              text: sourceText,
              channel: message.channel,
              threadTs,
              correlationId: artifact.correlationId,
              receivedAt: message.ts,
              actorId: message.user,
              forcedReceiver,
              metadata: {
                user: message.user,
                team,
                channelType,
                channel_mode: channelPolicy.mode,
                ...(channelSpeaker?.principalId
                  ? {
                      speaker_principal: channelSpeaker.principalId,
                      speaker_role: channelSpeaker.role,
                    }
                  : {}),
              },
              channelPolicy,
              ...(channelSpeaker ? { channelSpeaker } : {}),
            },
            {
              // UX-02: the 👀 typing reaction must outlive the proposal and
              // approval envelopes this bridge posts itself — stopping typing
              // in runChannelTurn would clear it while work is still pending.
              afterTurn: async (conversation) => {
                // Team Channel P1: ask-only speakers (viewers, unregistered guests)
                // never open missions or approval requests.
                const requestsWork =
                  conversation.approvalRequests.length > 0 ||
                  (conversation.missionProposals?.length ?? 0) > 0;
                if (requestsWork && channelSpeaker && !speakerCan(channelSpeaker, 'request_work')) {
                  await postSlackText(client, {
                    channel: message.channel,
                    thread_ts: threadTs,
                    text: t(
                      'bridge:work_request_not_authorized',
                      undefined,
                      resolveOperatorLocale()
                    ),
                  });
                  return;
                }
                if (conversation.approvalRequests.length > 0) {
                  await reflectSlackPresence({
                    status: 'thinking',
                    expression: 'listening',
                    subtitle: 'Slack Surface is waiting for approval.',
                    transcript: [
                      {
                        speaker: 'Slack Surface',
                        text:
                          conversation.text ||
                          t(
                            'bridge:approval_required_fallback',
                            undefined,
                            resolveOperatorLocale()
                          ),
                      },
                    ],
                  });
                  recordSlackConversationOutcome({
                    correlationId: artifact.correlationId,
                    channel: message.channel,
                    threadTs,
                    sourceText,
                    route,
                    outcome: 'approval_request',
                    approvalCount: conversation.approvalRequests.length,
                    missionProposalCount: conversation.missionProposals?.length || 0,
                  });
                  for (const approval of conversation.approvalRequests) {
                    await postApprovalRequest(client, {
                      channel: message.channel,
                      threadTs,
                      correlationId: artifact.correlationId,
                      requestedBy: SLACK_SURFACE_AGENT_ID,
                      draft: approval,
                      sourceText,
                      intentResolution: conversation.intentResolution,
                    });
                  }
                  return;
                }

                if (conversation.missionProposals && conversation.missionProposals.length > 0) {
                  const proposal = conversation.missionProposals[0];
                  await reflectSlackPresence({
                    status: 'speaking',
                    expression: 'thinking',
                    subtitle: conversation.text || 'Slack Surface prepared a mission proposal.',
                    transcript: [
                      {
                        speaker: 'Slack Surface',
                        text: conversation.text || 'I can turn this into a mission.',
                      },
                    ],
                  });
                  recordSlackConversationOutcome({
                    correlationId: artifact.correlationId,
                    channel: message.channel,
                    threadTs,
                    sourceText,
                    route,
                    outcome: 'mission_proposal',
                    approvalCount: conversation.approvalRequests.length,
                    missionProposalCount: conversation.missionProposals.length,
                  });
                  saveSlackMissionProposalState({
                    channel: message.channel,
                    threadTs,
                    proposal,
                    sourceText,
                    routingDecision: conversation.routingDecision,
                  });
                  const response = await postSlackTextWithBlocks(client, {
                    channel: message.channel,
                    thread_ts: threadTs,
                    text: slackMissionProposalFallbackText(
                      proposal,
                      conversation.intentResolution,
                      resolveOperatorLocale()
                    ),
                    blocks: buildSlackMissionProposalBlocks(
                      proposal,
                      conversation.intentResolution,
                      resolveOperatorLocale()
                    ),
                  });
                  recordSlackDelivery(
                    artifact.correlationId,
                    message.channel,
                    threadTs,
                    response.ts,
                    route
                  );
                  return;
                }

                // Match the shared delivery gate in channel-adapter: a whitespace-only
                // reply is silence, so it must take the empty-reply path.
                if (conversation.text.trim()) {
                  await reflectSlackPresence({
                    status: 'speaking',
                    expression: 'joy',
                    subtitle: conversation.text,
                    transcript: [{ speaker: 'Slack Surface', text: conversation.text }],
                  });
                  recordSlackConversationOutcome({
                    correlationId: artifact.correlationId,
                    channel: message.channel,
                    threadTs,
                    sourceText,
                    route,
                    outcome: 'plain_reply',
                    approvalCount: conversation.approvalRequests.length,
                    missionProposalCount: conversation.missionProposals?.length || 0,
                  });
                  return;
                }

                recordSlackConversationOutcome({
                  correlationId: artifact.correlationId,
                  channel: message.channel,
                  threadTs,
                  sourceText,
                  route,
                  outcome: 'empty_reply',
                  approvalCount: conversation.approvalRequests.length,
                  missionProposalCount: conversation.missionProposals?.length || 0,
                });
                // UX-01: an empty agent reply must not read as silence.
                await postSlackText(client, {
                  channel: message.channel,
                  thread_ts: threadTs,
                  text: buildBridgeEmptyReplyText({ locale: resolveOperatorLocale() }),
                });
              },
            }
          );
        } catch (err: unknown) {
          logger.error(`❌ [SlackBridge] Ingestion failed: ${errorDetail(err)}`);
          // UX-01: surface a vocabulary-based error to the user (rate-limited per thread).
          await postBridgeError({
            conversationKey: `slack:${message.channel}:${threadTs}`,
            err,
            surface: 'slack',
            locale: resolveOperatorLocale(),
            post: (text) =>
              postSlackText(client, { channel: message.channel, thread_ts: threadTs, text }),
          });
        }
      }
    )
  );

  app.event('reaction_added', async ({ event, client }) => {
    const actorId = readStringAt(event, ['user']);
    const channel = readStringAt(event, ['item', 'channel']);
    const messageTs = readStringAt(event, ['item', 'ts']);
    if (!channel || !messageTs || !actorId) return;
    const access = evaluateSlackChannelActorAccess(channel, actorId).access;
    if (!access.allowed) {
      logger.warn(`[SlackBridge] Ignored unauthorized knowledge reaction from ${actorId}`);
      return;
    }
    try {
      const history = await client.conversations.history({
        channel,
        latest: messageTs,
        inclusive: true,
        limit: 1,
      });
      const message = history.messages?.[0];
      const metadata =
        readValueAt(message, ['metadata', 'event_payload']) ||
        readValueAt(message, ['metadata']) ||
        {};
      const documentPath =
        readStringAt(metadata, ['knowledge_document_path']) ||
        readStringAt(metadata, ['document_path']) ||
        readStringAt(message, ['text']).match(
          /\b(knowledge\/(?:product|confidential|personal)\/[^\s>]+)/u
        )?.[1];
      if (!documentPath) return;
      const binding = resolveCustomerBinding('slack', channel);
      const target = recordSlackKnowledgeReaction({
        reaction: readStringAt(event, ['reaction']),
        document_path: documentPath,
        actor: actorId,
        channel,
        message_ts: messageTs,
        ...(binding ? { tenant_slug: binding.tenantSlug } : {}),
      });
      if (target) {
        emitChannelSurfaceEvent('slack_bridge', 'slack', 'events', {
          correlation_id: `slack-reaction-${messageTs}`,
          decision: 'knowledge_feedback_recorded',
          why: 'Slack reaction was translated into the governed human knowledge feedback loop.',
          policy_used: 'slack_knowledge_feedback_v1',
          agent_id: SLACK_SURFACE_AGENT_ID,
          resource_id: messageTs,
          slack_channel: channel,
          feedback_path: target,
          tenant_slug: binding?.tenantSlug,
          reaction: readStringAt(event, ['reaction']),
        });
      }
    } catch (error) {
      logger.warn(
        `[SlackBridge] Knowledge reaction ignored: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  });

  app.action('slack_approval_decide', async ({ ack, action, body, client }) => {
    await ack();

    try {
      const payload = parseSlackApprovalAction(readStringAt(action, ['value']));
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(
        readStringAt(body, ['channel', 'id']),
        actorId
      ).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized approval action from ${actorId}: ${access.reason}`
        );
        return;
      }
      const channel = readStringAt(body, ['channel', 'id']);
      const threadTs =
        readStringAt(body, ['message', 'thread_ts']) || readStringAt(body, ['message', 'ts']);
      if (!channel || !threadTs) throw new Error('Slack approval action is missing channel/thread');
      const decidedBy = await ensureSlackApprovalAuthority(client, channel, threadTs, actorId);
      if (!decidedBy) return;
      const updated = applySurfaceApprovalDecision({
        surface: 'slack',
        ...payload,
        channel,
        threadTs,
        decidedBy,
      });

      await client.chat.postMessage({
        channel: updated.channel,
        thread_ts: updated.threadTs,
        text: t(
          payload.decision === 'approved'
            ? 'bridge:approval_action_approved'
            : 'bridge:approval_action_rejected',
          { actor: `<@${actorId}>`, title: updated.title },
          resolveOperatorLocale()
        ),
      });
      // LC-10 ask-why: one skippable follow-up on rejection. Buttons keep
      // the reply deterministic — no pending-conversation state needed.
      if (payload.decision === 'rejected') {
        await client.chat.postMessage({
          channel: updated.channel,
          thread_ts: updated.threadTs,
          text: t('bridge:approval_ask_why', undefined, resolveOperatorLocale()),
          blocks: buildSlackApprovalAskWhyBlocks(updated.id),
        });
      }
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Approval decision handling failed: ${errorDetail(err)}`);
    }
  });

  app.action('slack_mission_proposal_decide', async ({ ack, action, body, client }) => {
    await ack();
    try {
      const payload = parseSlackMissionProposalAction(readStringAt(action, ['value']));
      const channel = readStringAt(body, ['channel', 'id']);
      const threadTs =
        readStringAt(body, ['message', 'thread_ts']) || readStringAt(body, ['message', 'ts']);
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(channel, actorId).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized mission proposal action from ${actorId}: ${access.reason}`
        );
        return;
      }
      if (!channel || !threadTs)
        throw new Error('Slack mission proposal action is missing channel/thread');
      const confirmedBy = await ensureSlackApprovalAuthority(client, channel, threadTs, actorId);
      if (!confirmedBy) return;

      const pending = getSlackMissionProposalState(channel, threadTs);
      if (!pending) {
        await client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: t('bridge:mission_proposal_expired', undefined, resolveOperatorLocale()),
        });
        return;
      }

      clearSlackMissionProposalState(channel, threadTs);
      if (payload.decision === 'rejected') {
        await client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: t(
            'bridge:mission_proposal_cancelled_by',
            { actor: `<@${actorId}>` },
            resolveOperatorLocale()
          ),
        });
        return;
      }

      const issued = await issueSlackThreadMission(channel, threadTs, pending, confirmedBy);
      await client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: formatSlackMissionIssuedReply(issued),
      });
    } catch (err: unknown) {
      logger.error(
        `❌ [SlackBridge] Mission proposal decision handling failed: ${errorDetail(err)}`
      );
    }
  });

  app.action('slack_approval_askwhy', async ({ ack, action, body, client }) => {
    await ack();
    try {
      const payload = parseSlackAskWhyAction(readStringAt(action, ['value']));
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(
        readStringAt(body, ['channel', 'id']),
        actorId
      ).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized approval reason action from ${actorId}: ${access.reason}`
        );
        return;
      }
      const channel = readStringAt(body, ['channel', 'id']);
      const threadTs =
        readStringAt(body, ['message', 'thread_ts']) || readStringAt(body, ['message', 'ts']);
      if (!channel || !threadTs)
        throw new Error('Slack approval reason action is missing channel/thread');
      const annotatedBy = await ensureSlackApprovalAuthority(client, channel, threadTs, actorId);
      if (!annotatedBy) return;
      const resolved = resolveSurfaceApprovalAskWhy({
        surface: 'slack',
        requestId: payload.requestId,
        category: payload.category,
        annotatedBy,
        channel,
        threadTs,
      });
      await client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: resolved.reply,
      });
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Ask-why handling failed: ${errorDetail(err)}`);
    }
  });

  app.action('slack_approval_explain', async ({ ack, action, body, client }) => {
    await ack();
    try {
      const payload = parseSlackCardAction(readStringAt(action, ['value']));
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(
        readStringAt(body, ['channel', 'id']),
        actorId
      ).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized explain action from ${actorId}: ${access.reason}`
        );
        return;
      }
      const channel = readStringAt(body, ['channel', 'id']);
      const threadTs =
        readStringAt(body, ['message', 'thread_ts']) || readStringAt(body, ['message', 'ts']);
      if (!channel || !threadTs) throw new Error('Slack explain action is missing channel/thread');
      const resolved = resolveSurfaceApprovalReply({
        surface: 'slack',
        channel,
        threadTs,
        text: `appr:${payload.requestId}:explain`,
        decidedBy: actorId,
        locale: resolveOperatorLocale(),
      });
      await client.chat.postEphemeral({
        channel,
        user: actorId,
        thread_ts: threadTs,
        text: resolved.reply || '',
      });
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Explain handling failed: ${errorDetail(err)}`);
    }
  });

  app.action('slack_approval_changes', async ({ ack, action, body, client }) => {
    await ack();
    try {
      const payload = parseSlackCardAction(readStringAt(action, ['value']));
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(
        readStringAt(body, ['channel', 'id']),
        actorId
      ).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized change request from ${actorId}: ${access.reason}`
        );
        return;
      }
      const channel = readStringAt(body, ['channel', 'id']);
      const threadTs =
        readStringAt(body, ['message', 'thread_ts']) || readStringAt(body, ['message', 'ts']);
      if (!channel || !threadTs) throw new Error('Slack change request is missing channel/thread');
      if (!(await ensureSlackApprovalAuthority(client, channel, threadTs, actorId))) return;
      await client.views.open({
        trigger_id: readStringAt(body, ['trigger_id']),
        view: buildSlackChangeRequestModal(
          { requestId: payload.requestId, channel, threadTs },
          resolveOperatorLocale()
        ),
      });
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Opening change request modal failed: ${errorDetail(err)}`);
    }
  });

  app.view(SLACK_CHANGE_REQUEST_CALLBACK_ID, async ({ ack, body, view, client }) => {
    let submission: ReturnType<typeof parseSlackChangeRequestSubmission>;
    try {
      submission = parseSlackChangeRequestSubmission(view);
    } catch (err: unknown) {
      await ack();
      logger.error(`❌ [SlackBridge] Invalid change request submission: ${errorDetail(err)}`);
      return;
    }
    if (!submission.instruction.trim()) {
      await ack({
        response_action: 'errors',
        errors: {
          [SLACK_CHANGE_REQUEST_BLOCK_ID]: t(
            'bridge:decision_card_changes_modal_label',
            undefined,
            resolveOperatorLocale()
          ),
        },
      });
      return;
    }
    await ack();
    try {
      const actorId = readStringAt(body, ['user', 'id']) || 'unknown';
      const access = evaluateSlackChannelActorAccess(submission.channel, actorId).access;
      if (!access.allowed) {
        logger.warn(
          `⚠️ [SlackBridge] Ignoring unauthorized change request from ${actorId}: ${access.reason}`
        );
        return;
      }
      const submissionPolicy = resolveChannelModePolicy('slack', submission.channel);
      const submissionAuthority = evaluateChannelApprovalAuthority(submissionPolicy, actorId);
      const resolved = resolveSurfaceApprovalReply({
        surface: 'slack',
        channel: submission.channel,
        threadTs: submission.threadTs,
        text: `appr:${submission.requestId}:changes ${submission.instruction}`,
        decidedBy: submissionAuthority.decidedBy || actorId,
        locale: resolveOperatorLocale(),
        canDecide: () => submissionAuthority.allowed,
      });
      await client.chat.postMessage({
        channel: submission.channel,
        thread_ts: submission.threadTs,
        text: resolved.reply || '',
      });
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Change request submission failed: ${errorDetail(err)}`);
    }
  });

  app.action('slack_onboarding_pick', async ({ ack, body, client, action }) => {
    await ack();

    try {
      const payload = parseSlackOnboardingAction(readStringAt(action, ['value']));
      if (!isSlackOwnerOnboardingActor(payload.channel, readStringAt(body, ['user', 'id']))) return;
      const onboarding = handleSlackOnboardingTurn({
        channel: payload.channel,
        threadTs: payload.threadTs,
        text: payload.answer || '',
      });

      await postOnboardingReply(
        client,
        payload.channel,
        payload.threadTs,
        onboarding.replyText,
        onboarding.completed
      );
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Onboarding button handling failed: ${errorDetail(err)}`);
    }
  });

  app.action('slack_onboarding_open_modal', async ({ ack, body, client, action }) => {
    await ack();

    try {
      const payload = parseSlackOnboardingAction(readStringAt(action, ['value']));
      if (!isSlackOwnerOnboardingActor(payload.channel, readStringAt(body, ['user', 'id']))) return;
      await client.views.open({
        trigger_id: readStringAt(body, ['trigger_id']),
        view: buildSlackOnboardingModal(payload),
      });
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Opening onboarding modal failed: ${errorDetail(err)}`);
    }
  });

  app.view('slack_onboarding_submit', async ({ ack, body, view, client }) => {
    await ack();

    try {
      const payload = parseSlackOnboardingAction(view.private_metadata);
      if (!isSlackOwnerOnboardingActor(payload.channel, readStringAt(body, ['user', 'id']))) return;
      const input = view.state.values?.slack_onboarding_input?.value?.value || '';
      const onboarding = handleSlackOnboardingTurn({
        channel: payload.channel,
        threadTs: payload.threadTs,
        text: input,
      });

      await postOnboardingReply(
        client,
        payload.channel,
        payload.threadTs,
        onboarding.replyText,
        onboarding.completed
      );
    } catch (err: unknown) {
      logger.error(`❌ [SlackBridge] Onboarding modal submission failed: ${errorDetail(err)}`);
    }
  });

  // 2. Start the app
  await app.start();
  logger.info('🛡️ Slack Sensory Satellite is online (Socket Mode). Listening for stimuli...');
}

// Same guard as the Telegram bridge: only a direct `node index.js` invocation
// starts the bridge, so importing this module in a test cannot open a Socket
// Mode connection — and a leaked VITEST env cannot silently no-op a real start.
const directEntry = isDirectScript(import.meta.url, 'satellites/slack-bridge/src/index.ts');
const runSlackBridge = defineScript({
  name: 'slack-bridge',
  async run({ argv }) {
    await start(['node', 'satellites/slack-bridge/src/index.ts', ...argv]);
  },
});
if (directEntry && !getRegisteredEnvText('VITEST')) {
  void runSlackBridge();
} else if (directEntry) {
  logger.warn('[SlackBridge] VITEST is set — suppressing the direct-entry start.');
}
