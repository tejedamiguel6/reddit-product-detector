import { describe, expect, it } from 'vitest';
import { hostnamesFromOrigins, isPendingFresh } from '@/utils/site-activation';
import { originPattern } from '@/utils/dynamic-sites';

describe('hostnamesFromOrigins', () => {
  it('reads the hostname out of the pattern the popup requests', () => {
    expect(hostnamesFromOrigins([originPattern('forum.example.com')])).toEqual(['forum.example.com']);
  });

  it('accepts scheme-specific patterns and removes duplicates', () => {
    expect(
      hostnamesFromOrigins(['https://forum.example.com/*', 'http://forum.example.com/*', '*://Other.Example/*'])
    ).toEqual(['forum.example.com', 'other.example']);
  });

  it('skips patterns that cover more than one site', () => {
    expect(hostnamesFromOrigins(['<all_urls>', '*://*/*', '*://*.example.com/*', 'https://*/*'])).toEqual([]);
  });

  it('skips patterns that are not whole-site patterns', () => {
    expect(hostnamesFromOrigins(['https://example.com/forum/*', 'file:///*', ''])).toEqual([]);
  });
});

describe('isPendingFresh', () => {
  const now = 1_800_000_000_000;

  it('accepts a request recorded moments ago', () => {
    expect(isPendingFresh(now - 5_000, now)).toBe(true);
  });

  it('rejects a request older than ten minutes', () => {
    expect(isPendingFresh(now - 11 * 60 * 1000, now)).toBe(false);
  });

  it('rejects a missing or malformed record', () => {
    expect(isPendingFresh(undefined, now)).toBe(false);
    expect(isPendingFresh('yesterday', now)).toBe(false);
    expect(isPendingFresh(now + 60_000, now)).toBe(false);
  });
});
