import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../shared/contracts/settings';
import type { TranslationBatch } from '../../shared/contracts/translation';
import { SessionCache, sessionPrefix } from './session';
import { cacheKeys, translateWithCache } from './translate';

const storage = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async () => Object.fromEntries(data)),
    set: vi.fn(async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) data.set(key, structuredClone(value));
    }),
    remove: vi.fn(async (keys: string[]) => keys.forEach(key => data.delete(key))),
  };
});
vi.mock('wxt/browser', () => ({ browser: { storage: { session: storage } } }));
beforeEach(() => storage.data.clear());

const scope = {
  origin: 'https://docs.example.com', sessionId: 'tab-one',
  model: { provider: 'openai', model: 'test' }, preferences: DEFAULT_SETTINGS.translation,
};
const batch: TranslationBatch = {
  jobId: 'a', pageId: 'p', batchId: 'b', page: { title: 'Local server' },
  blocks: [
    { blockId: '1', text: 'Docs', navigation: true, priority: 'visible' },
    { blockId: '2', text: 'Read <m1>this</m1>', priority: 'visible', context: { heading: 'Install' } },
  ],
};
const current = () => true;

it('scopes cached text to the tab session, site and translation configuration, retaining stable navigation', async () => {
  const original = await cacheKeys(scope, batch);
  for (const updated of [
    { ...scope, sessionId: 'tab-two' },
    { ...scope, origin: 'https://other.example.com' },
    { ...scope, preferences: { ...scope.preferences, targetLanguage: 'fr' } },
    { ...scope, model: { ...scope.model, model: 'other' } },
    { ...scope, model: { ...scope.model, baseUrl: 'https://elsewhere.example.com' } },
  ]) {
    const keys = await cacheKeys(updated, batch);
    expect(keys.some(key => original.includes(key))).toBe(false);
  }
  const next = await cacheKeys(scope, { ...batch, page: { title: 'New article' } });
  expect(next[0]).toBe(original[0]);
  expect(next[1]).not.toBe(original[1]);
});

it('evicts least recently used entries and clears only the requested session', async () => {
  const cache = new SessionCache(700);
  const a = sessionPrefix('a') + '1';
  const b = sessionPrefix('b') + '1';
  const c = sessionPrefix('b') + '2';
  await cache.write(new Map([[a, 'A'], [b, 'B']]), current);
  await cache.read([a]);
  await cache.write(new Map([[c, 'C']]), current);
  expect(await cache.read([a, b, c])).toEqual(new Map([[a, 'A'], [c, 'C']]));
  await cache.clearSession('b');
  expect(await new SessionCache().read([a, b, c])).toEqual(new Map([[a, 'A']]));
});

it('only caches valid markup, rebinds IDs and keeps hits on a partial request failure', async () => {
  const cache = new SessionCache();
  await translateWithCache(cache, scope, batch, current, async () => ({ ok: true, data: {
    ...batch, blocks: [
      { blockId: '1', status: 'translated', text: '文档' },
      { blockId: '2', status: 'translated', text: '缺少标记' },
    ],
  } }));
  expect(storage.data.size).toBe(1);
  const next = { ...batch, jobId: 'new', blocks: batch.blocks.map(b => ({ ...b, blockId: 'new' + b.blockId })) };
  const response = await translateWithCache(cache, scope, next, current, async pending => {
    expect(pending.blocks).toEqual([next.blocks[1]]);
    return { ok: false, error: { code: 'MODEL_ERROR', message: 'offline' } };
  });
  expect(response).toMatchObject({ ok: true, data: { jobId: 'new', blocks: [
    { blockId: 'new1', status: 'translated', text: '文档' },
    { blockId: 'new2', status: 'failed' },
  ] } });
});

it('survives storage errors and discards a late response after cancellation', async () => {
  const cache = new SessionCache();
  storage.get.mockRejectedValueOnce(new Error('Storage unavailable'));
  storage.set.mockRejectedValueOnce(new Error('Quota'));
  let live = true;
  const reply = async () => ({ ok: true as const, data: { ...batch, blocks: batch.blocks.map(block =>
    ({ blockId: block.blockId, status: 'translated' as const, text: block.text })) } });
  expect((await translateWithCache(cache, scope, batch, current, reply)).ok).toBe(true);
  const late = await translateWithCache(cache, scope, batch, () => live, async () => {
    live = false;
    return reply();
  });
  expect(late).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
  expect(storage.data.size).toBe(0);
});
