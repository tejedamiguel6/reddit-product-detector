import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderManager } from '@/utils/providers/manager';
import { ProviderError } from '@/utils/providers/errors';
import type {
  BatchDetectionResult,
  DetectedProduct,
  LLMProvider,
  ProviderStatus,
} from '@/utils/providers/types';

const product = (name: string): DetectedProduct => ({ name, category: 'thing', sentiment: 'neutral' });

/** A provider whose batch calls are scripted by the test */
function fakeProvider(
  onBatch: (texts: string[], call: number) => Promise<BatchDetectionResult> | BatchDetectionResult,
  options: { id?: string; maxBatchSize?: number; status?: ProviderStatus } = {}
): LLMProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    id: options.id ?? 'byok',
    name: 'Fake provider',
    maxBatchSize: options.maxBatchSize ?? 2,
    calls,
    checkStatus: async () => options.status ?? { available: true, status: 'ready' },
    detectProducts: async () => ({ products: [] }),
    detectProductsBatch: async (texts) => {
      calls.push(texts);
      return onBatch(texts, calls.length);
    },
  };
}

const echo = (texts: string[]): BatchDetectionResult => ({ results: texts.map((t) => [product(t)]) });

async function managerWith(...providers: LLMProvider[]): Promise<ProviderManager> {
  const manager = new ProviderManager();
  providers.forEach((p) => manager.register(p));
  await manager.initialize();
  return manager;
}

beforeEach(() => {
  // The manager reads the preferred provider from extension storage
  vi.stubGlobal('browser', { storage: { local: { get: vi.fn(async () => ({})) } } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ProviderManager.detectProductsBatch', () => {
  it('returns results in input order across chunks, with no error', async () => {
    const provider = fakeProvider(echo);
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a', 'b', 'c']);

    expect(provider.calls).toEqual([['a', 'b'], ['c']]);
    expect(out.error).toBeUndefined();
    expect(out.completed).toBeUndefined();
    expect(out.results.map((r) => r[0].name)).toEqual(['a', 'b', 'c']);
  });

  it('propagates an error the provider RETURNS (a reply that could not be parsed)', async () => {
    const provider = fakeProvider((texts) => ({
      results: texts.map(() => []),
      completed: 0,
      error: 'Could not read the model response',
      errorCode: 'bad_response',
      errorVendor: 'OpenAI',
    }));
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a', 'b']);

    expect(out.error).toBe('Could not read the model response');
    expect(out.errorCode).toBe('bad_response');
    expect(out.errorVendor).toBe('OpenAI');
    // Nothing was answered: the empty lists are padding, not "no products"
    expect(out.completed).toBe(0);
    expect(out.results).toEqual([[], []]);
  });

  it('propagates an error the provider THROWS, with its code and vendor', async () => {
    const provider = fakeProvider(() => {
      throw new ProviderError('bad_key', 'Incorrect API key provided', 'OpenAI', 401);
    });
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a']);

    expect(out.errorCode).toBe('bad_key');
    expect(out.error).toBe('Incorrect API key provided');
    expect(out.errorVendor).toBe('OpenAI');
    expect(out.completed).toBe(0);
  });

  it('classifies a thrown timeout', async () => {
    const provider = fakeProvider(() => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const manager = await managerWith(provider);

    expect((await manager.detectProductsBatch(['a'])).errorCode).toBe('timeout');
  });

  it('reports any other thrown value as unknown, keeping the message', async () => {
    const provider = fakeProvider(() => {
      throw new Error('session crashed');
    });
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a']);
    expect(out.errorCode).toBe('unknown');
    expect(out.error).toBe('session crashed');
    expect(out.errorVendor).toBe('Fake provider');
  });

  it('keeps the chunks that succeeded before a failure and says how many', async () => {
    const provider = fakeProvider((texts, call) => {
      if (call === 2) throw new ProviderError('rate_limit', 'Slow down', 'Anthropic', 429);
      return echo(texts);
    });
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a', 'b', 'c', 'd', 'e']);

    expect(out.errorCode).toBe('rate_limit');
    expect(out.completed).toBe(2);
    expect(out.results).toHaveLength(5);
    expect(out.results.slice(0, 2).map((r) => r[0].name)).toEqual(['a', 'b']);
    expect(out.results.slice(2)).toEqual([[], [], []]);
    // Stops at the failure instead of calling the provider for the rest
    expect(provider.calls).toHaveLength(2);
  });

  it('treats a result list of the wrong length as a failure', async () => {
    const provider = fakeProvider(() => ({ results: [[product('only one')]] }));
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a', 'b']);
    expect(out.errorCode).toBe('bad_response');
    expect(out.completed).toBe(0);
  });

  it('reports no_provider when nothing is available', async () => {
    const provider = fakeProvider(echo, { status: { available: false, status: 'not_configured' } });
    const manager = await managerWith(provider);

    const out = await manager.detectProductsBatch(['a', 'b']);

    expect(out.errorCode).toBe('no_provider');
    expect(out.completed).toBe(0);
    expect(out.results).toEqual([[], []]);
    expect(provider.calls).toHaveLength(0);
  });

  it('picks up a provider that became ready after start-up', async () => {
    let ready = false;
    const provider: LLMProvider = {
      ...fakeProvider(echo),
      checkStatus: async () =>
        ready ? { available: true, status: 'ready' } : { available: false, status: 'downloading' },
    };
    const manager = await managerWith(provider);
    expect(manager.getActiveProviderId()).toBeNull();

    ready = true;
    const out = await manager.detectProductsBatch(['a']);
    expect(out.error).toBeUndefined();
    expect(manager.getActiveProviderId()).toBe('byok');
  });

  it('prefers the on-device provider when both are available', async () => {
    const chromeAi = fakeProvider(echo, { id: 'chrome-ai' });
    const byok = fakeProvider(echo, { id: 'byok' });
    const manager = await managerWith(byok, chromeAi);
    expect(manager.getActiveProviderId()).toBe('chrome-ai');
  });

  it('looks for another provider after the active one reports no_provider', async () => {
    let chromeReady = true;
    const chromeAi: LLMProvider = {
      ...fakeProvider(() => {
        chromeReady = false;
        throw new ProviderError('no_provider', 'Model not downloaded', "Chrome's built-in AI");
      }, { id: 'chrome-ai' }),
      checkStatus: async () =>
        chromeReady ? { available: true, status: 'ready' } : { available: false, status: 'downloadable' },
    };
    const byok = fakeProvider(echo, { id: 'byok' });
    const manager = await managerWith(chromeAi, byok);
    expect(manager.getActiveProviderId()).toBe('chrome-ai');

    const out = await manager.detectProductsBatch(['a']);
    expect(out.errorCode).toBe('no_provider');
    expect(manager.getActiveProviderId()).toBe('byok');
  });
});

describe('ProviderManager.detectProducts', () => {
  it('returns the products for a single text', async () => {
    const manager = await managerWith(fakeProvider(echo));
    expect(await manager.detectProducts('a')).toEqual({ products: [product('a')], error: undefined });
  });

  it('carries the error for a single text', async () => {
    const manager = await managerWith(
      fakeProvider(() => {
        throw new ProviderError('no_credit', 'Your credit balance is too low', 'Anthropic', 400);
      })
    );
    const out = await manager.detectProducts('a');
    expect(out.products).toEqual([]);
    expect(out.error).toBe('Your credit balance is too low');
  });
});

describe('ProviderManager.getAllStatuses', () => {
  it('still reports the other providers when one fails its check', async () => {
    const broken = fakeProvider(echo, { id: 'chrome-ai' });
    const manager = await managerWith(fakeProvider(echo, { id: 'byok' }));
    broken.checkStatus = async () => {
      throw new Error('storage unavailable');
    };
    manager.register(broken);

    expect(await manager.getAllStatuses()).toEqual({
      byok: { available: true, status: 'ready' },
      'chrome-ai': { available: false, status: 'error', message: 'storage unavailable' },
    });
  });
});
