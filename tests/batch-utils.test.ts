import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chunk, extractJson, normalizeProducts, parseBatchResponse } from '@/utils/providers/batch-utils';

const SONY = { name: 'Sony WH-1000XM5', category: 'headphones', sentiment: 'positive' };

describe('normalizeProducts', () => {
  it('keeps a product that has no category', () => {
    expect(normalizeProducts([{ name: 'Kindle Paperwhite', sentiment: 'positive' }])).toEqual([
      { name: 'Kindle Paperwhite', sentiment: 'positive' },
    ]);
  });

  it('treats an empty or non-string category as missing, not as a reason to drop', () => {
    const out = normalizeProducts([
      { name: 'A One', category: '' },
      { name: 'B Two', category: 42 },
      { name: 'C Three', category: '   ' },
    ]);
    expect(out.map((p) => p.name)).toEqual(['A One', 'B Two', 'C Three']);
    expect(out.every((p) => p.category === undefined)).toBe(true);
  });

  it('trims names and categories', () => {
    expect(normalizeProducts([{ name: '  AirPods Pro ', category: ' earbuds ' }])).toEqual([
      { name: 'AirPods Pro', category: 'earbuds', sentiment: 'neutral' },
    ]);
  });

  it('defaults unknown sentiment to neutral', () => {
    expect(normalizeProducts([{ name: 'X', sentiment: 'ecstatic' }])[0].sentiment).toBe('neutral');
    expect(normalizeProducts([{ name: 'X' }])[0].sentiment).toBe('neutral');
  });

  it('drops entries without a usable name', () => {
    expect(
      normalizeProducts([null, 'text', {}, { name: '' }, { name: 7 }, { name: 'x'.repeat(201) }])
    ).toEqual([]);
  });

  it('returns an empty list for anything that is not an array', () => {
    expect(normalizeProducts(undefined)).toEqual([]);
    expect(normalizeProducts({ name: 'X' })).toEqual([]);
  });
});

describe('extractJson', () => {
  it('parses clean JSON', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('parses JSON inside a code fence', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('```\n[1,2]\n```')).toEqual([1, 2]);
  });

  it('parses JSON with text before and after it', () => {
    expect(extractJson('Here is the result:\n{"a":{"b":[1,2]}}\nHope that helps!')).toEqual({
      a: { b: [1, 2] },
    });
  });

  it('is not confused by braces inside strings', () => {
    expect(extractJson('Result: {"name":"Weird } brace {","n":1} done')).toEqual({
      name: 'Weird } brace {',
      n: 1,
    });
  });

  it('skips a stray brace in the prose before the real JSON', () => {
    expect(extractJson('I used {curly} notes. {"a":1}')).toEqual({ a: 1 });
  });

  it('returns undefined when there is no JSON', () => {
    expect(extractJson('')).toBeUndefined();
    expect(extractJson('Sorry, I cannot help with that.')).toBeUndefined();
    expect(extractJson('{"a": 1')).toBeUndefined(); // cut off
  });
});

describe('parseBatchResponse', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps 1-based indices back to input order', () => {
    const raw = JSON.stringify({
      results: [
        { index: 2, products: [SONY] },
        { index: 1, products: [] },
      ],
    });
    const out = parseBatchResponse(raw, 2);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[], [SONY]]);
  });

  it('fills comments the model skipped with an empty list', () => {
    const out = parseBatchResponse(JSON.stringify({ results: [{ index: 3, products: [SONY] }] }), 3);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[], [], [SONY]]);
  });

  it('ignores indices outside the batch', () => {
    const raw = JSON.stringify({
      results: [
        { index: 1, products: [SONY] },
        { index: 9, products: [SONY] },
        { index: 0, products: [SONY] },
      ],
    });
    expect(parseBatchResponse(raw, 2).results).toEqual([[SONY], []]);
  });

  it('tolerates code fences and surrounding text', () => {
    const raw =
      'Sure! Here are the products:\n```json\n' +
      JSON.stringify({ results: [{ index: 1, products: [SONY] }] }) +
      '\n```\nLet me know if you need more.';
    const out = parseBatchResponse(raw, 1);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[SONY]]);
  });

  it('keeps products that have no category', () => {
    const raw = JSON.stringify({
      results: [{ index: 1, products: [{ name: 'Hobonichi Techo', sentiment: 'negative' }] }],
    });
    expect(parseBatchResponse(raw, 1).results).toEqual([
      [{ name: 'Hobonichi Techo', sentiment: 'negative' }],
    ]);
  });

  it('accepts indices written as strings', () => {
    const raw = JSON.stringify({ results: [{ index: '2', products: [SONY] }] });
    expect(parseBatchResponse(raw, 2).results).toEqual([[], [SONY]]);
  });

  it('accepts a bare array of entries', () => {
    const raw = JSON.stringify([{ index: 1, products: [SONY] }]);
    expect(parseBatchResponse(raw, 1).results).toEqual([[SONY]]);
  });

  it('accepts the single-comment shape for a batch of one', () => {
    const out = parseBatchResponse(JSON.stringify({ products: [SONY] }), 1);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[SONY]]);
  });

  it('takes entries in order when none has an index and the count matches', () => {
    const raw = JSON.stringify({ results: [{ products: [] }, { products: [SONY] }] });
    const out = parseBatchResponse(raw, 2);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[], [SONY]]);
  });

  it('treats an explicitly empty results list as "nothing found"', () => {
    const out = parseBatchResponse('{"results":[]}', 3);
    expect(out.error).toBeUndefined();
    expect(out.results).toEqual([[], [], []]);
  });

  it.each([
    ['not JSON at all', 'I could not find any products.'],
    ['truncated JSON', '{"results":[{"index":1,"products":[{"name":"Son'],
    ['an empty reply', ''],
    ['JSON without results', '{"answer":"none"}'],
    ['results that is not a list', '{"results":"none"}'],
    ['the single-comment shape for a batch of several', '{"products":[]}'],
    ['entries that cannot be mapped to comments', '{"results":[{"products":[]}]}'],
  ])('reports %s as a failure, not as "no products"', (_label, raw) => {
    const out = parseBatchResponse(raw, 2);
    expect(out.error).toBeTruthy();
    expect(out.errorCode).toBe('bad_response');
    expect(out.completed).toBe(0);
    // Still aligned with the input, so callers can index safely
    expect(out.results).toEqual([[], []]);
  });

  it('reports a non-string reply as a failure', () => {
    const out = parseBatchResponse(undefined as unknown as string, 1);
    expect(out.errorCode).toBe('bad_response');
  });
});

describe('chunk', () => {
  it('splits into groups of at most the given size', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([1, 2], 8)).toEqual([[1, 2]]);
    expect(chunk([], 3)).toEqual([]);
  });

  it('never loops forever on a size below one', () => {
    expect(chunk([1, 2], 0)).toEqual([[1], [2]]);
  });
});
