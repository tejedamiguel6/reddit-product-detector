import { describe, expect, it } from 'vitest';
import {
  ProviderError,
  classifyHttpStatus,
  describeProblem,
  isSelfHealing,
  toProviderError,
  type DetectionErrorCode,
} from '@/utils/providers/errors';

describe('classifyHttpStatus', () => {
  it.each([
    // OpenAI
    [401, 'invalid_api_key Incorrect API key provided: sk-...', 'bad_key'],
    [429, 'insufficient_quota You exceeded your current quota, please check your plan and billing details', 'no_credit'],
    [429, 'rate_limit_exceeded Rate limit reached for requests', 'rate_limit'],
    [404, 'model_not_found The model `gpt-9` does not exist', 'model_not_found'],
    // Anthropic
    [401, 'authentication_error invalid x-api-key', 'bad_key'],
    [403, 'permission_error Your API key does not have permission', 'bad_key'],
    [400, 'invalid_request_error Your credit balance is too low to access the Anthropic API', 'no_credit'],
    [402, 'billing_error', 'no_credit'],
    [429, 'rate_limit_error enforced_spend_limit_reached spend limit reached', 'no_credit'],
    [529, 'overloaded_error Overloaded', 'provider_down'],
    // Google
    [400, 'INVALID_ARGUMENT API key not valid. Please pass a valid API key.', 'bad_key'],
    [429, 'RESOURCE_EXHAUSTED You exceeded your current quota, please check your plan and billing details', 'rate_limit'],
    [429, 'quota_exceeded Daily quota used up', 'no_credit'],
    [503, 'UNAVAILABLE The model is overloaded', 'provider_down'],
    [504, 'deadline_exceeded', 'timeout'],
    // Generic
    [500, '', 'provider_down'],
    [408, '', 'timeout'],
    [400, 'invalid_request_error output_config: unsupported', 'unknown'],
    [418, '', 'unknown'],
  ] as const)('HTTP %i "%s" is %s', (status, detail, expected) => {
    expect(classifyHttpStatus(status, detail)).toBe(expected);
  });

  it('does not blame the key when an organisation blocks browser requests', () => {
    expect(
      classifyHttpStatus(401, 'authentication_error CORS requests are not allowed for this Organization')
    ).toBe('unknown');
  });
});

describe('toProviderError', () => {
  it('passes a ProviderError through unchanged', () => {
    const original = new ProviderError('bad_key', 'nope', 'OpenAI', 401);
    expect(toProviderError(original, 'Other')).toBe(original);
  });

  it('recognises timeouts by name', () => {
    expect(toProviderError(new DOMException('timed out', 'TimeoutError')).code).toBe('timeout');
    expect(toProviderError(new DOMException('aborted', 'AbortError')).code).toBe('timeout');
  });

  it('wraps anything else as unknown, keeping the message and vendor', () => {
    const wrapped = toProviderError(new Error('boom'), "Chrome's built-in AI");
    expect(wrapped).toBeInstanceOf(ProviderError);
    expect(wrapped.code).toBe('unknown');
    expect(wrapped.message).toBe('boom');
    expect(wrapped.vendor).toBe("Chrome's built-in AI");
    expect(toProviderError('just a string').message).toBe('just a string');
  });
});

describe('describeProblem', () => {
  const ALL_CODES: DetectionErrorCode[] = [
    'no_provider',
    'bad_key',
    'no_credit',
    'rate_limit',
    'timeout',
    'network',
    'model_not_found',
    'provider_down',
    'bad_response',
    'unknown',
  ];

  it.each(ALL_CODES)('gives a plain sentence for %s', (code) => {
    const text = describeProblem({ code, vendor: 'OpenAI', detail: 'HTTP 429 insufficient_quota' });
    expect(text.length).toBeGreaterThan(20);
    expect(text.endsWith('.') || text.endsWith('"')).toBe(true);
    if (code !== 'unknown') {
      // No status codes or vendor error identifiers in what the user reads
      expect(text).not.toMatch(/\b[45]\d\d\b|insufficient_quota|HTTP/);
    }
  });

  it('names the vendor that failed', () => {
    expect(describeProblem({ code: 'bad_key', vendor: 'Anthropic' })).toContain('Anthropic rejected your API key');
    expect(describeProblem({ code: 'timeout', vendor: "Chrome's built-in AI" })).toContain(
      "Chrome's built-in AI took too long"
    );
  });

  it('still reads well without a vendor', () => {
    expect(describeProblem({ code: 'rate_limit' })).toMatch(/^The AI provider is receiving requests/);
  });

  it('quotes the provider for unknown errors, shortened', () => {
    const text = describeProblem({ code: 'unknown', vendor: 'Google', detail: 'x'.repeat(400) });
    expect(text).toContain('Google said: "');
    expect(text.length).toBeLessThan(250);
    expect(describeProblem({ code: 'unknown' })).toBe('Something went wrong while reading the comments.');
  });
});

describe('isSelfHealing', () => {
  it('is false for problems only the user can fix', () => {
    expect(isSelfHealing('bad_key')).toBe(false);
    expect(isSelfHealing('no_credit')).toBe(false);
    expect(isSelfHealing('model_not_found')).toBe(false);
  });

  it('is true for problems that pass on their own', () => {
    for (const code of ['rate_limit', 'timeout', 'network', 'provider_down', 'bad_response', 'no_provider'] as const) {
      expect(isSelfHealing(code)).toBe(true);
    }
  });
});
