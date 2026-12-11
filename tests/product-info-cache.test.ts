import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheImage, getCachedImage, removeLegacyPageCache } from '@/utils/product-info-cache';

const DAY_MS = 24 * 60 * 60 * 1000;

let extensionStorage: Record<string, unknown>;
let pageStorage: Map<string, string>;

beforeEach(() => {
  vi.useFakeTimers();
  extensionStorage = {};
  pageStorage = new Map();
  vi.stubGlobal('browser', {
    storage: {
      local: {
        get: async (key: string) => (key in extensionStorage ? { [key]: extensionStorage[key] } : {}),
        set: async (items: Record<string, unknown>) => void Object.assign(extensionStorage, items),
      },
    },
  });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => pageStorage.get(key) ?? null,
    setItem: (key: string, value: string) => void pageStorage.set(key, value),
    removeItem: (key: string) => void pageStorage.delete(key),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('product picture cache', () => {
  it('returns a saved picture, ignoring case', async () => {
    await cacheImage('Sony WH-1000XM5', 'Headphones', 'https://img/1');
    expect(await getCachedImage('sony wh-1000xm5', 'headphones')).toBe('https://img/1');
  });

  it('keeps the same name in different categories apart', async () => {
    await cacheImage('Kindle', 'e-reader', 'https://img/1');
    expect(await getCachedImage('Kindle', 'app')).toBeNull();
  });

  it('never writes to the website storage', async () => {
    await cacheImage('Kindle', undefined, 'https://img/1');
    expect(pageStorage.size).toBe(0);
  });

  it('forgets pictures after 7 days, and drops them on the next save', async () => {
    await cacheImage('Old', undefined, 'https://img/old');
    vi.advanceTimersByTime(8 * DAY_MS);
    expect(await getCachedImage('Old')).toBeNull();
    await cacheImage('New', undefined, 'https://img/new');
    expect(JSON.stringify(extensionStorage)).not.toContain('img/old');
  });

  it('keeps the newest 500', async () => {
    for (let i = 0; i <= 500; i++) {
      await cacheImage(`p${i}`, undefined, `https://img/${i}`);
      vi.advanceTimersByTime(1);
    }
    expect(await getCachedImage('p0')).toBeNull();
    expect(await getCachedImage('p1')).toBe('https://img/1');
    expect(await getCachedImage('p500')).toBe('https://img/500');
  });
});

describe('removeLegacyPageCache', () => {
  it('deletes only our old entry from the website storage', () => {
    pageStorage.set('pd_product_info_cache', '{}');
    pageStorage.set('site-setting', 'keep');
    removeLegacyPageCache();
    expect([...pageStorage.keys()]).toEqual(['site-setting']);
  });

  it('does not throw when the site blocks storage', () => {
    vi.stubGlobal('localStorage', {
      removeItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => removeLegacyPageCache()).not.toThrow();
  });
});
