import { z } from 'zod';
import type { Result } from './result';
import {
  modelConfigurationSchema,
  settingsSchema,
  translationPreferencesSchema,
  type SettingsSnapshot,
} from './settings';
import {
  translationBatchSchema,
  translationStatusSchema,
  type TranslationBatchResult,
  type TranslationStatus,
} from './translation';

const tabIdSchema = z.number().int().nonnegative();
const jobIdSchema = z.string().min(1);

// Popup / Options -> Background. 配置与密钥消息只能由扩展可信界面发送。
export const uiMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('extension.ping') }),
  z.object({ type: z.literal('settings.get') }),
  z.object({
    type: z.literal('settings.save'),
    settings: settingsSchema,
    // undefined 保留当前密钥，null 清除，字符串更新。
    apiKey: z.string().min(1).nullable().optional(),
  }),
  z.object({
    type: z.literal('model.test'),
    model: modelConfigurationSchema,
    apiKey: z.string().min(1).optional(),
  }),
  z.object({ type: z.literal('translation.start'), tabId: tabIdSchema }),
  z.object({ type: z.literal('translation.cancel'), tabId: tabIdSchema }),
  z.object({ type: z.literal('translation.restore'), tabId: tabIdSchema }),
  z.object({ type: z.literal('translation.status'), tabId: tabIdSchema }),
]);

// Content Script -> Background. Background 根据 sender 确定页面所属标签页。
export const pageMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('page.translateBatch'), batch: translationBatchSchema }),
  z.object({
    type: z.literal('page.reportStatus'),
    status: translationStatusSchema.extend({
      jobId: jobIdSchema,
      pageId: z.string().min(1),
    }),
  }),
]);

// Background -> Content Script. 此处仅传递网页翻译所需数据。
export const pageCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('page.ping') }),
  z.object({
    type: z.literal('page.start'),
    jobId: jobIdSchema,
    route: z.string().min(1),
    reuse: z.boolean(),
    preferences: translationPreferencesSchema,
    maxConcurrency: z.number().int().positive(),
  }),
  z.object({ type: z.literal('page.status') }),
  z.object({ type: z.literal('page.cancel'), jobId: jobIdSchema }),
  z.object({ type: z.literal('page.restore') }),
]);

export const backgroundRequestSchema = z.union([uiMessageSchema, pageMessageSchema]);

export type UiMessage = z.infer<typeof uiMessageSchema>;
export type PageMessage = z.infer<typeof pageMessageSchema>;
export type PageCommand = z.infer<typeof pageCommandSchema>;

export interface UiResponseMap {
  'extension.ping': { ready: true };
  'settings.get': SettingsSnapshot;
  'settings.save': SettingsSnapshot;
  'model.test': { connected: true };
  'translation.start': TranslationStatus;
  'translation.cancel': TranslationStatus;
  'translation.restore': TranslationStatus;
  'translation.status': TranslationStatus;
}

export interface PageResponseMap {
  'page.translateBatch': TranslationBatchResult;
  'page.reportStatus': null;
}

export interface PageCommandResponseMap {
  'page.ping': { ready: true };
  'page.start': TranslationStatus;
  'page.status': TranslationStatus;
  'page.cancel': TranslationStatus;
  'page.restore': TranslationStatus;
}

export type UiResponse<T extends UiMessage['type']> = Result<UiResponseMap[T]>;
export type PageResponse<T extends PageMessage['type']> = Result<PageResponseMap[T]>;
export type PageCommandResponse<T extends PageCommand['type']> = Result<PageCommandResponseMap[T]>;
