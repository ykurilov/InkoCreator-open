import { describe, expect, it, vi } from "vitest";
import { reportProviderPriceMismatch } from "@server/generation/jobs";
import { configureErrorLog } from "@server/error-log";
import { createElevenLabsMcpProvider } from "@server/providers/elevenlabs-mcp";
import {
  buildGenerationsToolArgs,
  buildImageToolArgs,
  buildVideoToolArgs,
  hasLiveAssetUpload,
  hasLiveFlowProtocol,
  imageReferencePortOf,
  neutralClientMessage,
  parseGenerationsToolResult,
  parseStatusToolResult,
  parseSubmitToolResult,
  resolveMcpTools,
  videoReferencePortsOf,
} from "@server/providers/elevenlabs-mcp/mapping";
import { ELEVENLABS_MCP_IMAGE_MODELS, ELEVENLABS_MCP_VIDEO_MODELS } from "@server/providers/elevenlabs-mcp/models";
import { accessOf } from "@server/key-sets/registry";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import type { ImageTask, VideoTask } from "@server/providers/types";
import { MediaUploadError, ProviderPollError } from "@server/providers/types";
import { McpGatewayError } from "@server/providers/elevenlabs-mcp/mcp-client";
import type { KeySetSecrets } from "@server/key-sets/repo";
import type { ServiceSettings } from "@server/service-settings/index";

// Тесты резолвера MCP-инструментов, маппинга аргументов/ответов (включая sync-результат, референсы,
// actualProviderCredits → costUsd) и accessOf в режиме MCP.

const SETTINGS: ServiceSettings = {
  priceMarkup: 1,
  elevenlabsPrices: ELEVENLABS_PRICES,
  elevenlabsOverrides: {},
};

const BASE_SECRETS: KeySetSecrets = {
  id: "ks-1",
  name: "MCP",
  enabled: true,
  archived: false,
  elevenlabsMcpProfileId: "prof-1",
  elevenlabsMcpUrl: "http://127.0.0.1:19999/api/profiles/prof-1/mcp",
  elevenlabsMcpToken: "adb_mcp_test_tok",
  elevenlabsMcpMaxUsers: 2,
  updatedAt: new Date("2026-12-21T00:00:00Z"),
};

describe("resolveMcpTools + mapping", () => {
  it("гибко находит инструменты генерации, статуса и загрузки по tools/list", () => {
    const resolved = resolveMcpTools([
      { name: "list_voices" },
      { name: "creative_generate_image", inputSchema: { properties: { model: { type: "string" }, prompt: { type: "string" }, aspectRatio: { type: "string" } } } },
      { name: "creative_generate_video", inputSchema: { properties: { model_id: { type: "string" }, prompt: { type: "string" }, duration_secs: { type: "number" } } } },
      { name: "creative_get_flow_run_status", inputSchema: { properties: { flow_run_id: { type: "string" } } } },
      { name: "creative_get_generations", inputSchema: { properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } } } },
      { name: "creative_upload_asset", inputSchema: { properties: { content_base64: { type: "string" }, mime_type: { type: "string" } } } },
    ]);

    expect(resolved.generateImage?.name).toBe("creative_generate_image");
    expect(resolved.generateVideo?.name).toBe("creative_generate_video");
    expect(resolved.getStatus?.name).toBe("creative_get_flow_run_status");
    expect(resolved.getGenerations?.name).toBe("creative_get_generations");
    expect(resolved.uploadAsset?.name).toBe("creative_upload_asset");
  });

  it("маппит ImageTask и VideoTask под схему инструмента и разбирает actualProviderCredits", () => {
    const imgTool = {
      name: "creative_generate_image",
      inputSchema: {
        properties: {
          model: { type: "string" },
          prompt: { type: "string" },
          aspectRatio: { type: "string" },
          resolution: { type: "string" },
          quality: { type: "string" },
          background: { type: "string" },
          reference_images: { type: "array", items: { type: "string" } },
        },
      },
    };
    const imgTask: ImageTask = {
      taskId: "t1",
      modelId: "gpt-image-2.5-sunburst",
      prompt: "logo",
      resolution: "2K",
      aspect: "16:9",
      quality: "high",
      background: "transparent",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
    };
    const builtImg = buildImageToolArgs(imgTask, imgTool);
    expect(builtImg.kind).toBe("image");
    if (builtImg.kind !== "image") throw new Error("expected image");
    expect(builtImg.args).toEqual({
      model: "gpt-image-2.5-sunburst",
      prompt: "logo",
      aspectRatio: "16:9",
      resolution: "2K",
      quality: "high",
      background: "transparent",
      reference_images: ["data:image/png;base64,AAAA"],
    });

    const vidTool = {
      name: "creative_generate_video",
      inputSchema: {
        properties: {
          model_id: { type: "string" },
          prompt: { type: "string" },
          aspect_ratio: { type: "string" },
          resolution: { type: "string" },
          duration_secs: { type: "number" },
          generate_audio: { type: "boolean" },
        },
      },
    };
    const vidTask: VideoTask = {
      kind: "video",
      taskId: "t2",
      modelId: "veo-3.1-fast",
      prompt: "waves",
      duration: 6,
      size: null,
      resolution: "1080p",
      aspect: "16:9",
      sound: true,
      frames: [],
      references: [],
      count: 1,
    };
    const builtVid = buildVideoToolArgs(vidTask, vidTool);
    expect(builtVid.kind).toBe("video");
    if (builtVid.kind !== "video") throw new Error("expected video");
    expect(builtVid.args).toEqual({
      model_id: "veo-3.1-fast-generate-001",
      prompt: "waves",
      aspect_ratio: "16:9",
      resolution: "1080p",
      duration_secs: 6,
      generate_audio: true,
    });

    const parsedStatus = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_run_id: "run_42",
              status: "completed",
              content_url: "https://storage.googleapis.com/el/out.png",
              content_mime_type: "image/png",
              credits_used: 1000,
            }),
          },
        ],
      },
      "run_42",
      "image",
    );
    expect(parsedStatus.actualProviderCredits).toBe(1000);
    expect(parsedStatus.event).toEqual({
      kind: "image",
      taskId: "run_42",
      imageId: "run_42",
      url: "https://storage.googleapis.com/el/out.png",
      costUsd: null,
    });
  });

  it("поддерживает синхронный готовый результат прямо из tools/call (base64 или URL) и отдаёт его на первом poll", async () => {
    let statusCalls = 0;
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-sync" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_generate_image" }, { name: "creative_get_flow_run_status" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      statusCalls++;
      throw new Error("poll не должен ходить в сеть за синхронным результатом");
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const outcome = await provider.submit({
      taskId: "g:0:1",
      modelId: "gpt-image-2.5-flare",
      prompt: "instant",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    });
    expect(outcome.kind).toBe("accepted");
    if (outcome.kind !== "accepted") throw new Error("expected accepted");
    expect(outcome.externalId).toBeTruthy();

    const events = await provider.poll([outcome.externalId!]);
    expect(statusCalls).toBe(0);
    expect(events).toEqual([
      {
        kind: "image",
        taskId: outcome.externalId!,
        imageId: outcome.externalId!,
        url: "data:image/png;base64,iVBORw0KGgo=",
        costUsd: null,
      },
    ]);

    // После release память освобождается
    await provider.release?.(outcome.externalId!);
    expect(provider.finishedTaskIds?.()).toEqual([]);
  });

  it("parseSubmitToolResult распознаёт готовый URL прямо в JSON-ответе submit", () => {
    const parsed = parseSubmitToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: "sync_99",
              status: "completed",
              content_url: "https://storage.googleapis.com/el/sync_99.png",
              content_mime_type: "image/png",
              credits_used: 200,
            }),
          },
        ],
      },
      { taskId: "t", modelId: "gpt-image-2.5-flare", prompt: "x", resolution: "1K", count: 1, references: [] },
    );
    expect(parsed.kind).toBe("accepted");
    if (parsed.kind !== "accepted") throw new Error("expected accepted");
    expect(parsed.externalId).toBe("sync_99");
    expect(parsed.immediateEvent).toEqual({
      kind: "image",
      taskId: "sync_99",
      imageId: "sync_99",
      url: "https://storage.googleapis.com/el/sync_99.png",
      costUsd: null,
    });
  });

  it("neutralClientMessage отфильтровывает русские слова «прокси», «шлюз», «шлюза» и латинские термины MCP/Antidebot", () => {
    const fallback = "Сервис временно недоступен, кредиты вернулись";
    expect(neutralClientMessage("Ошибка прокси при подключении")).toBe(fallback);
    expect(neutralClientMessage("Шлюз недоступен")).toBe(fallback);
    expect(neutralClientMessage("Временный сбой шлюза")).toBe(fallback);
    expect(neutralClientMessage("Проблема на шлюзе")).toBe(fallback);
    expect(neutralClientMessage("Сбой со шлюзом")).toBe(fallback);
    expect(neutralClientMessage("MCP server offline")).toBe(fallback);
    expect(neutralClientMessage("Antidebot error")).toBe(fallback);
    // Обычные безопасные сообщения остаются нетронутыми
    expect(neutralClientMessage("Запрос отклонён модерацией")).toBe("Запрос отклонён модерацией");
  });

  it("parseStatusToolResult определяет видео по расширению URL (.mp4/.webm/.mov), если mime_type и kind отсутствуют (после рестарта)", () => {
    for (const ext of ["mp4", "webm", "mov"]) {
      const parsed = parseStatusToolResult(
        {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                flow_run_id: `vid_${ext}`,
                status: "completed",
                content_url: `https://storage.googleapis.com/el/out.${ext}?token=abc`,
              }),
            },
          ],
        },
        `vid_${ext}`,
        undefined,
      );
      expect(parsed.event?.kind).toBe("video");
    }
  });

  it("запоминает actualProviderCredits из submit и подставляет costUsd в poll, если getStatus не вернул кредиты; очищает при release", async () => {
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-cred" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_generate_image" }, { name: "creative_get_flow_run_status" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: "run_cred_1", status: "pending", credits_used: 400 }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    flow_run_id: "run_cred_1",
                    status: "completed",
                    content_url: "https://storage.googleapis.com/el/cred.png",
                    content_mime_type: "image/png",
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        fetch: fetchStub,
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        pollGapMinMs: 0,
        pollGapMaxMs: 0,
      },
    );

    const out = await provider.submit({
      taskId: "t-cred",
      modelId: "gpt-image-2.5-flare",
      prompt: "cat",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    });
    expect(out).toEqual({ kind: "accepted", externalId: "run_cred_1" });

    const events = await provider.poll(["run_cred_1"]);
    expect(events).toEqual([
      {
        kind: "image",
        taskId: "run_cred_1",
        imageId: "run_cred_1",
        url: "https://storage.googleapis.com/el/cred.png",
        costUsd: null,
      },
    ]);

    await provider.release?.("run_cred_1");
    const eventsAfterRelease = await provider.poll(["run_cred_1"]);
    expect(eventsAfterRelease[0]).toMatchObject({ kind: "image", costUsd: null });
  });

  it("poll(taskIds) возвращает уже собранные события задачи №1, даже если задача №2 упала с ошибкой, и бросает ошибку, только если событий 0", async () => {
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { flow_run_id?: string } };
      };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-poll" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_get_flow_run_status", inputSchema: { properties: { flow_run_id: { type: "string" } } } }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
        const id = rpc.params.arguments?.flow_run_id;
        if (id === "ok_1") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      flow_run_id: "ok_1",
                      status: "completed",
                      content_url: "https://storage.googleapis.com/el/ok1.png",
                      content_mime_type: "image/png",
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "proxy_unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const partial = await provider.poll(["ok_1", "fail_2"]);
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ kind: "image", taskId: "ok_1" });

    await expect(provider.poll(["fail_2"])).rejects.toThrow();
  });

  it("poll немедленно прерывает цикл на 429/карантине/неподключённом шлюзе, не трогает следующие задачи и передаёт retryAfterMs даже при частичном ответе", async () => {
    const polledIds: string[] = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { flow_run_id?: string } };
      };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-abort" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_get_flow_run_status", inputSchema: { properties: { flow_run_id: { type: "string" } } } }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
        const id = rpc.params.arguments?.flow_run_id ?? "";
        polledIds.push(id);
        if (id === "ok_1") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ flow_run_id: "ok_1", status: "processing" }) }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === "rate_2") {
          return new Response(JSON.stringify({ error: "rate_limited" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "45" },
          });
        }
        if (id === "quarantined_1") {
          return new Response(JSON.stringify({ error: "proxy_quarantined" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error(`не должен опрашиваться ${id}`);
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const backoffs: number[] = [];
    const partial = await provider.poll(["ok_1", "rate_2", "never_3"], { onBackoff: (ms) => backoffs.push(ms) });
    expect(partial).toEqual([{ kind: "processing", taskId: "ok_1" }]);
    expect(polledIds).toEqual(["ok_1", "rate_2"]);
    expect(backoffs).toEqual([45_000]);

    polledIds.length = 0;
    await expect(provider.poll(["quarantined_1", "never_4"])).rejects.toMatchObject({ retryAfterMs: 60_000 });
    expect(polledIds).toEqual(["quarantined_1"]);
  });

  it("application/octet-stream и resource без mimeType не подавляют фолбэк по виду задачи video и расширению URL", () => {
    // 1. parseSubmitToolResult: video-задача с resource без mimeType → video, а не image
    const submitRes = parseSubmitToolResult(
      {
        content: [
          {
            type: "resource",
            resource: { uri: "https://storage.googleapis.com/el/video_sync.mp4" },
          },
        ],
      },
      {
        kind: "video",
        taskId: "v-sync",
        modelId: "veo-3.1-fast",
        prompt: "waves",
        duration: 4,
        size: null,
        frames: [],
        references: [],
        count: 1,
      },
    );
    expect(submitRes.kind).toBe("accepted");
    if (submitRes.kind !== "accepted") throw new Error("expected accepted");
    expect(submitRes.immediateEvent?.kind).toBe("video");

    // 2. parseStatusToolResult: явный application/octet-stream с kind="video" → video
    const statusByKind = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_run_id: "vid_oct_1",
              status: "completed",
              content_url: "https://storage.googleapis.com/el/download/blob",
              content_mime_type: "application/octet-stream",
            }),
          },
        ],
      },
      "vid_oct_1",
      "video",
    );
    expect(statusByKind.event?.kind).toBe("video");

    // 3. parseStatusToolResult: явный application/octet-stream без kind, но с .mp4 в URL → video
    const statusByExt = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_run_id: "vid_oct_2",
              status: "completed",
              content_url: "https://storage.googleapis.com/el/out.mp4?sig=1",
              content_mime_type: "application/octet-stream",
            }),
          },
        ],
      },
      "vid_oct_2",
      undefined,
    );
    expect(statusByExt.event?.kind).toBe("video");
  });
});

describe("accessOf в режиме MCP", () => {
  it("открывает доступ ElevenLabs только когда MCP реально подключён", () => {
    const connected = accessOf(BASE_SECRETS, SETTINGS, false);
    expect(connected.elevenlabs).toEqual({ prices: ELEVENLABS_PRICES });

    // Без mcpToken или mcpUrl доступ закрыт
    const noToken = accessOf({ ...BASE_SECRETS, elevenlabsMcpToken: null }, SETTINGS, false);
    expect(noToken.elevenlabs).toBeUndefined();

    const noUrl = accessOf({ ...BASE_SECRETS, elevenlabsMcpUrl: null }, SETTINGS, false);
    expect(noUrl.elevenlabs).toBeUndefined();

    // Во время переподключения/перевыпуска (status === "pending") новые MCP-запуски заблокированы
    const pending = accessOf(BASE_SECRETS, SETTINGS, false, "pending");
    expect(pending.elevenlabs).toBeUndefined();
    expect(accessOf(BASE_SECRETS, SETTINGS, false, "connected").elevenlabs).toBeDefined();
    expect(accessOf(BASE_SECRETS, SETTINGS, false, null).elevenlabs).toBeDefined();
  });

  it("buildVideoToolArgs и buildImageToolArgs корректно собирают model_parameters для новых MCP-моделей", () => {
    const mcpVideoTool = {
      name: "creative_generate_video",
      inputSchema: {
        properties: {
          model_id: { type: "string" },
          prompt: { type: "string" },
          model_parameters: { type: "object" },
          generations_count: { type: "number" },
        },
      },
    };
    const mcpImageTool = {
      name: "creative_generate_image",
      inputSchema: {
        properties: {
          model_id: { type: "string" },
          prompt: { type: "string" },
          model_parameters: { type: "object" },
          generations_count: { type: "number" },
        },
      },
    };
    const videoBase: VideoTask = {
      kind: "video",
      taskId: "v-test",
      modelId: "ltx-2",
      prompt: "cinematic shot",
      duration: 6,
      size: null,
      resolution: "4K",
      aspect: "16:9",
      sound: true,
      frames: [],
      references: [],
      count: 1,
    };

    // 1. ltx-2 / ltx-2-fast: БЕЗ aspect_ratio, заглавная "4K", generate_audio
    const ltx = buildVideoToolArgs(videoBase, mcpVideoTool);
    expect(ltx.kind).toBe("video");
    if (ltx.kind !== "video") throw new Error("expected video");
    expect(ltx.args).toEqual({
      model_id: "ltx-v2",
      prompt: "cinematic shot",
      generations_count: 1,
      model_parameters: { resolution: "4K", duration_secs: 6, generate_audio: true },
    });
    expect((ltx.args.model_parameters as Record<string, unknown>).aspect_ratio).toBeUndefined();

    // 2. seedance-2.6: строчная "4k", generate_audio и aspect_ratio
    const sd26 = buildVideoToolArgs({ ...videoBase, modelId: "seedance-2.6", duration: 5, resolution: "4K", aspect: "21:9", sound: false }, mcpVideoTool);
    expect(sd26.kind).toBe("video");
    if (sd26.kind !== "video") throw new Error("expected video");
    expect(sd26.args.model_parameters).toEqual({ aspect_ratio: "21:9", resolution: "4k", duration_secs: 5, generate_audio: false });

    // 3. kling-4.5-preview: БЕЗ generate_audio (нет в схеме)
    const k45 = buildVideoToolArgs({ ...videoBase, modelId: "kling-4.5-preview", duration: 10, resolution: "1080p", aspect: "9:16", sound: true }, mcpVideoTool);
    expect(k45.kind).toBe("video");
    if (k45.kind !== "video") throw new Error("expected video");
    expect(k45.args.model_parameters).toEqual({ aspect_ratio: "9:16", resolution: "1080p", duration_secs: 10 });

    // 4. kling-omni-video: keep_audio вместо generate_audio, БЕЗ resolution
    const komni = buildVideoToolArgs({ ...videoBase, modelId: "kling-omni-video", duration: 5, resolution: "1080p", aspect: "1:1", sound: false }, mcpVideoTool);
    expect(komni.kind).toBe("video");
    if (komni.kind !== "video") throw new Error("expected video");
    expect(komni.args.model_parameters).toEqual({ aspect_ratio: "1:1", duration_secs: 5, keep_audio: false });

    // 5. veo-3.1-lite: со звуком и без
    const veoOn = buildVideoToolArgs({ ...videoBase, modelId: "veo-3.1-lite", duration: 8, resolution: "1080p", aspect: "16:9", sound: true }, mcpVideoTool);
    const veoOff = buildVideoToolArgs({ ...videoBase, modelId: "veo-3.1-lite", duration: 4, resolution: "720p", aspect: "9:16", sound: false }, mcpVideoTool);
    if (veoOn.kind !== "video" || veoOff.kind !== "video") throw new Error("expected video");
    expect(veoOn.args).toMatchObject({ model_id: "veo-3.1-lite-generate-001", model_parameters: { aspect_ratio: "16:9", resolution: "1080p", duration_secs: 8, generate_audio: true } });
    expect(veoOff.args).toMatchObject({ model_id: "veo-3.1-lite-generate-001", model_parameters: { aspect_ratio: "9:16", resolution: "720p", duration_secs: 4, generate_audio: false } });

    // 6. gemini-omni-1.2-flash ("4k" без generate_audio) и gemini-omni-flash (без resolution и без generate_audio)
    const omni12 = buildVideoToolArgs({ ...videoBase, modelId: "gemini-omni-1.2-flash", duration: 5, resolution: "4K", aspect: "16:9", sound: true }, mcpVideoTool);
    const omniBase = buildVideoToolArgs({ ...videoBase, modelId: "gemini-omni-flash", duration: 5, resolution: "720p", aspect: "16:9", sound: true }, mcpVideoTool);
    if (omni12.kind !== "video" || omniBase.kind !== "video") throw new Error("expected video");
    expect(omni12.args.model_parameters).toEqual({ aspect_ratio: "16:9", resolution: "4k", duration_secs: 5 });
    expect(omniBase.args.model_parameters).toEqual({ aspect_ratio: "16:9", duration_secs: 5 });

    // 7. Картинки: ideogram-4.5 (quality), recraft-v4.1-pro-vector (без resolution), bytedance-seedream-5-lite (3K)
    const ideo = buildImageToolArgs({ taskId: "i1", modelId: "ideogram-4.5", prompt: "poster", resolution: "2K", aspect: "3:4", quality: "high", count: 1, references: [] }, mcpImageTool);
    const vec = buildImageToolArgs({ taskId: "i2", modelId: "recraft-v4.1-pro-vector", prompt: "icon", resolution: "1K", aspect: "1:1", count: 1, references: [] }, mcpImageTool);
    const sd5l = buildImageToolArgs({ taskId: "i3", modelId: "bytedance-seedream-5-lite", prompt: "cat", resolution: "3K", aspect: "16:9", count: 1, references: [] }, mcpImageTool);
    if (ideo.kind !== "image" || vec.kind !== "image" || sd5l.kind !== "image") throw new Error("expected image");
    expect(ideo.args).toMatchObject({ model_id: "ideogram-4.5", model_parameters: { aspect_ratio: "3:4", resolution: "2K", quality: "high" } });
    expect(vec.args).toMatchObject({ model_id: "recraft-v4.1-pro-vector", model_parameters: { aspect_ratio: "1:1" } });
    expect((vec.args.model_parameters as Record<string, unknown>).resolution).toBeUndefined();
    expect(sd5l.args).toMatchObject({ model_id: "bytedance-seedream-5-lite", model_parameters: { aspect_ratio: "16:9", resolution: "3K" } });

    // 8. accessOf в MCP отдаёт таблицу цен для всех 31+31 моделей
    const connected = accessOf(BASE_SECRETS, SETTINGS, false);
    expect(connected.elevenlabs?.prices).toBe(ELEVENLABS_PRICES);
  });
});

describe("Живой Flow-протокол ElevenLabs MCP: референсы, кадры и порты моделей", () => {
  const LIVE_FLOW_TOOLS = [
    {
      name: "creative_generate_image",
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string" }, model_id: { type: "string" }, model_parameters: { type: "object" }, generations_count: { type: "integer" } },
      },
    },
    {
      name: "creative_generate_video",
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string" }, model_id: { type: "string" }, model_parameters: { type: "object" }, generations_count: { type: "integer" } },
      },
    },
    {
      name: "creative_create_asset_upload",
      inputSchema: { type: "object", properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } },
    },
    {
      name: "creative_finalize_asset_upload",
      inputSchema: { type: "object", properties: { asset_id: { type: "string" } } },
    },
    {
      name: "creative_create_flow",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "creative_add_flow_asset_node",
      inputSchema: { type: "object", properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } } },
    },
    {
      name: "creative_add_flow_node",
      inputSchema: {
        type: "object",
        properties: {
          flow_id: { type: "string" },
          node_type: { type: "string" },
          model_id: { type: "string" },
          prompt: { type: "string" },
          model_parameters: { type: "object" },
        },
      },
    },
    {
      name: "creative_connect_flow_nodes",
      inputSchema: { type: "object", properties: { flow_id: { type: "string" }, edges: { type: "array" } } },
    },
    {
      name: "creative_run_flow_nodes",
      inputSchema: { type: "object", properties: { flow_id: { type: "string" }, node_ids: { type: "array" }, generations_count: { type: "integer" } } },
    },
    {
      name: "creative_get_flow_run_status",
      inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } } },
    },
    {
      name: "creative_get_generations",
      inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } } },
    },
  ];

  function createLiveFlowHarness(tools = LIVE_FLOW_TOOLS) {
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mediaUploads: Array<{ targetUrl: string | null; contentType: string | null; byteLength: number }> = [];
    let assetSeq = 0;
    let flowSeq = 0;
    let nodeSeq = 0;

    const mcpUrl = "http://127.0.0.1:19999/api/profiles/p-flow/mcp";
    const fetchStub: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${mcpUrl}/upload-media`) {
        const headers = new Headers(init?.headers);
        const bytes = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
        mediaUploads.push({
          targetUrl: headers.get("x-target-url"),
          contentType: headers.get("content-type"),
          byteLength: bytes,
        });
        return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: bytes }), {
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
          headers: { "content-type": "application/json", "mcp-session-id": "s-flow" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        toolCalls.push({ name, args });

        const okJson = (payload: unknown) =>
          new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );

        if (name === "creative_create_asset_upload") {
          const assetId = `ast_${++assetSeq}`;
          return okJson({
            asset_id: assetId,
            upload_url: `https://elevenlabsusercontent.com/uploads/${assetId}?sig=ok`,
            max_file_size_bytes: 100_000_000,
          });
        }
        if (name === "creative_finalize_asset_upload") {
          return okJson({ asset_id: args.asset_id, status: "ready" });
        }
        if (name === "creative_create_flow") {
          return okJson({ flow_id: `fl_${++flowSeq}` });
        }
        if (name === "creative_add_flow_asset_node") {
          return okJson({ node_id: `node_asset_${++nodeSeq}` });
        }
        if (name === "creative_add_flow_node") {
          return okJson({ node_id: `node_gen_${++nodeSeq}` });
        }
        if (name === "creative_connect_flow_nodes") {
          return okJson({ ok: true });
        }
        if (name === "creative_run_flow_nodes") {
          return okJson({
            flow_id: args.flow_id,
            session_ids: [`sess_${flowSeq}`],
            url: `https://elevenlabs.io/app/flows/${String(args.flow_id)}`,
          });
        }
        if (name === "creative_generate_image" || name === "creative_generate_video") {
          return okJson({ flow_id: `fl_fast_${++flowSeq}`, session_ids: [`sess_fast_${flowSeq}`] });
        }
      }
      throw new Error(`unexpected ${url}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl, gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    return { provider, toolCalls, mediaUploads };
  }

  it("resolveMcpTools находит все живые инструменты загрузки и flow и не путает create_asset_upload с uploadAsset", () => {
    const resolved = resolveMcpTools(LIVE_FLOW_TOOLS);
    expect(hasLiveAssetUpload(resolved)).toBe(true);
    expect(hasLiveFlowProtocol(resolved)).toBe(true);
    expect(resolved.uploadAsset).toBeNull();
    expect(resolved.createAssetUpload?.name).toBe("creative_create_asset_upload");
    expect(resolved.finalizeAssetUpload?.name).toBe("creative_finalize_asset_upload");
    expect(resolved.createFlow?.name).toBe("creative_create_flow");
    expect(resolved.addFlowAssetNode?.name).toBe("creative_add_flow_asset_node");
    expect(resolved.addFlowNode?.name).toBe("creative_add_flow_node");
    expect(resolved.connectFlowNodes?.name).toBe("creative_connect_flow_nodes");
    expect(resolved.runFlowNodes?.name).toBe("creative_run_flow_nodes");
  });

  it("buildImageToolArgs / buildVideoToolArgs с model_parameters никогда не кладут референсы/кадры в model_parameters, а submit возвращает rejected без flow-инструментов", async () => {
    const liveImageTool = LIVE_FLOW_TOOLS[0]!;
    const liveVideoTool = LIVE_FLOW_TOOLS[1]!;

    const imgWithRef: ImageTask = {
      taskId: "t-img-ref",
      modelId: "seedream-5.5",
      prompt: "кот по референсу",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,iVBORw0KGgo=" }],
    };
    expect(buildImageToolArgs(imgWithRef, liveImageTool).kind).toBe("unsupported");

    const vidWithFrame: VideoTask = {
      kind: "video",
      taskId: "t-vid-fr",
      modelId: "seedance-2.6",
      prompt: "камера летит",
      duration: 5,
      size: null,
      resolution: "1080p",
      aspect: "16:9",
      sound: true,
      frames: [{ slot: "first", dataUri: "data:image/jpeg;base64,/9j/4AAQ" }],
      references: [],
      count: 1,
    };
    expect(buildVideoToolArgs(vidWithFrame, liveVideoTool).kind).toBe("unsupported");

    // Без flow-инструментов на сервере с model_parameters submit аккуратно возвращает rejected (без поломки валидации)
    const { provider, toolCalls } = createLiveFlowHarness([liveImageTool, liveVideoTool, LIVE_FLOW_TOOLS[9]!]);
    const resImg = await provider.submit(imgWithRef);
    expect(resImg.kind).toBe("rejected");
    if (resImg.kind !== "rejected") throw new Error("expected rejected");
    expect(resImg.code).toBe("invalid_request");
    expect(resImg.message).not.toMatch(/mcp|прокси|шлюз|antidebot/i);

    const resVid = await provider.submit(vidWithFrame);
    expect(resVid.kind).toBe("rejected");
    expect(toolCalls).toEqual([]);
  });

  it("без референсов и кадров остаётся быстрый 1-шаговый вызов creative_generate_image / creative_generate_video", async () => {
    const { provider, toolCalls, mediaUploads } = createLiveFlowHarness();
    const out = await provider.submit({
      taskId: "t-fast",
      modelId: "seedream-5.5",
      prompt: "без референсов",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    });
    expect(out).toEqual({ kind: "accepted", externalId: "flow:fl_fast_1:sess_fast_1" });
    expect(toolCalls.map((c) => c.name)).toEqual(["creative_generate_image"]);
    expect(mediaUploads).toHaveLength(0);
  });

  it("собирает flow для Seedance 2.6 (референс-картинка, кадры first/last, видео/аудио) и Seedream 5.5 (референс), дедуплицирует загрузки, вызывает touch() и проверяет beforeSubmit() до платного запуска", async () => {
    const { provider, toolCalls, mediaUploads } = createLiveFlowHarness();
    let touchCount = 0;
    const pngA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const pngB = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";

    // 1. Seedance 2.6 с картинкой-референсом + видео + аудио
    const outRef = await provider.submit(
      {
        kind: "video",
        taskId: "v-sd26-ref",
        modelId: "seedance-2.6",
        prompt: "танец на пляже",
        duration: 5,
        size: null,
        resolution: "1080p",
        aspect: "16:9",
        sound: true,
        frames: [],
        references: [{ dataUri: pngA }, { dataUri: pngA }], // дубль должен загрузиться один раз!
        videoReferences: [{ mediaId: "ast_vid_10" }],
        audioReferences: [{ mediaId: "ast_aud_20" }],
        count: 1,
      },
      { touch: async () => { touchCount += 1; } },
    );

    expect(outRef).toEqual({ kind: "accepted", externalId: "flow:fl_1:sess_1" });
    expect(touchCount).toBe(2); // 1 при входе в pacingQueue + 1 после единственной (дедуплицированной) загрузки файла
    expect(mediaUploads).toHaveLength(1);

    const genNode1 = toolCalls.find((c) => c.name === "creative_add_flow_node")!;
    expect(genNode1.args).toEqual({
      flow_id: "fl_1",
      node_type: "video-generation",
      model_id: "bytedance-seedance-v2.6",
      prompt: "танец на пляже",
      model_parameters: {
        aspect_ratio: "16:9",
        resolution: "1080p",
        duration_secs: 5,
        generate_audio: true,
      },
    });
    // Никаких референсов в model_parameters!
    const mp1 = genNode1.args.model_parameters as Record<string, unknown>;
    expect(mp1.images).toBeUndefined();
    expect(mp1.reference_images).toBeUndefined();
    expect(mp1.videos).toBeUndefined();
    expect(mp1.audios).toBeUndefined();

    const connect1 = toolCalls.find((c) => c.name === "creative_connect_flow_nodes")!;
    expect(connect1.args).toEqual({
      flow_id: "fl_1",
      edges: [
        { source_node_id: "node_asset_1", target_node_id: "node_gen_5", target_port: "reference_images" },
        { source_node_id: "node_asset_2", target_node_id: "node_gen_5", target_port: "reference_images" },
        { source_node_id: "node_asset_3", target_node_id: "node_gen_5", target_port: "reference_videos" },
        { source_node_id: "node_asset_4", target_node_id: "node_gen_5", target_port: "reference_audios" },
      ],
    });
    const run1 = toolCalls.find((c) => c.name === "creative_run_flow_nodes")!;
    expect(run1.args).toEqual({ flow_id: "fl_1", node_ids: ["node_gen_5"], generations_count: 1 });

    // 2. Seedance 2.6 с первым и последним кадром
    toolCalls.length = 0;
    const outFrames = await provider.submit({
      kind: "video",
      taskId: "v-sd26-frames",
      modelId: "seedance-2.6",
      prompt: "плавный переход",
      duration: 5,
      size: null,
      resolution: "720p",
      aspect: "16:9",
      sound: false,
      frames: [
        { slot: "first", dataUri: pngA },
        { slot: "last", dataUri: pngB },
      ],
      references: [],
      count: 1,
    });
    expect(outFrames).toEqual({ kind: "accepted", externalId: "flow:fl_2:sess_2" });
    const genNode2 = toolCalls.find((c) => c.name === "creative_add_flow_node")!;
    expect(genNode2.args.model_parameters).toEqual({
      aspect_ratio: "auto",
      resolution: "720p",
      duration_secs: 5,
      generate_audio: false,
    });
    const connect2 = toolCalls.find((c) => c.name === "creative_connect_flow_nodes")!;
    expect((connect2.args.edges as Array<{ target_port: string }>).map((e) => e.target_port)).toEqual([
      "start_frame",
      "end_frame",
    ]);

    // 3. Seedream 5.5 с референсом: порт "images", без images в model_parameters
    toolCalls.length = 0;
    const outImg = await provider.submit({
      taskId: "i-sd55-ref",
      modelId: "seedream-5.5",
      prompt: "в том же стиле",
      resolution: "2K",
      aspect: "1:1",
      background: "transparent",
      count: 1,
      references: [{ dataUri: pngA }],
    });
    expect(outImg).toEqual({ kind: "accepted", externalId: "flow:fl_3:sess_3" });
    const genNode3 = toolCalls.find((c) => c.name === "creative_add_flow_node")!;
    expect(genNode3.args).toEqual({
      flow_id: "fl_3",
      node_type: "image-generation",
      model_id: "bytedance-seedream-5.5",
      prompt: "в том же стиле",
      model_parameters: {
        aspect_ratio: "1:1",
        resolution: "2K",
        background: "transparent",
      },
    });
    const connect3 = toolCalls.find((c) => c.name === "creative_connect_flow_nodes")!;
    expect((connect3.args.edges as Array<{ target_port: string }>).map((e) => e.target_port)).toEqual(["images"]);

    // 4. Отмена в beforeSubmit() перед creative_run_flow_nodes не запускает платный узел
    toolCalls.length = 0;
    let beforeChecks = 0;
    const cancelled = await provider.submit(
      {
        taskId: "i-cancelled",
        modelId: "seedream-5.5",
        prompt: "отменённый",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        references: [{ dataUri: pngA }],
      },
      {
        beforeSubmit: async () => {
          beforeChecks += 1;
          return beforeChecks === 1; // пропустить старт, но отменить прямо перед платным run_flow_nodes
        },
      },
    );
    expect(cancelled).toEqual({ kind: "cancelled" });
    expect(beforeChecks).toBe(2);
    expect(toolCalls.some((c) => c.name === "creative_run_flow_nodes")).toBe(false);
  });

  it("подбирает точные нестандартные порты (flux-1-kontext → image, runway-gen4-image → reference_images, gemini-omni-1.2-flash → images, kling-o3-pro → video, flux-3-video → source_video, wan-2.6 → audio)", async () => {
    expect(imageReferencePortOf(ELEVENLABS_MCP_IMAGE_MODELS["flux-1-kontext"]!)).toBe("image");
    expect(imageReferencePortOf(ELEVENLABS_MCP_IMAGE_MODELS["runway-gen4-image"]!)).toBe("reference_images");
    expect(imageReferencePortOf(ELEVENLABS_MCP_IMAGE_MODELS["seedream-5.5"]!)).toBe("images");

    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["gemini-omni-1.2-flash"]!).image).toBe("images");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["gemini-omni-flash-1.1"]!).image).toBe("images");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["gemini-omni-flash"]!).image).toBe("images");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["kling-o3-pro"]!).video).toBe("video");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["kling-omni-video"]!).video).toBe("video");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["flux-3-video"]!).video).toBe("source_video");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["wan-2.6"]!).audio).toBe("audio");
    expect(videoReferencePortsOf(ELEVENLABS_MCP_VIDEO_MODELS["wan-2.5"]!).audio).toBe("audio");

    const { provider, toolCalls } = createLiveFlowHarness();
    const imgUri = "data:image/png;base64,iVBORw0KGgo=";

    const edgesOfLastSubmit = () => {
      const call = [...toolCalls].reverse().find((c) => c.name === "creative_connect_flow_nodes")!;
      return (call.args.edges as Array<{ target_port: string }>).map((e) => e.target_port);
    };

    // flux-1-kontext → "image"
    await provider.submit({
      taskId: "p-kontext",
      modelId: "flux-1-kontext",
      prompt: "edit",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: imgUri }],
    });
    expect(edgesOfLastSubmit()).toEqual(["image"]);

    // gemini-omni-1.2-flash → "images"
    await provider.submit({
      kind: "video",
      taskId: "p-omni",
      modelId: "gemini-omni-1.2-flash",
      prompt: "scene",
      duration: 5,
      size: null,
      resolution: "720p",
      aspect: "16:9",
      frames: [],
      references: [{ dataUri: imgUri }],
      count: 1,
    });
    expect(edgesOfLastSubmit()).toEqual(["images"]);

    // kling-o3-pro → "video"
    await provider.submit({
      kind: "video",
      taskId: "p-kling",
      modelId: "kling-o3-pro",
      prompt: "motion",
      duration: 5,
      size: null,
      resolution: "1080p",
      aspect: "16:9",
      frames: [],
      references: [],
      videoReferences: [{ mediaId: "ast_v_1" }],
      count: 1,
    });
    expect(edgesOfLastSubmit()).toEqual(["video"]);

    // wan-2.6 → "audio"
    await provider.submit({
      kind: "video",
      taskId: "p-wan",
      modelId: "wan-2.6",
      prompt: "singing",
      duration: 5,
      size: null,
      resolution: "720p",
      aspect: "16:9",
      frames: [],
      references: [],
      audioReferences: [{ mediaId: "ast_a_1" }],
      count: 1,
    });
    expect(edgesOfLastSubmit()).toEqual(["audio"]);
  });

  it("переводит упоминания @Image_N / @Video_N / @Audio_N через promptForModel в buildImageToolArgs, buildVideoToolArgs и submitViaFlow", async () => {
    const imgTool = { name: "creative_generate_image", inputSchema: { properties: { model_id: { type: "string" }, prompt: { type: "string" }, images: { type: "array", items: { type: "string" } } } } };
    const vidTool = { name: "creative_generate_video", inputSchema: { properties: { model_id: { type: "string" }, prompt: { type: "string" }, images: { type: "array", items: { type: "string" } }, videos: { type: "array", items: { type: "string" } } } } };
    const builtImg = buildImageToolArgs(
      { taskId: "m1", modelId: "ideogram-4.6", prompt: "перерисуй @Image_1", resolution: "1K", aspect: "1:1", count: 1, references: [{ dataUri: "data:image/png;base64,AAAA" }] },
      imgTool,
    );
    expect(builtImg.kind === "image" && builtImg.args.prompt).toBe("перерисуй the first image");

    const builtVid = buildVideoToolArgs(
      { kind: "video", taskId: "m2", modelId: "kling-4.0", prompt: "герой из @Image_1 в стиле @Video_1", duration: 5, size: null, resolution: "1080p", aspect: "16:9", frames: [], references: [{ dataUri: "data:image/png;base64,AAAA" }], videoReferences: [{ mediaId: "v1" }], count: 1 },
      vidTool,
    );
    expect(builtVid.kind === "video" && builtVid.args.prompt).toBe("герой из <<<image_1>>> в стиле <<<video_1>>>");

    const { provider, toolCalls } = createLiveFlowHarness();
    await provider.submit({
      kind: "video",
      taskId: "m3",
      modelId: "seedance-2.6",
      prompt: "танец @Image_1 под @Video_1",
      duration: 5,
      size: null,
      resolution: "1080p",
      aspect: "16:9",
      frames: [],
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
      videoReferences: [{ mediaId: "ast_v_1" }],
      count: 1,
    });
    const addNode = toolCalls.find((c) => c.name === "creative_add_flow_node")!;
    expect(addNode.args.prompt).toBe("танец @Image1 под @Video1");
  });

  it("временный сбой / 429 при загрузке референса или шагах flow до run_flow_nodes возвращает retry_later, а сбой на run_flow_nodes бросает ошибку", async () => {
    const mcpUrl = "http://127.0.0.1:19999/api/profiles/p-retry/mcp";
    const baseTask: ImageTask = {
      taskId: "t-retry",
      modelId: "seedream-5.5",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
    };

    const runScenario = async (failAt: "create_upload_error" | "upload_502" | "finalize_429" | "create_flow_net" | "run_flow_502") => {
      const fetchStub: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url === `${mcpUrl}/upload-media`) {
          if (failAt === "upload_502") return new Response(JSON.stringify({ error: "bad_gateway" }), { status: 502, headers: { "content-type": "application/json" } });
          return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: 3 }), { status: 200, headers: { "content-type": "application/json" } });
        }
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
        if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-r" } });
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_FLOW_TOOLS } }), { status: 200, headers: { "content-type": "application/json" } });
        const name = rpc.params?.name;
        const ok = (p: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(p) }] } }), { status: 200, headers: { "content-type": "application/json" } });
        if (name === "creative_create_asset_upload") {
          if (failAt === "create_upload_error") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "internal_error: temporary outage" }] } }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return ok({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" });
        }
        if (name === "creative_finalize_asset_upload") {
          if (failAt === "finalize_429") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { isError: true, content: [{ type: "text", text: "429 too many requests" }] } }), { status: 200, headers: { "content-type": "application/json" } });
          }
          return ok({ ok: true });
        }
        if (name === "creative_create_flow") {
          if (failAt === "create_flow_net") throw new TypeError("fetch failed");
          return ok({ flow_id: "fl_1" });
        }
        if (name === "creative_add_flow_asset_node") return ok({ node_id: "na_1" });
        if (name === "creative_add_flow_node") return ok({ node_id: "ng_1" });
        if (name === "creative_connect_flow_nodes") return ok({ ok: true });
        if (name === "creative_run_flow_nodes") {
          if (failAt === "run_flow_502") return new Response(JSON.stringify({ error: "bad_gateway" }), { status: 502, headers: { "content-type": "application/json" } });
          return ok({ flow_id: "fl_1", session_ids: ["s1"] });
        }
        throw new Error(`unexpected ${name}`);
      };
      const provider = createElevenLabsMcpProvider(
        { mcpUrl, gatewayToken: "adb_mcp_tok" },
        { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
      );
      return provider.submit(baseTask);
    };

    expect(await runScenario("create_upload_error")).toMatchObject({ kind: "retry_later" });
    expect(await runScenario("upload_502")).toMatchObject({ kind: "retry_later" });
    expect(await runScenario("finalize_429")).toMatchObject({ kind: "retry_later" });
    expect(await runScenario("create_flow_net")).toMatchObject({ kind: "retry_later" });
    await expect(runScenario("run_flow_502")).rejects.toThrow();
  });

  it("parseSubmitToolResult ставит extractFlowTaskId выше общего id, а statusSubjects изолирует совпавшую сессию", () => {
    const submitRes = parseSubmitToolResult(
      {
        content: [{ type: "text", text: JSON.stringify({ id: "generic_1", flow_id: "fl_9", session_ids: ["sess_9"] }) }],
      },
      { taskId: "t", modelId: "seedream-5.5", prompt: "x", resolution: "1K", count: 1, references: [] },
      "fl_9",
    );
    expect(submitRes).toEqual({ kind: "accepted", externalId: "flow:fl_9:sess_9" });

    // В ответе две сессии: наша sess_a без статуса (ещё не готова), соседняя sess_b упала с ошибкой и generation_ids
    const statusRes = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_id: "fl_9",
              sessions: [
                { session_id: "sess_a", status: "running" },
                { session_id: "sess_b", status: "failed", failure_reason: "moderated", generation_ids: ["gen_other"], full_res_url: "https://storage.googleapis.com/el/other.png" },
              ],
            }),
          },
        ],
      },
      "flow:fl_9:sess_a",
      "image",
    );
    expect(statusRes.event).toEqual({ kind: "processing", taskId: "flow:fl_9:sess_a" });

    // Если у нашей сессии ещё нет поля status, соседняя failed-сессия НЕ должна подменяться
    const statusMissing = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_id: "fl_9",
              sessions: [
                { session_id: "sess_a" },
                { session_id: "sess_b", status: "failed", failure_reason: "moderated", generation_ids: ["gen_other"] },
              ],
            }),
          },
        ],
      },
      "flow:fl_9:sess_a",
      "image",
    );
    expect(statusMissing.event).toBeNull();
  });

  it("poll использует PollOptions.kinds для видео без расширения и MIME после перезапуска", async () => {
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-kind" } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "creative_get_flow_run_status", inputSchema: { properties: { flow_run_id: { type: "string" } } } }] } }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ flow_run_id: "vid_restarted", status: "completed", full_res_url: "https://storage.googleapis.com/el/blob/12345" }) }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );
    const events = await provider.poll(["vid_restarted"], { kinds: new Map([["vid_restarted", "video"]]) });
    expect(events).toEqual([
      { kind: "video", taskId: "vid_restarted", videoId: "vid_restarted", url: "https://storage.googleapis.com/el/blob/12345", costUsd: null },
    ]);
  });

  it("extractResultUrl не принимает строковый generation_id в generations за готовый URL — возвращает needsGenerations", () => {
    const parsed = parseStatusToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              flow_id: "fl_gen_str",
              sessions: [{ session_id: "sess_1", status: "completed", generations: ["gen_abc123"] }],
            }),
          },
        ],
      },
      "flow:fl_gen_str:sess_1",
      "image",
    );
    expect(parsed.needsGenerations).toEqual({ flowId: "fl_gen_str", generationIds: ["gen_abc123"] });
    expect(parsed.event?.kind).not.toBe("image");
  });

  it("statusSubjects не подставляет статус или URL чужой сессии, если запрошенного sessionId нет в контейнере sessions/runs/results/outputs", () => {
    for (const containerKey of ["sessions", "runs", "results", "outputs"] as const) {
      const failedForeign = parseStatusToolResult(
        {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                flow_id: "fl_9",
                [containerKey]: [{ session_id: "sess_other", status: "failed", failure_reason: "moderated" }],
              }),
            },
          ],
        },
        "flow:fl_9:sess_mine",
        "image",
      );
      expect(failedForeign.event, `${containerKey}: failed`).toBeNull();

      const completedForeign = parseStatusToolResult(
        {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                flow_id: "fl_9",
                [containerKey]: [{ id: "sess_other", status: "completed", full_res_url: "https://storage.googleapis.com/el/foreign.png" }],
              }),
            },
          ],
        },
        "flow:fl_9:sess_mine",
        "image",
      );
      expect(completedForeign.event, `${containerKey}: completed`).toBeNull();
    }
  });

  it("временный сбой initialize/tools/list (network_error, 502, 429) в submit возвращает retry_later, а не бросает uncertain", async () => {
    const runInitFailure = async (mode: "net" | "502" | "429") => {
      const fetchStub: typeof fetch = async () => {
        if (mode === "net") throw new TypeError("fetch failed");
        if (mode === "502") return new Response("bad gateway", { status: 502 });
        return new Response("slow down", { status: 429, headers: { "retry-after": "4" } });
      };
      const provider = createElevenLabsMcpProvider(
        { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
        { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0 },
      );
      return provider.submit({
        taskId: "g:0:1",
        modelId: "gpt-image-2.5-flare",
        prompt: "apple",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        references: [],
      });
    };

    expect(await runInitFailure("net")).toMatchObject({ kind: "retry_later" });
    expect(await runInitFailure("502")).toMatchObject({ kind: "retry_later" });
    expect(await runInitFailure("429")).toEqual({ kind: "retry_later", afterMs: 4000 });
  });

  it("wasSkipped: retry_later/rejected до платного callTool не ставят паузу submitGapMs; submitViaFlow проверяет beforeSubmit и lease.owns между загрузками и перед createFlow", async () => {
    // 1. Отказ до платного вызова (неподдерживаемая модель и временный 502 на initialize) → skipped = true в coordinator
    const skippedFlags: boolean[] = [];
    const fakeCoordinator = {
      async run<T>(_cat: "submit" | "poll" | "other", work: (lease?: { owns(): Promise<boolean> }) => Promise<T>, opts?: { wasSkipped?: (r: T) => boolean }) {
        const res = await work({ owns: async () => true });
        skippedFlags.push(Boolean(opts?.wasSkipped?.(res)));
        return res;
      },
    };
    const init502Fetch: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (rpc.method === "initialize") return new Response("down", { status: 502 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }), { status: 200 });
    };
    const p1 = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: init502Fetch, coordinator: fakeCoordinator, submitGapMinMs: 5000, submitGapMaxMs: 5000 },
    );
    const r1 = await p1.submit({ taskId: "t1", modelId: "gpt-image-2.5-flare", prompt: "x", resolution: "1K", aspect: "1:1", count: 1, references: [] });
    expect(r1.kind).toBe("retry_later");
    expect(skippedFlags).toEqual([true]);

    // 2. submitViaFlow с двумя референсами: отмена после 1-й загрузки не загружает 2-й референс и не вызывает createFlow
    const seenTools: string[] = [];
    const flowTools = [
      { name: "creative_generate_image", inputSchema: { properties: { prompt: { type: "string" }, model_id: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_create_asset_upload", inputSchema: { properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } } },
      { name: "creative_finalize_asset_upload", inputSchema: { properties: { asset_id: { type: "string" } } } },
      { name: "creative_create_flow", inputSchema: { properties: {} } },
      { name: "creative_add_flow_asset_node", inputSchema: { properties: {} } },
      { name: "creative_add_flow_node", inputSchema: { properties: {} } },
      { name: "creative_connect_flow_nodes", inputSchema: { properties: {} } },
      { name: "creative_run_flow_nodes", inputSchema: { properties: {} } },
    ];
    let assetCounter = 0;
    const flowFetch: typeof fetch = async (url, init) => {
      if (String(url).includes("/upload-media")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-flow-cancel" } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: flowTools } }), { status: 200, headers: { "content-type": "application/json" } });
      const name = rpc.params?.name ?? "";
      seenTools.push(name);
      if (name === "creative_create_asset_upload") {
        assetCounter += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ asset_id: `ast_${assetCounter}`, upload_url: `https://elevenlabsusercontent.com/up/${assetCounter}` }) }] } }), { status: 200 });
      }
      if (name === "creative_finalize_asset_upload") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }), { status: 200 });
      if (name === "creative_create_flow") return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_orphan" }) }] } }), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }), { status: 200 });
    };

    const p2 = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: flowFetch, submitGapMinMs: 0, submitGapMaxMs: 0 },
    );
    let checks = 0;
    const cancelMidUpload = await p2.submit(
      {
        taskId: "t-mid",
        modelId: "seedream-5.5",
        prompt: "two refs",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        references: [{ dataUri: "data:image/png;base64,AAAA" }, { dataUri: "data:image/png;base64,BBBB" }],
      },
      {
        beforeSubmit: async () => {
          checks += 1;
          return checks === 1; // пропустить старт, отменить после 1-го референса до 2-го и до createFlow
        },
      },
    );
    expect(cancelMidUpload).toEqual({ kind: "cancelled" });
    expect(seenTools.filter((n) => n === "creative_create_asset_upload")).toHaveLength(1);
    expect(seenTools).not.toContain("creative_create_flow");

    // 3. Потеря lease перед createFlow → retry_later без создания flow и со skipped=true
    seenTools.length = 0;
    let ownsCalls = 0;
    let leaseSkipped: boolean | undefined;
    const p3 = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        fetch: flowFetch,
        submitGapMinMs: 5000,
        submitGapMaxMs: 5000,
        coordinator: {
          async run<T>(_c: "submit" | "poll" | "other", work: (lease?: { owns(): Promise<boolean> }) => Promise<T>, opts?: { wasSkipped?: (r: T) => boolean }) {
            const res = await work({ owns: async () => { ownsCalls += 1; return false; } });
            leaseSkipped = Boolean(opts?.wasSkipped?.(res));
            return res;
          },
        },
      },
    );
    const lostLease = await p3.submit({
      taskId: "t-lease",
      modelId: "seedream-5.5",
      prompt: "one ref",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
    });
    expect(lostLease.kind).toBe("retry_later");
    expect(ownsCalls).toBeGreaterThanOrEqual(1);
    expect(seenTools).not.toContain("creative_create_flow");
    expect(leaseSkipped).toBe(true);
  });

  it("восстанавливает синхронный mcp-sync результат через PollOptions.readSyncEvent после потери RAM-кэша (перезапуска)", async () => {
    let networkCalls = 0;
    const fetchStub: typeof fetch = async () => {
      networkCalls += 1;
      throw new Error("poll mcp-sync не должен ходить в MCP при наличии сохранённого события");
    };
    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );
    const stored = {
      kind: "image" as const,
      taskId: "mcp-sync:g1:0:1",
      imageId: "mcp-sync:g1:0:1",
      url: "data:image/png;base64,iVBORw0KGgo=",
      costUsd: 0.05,
    };
    const events = await provider.poll(["mcp-sync:g1:0:1"], {
      readSyncEvent: async (id) => (id === "mcp-sync:g1:0:1" ? stored : null),
    });
    expect(networkCalls).toBe(0);
    expect(events).toEqual([stored]);
  });

  it("pollOne для mcp-sync:* при I/O-ошибке чтения readSyncEvent бросает ProviderPollError (не unknown_task), а null возвращает unknown_task", async () => {
    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: async () => { throw new Error("network should not be called"); }, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    await expect(
      provider.poll(["mcp-sync:g1:0:1"], {
        readSyncEvent: async () => {
          throw new Error("EIO: temporary read error");
        },
      }),
    ).rejects.toMatchObject({ retryAfterMs: 5_000, message: "временная ошибка чтения результата" });

    await expect(
      provider.poll(["mcp-sync:g1:0:1"], {
        readSyncEvent: async () => {
          throw new Error("EIO: temporary read error");
        },
      }),
    ).rejects.toBeInstanceOf(ProviderPollError);

    const missing = await provider.poll(["mcp-sync:g1:0:2"], {
      readSyncEvent: async () => null,
    });
    expect(missing).toEqual([{ kind: "unknown_task", taskId: "mcp-sync:g1:0:2" }]);
  });

  it("временные ошибки БД/сети в beforeSubmit, db-coordinator (tryAcquire) и lease.owns до платного вызова возвращают retry_later, а missingKeySet — rejected", async () => {
    const task: ImageTask = {
      taskId: "g:0:1",
      modelId: "seedream-5.5",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    };
    const fetchOk: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-pre" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "creative_generate_image" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("платный вызов не должен выполняться");
    };

    // 1. Временная ошибка БД в beforeSubmit (без coordinator) → retry_later
    const pBefore = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchOk, submitGapMinMs: 0, submitGapMaxMs: 0 },
    );
    await expect(
      pBefore.submit(task, {
        beforeSubmit: async () => {
          throw new Error("Connection terminated unexpectedly");
        },
      }),
    ).resolves.toEqual({ kind: "retry_later", afterMs: 5_000 });

    // 2. Временная ошибка БД в db-coordinator (tryAcquire / lock) → retry_later
    const pCoordErr = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        fetch: fetchOk,
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        coordinator: {
          async run() {
            throw new Error("PG connection reset");
          },
        },
      },
    );
    await expect(pCoordErr.submit(task)).resolves.toEqual({ kind: "retry_later", afterMs: 5_000 });

    // 3. Временная ошибка БД в lease.owns() перед платным вызовом → retry_later
    const pLeaseErr = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        fetch: fetchOk,
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        coordinator: {
          async run(_cat, work) {
            return work({
              owns: async () => {
                throw new Error("deadlock detected");
              },
            });
          },
        },
      },
    );
    await expect(pLeaseErr.submit(task)).resolves.toEqual({ kind: "retry_later", afterMs: 5_000 });

    // 4. missingKeySet (McpGatewayError kind=mcp_not_connected) остаётся rejected
    const pMissing = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        fetch: fetchOk,
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        coordinator: {
          async run() {
            throw new McpGatewayError("MCP-набор ключей отсутствует в базе", {
              kind: "mcp_not_connected",
              failureCode: "provider_misconfigured",
              isSetupProblem: true,
            });
          },
        },
      },
    );
    await expect(pMissing.submit(task)).resolves.toMatchObject({ kind: "rejected", code: "provider_misconfigured" });
  });

  it("постоянные ошибки до запуска генерации (rpc_error, HTTP 403/422, ошибки валидации) сразу возвращают rejected, а не retry_later; временные ошибки сети/5xx/БД — retry_later", async () => {
    const taskWithRef: ImageTask = {
      taskId: "g:perm:1",
      modelId: "seedream-5.5",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,AAAA" }],
    };
    const plainTask: ImageTask = { ...taskWithRef, references: [] };

    // 1. JSON-RPC ошибка (rpc_error) на tools/list до запуска → rejected (не retry_later!)
    const pRpcList = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        fetch: async (_url, init) => {
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
          if (rpc.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": "s-rpc" },
            });
          }
          if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "Invalid params schema" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    await expect(pRpcList.submit(plainTask)).resolves.toMatchObject({ kind: "rejected", code: "provider_unavailable" });

    // 2. HTTP 422 и HTTP 403 до запуска → rejected
    for (const status of [403, 422] as const) {
      const pHttp = createElevenLabsMcpProvider(
        { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
        {
          submitGapMinMs: 0,
          submitGapMaxMs: 0,
          fetch: async () => new Response(JSON.stringify({ error: "validation_failed", detail: "bad payload" }), {
            status,
            headers: { "content-type": "application/json" },
          }),
        },
      );
      const outcome = await pHttp.submit(plainTask);
      expect(outcome.kind, `HTTP ${status}`).toBe("rejected");
    }

    // 3. JSON-RPC rpc_error в шаге flow (creative_create_flow) до run_flow_nodes → rejected
    const pRpcFlow = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        fetch: async (url, init) => {
          if (String(url).includes("/upload-media")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
          if (rpc.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": "s-rpc-flow" },
            });
          }
          if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
          if (rpc.method === "tools/list") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_FLOW_TOOLS } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_create_asset_upload") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" }) }] } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_finalize_asset_upload") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_create_flow") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "schema validation error" } }), { status: 200 });
          }
          throw new Error("unexpected");
        },
      },
    );
    await expect(pRpcFlow.submit(taskWithRef)).resolves.toMatchObject({ kind: "rejected", code: "provider_unavailable" });

    // 4. Неизвестная постоянная ошибка валидации (не сеть/БД) до запуска → rejected
    const pValidation = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        fetch: async () => { throw new Error("unexpected"); },
      },
    );
    await expect(
      pValidation.submit(plainTask, {
        beforeSubmit: async () => {
          throw new Error("Invalid schema field: aspect_ratio");
        },
      }),
    ).resolves.toMatchObject({ kind: "rejected", code: "provider_unavailable" });

    // 5. Транзитные ошибки БД по PG SQLSTATE (40001, 57P01) и сетевой код (ECONNRESET) → retry_later
    for (const err of [
      Object.assign(new Error("serialization failure"), { code: "40001" }),
      Object.assign(new Error("admin shutdown"), { cause: { code: "57P01" } }),
      Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
    ]) {
      await expect(
        pValidation.submit(plainTask, {
          beforeSubmit: async () => {
            throw err;
          },
        }),
      ).resolves.toEqual({ kind: "retry_later", afterMs: 5_000 });
    }
  });

  it("F3: двойное истечение сессии (session_expired) до платного вызова уходит в retry_later, а не в rejected", async () => {
    const taskWithRef: ImageTask = {
      taskId: "t-sess-expired",
      modelId: "nano-banana-3",
      prompt: "кот",
      width: 1024,
      height: 1024,
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ referenceId: "r1", dataUri: "data:image/png;base64,iVBORw0KGgo=" }],
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      {
        submitGapMinMs: 0,
        submitGapMaxMs: 0,
        fetch: async (url, init) => {
          if (String(url).includes("/upload-media")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
          if (rpc.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": `s-${rpc.id}` },
            });
          }
          if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
          if (rpc.method === "tools/list") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_FLOW_TOOLS } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_create_asset_upload") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" }) }] } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_finalize_asset_upload") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } }), { status: 200 });
          }
          if (rpc.params?.name === "creative_create_flow") {
            // Сессия дважды протухает (404 на первой и на повторной попытке withSessionRetry) до вызова run_flow_nodes.
            return new Response(JSON.stringify({ error: "session_not_found" }), { status: 404 });
          }
          throw new Error("unexpected");
        },
      },
    );

    await expect(provider.submit(taskWithRef)).resolves.toEqual({ kind: "retry_later", afterMs: 5_000 });
  });

  it("F2: uploadMedia различает постоянные (400/413/405/rpc_error/mcp_not_connected) и временные (503/429/сеть/session_expired) ошибки", async () => {
    const dataUri = "data:image/png;base64,iVBORw0KGgo=";

    const runUploadCase = async (
      onUploadMedia: () => Promise<Response> | Response,
      onCreateUpload?: (id: number | undefined) => Promise<Response> | Response,
    ) => {
      const provider = createElevenLabsMcpProvider(
        { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
        {
          submitGapMinMs: 0,
          submitGapMaxMs: 0,
          fetch: async (url, init) => {
            if (String(url).includes("/upload-media")) return await onUploadMedia();
            const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
            if (rpc.method === "initialize") {
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
                status: 200,
                headers: { "content-type": "application/json", "mcp-session-id": `s-${rpc.id}` },
              });
            }
            if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
            if (rpc.method === "tools/list") {
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: LIVE_FLOW_TOOLS } }), { status: 200 });
            }
            if (rpc.params?.name === "creative_create_asset_upload") {
              if (onCreateUpload) return await onCreateUpload(rpc.id);
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ asset_id: "ast_1", upload_url: "https://elevenlabsusercontent.com/u/1" }) }] } }), { status: 200 });
            }
            throw new Error("unexpected");
          },
        },
      );
      try {
        await provider.uploadMedia(dataUri);
        throw new Error("expected MediaUploadError");
      } catch (error) {
        return error;
      }
    };

    // Постоянные ошибки → retryable: false
    for (const [label, err] of [
      ["400", await runUploadCase(() => new Response(JSON.stringify({ error: "bad_request" }), { status: 400 }))],
      ["413", await runUploadCase(() => new Response(JSON.stringify({ error: "media_too_large" }), { status: 413 }))],
      ["405", await runUploadCase(() => new Response("Method Not Allowed", { status: 405 }))],
      ["409 mcp_not_connected", await runUploadCase(() => new Response(JSON.stringify({ error: "mcp_not_connected" }), { status: 409 }))],
      [
        "rpc_error",
        await runUploadCase(
          () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
          (id) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid params" } }), { status: 200 }),
        ),
      ],
    ] as const) {
      expect(err, label).toBeInstanceOf(MediaUploadError);
      expect((err as MediaUploadError).retryable, label).toBe(false);
    }

    // Временные ошибки → retryable: true
    for (const [label, err] of [
      ["503 proxy_unavailable", await runUploadCase(() => new Response(JSON.stringify({ error: "proxy_unavailable" }), { status: 503 }))],
      ["429 rate_limited", await runUploadCase(() => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }))],
      ["network_error", await runUploadCase(() => Promise.reject(new TypeError("fetch failed")))],
      [
        "session_expired",
        await runUploadCase(
          () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
          () => new Response(JSON.stringify({ error: "session_not_found" }), { status: 404 }),
        ),
      ],
    ] as const) {
      expect(err, label).toBeInstanceOf(MediaUploadError);
      expect((err as MediaUploadError).retryable, label).toBe(true);
    }

    // Audit8 F6: 429 с Retry-After: 60 пробрасывает retryAfterMs: 60_000 в MediaUploadError
    const rateLimited60 = await runUploadCase(
      () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "60" } }),
    );
    expect(rateLimited60).toBeInstanceOf(MediaUploadError);
    expect((rateLimited60 as MediaUploadError).retryable).toBe(true);
    expect((rateLimited60 as MediaUploadError).retryAfterMs).toBe(60_000);

    // Audit9 F9: rate-limit в creative_create_asset_upload пробрасывает retryAfterMs в MediaUploadError
    const createRateLimited = await runUploadCase(
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      (id) =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "Rate limit exceeded (429)" }] },
          }),
          { status: 200 },
        ),
    );
    expect(createRateLimited).toBeInstanceOf(MediaUploadError);
    expect((createRateLimited as MediaUploadError).retryable).toBe(true);
    expect((createRateLimited as MediaUploadError).retryAfterMs).toBe(5_000);

    // Audit9 F9: HTTP 503 proxy_unavailable с Retry-After пробрасывает retryAfterMs в MediaUploadError
    const unavailableWithRetryAfter = await runUploadCase(
      () => new Response(JSON.stringify({ error: "proxy_unavailable" }), { status: 503, headers: { "Retry-After": "45" } }),
    );
    expect(unavailableWithRetryAfter).toBeInstanceOf(MediaUploadError);
    expect((unavailableWithRetryAfter as MediaUploadError).retryable).toBe(true);
    expect((unavailableWithRetryAfter as MediaUploadError).retryAfterMs).toBe(45_000);
  });

  it("Audit10 F11: maybeUploadImageRefs при isError от upload_asset бросает MediaUploadError (retry_later/rejected) и не отправляет inline-base64", async () => {
    const runLegacySubmitWithUploadError = async (errorText: string) => {
      const calledTools: string[] = [];
      const fetchStub: typeof fetch = async (_url, init) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
        if (rpc.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "s-f11" },
          });
        }
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (rpc.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "creative_generate_image",
                    inputSchema: {
                      properties: {
                        model_id: { type: "string" },
                        prompt: { type: "string" },
                        reference_images: { type: "array", description: "Uploaded asset_id list", items: { type: "string" } },
                      },
                    },
                  },
                  { name: "creative_upload_asset", inputSchema: { properties: { content_base64: { type: "string" }, mime_type: { type: "string" } } } },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (rpc.method === "tools/call") {
          calledTools.push(String(rpc.params?.name ?? ""));
          if (rpc.params?.name === "creative_upload_asset") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { isError: true, content: [{ type: "text", text: errorText }] },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          throw new Error(`unexpected tool call ${rpc.params?.name}`);
        }
        throw new Error(`unexpected method ${rpc.method}`);
      };

      const provider = createElevenLabsMcpProvider(
        { mcpUrl: "http://127.0.0.1:19999/api/profiles/prof-1/mcp", gatewayToken: "adb_mcp_test_tok" },
        { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
      );
      const task: ImageTask = {
        taskId: "t-f11",
        modelId: "gpt-image-2.5-sunburst",
        prompt: "logo",
        resolution: "1K",
        aspect: "1:1",
        count: 1,
        references: [{ dataUri: "data:image/png;base64,AAAA" }],
      };
      const outcome = await provider.submit(task);
      return { outcome, calledTools };
    };

    const rateLimited = await runLegacySubmitWithUploadError("Rate limit exceeded (429)");
    expect(rateLimited.calledTools).toEqual(["creative_upload_asset"]);
    expect(rateLimited.outcome).toEqual({ kind: "retry_later", afterMs: 5_000 });

    const badRef = await runLegacySubmitWithUploadError("validation_error: invalid image format");
    expect(badRef.calledTools).toEqual(["creative_upload_asset"]);
    expect(badRef.outcome).toMatchObject({ kind: "rejected", code: "reference_rejected" });
  });

  it("Audit11 F7: uploadMedia с legacy tools.uploadAsset при isError: true классифицирует постоянную ошибку (retryable: false) и rate limit (retryAfterMs)", async () => {
    const runLegacyUploadMedia = async (errorText: string) => {
      const fetchStub: typeof fetch = async (_url, init) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
        if (rpc.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "s-a11-f7" },
          });
        }
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (rpc.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "creative_upload_asset", inputSchema: { properties: { content_base64: { type: "string" }, mime_type: { type: "string" } } } },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "creative_upload_asset") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { isError: true, content: [{ type: "text", text: errorText }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`unexpected ${rpc.method}`);
      };

      const provider = createElevenLabsMcpProvider(
        { mcpUrl: "http://127.0.0.1:19999/api/profiles/prof-1/mcp", gatewayToken: "adb_mcp_test_tok" },
        { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
      );
      try {
        await provider.uploadMedia("data:image/png;base64,iVBORw0KGgo=");
        throw new Error("expected MediaUploadError");
      } catch (error) {
        return error;
      }
    };

    const rejected = await runLegacyUploadMedia("validation_error: invalid image format");
    expect(rejected).toBeInstanceOf(MediaUploadError);
    expect(rejected).toMatchObject({ retryable: false, code: "reference_rejected" });

    const rateLimited = await runLegacyUploadMedia("Rate limit exceeded (429)");
    expect(rateLimited).toBeInstanceOf(MediaUploadError);
    expect(rateLimited).toMatchObject({ retryable: true, retryAfterMs: 5_000 });
  });

  it("Audit12 Task1: submitViaFlow вызывает onExternalId(flow:<flowId>) до runFlowNodes и poll по flow:<flowId> восстанавливает результат после обрыва", async () => {
    const remembered: string[] = [];
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcpUrl = "http://127.0.0.1:19999/api/profiles/p-flow-drop/mcp";
    const flowTools = [
      { name: "creative_create_asset_upload", inputSchema: { type: "object", properties: { name: { type: "string" }, mime_type: { type: "string" }, file_size: { type: "integer" } } } },
      { name: "creative_finalize_asset_upload", inputSchema: { type: "object", properties: { asset_id: { type: "string" } } } },
      { name: "creative_create_flow", inputSchema: { type: "object", properties: {} } },
      { name: "creative_add_flow_asset_node", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, modality: { type: "string" }, content_asset_id: { type: "string" } } } },
      { name: "creative_add_flow_node", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, node_type: { type: "string" }, model_id: { type: "string" }, prompt: { type: "string" }, model_parameters: { type: "object" } } } },
      { name: "creative_connect_flow_nodes", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, edges: { type: "array" } } } },
      { name: "creative_run_flow_nodes", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, node_ids: { type: "array" }, generations_count: { type: "integer" } } } },
      { name: "creative_get_flow_run_status", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } }, required: ["flow_id", "session_ids"] } },
      { name: "creative_get_generations", inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } } } },
    ];

    const fetchStub: typeof fetch = async (input, init) => {
      if (String(input) === `${mcpUrl}/upload-media`) {
        return new Response(JSON.stringify({ ok: true, status: 200, bytes_uploaded: 4 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-drop" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: flowTools } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        toolCalls.push({ name, args });
        const okJson = (payload: unknown) =>
          new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (name === "creative_create_asset_upload") return okJson({ asset_id: "ast_drop_1", upload_url: "https://elevenlabsusercontent.com/uploads/ast_drop_1?sig=ok" });
        if (name === "creative_finalize_asset_upload") return okJson({ asset_id: "ast_drop_1", status: "ready" });
        if (name === "creative_create_flow") return okJson({ flow_id: "fl_drop_77" });
        if (name === "creative_add_flow_asset_node") return okJson({ node_id: "node_asset_1" });
        if (name === "creative_add_flow_node") return okJson({ node_id: "node_gen_1" });
        if (name === "creative_connect_flow_nodes") return okJson({ ok: true });
        if (name === "creative_run_flow_nodes") {
          expect(remembered).toEqual(["flow:fl_drop_77"]);
          throw new Error("socket hang up");
        }
        if (name === "creative_get_generations") {
          return okJson({
            generations: [
              {
                generation_id: "gen_recovered_77",
                status: "completed",
                full_res_url: "https://storage.googleapis.com/elevenlabs-gen/recovered_77.png",
                mime_type: "image/png",
              },
            ],
          });
        }
      }
      throw new Error(`unexpected ${String(input)}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl, gatewayToken: "adb_mcp_test_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const task: ImageTask = {
      taskId: "t-drop",
      modelId: "seedream-5.5",
      prompt: "портрет",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [{ dataUri: "data:image/png;base64,iVBORw0KGgo=" }],
    };

    await expect(
      provider.submit(task, {
        onExternalId: async (extId) => {
          remembered.push(extId);
        },
      }),
    ).rejects.toThrow();

    expect(remembered).toEqual(["flow:fl_drop_77"]);

    const events = await provider.poll(["flow:fl_drop_77"], { kinds: new Map([["flow:fl_drop_77", "image"]]) });
    expect(events).toEqual([
      {
        kind: "image",
        taskId: "flow:fl_drop_77",
        imageId: "gen_recovered_77",
        url: "https://storage.googleapis.com/elevenlabs-gen/recovered_77.png",
        costUsd: null,
      },
    ]);
    expect(toolCalls.at(-1)).toEqual({
      name: "creative_get_generations",
      args: { flow_id: "fl_drop_77" },
    });
  });

  it("Audit12 Task3: accessOf блокирует error, quarantined, disconnected, expired, failed, pending и разрешает connected/null/undefined", () => {
    for (const bad of ["pending", "error", "quarantined", "disconnected", "expired", "failed"]) {
      expect(accessOf(BASE_SECRETS, SETTINGS, false, bad), `status=${bad}`).toEqual({});
    }
    for (const ok of ["connected", null, undefined] as const) {
      expect(accessOf(BASE_SECRETS, SETTINGS, false, ok), `status=${String(ok)}`).toEqual({
        elevenlabs: { prices: SETTINGS.elevenlabsPrices },
      });
    }
  });

  it("Audit12 Task10: actualProviderCredits передаётся в onActualProviderCredits (submit и poll), а расхождение логируется через generation.provider_price_mismatch", async () => {
    const reported: Array<{ phase: string; credits: number; taskId?: string }> = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-mismatch" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "creative_generate_image" }, { name: "creative_get_flow_run_status" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_generate_image") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: "run_pm_1", status: "pending", credits_used: 350 }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "creative_get_flow_run_status") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    flow_run_id: "run_pm_1",
                    status: "completed",
                    content_url: "https://storage.googleapis.com/el/pm.png",
                    content_mime_type: "image/png",
                    credits_used: 420,
                  }),
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    await provider.submit(
      { taskId: "t-pm", modelId: "gpt-image-2.5-flare", prompt: "cat", resolution: "1K", aspect: "1:1", count: 1, references: [] },
      { onActualProviderCredits: (credits) => reported.push({ phase: "submit", credits }) },
    );
    await provider.poll(["run_pm_1"], {
      onActualProviderCredits: (taskId, credits) => reported.push({ phase: "poll", taskId, credits }),
    });

    expect(reported).toEqual([
      { phase: "submit", credits: 350 },
      { phase: "poll", taskId: "run_pm_1", credits: 420 },
    ]);

    configureErrorLog(undefined);
    const logged: Array<Record<string, unknown>> = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      try {
        logged.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      } catch {
        // ignore non-json
      }
      return true;
    });
    try {
      const gen = { id: "gen-pm-1", userId: "u-1", modelId: "seedream-5.5", provider: "elevenlabs" as const, pricePerImage: 200, count: 1 };
      reportProviderPriceMismatch(gen, 200, 200);
      expect(logged).toHaveLength(0);

      reportProviderPriceMismatch(gen, 200, 420);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        level: "warn",
        event: "generation.provider_price_mismatch",
        generationId: "gen-pm-1",
        model: "seedream-5.5",
        details: expect.objectContaining({
          expectedCredits: 200,
          actualProviderCredits: 420,
          model: "seedream-5.5",
          generationId: "gen-pm-1",
        }),
      });
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("Audit13 Task2: buildGenerationsToolArgs передаёт пустой массив generation_ids/generationIds/ids, если поле обязательное в inputSchema.required", () => {
    expect(
      buildGenerationsToolArgs("fl_1", [], {
        name: "creative_get_generations",
        inputSchema: {
          type: "object",
          properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } },
          required: ["flow_id", "generation_ids"],
        },
      }),
    ).toEqual({ flow_id: "fl_1", generation_ids: [] });

    expect(
      buildGenerationsToolArgs("fl_2", [], {
        name: "creative_get_generations",
        inputSchema: {
          type: "object",
          properties: { flowId: { type: "string" }, generationIds: { type: "array" } },
          required: ["flowId", "generationIds"],
        },
      }),
    ).toEqual({ flowId: "fl_2", generationIds: [] });

    expect(
      buildGenerationsToolArgs("fl_3", [], {
        name: "creative_get_generations",
        inputSchema: {
          type: "object",
          properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } },
        },
      }),
    ).toEqual({ flow_id: "fl_3" });
  });

  it("Audit13 Task3(в): parseSubmitToolResult принимает ответ runFlowNodes с одним flow_id (или fallbackFlowId) как flow:<flowId>", () => {
    const task: ImageTask = {
      taskId: "t-flow-only",
      modelId: "seedream-5.5",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    };
    const withFlowId = parseSubmitToolResult(
      { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_only_42", status: "queued" }) }] },
      task,
      "fl_only_42",
    );
    expect(withFlowId).toEqual({ kind: "accepted", externalId: "flow:fl_only_42" });

    const withFallbackOnly = parseSubmitToolResult(
      { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
      task,
      "fl_fallback_99",
    );
    expect(withFallbackOnly).toEqual({ kind: "accepted", externalId: "flow:fl_fallback_99" });
  });

  it("Audit13 Task3: parsePollPayload для flow:<flowId> возвращает unknown_task на 404/not found и на пустой список генераций", () => {
    expect(
      parseGenerationsToolResult(
        { isError: true, content: [{ type: "text", text: "Flow fl_missing not found (404)" }] },
        "flow:fl_missing",
        "image",
      ),
    ).toEqual({ event: { kind: "unknown_task", taskId: "flow:fl_missing" } });

    expect(
      parseGenerationsToolResult(
        { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_empty", generations: [] }) }] },
        "flow:fl_empty",
        "image",
      ),
    ).toEqual({ event: { kind: "unknown_task", taskId: "flow:fl_empty" } });

    expect(
      parseGenerationsToolResult(
        { content: [{ type: "text", text: "[]" }] },
        "flow:fl_empty_arr",
        "image",
      ),
    ).toEqual({ event: { kind: "unknown_task", taskId: "flow:fl_empty_arr" } });

    expect(
      parseStatusToolResult(
        { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_empty_sess", sessions: [] }) }] },
        "flow:fl_empty_sess",
        "image",
      ),
    ).toEqual({ event: { kind: "unknown_task", taskId: "flow:fl_empty_sess" } });

    // Нераспознанный текст/мусор — не unknown_task (временная ошибка)
    expect(
      parseGenerationsToolResult(
        { content: [{ type: "text", text: "temporary gateway text" }] },
        "flow:fl_garbled",
        "image",
      ),
    ).toEqual({ event: null });
  });

  it("Audit13 Task3: pollOne для flow:<flowId> пробует creative_get_generations, если getStatus без обязательного session_ids вернул 404/unknown_task", async () => {
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-fallback" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "creative_get_flow_run_status",
                  inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } }, required: ["flow_id"] },
                },
                {
                  name: "creative_get_generations",
                  inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } }, required: ["flow_id", "generation_ids"] },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        called.push({ name, args });
        if (name === "creative_get_flow_run_status") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { isError: true, content: [{ type: "text", text: "404 session not found" }] },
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
                          generation_id: "gen_fb_1",
                          status: "completed",
                          full_res_url: "https://storage.googleapis.com/el/fb_1.png",
                          mime_type: "image/png",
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
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const events = await provider.poll(["flow:fl_fb_1"], { kinds: new Map([["flow:fl_fb_1", "image"]]) });
    expect(events).toEqual([
      {
        kind: "image",
        taskId: "flow:fl_fb_1",
        imageId: "gen_fb_1",
        url: "https://storage.googleapis.com/el/fb_1.png",
        costUsd: null,
      },
    ]);
    expect(called).toEqual([
      { name: "creative_get_flow_run_status", args: { flow_id: "fl_fb_1" } },
      { name: "creative_get_generations", args: { flow_id: "fl_fb_1", generation_ids: [] } },
    ]);
  });

  it("Audit13 Task1: локальная ошибка pollOne (abortBatch=false) не вызывает onBackoff для всей группы и не прерывает остальные задачи", async () => {
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-local-err" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "creative_get_flow_run_status" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        const id = String(rpc.params?.arguments?.flow_run_id ?? "");
        if (id === "local_err_2") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "garbled" }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: id, status: "processing" }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const backoffs: number[] = [];
    const events = await provider.poll(["ok_1", "local_err_2", "ok_3"], { onBackoff: (ms) => backoffs.push(ms) });
    expect(events).toEqual([
      { kind: "processing", taskId: "ok_1" },
      { kind: "processing", taskId: "ok_3" },
    ]);
    expect(backoffs).toEqual([]);
  });

  it("Audit14A Task1: poll передаёт события в onEvent сразу по мере готовности и вызывает onTaskError с retryAfterMs при локальной ошибке", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => (releaseSlow = resolve));
    let slowStarted!: () => void;
    const slowStartedPromise = new Promise<void>((resolve) => (slowStarted = resolve));

    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-stream" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "creative_get_flow_run_status" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        const id = String(rpc.params?.arguments?.flow_run_id ?? "");
        if (id === "ready_1") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      flow_run_id: "ready_1",
                      status: "completed",
                      content_url: "https://storage.googleapis.com/el/ready_1.png",
                      content_mime_type: "image/png",
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === "err_2") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "garbled" }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (id === "slow_3") {
          slowStarted();
          await slowGate;
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ flow_run_id: "slow_3", status: "processing" }) }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      throw new Error(`unexpected ${rpc.method}`);
    };

    const provider = createElevenLabsMcpProvider(
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const streamed: Array<{ kind: string; taskId: string }> = [];
    const taskErrors: Array<{ taskId: string; retryAfterMs: number }> = [];
    const backoffs: number[] = [];

    const pollPromise = provider.poll(["ready_1", "err_2", "slow_3"], {
      onEvent: (ev) => {
        streamed.push({ kind: ev.kind, taskId: ev.taskId });
      },
      onTaskError: (taskId, retryAfterMs) => {
        taskErrors.push({ taskId, retryAfterMs });
      },
      onBackoff: (ms) => backoffs.push(ms),
    });

    try {
      // Как только начался запрос slow_3, ready_1 и err_2 уже должны были пройти через колбэки!
      await slowStartedPromise;
      expect(streamed).toEqual([{ kind: "image", taskId: "ready_1" }]);
      expect(taskErrors).toEqual([{ taskId: "err_2", retryAfterMs: 5_000 }]);
      expect(backoffs).toEqual([]);
    } finally {
      releaseSlow();
    }

    const events = await pollPromise;
    expect(streamed).toEqual([
      { kind: "image", taskId: "ready_1" },
      { kind: "processing", taskId: "slow_3" },
    ]);
    expect(events.map((e) => e.taskId)).toEqual(["ready_1", "slow_3"]);
  });

  it("Audit14A Task3 (astra#2): flow:<id> со статусом completed без URL и generation_ids выставляет needsGenerations и добирает результат через getGenerations", async () => {
    // 1. Юнит-проверка parseStatusToolResult
    const flowOnly = parseStatusToolResult(
      { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_done_no_url", status: "completed", credits_used: 300 }) }] },
      "flow:fl_done_no_url",
      "image",
    );
    expect(flowOnly.needsGenerations).toEqual({ flowId: "fl_done_no_url", generationIds: [] });
    expect(flowOnly.actualProviderCredits).toBe(300);

    // С явной сессией или обычным ID — без generation_ids в needsGenerations не идём
    const withSession = parseStatusToolResult(
      { content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_done_no_url", session_id: "sess_1", status: "completed" }) }] },
      "flow:fl_done_no_url:sess_1",
      "image",
    );
    expect(withSession.needsGenerations).toBeUndefined();
    expect(withSession.event?.kind).toBe("failed");

    const plainId = parseStatusToolResult(
      { content: [{ type: "text", text: JSON.stringify({ flow_run_id: "run_1", status: "completed" }) }] },
      "run_1",
      "image",
    );
    expect(plainId.needsGenerations).toBeUndefined();
    expect(plainId.event?.kind).toBe("failed");

    // 2. Сквозной pollOne через адаптер: status вернул completed без URL → адаптер вызывает creative_get_generations
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];
    const reportedCredits: Array<{ taskId: string; credits: number }> = [];
    const fetchStub: typeof fetch = async (_url, init) => {
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (rpc.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26" } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "s-flow-done" },
        });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "creative_get_flow_run_status",
                  inputSchema: { type: "object", properties: { flow_id: { type: "string" }, session_ids: { type: "array" } }, required: ["flow_id"] },
                },
                {
                  name: "creative_get_generations",
                  inputSchema: { type: "object", properties: { flow_id: { type: "string" }, generation_ids: { type: "array" } }, required: ["flow_id", "generation_ids"] },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (rpc.method === "tools/call") {
        const name = String(rpc.params?.name ?? "");
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        called.push({ name, args });
        if (name === "creative_get_flow_run_status") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ flow_id: "fl_done_no_url", status: "completed", credits_used: 300 }) }],
              },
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
                          generation_id: "gen_from_flow_1",
                          status: "completed",
                          full_res_url: "https://storage.googleapis.com/el/from_flow_1.png",
                          mime_type: "image/png",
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
      { mcpUrl: "http://127.0.0.1:19999/api/profiles/p1/mcp", gatewayToken: "adb_mcp_tok" },
      { fetch: fetchStub, submitGapMinMs: 0, submitGapMaxMs: 0, pollGapMinMs: 0, pollGapMaxMs: 0 },
    );

    const events = await provider.poll(["flow:fl_done_no_url"], {
      kinds: new Map([["flow:fl_done_no_url", "image"]]),
      onActualProviderCredits: (taskId, credits) => reportedCredits.push({ taskId, credits }),
    });
    expect(events).toEqual([
      {
        kind: "image",
        taskId: "flow:fl_done_no_url",
        imageId: "gen_from_flow_1",
        url: "https://storage.googleapis.com/el/from_flow_1.png",
        costUsd: null,
      },
    ]);
    expect(called).toEqual([
      { name: "creative_get_flow_run_status", args: { flow_id: "fl_done_no_url" } },
      { name: "creative_get_generations", args: { flow_id: "fl_done_no_url", generation_ids: [] } },
    ]);
    expect(reportedCredits).toEqual([{ taskId: "flow:fl_done_no_url", credits: 300 }]);
  });

  it("Audit14A Task3 (astra#3): parseSubmitToolResult принимает готовый JSON с content_url без ID как mcp-sync:<taskId>", () => {
    const task: ImageTask = {
      taskId: "g-sync:0:1",
      modelId: "gpt-image-2.5-flare",
      prompt: "кот",
      resolution: "1K",
      aspect: "1:1",
      count: 1,
      references: [],
    };
    const withStatus = parseSubmitToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "completed",
              content_url: "https://storage.googleapis.com/el/no_id_1.png",
              content_mime_type: "image/png",
              credits_used: 150,
            }),
          },
        ],
      },
      task,
    );
    expect(withStatus).toEqual({
      kind: "accepted",
      externalId: "mcp-sync:g-sync:0:1",
      immediateEvent: {
        kind: "image",
        taskId: "mcp-sync:g-sync:0:1",
        imageId: "mcp-sync:g-sync:0:1",
        url: "https://storage.googleapis.com/el/no_id_1.png",
        costUsd: null,
      },
      actualProviderCredits: 150,
    });

    const withoutStatus = parseSubmitToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              content_url: "https://storage.googleapis.com/el/no_id_2.png",
            }),
          },
        ],
      },
      task,
    );
    expect(withoutStatus).toEqual({
      kind: "accepted",
      externalId: "mcp-sync:g-sync:0:1",
      immediateEvent: {
        kind: "image",
        taskId: "mcp-sync:g-sync:0:1",
        imageId: "mcp-sync:g-sync:0:1",
        url: "https://storage.googleapis.com/el/no_id_2.png",
        costUsd: null,
      },
    });

    // Если передан fallbackFlowId, используем flow:<id> вместо mcp-sync
    const withFallbackFlow = parseSubmitToolResult(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "completed",
              content_url: "https://storage.googleapis.com/el/flow_sync.png",
              content_mime_type: "image/png",
            }),
          },
        ],
      },
      task,
      "fl_ready_1",
    );
    expect(withFallbackFlow).toEqual({
      kind: "accepted",
      externalId: "flow:fl_ready_1",
      immediateEvent: {
        kind: "image",
        taskId: "flow:fl_ready_1",
        imageId: "flow:fl_ready_1",
        url: "https://storage.googleapis.com/el/flow_sync.png",
        costUsd: null,
      },
    });
  });
});
