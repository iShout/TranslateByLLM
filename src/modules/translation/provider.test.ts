import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslationProvider, type TranslationProvider, type TranslationRequest } from './provider';

const request: TranslationRequest = {
  batch: {
    jobId: 'job', pageId: 'page', batchId: 'batch',
    page: { title: 'Guide' },
    blocks: [
      { blockId: 'a', text: 'Hello', priority: 'visible' },
      { blockId: 'b', text: 'Learn <m1>React <m2/></m1>.', priority: 'visible' },
    ],
  },
  preferences: { targetLanguage: 'zh-CN', style: 'natural', preserveProperNouns: true, terminology: [] },
};

type ResponseBlock = { blockId: string; text: string };
type RequestBody = {
  model: string;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  response_format?: { type: string };
};

function createProvider(): TranslationProvider {
  const result = createTranslationProvider({ model: { provider: 'openai-compatible', model: 'test-model', baseUrl: 'https://example.test/v1' }, apiKey: 'test-key' });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function mockModel(replies: (ResponseBlock[] | number)[] | ((body: RequestBody) => ResponseBlock[] | number)) {
  const bodies: RequestBody[] = [];
  const fetch = vi.fn(async (_url, options: RequestInit) => {
    const body = JSON.parse(options.body as string) as RequestBody;
    bodies.push(body);
    const reply = typeof replies === 'function' ? replies(body) : replies[bodies.length - 1];
    if (typeof reply === 'number') return jsonResponse({ error: { message: 'private provider detail' } }, reply);
    if (!reply) throw new Error('Unexpected model invocation');
    const output = JSON.stringify({ blocks: reply });
    const tool = body.tools?.[0];
    const message = tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_translate', type: 'function', function: { name: tool.function.name, arguments: output } }] }
      : { role: 'assistant', content: output };
    return jsonResponse({
      id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, bodies };
}

function submittedBlocks(body: RequestBody) {
  const content = body.messages.find(({ role }) => role === 'user')!.content;
  return JSON.parse(content.slice(content.indexOf('{'))).blocks as ResponseBlock[];
}

afterEach(() => vi.unstubAllGlobals());

describe('DeepAgent translation provider', () => {
  it('keeps successful blocks and only retries invalid markup', async () => {
    const mock = mockModel([
      [{ blockId: 'a', text: '你好' }, { blockId: 'b', text: '学习 <m1>React</m1>。' }],
      [{ blockId: 'b', text: '学习 <m1>React <m2/></m1>。' }],
    ]);
    const result = await createProvider().translate(request);
    expect(result).toEqual({ ok: true, data: {
      jobId: 'job', pageId: 'page', batchId: 'batch', blocks: [
        { blockId: 'a', status: 'translated', text: '你好' },
        { blockId: 'b', status: 'translated', text: '学习 <m1>React <m2/></m1>。' },
      ],
    } });
    expect(mock.fetch).toHaveBeenCalledTimes(2);
    expect(mock.fetch.mock.calls[0]?.[1].redirect).toBe('error');
    expect(submittedBlocks(mock.bodies[1]!).map(({ blockId }) => blockId)).toEqual(['b']);
    expect(mock.bodies[0]!.tools?.map(({ function: tool }) => tool.name)).toHaveLength(1);
    expect(mock.bodies[0]!.tools?.[0]?.function.name).not.toBe('task');
  });

  it('rejects duplicate and unknown IDs and preserves the other valid block', async () => {
    const mock = mockModel([
      [{ blockId: 'a', text: '你好' }, { blockId: 'a', text: '您好' }, { blockId: 'b', text: '<m1>学习 React <m2/></m1>。' }],
      [{ blockId: 'unknown', text: '无关' }],
    ]);
    const result = await createProvider().translate(request);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.blocks).toMatchObject([
      { blockId: 'a', status: 'failed', error: { code: 'INVALID_TRANSLATION' } },
      { blockId: 'b', status: 'translated' },
    ]);
    expect(mock.fetch).toHaveBeenCalledTimes(2);
    expect(submittedBlocks(mock.bodies[1]!).map(({ blockId }) => blockId)).toEqual(['a']);
  });

  it('retries intact markers whose original visible text was left empty', async () => {
    const mock = mockModel([
      [{ blockId: 'a', text: '你好' }, { blockId: 'b', text: '学习 <m1><m2/></m1>。' }],
      [{ blockId: 'b', text: '学习 <m1>React <m2/></m1>。' }],
    ]);
    const result = await createProvider().translate(request);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.blocks).toMatchObject([{ status: 'translated' }, { status: 'translated' }]);
    expect(mock.fetch).toHaveBeenCalledTimes(2);
    expect(submittedBlocks(mock.bodies[1]!).map(({ blockId }) => blockId)).toEqual(['b']);
  });

  it('translates a long nested inline block in bounded batches and restores its original ID', async () => {
    const longText = `<m1>Read <m2>${'Hello world. '.repeat(700)}<m3/> end.</m2></m1>`;
    const replace = (text: string) => text.replaceAll('Hello world.', '你好世界。').replaceAll('Read', '阅读').replaceAll('end.', '结束。');
    const mock = mockModel((body) => submittedBlocks(body).map(({ blockId, text }) => ({ blockId, text: replace(text) })));
    const otherId = 'long#part-1';
    const longRequest: TranslationRequest = {
      ...request,
      batch: { ...request.batch, blocks: [
        { blockId: 'long', text: longText, priority: 'visible' },
        { blockId: otherId, text: 'Hello world.', priority: 'visible' },
      ] },
    };

    expect(await createProvider().translate(longRequest)).toEqual({ ok: true, data: {
      jobId: 'job', pageId: 'page', batchId: 'batch', blocks: [
        { blockId: 'long', text: replace(longText), status: 'translated' },
        { blockId: otherId, text: '你好世界。', status: 'translated' },
      ],
    } });
    expect(mock.bodies.length).toBeGreaterThan(1);
    const submittedIds = mock.bodies.flatMap((body) => {
      const blocks = submittedBlocks(body);
      expect(blocks.reduce((total, block) => total + block.text.length, 0)).toBeLessThanOrEqual(6000);
      expect(blocks.length).toBeLessThanOrEqual(8);
      return blocks.map(({ blockId }) => blockId);
    });
    expect(new Set(submittedIds).size).toBe(submittedIds.length);
    expect(submittedIds).toContain(otherId);
    expect(submittedIds).not.toContain('long');
  });

  it('fails the original long block if one fragment remains unreadable while preserving other blocks', async () => {
    let invalidFragment: string | undefined;
    const longText = 'Hello world. '.repeat(700);
    const mock = mockModel((body) => submittedBlocks(body).map(({ blockId, text }) => {
      invalidFragment ??= blockId;
      return { blockId, text: blockId === invalidFragment ? '。' : text.replaceAll('Hello world.', '你好世界。') };
    }));
    const longRequest: TranslationRequest = { ...request, batch: { ...request.batch, blocks: [
      { blockId: 'long', text: longText, priority: 'visible' },
      { blockId: 'short', text: 'Hello world.', priority: 'visible' },
    ] } };
    const result = await createProvider().translate(longRequest);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.blocks).toMatchObject([
      { blockId: 'long', status: 'failed', error: { code: 'INVALID_TRANSLATION' } },
      { blockId: 'short', status: 'translated', text: '你好世界。' },
    ]);
    expect(mock.bodies.flatMap(submittedBlocks).filter(({ blockId }) => blockId === invalidFragment)).toHaveLength(2);
    expect(mock.bodies.flatMap(submittedBlocks).filter(({ blockId }) => blockId === 'short')).toHaveLength(1);
  });

  it('bounds batches by eight blocks and copies non-readable fragments unchanged without a model call', async () => {
    const readableBlocks = Array.from({ length: 9 }, (_, index) => ({ blockId: `short-${index}`, text: 'Hello', priority: 'visible' as const }));
    const punctuation = '<m1/> — <m2>...</m2>';
    const mock = mockModel((body) => submittedBlocks(body).map(({ blockId }) => ({ blockId, text: '你好' })));
    const result = await createProvider().translate({ ...request, batch: { ...request.batch, blocks: [...readableBlocks,
      { blockId: 'symbols', text: punctuation, priority: 'visible' },
      { blockId: 'spaces', text: ' '.repeat(6001), priority: 'visible' },
    ] } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.blocks.slice(-2)).toEqual([
        { blockId: 'symbols', status: 'translated', text: punctuation },
        { blockId: 'spaces', status: 'translated', text: ' '.repeat(6001) },
      ]);
    }
    expect(mock.bodies.map((body) => submittedBlocks(body).length)).toEqual([8, 1]);
  });

  it('does not submit remaining long-text batches after cancellation', async () => {
    const controller = new AbortController();
    const mock = mockModel((body) => {
      controller.abort();
      return submittedBlocks(body).map(({ blockId, text }) => ({ blockId, text }));
    });
    const result = await createProvider().translate({ ...request, batch: { ...request.batch, blocks: [
      { blockId: 'long', text: 'Hello world. '.repeat(700), priority: 'visible' },
    ] } }, controller.signal);
    expect(result).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects unsecured remote HTTP endpoints before constructing a model', () => {
    expect(createTranslationProvider({ model: { provider: 'openai-compatible', model: 'test', baseUrl: 'http://example.test/v1' }, apiKey: 'test-key' })).toMatchObject({
      ok: false, error: { code: 'NOT_CONFIGURED' },
    });
    expect(createTranslationProvider({ model: { provider: 'ollama', model: 'test' } }).ok).toBe(true);
  });

  it('retries transient model errors once and tests the actual structured-output path', async () => {
    const mock = mockModel([429, [{ blockId: 'test', text: '你好' }]]);
    expect(await createProvider().testConnection()).toEqual({ ok: true, data: undefined });
    expect(mock.fetch).toHaveBeenCalledTimes(2);
  });

  it('returns a safe authorization error without retrying or disclosing the vendor body', async () => {
    const mock = mockModel([401]);
    const result = await createProvider().testConnection();
    expect(result).toMatchObject({ ok: false, error: { code: 'MODEL_ERROR' } });
    expect(JSON.stringify(result)).not.toContain('private provider detail');
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it('stops a cancelled request before the first model call', async () => {
    const mock = mockModel([]);
    const controller = new AbortController();
    controller.abort();
    expect(await createProvider().translate(request, controller.signal)).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('uses native structured output for supported official OpenAI models', async () => {
    const mock = mockModel([[{ blockId: 'test', text: '你好' }]]);
    const result = createTranslationProvider({ model: { provider: 'openai', model: 'gpt-4o-mini' }, apiKey: 'test-key' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(await result.data.testConnection()).toEqual({ ok: true, data: undefined });
    expect(mock.bodies[0]!.response_format?.type).toBe('json_schema');
    expect(mock.bodies[0]!.tools ?? []).toEqual([]);
  });
});
