import type { PageMessage } from '../../shared/contracts/messages';
import type { Result } from '../../shared/contracts/result';
import type { TranslationPreferences } from '../../shared/contracts/settings';
import type {
  PageContext,
  TranslationBatch,
  TranslationBatchResult,
  TranslationBlock,
  TranslationStatus,
} from '../../shared/contracts/translation';

/** A run of siblings and every inline parent whose children may be rearranged. */
export interface DomSnapshot {
  nodes: ChildNode[];
  children: Map<Element, ChildNode[]>;
  text: Map<Text, string>;
}

/** DOM references in this structure never leave the content script. */
export interface DomBlock {
  block: TranslationBlock;
  container: Element;
  markers: Map<string, ChildNode>;
  original: DomSnapshot;
  leadingWhitespace: string;
  trailingWhitespace: string;
}

export interface PageSnapshot {
  pageId: string;
  page: PageContext;
  blocks: readonly DomBlock[];
}

/** Transport between the page translation controller and the Background Service Worker. */
export interface PageTranslationTransport {
  translateBatch(batch: TranslationBatch): Promise<Result<TranslationBatchResult>>;
  reportStatus(status: Extract<PageMessage, { type: 'page.reportStatus' }>['status']): Promise<Result<null>>;
}

/** Document-scoped lifecycle for extraction, translation, safe rendering and restoration. */
export interface PageTranslationController {
  getStatus(): TranslationStatus;
  start(jobId: string, preferences: TranslationPreferences, maxConcurrency: number, reuse?: boolean): Result<TranslationStatus>;
  cancel(jobId: string): Result<TranslationStatus>;
  restore(): Result<TranslationStatus>;
  restoreAsync(): Promise<Result<TranslationStatus>>;
}
