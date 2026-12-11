/**
 * Shared types for the LLM provider system.
 * All providers implement the LLMProvider interface so they're interchangeable.
 */

import type { DetectionErrorCode } from './errors';

export type Sentiment = 'positive' | 'negative' | 'neutral';

export interface DetectedProduct {
  name: string;
  /** Short product type, e.g. "headphones". Models sometimes leave it out. */
  category?: string;
  /** How the commenter feels about the product (defaults to neutral) */
  sentiment?: Sentiment;
}

export interface DetectionResult {
  products: DetectedProduct[];
  error?: string;
}

/** Result of a batched detection: one product list per input text, same order */
export interface BatchDetectionResult {
  results: DetectedProduct[][];
  /**
   * On failure: how many leading entries of `results` are real answers. The
   * rest are padding and must not be cached or shown as "no products".
   */
  completed?: number;
  /** Technical message (console). Present = the batch did not fully succeed. */
  error?: string;
  /** Machine-readable reason, so the UI can explain it in plain words */
  errorCode?: DetectionErrorCode;
  /** Who failed, in display form ("OpenAI", "Chrome's built-in AI") */
  errorVendor?: string;
}

export interface ProviderStatus {
  available: boolean;
  status: 'ready' | 'downloadable' | 'downloading' | 'not_available' | 'not_configured' | 'error';
  message?: string;
}

export interface LLMProvider {
  /** Unique identifier (e.g. 'chrome-ai', 'byok', 'hosted') */
  id: string;
  /** Display name for settings UI */
  name: string;
  /**
   * Max texts this provider can handle in one batched call.
   * Small for on-device models (limited context), larger for cloud APIs.
   */
  maxBatchSize: number;
  /** Check if this provider is available and ready to use */
  checkStatus(): Promise<ProviderStatus>;
  /** Detect products in the given text */
  detectProducts(text: string): Promise<DetectionResult>;
  /**
   * Detect products in multiple texts with ONE model call.
   * Must return one product list per input, in the same order. Failures are
   * reported by throwing (ideally a ProviderError) or by returning `error`.
   */
  detectProductsBatch(texts: string[]): Promise<BatchDetectionResult>;
}
