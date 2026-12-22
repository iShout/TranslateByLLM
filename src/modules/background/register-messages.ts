import { browser } from 'wxt/browser';
import { pageMessageSchema, uiMessageSchema, type PageMessage, type UiMessage } from '../../shared/contracts/messages';
import { getModelHostPermission, getModelProvider } from '../../shared/contracts/providers';
import { failure } from '../../shared/contracts/result';
import { getSettingsSnapshot, saveSettings } from '../settings/storage';
import { BrowserTranslationCoordinator } from './coordinator';
import { connectModel } from './model-connection';

export function registerBackgroundMessages(): void {
  const coordinator = new BrowserTranslationCoordinator();

  async function handleUi(message: UiMessage) {
    switch (message.type) {
      case 'extension.ping':
        return { ok: true, data: { ready: true } };
      case 'settings.get':
        return { ok: true, data: await getSettingsSnapshot() };
      case 'settings.save': {
        const model = message.settings.model;
        if (model && (!getModelProvider(model.provider) || !getModelHostPermission(model))) {
          return failure('INVALID_REQUEST', '请填写有效的模型服务商与 API 地址，远程接口须使用 HTTPS。');
        }
        const apiKey = message.apiKey?.trim() ?? message.apiKey;
        if (apiKey === '') return failure('INVALID_REQUEST', 'API Key 不能为空白。');
        return { ok: true, data: await saveSettings(message.settings, apiKey) };
      }
      case 'model.test': {
        const connection = await connectModel(message.model, message.apiKey?.trim());
        if (!connection.ok) return connection;
        const result = await connection.data.testConnection();
        return result.ok ? { ok: true, data: { connected: true } } : result;
      }
      case 'translation.start':
        return coordinator.start(message.tabId);
      case 'translation.cancel':
        return coordinator.cancel(message.tabId);
      case 'translation.restore':
        return coordinator.restore(message.tabId);
      case 'translation.status':
        return coordinator.getStatus(message.tabId);
    }
  }

  function handlePage(tabId: number, message: PageMessage) {
    switch (message.type) {
      case 'page.translateBatch':
        return coordinator.translateBatch(tabId, message.batch);
      case 'page.reportStatus':
        return coordinator.reportStatus(tabId, message.status);
    }
  }

  async function respond(pending: Promise<unknown>, sendResponse: (response: unknown) => void, message: string) {
    try {
      sendResponse(await pending);
    } catch {
      sendResponse(failure('INTERNAL_ERROR', message));
    }
  }

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) return;
    const ui = uiMessageSchema.safeParse(message);
    if (ui.success) {
      if (!sender.url?.startsWith(`chrome-extension://${browser.runtime.id}/`)) {
        sendResponse(failure('PERMISSION_REQUIRED', '此操作仅限扩展界面。'));
        return;
      }
      void respond(handleUi(ui.data), sendResponse, '操作失败，请重试。');
      return true;
    }

    const page = pageMessageSchema.safeParse(message);
    if (page.success && sender.tab?.id !== undefined && sender.frameId === 0) {
      void respond(handlePage(sender.tab.id, page.data), sendResponse, '翻译任务处理失败。');
      return true;
    }
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    void coordinator.close(tabId);
  });
  browser.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.url !== undefined || change.status === 'complete') void coordinator.navigate(tabId, tab.url);
  });
}
