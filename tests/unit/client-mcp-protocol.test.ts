import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { detectMimeFromBuffer, fetchReferenceFromUrl } from "@server/client-mcp/fetch-url";
import { DEFAULT_PROTOCOL_VERSION, handleMcpMessage, negotiateProtocolVersion } from "@server/client-mcp/protocol";
import { mcpEndpointUrl, parseBearerHeader } from "@server/client-mcp/tokens";
import { redact } from "@server/error-log/record";
import { HttpError } from "@server/http/errors";

describe("client-mcp protocol & security (unit)", () => {
  const dummyCtx = {
    deps: {} as never,
    userId: "00000000-0000-7000-8000-000000000001",
    requestUrl: "https://studio.example.com/mcp",
    onLaunched: () => {},
  };

  describe("JSON-RPC 2.0 parsing & dispatch", () => {
    it("returns -32700 Parse error (HTTP 400) on invalid JSON", async () => {
      const res = await handleMcpMessage("{not valid json", dummyCtx);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    });

    it("returns -32600 Invalid Request (HTTP 400) on malformed JSON-RPC structures", async () => {
      for (const bad of ["[]", "null", "123", JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }), JSON.stringify({ jsonrpc: "2.0", id: 1 })]) {
        const res = await handleMcpMessage(bad, dummyCtx);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
          jsonrpc: "2.0",
          error: { code: -32600 },
        });
      }
    });

    it("negotiates supported protocol versions and falls back to 2025-03-26", () => {
      expect(negotiateProtocolVersion("2025-06-18")).toBe("2025-06-18");
      expect(negotiateProtocolVersion("2025-03-26")).toBe("2025-03-26");
      expect(negotiateProtocolVersion("2024-11-05")).toBe("2024-11-05");
      expect(negotiateProtocolVersion("2020-01-01")).toBe(DEFAULT_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion(undefined)).toBe(DEFAULT_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion(123)).toBe(DEFAULT_PROTOCOL_VERSION);
    });

    it("handles initialize request with negotiated protocol version and capabilities", async () => {
      const res = await handleMcpMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1.0" } },
        }),
        dummyCtx,
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "inkocreator", version: "1.0.0" },
        },
      });
      expect(typeof (res.body as { result: { instructions: string } }).result.instructions).toBe("string");
    });

    it("returns 202 Accepted without body for notifications", async () => {
      for (const method of ["notifications/initialized", "notifications/cancelled", "notifications/custom"]) {
        const res = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", method, params: {} }), dummyCtx);
        expect(res.status).toBe(202);
        expect(res.body).toBeNull();
      }
    });

    it("handles ping request", async () => {
      const res = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: "p-1", method: "ping" }), dummyCtx);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ jsonrpc: "2.0", id: "p-1", result: {} });
    });

    it("returns -32601 Method not found for unknown methods", async () => {
      const res = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "resources/list" }), dummyCtx);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 9,
        error: { code: -32601 },
      });
    });

    it("returns -32602 for unknown tool name in tools/call", async () => {
      const res = await handleMcpMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "delete_everything", arguments: {} } }),
        dummyCtx,
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 10,
        error: { code: -32602 },
      });
    });

    it("Audit13 Task1: generate_image и generate_video имеют idempotentHint: false и явно предупреждают о clientId", async () => {
      const res = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }), dummyCtx);
      expect(res.status).toBe(200);
      const tools = (res.body as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, { description?: string }> }; annotations: { idempotentHint?: boolean } }> } }).result.tools;
      for (const toolName of ["generate_image", "generate_video"]) {
        const tool = tools.find((t) => t.name === toolName);
        expect(tool, toolName).toBeDefined();
        expect(tool!.annotations.idempotentHint, `${toolName}.idempotentHint`).toBe(false);
        expect(tool!.description, `${toolName}.description`).toMatch(/безопасных повторов.*clientId/i);
        expect(tool!.inputSchema.properties?.clientId?.description, `${toolName}.clientId.description`).toMatch(
          /безопасных повторов.*clientId/i,
        );
      }
    });

    it("Audit14B: build_character_sheet имеет idempotentHint: false и описание clientId для безопасного повтора", async () => {
      const res = await handleMcpMessage(JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list" }), dummyCtx);
      expect(res.status).toBe(200);
      const tools = (
        res.body as {
          result: {
            tools: Array<{
              name: string;
              description: string;
              inputSchema: { properties?: Record<string, { description?: string }> };
              annotations: { idempotentHint?: boolean };
            }>;
          };
        }
      ).result.tools;
      const tool = tools.find((t) => t.name === "build_character_sheet");
      expect(tool).toBeDefined();
      expect(tool!.annotations.idempotentHint).toBe(false);
      expect(tool!.inputSchema.properties?.clientId?.description).toMatch(/безопасн.*повтор.*UUID/i);
    });
  });

  describe("Bearer token parsing & error-log redaction", () => {
    const validToken = `inko_${"aB12cD34eF56gH78iJ90kL12mN34oP56qR78sT90uVw"}`;

    it("parses valid Bearer token case-insensitively and rejects malformed values", () => {
      expect(parseBearerHeader(`Bearer ${validToken}`)).toBe(validToken);
      expect(parseBearerHeader(`bearer   ${validToken}`)).toBe(validToken);
      expect(parseBearerHeader(undefined)).toBeNull();
      expect(parseBearerHeader("")).toBeNull();
      expect(parseBearerHeader(`Basic ${validToken}`)).toBeNull();
      expect(parseBearerHeader(`Bearer wrong_${"a".repeat(40)}`)).toBeNull();
      expect(parseBearerHeader(`Bearer inko_short`)).toBeNull();
      expect(parseBearerHeader(`Bearer ${validToken} extra`)).toBeNull();
      expect(parseBearerHeader(`Bearer inko_abc def${"a".repeat(36)}`)).toBeNull();
    });

    it("redacts raw inko_ tokens in error-log text", () => {
      const lettersOnlyToken = `inko_${"aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJkLmNoPq"}`;
      expect(redact(`token=${validToken}`)).not.toContain(validToken);
      expect(redact(`leaked ${lettersOnlyToken} here`)).not.toContain(lettersOnlyToken);
      expect(redact(`Authorization: Bearer ${validToken}`)).not.toContain(validToken);
    });

    it("resolves mcpEndpointUrl using X-Forwarded-* only when trustProxy is enabled and publicBaseUrl is unset", () => {
      const headers = new Headers({
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "studio.example.com, internal.local",
      });
      expect(
        mcpEndpointUrl({ config: { trustProxy: true, publicBaseUrl: undefined } as never }, "http://127.0.0.1:3000/api/mcp-token", headers),
      ).toBe("https://studio.example.com/mcp");
      expect(
        mcpEndpointUrl({ config: { trustProxy: false, publicBaseUrl: undefined } as never }, "http://127.0.0.1:3000/api/mcp-token", headers),
      ).toBe("http://127.0.0.1:3000/mcp");
      expect(
        mcpEndpointUrl(
          { config: { trustProxy: true, publicBaseUrl: "https://configured.example.com/" } as never },
          "http://127.0.0.1:3000/api/mcp-token",
          headers,
        ),
      ).toBe("https://configured.example.com/mcp");
    });
  });

  describe("fetchReferenceFromUrl SSRF protection", () => {
    const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);

    it("rejects non-https schemes", async () => {
      for (const bad of ["http://example.com/a.png", "file:///etc/passwd", "ftp://example.com/a.png", "data:image/png;base64,AA=="]) {
        await expect(fetchReferenceFromUrl(bad, { lookup: publicLookup })).rejects.toBeInstanceOf(HttpError);
      }
    });

    it("rejects URLs with userinfo", async () => {
      await expect(fetchReferenceFromUrl("https://user:pass@example.com/a.png", { lookup: publicLookup })).rejects.toBeInstanceOf(HttpError);
      await expect(fetchReferenceFromUrl("https://user@example.com/a.png", { lookup: publicLookup })).rejects.toBeInstanceOf(HttpError);
    });

    it("rejects localhost and local/internal hostnames", async () => {
      for (const host of ["localhost", "sub.localhost", "printer.local", "metadata.internal"]) {
        await expect(fetchReferenceFromUrl(`https://${host}/a.png`, { lookup: publicLookup })).rejects.toBeInstanceOf(HttpError);
      }
    });

    it("rejects literal private IPv4 and IPv6 addresses", async () => {
      for (const host of [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "[::1]",
        "[fe80::1]",
        "[fec0::1]",
        "[100::1]",
        "[2001:db8::1]",
        "[fc00::1]",
        "[::ffff:127.0.0.1]",
      ]) {
        await expect(fetchReferenceFromUrl(`https://${host}/a.png`, { lookup: publicLookup })).rejects.toBeInstanceOf(HttpError);
      }
    });

    it("rejects non-standard ports and allows explicit :443", async () => {
      const fetchSpy = vi.fn();
      for (const bad of ["https://example.com:8443/a.png", "https://example.com:8080/a.png", "https://example.com:22/a.png"]) {
        await expect(fetchReferenceFromUrl(bad, { lookup: publicLookup, fetch: fetchSpy as never })).rejects.toMatchObject({
          status: 422,
          code: "invalid",
        });
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#224466" } }).png().toBuffer();
      const fetchOk = vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } }));
      const file = await fetchReferenceFromUrl("https://cdn.example.com:443/a.png", { lookup: publicLookup, fetch: fetchOk as never });
      expect(file.size).toBe(png.length);
    });

    it("rejects disallowed server Content-Type (text/html, application/json, text/plain) before reading body", async () => {
      for (const contentType of ["text/html; charset=utf-8", "application/json", "text/plain"]) {
        let pulled = false;
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>(
          {
            pull() {
              pulled = true;
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        const headers: Record<string, string> = contentType ? { "content-type": contentType } : {};
        const fetchBadType = vi.fn(async () => new Response(stream, { status: 200, headers }));
        await expect(
          fetchReferenceFromUrl("https://cdn.example.com/page", { lookup: publicLookup, fetch: fetchBadType as never }),
        ).rejects.toMatchObject({ status: 422, code: "invalid" });
        expect(pulled).toBe(false);
        expect(cancelled).toBe(true);
      }
    });

    it("uses server Content-Type (not client mimeType option) for size limit", async () => {
      const fetchOversizeImage = vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: {
              "content-type": "image/png",
              "content-length": String(25 * 1024 * 1024),
            },
          }),
      );
      await expect(
        fetchReferenceFromUrl("https://cdn.example.com/not-a-video.mp4", {
          lookup: publicLookup,
          fetch: fetchOversizeImage as never,
          mimeType: "video/mp4",
          filename: "spoofed.mp4",
        }),
      ).rejects.toMatchObject({ status: 413, code: "too_large" });
    });

    it("maps stream read errors and timeouts inside readBodyWithLimit to HttpError(422)", async () => {
      const brokenStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("socket hang up"));
        },
      });
      const fetchBroken = vi.fn(async () => new Response(brokenStream, { status: 200, headers: { "content-type": "image/png" } }));
      await expect(
        fetchReferenceFromUrl("https://cdn.example.com/broken.png", { lookup: publicLookup, fetch: fetchBroken as never }),
      ).rejects.toMatchObject({ status: 422, code: "invalid" });

      const timeoutStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          controller.error(err);
        },
      });
      const fetchTimeout = vi.fn(async () => new Response(timeoutStream, { status: 200, headers: { "content-type": "image/png" } }));
      await expect(
        fetchReferenceFromUrl("https://cdn.example.com/slow.png", { lookup: publicLookup, fetch: fetchTimeout as never }),
      ).rejects.toMatchObject({ status: 422, code: "invalid" });
    });

    it("blocks private DNS via undici.Agent lookup in a single resolve when custom fetch is not provided", async () => {
      const privateLookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
      await expect(
        fetchReferenceFromUrl("https://rebind-agent.example.com/img.png", { lookup: privateLookup }),
      ).rejects.toMatchObject({ status: 422, code: "invalid" });
      expect(privateLookup).toHaveBeenCalledTimes(1);
    });

    it("rejects hostname when any resolved DNS record is private", async () => {
      const mixedLookup = vi.fn(async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]);
      const fetchSpy = vi.fn();
      await expect(fetchReferenceFromUrl("https://rebind.example.com/img.png", { lookup: mixedLookup, fetch: fetchSpy as never })).rejects.toBeInstanceOf(HttpError);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("re-checks every redirect hop and blocks redirects to http or private IP", async () => {
      const lookup = vi.fn(async (host: string) =>
        host === "internal.example.com" ? [{ address: "169.254.169.254", family: 4 }] : [{ address: "93.184.216.34", family: 4 }],
      );
      const fetchRedirectToPrivate = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://internal.example.com/latest" } }));
      await expect(fetchReferenceFromUrl("https://public.example.com/start", { lookup, fetch: fetchRedirectToPrivate as never })).rejects.toBeInstanceOf(HttpError);
      expect(fetchRedirectToPrivate).toHaveBeenCalledTimes(1);
      expect(fetchRedirectToPrivate).toHaveBeenCalledWith("https://public.example.com/start", expect.objectContaining({ redirect: "manual" }));

      const fetchRedirectToHttp = vi.fn(async () => new Response(null, { status: 301, headers: { location: "http://public.example.com/img.png" } }));
      await expect(fetchReferenceFromUrl("https://public.example.com/start", { lookup, fetch: fetchRedirectToHttp as never })).rejects.toBeInstanceOf(HttpError);
      expect(fetchRedirectToHttp).toHaveBeenCalledTimes(1);
    });

    it("blocks redirect loops exceeding maxRedirects (3)", async () => {
      let step = 0;
      const fetchLoop = vi.fn(async () => new Response(null, { status: 302, headers: { location: `https://public.example.com/hop-${++step}` } }));
      await expect(fetchReferenceFromUrl("https://public.example.com/hop-0", { lookup: publicLookup, fetch: fetchLoop as never })).rejects.toBeInstanceOf(HttpError);
      expect(fetchLoop).toHaveBeenCalledTimes(4);
    });

    it("enforces maxBytes during streaming even without Content-Length", async () => {
      const chunk = new Uint8Array(600);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.close();
        },
      });
      const fetchLarge = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "image/png" } }));
      await expect(
        fetchReferenceFromUrl("https://public.example.com/huge.png", { lookup: publicLookup, fetch: fetchLarge as never, maxBytes: 1000 }),
      ).rejects.toMatchObject({ status: 413, code: "too_large" });
    });

    it("downloads valid https image from public IP and returns File", async () => {
      const png = await sharp({ create: { width: 160, height: 160, channels: 3, background: "#336699" } }).png().toBuffer();
      const fetchOk = vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } }));
      const file = await fetchReferenceFromUrl("https://cdn.example.com/assets/sample.png", { lookup: publicLookup, fetch: fetchOk as never });
      expect(file).toBeInstanceOf(File);
      expect(file.name).toBe("sample.png");
      expect(file.type).toBe("image/png");
      expect(file.size).toBe(png.length);
    });

    it("Audit12 Task12b: использует лимиты из shared/limits.ts (видео до 100 МБ, свыше 100 МБ — 413)", async () => {
      const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
      // 80 МБ (в пределах 100 МБ, но больше старого лимита 50 МБ) — Content-Length не отклоняется
      const fetch80Mb = vi.fn(
        async () =>
          new Response(new Uint8Array(mp4Bytes), {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "content-length": String(80 * 1024 * 1024),
            },
          }),
      );
      const okFile = await fetchReferenceFromUrl("https://cdn.example.com/clip.mp4", { lookup: publicLookup, fetch: fetch80Mb as never });
      expect(okFile.type).toBe("video/mp4");

      // 105 МБ (> 100 МБ) — отклоняется 413
      const fetch105Mb = vi.fn(
        async () =>
          new Response(new Uint8Array(mp4Bytes), {
            status: 200,
            headers: {
              "content-type": "video/mp4",
              "content-length": String(105 * 1024 * 1024),
            },
          }),
      );
      await expect(
        fetchReferenceFromUrl("https://cdn.example.com/huge.mp4", { lookup: publicLookup, fetch: fetch105Mb as never }),
      ).rejects.toMatchObject({ status: 413, code: "too_large" });
    });

    it("Audit12 Task12b: при application/octet-stream без расширения определяет MIME по magic bytes", async () => {
      const samples: Array<{ name: string; bytes: Uint8Array; expectedMime: string }> = [
        { name: "jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), expectedMime: "image/jpeg" },
        { name: "png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), expectedMime: "image/png" },
        { name: "webp", bytes: Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1"), expectedMime: "image/webp" },
        { name: "gif", bytes: Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"), expectedMime: "image/gif" },
        { name: "mp4", bytes: Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00", "latin1"), expectedMime: "video/mp4" },
        { name: "mov", bytes: Buffer.from("\x00\x00\x00\x14ftypqt  \x00\x00\x02\x00", "latin1"), expectedMime: "video/quicktime" },
        { name: "webm", bytes: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]), expectedMime: "video/webm" },
        { name: "mp3-id3", bytes: Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), expectedMime: "audio/mpeg" },
        { name: "wav", bytes: Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1"), expectedMime: "audio/wav" },
        { name: "ogg", bytes: Buffer.from("OggS\x00\x02\x00\x00", "latin1"), expectedMime: "audio/ogg" },
        { name: "flac", bytes: Buffer.from("fLaC\x00\x00\x00\x22", "latin1"), expectedMime: "audio/flac" },
      ];

      for (const s of samples) {
        const fetchOctet = vi.fn(
          async () =>
            new Response(new Uint8Array(s.bytes), {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            }),
        );
        const file = await fetchReferenceFromUrl("https://cdn.example.com/download?id=abc", {
          lookup: publicLookup,
          fetch: fetchOctet as never,
        });
        expect(file.type, s.name).toBe(s.expectedMime);
      }
    });

    it("Audit13 Task7: detectMimeFromBuffer различает HEIC/M4A/MP4-бренды, а при octet-stream приоритет у явного options.mimeType", async () => {
      const ftyp = (brand: string) => Buffer.from(`\x00\x00\x00\x18ftyp${brand}\x00\x00\x02\x00`, "latin1");

      // HEIC / MIF не должны определяться как video/mp4
      for (const brand of ["heic", "heix", "hevc", "hevx", "mif1", "msf1", "xxxx"]) {
        expect(detectMimeFromBuffer(ftyp(brand)), brand).toBeNull();
      }
      // Аудио-бренды ISO BMFF
      for (const brand of ["M4A ", "m4a ", "M4B "]) {
        expect(detectMimeFromBuffer(ftyp(brand)), brand).toBe("audio/mp4");
      }
      // Известные видео-бренды MP4 / 3GP
      for (const brand of ["isom", "iso2", "mp41", "mp42", "avc1", "mp4v", "M4V ", "3gp4", "3gp5", "3gp6", "f4v ", "dash"]) {
        expect(detectMimeFromBuffer(ftyp(brand)), brand).toBe("video/mp4");
      }

      // При application/octet-stream явно переданный options.mimeType имеет приоритет над угадыванием по magic bytes
      const fetchAudioMp4 = vi.fn(
        async () =>
          new Response(new Uint8Array(ftyp("isom")), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          }),
      );
      const audioFile = await fetchReferenceFromUrl("https://cdn.example.com/download?id=track", {
        lookup: publicLookup,
        fetch: fetchAudioMp4 as never,
        mimeType: "audio/mp4",
      });
      expect(audioFile.type).toBe("audio/mp4");

      // HEIC с application/octet-stream без options.mimeType получает пустой MIME (не video/mp4)
      const fetchHeic = vi.fn(
        async () =>
          new Response(new Uint8Array(ftyp("heic")), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          }),
      );
      const heicFile = await fetchReferenceFromUrl("https://cdn.example.com/download?id=photo", {
        lookup: publicLookup,
        fetch: fetchHeic as never,
      });
      expect(heicFile.type).toBe("");

      // m4a в нижнем регистре с application/octet-stream без options.mimeType → audio/mp4
      const fetchM4a = vi.fn(
        async () =>
          new Response(new Uint8Array(ftyp("m4a ")), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          }),
      );
      const m4aFile = await fetchReferenceFromUrl("https://cdn.example.com/download?id=voice", {
        lookup: publicLookup,
        fetch: fetchM4a as never,
      });
      expect(m4aFile.type).toBe("audio/mp4");
    });

    it("Audit14B: detectMimeFromBuffer поддерживает расширенные MP4-бренды и compatible_brands, но не помечает HEIC/HEIF как video/mp4", () => {
      const makeFtyp = (major: string, compat: string[] = [], declaredSize?: number, trailing = "") => {
        const size = declaredSize ?? 16 + compat.length * 4;
        const header = Buffer.alloc(4);
        header.writeUInt32BE(size, 0);
        return Buffer.concat([
          header,
          Buffer.from(`ftyp${major}\x00\x00\x02\x00${compat.join("")}${trailing}`, "latin1"),
        ]);
      };

      // Новые видео-бренды как major_brand
      for (const brand of ["iso3", "iso4", "iso5", "iso6", "3g2a", "3g2b", "mp71", "hvc1", "hev1", "msnv", "av01"]) {
        expect(detectMimeFromBuffer(makeFtyp(brand)), brand).toBe("video/mp4");
      }

      // Неизвестный major_brand, но известный бренд в compatible_brands
      expect(detectMimeFromBuffer(makeFtyp("xxxx", ["iso5", "avc1"]))).toBe("video/mp4");
      expect(detectMimeFromBuffer(makeFtyp("xxxx", ["M4A ", "isom"]))).toBe("audio/mp4");
      expect(detectMimeFromBuffer(makeFtyp("xxxx", ["qt  "]))).toBe("video/quicktime");
      expect(detectMimeFromBuffer(makeFtyp("mif1", ["avif", "mif1"]))).toBe("image/avif");

      // HEIC/HEIF не должны становиться video/mp4, даже если в compatible_brands есть isom/mp42
      for (const brand of ["heic", "heix", "hevc", "hevx", "mif1", "msf1"]) {
        expect(detectMimeFromBuffer(makeFtyp(brand, ["isom", "mp42"])), `${brand}+isom`).toBeNull();
      }
      expect(detectMimeFromBuffer(makeFtyp("xxxx", ["heic"]))).toBeNull();

      // Не выходим за границы ftyp-бокса и лимит 64 байта
      expect(detectMimeFromBuffer(makeFtyp("xxxx", ["yyyy"], 20, "isom"))).toBeNull();
      const pad12 = Array.from({ length: 12 }, () => "yyyy"); // 16 + 48 = 64 байта
      expect(detectMimeFromBuffer(makeFtyp("xxxx", [...pad12, "isom"]))).toBeNull();
    });

    it("Audit14B: fetchReferenceFromUrl разрешает ответ без Content-Type и определяет тип по magic bytes или options.mimeType", async () => {
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const fetchNoCtJpeg = vi.fn(async () => new Response(jpegBytes, { status: 200 }));
      const jpegFile = await fetchReferenceFromUrl("https://cdn.example.com/download?id=img", {
        lookup: publicLookup,
        fetch: fetchNoCtJpeg as never,
      });
      expect(jpegFile.type).toBe("image/jpeg");

      const iso5Bytes = Buffer.from("\x00\x00\x00\x18ftypiso5\x00\x00\x02\x00isomiso6", "latin1");
      const fetchNoCtMp4 = vi.fn(async () => new Response(new Uint8Array(iso5Bytes), { status: 200 }));
      const mp4File = await fetchReferenceFromUrl("https://cdn.example.com/download?id=vid", {
        lookup: publicLookup,
        fetch: fetchNoCtMp4 as never,
      });
      expect(mp4File.type).toBe("video/mp4");

      // При отсутствии Content-Type явный options.mimeType имеет приоритет
      const fetchNoCtAudio = vi.fn(async () => new Response(new Uint8Array(iso5Bytes), { status: 200 }));
      const audioFile = await fetchReferenceFromUrl("https://cdn.example.com/download?id=aud", {
        lookup: publicLookup,
        fetch: fetchNoCtAudio as never,
        mimeType: "audio/mp4",
      });
      expect(audioFile.type).toBe("audio/mp4");

      // Видео без Content-Type с Content-Length 80 МБ (до 100 МБ) не отклоняется по лимиту картинок 20 МБ
      const fetchNoCtBigVid = vi.fn(
        async () =>
          new Response(new Uint8Array(iso5Bytes), {
            status: 200,
            headers: { "content-length": String(80 * 1024 * 1024) },
          }),
      );
      const bigVid = await fetchReferenceFromUrl("https://cdn.example.com/download?id=bigvid", {
        lookup: publicLookup,
        fetch: fetchNoCtBigVid as never,
      });
      expect(bigVid.type).toBe("video/mp4");
    });
  });
});
