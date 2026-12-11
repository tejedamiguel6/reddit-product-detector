/**
 * Shared helpers for batched detection responses.
 */

import type { DetectedProduct, BatchDetectionResult, Sentiment } from './types';

const NAME_MAX = 200;
const CATEGORY_MAX = 60;

function normalizeSentiment(value: unknown): Sentiment {
  return value === 'positive' || value === 'negative' ? value : 'neutral';
}

/**
 * Validate and normalize raw product entries from a model response.
 * Only the name is required: a product without a category is still a
 * product (the UI treats the category as optional everywhere).
 */
export function normalizeProducts(raw: unknown): DetectedProduct[] {
  if (!Array.isArray(raw)) return [];
  const products: DetectedProduct[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const { name, category, sentiment } = entry as Record<string, unknown>;
    if (typeof name !== 'string') continue;
    const cleanName = name.trim();
    if (cleanName.length === 0 || cleanName.length > NAME_MAX) continue;

    const product: DetectedProduct = { name: cleanName, sentiment: normalizeSentiment(sentiment) };
    if (typeof category === 'string') {
      const cleanCategory = category.trim();
      if (cleanCategory.length > 0 && cleanCategory.length <= CATEGORY_MAX) {
        product.category = cleanCategory;
      }
    }
    products.push(product);
  }
  return products;
}

/**
 * Index of the bracket that closes the one at `start`, skipping brackets
 * inside strings. -1 if the text ends first.
 */
function findClosing(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Pull a JSON object or array out of a model reply. Accepts clean JSON, JSON
 * inside a ```json code fence, and JSON with prose before or after it.
 * Returns undefined when no JSON value can be found.
 */
export function extractJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) return undefined;

  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object') return parsed;
  } catch {
    // Not clean JSON: look for a value inside the text
  }

  // First balanced {...} or [...] that parses. Starting points that fail
  // (a stray brace in the prose) are skipped.
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue;
    const end = findClosing(text, i);
    if (end === -1) continue;
    try {
      return JSON.parse(text.slice(i, end + 1));
    } catch {
      // Keep looking
    }
  }
  return undefined;
}

const PARSE_ERROR = 'Could not read the model response';

/**
 * Parse a batch response of shape
 * { results: [{ index: 1, products: [...] }, ...] }
 * into product lists aligned with the input order (1-based indices).
 *
 * Returns `error` (code `bad_response`) when the reply holds no usable
 * answer, so callers can tell "no products" from "no answer" and never
 * cache the latter.
 */
export function parseBatchResponse(raw: string, count: number): BatchDetectionResult {
  const results: DetectedProduct[][] = Array.from({ length: count }, () => []);
  const failure = (): BatchDetectionResult => {
    console.error('[Batch] Failed to parse batch response:', String(raw).slice(0, 200));
    return { results, completed: 0, error: PARSE_ERROR, errorCode: 'bad_response' };
  };

  if (typeof raw !== 'string') return failure();
  const parsed = extractJson(raw);
  if (parsed === undefined) return failure();

  // Accept the wrapper object, or a bare array of entries
  const obj = parsed as { results?: unknown; products?: unknown };
  const entries = Array.isArray(parsed) ? parsed : obj.results;

  if (!Array.isArray(entries)) {
    // A single comment answered in the single-comment shape { products: [...] }
    if (count === 1 && Array.isArray(obj.products)) {
      results[0] = normalizeProducts(obj.products);
      return { results };
    }
    return failure();
  }

  // An explicitly empty list is an answer: nothing found in any comment
  if (entries.length === 0) return { results };

  let matched = 0;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const { index, products } = entry as { index?: unknown; products?: unknown };
    const i = index === undefined || index === null ? NaN : Number(index) - 1; // also accepts "1"
    if (Number.isInteger(i) && i >= 0 && i < count) {
      results[i] = normalizeProducts(products);
      matched++;
    }
  }
  if (matched > 0) return { results };

  // No usable index anywhere. One entry per comment is still unambiguous:
  // take them in order. Anything else cannot be mapped back to comments.
  if (entries.length === count) {
    entries.forEach((entry, i) => {
      results[i] = normalizeProducts((entry as { products?: unknown } | null)?.products);
    });
    return { results };
  }
  return failure();
}

/** Split an array into chunks of at most `size` */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += Math.max(1, size)) {
    out.push(items.slice(i, i + Math.max(1, size)));
  }
  return out;
}
