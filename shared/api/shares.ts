import { z } from "zod";

export const SHARE_PATH_PREFIX = "/w/";
export const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const SHARE_NOT_READY = "Работа ещё не готова";
export const SHARE_NOT_FROM_STUDIO = "Опубликовать можно только то, что создано в студии. Это загруженная картинка или её правка без генерации";

export const shareStatusSchema = z.object({ publishable: z.boolean(), reason: z.string().nullable(), url: z.string().nullable() });
export type ShareStatus = z.infer<typeof shareStatusSchema>;

export const adminShareSchema = z.object({
  token: z.string(),
  url: z.string(),
  kind: z.enum(["image", "video"]),
  thumbUrl: z.string().nullable(),
  authorId: z.string().optional(),
  authorEmail: z.string(),
  createdAt: z.string(),
});
export type AdminShare = z.infer<typeof adminShareSchema>;
export const adminShareListSchema = z.object({ shares: z.array(adminShareSchema) });
export type AdminShareList = z.infer<typeof adminShareListSchema>;

export function shareTokenOf(input: string): string | null {
  const text = input.trim();
  if (SHARE_TOKEN_PATTERN.test(text)) return text;
  let path = "";
  try { path = new URL(text, "https://x.invalid").pathname; } catch { return null; }
  const match = /^\/w\/([^/]+)\/?$/.exec(path);
  return match && SHARE_TOKEN_PATTERN.test(match[1]!) ? match[1]! : null;
}
