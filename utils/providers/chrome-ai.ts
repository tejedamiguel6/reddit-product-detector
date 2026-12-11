/**
 * Chrome Built-in AI provider.
 * Uses the Prompt API (LanguageModel) available in Chrome 138+ for extensions.
 * Runs Gemini Nano on-device — free, private, no API key needed.
 */

import type { LLMProvider, ProviderStatus, DetectionResult, BatchDetectionResult } from './types';
import { SYSTEM_PROMPT, BATCH_USER_PROMPT_TEMPLATE, BATCH_DETECTION_SCHEMA } from './prompts';
import { parseBatchResponse } from './batch-utils';
import { ProviderError, toProviderError, CHROME_AI_LABEL } from './errors';

// Type declarations for Chrome's LanguageModel API
// These aren't in standard TypeScript libs yet
declare global {
  interface LanguageModelSession {
    prompt(input: string, options?: { responseConstraint?: object }): Promise<string>;
    destroy(): void;
  }

  interface LanguageModelCreateOptions {
    initialPrompts?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    /** Called once with an EventTarget that emits `downloadprogress` events */
    monitor?: (monitor: EventTarget) => void;
  }

  // eslint-disable-next-line no-var
  var LanguageModel: {
    availability(): Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>;
    create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>;
  };
}

export class ChromeAIProvider implements LLMProvider {
  id = 'chrome-ai';
  name = 'Built-in AI (Recommended)';
  // Gemini Nano has a small context window — keep batches modest.
  maxBatchSize = 3;

  private session: LanguageModelSession | null = null;

  async checkStatus(): Promise<ProviderStatus> {
    // Check if LanguageModel API exists in this context
    if (typeof LanguageModel === 'undefined') {
      return {
        available: false,
        status: 'not_available',
        message: 'Chrome Built-in AI not supported. Update Chrome to version 138+.',
      };
    }

    try {
      const availability = await LanguageModel.availability();

      switch (availability) {
        case 'available':
          return { available: true, status: 'ready' };
        case 'downloadable':
          return {
            available: false,
            status: 'downloadable',
            message:
              'Free and on-device. One-time model download; Chrome needs about 22 GB of free disk space for it.',
          };
        case 'downloading':
          return {
            available: false,
            status: 'downloading',
            message: 'AI model is downloading...',
          };
        default:
          return {
            available: false,
            status: 'not_available',
            message: 'Built-in AI not available on this device.',
          };
      }
    } catch (error) {
      return {
        available: false,
        status: 'error',
        message: `Failed to check AI availability: ${error}`,
      };
    }
  }

  /**
   * Trigger the model download by creating (and immediately destroying) a session.
   * Chrome handles the download automatically. Returns the updated status.
   */
  async triggerDownload(): Promise<ProviderStatus> {
    if (typeof LanguageModel === 'undefined') {
      return { available: false, status: 'not_available', message: 'Chrome AI not supported.' };
    }

    try {
      // Creating a session triggers the download if model isn't present
      const session = await LanguageModel.create({
        initialPrompts: [
          { role: 'system', content: SYSTEM_PROMPT },
        ],
      });
      // If we get here, model was already available or just finished downloading
      this.session = session;
      return { available: true, status: 'ready' };
    } catch (error) {
      // Check if it's now downloading
      try {
        const availability = await LanguageModel.availability();
        if (availability === 'downloading') {
          return {
            available: false,
            status: 'downloading',
            message: 'AI model is downloading... This may take a few minutes.',
          };
        }
      } catch {
        // Ignore nested error
      }
      return {
        available: false,
        status: 'error',
        message: `Download failed: ${error instanceof Error ? error.message : error}`,
      };
    }
  }

  // Prompt API sessions are STATEFUL: every prompt() accumulates in the
  // session's context window until it overflows and errors. Recycle the
  // session after a few prompts to stay well under the limit.
  private promptCount = 0;
  private static readonly MAX_PROMPTS_PER_SESSION = 4;

  private async ensureSession(): Promise<LanguageModelSession> {
    if (this.session && this.promptCount >= ChromeAIProvider.MAX_PROMPTS_PER_SESSION) {
      this.destroy();
    }
    if (!this.session) {
      const availability = await LanguageModel.availability();
      if (availability !== 'available') {
        throw new ProviderError(
          'no_provider',
          'Chrome AI model not downloaded yet. Enable it in extension settings.',
          CHROME_AI_LABEL
        );
      }
      this.session = await LanguageModel.create({
        initialPrompts: [
          { role: 'system', content: SYSTEM_PROMPT },
        ],
      });
      this.promptCount = 0;
    }
    return this.session;
  }

  /** Detect products in several comments with ONE on-device model call */
  async detectProductsBatch(texts: string[]): Promise<BatchDetectionResult> {
    if (texts.length === 0) return { results: [] };

    try {
      const session = await this.ensureSession();
      this.promptCount++;
      const response = await session.prompt(
        BATCH_USER_PROMPT_TEMPLATE(texts),
        { responseConstraint: BATCH_DETECTION_SCHEMA }
      );
      const parsed = parseBatchResponse(response, texts.length);
      return parsed.error ? { ...parsed, errorVendor: CHROME_AI_LABEL } : parsed;
    } catch (error) {
      // If session is broken, destroy and retry next time
      this.destroy();
      throw toProviderError(error, CHROME_AI_LABEL);
    }
  }

  async detectProducts(text: string): Promise<DetectionResult> {
    const batch = await this.detectProductsBatch([text]);
    return { products: batch.results[0] ?? [], error: batch.error };
  }

  /** Destroy the session to free resources */
  destroy(): void {
    if (this.session) {
      try {
        this.session.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.session = null;
    }
  }
}
