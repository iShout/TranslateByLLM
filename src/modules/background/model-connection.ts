import { browser } from 'wxt/browser';
import { getModelBaseUrl, getModelHostPermission, getModelProvider } from '../../shared/contracts/providers';
import { failure, type Result } from '../../shared/contracts/result';
import type { ModelConfiguration } from '../../shared/contracts/settings';
import { credentialRepository } from '../settings/storage';
import { createTranslationProvider, type TranslationProvider } from '../translation/provider';

export async function connectModel(model: ModelConfiguration, suppliedApiKey?: string): Promise<Result<TranslationProvider>> {
  const provider = getModelProvider(model.provider);
  const origin = getModelHostPermission(model);
  if (!provider || !origin) return failure('NOT_CONFIGURED', '请配置有效的模型服务商和 API 地址，远程接口须使用 HTTPS。');

  if (!await browser.permissions.contains({ origins: [origin] })) {
    return failure('PERMISSION_REQUIRED', '请在设置中授予模型服务的访问权限。');
  }

  const apiKey = suppliedApiKey ?? await credentialRepository.get(model);
  if (provider.requiresApiKey && !apiKey?.trim()) {
    return failure('NOT_CONFIGURED', '请先填写并保存 API Key。');
  }

  return createTranslationProvider({
    model: { ...model, baseUrl: getModelBaseUrl(model) },
    apiKey,
  });
}
