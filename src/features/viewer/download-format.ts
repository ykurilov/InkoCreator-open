import { useSyncExternalStore } from "react";
import type { FeedItem } from "@shared/api/feed";
import { readStored, writeStored } from "@/app/storage";

export type DownloadFormat = "original" | "jpeg";
export const DOWNLOAD_FORMAT_STORAGE_KEY = "yk-download-format";
export type FormatChoice = { original: "PNG"; transparent: boolean };

export function formatChoiceOf(item: FeedItem): FormatChoice | null {
  return item.kind === "image" && item.status === "ready" && item.originalFormat === "png"
    ? { original: "PNG", transparent: item.transparent === true }
    : null;
}

export function fixedFormatOf(item: FeedItem, forPhotos = false): string | null {
  if (item.kind !== "image" || item.status !== "ready" || !item.originalFormat || item.originalFormat === "png") return null;
  if (forPhotos && (item.originalFormat === "webp" || item.originalFormat === "svg")) return "PNG";
  return item.originalFormat.toUpperCase();
}

export const parseDownloadFormat = (stored: string | null): DownloadFormat => (stored === "jpeg" ? "jpeg" : "original");
export const formatLabel = (format: DownloadFormat, choice: FormatChoice) => (format === "jpeg" ? "JPEG" : choice.original);
export const formatHint = (format: DownloadFormat, choice: FormatChoice) =>
  format === "original" ? "оригинал, без потерь" : choice.transparent ? "легче, фон станет белым" : "в разы легче, быстрее";

let current: DownloadFormat | null = null;
const listeners = new Set<() => void>();
const read = () => (current ??= parseDownloadFormat(readStored(DOWNLOAD_FORMAT_STORAGE_KEY)));
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function rememberDownloadFormat(format: DownloadFormat) {
  if (read() === format) return;
  current = format;
  writeStored(DOWNLOAD_FORMAT_STORAGE_KEY, format);
  for (const listener of listeners) listener();
}

export const useDownloadFormat = (): DownloadFormat => useSyncExternalStore(subscribe, read, () => "original");
