import { registerBackgroundMessages } from '../modules/background/register-messages';
import { initializeSettingsStorage } from '../modules/settings/storage';

export default defineBackground(() => {
  void initializeSettingsStorage().catch(() => {
    console.error('Failed to restrict settings storage access.');
  });
  registerBackgroundMessages();
});
