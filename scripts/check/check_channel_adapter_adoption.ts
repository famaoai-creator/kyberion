import { pathResolver } from '@agent/core/path-resolver';
import { readTextFile } from '@agent/core/foundation';
import { safeExistsSync, safeLstat } from '@agent/core/secure-io';
import { channelCapabilityRow } from '@agent/core/surface/channel-capabilities';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

const BRIDGES = [
  'satellites/slack-bridge/src/index.ts',
  'satellites/telegram-bridge/src/index.ts',
  'satellites/discord-bridge/src/index.ts',
  'satellites/imessage-bridge/src/index.ts',
] as const;

export function readChannelAdapterTextFile(filePath: string): string {
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    throw new Error(`${filePath} must be a regular file`);
  }
  return readTextFile(filePath);
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '');
}

export function hasSharedThreadFormatterImport(source: string): boolean {
  return /import\s*\{[\s\S]*\bformatChannelThreadContext\b[\s\S]*\}\s*from\s*['"]@agent\/core\/(?:surface\/)?channel-adapter['"]/u.test(
    source
  );
}

export function checkChannelAdapterAdoption(): string[] {
  const failures: string[] = [];
  for (const relative of BRIDGES) {
    const source = stripComments(readChannelAdapterTextFile(pathResolver.rootResolve(relative)));
    if (!/\brunChannelTurn\s*\(/u.test(source)) {
      failures.push(`${relative}: missing executable runChannelTurn call`);
    }
    if (!/\bChannelAdapter\b/u.test(source)) failures.push(`${relative}: missing ChannelAdapter`);
    if (/send\s*:\s*async\s*\(\)\s*=>\s*undefined/u.test(source)) {
      failures.push(`${relative}: send must deliver or explicitly defer a turn`);
    }
    if (!/shouldSend\s*:/u.test(source)) {
      failures.push(`${relative}: missing explicit proposal/approval delivery gate`);
    }
    if (!hasSharedThreadFormatterImport(source)) {
      failures.push(`${relative}: missing shared formatChannelThreadContext import`);
    }
    const deliveryEvidence =
      /sendTelegramMessage|replyDiscordText|postSlackText|sendIMessageText/u.test(source);
    if (!deliveryEvidence) {
      failures.push(`${relative}: adapter send lacks provider delivery evidence`);
    }
    // The capability catalog is only truthful while every adapter carries
    // its declared row — a bridge that skips the wiring goes dark in the
    // generated matrix.
    const channel = /satellites\/([a-z0-9-]+)-bridge\//u.exec(relative)?.[1];
    if (!/channelCapabilityRow\s*\(/u.test(source) || !/\bcapabilities\s*:/u.test(source)) {
      failures.push(
        `${relative}: adapter must declare its capability row via channelCapabilityRow('<channel>')?.capabilities`
      );
    } else if (channel && channelCapabilityRow(channel) === undefined) {
      failures.push(
        `${relative}: no CHANNEL_CAPABILITIES row for '${channel}' (libs/core/surface/channel-capabilities.ts)`
      );
    }
  }
  return failures;
}

export const runCheckChannelAdapterAdoption = defineScript({
  name: 'check:channel-adapter-adoption',
  flags: [],
  run(context) {
    const failures = checkChannelAdapterAdoption();
    if (failures.length) {
      throw new ScriptExitError(
        1,
        [
          'channel adapter adoption check failed',
          ...failures.map((failure) => `- ${failure}`),
        ].join('\n')
      );
    }
    context.print(`[check:channel-adapter-adoption] OK (${BRIDGES.length} bridges)`);
    return { bridges: BRIDGES.length, failures };
  },
});

if (
  isDirectScript(import.meta.url, 'check_channel_adapter_adoption.ts') ||
  isDirectScript(import.meta.url, 'check_channel_adapter_adoption.js')
)
  void runCheckChannelAdapterAdoption();
