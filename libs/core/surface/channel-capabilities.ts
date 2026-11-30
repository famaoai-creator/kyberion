/**
 * Channel capability catalog — the single source of truth for which
 * surface features each async channel supports.
 *
 * The `ChannelAdapter` interface keeps provider differences behind optional
 * methods (`threadContext`, `typing`, `shouldSend`), so a caller cannot tell
 * "not implemented here" from "not offered by the platform" without reading
 * every satellite. This catalog makes the difference explicit: every channel
 * declares a {@link ChannelCapabilityRow}, the adapter carries it via
 * `ChannelAdapter.capabilities`, and unsupported features answer with a
 * uniform message instead of being silently absent.
 *
 * A row only marks a capability `supported` when the bridge code actually
 * exercises it — unverified features stay `unsupported` (fail closed, the
 * same posture as the leak guard). When a bridge grows a feature, update its
 * row here; the generated matrix in docs/developer/CHANNEL_CAPABILITY_MATRIX.md
 * and the `check:channel-capability` generator keep the document in sync.
 */

export type ChannelCapabilityKey =
  /** Prior thread turns reach the conversation (`adapter.threadContext`). */
  | 'thread-context'
  /** An activity signal runs while the turn is in progress (`adapter.typing`). */
  | 'typing-indicator'
  /** Proposal/approval envelopes gate common delivery (`adapter.shouldSend`). */
  | 'send-gate'
  /** Inbound file/image attachments are summarized into the turn input. */
  | 'attachments-in'
  /** Outbound file attachments can be delivered to the channel. */
  | 'attachments-out'
  /** Direct (1:1) conversations are served. */
  | 'dm-scope'
  /** Group/channel conversations are served. */
  | 'channel-scope'
  /** Emoji reactions are used as a delivery surface (e.g. typing 👀). */
  | 'reactions'
  /** Structured blocks/cards beyond plain text are rendered. */
  | 'rich-blocks';

export type ChannelCapabilityStatus = 'supported' | 'unsupported' | 'partial';

export interface ChannelCapabilityRow {
  /** Bridge id (`slack`, `discord`, `telegram`, `imessage`, …). */
  channel: string;
  capabilities: Record<ChannelCapabilityKey, ChannelCapabilityStatus>;
  /** Where the limitation lives when it is the platform's, not the bridge's. */
  notes?: string;
}

const ROW = (
  channel: string,
  capabilities: Record<ChannelCapabilityKey, ChannelCapabilityStatus>,
  notes?: string
): ChannelCapabilityRow => ({ channel, capabilities, ...(notes ? { notes } : {}) });

/**
 * Declared rows. `supported` entries name code the bridge actually runs —
 * keep claims conservative and let the generated matrix surface real gaps.
 */
export const CHANNEL_CAPABILITIES: readonly ChannelCapabilityRow[] = [
  ROW(
    'slack',
    {
      'thread-context': 'supported',
      'typing-indicator': 'partial',
      'send-gate': 'supported',
      'attachments-in': 'unsupported',
      'attachments-out': 'unsupported',
      'dm-scope': 'supported',
      'channel-scope': 'supported',
      reactions: 'supported',
      'rich-blocks': 'partial',
    },
    'Slack has no bot typing API — the bridge uses a short-lived 👀 reaction instead.'
  ),
  ROW(
    'discord',
    {
      'thread-context': 'supported',
      'typing-indicator': 'supported',
      'send-gate': 'supported',
      'attachments-in': 'unsupported',
      'attachments-out': 'unsupported',
      'dm-scope': 'supported',
      'channel-scope': 'supported',
      reactions: 'unsupported',
      'rich-blocks': 'unsupported',
    },
    'Native typing indicator; DirectMessages gateway intent is subscribed. Replies are plain text chunks — no embed/blocks rendering.'
  ),
  ROW(
    'telegram',
    {
      'thread-context': 'supported',
      'typing-indicator': 'supported',
      'send-gate': 'supported',
      'attachments-in': 'partial',
      'attachments-out': 'unsupported',
      'dm-scope': 'supported',
      'channel-scope': 'supported',
      reactions: 'unsupported',
      'rich-blocks': 'partial',
    },
    'Captioned media reaches the turn as text; standalone files are not ingested. Replies honor the bridge parseMode (markdown/HTML) but render no cards.'
  ),
  ROW(
    'imessage',
    {
      'thread-context': 'supported',
      'typing-indicator': 'partial',
      'send-gate': 'supported',
      'attachments-in': 'supported',
      'attachments-out': 'supported',
      'dm-scope': 'supported',
      'channel-scope': 'partial',
      reactions: 'unsupported',
      'rich-blocks': 'unsupported',
    },
    'iMessage has no typing API — the bridge sends a one-time working note. Group chats are handled as a shared conversation, not per-participant threads.'
  ),
];

/** Capability keys in matrix order. */
export const CHANNEL_CAPABILITY_KEYS: readonly ChannelCapabilityKey[] = [
  'thread-context',
  'typing-indicator',
  'send-gate',
  'attachments-in',
  'attachments-out',
  'dm-scope',
  'channel-scope',
  'reactions',
  'rich-blocks',
];

/** The declared row for `channel`, or undefined when the channel is uncatalogued. */
export function channelCapabilityRow(channel: string): ChannelCapabilityRow | undefined {
  return CHANNEL_CAPABILITIES.find((row) => row.channel === channel);
}

interface CapabilityCarrier {
  channel: string;
  capabilities?: ChannelCapabilityRow['capabilities'];
  threadContext?: unknown;
  typing?: unknown;
  shouldSend?: unknown;
}

/**
 * The effective status of `key` on `adapter`. The three interface-derived
 * keys are answered by the live object first: an absent optional method is
 * `unsupported` no matter what the row declares (a `supported` claim without
 * the method would crash the caller), and a present method with no
 * declaration reads `supported`; `partial` survives only as a declaration
 * on top of a real method. Other keys answer from the declared row and
 * default to `unsupported` (fail closed) for an uncatalogued channel.
 */
export function channelCapabilityStatus(
  adapter: CapabilityCarrier,
  key: ChannelCapabilityKey
): ChannelCapabilityStatus {
  const declared = adapter.capabilities?.[key];
  const method =
    key === 'thread-context'
      ? adapter.threadContext
      : key === 'typing-indicator'
        ? adapter.typing
        : key === 'send-gate'
          ? adapter.shouldSend
          : undefined;
  if (key === 'thread-context' || key === 'typing-indicator' || key === 'send-gate') {
    if (!method) return 'unsupported';
    return declared ?? 'supported';
  }
  return declared ?? 'unsupported';
}

/** Whether `key` is usable on `adapter` (`supported` or `partial`). */
export function channelCapabilitySupported(
  adapter: CapabilityCarrier,
  key: ChannelCapabilityKey
): boolean {
  return channelCapabilityStatus(adapter, key) !== 'unsupported';
}

/**
 * Uniform "not offered" wording for callers that would otherwise stay
 * silent about a missing feature: name the channel and the capability so a
 * log or reply can say exactly what is unavailable.
 */
export function unsupportedChannelCapabilityMessage(
  channel: string,
  key: ChannelCapabilityKey
): string {
  return `${key} is unsupported on ${channel}`;
}
