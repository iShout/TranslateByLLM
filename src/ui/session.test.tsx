// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Options from '../entrypoints/options/App';
import Popup from '../entrypoints/popup/App';
import { DEFAULT_SETTINGS } from '../shared/contracts/settings';
import type { UiMessage } from '../shared/contracts/messages';
import type { TranslationStatus } from '../shared/contracts/translation';

const send = vi.hoisted(() => vi.fn());
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { sendMessage: send },
    permissions: { request: async () => true },
    tabs: { query: async () => [{ id: 12 }] },
  },
}));

let root: Root;
let status: TranslationStatus;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  status = { state: 'translated' };
  const snapshot = {
    settings: { ...DEFAULT_SETTINGS, model: { provider: 'openai', model: 'example' } },
    hasApiKey: true,
  };
  send.mockReset().mockImplementation(async (message: UiMessage) => {
    switch (message.type) {
      case 'settings.get': return { ok: true, data: snapshot };
      case 'settings.save': return { ok: true, data: { ...snapshot, settings: message.settings } };
      case 'translation.cancel': status = { state: 'cancelled' }; break;
      case 'translation.start': status = { state: 'starting' }; break;
      case 'translation.restore': status = { state: 'idle' }; break;
    }
    return { ok: true, data: status };
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('keeps automatic navigation opt-in and saves it without changing the key', async () => {
  await act(async () => root.render(<Options />));
  const toggle = host.querySelector<HTMLInputElement>('#auto-translate')!;
  expect(toggle.checked).toBe(false);
  await act(async () => toggle.click());
  await act(async () => host.querySelector('form')!.requestSubmit());
  expect(send).toHaveBeenCalledWith({
    type: 'settings.save', settings: expect.objectContaining({ autoTranslate: true }), apiKey: undefined,
  });
  expect(toggle.checked).toBe(true);
  expect(host.textContent).toContain('设置已保存');
});

it('allows manual restart after stopping, and restoration during translation', async () => {
  await act(async () => root.render(<Popup />));
  const click = async (name: string) => {
    const button = [...host.querySelectorAll('button')].find((node) => node.textContent === name)!;
    await act(async () => button.click());
  };
  await click('停止自动翻译');
  await click('翻译网页');
  expect(send).toHaveBeenCalledWith({ type: 'translation.start', tabId: 12 });
  await click('恢复原文');
  expect(send).toHaveBeenCalledWith({ type: 'translation.restore', tabId: 12 });
  expect(host.textContent).toContain('等待翻译');
});
