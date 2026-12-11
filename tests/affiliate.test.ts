import { describe, expect, it } from 'vitest';
import {
  AMAZON_AFFILIATE_TAG,
  affiliateEnabled,
  buildSearchLinks,
  isPhysicalProduct,
} from '@/utils/affiliate';

describe('isPhysicalProduct', () => {
  it('assumes physical when the category is unknown', () => {
    expect(isPhysicalProduct(undefined)).toBe(true);
    expect(isPhysicalProduct('')).toBe(true);
  });

  it.each(['headphones', 'mechanical keyboard', 'e-reader', 'pen case', 'laptop'])(
    'treats "%s" as physical',
    (category) => {
      expect(isPhysicalProduct(category)).toBe(true);
    }
  );

  it.each([
    'software',
    'note-taking app',
    'apps',
    'mobile application',
    'SaaS',
    'streaming service',
    'website',
    'web app',
    'AI tool',
    'browser extension',
    'API',
    'operating system',
    'JavaScript framework',
    'subscription',
  ])('treats "%s" as not physical', (category) => {
    expect(isPhysicalProduct(category)).toBe(false);
  });

  it('matches whole words only', () => {
    expect(isPhysicalProduct('apparel')).toBe(true); // not "app"
    expect(isPhysicalProduct('kitchen appliance')).toBe(true); // not "app"
    expect(isPhysicalProduct('rapid charger')).toBe(true); // not "api"
    expect(isPhysicalProduct('platformer game controller')).toBe(true); // not "platform"
  });

  it('ignores case', () => {
    expect(isPhysicalProduct('Software')).toBe(false);
    expect(isPhysicalProduct('PLUGIN')).toBe(false);
  });
});

describe('shopping links', () => {
  // Amazon Associates does not allow affiliate links in browser extensions
  // (see the note in utils/affiliate.ts). This must stay empty.
  it('ships with no Amazon affiliate tag', () => {
    expect(AMAZON_AFFILIATE_TAG).toBe('');
    expect(affiliateEnabled()).toBe(false);
  });

  it('builds plain search links with the query encoded', () => {
    const links = buildSearchLinks('Sony WH-1000XM5 headphones & case');
    expect(links.amazon).toBe('https://www.amazon.com/s?k=Sony%20WH-1000XM5%20headphones%20%26%20case');
    expect(links.amazon).not.toContain('tag=');
    expect(links.google).toBe('https://www.google.com/search?q=Sony%20WH-1000XM5%20headphones%20%26%20case');
    expect(links.googleShopping).toContain('tbm=shop');
  });
});
