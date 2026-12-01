import { describe, expect, it } from 'vitest';
import {
  CHANNEL_CAPABILITIES,
  CHANNEL_CAPABILITY_KEYS,
  channelCapabilityRow,
  channelCapabilityStatus,
  channelCapabilitySupported,
  unsupportedChannelCapabilityMessage,
} from './channel-capabilities.js';

describe('CHANNEL_CAPABILITIES catalog', () => {
  it('catalogues the four shipped bridges with complete rows', () => {
    expect(CHANNEL_CAPABILITIES.map((row) => row.channel).sort()).toEqual([
      'discord',
      'imessage',
      'slack',
      'telegram',
    ]);
    for (const row of CHANNEL_CAPABILITIES) {
      for (const key of CHANNEL_CAPABILITY_KEYS) {
        expect(['supported', 'partial', 'unsupported']).toContain(row.capabilities[key]);
      }
    }
  });
});

describe('channelCapabilityRow', () => {
  it('finds a declared row and misses an uncatalogued channel', () => {
    expect(channelCapabilityRow('slack')?.channel).toBe('slack');
    expect(channelCapabilityRow('line')).toBeUndefined();
  });
});

describe('channelCapabilityStatus', () => {
  const slackRow = channelCapabilityRow('slack');
  it('prefers the declared row over method inference', () => {
    const adapter = {
      channel: 'slack',
      capabilities: slackRow?.capabilities,
      typing: () => undefined,
    };
    expect(channelCapabilityStatus(adapter, 'typing-indicator')).toBe('partial');
    expect(channelCapabilityStatus(adapter, 'attachments-in')).toBe('unsupported');
  });

  it('infers interface-derived keys from optional methods when undeclared', () => {
    const adapter = { channel: 'x' };
    expect(channelCapabilityStatus(adapter, 'thread-context')).toBe('unsupported');
    expect(
      channelCapabilityStatus({ ...adapter, threadContext: () => 'ctx' }, 'thread-context')
    ).toBe('supported');
    expect(
      channelCapabilityStatus({ ...adapter, typing: () => undefined }, 'typing-indicator')
    ).toBe('supported');
    expect(channelCapabilityStatus({ ...adapter, shouldSend: () => true }, 'send-gate')).toBe(
      'supported'
    );
  });

  it('fails closed for non-interface keys on an uncatalogued adapter', () => {
    expect(channelCapabilityStatus({ channel: 'x' }, 'reactions')).toBe('unsupported');
    expect(channelCapabilityStatus({ channel: 'x' }, 'dm-scope')).toBe('unsupported');
  });
});

describe('channelCapabilitySupported', () => {
  it('treats partial as usable and unsupported as a gap', () => {
    const adapter = {
      channel: 'slack',
      capabilities: channelCapabilityRow('slack')?.capabilities,
      typing: () => undefined,
    };
    expect(channelCapabilitySupported(adapter, 'typing-indicator')).toBe(true);
    expect(channelCapabilitySupported(adapter, 'attachments-in')).toBe(false);
  });

  it('does not trust an interface-key declaration without the method', () => {
    const adapter = {
      channel: 'slack',
      capabilities: channelCapabilityRow('slack')?.capabilities,
    };
    expect(channelCapabilityStatus(adapter, 'typing-indicator')).toBe('unsupported');
    expect(channelCapabilityStatus(adapter, 'send-gate')).toBe('unsupported');
    expect(channelCapabilitySupported(adapter, 'typing-indicator')).toBe(false);
  });
});

describe('unsupportedChannelCapabilityMessage', () => {
  it('names the channel and the capability', () => {
    expect(unsupportedChannelCapabilityMessage('slack', 'attachments-in')).toBe(
      'attachments-in is unsupported on slack'
    );
  });
});
