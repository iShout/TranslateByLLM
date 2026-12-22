import { z } from 'zod';

export const extensionErrorSchema = z.object({
  code: z.enum([
    'INVALID_REQUEST',
    'NOT_IMPLEMENTED',
    'NOT_CONFIGURED',
    'UNSUPPORTED_PAGE',
    'PERMISSION_REQUIRED',
    'MODEL_ERROR',
    'INVALID_TRANSLATION',
    'CANCELLED',
    'INTERNAL_ERROR',
  ]),
  message: z.string(),
  retryable: z.boolean().optional(),
});

export type ExtensionError = z.infer<typeof extensionErrorSchema>;

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: ExtensionError };

export function failure(code: ExtensionError['code'], message: string): Result<never> {
  return { ok: false, error: { code, message } };
}
