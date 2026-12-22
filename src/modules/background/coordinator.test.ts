// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageCommand } from '../../shared/contracts/messages';
import { DEFAULT_SETTINGS } from '../../shared/contracts/settings';
import { DocumentTranslationController } from '../page/controller';
import { credentialRepository, getSettingsSnapshot, saveSettings } from '../settings/storage';
import type { TranslationProvider, TranslationRequest } from '../translation/provider';
import { BrowserTranslationCoordinator } from './coordinator';
import { connectModel } from './model-connection';

const mocks = vi.hoisted(() => {
  const storage = () => {
    const data = new Map<string, unknown>();
    return {
      data,
      async setAccessLevel() {},
      async get(key: string) { return { [key]: data.get(key) }; },
      async set(entries: Record<string, unknown>) {
        for (const [key, value] of Object.entries(entries)) data.set(key, structuredClone(value));
      },
      async remove(key: string) { data.delete(key); },
    };
  };
  return {
    factory: vi.fn(),
    browser: {
      storage: { local: storage(), session: storage() },
      tabs: { sendMessage: vi.fn() },
      scripting: { executeScript: vi.fn() },
      permissions: { contains: vi.fn(async () => true) },
    },
  };
});

vi.mock('wxt/browser', () => ({ browser: mocks.browser }));
vi.mock('../translation/provider', () => ({ createTranslationProvider: mocks.factory }));

const tabId = 19;
const model = { provider: 'openai-compatible', model: 'configured-model', baseUrl: 'https://example.test/v1' };

function wirePage(getCoordinator: () => BrowserTranslationCoordinator) {
  let controller: DocumentTranslationController | undefined;
  mocks.browser.scripting.executeScript.mockImplementation(async () => {
    controller = new DocumentTranslationController(document, {
      translateBatch: (batch) => getCoordinator().translateBatch(tabId, batch),
      reportStatus: (status) => getCoordinator().reportStatus(tabId, status),
    });
  });
  mocks.browser.tabs.sendMessage.mockImplementation(async (_id: number, command: PageCommand) => {
    if (!controller) throw new Error('Content script is not injected');
    switch (command.type) {
      case 'page.ping': return { ok: true, data: { ready: true } };
      case 'page.status': return { ok: true, data: controller.getStatus() };
      case 'page.start': return controller.start(command.jobId, command.preferences, command.maxConcurrency);
      case 'page.cancel': return controller.cancel(command.jobId);
      case 'page.restore': return controller.restoreAsync();
    }
  });
}

describe('Background and DOM integration', () => {
  beforeEach(async () => {
    mocks.browser.storage.local.data.clear();
    mocks.browser.storage.session.data.clear();
    mocks.browser.tabs.sendMessage.mockReset();
    mocks.browser.scripting.executeScript.mockReset();
    mocks.factory.mockReset();
    await saveSettings({ ...DEFAULT_SETTINGS, model }, 'test-key');
  });

  it('uses user model configuration to translate a real nested DOM block and restore it', async () => {
    document.body.innerHTML = '<p id="article">To manage state, use <a href="/hooks"><strong>React Hooks</strong></a> in your application.</p>';
    const article = document.getElementById('article')!;
    const originalHtml = article.innerHTML;
    const originalText = article.firstChild;
    const anchor = article.querySelector('a')!;
    const strong = article.querySelector('strong')!;
    const clicked = vi.fn();
    anchor.addEventListener('click', (event) => { event.preventDefault(); clicked(); });

    const provider: TranslationProvider = {
      async testConnection() { return { ok: true, data: undefined }; },
      async translate(request: TranslationRequest) {
        expect(request.preferences.targetLanguage).toBe('zh-CN');
        expect(request.batch.blocks[0]?.text).toBe('To manage state, use <m1><m2>React Hooks</m2></m1> in your application.');
        const { pageId, jobId, batchId, blocks } = request.batch;
        return { ok: true, data: {
          pageId, jobId, batchId,
          blocks: blocks.map(({ blockId }) => ({
            blockId, status: 'translated', text: '在应用程序中，使用 <m1><m2>React Hooks</m2></m1> 管理状态。',
          })),
        } };
      },
    };
    mocks.factory.mockReturnValue({ ok: true, data: provider });

    const coordinator = new BrowserTranslationCoordinator();
    wirePage(() => coordinator);

    const started = await coordinator.start(tabId);
    expect(started.ok && started.data.state).toBe('starting');
    expect(mocks.factory).toHaveBeenCalledWith({ model, apiKey: 'test-key' });
    await vi.waitFor(async () => {
      const status = await coordinator.getStatus(tabId);
      expect(status.ok && status.data.state).toBe('translated');
    });

    expect(article.textContent).toBe('在应用程序中，使用 React Hooks 管理状态。');
    expect(article.querySelector('a')).toBe(anchor);
    expect(article.querySelector('strong')).toBe(strong);
    anchor.dispatchEvent(new MouseEvent('click', { cancelable: true }));
    expect(clicked).toHaveBeenCalledOnce();

    expect((await coordinator.restore(tabId)).ok).toBe(true);
    expect(article.innerHTML).toBe(originalHtml);
    expect(article.firstChild).toBe(originalText);
    expect(article.querySelector('a')).toBe(anchor);
  });

  it('serializes duplicate starts and resumes incremental translation after a worker restart', async () => {
    document.body.innerHTML = '<p id="first">Original paragraph.</p>';
    const requested: TranslationRequest[] = [];
    let release!: () => void;
    const firstResponse = new Promise<void>((resolve) => { release = resolve; });
    const provider: TranslationProvider = {
      async testConnection() { return { ok: true, data: undefined }; },
      async translate(request) {
        requested.push(request);
        if (requested.length === 1) await firstResponse;
        return { ok: true, data: {
          ...request.batch,
          blocks: request.batch.blocks.map(({ blockId, text }) => ({
            blockId, status: 'translated', text: `译：${text}`,
          })),
        } };
      },
    };
    mocks.factory.mockReturnValue({ ok: true, data: provider });
    let coordinator = new BrowserTranslationCoordinator();
    wirePage(() => coordinator);

    const results = await Promise.all([coordinator.start(tabId), coordinator.start(tabId)]);
    const jobIds = results.map((result) => result.ok && result.data.jobId);
    expect(jobIds[0]).toBeTruthy();
    expect(jobIds[0]).toBe(jobIds[1]);
    expect(mocks.factory).toHaveBeenCalledTimes(1);
    release();
    await vi.waitFor(async () => {
      const status = await coordinator.getStatus(tabId);
      expect(status.ok && status.data.state).toBe('translated');
    });
    expect(document.querySelector('#first')?.textContent).toBe('译：Original paragraph.');

    // Simulate an inactive Service Worker being terminated between translation waves.
    coordinator = new BrowserTranslationCoordinator();
    const added = document.createElement('p');
    added.textContent = 'New paragraph.';
    document.body.append(added);
    await vi.waitFor(() => expect(added.textContent).toBe('译：New paragraph.'));
    await vi.waitFor(async () => {
      const status = await coordinator.getStatus(tabId);
      expect(status.ok && status.data.state).toBe('translated');
    });
    expect(requested.flatMap(({ batch }) => batch.blocks.map(({ text }) => text))).toEqual([
      'Original paragraph.', 'New paragraph.',
    ]);
    expect(requested[1]?.batch.jobId).toBe(requested[0]?.batch.jobId);
    expect(requested[1]?.batch.pageId).toBe(requested[0]?.batch.pageId);
    expect(requested[1]?.batch.batchId).not.toBe(requested[0]?.batch.batchId);
    expect(mocks.factory).toHaveBeenCalledTimes(2);

    expect((await coordinator.cancel(tabId)).ok).toBe(true);
    const stopped = document.createElement('p');
    stopped.textContent = 'Keep this original.';
    document.body.append(stopped);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stopped.textContent).toBe('Keep this original.');
    expect(requested).toHaveLength(2);

    expect((await coordinator.restore(tabId)).ok).toBe(true);
    expect(document.querySelector('#first')?.textContent).toBe('Original paragraph.');
    expect(added.textContent).toBe('New paragraph.');
  });

  it('does not use an API key saved for a different model endpoint', async () => {
    const result = await connectModel({ ...model, baseUrl: 'https://other.test/v1' });
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    expect(mocks.factory).not.toHaveBeenCalled();
  });

  it('keeps scoped API keys after the browser session ends until explicitly removed', async () => {
    const anotherModel = { ...model, baseUrl: 'https://another.test/v1' };
    await saveSettings({ ...DEFAULT_SETTINGS, model: anotherModel }, 'another-key');
    mocks.browser.storage.session.data.clear();

    const snapshot = await saveSettings({ ...DEFAULT_SETTINGS, model });
    expect(snapshot.hasApiKey).toBe(true);
    expect(await credentialRepository.get(model)).toBe('test-key');
    expect(await credentialRepository.get(anotherModel)).toBe('another-key');

    await saveSettings({ ...DEFAULT_SETTINGS, model }, null);
    expect((await getSettingsSnapshot()).hasApiKey).toBe(false);
    expect(await credentialRepository.get(model)).toBeUndefined();
    expect(await credentialRepository.get(anotherModel)).toBe('another-key');
  });

  it('refuses a remote HTTP endpoint before creating a provider', async () => {
    const result = await connectModel({ ...model, baseUrl: 'http://example.test/v1' }, 'test-key');
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    expect(mocks.factory).not.toHaveBeenCalled();
  });
});
