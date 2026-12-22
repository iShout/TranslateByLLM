import type { ModelConfiguration, Settings } from '../../shared/contracts/settings';

export interface SettingsRepository {
  get(): Promise<Settings>;
  save(settings: Settings): Promise<void>;
}

/** 同一服务商和 API 地址下的模型共享连接凭据。 */
export type CredentialScope = Pick<ModelConfiguration, 'provider' | 'baseUrl'>;

export interface CredentialRepository {
  get(scope: CredentialScope): Promise<string | undefined>;
  save(scope: CredentialScope, apiKey: string): Promise<void>;
  remove(scope: CredentialScope): Promise<void>;
}
