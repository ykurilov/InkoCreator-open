import type { DownloadFormat } from "./download-format";

export type ShareNavigator = {
  userAgent: string;
  maxTouchPoints: number;
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data: ShareData) => boolean;
};

export type ShareOutcome = "saved" | "cancelled" | "needs-tap" | "unsupported" | "failed";

const isAppleTouchDevice = (nav: ShareNavigator) =>
  /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);

export function savesThroughShare(nav: ShareNavigator = navigator): boolean {
  if (!isAppleTouchDevice(nav) || typeof nav.share !== "function" || typeof nav.canShare !== "function") return false;
  try {
    return nav.canShare({ files: [new File([""], "probe.png", { type: "image/png" })] });
  } catch {
    return false;
  }
}

export function shareFile(file: File, nav: ShareNavigator = navigator): Promise<ShareOutcome> {
  const data = { files: [file] };
  if (!nav.share || !nav.canShare?.(data)) return Promise.resolve("unsupported");
  return nav.share(data).then(
    () => "saved" as const,
    (error: unknown) => {
      const name = error instanceof DOMException ? error.name : "";
      return name === "AbortError" ? "cancelled" : name === "NotAllowedError" ? "needs-tap" : "failed";
    },
  );
}

export const photoFileUrl = (resultId: string, format: DownloadFormat = "original") =>
  `/api/results/${resultId}/download?for=photos${format === "jpeg" ? "&format=jpeg" : ""}`;

type FetchFile = (url: string, init?: RequestInit) => Promise<Response>;

export function photoFileStore(fetchFile: FetchFile = (url, init) => fetch(url, init), limit = 3) {
  const loaded = new Map<string, File>();
  const loading = new Map<string, Promise<File>>();
  const keyOf = (resultId: string, format: DownloadFormat) => `${resultId}:${format}`;

  const load = async (resultId: string, format: DownloadFormat): Promise<File> => {
    const response = await fetchFile(photoFileUrl(resultId, format), { credentials: "same-origin" });
    if (!response.ok) throw new Error(`файл работы: ${response.status}`);
    const blob = await response.blob();
    const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? `inkocreator-${resultId}`;
    return new File([blob], name, { type: response.headers.get("Content-Type") ?? blob.type });
  };

  return {
    loaded: (resultId: string, format: DownloadFormat = "original"): File | undefined => loaded.get(keyOf(resultId, format)),
    preload(resultId: string, format: DownloadFormat = "original"): Promise<File> {
      const key = keyOf(resultId, format);
      const ready = loaded.get(key);
      if (ready) return Promise.resolve(ready);
      let pending = loading.get(key);
      if (!pending) {
        pending = load(resultId, format)
          .then((file) => {
            loaded.delete(key);
            loaded.set(key, file);
            while (loaded.size > limit) loaded.delete(loaded.keys().next().value!);
            return file;
          })
          .finally(() => loading.delete(key));
        loading.set(key, pending);
      }
      return pending;
    },
  };
}

export const photoFiles = photoFileStore();
