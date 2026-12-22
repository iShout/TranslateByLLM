export const MODEL_PROVIDERS = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini', 'gpt-4o'], requiresApiKey: true },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'], requiresApiKey: true },
  { id: 'qwen', label: '通义千问 / DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-turbo'], requiresApiKey: true },
  { id: 'moonshot', label: 'Kimi / Moonshot', baseUrl: 'https://api.moonshot.cn/v1', models: ['moonshot-v1-8k'], requiresApiKey: true },
  { id: 'ollama', label: 'Ollama 本地模型', baseUrl: 'http://localhost:11434/v1', models: [], requiresApiKey: false },
  { id: 'openai-compatible', label: '自定义 OpenAI 兼容接口', baseUrl: '', models: [], requiresApiKey: true },
] as const;

export function getModelProvider(providerId: string) {
  return MODEL_PROVIDERS.find((provider) => provider.id === providerId);
}

export function getModelBaseUrl(model: { provider: string; baseUrl?: string | undefined }): string {
  return (model.baseUrl?.trim() || getModelProvider(model.provider)?.baseUrl || '').replace(/\/+$/, '');
}

export function getModelEndpoint(model: { provider: string; baseUrl?: string | undefined }): URL | null {
  try {
    const url = new URL(getModelBaseUrl(model));
    if (url.username || url.password || url.search || url.hash) return null;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback) ? url : null;
  } catch {
    return null;
  }
}

export function getModelHostPermission(model: { provider: string; baseUrl?: string | undefined }): string | null {
  const url = getModelEndpoint(model);
  return url ? `${url.protocol}//${url.hostname}/*` : null;
}
