import type { ModelConfiguration, TranslationPreferences } from '../../shared/contracts/settings';

export interface CachedTranslation {
  text: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface CacheScope {
  sessionId: string;
  origin: string;
  model: ModelConfiguration;
  preferences: TranslationPreferences;
}

export interface TranslationCache {
  read(keys: string[]): Promise<Map<string, string>>;
  write(entries: Map<string, string>, current: () => boolean): Promise<void>;
  clearSession(sessionId: string): Promise<void>;
}
