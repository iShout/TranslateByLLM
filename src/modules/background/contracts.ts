import type { Result } from '../../shared/contracts/result';
import type {
  TranslationBatch,
  TranslationBatchResult,
  TranslationStatus,
} from '../../shared/contracts/translation';

/** Background 协调当前标签页中的翻译任务及批次生命周期。 */
export interface TranslationCoordinator {
  start(tabId: number): Promise<Result<TranslationStatus>>;
  cancel(tabId: number): Promise<Result<TranslationStatus>>;
  restore(tabId: number): Promise<Result<TranslationStatus>>;
  getStatus(tabId: number): Promise<Result<TranslationStatus>>;
  translateBatch(tabId: number, batch: TranslationBatch): Promise<Result<TranslationBatchResult>>;
  reportStatus(tabId: number, status: TranslationStatus): Promise<Result<null>>;
}
