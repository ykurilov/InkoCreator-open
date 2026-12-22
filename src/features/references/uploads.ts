import { useSyncExternalStore } from "react";
import { isReference, readApiError } from "@shared/api/payloads";
import { audioTooLong, REFERENCE_TOO_LARGE, referenceTooSmall, videoTooLong } from "@shared/limits";
import type { Reference } from "@shared/api/references";
import { promptBar, type PromptReference } from "@/features/prompt-bar/store";
import { ApiRequestError, recoverSession } from "@/lib/api";
import { holdStaleReload } from "@/lib/staleBuildReload";
import { checkReferenceFile, isAudioFile, isVideoFile, storedSize, withType, type ReferenceAccept } from "./checks";

export type Upload = { key: string; name: string; previewUrl: string; progress: number; video: boolean; audio?: true; slot?: "first" | "last" };
export const UPLOAD_STALL_MS = 120_000;
const UPLOAD_ANSWER_MS = 10 * 60_000;
const CHECKS_AT_ONCE = 3;

export const promptReferenceOf = (ref: Reference): PromptReference => ({
  id: ref.id, kind: ref.kind, thumbUrl: ref.thumbUrl, source: ref.source, width: ref.width, height: ref.height,
  ...(typeof ref.bytes === "number" ? { bytes: ref.bytes } : {}),
  ...(ref.kind !== "image" ? { durationMs: ref.durationMs } : {}),
});

let uploads: Upload[] = [];
const cancels = new Map<string, AbortController>();
let checking = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
const setUploads = (next: Upload[]) => { uploads = next; notify(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };

export const currentUploads = () => uploads;
export const isUploading = () => checking > 0 || uploads.length > 0;
export const useUploads = (): Upload[] => useSyncExternalStore(subscribe, currentUploads, currentUploads);
export const useUploading = (): boolean => useSyncExternalStore(subscribe, isUploading, isUploading);

export async function whileChecking<T>(check: Promise<T>): Promise<T> {
  checking += 1; notify();
  try { return await check; } finally { checking -= 1; notify(); }
}

function readFromFile<T>(file: File, open: (url: string, finish: (value: T | null) => void) => HTMLElement): Promise<T | null> {
  return new Promise((resolve) => {
    let url: string | undefined;
    let el: HTMLElement | undefined;
    const finish = (val: T | null) => { clearTimeout(timer); el?.removeAttribute("src"); if (url) URL.revokeObjectURL(url); resolve(val); };
    const timer = setTimeout(() => finish(null), 2_000);
    try { url = URL.createObjectURL(file); el = open(url, finish); } catch { finish(null); }
  });
}

export const readImageSize = (file: File) =>
  readFromFile<{ width: number; height: number }>(file, (url, finish) => {
    const img = new Image();
    img.onload = () => finish(img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => finish(null);
    img.src = url;
    return img;
  });

const readMediaDurationMs = (tag: "video" | "audio") => (file: File) =>
  readFromFile<number>(file, (url, finish) => {
    const el = document.createElement(tag);
    if (el instanceof HTMLVideoElement) { el.muted = true; el.playsInline = true; }
    el.preload = "metadata";
    el.onloadedmetadata = () => finish(Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : null);
    el.onerror = () => finish(null);
    el.src = url;
    el.load();
    return el;
  });

export const readVideoDurationMs = readMediaDurationMs("video");
export const readAudioDurationMs = readMediaDurationMs("audio");

function sendFile(file: File, onProgress: (share: number) => void, signal: AbortSignal): Promise<Reference> {
  const release = holdStaleReload();
  return new Promise<Reference>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const xhr = new XMLHttpRequest();
    signal.addEventListener("abort", () => { xhr.abort(); reject(signal.reason); }, { once: true });
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watch = (ms = UPLOAD_STALL_MS) => {
      clearTimeout(stall);
      stall = setTimeout(() => { xhr.abort(); reject(new Error("Загрузка зависла. Проверьте интернет и попробуйте ещё раз")); }, ms);
    };
    xhr.open("POST", "/api/references");
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => { watch(); if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.upload.onload = () => watch(UPLOAD_ANSWER_MS);
    xhr.onloadend = () => clearTimeout(stall);
    xhr.onload = () => {
      if ((xhr.status === 200 || xhr.status === 201) && isReference(xhr.response)) return resolve(xhr.response);
      const body = readApiError(xhr.response) ?? (xhr.status === 413 ? { error: "too_large", message: REFERENCE_TOO_LARGE } : { error: "internal", message: "Не получилось загрузить файл. Попробуйте ещё раз" });
      reject(new ApiRequestError(xhr.status, body));
    };
    xhr.onerror = () => reject(new Error("Нет связи. Проверьте интернет и попробуйте ещё раз"));
    const form = new FormData();
    form.append("file", withType(file));
    xhr.send(form);
    watch();
  }).finally(release);
}

export async function uploadFile(file: File, onError: (message: string) => void, onUploaded: (ref: Reference, signal: AbortSignal) => void | Promise<void>, slot?: Upload["slot"]): Promise<void> {
  const upload: Upload = {
    key: crypto.randomUUID(), name: file.name, previewUrl: URL.createObjectURL(file), progress: 0, video: isVideoFile(file),
    ...(isAudioFile(file) ? { audio: true as const } : {}), ...(slot ? { slot } : {}),
  };
  const controller = new AbortController();
  cancels.set(upload.key, controller);
  setUploads([...uploads, upload]);
  const update = (progress: number) => setUploads(uploads.map((u) => (u.key === upload.key ? { ...u, progress } : u)));
  try {
    const attempt = () => sendFile(file, update, controller.signal);
    const ref = await attempt().catch(async (error: unknown) => {
      if (error instanceof ApiRequestError && error.status === 401 && (await recoverSession(controller.signal))) return attempt();
      throw error;
    });
    await onUploaded(ref, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) onError(`${file.name}: ${error instanceof Error ? error.message : "не загрузился"}`);
  } finally {
    cancels.delete(upload.key);
    setUploads(uploads.filter((u) => u.key !== upload.key));
    setTimeout(() => URL.revokeObjectURL(upload.previewUrl));
  }
}

export function cancelUpload(key: string): void {
  cancels.get(key)?.abort();
  setUploads(uploads.filter((u) => u.key !== key));
}

async function referenceFileProblem(file: File, options: ReferenceAccept): Promise<string | null> {
  const check = checkReferenceFile(file, options);
  if (!check.ok) return check.message;
  if (isVideoFile(file)) return videoTooLong(await readVideoDurationMs(file));
  if (isAudioFile(file)) return audioTooLong(await readAudioDurationMs(file));
  const size = await readImageSize(file);
  return size && referenceTooSmall(storedSize(size));
}

let lastInLine: Promise<unknown> = Promise.resolve();
let checksRunning = 0;
const waitingChecks: Array<() => void> = [];

async function checkInTurn<T>(check: () => Promise<T>): Promise<T> {
  if (checksRunning < CHECKS_AT_ONCE) checksRunning += 1;
  else await new Promise<void>((resolve) => waitingChecks.push(resolve));
  try { return await check(); } finally {
    const next = waitingChecks.shift();
    if (next) next(); else checksRunning -= 1;
  }
}

export function addReferenceFiles(files: File[], onError: (message: string) => void, options: ReferenceAccept): Promise<void> {
  const turn = lastInLine;
  const added = (async () => {
    const mode = promptBar.get().mode;
    const accepted = await whileChecking(
      Promise.all(files.map((f) => checkInTurn(() => referenceFileProblem(f, options)))).then((probs) =>
        files.filter((f, i) => { if (probs[i]) onError(`${f.name}: ${probs[i]}`); return !probs[i]; }),
      ),
    );
    let earlier = turn;
    await Promise.allSettled(accepted.map((file) => {
      const before = earlier;
      const upload = uploadFile(file, onError, async (ref, sig) => { await before; if (!sig.aborted) promptBar.addReference(promptReferenceOf(ref), mode); });
      earlier = Promise.allSettled([before, upload]);
      return upload;
    }));
  })();
  lastInLine = Promise.allSettled([turn, added]);
  return added;
}
