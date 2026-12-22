import { validateTranslationMarkup } from '../../shared/contracts/markup';
import { getModelBaseUrl } from '../../shared/contracts/providers';
import { failure, type Result } from '../../shared/contracts/result';
import type { BlockTranslation, TranslationBatch, TranslationBatchResult } from '../../shared/contracts/translation';
import type { CacheScope, TranslationCache } from './contracts';
import { sessionPrefix } from './session';

export async function cacheKeys(scope: CacheScope, batch: TranslationBatch) {
  const { model, preferences, origin, sessionId } = scope;
  const encoder = new TextEncoder();
  return Promise.all(batch.blocks.map(async (block) => {
    // Adjacent paragraphs change with viewport and incremental extraction.
    // Navigation labels follow the site, other text follows its article/section.
    const context = block.navigation ? 'navigation' : [batch.page.title, block.context?.heading];
    const source = JSON.stringify([1, origin, model.provider, getModelBaseUrl(model), model.model,
      preferences, batch.page.sourceLanguage, context, block.text]);
    const hash = await crypto.subtle.digest('SHA-256', encoder.encode(source));
    return sessionPrefix(sessionId) + btoa(String.fromCharCode(...new Uint8Array(hash)));
  }));
}

export async function translateWithCache(
  cache: TranslationCache,
  scope: CacheScope,
  batch: TranslationBatch,
  current: () => boolean,
  translate: (pending: TranslationBatch) => Promise<Result<TranslationBatchResult>>,
): Promise<Result<TranslationBatchResult>> {
  const keys = await cacheKeys(scope, batch).catch(() => []);
  const hits = keys.length ? await cache.read(keys) : new Map<string, string>();
  const output = new Map<string, BlockTranslation>();
  const misses = batch.blocks.filter(({ blockId, text }, i) => {
    const cached = hits.get(keys[i]!);
    if (!cached || !validateTranslationMarkup(text, cached)) return true;
    output.set(blockId, { blockId, status: 'translated', text: cached });
    return false;
  });
  const { jobId, pageId, batchId } = batch;
  if (!current()) return failure('CANCELLED', '翻译任务已取消。');
  if (misses.length) {
    const result = await translate({ ...batch, blocks: misses });
    if (!current()) return failure('CANCELLED', '翻译任务已取消。');
    if (!result.ok) {
      if (!output.size || result.error.code === 'CANCELLED') return result;
      for (const { blockId } of misses) output.set(blockId, { blockId, status: 'failed', error: result.error });
    } else {
      const data = result.data;
      const translated = new Map(data.blocks.map((block) => [block.blockId, block]));
      if (data.jobId !== jobId || data.pageId !== pageId || data.batchId !== batchId ||
        translated.size !== misses.length || data.blocks.length !== misses.length ||
        misses.some(({ blockId }) => !translated.has(blockId))) {
        return failure('INVALID_TRANSLATION', '译文与当前网页区块不匹配。');
      }
      const added = new Map<string, string>();
      batch.blocks.forEach(({ blockId, text }, i) => {
        const block = translated.get(blockId);
        if (!block) return;
        output.set(blockId, block);
        const key = keys[i];
        if (key && block.status === 'translated' && validateTranslationMarkup(text, block.text)) {
          added.set(key, block.text);
        }
      });
      if (added.size) await cache.write(added, current);
    }
  }
  if (!current()) return failure('CANCELLED', '翻译任务已取消。');
  return { ok: true, data: { jobId, pageId, batchId, blocks: batch.blocks.map(({ blockId }) => output.get(blockId)!) } };
}
