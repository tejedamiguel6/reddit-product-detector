import { debug } from '@/utils/log';
import ReactDOM from 'react-dom/client';
import { PortalTargetContext } from '@/contexts/PortalTargetContext';
import { ProductDetectorApp } from '@/components/ProductDetectorApp';
import { removeLegacyPageCache } from '@/utils/product-info-cache';
import { isCurrentSiteEnabled, getCurrentSiteConfig } from '@/utils/site-settings';

/**
 * Put the page back as it was: turn highlights into plain text again and
 * forget which comments were read, so switching the site back on starts
 * from a clean page.
 */
function removeHighlights(): void {
  const parents = new Set<Node>();
  document.querySelectorAll('.pd-highlight').forEach((el) => {
    if (el.parentNode) parents.add(el.parentNode);
    el.replaceWith(document.createTextNode(el.textContent || ''));
  });
  // Re-join the text nodes that highlighting split. A product name is only
  // found when it sits inside a single text node.
  parents.forEach((parent) => parent.normalize());
  document.querySelectorAll('[data-rpd-scanned]').forEach((el) => {
    el.removeAttribute('data-rpd-scanned');
  });
}

export default defineContentScript({
  // Default sites only — keep in sync with wxt.config.ts DEFAULT_HOST_MATCHES.
  // User-added sites get a dynamically registered copy of this script
  // (utils/dynamic-sites.ts) after the user grants per-site permission, and
  // tabs already open on that site get it injected (utils/site-activation.ts).
  matches: [
    '*://*.reddit.com/*',
    '*://news.ycombinator.com/*',
    '*://*.producthunt.com/*',
  ],
  cssInjectionMode: 'ui',
  runAt: 'document_idle',

  async main(ctx) {
    debug('[Product Detector] Content script starting for:', window.location.hostname);

    // Even where the extension is switched off: the leftovers are still there
    removeLegacyPageCache();

    // The UI while this site is switched on, null while it is off
    let ui: { remove: () => void } | null = null;

    const mount = async () => {
      // Start from a clean page: highlights left by an earlier copy of this
      // script (before the extension was reloaded or updated) no longer work.
      removeHighlights();
      const siteConfig = await getCurrentSiteConfig();
      debug('[Product Detector] Starting on:', siteConfig?.name || window.location.hostname);

      // Create Shadow DOM UI for style isolation
      const created = await createShadowRootUi(ctx, {
        name: 'product-detector',
        position: 'inline',
        anchor: 'body',
        isolateEvents: ['keydown', 'keyup', 'keypress'],

        onMount: (container, shadow) => {
          // Create a wrapper div for React
          const wrapper = document.createElement('div');
          wrapper.id = 'pd-root';
          container.append(wrapper);

          // Use the shadow root as the portal target for hover cards
          const portalTarget = shadow.querySelector('body') || container;

          const root = ReactDOM.createRoot(wrapper);
          root.render(
            <PortalTargetContext.Provider value={portalTarget as HTMLElement}>
              <ProductDetectorApp ctx={ctx} siteConfig={siteConfig} />
            </PortalTargetContext.Provider>
          );

          return root;
        },

        onRemove: (root) => {
          root?.unmount();
        },
      });

      created.mount();
      ui = created;
    };

    const unmount = () => {
      ui?.remove();
      ui = null;
      removeHighlights();
      debug('[Product Detector] Site disabled, removed highlights');
    };

    // Bring the page in line with the site list: start when this site is
    // switched on, stop when it is switched off or removed. Runs one at a
    // time so quick on/off clicks cannot mount the UI twice.
    let queue: Promise<void> = Promise.resolve();
    const sync = () => {
      queue = queue
        .then(async () => {
          if (ctx.isInvalid) return;
          const enabled = await isCurrentSiteEnabled();
          if (enabled && !ui) await mount();
          else if (!enabled && ui) unmount();
        })
        .catch((error) => console.error('[Product Detector] Could not update this page:', error));
      return queue;
    };

    // The site list lives in storage, so a change made in the popup (or
    // finished by the background after a permission prompt) reaches every
    // open tab without a reload and without anyone messaging the tab.
    const onStorageChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'sync' && 'sites' in changes) sync();
    };
    browser.storage.onChanged.addListener(onStorageChanged);

    // Lets the background tell "script already running here" from "needs
    // injecting" when a site is added. Not async on purpose: an async
    // listener would answer every message, including other listeners' ones.
    const onMessage = (
      message: { type?: string } | undefined,
      _sender: unknown,
      sendResponse: (response: unknown) => void
    ) => {
      if (message?.type === 'PD_PING') sendResponse({ pong: true });
    };
    browser.runtime.onMessage.addListener(onMessage);

    ctx.onInvalidated(() => {
      try {
        browser.storage.onChanged.removeListener(onStorageChanged);
        browser.runtime.onMessage.removeListener(onMessage);
      } catch {
        // The extension was reloaded: its APIs are gone, and so are the listeners
      }
    });

    await sync();
  },
});
