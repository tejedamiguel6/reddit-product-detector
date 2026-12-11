/**
 * BYOK (Bring Your Own Key) provider.
 * Calls OpenAI, Anthropic, or Google APIs directly from the service worker.
 * User provides their own API key — no server needed.
 */

import type { LLMProvider, ProviderStatus, DetectionResult, BatchDetectionResult } from './types';
import {
  SYSTEM_PROMPT,
  BATCH_USER_PROMPT_TEMPLATE,
  BATCH_DETECTION_SCHEMA,
  STRICT_BATCH_DETECTION_SCHEMA,
} from './prompts';
import { parseBatchResponse } from './batch-utils';
import { ProviderError, classifyHttpStatus } from './errors';

export type BYOKVendor = 'openai' | 'anthropic' | 'google';

export interface BYOKConfig {
  provider: BYOKVendor;
  apiKey: string;
  model?: string;
}

/**
 * Default models per provider — small, fast, cheap.
 * Checked against each vendor's models and deprecations pages on 2026-12-10:
 * - openai: gpt-4o-mini shuts down 2027-01-14; gpt-6-luna is the named replacement.
 * - anthropic: claude-haiku-5-5 is the current smallest model (listed as
 *   Active, and a tenth of the price of claude-haiku-4-5, which it replaces
 *   here).
 * - google: gemini-2.0-flash was shut down 2026-06-01; gemini-3.5-flash-lite
 *   is the current stable low-cost model.
 */
export const DEFAULT_MODELS: Record<BYOKVendor, string> = {
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
  google: 'gemini-3.5-flash-lite',
};

export const VENDOR_LABELS: Record<BYOKVendor, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
};

/**
 * Request timeout. Must stay under 30s: Chrome stops an MV3 service worker
 * whose fetch has had no response for 30 seconds.
 */
const REQUEST_TIMEOUT = 25000;

/**
 * Extra output room for models that think before answering: on OpenAI and
 * Gemini the thinking counts against the output limit, and a limit sized for
 * the JSON alone would cut the answer off.
 */
const REASONING_HEADROOM = 4000;

interface CallOptions {
  apiKey: string;
  /** Model id sent to the vendor */
  model: string;
  /** True when `model` is our default rather than one the user typed */
  isDefaultModel: boolean;
  userPrompt: string;
  /** Room for the JSON answer itself */
  maxTokens: number;
  /**
   * Ask the vendor to enforce the JSON schema. Off for the second attempt,
   * after a model or endpoint rejected the first request.
   */
  structured: boolean;
}

export class BYOKProvider implements LLMProvider {
  id = 'byok';
  name = 'Your API Key';
  // Cloud models handle large contexts — batch aggressively to cut cost.
  maxBatchSize = 8;

  private async getConfig(): Promise<BYOKConfig | null> {
    const result = await browser.storage.local.get('byokConfig') as { byokConfig?: BYOKConfig };
    return result.byokConfig || null;
  }

  async checkStatus(): Promise<ProviderStatus> {
    const config = await this.getConfig();

    if (!config || !config.apiKey || !config.provider) {
      return {
        available: false,
        status: 'not_configured',
        message: 'No API key configured.',
      };
    }

    return {
      available: true,
      status: 'ready',
      message: `Using ${config.provider} (${config.model || DEFAULT_MODELS[config.provider]})`,
    };
  }

  async detectProducts(text: string): Promise<DetectionResult> {
    const batch = await this.detectProductsBatch([text]);
    return { products: batch.results[0] ?? [], error: batch.error };
  }

  /** Detect products in several comments with ONE API call */
  async detectProductsBatch(texts: string[]): Promise<BatchDetectionResult> {
    if (texts.length === 0) return { results: [] };

    const config = await this.getConfig();
    if (!config || !config.apiKey) {
      throw new ProviderError('no_provider', 'BYOK not configured. Add an API key in settings.');
    }
    const vendor = VENDOR_LABELS[config.provider];
    if (!vendor) {
      throw new ProviderError('unknown', `Unknown provider: ${config.provider}`);
    }

    const raw = await this.callModel(config, {
      apiKey: config.apiKey,
      model: config.model || DEFAULT_MODELS[config.provider],
      isDefaultModel: !config.model,
      userPrompt: BATCH_USER_PROMPT_TEMPLATE(texts),
      // More output room for multi-comment results
      maxTokens: Math.min(4000, 500 + texts.length * 300),
      structured: true,
    });

    const parsed = parseBatchResponse(raw, texts.length);
    return parsed.error ? { ...parsed, errorVendor: vendor } : parsed;
  }

  /**
   * Route a prompt to the configured vendor, returning the raw reply text.
   *
   * The first attempt asks the vendor to enforce the JSON schema. If the
   * vendor rejects that request as malformed (HTTP 400: typically a model
   * the user typed that lacks structured output), try once more with a plain
   * request. The prompt describes the JSON shape and the parser tolerates
   * fences and stray text, so the plain path still works.
   */
  private async callModel(config: BYOKConfig, options: CallOptions): Promise<string> {
    try {
      return await this.callVendor(config.provider, options);
    } catch (error) {
      const rejectedAsMalformed =
        error instanceof ProviderError && error.status === 400 && error.code === 'unknown';
      if (!rejectedAsMalformed) throw error;
      console.warn(
        `[BYOK] ${VENDOR_LABELS[config.provider]} rejected the structured request, retrying without it:`,
        (error as Error).message
      );
      return this.callVendor(config.provider, { ...options, structured: false });
    }
  }

  private callVendor(vendor: BYOKVendor, options: CallOptions): Promise<string> {
    switch (vendor) {
      case 'openai':
        return this.callOpenAI(options);
      case 'anthropic':
        return this.callAnthropic(options);
      case 'google':
        return this.callGoogle(options);
    }
  }

  /**
   * POST JSON and return the parsed body. Every failure becomes a
   * ProviderError with a code the UI can explain.
   */
  private async postJson(
    vendor: BYOKVendor,
    url: string,
    headers: Record<string, string>,
    body: unknown
  ): Promise<any> {
    const label = VENDOR_LABELS[vendor];

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
    } catch (error) {
      const name = (error as { name?: string } | null)?.name;
      const message = error instanceof Error ? error.message : String(error);
      // fetch rejects only when no response arrived: we gave up waiting, or
      // the request never got through.
      const code = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network';
      throw new ProviderError(code, message, label);
    }

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const e = (errorBody?.error ?? {}) as Record<string, any>;
      const message =
        typeof e.message === 'string' && e.message ? e.message : `${label} error: HTTP ${response.status}`;
      // The vendors put the useful discriminator in different fields
      const hints = [e.code, e.type, e.status, e.details?.error_code]
        .filter((value) => typeof value === 'string')
        .join(' ');
      throw new ProviderError(
        classifyHttpStatus(response.status, `${hints} ${message}`),
        message,
        label,
        response.status
      );
    }

    try {
      return await response.json();
    } catch {
      throw new ProviderError('bad_response', `${label} returned a body that is not JSON`, label);
    }
  }

  // ─── OpenAI ────────────────────────────────────────────────

  private async callOpenAI(options: CallOptions): Promise<string> {
    // The default model can answer without reasoning, which is faster and
    // cheaper for extraction. A model the user typed may not accept that
    // setting, so it keeps its own default and gets room to think instead.
    const skipReasoning = options.isDefaultModel && options.structured;

    const data = await this.postJson(
      'openai',
      'https://api.openai.com/v1/chat/completions',
      { Authorization: `Bearer ${options.apiKey}` },
      {
        model: options.model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: options.userPrompt },
        ],
        // max_tokens is deprecated; this limit includes reasoning tokens
        max_completion_tokens: skipReasoning
          ? options.maxTokens
          : options.maxTokens + REASONING_HEADROOM,
        ...(skipReasoning ? { reasoning_effort: 'none' } : {}),
        ...(options.structured
          ? {
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: 'product_detection',
                  strict: true,
                  schema: STRICT_BATCH_DETECTION_SCHEMA,
                },
              },
            }
          : {}),
      }
    );

    const choice = data?.choices?.[0];
    if (choice?.message?.refusal) {
      throw new ProviderError('bad_response', `OpenAI declined: ${choice.message.refusal}`, 'OpenAI');
    }
    if (choice?.finish_reason === 'length') {
      throw new ProviderError('bad_response', 'OpenAI answer was cut off (token limit)', 'OpenAI');
    }
    const text = choice?.message?.content;
    if (typeof text !== 'string') {
      throw new ProviderError('bad_response', 'OpenAI returned no text', 'OpenAI');
    }
    return text;
  }

  // ─── Anthropic ─────────────────────────────────────────────

  private async callAnthropic(options: CallOptions): Promise<string> {
    const data = await this.postJson(
      'anthropic',
      'https://api.anthropic.com/v1/messages',
      {
        'x-api-key': options.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      {
        model: options.model,
        max_tokens: options.maxTokens,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: options.userPrompt }],
        ...(options.structured
          ? {
              output_config: {
                format: { type: 'json_schema', schema: STRICT_BATCH_DETECTION_SCHEMA },
              },
            }
          : {}),
      }
    );

    if (data?.stop_reason === 'max_tokens') {
      throw new ProviderError('bad_response', 'Anthropic answer was cut off (token limit)', 'Anthropic');
    }
    if (data?.stop_reason === 'refusal') {
      throw new ProviderError('bad_response', 'Anthropic declined to answer', 'Anthropic');
    }
    const blocks: unknown[] = Array.isArray(data?.content) ? data.content : [];
    const textBlock = blocks.find(
      (block): block is { type: 'text'; text: string } =>
        (block as { type?: unknown } | null)?.type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
    );
    if (!textBlock) {
      throw new ProviderError('bad_response', 'Anthropic returned no text', 'Anthropic');
    }
    return textBlock.text;
  }

  // ─── Google Gemini ─────────────────────────────────────────

  private async callGoogle(options: CallOptions): Promise<string> {
    const data = await this.postJson(
      'google',
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:generateContent`,
      // Header, not `?key=`: keeps the key out of the URL
      { 'x-goog-api-key': options.apiKey },
      {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ parts: [{ text: options.userPrompt }] }],
        generationConfig: {
          // Thinking tokens count against this limit
          maxOutputTokens: options.maxTokens + REASONING_HEADROOM,
          ...(options.structured
            ? {
                responseMimeType: 'application/json',
                responseJsonSchema: BATCH_DETECTION_SCHEMA,
              }
            : {}),
        },
      }
    );

    if (data?.promptFeedback?.blockReason) {
      throw new ProviderError(
        'bad_response',
        `Google blocked the request: ${data.promptFeedback.blockReason}`,
        'Google'
      );
    }
    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason === 'MAX_TOKENS') {
      throw new ProviderError('bad_response', 'Google answer was cut off (token limit)', 'Google');
    }
    const parts: unknown[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    // Skip "thought" parts: only the answer itself is JSON
    const text = parts
      .filter(
        (part): part is { text: string } =>
          typeof (part as { text?: unknown } | null)?.text === 'string' &&
          (part as { thought?: unknown }).thought !== true
      )
      .map((part) => part.text)
      .join('');
    if (!text) {
      throw new ProviderError(
        'bad_response',
        `Google returned no text (${candidate?.finishReason ?? 'no candidate'})`,
        'Google'
      );
    }
    return text;
  }
}
