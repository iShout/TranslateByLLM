import { browser } from 'wxt/browser';
import type { UiMessage, UiResponse } from '../shared/contracts/messages';

export function sendUiMessage<T extends UiMessage>(message: T): Promise<UiResponse<T['type']>> {
  return browser.runtime.sendMessage(message);
}
