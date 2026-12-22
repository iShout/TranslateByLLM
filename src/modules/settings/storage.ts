import { browser } from 'wxt/browser';
import { getModelBaseUrl } from '../../shared/contracts/providers';
import { DEFAULT_SETTINGS, settingsSchema, type Settings, type SettingsSnapshot } from '../../shared/contracts/settings';
import type { CredentialRepository, CredentialScope, SettingsRepository } from './contracts';

const SETTINGS_KEY = 'settings';
let storageReady: Promise<void> | undefined;

export function initializeSettingsStorage(): Promise<void> {
  return storageReady ??= browser.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

export const settingsRepository: SettingsRepository = {
  async get() {
    await initializeSettingsStorage();
    const stored = await browser.storage.local.get(SETTINGS_KEY);
    const parsed = settingsSchema.safeParse(stored[SETTINGS_KEY]);
    return parsed.success ? parsed.data : structuredClone(DEFAULT_SETTINGS);
  },
  async save(settings) {
    await initializeSettingsStorage();
    await browser.storage.local.set({ [SETTINGS_KEY]: settings });
  },
};

function credentialKey(scope: CredentialScope): string {
  return `credential:${JSON.stringify([scope.provider, getModelBaseUrl(scope)])}`;
}

// Keep credentials local and scoped to the provider's API endpoint.
export const credentialRepository: CredentialRepository = {
  async get(scope) {
    await initializeSettingsStorage();
    const key = credentialKey(scope);
    const stored = await browser.storage.local.get(key);
    return typeof stored[key] === 'string' ? stored[key] : undefined;
  },
  async save(scope, apiKey) {
    await initializeSettingsStorage();
    await browser.storage.local.set({ [credentialKey(scope)]: apiKey });
  },
  async remove(scope) {
    await initializeSettingsStorage();
    await browser.storage.local.remove(credentialKey(scope));
  },
};

export async function getSettingsSnapshot(): Promise<SettingsSnapshot> {
  const settings = await settingsRepository.get();
  return {
    settings,
    hasApiKey: settings.model !== null && Boolean(await credentialRepository.get(settings.model)),
  };
}

export async function saveSettings(settings: Settings, apiKey?: string | null): Promise<SettingsSnapshot> {
  if (settings.model) {
    if (apiKey === null) await credentialRepository.remove(settings.model);
    else if (apiKey !== undefined) await credentialRepository.save(settings.model, apiKey);
  }
  await settingsRepository.save(settings);
  return getSettingsSnapshot();
}
