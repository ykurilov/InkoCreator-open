// Безопасная загрузка файла референса по HTTPS URL с защитой от SSRF, DNS rebinding, редиректов и переполнения памяти.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { AUDIO_REFERENCE_LIMITS, REFERENCE_LIMITS, VIDEO_REFERENCE_LIMITS } from "@shared/limits";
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
const DEFAULT_IMAGE_MAX_BYTES = REFERENCE_LIMITS.maxReferenceBytes;
const DEFAULT_VIDEO_MAX_BYTES = VIDEO_REFERENCE_LIMITS.maxBytes;
const DEFAULT_AUDIO_MAX_BYTES = AUDIO_REFERENCE_LIMITS.maxBytes;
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
  "image/gif": "gif",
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
  "audio/flac": "flac",
};

const MP4_VIDEO_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "av01",
  "hvc1",
  "hev1",
  "mp4v",
  "M4V ",
  "3gp4",
  "3gp5",
  "3gp6",
  "3g2a",
  "3g2b",
  "f4v ",
  "dash",
  "msnv",
]);

const HEIF_IMAGE_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]);

export function detectMimeFromBuffer(buf: Uint8Array): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) {
    const tag = String.fromCharCode(buf[8]!, buf[9]!, buf[10]!, buf[11]!);
    if (tag === "WEBP") return "image/webp";
    if (tag === "WAVE") return "audio/wav";
  }
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = String.fromCharCode(buf[8]!, buf[9]!, buf[10]!, buf[11]!);
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "M4A " || brand === "m4a " || brand === "M4B ") return "audio/mp4";

    const boxSize = ((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0;
    const ftypEnd = Math.min(buf.length, boxSize >= 12 ? boxSize : buf.length, 64);
    const compatible: string[] = [];
    for (let offset = 16; offset + 4 <= ftypEnd; offset += 4) {
      compatible.push(String.fromCharCode(buf[offset]!, buf[offset + 1]!, buf[offset + 2]!, buf[offset + 3]!));
    }

    if (HEIF_IMAGE_BRANDS.has(brand)) {
      return compatible.some((b) => b === "avif" || b === "avis") ? "image/avif" : null;
    }
    if (MP4_VIDEO_BRANDS.has(brand)) return "video/mp4";

    if (compatible.some((b) => b === "avif" || b === "avis")) return "image/avif";
    if (compatible.some((b) => b === "qt  ")) return "video/quicktime";
    if (compatible.some((b) => b === "M4A " || b === "m4a " || b === "M4B ")) return "audio/mp4";
    if (compatible.some((b) => HEIF_IMAGE_BRANDS.has(b))) return null;
    if (compatible.some((b) => MP4_VIDEO_BRANDS.has(b))) return "video/mp4";
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return "audio/ogg";
  if (buf.length >= 4 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return "audio/flac";
  if (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return "audio/mpeg";
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0 && (buf[1]! & 0x06) !== 0x00 && (buf[1]! & 0x18) !== 0x08) {
    return "audio/mpeg";
  }
  return null;
}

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

function isUnspecifiedServerMime(mime: string): boolean {
  return mime === "" || mime === "application/octet-stream";
}

function isAllowedServerContentType(mime: string): boolean {
  return (
    isUnspecifiedServerMime(mime) ||
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/")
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

function maxBytesForMime(mime: string, override?: number): number {
  if (override !== undefined) return override;
  if (mime.startsWith("video/")) return DEFAULT_VIDEO_MAX_BYTES;
  if (mime.startsWith("audio/")) return DEFAULT_AUDIO_MAX_BYTES;
  return DEFAULT_IMAGE_MAX_BYTES;
}

function maxBytesForServerMime(serverMime: string, override?: number): number {
  if (override !== undefined) return override;
  if (isUnspecifiedServerMime(serverMime)) return DEFAULT_VIDEO_MAX_BYTES;
  return maxBytesForMime(serverMime);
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
      const explicitMime = cleanMime(options.mimeType);
      const detectedMime = isUnspecifiedServerMime(serverMime) ? detectMimeFromBuffer(buffer) : null;
      const mime = cleanMime(serverMime) || explicitMime || detectedMime || "";
      if (options.maxBytes === undefined && isUnspecifiedServerMime(serverMime)) {
        const realLimit = Math.min(maxBytesForMime(mime), detectedMime ? maxBytesForMime(detectedMime) : Infinity);
        if (buffer.byteLength > realLimit) {
          throw new HttpError(413, "too_large", `Файл по ссылке больше ${Math.round(realLimit / MB)} МБ`);
        }
      }
      const filename = deriveFilename(current, options.filename, mime);
      return new File([new Uint8Array(buffer)], filename, { type: mime });
    }

    throw new HttpError(422, "invalid", "Слишком много перенаправлений при загрузке файла");
  } finally {
    if (agent) await agent.close().catch(() => {});
  }
}
