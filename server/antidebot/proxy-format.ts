import { isIP } from "node:net";

// Разбор и проверка адреса прокси для Antidebot: отклоняет localhost, link-local, метаданные и приватные сети.

export type ProxyProtocol = "auto" | "socks5" | "http";

export class ProxyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyFormatError";
  }
}

const ALLOWED_SCHEMES = new Set(["http", "https", "socks5", "socks5h"]);
const HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function isPrivateIpv4Bytes(a: number, b: number, c: number, _d: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

function isPrivateIpv4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isPrivateIpv4Bytes(p[0]!, p[1]!, p[2]!, p[3]!);
}

function parseIpv6Part(part: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (!part) return [];
  const tokens = part.split(":");
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.includes(".")) {
      if (!allowEmbeddedIpv4 || i !== tokens.length - 1 || isIP(token) !== 4) return null;
      const octets = token.split(".").map(Number);
      if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
  }
  return out;
}

function parseIpv6Bytes(rawHost: string): Uint8Array | null {
  const ip = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!ip || ip.includes("%")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  let hextets: number[];
  if (halves.length === 1) {
    const parsed = parseIpv6Part(halves[0]!, true);
    if (!parsed || parsed.length !== 8) return null;
    hextets = parsed;
  } else {
    const left = parseIpv6Part(halves[0]!, false);
    const right = parseIpv6Part(halves[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = (hextets[i]! >> 8) & 0xff;
    bytes[i * 2 + 1] = hextets[i]! & 0xff;
  }
  return bytes;
}

function isPrivateIpv6(rawHost: string): boolean {
  const b = parseIpv6Bytes(rawHost);
  if (!b) return true;
  const zeros = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (b[i] !== 0) return false;
    return true;
  };
  // ::/128 (unspecified) и ::1/128 (loopback)
  if (zeros(0, 16) || (zeros(0, 15) && b[15] === 1)) return true;
  // IPv4-совместимые ::w.x.y.z (::/96)
  if (zeros(0, 12) && isPrivateIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)) return true;
  // IPv4-mapped ::ffff:0:0/96
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff && isPrivateIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)) return true;
  // IPv4-translated ::ffff:0:0:0/96
  if (zeros(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0 && isPrivateIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)) return true;
  // NAT64 64:ff9b::/96 и локальный NAT64 RFC 8215 64:ff9b:1::/48
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (b[4] === 0x00 && b[5] === 0x01) return true;
    if (zeros(4, 12) && isPrivateIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)) return true;
  }
  // 6to4 2002::/16 (встроенный IPv4 в байтах 2..5)
  if (b[0] === 0x20 && b[1] === 0x02 && isPrivateIpv4Bytes(b[2]!, b[3]!, b[4]!, b[5]!)) return true;
  // Teredo 2001::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true;
  // Discard 100::/64 (RFC 6666)
  if (b[0] === 0x01 && b[1] === 0x00 && zeros(2, 8)) return true;
  // Documentation 2001:db8::/32 (RFC 3849)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true;
  // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  if ((b[0]! & 0xfe) === 0xfc) return true;
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true;
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return true;
  if (b[0] === 0xff) return true;
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const raw = ip.trim().replace(/^\[|\]$/g, "");
  const ver = isIP(raw);
  if (ver === 4) return isPrivateIpv4(raw);
  if (ver === 6) return isPrivateIpv6(raw);
  return true;
}

function assertPublicHost(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!clean) throw new ProxyFormatError("Укажите адрес хоста прокси");
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) {
    throw new ProxyFormatError("Локальные адреса в прокси запрещены");
  }
  const raw = clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean;
  const ver = isIP(raw);
  if (ver === 4) {
    if (isPrivateIpv4(raw)) throw new ProxyFormatError("Приватные и локальные IP-адреса в прокси запрещены");
    return raw;
  }
  if (ver === 6) {
    if (isPrivateIpv6(raw)) throw new ProxyFormatError("Приватные и локальные IPv6-адреса в прокси запрещены");
    return `[${raw}]`;
  }
  if (!HOSTNAME_PATTERN.test(clean)) throw new ProxyFormatError("Неверный адрес хоста прокси");
  return clean;
}

function parsePort(rawPort: string): number {
  if (!/^\d{1,5}$/.test(rawPort)) throw new ProxyFormatError("Неверный порт прокси");
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyFormatError("Порт прокси должен быть от 1 до 65535");
  return port;
}

function buildProxyUrl(scheme: string, host: string, port: number, username?: string, password?: string): string {
  const auth = username ? `${encodeURIComponent(username)}${password !== undefined ? `:${encodeURIComponent(password)}` : ""}@` : "";
  let parsed: URL;
  try { parsed = new URL(`${scheme}://${auth}${host}:${port}`); } catch { throw new ProxyFormatError("Неверный формат прокси"); }
  return `${scheme}://${auth}${assertPublicHost(parsed.hostname)}:${parsePort(parsed.port)}`;
}

function parseHostPort(raw: string): { host: string; port: number } {
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0 || raw[close + 1] !== ":") throw new ProxyFormatError("Неверный формат хоста и порта прокси");
    return { host: raw.slice(0, close + 1), port: parsePort(raw.slice(close + 2)) };
  }
  const idx = raw.lastIndexOf(":");
  if (idx <= 0) throw new ProxyFormatError("Укажите порт прокси в формате host:port");
  return { host: raw.slice(0, idx), port: parsePort(raw.slice(idx + 1)) };
}

const isHostPortSuffix = (s: string) => (s.startsWith("[") ? /\]:\d{1,5}$/.test(s) : /^[^:]+:\d{1,5}$/.test(s));

export function parseProxyInput(raw: string, protocol: ProxyProtocol = "auto"): string[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new ProxyFormatError("Укажите прокси");
  if (/[\s\r\n\0-\x1f\x7f]/.test(trimmed)) throw new ProxyFormatError("Строка прокси не должна содержать пробелы или переносы строк");

  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (!ALLOWED_SCHEMES.has(scheme)) throw new ProxyFormatError("Поддерживаются только протоколы socks5, socks5h, http и https");
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { throw new ProxyFormatError("Неверный URL прокси"); }
    if (!parsed.port) throw new ProxyFormatError("Укажите порт прокси");
    if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
      throw new ProxyFormatError("В адресе прокси не должно быть пути или параметров");
    }
    const checkedHost = assertPublicHost(parsed.hostname);
    const checkedPort = parsePort(parsed.port);
    let username: string | undefined;
    let password: string | undefined;
    try {
      username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
      password = parsed.username ? decodeURIComponent(parsed.password) : undefined;
    } catch {
      throw new ProxyFormatError("Некорректное экранирование логина или пароля прокси");
    }
    return [buildProxyUrl(scheme, checkedHost, checkedPort, username, password)];
  }

  let host: string;
  let port: number;
  let username: string | undefined;
  let password: string | undefined;
  const at = trimmed.lastIndexOf("@");
  if (at > 0 && !trimmed.slice(0, at).includes("://") && isHostPortSuffix(trimmed.slice(at + 1))) {
    const creds = trimmed.slice(0, at);
    const colon = creds.indexOf(":");
    if (colon <= 0) throw new ProxyFormatError("Укажите логин и пароль прокси в формате user:pass@host:port");
    username = creds.slice(0, colon);
    password = creds.slice(colon + 1);
    ({ host, port } = parseHostPort(trimmed.slice(at + 1)));
  } else {
    const parts = trimmed.split(":");
    if (parts.length >= 4) {
      host = parts[0]!;
      port = parsePort(parts[1]!);
      username = parts[2]!;
      password = parts.slice(3).join(":");
    } else if (at <= 0 && parts.length === 2) {
      host = parts[0]!;
      port = parsePort(parts[1]!);
    } else {
      throw new ProxyFormatError("Неверный формат прокси (используйте ip:port:user:pass, user:pass@ip:port или URL)");
    }
  }

  return (protocol === "auto" ? ["socks5", "http"] : [protocol]).map((s) => buildProxyUrl(s, host, port, username, password));
}

export function extractProxySecrets(rawProxy: string | null | undefined): string[] {
  const trimmed = rawProxy?.trim();
  if (!trimmed) return [];
  const secrets = new Set<string>([trimmed]);
  const addPass = (pwd: string | undefined) => {
    if (!pwd) return;
    secrets.add(pwd);
    try { const d = decodeURIComponent(pwd); if (d) secrets.add(d); } catch { /* noop */ }
    try { const e = encodeURIComponent(pwd); if (e) secrets.add(e); } catch { /* noop */ }
  };

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try { addPass(new URL(trimmed).password); } catch {
      const rest = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      const at = rest.lastIndexOf("@");
      const colon = at > 0 ? rest.slice(0, at).indexOf(":") : -1;
      if (colon >= 0) addPass(rest.slice(colon + 1, at));
    }
    return [...secrets];
  }

  const at = trimmed.lastIndexOf("@");
  if (at > 0 && isHostPortSuffix(trimmed.slice(at + 1))) {
    const colon = trimmed.slice(0, at).indexOf(":");
    if (colon >= 0) addPass(trimmed.slice(colon + 1, at));
    return [...secrets];
  }

  const parts = trimmed.split(":");
  if (parts.length >= 4) addPass(parts.slice(3).join(":"));
  return [...secrets];
}

export function sanitizeSecretText(text: string | null | undefined, secrets: Iterable<string | null | undefined> = []): string | null {
  if (!text) return null;
  let cleaned = text
    .replace(/\b(https?|socks5h?):\/\/[^@\s]+@/gi, "$1://***@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***")
    .replace(/\badb_mcp_[A-Za-z0-9_-]+/g, "adb_mcp_***");
  const uniqueSecrets = [...new Set([...secrets].filter((s): s is string => typeof s === "string" && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  if (uniqueSecrets.length > 0) {
    const pattern = new RegExp(uniqueSecrets.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
    cleaned = cleaned.replace(pattern, "***");
  }
  return cleaned.trim().slice(0, 1000) || null;
}
