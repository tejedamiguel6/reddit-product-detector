import { debug } from '@/utils/log';
/**
 * Finishing "add this site" from the background.
 *
 * Adding a site needs three things after the user says yes to Chrome's
 * permission prompt: save the site, register its content script, and start
 * the script in tabs that are already open. The popup cannot be trusted to
 * do them, because Chrome may close it the moment the prompt takes focus.
 *
 * So the popup only records what it is about to ask for (markSitePending),
 * and the service worker completes the job, either when Chrome reports the
 * new permission (permissions.onAdded) or when a surviving popup asks.
 */

import { addSite } from './site-settings';
import { originPattern, registerSiteScript } from './dynamic-sites';

const PENDING_PREFIX = 'pendingSite:';
/** A request older than this is stale: the user closed the prompt long ago */
const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

function pendingKey(hostname: string): string {
  return PENDING_PREFIX + hostname;
}

/**
 * Record that the user is being asked for access to `hostname`.
 *
 * One storage write with no read before it, so it can be fired from the
 * click handler without waiting: the permission prompt has to open in the
 * same user gesture, and the popup may not live to see a second step.
 */
export function markSitePending(hostname: string): Promise<void> {
  return browser.storage.local.set({ [pendingKey(hostname)]: Date.now() });
}

export async function clearSitePending(hostname: string): Promise<void> {
  await browser.storage.local.remove(pendingKey(hostname));
}

/**
 * Hostnames named by permission origin patterns such as
 * "*://forum.example.com/*" or "https://forum.example.com/*".
 * Patterns that cover more than one host ("<all_urls>", "*://*.x.com/*")
 * are skipped: they are not something the popup asked for.
 */
export function hostnamesFromOrigins(origins: readonly string[]): string[] {
  const hostnames = new Set<string>();
  for (const origin of origins) {
    const match = /^(?:\*|https?):\/\/([^/*]+)\/\*$/.exec(origin);
    if (match) hostnames.add(match[1].toLowerCase());
  }
  return [...hostnames];
}

/** True when a recorded request is recent enough to act on */
export function isPendingFresh(recordedAt: unknown, now: number): boolean {
  return typeof recordedAt === 'number' && now - recordedAt >= 0 && now - recordedAt < PENDING_MAX_AGE_MS;
}

/**
 * Start the content script in tabs of this site that are already open, so
 * the user does not have to reload. Tabs that already run it (the site was
 * removed and re-added) are left alone: the running script re-enables
 * itself when the site list changes.
 */
async function startInOpenTabs(hostname: string): Promise<void> {
  // Filtering by URL works without the "tabs" permission because we hold
  // host permission for this origin.
  const tabs = await browser.tabs.query({ url: originPattern(hostname) });
  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) return;
      const running = await browser.tabs
        .sendMessage(tab.id, { type: 'PD_PING' })
        .then((reply) => (reply as { pong?: boolean } | undefined)?.pong === true)
        .catch(() => false);
      if (running) return;
      try {
        await browser.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content-scripts/content.js'],
        });
        debug('[Site Activation] Started in open tab', tab.id);
      } catch (error) {
        // Discarded tab, error page, etc. A reload still picks it up.
        console.warn('[Site Activation] Could not start in an open tab:', error);
      }
    })
  );
}

const inFlight = new Map<string, Promise<void>>();

/**
 * Save the site, register its script and start it in open tabs. Safe to call
 * more than once for the same site, including at the same time: the popup
 * and permissions.onAdded can both ask.
 */
export function finishAddSite(hostname: string): Promise<void> {
  const running = inFlight.get(hostname);
  if (running) return running;

  const job = (async () => {
    await registerSiteScript(hostname);
    await addSite(hostname);
    await clearSitePending(hostname);
    await startInOpenTabs(hostname);
  })().finally(() => inFlight.delete(hostname));

  inFlight.set(hostname, job);
  return job;
}

/**
 * permissions.onAdded handler: complete every site the popup recorded a
 * request for. Origins granted some other way (Chrome's own site-access
 * settings) have no record and are left alone.
 */
export async function completePendingSites(origins: readonly string[]): Promise<void> {
  const hostnames = hostnamesFromOrigins(origins);
  if (hostnames.length === 0) return;

  const stored = await browser.storage.local.get(hostnames.map(pendingKey));
  const now = Date.now();
  await Promise.all(
    hostnames
      .filter((hostname) => isPendingFresh(stored[pendingKey(hostname)], now))
      .map((hostname) =>
        finishAddSite(hostname).catch((error) =>
          console.error('[Site Activation] Could not finish adding', hostname, error)
        )
      )
  );
}
