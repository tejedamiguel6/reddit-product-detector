import { useCallback, useEffect, useRef, useState } from 'react';
import { Demo } from './Demo';
import {
  getChromeAIAvailability,
  downloadChromeAI,
  type ChromeAIAvailability,
} from '@/utils/chrome-ai-setup';
import { affiliateEnabled, BUY_ME_A_COFFEE_URL, SUBSTACK_URL } from '@/utils/affiliate';

type KeyProvider = 'openai' | 'anthropic' | 'google';

const VENDOR_NAMES: Record<KeyProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
};

/** What the setup card should show */
type SetupState =
  | { kind: 'checking' }
  | { kind: 'ready'; via: 'chrome-ai' | 'byok' }
  | { kind: 'downloadable' }
  | { kind: 'downloading'; fraction: number | null }
  | { kind: 'unavailable' }
  | { kind: 'failed'; message: string };

async function askBackground<T>(message: object): Promise<T | null> {
  try {
    return (await browser.runtime.sendMessage(message)) as T;
  } catch {
    return null; // service worker still waking up
  }
}

export function App() {
  const [setup, setSetup] = useState<SetupState>({ kind: 'checking' });
  const [keyProvider, setKeyProvider] = useState<KeyProvider>('openai');
  const [apiKey, setApiKey] = useState('');
  const [keySaved, setKeySaved] = useState(false);
  const downloadingRef = useRef(false);

  /** Work out where setup stands, from the page's view and the background's */
  const refresh = useCallback(async () => {
    if (downloadingRef.current) return;

    const availability: ChromeAIAvailability = await getChromeAIAvailability();
    // Ask the background to re-check too: it is the one that runs detection
    const result = await askBackground<{ active: string | null }>({ type: 'REFRESH_PROVIDERS' });
    const active = result?.active ?? null;

    if (active === 'chrome-ai' || active === 'byok') {
      setSetup({ kind: 'ready', via: active });
    } else if (availability === 'available') {
      setSetup({
        kind: 'failed',
        message:
          "Chrome's AI is downloaded, but the extension could not start it. Restarting Chrome usually fixes this.",
      });
    } else if (availability === 'downloadable') {
      setSetup({ kind: 'downloadable' });
    } else if (availability === 'downloading') {
      setSetup({ kind: 'downloading', fraction: null });
    } else {
      setSetup({ kind: 'unavailable' });
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // While Chrome downloads in the background (started elsewhere), keep checking
  useEffect(() => {
    if (setup.kind !== 'downloading' || downloadingRef.current) return;
    const timer = window.setInterval(refresh, 4000);
    return () => window.clearInterval(timer);
  }, [setup.kind, refresh]);

  const handleDownload = async () => {
    downloadingRef.current = true;
    setSetup({ kind: 'downloading', fraction: 0 });
    try {
      await downloadChromeAI((fraction) => setSetup({ kind: 'downloading', fraction }));
      downloadingRef.current = false;
      await refresh();
    } catch (error) {
      downloadingRef.current = false;
      setSetup({
        kind: 'failed',
        message: `The download did not start: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  const handleSaveKey = async () => {
    const result = await askBackground<{ active: string | null }>({
      type: 'SAVE_BYOK_CONFIG',
      config: { provider: keyProvider, apiKey: apiKey.trim() },
    });
    setKeySaved(true);
    setApiKey('');
    if (result?.active === 'byok') {
      setSetup({ kind: 'ready', via: 'byok' });
    } else {
      await refresh();
    }
  };

  return (
    <main>
      <div className="hero">
        <div className="wrap">
          <p className="brand">
            <img src="/assets/icons/icon-48.png" alt="" width={24} height={24} />
            Product Detector
          </p>
          <header className="intro">
            <div>
              <h1>See what a thread actually recommends</h1>
              <p className="lede">
                It reads the comments on Reddit, Hacker News and Product Hunt, so you get the
                verdict without the scrolling.
              </p>
            </div>
            <div className="setup">
              <Setup setup={setup} onDownload={handleDownload} onRetry={refresh} />
              <details className="own-key">
                <summary>Use your own API key</summary>
                <div className="key-form">
                  <select
                    value={keyProvider}
                    onChange={(e) => setKeyProvider(e.target.value as KeyProvider)}
                    aria-label="AI provider"
                  >
                    <option value="openai">OpenAI</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="google">Google</option>
                  </select>
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setKeySaved(false);
                    }}
                    placeholder="Paste your API key"
                    aria-label="API key"
                    autoComplete="off"
                  />
                  <p className="key-notice">
                    With your own key, the text of comments on sites you've switched on is sent to{' '}
                    {VENDOR_NAMES[keyProvider]}, which bills you directly.
                  </p>
                  <button className="button" onClick={handleSaveKey} disabled={!apiKey.trim()}>
                    Save key
                  </button>
                </div>
                <p className="setup-note" role="status">
                  {keySaved
                    ? 'Key saved. Change it any time from the toolbar icon.'
                    : 'The key is stored only in this browser.'}
                </p>
              </details>
            </div>
          </header>
          <Demo />
        </div>
      </div>

      <div className="wrap details">
        <section>
          <h2>What leaves your browser</h2>
          <dl className="leaves">
            <div>
              <dt>Chrome's built-in AI</dt>
              <dd>
                <strong>Nothing.</strong> It runs on your computer.
              </dd>
            </div>
            <div>
              <dt>Your own API key</dt>
              <dd>Comment text, sent straight to the provider you pick.</dd>
            </div>
            <div>
              <dt>Product pictures, off by default</dt>
              <dd>Product name, category and forum topic, sent to the image search.</dd>
            </div>
          </dl>
          <p className="muted">
            No account, analytics or tracking. It only runs on the three sites above and any you
            add.
          </p>
        </section>

        <section>
          <h2>Free to use</h2>
          <p>
            {affiliateEnabled()
              ? 'Amazon links carry an affiliate tag, labelled wherever it appears.'
              : 'No ads and no affiliate links.'}{' '}
            If it saves you a bad purchase, you can chip in.
          </p>
          {(BUY_ME_A_COFFEE_URL || SUBSTACK_URL) && (
            <p className="support-links">
              {BUY_ME_A_COFFEE_URL && (
                <a href={BUY_ME_A_COFFEE_URL} target="_blank" rel="noopener noreferrer">
                  Buy me a coffee
                </a>
              )}
              {SUBSTACK_URL && (
                <a href={SUBSTACK_URL} target="_blank" rel="noopener noreferrer">
                  Read how it was built
                </a>
              )}
            </p>
          )}
        </section>
      </div>
    </main>
  );
}

function Setup({
  setup,
  onDownload,
  onRetry,
}: {
  setup: SetupState;
  onDownload: () => void;
  onRetry: () => void;
}) {
  switch (setup.kind) {
    case 'checking':
      return <p className="setup-title">Checking your browser…</p>;

    case 'ready':
      return (
        <>
          <p className="setup-title">You're set. Try it on a real thread.</p>
          <div className="setup-actions">
            <a className="button" href="https://www.reddit.com/r/BuyItForLife/top/?t=month">
              Open Reddit
            </a>
            <a className="button button-quiet" href="https://news.ycombinator.com/">
              Hacker News
            </a>
          </div>
          <p className="setup-note">
            {setup.via === 'chrome-ai'
              ? "Using Chrome's built-in AI, on your computer."
              : 'Using your API key.'}
          </p>
        </>
      );

    case 'downloadable':
      return (
        <>
          <button className="button" onClick={onDownload}>
            Download Chrome's AI
          </button>
          <p className="setup-note">
            Free, private and only needed once. Chrome needs about 22 GB of free disk space.
          </p>
        </>
      );

    case 'downloading': {
      const percent = setup.fraction === null ? null : Math.round(setup.fraction * 100);
      return (
        <>
          <p className="setup-title">
            Downloading Chrome's AI{percent === null ? '…' : `: ${percent}%`}
          </p>
          <div
            className={`progress ${percent === null ? 'progress-unknown' : ''}`}
            role="progressbar"
            aria-label="Download progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <div
              className="progress-fill"
              style={percent === null ? undefined : { width: `${percent}%` }}
            />
          </div>
          <p className="setup-note">
            You can close this tab. Product Detector starts on its own when it's done.
          </p>
        </>
      );
    }

    case 'failed':
      return (
        <>
          <p className="setup-title">Not ready yet</p>
          <p className="setup-note">{setup.message}</p>
          <button className="button" onClick={onRetry}>
            Check again
          </button>
        </>
      );

    case 'unavailable':
      return (
        <>
          <p className="setup-title">Chrome's built-in AI isn't available here</p>
          <p className="setup-note">
            It needs desktop Chrome 138 or later and enough memory and disk space. Your own API key
            works too.
          </p>
          <button className="button button-quiet" onClick={onRetry}>
            Check again
          </button>
        </>
      );
  }
}
