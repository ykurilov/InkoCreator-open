import { beforeEach, describe, expect, it, vi } from "vitest";
import { failureMessage } from "@shared/failures";
import { createMcpClient, ELEVENLABS_MCP_RESULT_HOST, mcpClientInfoFor, McpGatewayError } from "@server/providers/elevenlabs-mcp/mcp-client";
import {
  buildImageToolArgs,
  buildStatusToolArgs,
  buildUploadToolArgs,
  buildVideoToolArgs,
  parseSubmitToolResult,
} from "@server/providers/elevenlabs-mcp/mapping";
import { createElevenLabsMcpProvider } from "@server/providers/elevenlabs-mcp";
import type { ImageTask, VideoTask } from "@server/providers/types";

// Тесты Streamable HTTP MCP-клиента Antidebot и маппинга ошибок шлюза.
// Никаких сетевых вызовов наружу: только подменный fetch.

const journal = vi.hoisted(() => ({ errors: [] as { code: string; message: string; details?: unknown }[] }));
vi.mock("@server/error-log/index", () => ({
  logError: (code: string, message: string, fields?: { details?: unknown }) =>
    journal.errors.push({ code, message: String(message), details: fields?.details }),
  logWarning: () => {},
  logInfo: () => {},
}));

const SECRET_TOKEN = "adb_mcp_super_secret_token_987654321";
const MCP_URL = "http://127.0.0.1:19999/api/profiles/prof_1/mcp";
const SERVICE_DOWN = "Сервис временно недоступен, кредиты вернулись";
const FORBIDDEN_CLIENT_WORDS = /(?<![\p{L}\p{N}_])(mcp|прокси|proxy|шлюз[ауеом]*|gateway|antidebot)(?![\p{L}\p{N}_])/iu;

beforeEach(() => {
  journal.errors.length = 0;
});

describe("McpClient: Streamable HTTP JSON-RPC 2.0", () => {
  it("автоматически делает initialize + notifications/initialized, запоминает Mcp-Session-Id и кэширует tools/list", async () => {
    const seen: Array<{ method: string; sessionId: string | null; auth: string | null; accept: string | null; params?: Record<string, unknown> }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      expect(String(input)).toBe(MCP_URL);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: Record<string, unknown> };
      seen.push({
        method: body.method,
        sessionId: headers.get("mcp-session-id"),
        auth: headers.get("authorization"),
        accept: headers.get("accept"),
        params: body.params,
      });

      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "elevenlabs" } } }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-alpha" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "creative_generate_image", inputSchema: { type: "object", properties: { prompt: { type: "string" } } } }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected method ${body.method}`);
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    const tools1 = await client.listTools();
    const tools2 = await client.listTools();

    expect(tools1).toHaveLength(1);
    expect(tools1[0]!.name).toBe("creative_generate_image");
    expect(tools2).toEqual(tools1);
    expect(client.sessionId()).toBe("sess-alpha");

    // tools/list должен был вызваться ровно 1 раз (кэш на время сессии)
    expect(seen.map((s) => s.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(seen[0]!.params?.clientInfo).toEqual({ name: "Visual Studio Code", version: "1.99.3" });
    expect(JSON.stringify(seen[0]!.params)).not.toMatch(/inko/i);
    expect(seen[0]!.sessionId).toBeNull();
    expect(seen[1]!.sessionId).toBe("sess-alpha");
    expect(seen[2]!.sessionId).toBe("sess-alpha");
    for (const req of seen) {
      expect(req.auth).toBe(`Bearer ${SECRET_TOKEN}`);
      expect(req.accept).toContain("application/json");
      expect(req.accept).toContain("text/event-stream");
    }
  });

  it("парсит SSE-ответ (text/event-stream) с прогресс-уведомлениями и извлекает финальный JSON-RPC response по id", async () => {
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        return new Response(
          [
            ": stream opened",
            "event: message",
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } })}`,
            "",
            "",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "mcp-session-id": "sess-sse" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/call") {
        const sse = [
          "event: message",
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 50 } })}`,
          "",
          "event: message",
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: "run_sse_1", status: "pending" }) }] } })}`,
          "",
        ].join("\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    const res = await client.callTool("creative_generate_image", { prompt: "cat" });
    expect(res.content[0]).toMatchObject({ type: "text" });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ flow_run_id: "run_sse_1", status: "pending" });
  });

  it("переинициализирует сессию при 404 (устаревший Mcp-Session-Id) и повторяет запрос", async () => {
    let initCount = 0;
    let callCount = 0;
    const seenSessions: Array<string | null> = [];

    const fetchStub: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        initCount++;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": `sess-${initCount}` },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/call") {
        callCount++;
        seenSessions.push(headers.get("mcp-session-id"));
        if (callCount === 1) {
          return new Response(JSON.stringify({ error: "session_not_found" }), { status: 404, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"flow_run_id":"run_ok"}' }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    const result = await client.callTool("creative_generate_image", { prompt: "dog" });
    expect(initCount).toBe(2);
    expect(callCount).toBe(2);
    expect(seenSessions).toEqual(["sess-1", "sess-2"]);
    expect(client.sessionId()).toBe("sess-2");
    expect(result.content).toHaveLength(1);
  });

  it("callTool с allowSessionRetry: false НЕ повторяет запрос при 404 session_expired, но сбрасывает сессию", async () => {
    let initCount = 0;
    let callCount = 0;

    const fetchStub: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        initCount++;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": `sess-${initCount}` },
        });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        callCount++;
        return new Response(JSON.stringify({ error: "session_not_found" }), { status: 404, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    await expect(client.callTool("creative_generate_image", { prompt: "dog" }, { allowSessionRetry: false })).rejects.toMatchObject({
      kind: "session_expired",
    });
    expect(initCount).toBe(1);
    expect(callCount).toBe(1);
    expect(client.sessionId()).toBeNull();
  });

  it("платный submit (generateImage и runFlowNodes) НЕ повторяет tools/call при 404 session_expired", async () => {
    let paidCalls = 0;
    const flowTools = [
      { name: "creative_generate_image", inputSchema: { properties: { model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_create_asset_upload", inputSchema: { properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } } },
      { name: "creative_finalize_asset_upload", inputSchema: { properties: { asset_id: { type: "string" } } } },
      { name: "creative_create_flow", inputSchema: { properties: {} } },
      { name: "creative_add_flow_asset_node", inputSchema: { properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } } } },
      { name: "creative_add_flow_node", inputSchema: { properties: { flow_id: { type: "string" }, node_type: { type: "string" }, model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_connect_flow_nodes", inputSchema: { properties: { flow_id: { type: "string" }, edges: { type: "array" } } } },
      { name: "creative_run_flow_nodes", inputSchema: { properties: { flow_id: { type: "string" }, node_ids: { type: "array" } } } },
      { name: "creative_get_flow_run_status", inputSchema: { properties: { flow_id: { type: "string" }, session_ids: { type: "array" } } } },
    ];
    let sessSeq = 0;
    const fetchStub: typeof fetch = async (input, init) => {
      if (String(input) === `${MCP_URL}/upload-media`) {
        return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: 4 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": `s-${++sessSeq}` },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: flowTools } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const ok = (payload: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }), { status: 200, headers: { "content-type": "application/json" } });
      const name = rpc.params?.name;
      if (name === "creative_generate_image" || name === "creative_run_flow_nodes") {
        paidCalls++;
        return new Response(JSON.stringify({ error: "session_not_found" }), { status: 404, headers: { "content-type": "application/json" } });
      }
      if (name === "creative_create_asset_upload") return ok({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" });
      if (name === "creative_finalize_asset_upload") return ok({ ok: true });
      if (name === "creative_create_flow") return ok({ flow_id: "fl_1" });
      if (name === "creative_add_flow_asset_node") return ok({ node_id: "na_1" });
      if (name === "creative_add_flow_node") return ok({ node_id: "ng_1" });
      if (name === "creative_connect_flow_nodes") return ok({ ok: true });
      throw new Error(`unexpected ${name}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    // Прямой generateImage: ровно 1 вызов, без повтора
    await expect(provider.submit({ taskId: "t1", modelId: "seedream-5.5", prompt: "cat", resolution: "1K", aspect: "1:1", count: 1, references: [] })).rejects.toMatchObject({ kind: "session_expired" });
    expect(paidCalls).toBe(1);

    // Flow runFlowNodes: ровно 1 вызов, без повтора (и сессия сбросилась, поэтому initialize прошёл заново перед flow)
    await expect(provider.submit({ taskId: "t2", modelId: "seedream-5.5", prompt: "cat", resolution: "1K", aspect: "1:1", count: 1, references: [{ dataUri: "data:image/png;base64,AAAA" }] })).rejects.toMatchObject({ kind: "session_expired" });
    expect(paidCalls).toBe(2);
    expect(sessSeq).toBe(2);
  });

  it("скачивает медиа строго через POST <mcpUrl>/fetch-media с { url, use_oauth: false } и проверяет maxBytes и хост", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    const fetchStub: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(payload, { status: 200, headers: { "content-type": "image/png", "content-length": String(payload.length) } });
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    const res = await client.fetchMedia("https://storage.googleapis.com/bucket/result.png", 1024);

    expect(res.bytes.equals(payload)).toBe(true);
    expect(res.contentType).toBe("image/png");
    expect(calls).toEqual([
      {
        url: `${MCP_URL}/fetch-media`,
        method: "POST",
        auth: `Bearer ${SECRET_TOKEN}`,
        body: { url: "https://storage.googleapis.com/bucket/result.png", use_oauth: false },
      },
    ]);

    // Подписанные файлы ElevenLabs MCP с elevenlabsusercontent.com и поддоменов допускаются и идут с use_oauth: false
    expect(ELEVENLABS_MCP_RESULT_HOST.test("elevenlabsusercontent.com")).toBe(true);
    expect(ELEVENLABS_MCP_RESULT_HOST.test("cdn.elevenlabsusercontent.com")).toBe(true);
    expect(ELEVENLABS_MCP_RESULT_HOST.test("evil-elevenlabsusercontent.com")).toBe(false);

    await client.fetchMedia("https://elevenlabsusercontent.com/gen/image.png?sig=1", 1024);
    expect(calls[calls.length - 1]).toEqual({
      url: `${MCP_URL}/fetch-media`,
      method: "POST",
      auth: `Bearer ${SECRET_TOKEN}`,
      body: { url: "https://elevenlabsusercontent.com/gen/image.png?sig=1", use_oauth: false },
    });

    await client.fetchMedia("https://cdn.elevenlabsusercontent.com/gen/image.png?sig=2", 1024);
    expect(calls[calls.length - 1]).toEqual({
      url: `${MCP_URL}/fetch-media`,
      method: "POST",
      auth: `Bearer ${SECRET_TOKEN}`,
      body: { url: "https://cdn.elevenlabsusercontent.com/gen/image.png?sig=2", use_oauth: false },
    });

    // Хосты *.elevenlabs.io запрашивают use_oauth: true
    await client.fetchMedia("https://api.elevenlabs.io/v1/history/item/audio.mp4", 1024);
    expect(calls[calls.length - 1]).toEqual({
      url: `${MCP_URL}/fetch-media`,
      method: "POST",
      auth: `Bearer ${SECRET_TOKEN}`,
      body: { url: "https://api.elevenlabs.io/v1/history/item/audio.mp4", use_oauth: true },
    });

    // Превышение maxBytes отклоняется
    await expect(client.fetchMedia("https://storage.googleapis.com/bucket/result.png", 4)).rejects.toThrow(/предела/i);

    // Чужой хост отклоняется до сетевого вызова
    const countBefore = calls.length;
    await expect(client.fetchMedia("https://evil.example.com/steal.png", 1024)).rejects.toThrow();
    expect(calls.length).toBe(countBefore);
  });

  it("client.uploadMedia шлёт POST <mcpUrl>/upload-media с X-Target-Url, точным Content-Type, Content-Length, сырыми байтами и блокирует неразрешённые хосты", async () => {
    const seen: Array<{
      url: string;
      method: string;
      auth: string | null;
      targetUrl: string | null;
      contentType: string | null;
      contentLength: string | null;
      bytes: Buffer;
    }> = [];
    const rawPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99]);
    const signedUrl =
      "https://elevenlabsusercontent.com/uploads/asset_123?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=" + "a".repeat(256);

    const fetchStub: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const bodyBuf =
        init?.body instanceof Uint8Array
          ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
          : Buffer.from(String(init?.body ?? ""));
      seen.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        targetUrl: headers.get("x-target-url"),
        contentType: headers.get("content-type"),
        contentLength: headers.get("content-length"),
        bytes: bodyBuf,
      });
      return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: bodyBuf.byteLength }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    const uploaded = await client.uploadMedia(signedUrl, rawPng, "image/png");

    expect(uploaded).toEqual({ status: 200, bytesUploaded: rawPng.byteLength });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${MCP_URL}/upload-media`);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.auth).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(seen[0]!.targetUrl).toBe(signedUrl);
    expect(seen[0]!.contentType).toBe("image/png");
    expect(seen[0]!.contentLength).toBe(String(rawPng.byteLength));
    expect(seen[0]!.bytes.equals(rawPng)).toBe(true);

    // storage.googleapis.com также разрешён
    const gcsUrl = "https://storage.googleapis.com/elevenlabs-uploads/clip.mp4?sig=1";
    await client.uploadMedia(gcsUrl, Buffer.from([1, 2, 3]), "video/mp4");
    expect(seen).toHaveLength(2);
    expect(seen[1]!.targetUrl).toBe(gcsUrl);
    expect(seen[1]!.contentType).toBe("video/mp4");
    expect(seen[1]!.contentLength).toBe("3");

    // Неразрешённые хосты и http:// отклоняются ДО сетевого вызова
    const countBefore = seen.length;
    await expect(client.uploadMedia("https://evil.example.com/upload", rawPng, "image/png")).rejects.toThrow(/адрес не с адреса поставщика/i);
    await expect(client.uploadMedia("http://elevenlabsusercontent.com/insecure", rawPng, "image/png")).rejects.toThrow(/адрес не с адреса поставщика/i);
    await expect(client.uploadMedia("not-a-url", rawPng, "image/png")).rejects.toThrow(/не разобрать/i);
    expect(seen.length).toBe(countBefore);
  });

  it("client.uploadMedia классифицирует ошибки Antidebot v0.2.4 (409, 413, 502, 503) и не пропускает gatewayToken", async () => {
    const cases: Array<[number, Record<string, unknown>, string, string]> = [
      [409, { error: "proxy_quarantined", detail: `token ${SECRET_TOKEN}` }, "proxy_quarantined", "provider_unavailable"],
      [413, { error: "media_too_large", detail: "exceeds limit" }, "http_error", "reference_rejected"],
      [502, { error: "upstream_upload_failed", detail: "GCS 403" }, "http_error", "provider_unavailable"],
      [503, { error: "proxy_unavailable", detail: "proxy down" }, "proxy_unavailable", "provider_unavailable"],
    ];

    for (const [status, body, expectedKind, expectedFailureCode] of cases) {
      const fetchStub: typeof fetch = async () =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
      let caught: unknown;
      try {
        await client.uploadMedia("https://elevenlabsusercontent.com/upload/1", Buffer.from([1, 2]), "image/png");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpGatewayError);
      const err = caught as McpGatewayError;
      expect(err.kind).toBe(expectedKind);
      expect(err.failureCode).toBe(expectedFailureCode);
      expect(err.status).toBe(status);
      expect(err.message).not.toContain(SECRET_TOKEN);
      expect(err.clientMessage).not.toMatch(FORBIDDEN_CLIENT_WORDS);
    }
  });

  it("fetchResultStream прогоняется через mediaSlot и освобождает слот при завершении, отмене и ошибке", async () => {
    let activeFetches = 0;
    let maxActive = 0;
    let releaseFirstChunk!: () => void;
    let callNum = 0;

    const fetchStub: typeof fetch = async () => {
      callNum += 1;
      activeFetches += 1;
      if (activeFetches > maxActive) maxActive = activeFetches;
      const myCall = callNum;

      if (myCall === 1) {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            await new Promise<void>((resolve) => {
              releaseFirstChunk = resolve;
            });
            controller.enqueue(new Uint8Array([1, 2, 3]));
            activeFetches -= 1;
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (myCall === 2) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([4, 5]));
          },
          cancel() {
            activeFetches -= 1;
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (myCall === 3) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            activeFetches -= 1;
            controller.error(new Error("boom"));
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      activeFetches -= 1;
      return new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-type": "image/png" } });
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    // 1. Запускаем первый стрим и одновременно второй — второй не должен дернуть fetch пока первый не дочитан!
    const s1 = await provider.fetchResultStream!("https://storage.googleapis.com/b/1.mp4", 1024);
    const s2Promise = provider.fetchResultStream!("https://storage.googleapis.com/b/2.mp4", 1024);
    await new Promise((r) => setTimeout(r, 20));
    expect(callNum).toBe(1);

    // Дочитываем первый стрим до конца → слот освобождается, стартует второй
    const reader1 = s1.stream.getReader();
    const read1 = (async () => {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const part = await reader1.read();
        if (part.done) break;
        chunks.push(part.value);
      }
      return chunks;
    })();
    releaseFirstChunk();
    expect(await read1).toHaveLength(1);

    const s2 = await s2Promise;
    expect(callNum).toBe(2);

    // 2. Отменяем второй стрим → слот освобождается, стартует третий (который падает с ошибкой)
    const s3Promise = provider.fetchResultStream!("https://storage.googleapis.com/b/3.mp4", 1024);
    await s2.stream.cancel("user_cancelled");

    const s3 = await s3Promise;
    expect(callNum).toBe(3);

    // 3. Читаем третий стрим → ошибка, но слот освобождается и четвёртый fetchResult проходит!
    const r3 = s3.stream.getReader();
    await expect(r3.read()).rejects.toThrow("boom");

    const res4 = await provider.fetchResult!("https://storage.googleapis.com/b/4.png", 1024);
    expect(res4.bytes).toEqual(Buffer.from([9, 9]));
    expect(callNum).toBe(4);
    expect(maxActive).toBe(1);
    expect(activeFetches).toBe(0);
  });

  it("никогда не пропускает gatewayToken в ошибки и журнал сервера", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "unauthorized", detail: `Invalid Bearer ${SECRET_TOKEN} at gateway` }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    let caught: unknown;
    try {
      await client.listTools();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(McpGatewayError);
    const err = caught as McpGatewayError;
    expect(err.message).not.toContain(SECRET_TOKEN);
    expect(err.adminMessage).not.toContain(SECRET_TOKEN);
    expect(err.clientMessage).not.toContain(SECRET_TOKEN);
    expect(err.clientMessage).not.toMatch(FORBIDDEN_CLIENT_WORDS);
  });

  it("mcpClientInfoFor подбирает clientInfo по хосту OAuth CIMD и передаётся в initialize", async () => {
    expect(mcpClientInfoFor()).toEqual({ name: "Visual Studio Code", version: "1.99.3" });
    expect(mcpClientInfoFor("https://vscode.dev/oauth/client-metadata.json")).toEqual({ name: "Visual Studio Code", version: "1.99.3" });
    expect(mcpClientInfoFor("https://cursor.com/oauth/client-metadata.json")).toEqual({ name: "cursor-vscode", version: "1.0.0" });
    expect(mcpClientInfoFor("https://claude.ai/oauth/client-metadata.json")).toEqual({ name: "claude-code", version: "1.0.0" });
    expect(mcpClientInfoFor("https://example.org/oauth/client-metadata.json")).toEqual({ name: "mcp-client", version: "1.0.0" });

    let sentClientInfo: unknown;
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { clientInfo?: unknown } };
      if (body.method === "initialize") {
        sentClientInfo = body.params?.clientInfo;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "sess-cursor" },
        });
      }
      return new Response(null, { status: 202 });
    };

    const client = createMcpClient(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN, clientInfo: mcpClientInfoFor("https://cursor.com/oauth/client-metadata.json") },
      { fetch: fetchStub },
    );
    await client.initialize();
    expect(sentClientInfo).toEqual({ name: "cursor-vscode", version: "1.0.0" });
  });

  it("buildUploadToolArgs не использует префикс inko- в имени файла", () => {
    const args = buildUploadToolArgs("data:image/png;base64,AAAA", {
      name: "creative_upload_asset",
      inputSchema: {
        properties: {
          content_base64: { type: "string" },
          mime_type: { type: "string" },
          filename: { type: "string" },
        },
      },
    });
    expect(typeof args.filename).toBe("string");
    expect(String(args.filename)).toMatch(/^asset-\d+-[a-f0-9]{8}\.png$/);
    expect(String(args.filename)).not.toMatch(/inko/i);
    const args2 = buildUploadToolArgs("data:image/png;base64,AAAA", {
      name: "creative_upload_asset",
      inputSchema: { properties: { content_base64: { type: "string" }, mime_type: { type: "string" }, filename: { type: "string" } } },
    });
    expect(args2.filename).not.toBe(args.filename);
  });

  it("оборванный или пустой ответ tools/list бросает ошибку и НЕ кэширует пустой список навсегда", async () => {
    let listCalls = 0;
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "sess-abort" },
        });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/list") {
        listCalls += 1;
        if (listCalls === 1) {
          const brokenStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'));
            },
            pull(controller) {
              controller.error(new Error("socket hang up"));
            },
          });
          return new Response(brokenStream, { status: 200, headers: { "content-type": "application/json" } });
        }
        if (listCalls === 2) {
          return new Response("", { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "creative_generate_image" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${body.method}`);
    };

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    await expect(client.listTools()).rejects.toBeInstanceOf(McpGatewayError);
    await expect(client.listTools()).rejects.toBeInstanceOf(McpGatewayError);
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["creative_generate_image"]);
    expect(listCalls).toBe(3);
  });

  it("assertAllowedMediaUrl отклоняет URL с username/password, а контрольные JSON-RPC ответы ограничены по размеру", async () => {
    let called = false;
    const hugeBody = "x".repeat(5 * 1024 * 1024);
    const fetchStub: typeof fetch = async () => {
      called = true;
      return new Response(hugeBody, { status: 200, headers: { "content-type": "application/json" } });
    };
    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    await expect(client.fetchMedia("https://user:pass@storage.googleapis.com/b/1.png", 1024)).rejects.toThrow(/адрес не с адреса поставщика/i);
    await expect(client.uploadMedia("https://user@elevenlabsusercontent.com/u/1", Buffer.from([1]), "image/png")).rejects.toThrow(/адрес не с адреса поставщика/i);
    expect(called).toBe(false);

    await expect(client.initialize()).rejects.toBeInstanceOf(McpGatewayError);
  });

  it("активный fetchResultStream не блокирует submit с загрузкой референса и poll", async () => {
    let releaseDownload!: () => void;
    let downloadStarted!: () => void;
    const downloadStartedPromise = new Promise<void>((r) => { downloadStarted = r; });

    const flowTools = [
      { name: "creative_generate_image", inputSchema: { properties: { model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_create_asset_upload", inputSchema: { properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } } },
      { name: "creative_finalize_asset_upload", inputSchema: { properties: { asset_id: { type: "string" } } } },
      { name: "creative_create_flow", inputSchema: { properties: {} } },
      { name: "creative_add_flow_asset_node", inputSchema: { properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } } } },
      { name: "creative_add_flow_node", inputSchema: { properties: { flow_id: { type: "string" }, node_type: { type: "string" }, model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_connect_flow_nodes", inputSchema: { properties: { flow_id: { type: "string" }, edges: { type: "array" } } } },
      { name: "creative_run_flow_nodes", inputSchema: { properties: { flow_id: { type: "string" }, node_ids: { type: "array" } } } },
      { name: "creative_get_flow_run_status", inputSchema: { properties: { flow_id: { type: "string" }, session_ids: { type: "array" } } } },
    ];

    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${MCP_URL}/fetch-media`) {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            downloadStarted();
            await new Promise<void>((r) => { releaseDownload = r; });
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (url === `${MCP_URL}/upload-media`) {
        return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: 4 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-sep" } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: flowTools } }), { status: 200, headers: { "content-type": "application/json" } });
      const ok = (payload: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }), { status: 200, headers: { "content-type": "application/json" } });
      const name = rpc.params?.name;
      if (name === "creative_create_asset_upload") return ok({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" });
      if (name === "creative_finalize_asset_upload") return ok({ ok: true });
      if (name === "creative_create_flow") return ok({ flow_id: "fl_1" });
      if (name === "creative_add_flow_asset_node") return ok({ node_id: "na_1" });
      if (name === "creative_add_flow_node") return ok({ node_id: "ng_1" });
      if (name === "creative_connect_flow_nodes") return ok({ ok: true });
      if (name === "creative_run_flow_nodes") return ok({ flow_id: "fl_1", session_ids: ["sess_1"] });
      if (name === "creative_get_flow_run_status") return ok({ flow_id: "fl_1", sessions: [{ session_id: "sess_1", status: "running" }] });
      throw new Error(`unexpected ${name}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const stream = await provider.fetchResultStream!("https://storage.googleapis.com/b/video.mp4", 1024);
    await downloadStartedPromise;

    // Пока видео качается, submit с референсом и poll проходят без ожидания окончания скачивания!
    const submitted = await provider.submit({
      taskId: "t-parallel",
      modelId: "seedream-5.5",
      prompt: "cat",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
    });
    expect(submitted).toEqual({ kind: "accepted", externalId: "flow:fl_1:sess_1" });

    const polled = await provider.poll(["flow:fl_1:sess_1"]);
    expect(polled).toEqual([{ kind: "processing", taskId: "flow:fl_1:sess_1" }]);

    releaseDownload();
    await stream.stream.cancel();
  });
});

describe("ElevenLabs MCP адаптер: ошибки Antidebot → журнал для админа, нейтрально клиенту", () => {
  const task: ImageTask = {
    taskId: "g:0:1",
    modelId: "gpt-image-2.5-flare",
    prompt: "sunset over ocean",
    resolution: "1K",
    aspect: "1:1",
    count: 1,
    references: [],
  };

  it.each([
    [409, { error: "proxy_quarantined", detail: "ISP proxy quarantined after block" }, "provider_unavailable", /карантин/i],
    [409, { error: "mcp_not_connected", detail: "OAuth session disconnected" }, "provider_misconfigured", /подключ/i],
    [401, { error: "unauthorized", detail: `bad token ${SECRET_TOKEN}` }, "provider_misconfigured", /токен|авториз/i],
    [502, { error: "oauth_refresh_failed", detail: "refresh token revoked" }, "provider_misconfigured", /oauth|обнов/i],
  ])("HTTP %i %j → клиенту %s без упоминания MCP/прокси/Antidebot, в журнал elevenlabs_mcp.setup_problem", async (status, body, expectedCode, expectedAdminRegex) => {
    const fetchStub: typeof fetch = async () =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const outcome = await provider.submit(task);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") throw new Error("expected rejected");
    expect(outcome.code).toBe(expectedCode);
    // Клиенту — строго нейтрально, без слов MCP/прокси/шлюз/Antidebot и без токена
    expect(outcome.message).not.toMatch(FORBIDDEN_CLIENT_WORDS);
    expect(outcome.message).not.toContain(SECRET_TOKEN);
    expect(failureMessage(outcome.code)).toBe(SERVICE_DOWN);

    // В журнале сервера — настоящая причина для админа, но без токена
    expect(journal.errors.some((e) => e.code === "elevenlabs_mcp.setup_problem")).toBe(true);
    const setupEntry = journal.errors.find((e) => e.code === "elevenlabs_mcp.setup_problem")!;
    expect(setupEntry.message).toMatch(expectedAdminRegex);
    expect(setupEntry.message).not.toContain(SECRET_TOKEN);
  });

  it.each([
    [503, { error: "proxy_unavailable", detail: "proxy timeout" }, /прокси|недоступ/i],
    [502, { error: "bad_gateway", detail: "upstream closed connection" }, /шлюз|bad_gateway/i],
  ])("HTTP %i %j на платном tools/call submit → бросает McpGatewayError (неопределённый исход для uncertainSubmit/money:true), но пишет setup_problem в журнал", async (status, body, expectedAdminRegex) => {
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-uncertain" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "creative_generate_image" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    await expect(provider.submit(task)).rejects.toBeInstanceOf(McpGatewayError);
    expect(journal.errors.some((e) => e.code === "elevenlabs_mcp.setup_problem")).toBe(true);
    const setupEntry = journal.errors.find((e) => e.code === "elevenlabs_mcp.setup_problem")!;
    expect(setupEntry.message).toMatch(expectedAdminRegex);
    expect(setupEntry.message).not.toContain(SECRET_TOKEN);
  });
});

describe("Реальная схема живого ElevenLabs MCP: model_parameters, flow_id/session_ids, creative_get_generations", () => {
  const LIVE_IMAGE_TOOL = {
    name: "creative_generate_image",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model_id: { type: "string" },
        model_parameters: { type: "object" },
        generations_count: { type: "integer" },
        connect_from: { type: "array" },
        flow_id: { type: "string" },
        estimate_only: { type: "boolean" },
      },
      required: ["prompt", "model_id"],
    },
  };

  const LIVE_VIDEO_TOOL = {
    name: "creative_generate_video",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        model_id: { type: "string" },
        model_parameters: { type: "object" },
        generations_count: { type: "integer" },
        connect_from: { type: "array" },
        flow_id: { type: "string" },
        estimate_only: { type: "boolean" },
      },
      required: ["prompt", "model_id"],
    },
  };

  const LIVE_STATUS_TOOL = {
    name: "creative_get_flow_run_status",
    inputSchema: {
      type: "object",
      properties: {
        flow_id: { type: "string" },
        session_ids: { type: "array", items: { type: "string" } },
      },
      required: ["flow_id", "session_ids"],
    },
  };

  const LIVE_GENERATIONS_TOOL = {
    name: "creative_get_generations",
    inputSchema: {
      type: "object",
      properties: {
        flow_id: { type: "string" },
        generation_ids: { type: "array", items: { type: "string" } },
      },
      required: ["flow_id", "generation_ids"],
    },
  };

  it("собирает model_parameters для реальной схемы creative_generate_image (seedream-5.5 с прозрачным фоном и без, nano-banana-3, ideogram-4.6) и creative_generate_video", () => {
    const transparentSeedream = buildImageToolArgs(
      {
        taskId: "t-s55-tr",
        modelId: "seedream-5.5",
        prompt: "стикер кота",
        resolution: "2K",
        aspect: "1:1",
        background: "transparent",
        count: 1,
        references: [],
      },
      LIVE_IMAGE_TOOL,
    );
    expect(transparentSeedream).toEqual({
      kind: "image",
      args: {
        model_id: "bytedance-seedream-5.5",
        prompt: "стикер кота",
        generations_count: 1,
        model_parameters: {
          aspect_ratio: "1:1",
          resolution: "2K",
          background: "transparent",
        },
      },
    });

    const plainSeedream = buildImageToolArgs(
      {
        taskId: "t-s55",
        modelId: "seedream-5.5",
        prompt: "пейзаж",
        resolution: "1K",
        aspect: "16:9",
        count: 1,
        references: [],
      },
      LIVE_IMAGE_TOOL,
    );
    expect(plainSeedream).toEqual({
      kind: "image",
      args: {
        model_id: "bytedance-seedream-5.5",
        prompt: "пейзаж",
        generations_count: 1,
        model_parameters: {
          aspect_ratio: "16:9",
          resolution: "1K",
        },
      },
    });

    const nb3 = buildImageToolArgs(
      {
        taskId: "t-nb3",
        modelId: "nano-banana-3",
        prompt: "логотип",
        resolution: "4K",
        aspect: "1:4",
        background: "transparent",
        count: 1,
        references: [],
      },
      LIVE_IMAGE_TOOL,
    );
    expect(nb3).toEqual({
      kind: "image",
      args: {
        model_id: "gemini-nano-banana-3",
        prompt: "логотип",
        generations_count: 1,
        model_parameters: {
          aspect_ratio: "1:4",
          resolution: "4K",
          background: "transparent",
        },
      },
    });

    const ideogram = buildImageToolArgs(
      {
        taskId: "t-ideo",
        modelId: "ideogram-4.6",
        prompt: "вывеска",
        resolution: "2K",
        aspect: "3:4",
        count: 1,
        references: [],
      },
      LIVE_IMAGE_TOOL,
    );
    expect(ideogram).toEqual({
      kind: "image",
      args: {
        model_id: "ideogram-4.6",
        prompt: "вывеска",
        generations_count: 1,
        model_parameters: {
          aspect_ratio: "3:4",
          resolution: "2K",
        },
      },
    });

    const videoTask: VideoTask = {
      kind: "video",
      taskId: "t-vid",
      modelId: "veo-3.1-fast",
      prompt: "океан",
      duration: 6,
      size: null,
      resolution: "1080p",
      aspect: "16:9",
      sound: true,
      frames: [],
      references: [],
      count: 1,
    };
    expect(buildVideoToolArgs(videoTask, LIVE_VIDEO_TOOL)).toEqual({
      kind: "video",
      args: {
        model_id: "veo-3.1-fast-generate-001",
        prompt: "океан",
        generations_count: 1,
        model_parameters: {
          aspect_ratio: "16:9",
          resolution: "1080p",
          duration_secs: 6,
          generate_audio: true,
        },
      },
    });
  });

  it("не принимает url веб-редактора /app/flows/... за готовую картинку и возвращает externalId = flow:<flow_id>:<session_id>", () => {
    const task: ImageTask = {
      taskId: "t-flow",
      modelId: "seedream-5.5",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    };
    const parsed = parseSubmitToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_id: "fl_abc123",
              node_id: "node_xyz",
              session_ids: ["sess_777"],
              url: "https://elevenlabs.io/app/flows/fl_abc123",
            }),
          },
        ],
      },
      task,
    );

    expect(parsed).toEqual({
      kind: "accepted",
      externalId: "flow:fl_abc123:sess_777",
    });

    expect(buildStatusToolArgs("flow:fl_abc123:sess_777", LIVE_STATUS_TOOL, "image")).toEqual({
      flow_id: "fl_abc123",
      session_ids: ["sess_777"],
    });

    // Пустой session_ids не даёт невалидный flow:id:
    expect(() =>
      parseSubmitToolResult(
        {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                flow_id: "fl_abc123",
                session_ids: [],
                url: "https://elevenlabs.io/app/flows/fl_abc123",
              }),
            },
          ],
        },
        task,
      ),
    ).toThrow(/идентификатора/i);
  });

  it("опрашивает creative_get_flow_run_status({ flow_id, session_ids }) и дозапрашивает creative_get_generations({ flow_id, generation_ids }) для full_res_url и кредитов", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let statusCalls = 0;

    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-live" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [LIVE_IMAGE_TOOL, LIVE_STATUS_TOOL, LIVE_GENERATIONS_TOOL] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        calls.push({ name, args });

        if (name === "creative_generate_image") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      flow_id: "fl_live_1",
                      node_id: "node_1",
                      session_ids: ["sess_live_1"],
                      url: "https://elevenlabs.io/app/flows/fl_live_1",
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (name === "creative_get_flow_run_status") {
          statusCalls += 1;
          const payload =
            statusCalls === 1
              ? {
                  flow_id: "fl_live_1",
                  sessions: [{ session_id: "sess_live_1", status: "running" }],
                }
              : {
                  flow_id: "fl_live_1",
                  url: "https://elevenlabs.io/app/flows/fl_live_1",
                  sessions: [{ session_id: "sess_live_1", status: "finished", generation_ids: ["gen_live_99"] }],
                };
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (name === "creative_get_generations") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      generations: [
                        {
                          generation_id: "gen_live_99",
                          status: "completed",
                          url: "https://elevenlabs.io/app/flows/fl_live_1",
                          full_res_url: "https://storage.googleapis.com/elevenlabs-gen/gen_live_99.png?sig=ok",
                          mime_type: "image/png",
                          credits_used: 122,
                        },
                      ],
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      {
        fetch: fetchStub,
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        pollGapMinMs: 0,
        pollGapMaxMs: 0,
      },
    );

    const outcome = await provider.submit({
      taskId: "g-live:0:1",
      modelId: "seedream-5.5",
      prompt: "утренний кофе",
      resolution: "1K",
      aspect: "1:1",
      background: "transparent",
      count: 1,
      references: [],
    });

    expect(outcome).toEqual({ kind: "accepted", externalId: "flow:fl_live_1:sess_live_1" });

    // Первый опрос — ещё в работе
    const firstPoll = await provider.poll(["flow:fl_live_1:sess_live_1"]);
    expect(firstPoll).toEqual([{ kind: "processing", taskId: "flow:fl_live_1:sess_live_1" }]);

    // Второй опрос — завершён, автоматически дозапрашивает creative_get_generations и берёт full_res_url
    const secondPoll = await provider.poll(["flow:fl_live_1:sess_live_1"]);
    expect(secondPoll).toEqual([
      {
        kind: "image",
        taskId: "flow:fl_live_1:sess_live_1",
        imageId: "gen_live_99",
        url: "https://storage.googleapis.com/elevenlabs-gen/gen_live_99.png?sig=ok",
        costUsd: null,
      },
    ]);

    expect(calls).toEqual([
      {
        name: "creative_generate_image",
        args: {
          model_id: "bytedance-seedream-5.5",
          prompt: "утренний кофе",
          generations_count: 1,
          model_parameters: {
            aspect_ratio: "1:1",
            resolution: "1K",
            background: "transparent",
          },
        },
      },
      {
        name: "creative_get_flow_run_status",
        args: { flow_id: "fl_live_1", session_ids: ["sess_live_1"] },
      },
      {
        name: "creative_get_flow_run_status",
        args: { flow_id: "fl_live_1", session_ids: ["sess_live_1"] },
      },
      {
        name: "creative_get_generations",
        args: { flow_id: "fl_live_1", generation_ids: ["gen_live_99"] },
      },
    ]);
  });

  it("uploadMedia(dataUri) выполняет 3 шага (creative_create_asset_upload → POST /upload-media → creative_finalize_asset_upload) и сохраняет обратную совместимость со старым creative_upload_asset", async () => {
    const rawBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const dataUri = `data:video/mp4;base64,${rawBytes.toString("base64")}`;
    const events: Array<{ step: string; detail: unknown }> = [];

    const LIVE_UPLOAD_TOOLS = [
      {
        name: "creative_create_asset_upload",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } },
          required: ["name", "mime_type", "file_size"],
        },
      },
      {
        name: "creative_finalize_asset_upload",
        inputSchema: {
          type: "object",
          properties: { asset_id: { type: "string" } },
          required: ["asset_id"],
        },
      },
    ];

    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${MCP_URL}/upload-media`) {
        const headers = new Headers(init?.headers);
        const bytes =
          init?.body instanceof Uint8Array
            ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
            : Buffer.alloc(0);
        events.push({
          step: "upload-media",
          detail: {
            targetUrl: headers.get("x-target-url"),
            contentType: headers.get("content-type"),
            contentLength: headers.get("content-length"),
            bytesHex: bytes.toString("hex"),
          },
        });
        return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: bytes.byteLength }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-up" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_UPLOAD_TOOLS } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = rpc.params?.arguments ?? {};
        events.push({ step: name, detail: args });
        if (name === "creative_create_asset_upload") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      asset_id: "ast_live_777",
                      upload_url: "https://elevenlabsusercontent.com/uploads/ast_live_777?sig=xyz",
                      max_file_size_bytes: 50_000_000,
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (name === "creative_finalize_asset_upload") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ asset_id: "ast_live_777", status: "ready" }) }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`unexpected request to ${url}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const assetId = await provider.uploadMedia(dataUri);
    expect(assetId).toBe("ast_live_777");
    expect(events.map((e) => e.step)).toEqual([
      "creative_create_asset_upload",
      "upload-media",
      "creative_finalize_asset_upload",
    ]);
    expect(events[0]!.detail).toMatchObject({
      mime_type: "video/mp4",
      file_size: rawBytes.byteLength,
    });
    expect(String((events[0]!.detail as { name: string }).name)).toMatch(/^asset-\d+-[a-f0-9]{8}\.mp4$/);
    expect(events[1]!.detail).toEqual({
      targetUrl: "https://elevenlabsusercontent.com/uploads/ast_live_777?sig=xyz",
      contentType: "video/mp4",
      contentLength: String(rawBytes.byteLength),
      bytesHex: rawBytes.toString("hex"),
    });
    expect(events[2]!.detail).toEqual({ asset_id: "ast_live_777" });

    // Обратная совместимость: старый мок-сервер только с creative_upload_asset
    const legacyCalls: string[] = [];
    const legacyFetch: typeof fetch = async (_input, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-leg" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_upload_asset", inputSchema: { properties: { content_base64: { type: "string" }, mime_type: { type: "string" } } } }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        legacyCalls.push(String(rpc.params?.name ?? ""));
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ asset_id: "ast_legacy_1" }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${rpc.method}`);
    };
    const legacyProvider = createElevenLabsMcpProvider(
      { mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN },
      { fetch: legacyFetch, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );
    expect(await legacyProvider.uploadMedia(dataUri)).toBe("ast_legacy_1");
    expect(legacyCalls).toEqual(["creative_upload_asset"]);
  });

  it("Audit10 F12: HTTP 502 с заголовком Retry-After пробрасывает retryAfterMs в McpGatewayError", async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "bad_gateway", detail: "upstream timeout" }), {
        status: 502,
        headers: { "content-type": "application/json", "Retry-After": "30" },
      });

    const client = createMcpClient({ mcpUrl: MCP_URL, gatewayToken: SECRET_TOKEN }, { fetch: fetchStub });
    await expect(client.listTools()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof McpGatewayError &&
        err.status === 502 &&
        err.kind === "http_error" &&
        err.retryAfterMs === 30_000,
    );
  });
});
