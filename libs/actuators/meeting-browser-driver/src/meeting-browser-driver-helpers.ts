import { getRetryDefaults } from '@agent/core/async-utils';
import { pathResolver } from '@agent/core/path-resolver';
import { defineActuatorPipelineBase } from '@agent/core/actuator/actuator-sdk';
import { detectMeetingLobbyWait } from '@agent/core/meeting/meeting-join-driver';

const DEFAULT_MEETING_BROWSER_RETRY = getRetryDefaults('meeting-browser-driver:defaults');

const { buildRetryOptions } = defineActuatorPipelineBase({
  manifestPath: pathResolver.rootResolve('libs/actuators/meeting-browser-driver/manifest.json'),
  retryDefaults: DEFAULT_MEETING_BROWSER_RETRY,
  retryFallbackCategories: ['network', 'rate_limit', 'timeout', 'resource_unavailable'],
});

async function loadPlaywright(): Promise<any> {
  return new Function('specifier', 'return import(specifier)')('playwright');
}

async function trySelectors(
  page: { isVisible: (selector: string) => Promise<boolean> },
  selectors: string[],
  action: (selector: string) => Promise<void>
): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const visible = await page.isVisible(sel).catch(() => false);
      if (!visible) continue;
      await action(sel);
      return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

async function waitForAnyVisibleSelector(
  page: { isVisible: (selector: string) => Promise<boolean> },
  selectors: string[],
  opts: { timeoutMs: number; pollMs?: number }
): Promise<string | null> {
  const pollMs = opts.pollMs ?? 500;
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        if (await page.isVisible(sel).catch(() => false)) return sel;
      } catch {
        /* try next */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return null;
}

/**
 * MEET-03: after clicking Join / Ask to join, poll the page text briefly for a
 * waiting-room notice. Returns the signal id (never the page text) when the
 * guest is parked in the lobby, else null. Bounded and best-effort: an
 * unreadable page reads as "not waiting".
 */
async function observeLobbyWait(
  page: { locator: (selector: string) => { innerText: () => Promise<string> } },
  opts: { timeoutMs?: number; pollMs?: number } = {}
): Promise<string | null> {
  const pollMs = opts.pollMs ?? 500;
  const deadline = Date.now() + (opts.timeoutMs ?? 2_500);
  for (;;) {
    const text = await page
      .locator('body')
      .innerText()
      .catch(() => '');
    const detection = detectMeetingLobbyWait(text);
    if (detection.waiting) return detection.signal ?? 'lobby';
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export {
  observeLobbyWait,
  buildRetryOptions,
  loadPlaywright,
  trySelectors,
  waitForAnyVisibleSelector,
  DEFAULT_MEETING_BROWSER_RETRY,
};
