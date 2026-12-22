// Безопасная загрузка файла референса по HTTPS URL с защитой от SSRF, DNS rebinding, редиректов и переполнения памяти.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { isPrivateIp } from "../antidebot/proxy-format.ts";
import { HttpError } from "../http/errors.ts";

let undiciModulePromise: Promise<typeof import("undici")> | null = null;

async function loadUndici(): Promise<typeof import("undici")> {
  if (!undiciModulePromise) {
    undiciModulePromise = (async () => {
      // undici@8 при загрузке выставляет globalThis[Symbol.for("undici.globalDispatcher.1")],
      // что в Node 22 может влиять на встроенный globalThis.fetch. Если глобальный диспетчер
      // ещё не был настроен (например, в тестах без server/index.ts), сохраняем прежний legacy-диспетчер.
      const globals = globalThis as Record<symbol, unknown>;
      const symV2 = Symbol.for("undici.globalDispatcher.2");
      const symV1 = Symbol.for("undici.globalDispatcher.1");
      const hadGlobalV2 = globals[symV2] !== undefined;
      const prevLegacy = globals[symV1];
      const mod = await import("undici");
      if (!hadGlobalV2) {
        globals[symV1] = prevLegacy;
      }
      return mod;
    })();
  }
  return undiciModulePromise;
}

const MB = 1024 * 1024;
const DEFAULT_IMAGE_MAX_BYTES = 20 * MB;
const DEFAULT_VIDEO_MAX_BYTES = 50 * MB;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type LookupAddress = { address: string; family: number };
export type LookupFn = (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>;

export type FetchReferenceOptions = {
  fetch?: typeof fetch;
  lookup?: LookupFn;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  filename?: string;
  mimeType?: string;
};

type ResponseLike = {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: {
    cancel(): Promise<unknown>;
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<unknown>;
      releaseLock(): void;
    };
  } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
};

function parseAndValidateHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpError(422, "invalid", "Некорректный URL файла");
  }
  if (parsed.protocol !== "https:") {
    throw new HttpError(422, "invalid", "Поддерживаются только ссылки https://");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new HttpError(422, "invalid", "Нестандартные порты в ссылке запрещены");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new HttpError(422, "invalid", "Ссылки с логином или паролем в адресе запрещены");
  }
  const cleanHost = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!cleanHost) {
    throw new HttpError(422, "invalid", "Некорректный адрес хоста в URL");
  }
  if (
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    cleanHost.endsWith(".internal")
  ) {
    throw new HttpError(422, "invalid", "Локальные и внутренние адреса запрещены");
  }
  const bare = cleanHost.startsWith("[") && cleanHost.endsWith("]") ? cleanHost.slice(1, -1) : cleanHost;
  if (isIP(bare) !== 0 && isPrivateIp(bare)) {
    throw new HttpError(422, "invalid", "Приватные и локальные IP-адреса запрещены");
  }
  return parsed;
}

async function resolvePublicAddresses(hostname: string, lookupFn: LookupFn): Promise<LookupAddress[]> {
  const cleanHost = hostname.trim().toLowerCase().replace(/\.$/, "");
  const bare = cleanHost.startsWith("[") && cleanHost.endsWith("]") ? cleanHost.slice(1, -1) : cleanHost;
  const ipVersion = isIP(bare);
  if (ipVersion !== 0) {
    if (isPrivateIp(bare)) throw new HttpError(422, "invalid", "Приватные и локальные IP-адреса запрещены");
    return [{ address: bare, family: ipVersion }];
  }
  let addresses: LookupAddress[];
  try {
    addresses = await lookupFn(cleanHost, { all: true, verbatim: true });
  } catch {
    throw new HttpError(422, "invalid", "Не удалось определить IP-адрес хоста по ссылке");
  }
  if (!addresses.length) {
    throw new HttpError(422, "invalid", "Не удалось определить IP-адрес хоста по ссылке");
  }
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      throw new HttpError(422, "invalid", "Приватные и локальные IP-адреса запрещены");
    }
  }
  return addresses;
}

function createSafeLookup(lookupFn: LookupFn): LookupFunction {
  return (hostname, options, callback) => {
    void resolvePublicAddresses(hostname, lookupFn).then(
      (addresses) => {
        const requestedFamily = typeof options === "object" && options !== null ? options.family : undefined;
        const filtered =
          requestedFamily === 4 || requestedFamily === 6
            ? addresses.filter((entry) => entry.family === requestedFamily)
            : addresses;
        if (!filtered.length) {
          callback(new HttpError(422, "invalid", "Не удалось определить IP-адрес хоста по ссылке"), "");
          return;
        }
        const wantAll = typeof options === "object" && options !== null && options.all === true;
        if (wantAll) {
          callback(null, filtered);
        } else {
          callback(null, filtered[0]!.address, filtered[0]!.family);
        }
      },
      (error) => {
        const err = error instanceof Error ? error : new HttpError(422, "invalid", "Не удалось определить IP-адрес хоста по ссылке");
        callback(err, "");
      },
    );
  };
}

function findHttpError(error: unknown): HttpError | null {
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur != null; depth += 1) {
    if (cur instanceof HttpError) return cur;
    if (typeof cur === "object" && "cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

function isTimeoutOrAbort(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur != null; depth += 1) {
    if (cur instanceof Error && (cur.name === "TimeoutError" || cur.name === "AbortError")) return true;
    if (typeof cur === "object" && "cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

function mapNetworkError(error: unknown): HttpError {
  const httpError = findHttpError(error);
  if (httpError) return httpError;
  if (isTimeoutOrAbort(error)) {
    return new HttpError(422, "invalid", "Превышено время ожидания загрузки файла по ссылке");
  }
  return new HttpError(422, "invalid", "Не удалось скачать файл по ссылке");
}

function parseMimeBase(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.split(";")[0]!.trim().toLowerCase();
}

function isAllowedServerContentType(mime: string): boolean {
  return (
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime === "application/octet-stream"
  );
}

function cleanMime(raw: string | null | undefined): string {
  const base = parseMimeBase(raw);
  return base === "application/octet-stream" ? "" : base;
}

function deriveFilename(url: URL, explicitName: string | undefined, mime: string): string {
  const cleaned = explicitName?.trim();
  if (cleaned) return cleaned;
  const rawSegment = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let decoded = rawSegment;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    // leave rawSegment as-is if percent-encoding is malformed
  }
  const lastSegment = decoded.replace(/[^\w.-]/g, "_");
  if (lastSegment && lastSegment !== "." && lastSegment !== "..") return lastSegment;
  const ext = EXT_BY_MIME[mime];
  return ext ? `reference.${ext}` : "reference";
}

function maxBytesForServerMime(serverMime: string, override?: number): number {
  if (override !== undefined) return override;
  return serverMime.startsWith("video/") ? DEFAULT_VIDEO_MAX_BYTES : DEFAULT_IMAGE_MAX_BYTES;
}

async function readBodyWithLimit(response: ResponseLike, limit: number): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(413, "too_large", `Файл по ссылке больше ${Math.round(limit / MB)} МБ`);
    }
  }

  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > limit) {
      throw new HttpError(413, "too_large", `Файл по ссылке больше ${Math.round(limit / MB)} МБ`);
    }
    return Buffer.from(arrayBuffer);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "too_large", `Файл по ссылке больше ${Math.round(limit / MB)} МБ`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function fetchReferenceFromUrl(rawUrl: string, options: FetchReferenceOptions = {}): Promise<File> {
  const customFetch = options.fetch;
  const lookupFn: LookupFn = options.lookup ?? ((host, opts) => dnsLookup(host, opts));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const deadline = Date.now() + timeoutMs;

  let current = parseAndValidateHttpsUrl(rawUrl);

  // Для сетевых запросов используем свой undici.Agent без глобального HTTPS_PROXY
  // и с проверкой DNS прямо при установке сокета (без второго DNS-резолва / DNS rebinding).
  const undici = customFetch ? null : await loadUndici();
  const agent = undici ? new undici.Agent({ connect: { lookup: createSafeLookup(lookupFn) } }) : null;

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (deadline <= Date.now()) {
        throw new HttpError(422, "invalid", "Превышено время ожидания загрузки файла по ссылке");
      }

      if (customFetch) {
        await resolvePublicAddresses(current.hostname, lookupFn);
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new HttpError(422, "invalid", "Превышено время ожидания загрузки файла по ссылке");
      }

      let response: ResponseLike;
      try {
        response = customFetch
          ? await customFetch(current.toString(), {
              method: "GET",
              redirect: "manual",
              signal: AbortSignal.timeout(remainingMs),
            })
          : await undici!.fetch(current.toString(), {
              method: "GET",
              redirect: "manual",
              signal: AbortSignal.timeout(remainingMs),
              dispatcher: agent!,
            });
      } catch (error) {
        throw mapNetworkError(error);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location) {
          throw new HttpError(422, "invalid", "Сервер вернул перенаправление без адреса");
        }
        if (hop >= maxRedirects) {
          throw new HttpError(422, "invalid", "Слишком много перенаправлений при загрузке файла");
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, current);
        } catch {
          throw new HttpError(422, "invalid", "Некорректный адрес перенаправления");
        }
        current = parseAndValidateHttpsUrl(nextUrl.toString());
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new HttpError(422, "invalid", `Не удалось скачать файл по ссылке (HTTP ${response.status})`);
      }

      const serverMime = parseMimeBase(response.headers.get("content-type"));
      if (!isAllowedServerContentType(serverMime)) {
        await response.body?.cancel().catch(() => {});
        throw new HttpError(422, "invalid", "Ссылка должна вести на изображение, видео или аудио");
      }

      const mime = cleanMime(serverMime) || cleanMime(options.mimeType);
      const filename = deriveFilename(current, options.filename, mime);
      const limit = maxBytesForServerMime(serverMime, options.maxBytes);

      let buffer: Buffer;
      try {
        buffer = await readBodyWithLimit(response, limit);
      } catch (error) {
        throw mapNetworkError(error);
      }
      if (buffer.byteLength === 0) {
        throw new HttpError(422, "invalid", "Файл по ссылке пустой");
      }
      return new File([new Uint8Array(buffer)], filename, { type: mime });
    }

    throw new HttpError(422, "invalid", "Слишком много перенаправлений при загрузке файла");
  } finally {
    if (agent) await agent.close().catch(() => {});
  }
}
