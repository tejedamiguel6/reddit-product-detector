import { debug } from '@/utils/log';
import { useEffect, useState } from 'react';
import {
  getSites,
  addSite,
  removeSite,
  toggleSite,
  type SiteConfig,
} from '@/utils/site-settings';
import { BUY_ME_A_COFFEE_URL } from '@/utils/affiliate';
import {
  requestSiteAccess,
  unregisterSiteScript,
  releaseSiteAccess,
} from '@/utils/dynamic-sites';
import { markSitePending, clearSitePending } from '@/utils/site-activation';
import { describeProblem, type DetectionProblem } from '@/utils/providers/errors';
import { DEFAULT_MODELS } from '@/utils/providers/byok';

/** How long a detection failure stays worth showing in the popup */
const PROBLEM_MAX_AGE_MS = 60 * 60 * 1000;

type ProviderStatus = {
  available: boolean;
  status: string;
  message?: string;
};

/** What the content script reports about the page in the current tab */
type PageSummary = {
  productCount: number;
  commentsRead: number;
  topPick: string | null;
};

type BYOKConfig = {
  provider: 'openai' | 'anthropic' | 'google';
  apiKey: string;
  model?: string;
};

const VENDOR_NAMES: Record<BYOKConfig['provider'], string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
};

export function App() {
  const [sites, setSites] = useState<SiteConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [newSite, setNewSite] = useState('');
  const [currentHostname, setCurrentHostname] = useState<string | null>(null);

  // Provider state
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, ProviderStatus>>({});
  const [byokProvider, setBYOKProvider] = useState<'openai' | 'anthropic' | 'google'>('openai');
  const [byokKey, setBYOKKey] = useState('');
  const [byokModel, setBYOKModel] = useState('');
  const [byokSaved, setBYOKSaved] = useState(false);
  const [chromeAIDownloading, setChromeAIDownloading] = useState(false);
  const [serperKey, setSerperKey] = useState('');
  const [serperSaved, setSerperSaved] = useState(false);
  const [pageSummary, setPageSummary] = useState<PageSummary | null>(null);
  // The most recent detection failure (bad key, no credit, rate limit...)
  const [lastProblem, setLastProblem] = useState<DetectionProblem | null>(null);
  // The check itself failed, which is not the same as "no AI set up"
  const [statusCheckFailed, setStatusCheckFailed] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);

  /** Ask the background which AI is in use and what state each one is in */
  const loadProviderStatus = async () => {
    try {
      const result = (await browser.runtime.sendMessage({ type: 'GET_PROVIDER_STATUS' })) as {
        active: string | null;
        statuses: Record<string, ProviderStatus>;
      } | null;
      debug('[Popup] Provider result:', JSON.stringify(result));
      if (!result) throw new Error('No answer from the background worker');
      setActiveProvider(result.active);
      setStatuses(result.statuses || {});
      setStatusCheckFailed(
        !result.active && Object.values(result.statuses || {}).some((s) => s.status === 'error')
      );
    } catch (err) {
      console.warn('[Popup] Could not get provider status:', err);
      setStatusCheckFailed(true);
    }
  };

  const handleRetryStatus = async () => {
    setCheckingStatus(true);
    try {
      // Pick a provider afresh, then read the result
      await browser.runtime.sendMessage({ type: 'REFRESH_PROVIDERS' }).catch(() => {});
      await loadProviderStatus();
    } finally {
      setCheckingStatus(false);
    }
  };

  useEffect(() => {
    async function load() {
      try {
        // Load each independently so one failure doesn't block the rest
        const [loadedSites, tabs] = await Promise.all([
          getSites(),
          browser.tabs.query({ active: true, currentWindow: true }),
        ]);
        setSites(loadedSites);
        if (tabs[0]?.url) {
          try {
            const url = new URL(tabs[0].url);
            // Not chrome:// pages, which can't be added as a site
            if (/^https?:$/.test(url.protocol)) setCurrentHostname(url.hostname);
          } catch { /* Invalid URL */ }
        }

        // What has been found on this page (no answer = not running here)
        if (tabs[0]?.id) {
          browser.tabs
            .sendMessage(tabs[0].id, { type: 'GET_PAGE_SUMMARY' })
            .then((summary) => setPageSummary((summary as PageSummary) ?? null))
            .catch(() => setPageSummary(null));
        }

        // Provider status — may fail if service worker is waking up
        await loadProviderStatus();

        // BYOK config from storage
        try {
          const stored = await browser.storage.local.get(['byokConfig', 'serperApiKey']) as {
            byokConfig?: BYOKConfig;
            serperApiKey?: string;
          };
          if (stored.byokConfig) {
            setBYOKProvider(stored.byokConfig.provider || 'openai');
            setBYOKKey(stored.byokConfig.apiKey || '');
            setBYOKModel(stored.byokConfig.model || '');
          }
          if (stored.serperApiKey) {
            setSerperKey(stored.serperApiKey);
          }
        } catch (err) {
          console.warn('[Popup] Could not load config:', err);
        }

        // The last detection failure, recorded by the background worker
        try {
          const stored = (await browser.storage.session.get('lastDetectionProblem')) as {
            lastDetectionProblem?: DetectionProblem & { at?: number };
          };
          const recorded = stored.lastDetectionProblem;
          if (recorded && Date.now() - (recorded.at ?? 0) < PROBLEM_MAX_AGE_MS) {
            setLastProblem(recorded);
          }
        } catch {
          // No session storage: the page itself still shows the problem
        }
      } finally {
        setLoading(false);
      }
    }
    load();

    // The background finishes "add site" after a permission prompt, and
    // other windows can change the list too: keep this one in step.
    const onStorageChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'sync' && 'sites' in changes) getSites().then(setSites).catch(() => {});
    };
    browser.storage.onChanged.addListener(onStorageChanged);
    return () => browser.storage.onChanged.removeListener(onStorageChanged);
  }, []);

  // ─── Provider actions ──────────────────────────────────

  const handleSetProvider = async (providerId: string) => {
    const result = await browser.runtime.sendMessage({
      type: 'SET_PROVIDER',
      providerId,
    });
    if (result?.active) {
      setActiveProvider(result.active);
      setStatusCheckFailed(false);
    }
    setLastProblem(null); // about the previous provider
  };

  const handleSaveBYOK = async () => {
    const config: BYOKConfig = {
      provider: byokProvider,
      apiKey: byokKey.trim(),
      model: byokModel.trim() || undefined,
    };

    const result = await browser.runtime.sendMessage({
      type: 'SAVE_BYOK_CONFIG',
      config,
    });

    if (result?.active) {
      setActiveProvider(result.active);
    }

    await loadProviderStatus();

    setLastProblem(null); // about the previous key or model
    setBYOKSaved(true);
    setTimeout(() => setBYOKSaved(false), 2000);
  };

  const handleDownloadChromeAI = async () => {
    setChromeAIDownloading(true);
    try {
      const result = await browser.runtime.sendMessage({
        type: 'TRIGGER_CHROME_AI_DOWNLOAD',
      }) as { status: ProviderStatus; active: string | null };

      if (result?.active) {
        setActiveProvider(result.active);
        setStatusCheckFailed(false);
      }
      if (result?.status) {
        setStatuses((prev) => ({ ...prev, 'chrome-ai': result.status }));
      }
    } catch (err) {
      console.error('[Popup] Chrome AI download failed:', err);
    } finally {
      setChromeAIDownloading(false);
    }
  };

  const handleSaveSerper = async () => {
    await browser.storage.local.set({ serperApiKey: serperKey.trim() });
    setSerperSaved(true);
    setTimeout(() => setSerperSaved(false), 2000);
  };

  // ─── Site actions ──────────────────────────────────────

  // Pages follow the site list in storage on their own (see
  // entrypoints/content.tsx), so nothing here has to message any tab.

  const handleToggleSite = async (hostname: string) => {
    const updated = await toggleSite(hostname);
    setSites(updated);
  };

  /** Hostnames covered by the manifest's default host permissions */
  const isDefaultSite = (hostname: string) =>
    hostname === 'reddit.com' ||
    hostname.endsWith('.reddit.com') ||
    hostname === 'news.ycombinator.com' ||
    hostname === 'producthunt.com' ||
    hostname.endsWith('.producthunt.com');

  /**
   * Add a site and switch it on. Returns false if the user declined access.
   *
   * For a non-default site Chrome shows a one-time permission prompt, and
   * that prompt can close this popup before the code after it runs. So the
   * request is recorded first, and the background worker saves the site and
   * registers its script when Chrome reports the grant
   * (utils/site-activation.ts). If the popup survives, it asks the
   * background for the same thing; doing it twice is harmless.
   */
  const addAndEnableSite = async (hostname: string): Promise<boolean> => {
    if (isDefaultSite(hostname)) {
      setSites(await addSite(hostname));
      return true;
    }

    // Not awaited: the prompt must open inside this click
    const recorded = markSitePending(hostname).catch(() => {});
    const granted = await requestSiteAccess(hostname);
    await recorded;
    if (!granted) {
      await clearSitePending(hostname);
      return false;
    }

    await browser.runtime.sendMessage({ type: 'FINISH_ADD_SITE', hostname });
    setSites(await getSites());
    return true;
  };

  const handleAddSite = async () => {
    if (!newSite.trim()) return;

    let hostname = newSite.trim().toLowerCase();
    hostname = hostname.replace(/^https?:\/\//, '');
    hostname = hostname.split('/')[0];

    if (await addAndEnableSite(hostname)) setNewSite('');
  };

  const handleAddCurrentSite = async () => {
    if (!currentHostname) return;
    await addAndEnableSite(currentHostname);
  };

  const handleRemoveSite = async (hostname: string) => {
    const updated = await removeSite(hostname);
    setSites(updated);
    if (!isDefaultSite(hostname)) {
      await unregisterSiteScript(hostname);
      await releaseSiteAccess(hostname);
    }
  };

  const isCurrentSiteAdded = currentHostname
    ? sites.some(s => s.hostname === currentHostname)
    : false;

  // ─── Status helpers ────────────────────────────────────

  const getStatusLabel = (providerId: string) => {
    if (activeProvider === providerId) return 'In use';
    const s = statuses[providerId];
    if (!s) return 'Unknown';
    if (s.status === 'ready') return 'Available';
    if (s.status === 'downloadable') return 'Not downloaded';
    if (s.status === 'downloading') return 'Downloading…';
    if (s.status === 'not_configured') return 'Not configured';
    if (s.status === 'not_available') return 'Not available';
    if (s.status === 'error') return 'Error';
    return s.status;
  };

  const openWelcome = () => {
    browser.runtime.sendMessage({ type: 'OPEN_WELCOME' }).catch(() => {});
    window.close();
  };

  /** The one thing worth knowing first: is it working on this page? */
  const getPageStatus = (): {
    title: string;
    detail: string;
    topPick?: string;
    needsSetup?: boolean;
    canRetry?: boolean;
  } => {
    if (statusCheckFailed) {
      return {
        title: "Couldn't check the AI",
        detail: 'Product Detector could not tell whether the AI is ready.',
        canRetry: true,
      };
    }
    if (!activeProvider) {
      return {
        title: 'Not set up yet',
        detail: "The AI that reads comments isn't ready yet.",
        needsSetup: true,
      };
    }
    if (lastProblem && lastProblem.code !== 'no_provider') {
      return {
        title: "Couldn't read comments",
        detail: describeProblem(lastProblem),
      };
    }
    const site = currentHostname ? sites.find((s) => s.hostname === currentHostname) : undefined;
    if (!site?.enabled) {
      return {
        title: 'Not active on this site',
        detail: currentHostname
          ? 'Add or switch on this site below to find products here.'
          : 'Open a Reddit or Hacker News thread to use it.',
      };
    }
    if (!pageSummary) {
      return {
        title: 'Active on this site',
        detail: "Reload the page if you don't see anything underlined.",
      };
    }
    const comments = `${pageSummary.commentsRead} comment${pageSummary.commentsRead === 1 ? '' : 's'}`;
    if (pageSummary.productCount === 0) {
      return {
        title: 'Reading this page',
        detail:
          pageSummary.commentsRead > 0
            ? `No products in the ${comments} read so far.`
            : 'Scroll through the comments to start.',
      };
    }
    return {
      title: `${pageSummary.productCount} product${pageSummary.productCount === 1 ? '' : 's'} found here`,
      topPick: pageSummary.topPick ?? undefined,
      detail: `From ${comments} read so far.`,
    };
  };

  if (loading) {
    return <div className="popup" aria-busy="true" />;
  }

  const status = getPageStatus();
  const chromeAI = statuses['chrome-ai'];

  return (
    <div className="popup">
      <header className="head">
        <p className="brand">
          <img src="/assets/icons/icon-48.png" alt="" width={16} height={16} />
          Product Detector
        </p>
        {/* What is happening on the page in this tab */}
        <div role="status">
          <h1>{status.title}</h1>
          {status.topPick && (
            <p className="top-pick">
              Top pick: <strong>{status.topPick}</strong>
            </p>
          )}
          <p className="head-detail">{status.detail}</p>
        </div>
        {status.needsSetup && (
          <button type="button" className="button" onClick={openWelcome}>
            Finish setup
          </button>
        )}
        {status.canRetry && (
          <button
            type="button"
            className="button"
            onClick={handleRetryStatus}
            disabled={checkingStatus}
          >
            {checkingStatus ? 'Checking…' : 'Try again'}
          </button>
        )}
        {!status.needsSetup && !status.canRetry && currentHostname && !isCurrentSiteAdded && (
          <button type="button" className="button" onClick={handleAddCurrentSite}>
            Add {currentHostname}
          </button>
        )}
      </header>

      <section className="sites">
        <h2>Sites</h2>
        <ul>
          {sites.map((site) => (
            <li key={site.hostname}>
              <label>
                <input
                  type="checkbox"
                  role="switch"
                  className="switch"
                  checked={site.enabled}
                  onChange={() => handleToggleSite(site.hostname)}
                />
                <span className="site-name">{site.name}</span>
                {site.name !== site.hostname && (
                  <span className="site-hostname">{site.hostname}</span>
                )}
              </label>
              <button
                type="button"
                className="remove"
                onClick={() => handleRemoveSite(site.hostname)}
                aria-label={`Remove ${site.name}`}
                title="Remove site"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
        <div className="field-row">
          <input
            type="text"
            value={newSite}
            onChange={(e) => setNewSite(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleAddSite()}
            placeholder="forum.example.com"
            aria-label="Add a site"
          />
          <button
            type="button"
            className="button button-small"
            onClick={handleAddSite}
            disabled={!newSite.trim()}
          >
            Add
          </button>
        </div>
      </section>

      <details className="panel">
        <summary>
          AI
          <span className="panel-value">
            {activeProvider === 'chrome-ai'
              ? "Chrome's built-in"
              : activeProvider === 'byok'
                ? 'Your API key'
                : statusCheckFailed
                  ? 'Unknown'
                  : 'Not set up'}
          </span>
        </summary>

        <label className="choice">
          <input
            type="radio"
            name="provider"
            checked={activeProvider === 'chrome-ai'}
            disabled={!chromeAI?.available}
            onChange={() => handleSetProvider('chrome-ai')}
          />
          <span className="choice-name">Chrome's built-in</span>
          <span className="choice-state">{getStatusLabel('chrome-ai')}</span>
        </label>
        <p className="note">{chromeAI?.message || 'Free, and runs on your computer.'}</p>
        {chromeAI?.status === 'downloadable' && (
          <button
            type="button"
            className="button button-small"
            onClick={handleDownloadChromeAI}
            disabled={chromeAIDownloading}
          >
            {chromeAIDownloading ? 'Starting download…' : 'Download (free)'}
          </button>
        )}
        {chromeAI?.status === 'downloading' && (
          <div className="progress" role="progressbar" aria-label="Downloading Chrome's AI">
            <div />
          </div>
        )}

        <label className="choice">
          <input
            type="radio"
            name="provider"
            checked={activeProvider === 'byok'}
            disabled={!statuses['byok']?.available}
            onChange={() => handleSetProvider('byok')}
          />
          <span className="choice-name">Your API key</span>
          <span className="choice-state">{getStatusLabel('byok')}</span>
        </label>
        <div className="key-form">
          <select
            value={byokProvider}
            onChange={(e) => setBYOKProvider(e.target.value as BYOKConfig['provider'])}
            aria-label="AI provider"
          >
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="google">Google</option>
          </select>
          <input
            type="password"
            value={byokKey}
            onChange={(e) => setBYOKKey(e.target.value)}
            placeholder="API key"
            aria-label="API key"
            autoComplete="off"
          />
          <input
            type="text"
            value={byokModel}
            onChange={(e) => setBYOKModel(e.target.value)}
            placeholder={`Model: ${DEFAULT_MODELS[byokProvider]}`}
            aria-label="Model name (optional)"
          />
          <p className="key-notice">
            With your own key, the text of comments on sites you've switched on is sent to{' '}
            {VENDOR_NAMES[byokProvider]}, which bills you directly.
          </p>
          <button
            type="button"
            className="button button-small"
            onClick={handleSaveBYOK}
            disabled={!byokKey.trim()}
          >
            {byokSaved ? 'Saved' : 'Save'}
          </button>
        </div>
      </details>

      <details className="panel">
        <summary>
          Product pictures
          <span className="panel-value">{serperKey.trim() ? 'On' : 'Off'}</span>
        </summary>
        <p className="note">
          Needs a key from serper.dev, an image search service. The product's name, category and
          forum topic are sent to it.
        </p>
        <div className="field-row">
          <input
            type="password"
            value={serperKey}
            onChange={(e) => setSerperKey(e.target.value)}
            placeholder="Serper API key"
            aria-label="Serper API key"
            autoComplete="off"
          />
          <button
            type="button"
            className="button button-small"
            onClick={handleSaveSerper}
            disabled={!serperKey.trim()}
          >
            {serperSaved ? 'Saved' : 'Save'}
          </button>
        </div>
      </details>

      <footer className="foot">
        <p className="legend" aria-label="What the underlines mean">
          <span className="key-positive">recommended</span>
          <span className="key-negative">warned against</span>
          <span className="key-neutral">mentioned</span>
        </p>
        <p className="foot-links">
          <button type="button" className="link-button" onClick={openWelcome}>
            Setup and privacy
          </button>
          {BUY_ME_A_COFFEE_URL && (
            <a href={BUY_ME_A_COFFEE_URL} target="_blank" rel="noopener noreferrer">
              Buy me a coffee
            </a>
          )}
        </p>
      </footer>
    </div>
  );
}
