import { browser } from 'wxt/browser';
import { routeKey } from '../page/route';

export interface Destination {
  documentId: string;
  origin: string;
  route: string;
  reload: boolean;
}

export interface TranslationSession extends Omit<Destination, 'reload'> {
  sessionId: string;
  active: boolean;
  configuration: string;
}

export async function inspectPage(tabId: number): Promise<Destination | undefined> {
  try {
    const [frame] = await browser.scripting.executeScript({
      target: { tabId },
      func: () => ({
        href: location.href,
        reload: (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload',
      }),
    });
    if (!frame?.documentId || !frame.result) return;
    const url = new URL(frame.result.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    return { documentId: frame.documentId, origin: url.origin, route: routeKey(url.href), reload: frame.result.reload };
  } catch {
    // activeTab is revoked when the user leaves the granted origin.
    return;
  }
}

export function endsSession(session: TranslationSession, page: Destination) {
  return session.origin !== page.origin || (page.documentId !== session.documentId && page.reload);
}

export const sessionKey = (tabId: number) => 'translation-session:' + tabId;

export async function getSession(tabId: number): Promise<TranslationSession | undefined> {
  const key = sessionKey(tabId);
  return (await browser.storage.session.get(key))[key] as TranslationSession | undefined;
}

export async function saveSession(tabId: number, session: TranslationSession) {
  await browser.storage.session.set({ [sessionKey(tabId)]: session });
}
