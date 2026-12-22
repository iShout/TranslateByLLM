import { z } from 'zod';

export const terminologyRuleSchema = z.discriminatedUnion('action', [
  z.object({ source: z.string().min(1), action: z.literal('preserve') }),
  z.object({
    source: z.string().min(1),
    action: z.literal('translate'),
    target: z.string().min(1),
  }),
]);

export const translationPreferencesSchema = z.object({
  targetLanguage: z.string().min(1),
  style: z.enum(['natural', 'literal']),
  displayMode: z.enum(['replace', 'bilingual']),
  preserveProperNouns: z.boolean(),
  terminology: z.array(terminologyRuleSchema),
});

export const modelConfigurationSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  baseUrl: z.url().optional(),
});

export const settingsSchema = z.object({
  autoTranslate: z.boolean().default(false),
  model: modelConfigurationSchema.nullable(),
  translation: translationPreferencesSchema,
  maxConcurrency: z.number().int().positive(),
});

export const settingsSnapshotSchema = z.object({
  settings: settingsSchema,
  hasApiKey: z.boolean(),
});

export type TerminologyRule = z.infer<typeof terminologyRuleSchema>;
export type TranslationPreferences = z.infer<typeof translationPreferencesSchema>;
export type ModelConfiguration = z.infer<typeof modelConfigurationSchema>;
export type Settings = z.infer<typeof settingsSchema>;
export type SettingsSnapshot = z.infer<typeof settingsSnapshotSchema>;

export const DEFAULT_SETTINGS: Settings = {
  autoTranslate: false,
  model: null,
  translation: {
    targetLanguage: 'zh-CN',
    style: 'natural',
    displayMode: 'replace',
    preserveProperNouns: true,
    terminology: [],
  },
  maxConcurrency: 3,
};
