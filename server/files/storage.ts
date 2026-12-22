import { createHmac, timingSafeEqual } from "node:crypto";

export type FileRange = { start: number; end: number };
export type ByteRange = { start: number; end?: number } | { suffix: number };
export type OpenedFile = { body: ReadableStream<Uint8Array>; size: number; mime: string; range?: FileRange };

export interface FileStorage {
  put(key: string, data: Buffer, mime: string): Promise<void>;
  putFile(key: string, sourcePath: string, mime: string): Promise<void>;
  get(key: string): Promise<{ data: Buffer; mime: string } | null>;
  stat(key: string): Promise<{ size: number; mime: string } | null>;
  open(key: string, range?: ByteRange): Promise<OpenedFile | { unsatisfiable: true; size: number } | null>;
  delete(key: string): Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  webp: "image/webp", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  avif: "image/avif", svg: "image/svg+xml", gif: "image/gif", mp4: "video/mp4", mp3: "audio/mpeg",
};

export const mimeOfKey = (key: string) => MIME_BY_EXT[/\.([a-z0-9]+)$/.exec(key)?.[1] ?? ""] ?? "application/octet-stream";
export type FileKind = "original" | "preview" | "middle" | "thumb" | "reference" | "video" | "clip" | "frame" | "mask" | "jpeg";
export const fileKey = (userId: string, kind: FileKind, id: string, ext: string) => `u/${userId}/${kind}/${id}.${ext}`;
export const isSafeKey = (key: string): boolean => /^u\/[0-9a-f-]{36}\/[a-z]+\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/.test(key);
export const urlExpiry = (now: Date): number => (Math.floor(Math.floor(now.getTime() / 1000) / 86_400) + 2) * 86_400;

const signature = (secret: string, key: string, exp: number) => createHmac("sha256", secret).update(`${key}|${exp}`).digest("base64url");
export const signFileUrl = (secret: string, key: string, exp: number): string => `/files/${key}?exp=${exp}&sig=${signature(secret, key, exp)}`;

export function verifyFileSignature(secret: string, key: string, exp: number, sig: string, now: Date): boolean {
  if (!Number.isSafeInteger(exp) || exp * 1000 <= now.getTime()) return false;
  const expected = Buffer.from(signature(secret, key, exp));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
