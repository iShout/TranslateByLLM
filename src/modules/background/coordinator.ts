import { browser } from 'wxt/browser';
import type { PageCommand, PageCommandResponse } from '../../shared/contracts/messages';
import { failure, type Result } from '../../shared/contracts/result';
import type { ModelConfiguration, TranslationPreferences } from '../../shared/contracts/settings';
import type { TranslationBatch, TranslationBatchResult, TranslationStatus } from '../../shared/contracts/translation';
import { settingsRepository } from '../settings/storage';
import type { TranslationProvider } from '../translation/provider';
import type { TranslationCoordinator } from './contracts';
import { connectModel } from './model-connection';

interface TranslationJob {
  jobId: string;
  model: ModelConfiguration;
  preferences: TranslationPreferences;
  status: TranslationStatus;
}

interface JobRuntime {
  jobId: string;
  provider: TranslationProvider;
  controller: AbortController;
}

function isActive(status: TranslationStatus): boolean {
  return status.state === 'starting' || status.state === 'translating';
}

async function sendPage<T extends PageCommand>(tabId: number, command: T): Promise<PageCommandResponse<T['type']> | undefined> {
  try {
    return await browser.tabs.sendMessage(tabId, command, { frameId: 0 });
  } catch {
    return undefined;
  }
}

export class BrowserTranslationCoordinator implements TranslationCoordinator {
  private readonly jobs = new Map<number, TranslationJob | null>();
  private readonly runtimes = new Map<number, JobRuntime>();
  private readonly controls = new Map<number, Promise<void>>();

  private async control<T>(tabId: number, action: () => Promise<T>): Promise<T> {
    const previous = this.controls.get(tabId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.controls.set(tabId, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.controls.get(tabId) === current) this.controls.delete(tabId);
    }
  }

  private key(tabId: number): string {
    return `translation-job:${tabId}`;
  }

  private async getJob(tabId: number): Promise<TranslationJob | null> {
    if (this.jobs.has(tabId)) return this.jobs.get(tabId) ?? null;
    const key = this.key(tabId);
    const stored = await browser.storage.session.get(key);
    if (!this.jobs.has(tabId)) this.jobs.set(tabId, (stored[key] as TranslationJob | undefined) ?? null);
    return this.jobs.get(tabId) ?? null;
  }

  private async setJob(tabId: number, job: TranslationJob): Promise<void> {
    this.jobs.set(tabId, job);
    await browser.storage.session.set({ [this.key(tabId)]: job });
  }

  async discard(tabId: number): Promise<void> {
    this.runtimes.get(tabId)?.controller.abort();
    this.runtimes.delete(tabId);
    this.jobs.set(tabId, null);
    await browser.storage.session.remove(this.key(tabId));
  }

  async getStatus(tabId: number): Promise<Result<TranslationStatus>> {
    const pageStatus = await sendPage(tabId, { type: 'page.status' });
    return pageStatus ?? { ok: true, data: { state: 'idle' } };
  }

  async start(tabId: number): Promise<Result<TranslationStatus>> {
    return this.control(tabId, () => this.startJob(tabId));
  }

  private async startJob(tabId: number): Promise<Result<TranslationStatus>> {
    const settings = await settingsRepository.get();
    if (!settings.model) return failure('NOT_CONFIGURED', '请先配置 AI 模型。');

    const existing = await this.getStatus(tabId);
    if (existing.ok && isActive(existing.data)) return existing;

    const connection = await connectModel(settings.model);
    if (!connection.ok) return connection;

    await this.discard(tabId);
    const jobId = crypto.randomUUID();
    const job: TranslationJob = {
      jobId,
      model: settings.model,
      preferences: settings.translation,
      status: { state: 'starting', jobId },
    };
    this.runtimes.set(tabId, { jobId, provider: connection.data, controller: new AbortController() });
    await this.setJob(tabId, job);

    try {
      const ready = await sendPage(tabId, { type: 'page.ping' });
      if (!ready?.ok) {
        await browser.scripting.executeScript({ target: { tabId }, files: ['/page-content.js'] });
      }

      const current = this.jobs.get(tabId);
      if (current?.jobId !== jobId || !isActive(current.status)) {
        return failure('CANCELLED', '翻译任务已取消。');
      }

      const response = await sendPage(tabId, {
        type: 'page.start',
        jobId,
        preferences: settings.translation,
        maxConcurrency: settings.maxConcurrency,
      });

      if (!response?.ok) {
        if (this.jobs.get(tabId)?.jobId === jobId) await this.discard(tabId);
        return response ?? failure('UNSUPPORTED_PAGE', '无法在当前网页启动翻译。');
      }

      // Progress messages may arrive before the page.start acknowledgement.
      const latest = this.jobs.get(tabId);
      if (latest?.jobId === jobId && latest.status.state === 'starting') {
        await this.setJob(tabId, { ...latest, status: response.data });
      }
      return response;
    } catch {
      if (this.jobs.get(tabId)?.jobId === jobId) await this.discard(tabId);
      return failure('UNSUPPORTED_PAGE', 'Chrome 无法访问当前网页的内容。');
    }
  }

  async cancel(tabId: number): Promise<Result<TranslationStatus>> {
    return this.control(tabId, () => this.cancelJob(tabId));
  }

  private async cancelJob(tabId: number): Promise<Result<TranslationStatus>> {
    const job = await this.getJob(tabId);
    const live = await this.getStatus(tabId);
    if (!live.ok) return live;
    if (!isActive(live.data) && live.data.state !== 'translated') return live;
    const jobId = live.data.jobId ?? job?.jobId;
    if (!jobId) return live;

    this.runtimes.get(tabId)?.controller.abort();
    this.runtimes.delete(tabId);
    const status: TranslationStatus = { ...live.data, state: 'cancelled', jobId };
    if (job?.jobId === jobId) await this.setJob(tabId, { ...job, status });
    const result = await sendPage(tabId, { type: 'page.cancel', jobId });
    return result ?? { ok: true, data: status };
  }

  async restore(tabId: number): Promise<Result<TranslationStatus>> {
    return this.control(tabId, () => this.restorePage(tabId));
  }

  private async restorePage(tabId: number): Promise<Result<TranslationStatus>> {
    await this.discard(tabId);
    const response = await sendPage(tabId, { type: 'page.restore' });
    return response ?? { ok: true, data: { state: 'idle' } };
  }

  async translateBatch(tabId: number, batch: TranslationBatch): Promise<Result<TranslationBatchResult>> {
    const job = await this.getJob(tabId);
    if (!job || job.jobId !== batch.jobId || !isActive(job.status) ||
      (job.status.pageId && job.status.pageId !== batch.pageId)) {
      return failure('CANCELLED', '翻译任务已取消或网页已变化。');
    }

    let runtime = this.runtimes.get(tabId);
    if (runtime?.jobId !== job.jobId) {
      // A new Service Worker can reconnect from the session's job snapshot.
      const connection = await connectModel(job.model);
      if (!connection.ok) return connection;
      const current = this.jobs.get(tabId);
      if (current?.jobId !== job.jobId || !isActive(current.status)) {
        return failure('CANCELLED', '翻译任务已取消。');
      }
      runtime = this.runtimes.get(tabId);
      if (runtime?.jobId !== job.jobId) {
        runtime = { jobId: job.jobId, provider: connection.data, controller: new AbortController() };
        this.runtimes.set(tabId, runtime);
      }
    }

    const result = await runtime.provider.translate({ batch, preferences: job.preferences }, runtime.controller.signal);
    if (runtime.controller.signal.aborted || this.jobs.get(tabId)?.jobId !== job.jobId) {
      return failure('CANCELLED', '翻译任务已取消。');
    }
    return result;
  }

  async reportStatus(tabId: number, status: TranslationStatus): Promise<Result<null>> {
    const job = await this.getJob(tabId);
    if (!job || job.jobId !== status.jobId || (job.status.pageId && job.status.pageId !== status.pageId)) {
      return failure('CANCELLED', '翻译任务已结束。');
    }

    const progress = job.status.progress;
    if (progress && status.progress && (status.progress.total < progress.total ||
      status.progress.translated < progress.translated || status.progress.failed < progress.failed)) {
      return { ok: true, data: null };
    }

    const resumed = job.status.state === 'translated' && status.state === 'translating';
    const stopped = job.status.state === 'translated' && status.state === 'cancelled';
    if (!isActive(job.status) && job.status.state !== status.state && !resumed && !stopped) {
      return failure('CANCELLED', '翻译任务已结束。');
    }

    const updated = { ...job, status };
    await this.setJob(tabId, updated);
    const runtime = this.runtimes.get(tabId);
    if (!isActive(status) && this.jobs.get(tabId) === updated && runtime?.jobId === job.jobId) {
      if (status.state === 'cancelled') runtime.controller.abort();
      this.runtimes.delete(tabId);
    }
    return { ok: true, data: null };
  }
}
