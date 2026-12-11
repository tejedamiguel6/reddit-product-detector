import { debug } from '@/utils/log';
/**
 * Product detection logic.
 * Routes detection through the background service worker,
 * which picks the best available LLM provider (Chrome AI → BYOK).
 */

import type { Sentiment } from './providers/types';
import type { DetectionErrorCode, DetectionProblem } from './providers/errors';

export interface ProductMatch {
  /** The matched product name */
  name: string;
  /** Product category (optional) */
  category?: string;
  /** Commenter's sentiment toward the product */
  sentiment?: Sentiment;
  /** Start index in the original text */
  startIndex: number;
  /** End index in the original text */
  endIndex: number;
}

export interface DetectedProduct {
  name: string;
  category?: string;
  sentiment?: Sentiment;
}

// Per-tab in-memory cache to avoid even messaging the background worker.
// (The background worker also has a persistent cross-tab cache.)
// Keyed on the FULL analyzed text — a prefix key can return wrong results.
const detectionCache = new Map<string, DetectedProduct[]>();

// ─── Micro-batching queue ────────────────────────────────
// Instead of one model call per comment (slow, expensive), collect comments
// that arrive within a short window and send them to the background worker
// as ONE batch. The background worker checks its persistent cache and makes
// a single model call for the misses.
const BATCH_WINDOW_MS = 400; // collect comments for this long before sending
const MAX_PENDING = 8; // send immediately once this many are waiting

interface PendingRequest {
  text: string;
  resolve: (products: DetectedProduct[]) => void;
  reject: (error: DetectionError) => void;
}

let pendingRequests: PendingRequest[] = [];
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight = false;

// ─── Failures ────────────────────────────────────────────
// A comment the AI could not analyse is NOT a comment with no products.
// detectProducts() rejects with a DetectionError for those, so the caller
// can leave the comment unread and come back to it.

/** Thrown by detectProducts() when a comment could not be analysed */
export class DetectionError extends Error {
  readonly problem: DetectionProblem;

  constructor(problem: DetectionProblem) {
    super(problem.detail || problem.code);
    this.name = 'DetectionError';
    this.problem = problem;
  }
}

// After a failure, detection pauses: further comments fail straight away
// instead of each sending another request to a provider that just said no
// (a rejected key, an empty account, a rate limit). The page UI decides
// when to resume (see ProductDetectorApp).
let pausedBy: DetectionProblem | null = null;

const problemListeners = new Set<(problem: DetectionProblem | null) => void>();

/**
 * Subscribe to detection problems. Called with the problem when a batch
 * fails, and with null when a later batch succeeds. Returns an unsubscribe
 * function.
 */
export function onDetectionProblem(
  listener: (problem: DetectionProblem | null) => void
): () => void {
  problemListeners.add(listener);
  return () => problemListeners.delete(listener);
}

/** Subscribe to "no AI provider is ready". Returns an unsubscribe function. */
export function onNoProvider(listener: () => void): () => void {
  return onDetectionProblem((problem) => {
    if (problem?.code === 'no_provider') listener();
  });
}

/** Allow detection again after a failure paused it */
export function resumeDetection(): void {
  pausedBy = null;
}

function reportProblem(problem: DetectionProblem | null): void {
  if (problem) pausedBy = problem;
  problemListeners.forEach((listener) => listener(problem));
}

function enqueueDetection(text: string): Promise<DetectedProduct[]> {
  return new Promise((resolve, reject) => {
    pendingRequests.push({ text, resolve, reject });
    if (pendingRequests.length >= MAX_PENDING) {
      flushBatch();
    } else if (!batchTimer) {
      batchTimer = setTimeout(flushBatch, BATCH_WINDOW_MS);
    }
  });
}

/** What the background worker answers for DETECT_PRODUCTS_BATCH */
interface BatchReply {
  results?: DetectedProduct[][];
  /** Per text: true when it could not be analysed */
  failed?: boolean[];
  error?: string;
  errorCode?: DetectionErrorCode;
  errorVendor?: string;
}

async function flushBatch(): Promise<void> {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  // Only one batch in flight at a time; new arrivals wait for the next flush
  if (flushInFlight || pendingRequests.length === 0) return;

  const batch = pendingRequests;
  pendingRequests = [];

  // Paused while these were waiting: fail them without calling the provider
  if (pausedBy) {
    const error = new DetectionError(pausedBy);
    batch.forEach((req) => req.reject(error));
    return;
  }

  flushInFlight = true;

  try {
    const result = (await browser.runtime.sendMessage({
      type: 'DETECT_PRODUCTS_BATCH',
      texts: batch.map((r) => r.text),
    })) as BatchReply | undefined;

    const problem: DetectionProblem | null = !result
      ? { code: 'unknown', detail: 'No answer from the extension' }
      : result.error
        ? { code: result.errorCode ?? 'unknown', vendor: result.errorVendor, detail: result.error }
        : null;
    if (problem && problem.code !== 'no_provider') {
      console.error('[Product Detector] Provider error:', problem.detail);
    }

    const results = result?.results ?? [];
    batch.forEach((req, i) => {
      // Part of a failed batch can still have answers (from the cache, or
      // from the chunks that ran before the failure)
      if (problem && (result?.failed?.[i] ?? true)) {
        req.reject(new DetectionError(problem));
      } else {
        const products = results[i] ?? [];
        detectionCache.set(req.text, products);
        req.resolve(products);
      }
    });
    reportProblem(problem);
  } catch (error) {
    // The message itself failed: the extension was reloaded or updated
    // while this page stayed open.
    console.error('[Product Detector] Batch detection failed:', error);
    const problem: DetectionProblem = {
      code: 'unknown',
      detail: error instanceof Error ? error.message : String(error),
    };
    batch.forEach((req) => req.reject(new DetectionError(problem)));
    reportProblem(problem);
  } finally {
    flushInFlight = false;
    // Drain anything that queued while we were busy
    if (pendingRequests.length > 0) {
      flushBatch();
    }
  }
}

/**
 * Quick heuristic check — does this text look like it might mention a product?
 * Skips the LLM call entirely for text that's clearly just conversation.
 * This saves API calls and CPU, reducing fan noise and cost.
 */
function mightContainProduct(text: string): boolean {
  // Must have at least one word that starts with a capital letter
  // (brand/product names are almost always capitalized)
  const hasCapitalizedWord = /\b[A-Z][a-zA-Z0-9]/.test(text);
  if (!hasCapitalizedWord) return false;

  // Check for product-like patterns:
  // - Model numbers: letters + digits (e.g., "WH-1000XM5", "iPhone 15", "X1 Carbon")
  // - Brand + word patterns: two+ capitalized words near each other
  const hasModelNumber = /[A-Za-z][\w-]*\d|\d[\w-]*[A-Za-z]/.test(text);
  const hasMultiWordName = /[A-Z][a-z]+\s+[A-Z][a-z]/.test(text);
  const hasProductIndicator = /\$\d|USD|bought|using|recommend|switched to|upgrade|review/i.test(text);

  return hasModelNumber || hasMultiWordName || hasProductIndicator;
}

/**
 * Detect product mentions in text using AI.
 * Sends text to the background service worker, which routes
 * to Chrome AI or BYOK provider.
 *
 * @param text - The text to search for product mentions
 * @returns Promise resolving to array of detected products
 * @throws DetectionError when the comment could not be analysed. That is
 *   different from "no products": the caller should keep the comment unread.
 */
export async function detectProducts(text: string): Promise<ProductMatch[]> {
  const trimmed = text.trim();

  // Skip short text
  if (trimmed.length < 50) {
    return [];
  }

  // Skip text that's unlikely to contain product names
  // This prevents unnecessary LLM calls for pure conversation
  if (!mightContainProduct(trimmed)) {
    return [];
  }

  // Cap text length to avoid slow/expensive LLM calls on huge comments
  const textToAnalyze = trimmed.length > 1500 ? trimmed.slice(0, 1500) : trimmed;

  // Check local cache first (full-text key — exact match only)
  const cached = detectionCache.get(textToAnalyze);
  if (cached) {
    return findProductPositions(text, cached);
  }

  if (pausedBy) throw new DetectionError(pausedBy);

  // Queue for the next micro-batch (one model call covers many comments)
  const products = await enqueueDetection(textToAnalyze);

  if (products.length > 0) {
    debug('[Product Detector] Detected products:', products);
  }

  return findProductPositions(text, products);
}

/**
 * Find the positions of detected products in the original text
 */
function findProductPositions(text: string, products: DetectedProduct[]): ProductMatch[] {
  const matches: ProductMatch[] = [];
  const lowerText = text.toLowerCase();

  for (const product of products) {
    const lowerName = product.name.toLowerCase();
    let searchStart = 0;

    // Find all occurrences of this product name
    while (searchStart < text.length) {
      const index = lowerText.indexOf(lowerName, searchStart);
      if (index === -1) break;

      matches.push({
        name: text.slice(index, index + product.name.length), // Use original case
        category: product.category,
        sentiment: product.sentiment,
        startIndex: index,
        endIndex: index + product.name.length,
      });

      searchStart = index + product.name.length;
    }
  }

  // Sort by start index
  matches.sort((a, b) => a.startIndex - b.startIndex);

  return matches;
}

/**
 * Check if an element has already been processed
 */
export function isAlreadyProcessed(element: Element): boolean {
  return element.hasAttribute('data-rpd-scanned');
}

/**
 * Mark an element as processed
 */
export function markAsProcessed(element: Element): void {
  element.setAttribute('data-rpd-scanned', 'true');
}

/**
 * Undo markAsProcessed, so a comment that could not be analysed is picked
 * up again later
 */
export function unmarkAsProcessed(element: Element): void {
  element.removeAttribute('data-rpd-scanned');
}

/**
 * Clear the detection cache (useful for testing or memory management)
 */
export function clearCache(): void {
  detectionCache.clear();
}
