import type { ExtensionError, Result } from '../../shared/contracts/result';
import type { TranslationPreferences } from '../../shared/contracts/settings';
import { translationBatchResultSchema, type TranslationBatch, type TranslationStatus } from '../../shared/contracts/translation';
import type { DomBlock, DomSnapshot, PageTranslationController, PageTranslationTransport } from './contracts';
import { extractPageAsync, isBlockBoundary, isProtectedElement, semanticContainer } from './extract';
import { applyTranslation, matchesSnapshot, restoreBlock, type AppliedBlock } from './render';
import { routeKey } from './route';
import { yieldToPage } from './yield';

type Progress = NonNullable<TranslationStatus['progress']>;

interface TrackedBlock {
  dom: DomBlock;
  snapshot: DomSnapshot;
  applied?: AppliedBlock;
}

interface PageRun {
  jobId: string;
  pageId: string;
  url: string;
  maxConcurrency: number;
  stopped: boolean;
  processing: boolean;
  progress: Progress;
  firstError?: ExtensionError;
  staleFailure: boolean;
  nextBlockId: number;
  nextBatchId: number;
  observer?: MutationObserver;
  timer?: ReturnType<typeof setTimeout>;
  pending: MutationRecord[];
  tracks: Set<TrackedBlock>;
  owners: WeakMap<Node, TrackedBlock>;
}

const priorityOrder = { visible: 0, nearby: 1, offscreen: 2 };
const maxBatchBlocks = 8;
const maxBatchCharacters = 6000;
const mutationDelay = 40;

function groupBlocks(blocks: readonly TrackedBlock[]): TrackedBlock[][] {
  const sorted = [...blocks].sort((a, b) => priorityOrder[a.dom.block.priority] - priorityOrder[b.dom.block.priority]);
  const groups: TrackedBlock[][] = [];
  let current: TrackedBlock[] = [];
  let characters = 0;

  for (const block of sorted) {
    const length = block.dom.block.text.length;
    if (current.length && (current.length >= maxBatchBlocks || characters + length > maxBatchCharacters)) {
      groups.push(current);
      current = [];
      characters = 0;
    }
    current.push(block);
    characters += length;
  }
  if (current.length) groups.push(current);
  return groups;
}

function internalError(error: unknown): ExtensionError {
  return { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : '网页翻译任务执行失败。' };
}

function* snapshotNodes(snapshot: DomSnapshot): Iterable<ChildNode> {
  yield* snapshot.nodes;
  for (const nodes of snapshot.children.values()) yield* nodes;
}

/** A host may append to an existing translated node; such mixed text cannot safely be sent as original. */
function hasRenderedText(node: Text, originalOutput: string): boolean {
  const previous = originalOutput.trim();
  const current = node.data.trim();
  if (!previous || !current) return false;
  if (current.includes(previous) || previous.includes(current)) return true;

  // Retaining a meaningful prefix or suffix also indicates a partial edit to our output.
  const minimum = Math.min(previous.length, Math.max(4, Math.ceil(previous.length / 2)));
  return current.startsWith(previous.slice(0, minimum)) || current.endsWith(previous.slice(-minimum));
}

function hasLiveOutput(applied: AppliedBlock): boolean {
  return [...applied.rendered.text].some(([node, text]) => node.isConnected && hasRenderedText(node, text));
}

export class DocumentTranslationController implements PageTranslationController {
  private status: TranslationStatus = { state: 'idle' };
  private run?: PageRun;
  private applied = new Set<AppliedBlock>();
  // SPA routers may temporarily detach rendered nodes and then insert them on a later route.
  private readonly outputBlocks = new WeakMap<Text, AppliedBlock>();
  private generation = 0;

  constructor(private readonly document: Document, private readonly transport: PageTranslationTransport) {}

  getStatus(): TranslationStatus {
    if (this.run && !this.run.stopped) this.isActive(this.run);
    return this.status;
  }

  start(jobId: string, preferences: TranslationPreferences, maxConcurrency: number, reuse = false): Result<TranslationStatus> {
    if (this.run?.jobId === jobId) return { ok: true, data: this.getStatus() };
    if (preferences.displayMode === 'bilingual') {
      return { ok: false, error: { code: 'NOT_IMPLEMENTED', message: '当前版本暂不支持双语显示。' } };
    }

    this.invalidateRun();
    const run: PageRun = {
      jobId,
      pageId: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      url: routeKey(this.document.location.href),
      maxConcurrency,
      stopped: false,
      processing: true,
      progress: { total: 0, translated: 0, failed: 0 },
      staleFailure: false,
      nextBlockId: 0,
      nextBatchId: 0,
      pending: [],
      tracks: new Set(),
      owners: new WeakMap(),
    };
    this.run = run;
    this.status = { state: 'starting', jobId, pageId: run.pageId, progress: { ...run.progress } };
    // Let Background receive the pageId before scanning or submitting batches.
    run.timer = setTimeout(() => { void this.process(run, true, reuse); }, 0);
    return { ok: true, data: this.status };
  }

  cancel(jobId: string): Result<TranslationStatus> {
    const run = this.run;
    if (run?.jobId === jobId && !run.stopped) this.cancelRun(run);
    return { ok: true, data: this.getStatus() };
  }

  /** Kept for synchronous consumers; the browser command uses cooperative restoreAsync. */
  restore(): Result<TranslationStatus> {
    this.invalidateRun();
    for (const applied of [...this.applied].reverse()) this.restoreApplied(applied);
    return this.restorationResult();
  }

  async restoreAsync(): Promise<Result<TranslationStatus>> {
    const generation = this.invalidateRun();
    await this.restoreInChunks(() => this.generation === generation);
    if (this.generation !== generation) {
      return { ok: false, error: { code: 'CANCELLED', message: '恢复任务已取消。' } };
    }
    return this.restorationResult();
  }

  private invalidateRun(): number {
    if (this.run) this.stop(this.run);
    this.run = undefined;
    return ++this.generation;
  }

  private restoreApplied(applied: AppliedBlock): boolean {
    try {
      if (!restoreBlock(applied) && hasLiveOutput(applied)) return false;
    } catch {
      if (hasLiveOutput(applied)) return false;
    }
    this.applied.delete(applied);
    return true;
  }

  private async restoreInChunks(isCurrent: () => boolean): Promise<void> {
    let count = 0;
    let started = performance.now();
    for (const applied of [...this.applied].reverse()) {
      if (!isCurrent()) return;
      this.restoreApplied(applied);
      if (++count >= 20 || performance.now() - started >= 8) {
        await yieldToPage(this.document, true);
        count = 0;
        started = performance.now();
      }
    }
  }

  private restorationResult(): Result<TranslationStatus> {
    if (this.applied.size) {
      const error = { code: 'INVALID_TRANSLATION', message: '部分页面内容已发生变化，请刷新页面后重试。' } as const;
      this.status = { ...this.status, state: 'failed', error };
      return { ok: false, error };
    }
    this.status = { state: 'idle' };
    return { ok: true, data: this.status };
  }

  private stop(run: PageRun) {
    run.stopped = true;
    run.observer?.disconnect();
    if (run.timer !== undefined) clearTimeout(run.timer);
    run.pending = [];
    run.tracks.clear();
    run.owners = new WeakMap();
  }

  private cancelRun(run: PageRun, error?: ExtensionError) {
    this.stop(run);
    void this.report(run, 'cancelled', error);
  }

  private isActive(run: PageRun): boolean {
    if (this.run !== run || run.stopped) return false;
    if (run.url === routeKey(this.document.location.href)) return true;
    this.cancelRun(run);
    return false;
  }

  private recordFailure(run: PageRun, count: number, error: ExtensionError) {
    run.progress.failed += count;
    run.firstError ??= error;
  }

  private async report(run: PageRun, state: TranslationStatus['state'], error?: ExtensionError): Promise<Result<null>> {
    if (this.run !== run) return { ok: false, error: { code: 'CANCELLED', message: '翻译任务已取消。' } };
    const status = { state, jobId: run.jobId, pageId: run.pageId, progress: { ...run.progress }, error };
    this.status = status;
    try {
      return await this.transport.reportStatus(status);
    } catch (cause) {
      return { ok: false, error: internalError(cause) };
    }
  }

  private observe(run: PageRun) {
    const Observer = this.document.defaultView!.MutationObserver;
    run.observer = new Observer((records) => this.queueMutations(run, records));
    run.observer.observe(this.document.documentElement, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'translate', 'contenteditable'],
    });
  }

  private queueMutations(run: PageRun, records: MutationRecord[]) {
    if (!records.length || !this.isActive(run)) return;
    for (const record of records) run.pending.push(record);
    this.scheduleMutations(run);
  }

  private scheduleMutations(run: PageRun) {
    if (run.processing || run.timer !== undefined || !run.pending.length || !this.isActive(run)) return;
    run.timer = setTimeout(() => { void this.process(run, false); }, mutationDelay);
  }

  /** The observer sees host mutations, but not the synchronous child-list writes we make ourselves. */
  private mutateBlock<T>(run: PageRun, block: DomBlock, mutate: () => T): T {
    const observer = run.observer;
    if (!observer) return mutate();
    this.queueMutations(run, observer.takeRecords());
    const parents = new Set<Element>([block.container, ...block.original.children.keys()]);
    try {
      return mutate();
    } finally {
      this.queueMutations(run, observer.takeRecords().filter((record) =>
        record.type !== 'childList' || !parents.has(record.target as Element)));
    }
  }

  private index(run: PageRun, track: TrackedBlock) {
    for (const node of snapshotNodes(track.snapshot)) run.owners.set(node, track);
  }

  private unindex(run: PageRun, track: TrackedBlock) {
    for (const node of snapshotNodes(track.snapshot)) {
      if (run.owners.get(node) === track) run.owners.delete(node);
    }
  }

  private ownerOf(run: PageRun, node: Node | null): TrackedBlock | undefined {
    for (let current = node; current; current = current.parentNode) {
      const owner = run.owners.get(current);
      if (owner) return owner;
    }
  }

  private skipNode(run: PageRun, node: Node): boolean {
    if (run.owners.has(node)) return true;
    if (node.nodeType !== Node.TEXT_NODE) return false;
    const text = node as Text;
    const applied = this.outputBlocks.get(text);
    const output = applied?.rendered.text.get(text);
    if (!applied || !output || !hasRenderedText(text, output)) return false;
    // A previously detached subtree can become live again after its strong references were dropped.
    if (!this.applied.has(applied) && matchesSnapshot(applied.block, applied.rendered)) {
      this.applied.add(applied);
      this.trackApplied(run, applied);
    }
    return true;
  }

  private async registerBlocks(run: PageRun, blocks: readonly DomBlock[]): Promise<TrackedBlock[]> {
    const tracks: TrackedBlock[] = [];
    let count = 0;
    let started = performance.now();
    for (const dom of blocks) {
      if (matchesSnapshot(dom, dom.original) && ![...snapshotNodes(dom.original)].some((node) => this.skipNode(run, node))) {
        const track: TrackedBlock = { dom, snapshot: dom.original };
        run.tracks.add(track);
        this.index(run, track);
        tracks.push(track);
      }
      if (++count >= 100 || performance.now() - started >= 8) {
        await yieldToPage(this.document);
        if (!this.isActive(run)) return [];
        count = 0;
        started = performance.now();
      }
    }
    return tracks;
  }

  /** Resolve changes to independent new subtrees, or to the closest affected semantic container. */
  private async affectedRoots(run: PageRun, records: MutationRecord[]): Promise<Element[]> {
    const roots = new Set<Element>();
    const touched = new Set<TrackedBlock>();
    const force = new Set<TrackedBlock>();
    const addRoot = (node: Node) => {
      const root = semanticContainer(node);
      if (root) roots.add(root);
    };
    const touch = (node: Node | null, refresh = false) => {
      const owner = this.ownerOf(run, node);
      if (owner) {
        touched.add(owner);
        if (refresh) force.add(owner);
      }
    };

    let count = 0;
    let started = performance.now();
    for (const record of records) {
      const owner = this.ownerOf(run, record.target);
      if (owner) {
        touched.add(owner);
        // A previously opaque inline node may now contain translatable text.
        const element = record.target.nodeType === Node.ELEMENT_NODE
          ? record.target as Element : record.target.parentElement;
        if (element && element !== owner.dom.container && !owner.snapshot.children.has(element)
          && !owner.snapshot.text.has(record.target as Text) && !isProtectedElement(element)) force.add(owner);
      }

      if (record.type !== 'childList') {
        addRoot(record.target);
      } else {
        const added = Array.from(record.addedNodes);
        const removed = Array.from(record.removedNodes);
        const independent = [...added, ...removed].every((node) =>
          node.nodeType === Node.ELEMENT_NODE && isBlockBoundary(node as Element));
        const mergesRuns = removed.length > 0 && Boolean(this.ownerOf(run, record.previousSibling))
          && Boolean(this.ownerOf(run, record.nextSibling));

        if (independent && !owner && !mergesRuns) {
          for (const node of added) roots.add(node as Element);
        } else {
          addRoot(record.target);
          touch(record.previousSibling, true);
          touch(record.nextSibling, true);
          for (const node of added) {
            if (node.parentNode === record.target) {
              touch(node.previousSibling, true);
              touch(node.nextSibling, true);
            }
          }
        }
        for (const node of removed) touch(node);
      }

      if (++count >= 100 || performance.now() - started >= 8) {
        await yieldToPage(this.document);
        if (!this.isActive(run)) return [];
        count = 0;
        started = performance.now();
      }
    }

    for (const track of run.tracks) {
      if (!track.dom.container.isConnected || touched.has(track)) {
        const current = matchesSnapshot(track.dom, track.snapshot);
        if (!current || force.has(track)) {
          if (track.applied) {
            this.mutateBlock(run, track.dom, () => this.restoreApplied(track.applied!));
          }
          this.unindex(run, track);
          run.tracks.delete(track);
          if (track.dom.container.isConnected) roots.add(track.dom.container);
        }
      }
      if (++count >= 100 || performance.now() - started >= 8) {
        await yieldToPage(this.document);
        if (!this.isActive(run)) return [];
        count = 0;
        started = performance.now();
      }
    }
    const connected = new Set([...roots].filter((root) => this.document.body?.contains(root)));
    return [...connected].filter((root) => {
      for (let parent = root.parentElement; parent; parent = parent.parentElement) {
        if (connected.has(parent)) return false;
      }
      return true;
    });
  }

  private async settleWave(run: PageRun) {
    if (!this.isActive(run)) return;
    const state = run.progress.failed > 0 && run.progress.translated === 0 ? 'failed' : 'translated';
    // An obsolete first result may already have a host mutation waiting to be rescanned.
    if (state === 'failed' && run.staleFailure && run.pending.length) return;
    if (state === 'failed') this.stop(run);
    const reported = await this.report(run, state, run.firstError);
    if (!reported.ok && reported.error.code === 'CANCELLED' && this.isActive(run)) this.cancelRun(run, reported.error);
  }

  private trackApplied(run: PageRun, applied: AppliedBlock) {
    const track = { dom: applied.block, snapshot: applied.rendered, applied };
    run.tracks.add(track);
    this.index(run, track);
    run.progress.total++;
    run.progress.translated++;
  }

  /** Re-index surviving translations without touching the DOM or submitting them as new source. */
  private async reuseApplied(run: PageRun) {
    let count = 0;
    let started = performance.now();
    for (const applied of this.applied) {
      if (matchesSnapshot(applied.block, applied.rendered)) {
        this.trackApplied(run, applied);
      } else if (!hasLiveOutput(applied)) {
        this.applied.delete(applied);
      }
      if (++count >= 100 || performance.now() - started >= 8) {
        await yieldToPage(this.document);
        if (!this.isActive(run)) return;
        count = 0;
        started = performance.now();
      }
    }
  }

  private async process(run: PageRun, initial: boolean, reuse = false) {
    run.timer = undefined;
    if (!this.isActive(run)) return;
    run.processing = true;
    run.staleFailure = false;
    try {
      let roots: Element[] | undefined;
      if (initial && reuse) {
        this.observe(run);
        await this.reuseApplied(run);
        if (!this.isActive(run)) return;
      } else if (initial) {
        await this.restoreInChunks(() => this.isActive(run));
        if (!this.isActive(run)) return;
        if (this.applied.size) {
          this.stop(run);
          await this.report(run, 'failed', { code: 'INVALID_TRANSLATION', message: '部分页面内容已发生变化，请刷新页面后重试。' });
          return;
        }
        this.observe(run);
      } else {
        const records = run.pending.splice(0);
        roots = await this.affectedRoots(run, records);
        if (!this.isActive(run)) return;
        if (!roots.length) {
          if (this.status.state === 'translating') await this.settleWave(run);
          return;
        }
      }

      const snapshot = await extractPageAsync(this.document, run.pageId, {
        roots,
        skipNode: (node) => this.skipNode(run, node),
        nextBlockId: () => `b${++run.nextBlockId}`,
      }, () => this.isActive(run));
      if (!snapshot || !this.isActive(run)) return;
      const tracks = await this.registerBlocks(run, snapshot.blocks);
      if (!this.isActive(run)) return;
      if (!tracks.length && !initial) {
        if (this.status.state === 'translating') await this.settleWave(run);
        return;
      }
      run.progress.total += tracks.length;

      const opened = await this.report(run, 'translating');
      if (!this.isActive(run)) return;
      if (!opened.ok) {
        this.stop(run);
        this.status = { ...this.status, state: opened.error.code === 'CANCELLED' ? 'cancelled' : 'failed', error: opened.error };
        return;
      }

      const groups = groupBlocks(tracks);
      let nextBatch = 0;
      const worker = async () => {
        while (this.isActive(run)) {
          const group = groups[nextBatch++];
          if (!group) return;
          const batch: TranslationBatch = {
            jobId: run.jobId,
            pageId: run.pageId,
            batchId: `${run.pageId}-${++run.nextBatchId}`,
            page: snapshot.page,
            blocks: group.map(({ dom }) => dom.block),
          };
          await this.translateBatch(run, batch, group);
          if (this.isActive(run)) {
            const reported = await this.report(run, 'translating');
            if (!reported.ok && reported.error.code === 'CANCELLED' && this.isActive(run)) {
              this.cancelRun(run, reported.error);
            }
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(run.maxConcurrency, groups.length) }, worker));
      await this.settleWave(run);
    } catch (error) {
      if (this.isActive(run)) {
        this.stop(run);
        await this.report(run, 'failed', internalError(error));
      }
    } finally {
      run.processing = false;
      this.scheduleMutations(run);
    }
  }

  private async translateBatch(run: PageRun, batch: TranslationBatch, group: TrackedBlock[]) {
    let response: Result<unknown>;
    try {
      response = await this.transport.translateBatch(batch);
    } catch (error) {
      if (this.isActive(run)) this.recordFailure(run, group.length, internalError(error));
      return;
    }
    if (!this.isActive(run)) return;
    if (response?.ok === false) {
      if (response.error.code === 'CANCELLED') {
        this.cancelRun(run, response.error);
        return;
      }
      this.recordFailure(run, group.length, response.error);
      return;
    }

    const parsed = translationBatchResultSchema.safeParse(response?.ok ? response.data : null);
    const result = parsed.success ? parsed.data : null;
    const translations = new Map(result?.blocks.map((block) => [block.blockId, block]));
    if (!result || result.batchId !== batch.batchId || result.jobId !== run.jobId || result.pageId !== run.pageId
      || result.blocks.length !== group.length || translations.size !== group.length
      || group.some(({ dom }) => !translations.has(dom.block.blockId))) {
      this.recordFailure(run, group.length, { code: 'INVALID_TRANSLATION', message: '译文与当前网页区块不匹配。' });
      return;
    }

    await yieldToPage(this.document, true);
    let started = performance.now();
    for (const item of group) {
      if (!this.isActive(run)) return;
      const translation = translations.get(item.dom.block.blockId)!;
      if (translation.status === 'failed') {
        this.recordFailure(run, 1, translation.error);
        continue;
      }

      try {
        const applied = this.mutateBlock(run, item.dom, () => applyTranslation(item.dom, translation.text));
        if (!applied.ok) {
          if (!matchesSnapshot(item.dom, item.dom.original)) run.staleFailure = true;
          this.recordFailure(run, 1, applied.error);
          continue;
        }
        if (applied.data) {
          this.unindex(run, item);
          item.applied = applied.data;
          item.snapshot = applied.data.rendered;
          this.applied.add(applied.data);
          for (const node of item.snapshot.text.keys()) this.outputBlocks.set(node, applied.data);
          this.index(run, item);
        }
        run.progress.translated++;
      } catch (error) {
        this.recordFailure(run, 1, internalError(error));
      }

      if (performance.now() - started >= 8) {
        await yieldToPage(this.document, true);
        started = performance.now();
      }
    }
  }
}
