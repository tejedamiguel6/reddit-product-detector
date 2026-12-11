import { describe, expect, it } from 'vitest';
import {
  bestMention,
  buildThreadProducts,
  extractQuote,
  findThreadProduct,
  formatSummary,
  topPick,
  verdictOf,
  type CommentDetection,
  type ThreadProduct,
} from '@/utils/thread-products';
import type { Sentiment } from '@/utils/providers/types';

/** Stand-in for a comment element: only its identity matters here */
const comment = (): Element => ({}) as Element;

const d = (
  name: string,
  sentiment: Sentiment = 'neutral',
  extra: Partial<CommentDetection> = {}
): CommentDetection => ({ name, sentiment, quote: `About ${name}.`, ...extra });

const thread = (...comments: CommentDetection[][]) =>
  buildThreadProducts(comments.map((detections) => ({ element: comment(), detections })));

const tally = (positive: number, negative: number, neutral = 0): ThreadProduct => ({
  key: 'x',
  name: 'X',
  mentions: [
    ...Array.from({ length: positive }, () => ({ sentiment: 'positive' as const, quote: 'p', element: comment() })),
    ...Array.from({ length: negative }, () => ({ sentiment: 'negative' as const, quote: 'n', element: comment() })),
    ...Array.from({ length: neutral }, () => ({ sentiment: 'neutral' as const, quote: 'u', element: comment() })),
  ],
  positive,
  negative,
  neutral,
});

describe('buildThreadProducts', () => {
  it('counts each comment once per product, however often it repeats the name', () => {
    const [p] = thread([d('Kindle Paperwhite', 'positive'), d('Kindle Paperwhite', 'negative')]);
    expect(p.mentions).toHaveLength(1);
    expect(p.positive).toBe(1);
    expect(p.negative).toBe(0);
  });

  it('tallies sentiment across comments', () => {
    const [p] = thread(
      [d('Kindle Paperwhite', 'positive')],
      [d('Kindle Paperwhite', 'positive')],
      [d('Kindle Paperwhite', 'negative')],
      [d('Kindle Paperwhite')]
    );
    expect([p.positive, p.negative, p.neutral]).toEqual([2, 1, 1]);
    expect(p.mentions).toHaveLength(4);
  });

  it('treats case, punctuation and hyphens as the same product', () => {
    const products = thread([d('Sony WH-1000XM5')], [d('sony wh1000xm5')], [d('SONY WH-1000XM5!')]);
    expect(products).toHaveLength(1);
    expect(products[0].mentions).toHaveLength(3);
  });

  it('merges a brandless spelling into the full name and shows the full name', () => {
    const products = thread([d('WH-1000XM5', 'positive')], [d('Sony WH-1000XM5', 'positive')]);
    expect(products).toHaveLength(1);
    expect(products[0].name).toBe('Sony WH-1000XM5');
    expect(products[0].positive).toBe(2);
  });

  it('merges a multi-word brandless spelling', () => {
    const products = thread([d('AirPods Pro')], [d('Apple AirPods Pro')]);
    expect(products).toHaveLength(1);
    expect(products[0].name).toBe('Apple AirPods Pro');
  });

  it('does not merge a product into a longer, different model', () => {
    const products = thread([d('iPhone 15')], [d('iPhone 15 Pro')]);
    expect(products.map((p) => p.name).sort()).toEqual(['iPhone 15', 'iPhone 15 Pro']);
  });

  it('does not merge on a short generic last word', () => {
    const products = thread([d('Pro')], [d('AirPods Pro')], [d('Max')], [d('AirPods Max')]);
    expect(products).toHaveLength(4);
  });

  it('ranks by mentions, then by net recommendations, then by name', () => {
    const products = thread(
      [d('Alpha One', 'negative'), d('Bravo Two', 'positive'), d('Charlie Three')],
      [d('Alpha One', 'negative'), d('Bravo Two', 'positive'), d('Charlie Three')],
      [d('Delta Four', 'positive')],
      [d('Echo Five', 'positive')]
    );
    expect(products.map((p) => p.name)).toEqual([
      'Bravo Two', // 2 mentions, net +2
      'Charlie Three', // 2 mentions, net 0
      'Alpha One', // 2 mentions, net -2
      'Delta Four', // 1 mention, then alphabetical
      'Echo Five',
    ]);
  });

  it('takes the category from whichever comment has one', () => {
    const [p] = thread([d('Kindle Paperwhite')], [d('Kindle Paperwhite', 'neutral', { category: 'e-reader' })]);
    expect(p.category).toBe('e-reader');
  });

  it('works for products that never get a category', () => {
    const [p] = thread([d('Kindle Paperwhite', 'positive')]);
    expect(p.category).toBeUndefined();
    expect(p.name).toBe('Kindle Paperwhite');
  });

  it('keeps the comment element and quote with each mention', () => {
    const element = comment();
    const [p] = buildThreadProducts([{ element, detections: [d('Kindle Paperwhite', 'positive')] }]);
    expect(p.mentions[0]).toEqual({ sentiment: 'positive', quote: 'About Kindle Paperwhite.', element });
  });

  it('returns nothing for a thread with no detections', () => {
    expect(thread([], [])).toEqual([]);
  });
});

describe('findThreadProduct', () => {
  const products = thread([d('Sony WH-1000XM5')], [d('Kindle Paperwhite')]);

  it('finds a product by its name, whatever the case', () => {
    expect(findThreadProduct(products, 'kindle paperwhite')?.name).toBe('Kindle Paperwhite');
  });

  it('finds the full product from a brandless spelling', () => {
    expect(findThreadProduct(products, 'WH-1000XM5')?.name).toBe('Sony WH-1000XM5');
  });

  it('returns null for a product the thread does not have', () => {
    expect(findThreadProduct(products, 'Bose QC45')).toBeNull();
  });
});

describe('verdictOf', () => {
  it.each([
    [0, 0, 3, 'mentioned'],
    [3, 0, 0, 'recommended'],
    [3, 1, 0, 'recommended'], // minority is a quarter
    [2, 1, 0, 'divisive'], // minority is a third
    [1, 1, 5, 'divisive'],
    [0, 2, 0, 'warned'],
    [1, 3, 0, 'warned'],
  ] as const)('%i for, %i against, %i neutral is "%s"', (positive, negative, neutral, expected) => {
    expect(verdictOf(tally(positive, negative, neutral))).toBe(expected);
  });
});

describe('topPick', () => {
  it('needs at least two recommendations', () => {
    expect(topPick(thread([d('Kindle Paperwhite', 'positive')]))).toBeNull();
  });

  it('picks the product with the clearest net recommendation', () => {
    const products = thread(
      [d('Alpha One', 'positive'), d('Bravo Two', 'positive')],
      [d('Alpha One', 'positive'), d('Bravo Two', 'positive')],
      [d('Alpha One', 'positive')]
    );
    expect(topPick(products)?.name).toBe('Alpha One');
  });

  it('never picks a divisive or warned-against product', () => {
    const products = thread(
      [d('Alpha One', 'positive')],
      [d('Alpha One', 'positive')],
      [d('Alpha One', 'negative')],
      [d('Alpha One', 'negative')]
    );
    expect(topPick(products)).toBeNull();
  });
});

describe('bestMention', () => {
  const mention = (sentiment: Sentiment, quote: string) => ({ sentiment, quote, element: comment() });
  const GOOD_LENGTH = 'This one has lasted me five years of daily commuting without a fault.';

  it('returns null without mentions', () => {
    expect(bestMention({ ...tally(0, 0), mentions: [] })).toBeNull();
  });

  it('prefers a mention that agrees with the verdict', () => {
    const p: ThreadProduct = {
      ...tally(2, 0, 1),
      mentions: [mention('neutral', GOOD_LENGTH), mention('positive', 'Love it.'), mention('positive', 'Great.')],
    };
    expect(bestMention(p)?.sentiment).toBe('positive');
  });

  it('prefers a substantial sentence over a one-liner', () => {
    const p: ThreadProduct = {
      ...tally(2, 0),
      mentions: [mention('positive', 'Yes.'), mention('positive', GOOD_LENGTH)],
    };
    expect(bestMention(p)?.quote).toBe(GOOD_LENGTH);
  });

  it('for a divisive product, prefers a comment with an opinion', () => {
    const p: ThreadProduct = {
      ...tally(1, 1, 1),
      mentions: [mention('neutral', GOOD_LENGTH), mention('negative', GOOD_LENGTH), mention('positive', GOOD_LENGTH)],
    };
    expect(bestMention(p)?.sentiment).toBe('negative');
  });
});

describe('extractQuote', () => {
  const quoteOf = (text: string, name: string) => {
    const start = text.indexOf(name);
    return extractQuote(text, start, start + name.length);
  };

  it('returns the sentence that names the product', () => {
    const text = 'I tried a few. I love the Sony WH-1000XM5 a lot! Would buy again.';
    expect(quoteOf(text, 'Sony WH-1000XM5')).toBe('I love the Sony WH-1000XM5 a lot!');
  });

  it('stops at line breaks and collapses whitespace', () => {
    const text = 'Line one\nThe   Kindle Paperwhite is\tgreat\nLine three';
    expect(quoteOf(text, 'Kindle Paperwhite')).toBe('The Kindle Paperwhite is great');
  });

  it('handles a product at the very start and end of the text', () => {
    expect(quoteOf('Kindle Paperwhite', 'Kindle Paperwhite')).toBe('Kindle Paperwhite');
  });

  it('trims a very long sentence to a window around the name', () => {
    const text = `${'word '.repeat(60)}Kindle Paperwhite ${'more '.repeat(60)}`;
    const quote = quoteOf(text, 'Kindle Paperwhite');
    expect(quote).toContain('Kindle Paperwhite');
    expect(quote.startsWith('…')).toBe(true);
    expect(quote.endsWith('…')).toBe(true);
    expect(quote.length).toBeLessThanOrEqual(182);
  });
});

describe('formatSummary', () => {
  it('leads with the top pick and lists the rest with their verdicts', () => {
    const products = thread(
      [d('Alpha One', 'positive'), d('Bravo Two', 'negative')],
      [d('Alpha One', 'positive')],
      [d('Charlie Three')]
    );
    const text = formatSummary(products, 3, '  Best e-readers?  ', 'https://example.com/t/1');

    expect(text.split('\n').slice(0, 2)).toEqual([
      'What this thread recommends: Best e-readers?',
      'https://example.com/t/1',
    ]);
    expect(text).toContain('Top pick: Alpha One (recommended in 2 of 2 comments that mention it)');
    expect(text).toContain('  "About Alpha One."');
    expect(text).toContain('- Bravo Two: warned against (1 against)');
    expect(text).toContain('- Charlie Three: mentioned (1 neutral)');
    expect(text).not.toContain('- Alpha One'); // not listed twice
    expect(text.endsWith('Based on 3 comments, summarised by Product Detector.')).toBe(true);
  });

  it('has no top pick line without a consensus, and says "1 comment"', () => {
    const text = formatSummary(thread([d('Alpha One', 'positive')]), 1, 'T', 'https://example.com');
    expect(text).not.toContain('Top pick');
    expect(text).toContain('- Alpha One: recommended (1 for)');
    expect(text.endsWith('Based on 1 comment, summarised by Product Detector.')).toBe(true);
  });
});
