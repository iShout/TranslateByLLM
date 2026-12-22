import { ChatOpenAI } from '@langchain/openai';
import { MultipleStructuredOutputsError, StructuredOutputParsingError } from 'langchain';
import { getModelBaseUrl, getModelEndpoint, getModelProvider } from '../../shared/contracts/providers';
import { hasReadableMarkupText, parseTranslationMarkup, validateTranslationMarkup } from '../../shared/contracts/markup';
import type { ExtensionError, Result } from '../../shared/contracts/result';
import type { ModelConfiguration, TranslationPreferences } from '../../shared/contracts/settings';
import type { BlockTranslation, TranslationBatch, TranslationBatchResult, TranslationBlock } from '../../shared/contracts/translation';
import { createTranslationHarness, InvalidModelTranslationError, type ModelTranslationOutput } from './harness';
import { planMarkupTranslation } from './chunking';

/** Background 提供的单次模型连接配置，仅在可信执行环境内使用。 */
export interface ModelConnectionOptions {
  model: ModelConfiguration;
  apiKey?: string;
}

export interface TranslationRequest {
  batch: TranslationBatch;
  preferences: Pick<
    TranslationPreferences,
    'targetLanguage' | 'style' | 'preserveProperNouns' | 'terminology'
  >;
}

/** AI 翻译引擎的统一调用边界，由各模型服务商适配器实现。 */
export interface TranslationProvider {
  testConnection(signal?: AbortSignal): Promise<Result<void>>;

  /** 校验译文与请求区块的对应关系，按原任务和区块标识返回结果。 */
  translate(
    request: TranslationRequest,
    signal?: AbortSignal,
  ): Promise<Result<TranslationBatchResult>>;
}

/** 根据模型连接配置创建提供商，由 Background 管理返回的实例。 */
export type TranslationProviderFactory = (
  connection: ModelConnectionOptions,
) => Result<TranslationProvider>;

const cancelledError: ExtensionError = { code: 'CANCELLED', message: '翻译请求已取消。' };
const invalidTranslationError: ExtensionError = { code: 'INVALID_TRANSLATION', message: '模型返回的区块、占位符或文本不符合翻译协议。' };
const invalidChunkError: ExtensionError = { code: 'INVALID_REQUEST', message: '待翻译区块无法安全拆分。' };
const maxModelCharacters = 6000;
const maxModelBlocks = 8;

function classifyError(error: unknown, signal?: AbortSignal): ExtensionError {
  if (signal?.aborted) return cancelledError;
  if (error instanceof InvalidModelTranslationError || error instanceof StructuredOutputParsingError || error instanceof MultipleStructuredOutputsError) {
    return invalidTranslationError;
  }

  const details = error && typeof error === 'object' ? error as { status?: number; name?: string; code?: string } : {};
  if (details.status === 401 || details.status === 403) {
    return { code: 'MODEL_ERROR', message: '模型服务拒绝访问，请检查 API Key、账户权限和服务地址。' };
  }
  if (details.status === 404) {
    return { code: 'MODEL_ERROR', message: '模型或接口不存在，请检查模型名称和 Base URL。' };
  }
  if (details.status === 400 || details.status === 422) {
    return { code: 'MODEL_ERROR', message: '模型服务不支持当前请求，请检查模型配置及结构化输出能力。' };
  }
  if (details.status === 429) {
    return { code: 'MODEL_ERROR', message: '模型服务限流，请稍后重试。', retryable: true };
  }
  if (details.status === 408 || (details.status !== undefined && details.status >= 500) ||
    ['APIConnectionError', 'APIConnectionTimeoutError', 'TimeoutError', 'AbortError'].includes(details.name ?? '') ||
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes(details.code ?? '')) {
    return { code: 'MODEL_ERROR', message: '模型服务暂时无法连接或响应超时，请检查网络后重试。', retryable: true };
  }
  // Vendor error bodies can contain credentials, submitted text or other private data.
  return { code: 'MODEL_ERROR', message: '模型调用失败，请检查服务配置及连接。' };
}

function waitForRetry(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timeout = setTimeout(done, 500);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function invokeWithRetry(
  invoke: () => Promise<ModelTranslationOutput>,
  signal?: AbortSignal,
): Promise<Result<ModelTranslationOutput>> {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return { ok: false, error: cancelledError };
    try {
      const data = await invoke();
      return signal?.aborted ? { ok: false, error: cancelledError } : { ok: true, data };
    } catch (cause) {
      const error = classifyError(cause, signal);
      if (!error.retryable || attempt === 1) return { ok: false, error };
      await waitForRetry(signal);
    }
  }
}

function acceptValidBlocks(
  requested: TranslationBlock[],
  output: ModelTranslationOutput,
  accepted: Map<string, string>,
): TranslationBlock[] {
  const expected = new Set(requested.map(({ blockId }) => blockId));
  const translations = new Map<string, string>();
  const duplicateIds = new Set<string>();
  for (const { blockId, text } of output.blocks) {
    if (!expected.has(blockId)) continue;
    if (translations.has(blockId)) duplicateIds.add(blockId);
    translations.set(blockId, text);
  }

  return requested.filter((block) => {
    const text = translations.get(block.blockId);
    if (text === undefined || duplicateIds.has(block.blockId) || !validateTranslationMarkup(block.text, text)) return true;
    accepted.set(block.blockId, text);
    return false;
  });
}

type BlockPlan = {
  fragments: TranslationBlock[];
  join: (translations: readonly string[]) => string;
};

function uniqueFragmentId(blockId: string, index: number, allocatedIds: Set<string>): string {
  let fragmentId = `${blockId}#part-${index + 1}`;
  while (allocatedIds.has(fragmentId)) fragmentId += '#';
  allocatedIds.add(fragmentId);
  return fragmentId;
}

function planBlocks(blocks: TranslationBlock[], sourceIds: Set<string>) {
  const plans = new Map<string, BlockPlan>();
  const rejected = new Map<string, ExtensionError>();
  const accepted = new Map<string, string>();
  const modelBlocks: TranslationBlock[] = [];
  const allocatedIds = new Set(sourceIds);

  for (const block of blocks) {
    try {
      const plan = planMarkupTranslation(block.text, maxModelCharacters);
      if (plan.fragments.some((text) => !text || text.length > maxModelCharacters || !parseTranslationMarkup(text))) {
        throw new Error('Invalid translation fragment');
      }
      const fragments = plan.fragments.map((text, index) => ({
        ...block,
        blockId: block.text.length > maxModelCharacters || plan.fragments.length > 1
          ? uniqueFragmentId(block.blockId, index, allocatedIds)
          : block.blockId,
        text,
      }));

      plans.set(block.blockId, { fragments, join: plan.join });
      for (const fragment of fragments) {
        // Punctuation, whitespace and protected-only markup have no language to translate.
        if (hasReadableMarkupText(fragment.text)) modelBlocks.push(fragment);
        else accepted.set(fragment.blockId, fragment.text);
      }
    } catch {
      plans.delete(block.blockId);
    }
  }

  return { plans, rejected, accepted, modelBlocks };
}

function groupModelBatches(blocks: TranslationBlock[]): TranslationBlock[][] {
  const batches: TranslationBlock[][] = [];
  let current: TranslationBlock[] = [];
  let characters = 0;
  for (const block of blocks) {
    if (current.length && (current.length === maxModelBlocks || characters + block.text.length > maxModelCharacters)) {
      batches.push(current);
      current = [];
      characters = 0;
    }
    current.push(block);
    characters += block.text.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

function combineBlock(
  block: TranslationBlock,
  plan: BlockPlan | undefined,
  accepted: Map<string, string>,
  rejected: Map<string, ExtensionError>,
): BlockTranslation {
  if (!plan) return { blockId: block.blockId, status: 'failed', error: invalidChunkError };
  const missing = plan.fragments.find(({ blockId }) => !accepted.has(blockId));
  if (missing) return { blockId: block.blockId, status: 'failed', error: rejected.get(missing.blockId) ?? invalidTranslationError };

  try {
    const text = plan.join(plan.fragments.map(({ blockId }) => accepted.get(blockId)!));
    if (validateTranslationMarkup(block.text, text)) return { blockId: block.blockId, status: 'translated', text };
  } catch {
    // A merge failure must leave the whole original DOM block unchanged.
  }
  return { blockId: block.blockId, status: 'failed', error: invalidTranslationError };
}

/** Create the configured Chat Completions adapter and actual DeepAgent harness. */
export function createTranslationProvider(connection: ModelConnectionOptions): Result<TranslationProvider> {
  const provider = getModelProvider(connection.model.provider);
  const modelName = connection.model.model.trim();
  const baseUrl = getModelBaseUrl(connection.model);
  const url = getModelEndpoint(connection.model);
  if (!url) return { ok: false, error: { code: 'NOT_CONFIGURED', message: '远程模型接口须使用 HTTPS，本地模型可使用 HTTP。' } };
  if (!provider || !modelName) {
    return { ok: false, error: { code: 'NOT_CONFIGURED', message: '请选择支持的模型服务商并填写模型名称。' } };
  }
  if (provider.requiresApiKey && !connection.apiKey?.trim()) {
    return { ok: false, error: { code: 'NOT_CONFIGURED', message: '请填写此模型服务所需的 API Key。' } };
  }

  let invoke: ReturnType<typeof createTranslationHarness>;
  try {
    const model = new ChatOpenAI({
      model: modelName,
      apiKey: connection.apiKey?.trim() || 'ollama',
      configuration: { baseURL: baseUrl, dangerouslyAllowBrowser: true, fetchOptions: { redirect: 'error' } },
      useResponsesApi: false,
      maxRetries: 0,
      timeout: 25_000,
    });
    const nativeOutput = provider.id === 'openai' && url.hostname === 'api.openai.com' &&
      /^(gpt-4o|gpt-4\.1|gpt-[56]|o[34])(?:-|$)/.test(modelName);
    invoke = createTranslationHarness(model, nativeOutput);
  } catch {
    return { ok: false, error: { code: 'MODEL_ERROR', message: '无法创建模型翻译引擎，请检查模型配置。' } };
  }

  const translate = async (request: TranslationRequest, signal?: AbortSignal): Promise<Result<TranslationBatchResult>> => {
    if (signal?.aborted) return { ok: false, error: cancelledError };
    const { batch } = request;
    const ids = new Set(batch.blocks.map(({ blockId }) => blockId));
    if (ids.size !== batch.blocks.length || ids.size === 0 ||
      batch.blocks.some(({ text }) => !parseTranslationMarkup(text))) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '待翻译区块的 ID 或占位符结构无效。' } };
    }

    const { plans, rejected, accepted, modelBlocks } = planBlocks(batch.blocks, ids);
    const modelBatches = groupModelBatches(modelBlocks);
    for (const modelBatch of modelBatches) {
      let pending = modelBatch;
      let failure = invalidTranslationError;
      for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
        const response = await invokeWithRetry(() => invoke(request, pending, attempt > 0, signal), signal);
        if (!response.ok) {
          if (response.error.code === 'CANCELLED') return response;
          failure = response.error;
          if (failure.code !== 'INVALID_TRANSLATION') {
            if (modelBatches.length === 1 && attempt === 0 && accepted.size === 0 &&
              batch.blocks.every(({ text }) => text.length <= maxModelCharacters)) return response;
            break;
          }
          continue;
        }
        pending = acceptValidBlocks(pending, response.data, accepted);
        failure = invalidTranslationError;
      }
      for (const { blockId } of pending) rejected.set(blockId, failure);

      // Authentication or unsupported configuration errors will also affect the
      // remaining sub-batches. Return completed blocks and stop sending requests.
      if (failure.code !== 'INVALID_TRANSLATION' && !failure.retryable) {
        for (const { blockId } of modelBlocks) {
          if (!accepted.has(blockId) && !rejected.has(blockId)) rejected.set(blockId, failure);
        }
        break;
      }
    }

    if (signal?.aborted) return { ok: false, error: cancelledError };
    return {
      ok: true,
      data: {
        jobId: batch.jobId,
        pageId: batch.pageId,
        batchId: batch.batchId,
        blocks: batch.blocks.map((block) => combineBlock(block, plans.get(block.blockId), accepted, rejected)),
      },
    };
  };

  return {
    ok: true,
    data: {
      translate,
      async testConnection(signal) {
        // A synthetic translation also verifies the selected model's structured-output support.
        const response = await translate({
          batch: {
            jobId: 'connection-test', pageId: 'connection-test', batchId: 'connection-test',
            page: { title: 'Connection test', sourceLanguage: 'en' },
            blocks: [{ blockId: 'test', text: 'Hello', priority: 'visible' }],
          },
          preferences: { targetLanguage: 'zh-CN', style: 'natural', preserveProperNouns: true, terminology: [] },
        }, signal);
        if (!response.ok) return response;
        const block = response.data.blocks[0];
        return block?.status === 'translated'
          ? { ok: true, data: undefined }
          : { ok: false, error: block?.error ?? invalidTranslationError };
      },
    },
  };
}
