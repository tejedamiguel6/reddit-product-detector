import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BYOKProvider, DEFAULT_MODELS, type BYOKConfig } from '@/utils/providers/byok';

/**
 * What each vendor is sent, and how its replies are read. The error bodies
 * are what the live APIs answered to a made-up key on 2026-12-11.
 */

const ANSWER = JSON.stringify({
  results: [
    { index: 1, products: [{ name: 'Sony WH-1000XM5', category: 'headphones', sentiment: 'positive' }] },
    { index: 2, products: [] },
  ],
});
const EXPECTED = [
  [{ name: 'Sony WH-1000XM5', category: 'headphones', sentiment: 'positive' }],
  [],
];
const TEXTS = ['The Sony WH-1000XM5 is great', 'No idea, sorry'];

let fetchMock: ReturnType<typeof vi.fn>;

function setup(config: BYOKConfig, ...replies: Array<{ status?: number; body: unknown }>): BYOKProvider {
  vi.stubGlobal('browser', { storage: { local: { get: vi.fn(async () => ({ byokConfig: config })) } } });
  fetchMock = vi.fn();
  for (const { status = 200, body } of replies) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
  }
  vi.stubGlobal('fetch', fetchMock);
  return new BYOKProvider();
}

function request(call = 0): { url: string; headers: Record<string, string>; body: any } {
  const [url, init] = fetchMock.mock.calls[call];
  return { url, headers: init.headers, body: JSON.parse(init.body) };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Anthropic', () => {
  const config: BYOKConfig = { provider: 'anthropic', apiKey: 'test-key' };
  const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: ANSWER }] };

  it('sends the headers a direct browser call needs, and reads the answer', async () => {
    const provider = setup(config, { body: reply });

    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);

    const { url, headers, body } = request();
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(headers).toMatchObject({
      'x-api-key': 'test-key',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    });
    expect(body.model).toBe(DEFAULT_MODELS.anthropic);
    expect(body.output_config.format.type).toBe('json_schema');
  });

  it('skips blocks that are not text', async () => {
    const provider = setup(config, {
      body: { ...reply, content: [{ type: 'thinking', thinking: '...' }, ...reply.content] },
    });
    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);
  });

  it('reports a rejected key', async () => {
    const provider = setup(config, {
      status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
    });
    await expect(provider.detectProductsBatch(TEXTS)).rejects.toMatchObject({
      code: 'bad_key',
      vendor: 'Anthropic',
    });
  });

  it('reports an answer that was cut off', async () => {
    const provider = setup(config, { body: { ...reply, stop_reason: 'max_tokens' } });
    await expect(provider.detectProductsBatch(TEXTS)).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('Google', () => {
  const config: BYOKConfig = { provider: 'google', apiKey: 'test-key' };
  const reply = (parts: unknown[], finishReason = 'STOP') => ({
    candidates: [{ finishReason, content: { parts } }],
  });

  it('keeps the key out of the URL, and reads the answer', async () => {
    const provider = setup(config, { body: reply([{ text: ANSWER }]) });

    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);

    const { url, headers, body } = request();
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODELS.google}:generateContent`
    );
    expect(headers['x-goog-api-key']).toBe('test-key');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.generationConfig.responseJsonSchema).toBeDefined();
  });

  it('joins split parts and skips thoughts', async () => {
    const provider = setup(config, {
      body: reply([
        { text: 'Let me think', thought: true },
        { text: ANSWER.slice(0, 30) },
        { text: ANSWER.slice(30) },
      ]),
    });
    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);
  });

  it('reports a rejected key, which Google answers with HTTP 400, without retrying', async () => {
    const provider = setup(config, {
      status: 400,
      body: {
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
        },
      },
    });
    await expect(provider.detectProductsBatch(TEXTS)).rejects.toMatchObject({
      code: 'bad_key',
      vendor: 'Google',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a blocked prompt', async () => {
    const provider = setup(config, { body: { promptFeedback: { blockReason: 'SAFETY' } } });
    await expect(provider.detectProductsBatch(TEXTS)).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('OpenAI', () => {
  const config: BYOKConfig = { provider: 'openai', apiKey: 'test-key' };
  const reply = { choices: [{ finish_reason: 'stop', message: { content: ANSWER } }] };

  it('sends a strict schema, and reads the answer', async () => {
    const provider = setup(config, { body: reply });

    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);

    const { headers, body } = request();
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(body.model).toBe(DEFAULT_MODELS.openai);
    expect(body.response_format.json_schema.strict).toBe(true);
  });

  it('retries once without the schema when the model does not support it', async () => {
    const provider = setup(
      { ...config, model: 'older-model' },
      { status: 400, body: { error: { message: 'response_format is not supported' } } },
      { body: reply }
    );

    expect((await provider.detectProductsBatch(TEXTS)).results).toEqual(EXPECTED);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(request(1).body.model).toBe('older-model');
    expect(request(1).body.response_format).toBeUndefined();
  });
});
