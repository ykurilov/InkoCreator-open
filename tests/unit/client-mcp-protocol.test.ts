import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { fetchReferenceFromUrl } from "@server/client-mcp/fetch-url";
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
        "x-forwarded-host": "studio.kurilov.cloud, internal.local",
      });
      expect(
        mcpEndpointUrl({ config: { trustProxy: true, publicBaseUrl: undefined } as never }, "http://127.0.0.1:3000/api/mcp-token", headers),
      ).toBe("https://studio.kurilov.cloud/mcp");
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
      for (const contentType of ["text/html; charset=utf-8", "application/json", "text/plain", ""]) {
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
  });
});
