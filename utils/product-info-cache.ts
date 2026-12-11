/**
 * Cache of product pictures, so hovering the same name twice does not cost a
 * second image search.
 *
 * Kept in the extension's own storage. It must never go in localStorage: in a
 * content script that belongs to the website, so the site could read which
 * products someone looked at, and it would outlive the extension.
 */

interface CachedImage {
  image: string;
  cachedAt: number;
}

type CacheEntries = Record<string, CachedImage>;

const STORAGE_KEY = 'productImageCache';
/** Where earlier versions kept this, in the website's localStorage */
const LEGACY_PAGE_KEY = 'pd_product_info_cache';
const MAX_ENTRIES = 500;
const TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

async function readEntries(): Promise<CacheEntries> {
  const stored = (await browser.storage.local.get(STORAGE_KEY)) as {
    [STORAGE_KEY]?: CacheEntries;
  };
  return stored[STORAGE_KEY] ?? {};
}

function cacheKey(name: string, category?: string): string {
  // The category is part of the search, so it can change the picture
  return `${name.toLowerCase()}|${category?.toLowerCase() ?? ''}`;
}

/** The cached picture for a product, or null if there is none or it is too old */
export async function getCachedImage(name: string, category?: string): Promise<string | null> {
  const entry = (await readEntries())[cacheKey(name, category)];
  return entry && Date.now() - entry.cachedAt <= TTL_MS ? entry.image : null;
}

/** Remember a product's picture, dropping expired and then oldest entries */
export async function cacheImage(
  name: string,
  category: string | undefined,
  image: string
): Promise<void> {
  const now = Date.now();
  const entries = { ...(await readEntries()), [cacheKey(name, category)]: { image, cachedAt: now } };
  const kept = Object.entries(entries)
    .filter(([, entry]) => now - entry.cachedAt <= TTL_MS)
    .sort(([, a], [, b]) => b.cachedAt - a.cachedAt)
    .slice(0, MAX_ENTRIES);
  await browser.storage.local.set({ [STORAGE_KEY]: Object.fromEntries(kept) });
}

/** Delete what earlier versions left behind in this website's own storage */
export function removeLegacyPageCache(): void {
  try {
    localStorage.removeItem(LEGACY_PAGE_KEY);
  } catch {
    // The site blocks storage, so nothing was ever saved there
  }
}
