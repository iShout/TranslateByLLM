import { browser } from 'wxt/browser';
import type { CachedTranslation, TranslationCache } from './contracts';

const prefix = 'translation-cache:';
const budget = 6 * 1024 * 1024;

export function sessionPrefix(sessionId: string) {
  return prefix + sessionId + ':';
}

// Conservative estimate including storage keys, strings and metadata. Keep the
// remaining storage.session quota available to job and session snapshots.
function size(key: string, value: CachedTranslation) {
  return 256 + 2 * (key.length + value.text.length);
}

export class SessionCache implements TranslationCache {
  private readonly items = new Map<string, CachedTranslation>();
  private bytes = 0;
  private ready = false;
  private pending = Promise.resolve();

  constructor(private readonly limit = budget) {}

  // Only serialize cache mutations. Model requests remain concurrent.
  private async run<T>(action: () => Promise<T>, fallback: T): Promise<T> {
    const result = this.pending.then(async () => {
      if (!this.ready) {
        const stored = await browser.storage.session.get(null);
        this.items.clear();
        this.bytes = 0;
        const entries = Object.entries(stored).filter(([key]) => key.startsWith(prefix)) as [string, CachedTranslation][];
        for (const [key, value] of entries.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)) {
          this.items.set(key, value);
          this.bytes += size(key, value);
        }
        this.ready = true;
      }
      return action();
    }).catch(() => {
      // A quota or storage failure must never fail the translation itself.
      this.ready = false;
      return fallback;
    });
    this.pending = result.then(() => {});
    return result;
  }

  read(keys: string[]) {
    const hits = new Map<string, string>();
    return this.run(async () => {
      const touched: Record<string, CachedTranslation> = {};
      for (const key of keys) {
        const value = this.items.get(key);
        if (!value) continue;
        hits.set(key, value.text);
        this.items.delete(key);
        value.lastUsedAt = Date.now();
        this.items.set(key, value);
        touched[key] = value;
      }
      if (hits.size) await browser.storage.session.set(touched);
      return hits;
    }, hits);
  }

  write(entries: Map<string, string>, current: () => boolean) {
    return this.run(async () => {
      if (!current()) return;
      const added = new Map<string, CachedTranslation>();
      const removed: string[] = [];
      const now = Date.now();
      for (const [key, text] of entries) {
        const value = { text, createdAt: now, lastUsedAt: now };
        if (size(key, value) > this.limit) continue;
        this.remove(key);
        this.items.set(key, value);
        this.bytes += size(key, value);
        added.set(key, value);
      }
      for (const key of this.items.keys()) {
        if (this.bytes <= this.limit) break;
        this.remove(key);
        added.delete(key);
        removed.push(key);
      }
      if (removed.length) await browser.storage.session.remove(removed);
      if (added.size) await browser.storage.session.set(Object.fromEntries(added));
    }, undefined);
  }

  private remove(key: string) {
    const old = this.items.get(key);
    if (old) this.bytes -= size(key, old);
    this.items.delete(key);
  }

  clearSession(sessionId: string) {
    return this.run(async () => {
      const scope = sessionPrefix(sessionId);
      const removed = [...this.items.keys()].filter((key) => key.startsWith(scope));
      for (const key of removed) this.remove(key);
      if (removed.length) await browser.storage.session.remove(removed);
    }, undefined);
  }
}
