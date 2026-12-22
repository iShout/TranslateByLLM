import { routeKey } from '../modules/page/route';
import { browser } from 'wxt/browser';
import { pageCommandSchema } from '../shared/contracts/messages';
import type { PageResponse } from '../shared/contracts/messages';
import { DocumentTranslationController } from '../modules/page/controller';

const listenerKey = Symbol.for('ai-page-translation.content-script.listener');

// Background injects this script on demand into the extension's isolated world.
export default defineUnlistedScript(() => {
  const context = globalThis as typeof globalThis & { [listenerKey]?: boolean };
  if (context[listenerKey]) return;

  const controller = new DocumentTranslationController(document, {
    async translateBatch(batch) {
      return await browser.runtime.sendMessage({ type: 'page.translateBatch', batch }) as PageResponse<'page.translateBatch'>;
    },
    async reportStatus(status) {
      return await browser.runtime.sendMessage({ type: 'page.reportStatus', status }) as PageResponse<'page.reportStatus'>;
    },
  });

  browser.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id || sender.tab) return;

    const command = pageCommandSchema.safeParse(message);
    if (!command.success) return;

    switch (command.data.type) {
      case 'page.ping':
        sendResponse({ ok: true, data: { ready: true } });
        break;
      case 'page.status':
        sendResponse({ ok: true, data: controller.getStatus() });
        break;
      case 'page.start':
        if (command.data.route !== routeKey(location.href)) {
          sendResponse({ ok: false, error: { code: 'CANCELLED', message: '翻译任务已取消。' } });
          break;
        }
        sendResponse(controller.start(command.data.jobId, command.data.preferences, command.data.maxConcurrency, command.data.reuse));
        break;
      case 'page.cancel':
        sendResponse(controller.cancel(command.data.jobId));
        break;
      case 'page.restore':
        void (async () => {
          try {
            sendResponse(await controller.restoreAsync());
          } catch {
            sendResponse({ ok: false, error: { code: 'INTERNAL_ERROR', message: '恢复网页失败。' } });
          }
        })();
        return true;
    }
  });

  // Do not revive stale jobs or translated DOM from the back/forward cache.
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) controller.restore();
  });
  context[listenerKey] = true;
});
