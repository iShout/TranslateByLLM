import { browser } from 'wxt/browser';
import type { PageCommand, PageCommandResponse } from '../../shared/contracts/messages';
import { failure, type Result } from '../../shared/contracts/result';
import { routeKey } from '../page/route';
import { SessionCache } from '../cache/session';
import { translateWithCache } from '../cache/translate';
import type { CacheScope } from '../cache/contracts';
import { endsSession, getSession, inspectPage, saveSession, sessionKey, type Destination, type TranslationSession } from './navigation';
import type { TranslationBatch, TranslationBatchResult, TranslationStatus } from '../../shared/contracts/translation';
import { settingsRepository } from '../settings/storage';
import type { TranslationProvider } from '../translation/provider';
import type { TranslationCoordinator } from './contracts';
import { connectModel } from './model-connection';

interface TranslationJob extends CacheScope {
  jobId: string;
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

async function sendPage<T extends PageCommand>(tabId: number, command: T, documentId?: string): Promise<PageCommandResponse<T['type']> | undefined> {
  try {
    return await browser.tabs.sendMessage(tabId, command, documentId ? { documentId } : { frameId: 0 });
  } catch {
    return undefined;
  }
}

export class BrowserTranslationCoordinator implements TranslationCoordinator {
  private readonly cache = new SessionCache();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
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

  private async discardJob(tabId: number): Promise<void> {
    this.runtimes.get(tabId)?.controller.abort();
    this.runtimes.delete(tabId);
    this.jobs.set(tabId, null);
    await browser.storage.session.remove(this.key(tabId));
  }

  private stopTimer(tabId: number) {
    clearTimeout(this.timers.get(tabId));
    this.timers.delete(tabId);
  }

  private async endSession(tabId: number, session: TranslationSession) {
    this.stopTimer(tabId);
    await this.discardJob(tabId);
    await browser.storage.session.remove(sessionKey(tabId));
    await this.cache.clearSession(session.sessionId);
  }

  close(tabId: number) {
    return this.control(tabId, async () => {
      const session = await getSession(tabId);
      if (session) await this.endSession(tabId, session);
      this.jobs.delete(tabId);
    });
  }

  private async deactivate(tabId: number) {
    this.stopTimer(tabId);
    const session = await getSession(tabId);
    if (session) await saveSession(tabId, { ...session, active: false });
  }

  // tabs.onUpdated fires for History API changes as well as full navigations.
  // Never probe a tab that has not been started by the user.
  navigate(tabId: number, url: string | undefined) {
    return this.control(tabId, async () => {
      const session = await getSession(tabId);
      if (!session) return;
      if (!url || new URL(url).origin !== session.origin) return this.endSession(tabId, session);
      const page = await inspectPage(tabId);
      if (!page || endsSession(session, page)) return this.endSession(tabId, session);
      // A quick A → B → A can finish before we inspect B. Its mutation may
      // already have cancelled A, so also compare the URL from the event.
      if (page.route === session.route && page.documentId === session.documentId && routeKey(url) === session.route) return;

      this.stopTimer(tabId);
      const previous = await this.getJob(tabId);
      await this.discardJob(tabId);
      if (previous) await sendPage(tabId, { type: 'page.cancel', jobId: previous.jobId }, session.documentId);
      const next = { ...session, route: page.route, documentId: page.documentId,
        active: session.active && previous?.status.state !== 'failed' };
      await saveSession(tabId, next);
      if (!next.active) return;
      const timer = setTimeout(() => {
        void this.control(tabId, async () => {
          if (this.timers.get(tabId) !== timer) return;
          this.timers.delete(tabId);
          const destination = await inspectPage(tabId);
          if (!destination || endsSession(next, destination)) return this.endSession(tabId, next);
          if (destination.route !== next.route || destination.documentId !== next.documentId) return;
          const result = await this.startJob(tabId, { session: next, page: destination });
          if (!result.ok && result.error.code !== 'CANCELLED') await this.deactivate(tabId);
        });
      }, 200);
      this.timers.set(tabId, timer);
    });
  }

  async getStatus(tabId: number): Promise<Result<TranslationStatus>> {
    const pageStatus = await sendPage(tabId, { type: 'page.status' });
    return pageStatus ?? { ok: true, data: { state: 'idle' } };
  }

  async start(tabId: number): Promise<Result<TranslationStatus>> {
    return this.control(tabId, async () => {
      const result = await this.startJob(tabId);
      if (!result.ok) await this.deactivate(tabId);
      return result;
    });
  }

  private async startJob(tabId: number, continuation?: {
    session: TranslationSession; page: Destination;
  }): Promise<Result<TranslationStatus>> {
    const settings = await settingsRepository.get();
    if (!settings.model) return failure('NOT_CONFIGURED', '请先配置 AI 模型。');

    if (continuation && !settings.autoTranslate) {
      await this.deactivate(tabId);
      return { ok: true, data: { state: 'idle' } };
    }
    const page = continuation?.page ?? await inspectPage(tabId);
    if (!page) return failure('UNSUPPORTED_PAGE', 'Chrome 无法访问当前网页的内容。');
    let session = continuation?.session ?? await getSession(tabId);
    if (session && endsSession(session, page)) {
      await this.endSession(tabId, session);
      session = undefined;
    }
    if (!continuation && session?.documentId === page.documentId && session.route === page.route) {
      const existing = await this.getStatus(tabId);
      if (existing.ok && isActive(existing.data)) return existing;
    }

    const connection = await connectModel(settings.model);
    if (!connection.ok) return connection;

    this.stopTimer(tabId);
    await this.discardJob(tabId);
    const sessionId = session?.sessionId ?? crypto.randomUUID();
    const { origin, route, documentId } = page;
    const configuration = JSON.stringify([settings.model, settings.translation]);
    const reuse = Boolean(continuation && session?.configuration === configuration);
    await saveSession(tabId, { sessionId, origin, route, documentId, active: true, configuration });
    const jobId = crypto.randomUUID();
    const job: TranslationJob = {
      jobId, sessionId, origin,
      model: settings.model,
      preferences: settings.translation,
      status: { state: 'starting', jobId },
    };
    this.runtimes.set(tabId, { jobId, provider: connection.data, controller: new AbortController() });
    await this.setJob(tabId, job);

    try {
      const ready = await sendPage(tabId, { type: 'page.ping' }, documentId);
      if (!ready?.ok) {
        await browser.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, files: ['/page-content.js'] });
      }

      const current = this.jobs.get(tabId);
      if (current?.jobId !== jobId || !isActive(current.status)) {
        return failure('CANCELLED', '翻译任务已取消。');
      }

      const response = await sendPage(tabId, {
        type: 'page.start',
        jobId, route, reuse,
        preferences: settings.translation,
        maxConcurrency: settings.maxConcurrency,
      }, documentId);

      if (!response?.ok) {
        if (this.jobs.get(tabId)?.jobId === jobId) await this.discardJob(tabId);
        return response ?? failure('UNSUPPORTED_PAGE', '无法在当前网页启动翻译。');
      }

      // Progress messages may arrive before the page.start acknowledgement.
      const latest = this.jobs.get(tabId);
      if (latest?.jobId === jobId && latest.status.state === 'starting') {
        await this.setJob(tabId, { ...latest, status: response.data });
      }
      return response;
    } catch {
      if (this.jobs.get(tabId)?.jobId === jobId) await this.discardJob(tabId);
      return failure('UNSUPPORTED_PAGE', 'Chrome 无法访问当前网页的内容。');
    }
  }

  async cancel(tabId: number): Promise<Result<TranslationStatus>> {
    return this.control(tabId, () => this.cancelJob(tabId));
  }

  private async cancelJob(tabId: number): Promise<Result<TranslationStatus>> {
    await this.deactivate(tabId);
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
    await this.deactivate(tabId);
    await this.discardJob(tabId);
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

    const { provider, controller } = runtime;
    const current = () => !controller.signal.aborted && this.jobs.get(tabId)?.jobId === job.jobId;
    return translateWithCache(this.cache, job, batch, current, (pending) =>
      provider.translate({ batch: pending, preferences: job.preferences }, controller.signal));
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
    if (status.state === 'failed') {
      await this.control(tabId, async () => {
        if (this.jobs.get(tabId)?.jobId === status.jobId) await this.deactivate(tabId);
      });
    }
    const runtime = this.runtimes.get(tabId);
    if (!isActive(status) && this.jobs.get(tabId) === updated && runtime?.jobId === job.jobId) {
      if (status.state === 'cancelled') runtime.controller.abort();
      this.runtimes.delete(tabId);
    }
    return { ok: true, data: null };
  }
}
