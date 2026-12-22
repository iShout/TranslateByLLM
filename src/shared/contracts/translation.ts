import { z } from 'zod';
import { extensionErrorSchema } from './result';

export const pageContextSchema = z.object({
  title: z.string(),
  sourceLanguage: z.string().optional(),
});

export const translationBlockSchema = z.object({
  blockId: z.string().min(1),
  // 序列化文本可以包含由 Content Script 创建的内联元素占位符。
  text: z.string().min(1),
  navigation: z.boolean().optional(),
  priority: z.enum(['visible', 'nearby', 'offscreen']),
  context: z.object({
    heading: z.string().optional(),
    precedingText: z.string().optional(),
    followingText: z.string().optional(),
  }).optional(),
});

export const translationBatchSchema = z.object({
  jobId: z.string().min(1),
  pageId: z.string().min(1),
  batchId: z.string().min(1),
  page: pageContextSchema,
  blocks: z.array(translationBlockSchema).min(1),
});

export const blockTranslationSchema = z.discriminatedUnion('status', [
  z.object({
    blockId: z.string().min(1),
    status: z.literal('translated'),
    text: z.string(),
  }),
  z.object({
    blockId: z.string().min(1),
    status: z.literal('failed'),
    error: extensionErrorSchema,
  }),
]);

export const translationBatchResultSchema = z.object({
  jobId: z.string().min(1),
  pageId: z.string().min(1),
  batchId: z.string().min(1),
  blocks: z.array(blockTranslationSchema),
});

export const translationStatusSchema = z.object({
  state: z.enum(['idle', 'starting', 'translating', 'translated', 'cancelled', 'failed']),
  jobId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
  progress: z.object({
    total: z.number().int().nonnegative(),
    translated: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }).optional(),
  error: extensionErrorSchema.optional(),
});

export type PageContext = z.infer<typeof pageContextSchema>;
export type TranslationBlock = z.infer<typeof translationBlockSchema>;
export type TranslationBatch = z.infer<typeof translationBatchSchema>;
export type BlockTranslation = z.infer<typeof blockTranslationSchema>;
export type TranslationBatchResult = z.infer<typeof translationBatchResultSchema>;
export type TranslationStatus = z.infer<typeof translationStatusSchema>;
