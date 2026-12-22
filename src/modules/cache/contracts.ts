export interface CachedTranslation {
  text: string;
  createdAt: number;
}

/** 缓存键由 Background 综合原文、上下文、翻译配置及规则版本生成。 */
export interface TranslationCache {
  get(key: string): Promise<CachedTranslation | undefined>;
  set(key: string, translation: CachedTranslation): Promise<void>;
}
