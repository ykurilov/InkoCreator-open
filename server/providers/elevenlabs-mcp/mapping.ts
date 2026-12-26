// Маппинг инструментов, аргументов и ответов ElevenLabs MCP.
import { randomUUID } from "node:crypto";
import { promptForModel } from "@shared/model-mentions";
import { ELEVENLABS_MCP_IMAGE_MODELS, ELEVENLABS_MCP_VIDEO_MODELS, VEO_REFERENCE_DURATION, type ElevenLabsImageModel, type ElevenLabsVideoModel } from "./models.ts";
import type { FailureCode, ImageTask, ProviderEvent, ReferenceInput, VideoTask } from "../types.ts";
import type { McpContentBlock, McpTool, McpToolCallResult } from "./mcp-client.ts";

export type ResolvedMcpTools = {
  generateImage: McpTool | null; generateVideo: McpTool | null; getStatus: McpTool | null; getGenerations: McpTool | null;
  uploadAsset: McpTool | null; createAssetUpload: McpTool | null; finalizeAssetUpload: McpTool | null;
  createFlow: McpTool | null; addFlowAssetNode: McpTool | null; addFlowNode: McpTool | null; connectFlowNodes: McpTool | null; runFlowNodes: McpTool | null;
};
export type ParsedFlowTaskId = { flowId: string; sessionId?: string };
export type BuiltToolArgs = { kind: "image" | "video"; args: Record<string, unknown> } | { kind: "unsupported"; message: string };
export type BuiltModelParameters<M> = { kind: "ok"; model: M; modelParameters: Record<string, unknown> } | { kind: "unsupported"; message: string };
export type ParsedSubmitResult =
  | { kind: "accepted"; externalId: string; immediateEvent?: ProviderEvent; actualProviderCredits?: number }
  | { kind: "rejected"; code: FailureCode; message: string; isSetupProblem?: boolean; adminDetail?: string }
  | { kind: "retry_later"; afterMs: number };
export type ParsedStatusResult = {
  event: ProviderEvent | null; actualProviderCredits?: number; rateLimitedMs?: number;
  isSetupProblem?: boolean; adminDetail?: string; needsGenerations?: { flowId?: string; generationIds: string[] };
};
export type ParsedCreateAssetUploadResult =
  | { ok: true; assetId: string; uploadUrl: string; maxFileSizeBytes?: number }
  | { ok: false; code: FailureCode; message: string; retryable: boolean; isSetupProblem: boolean; adminDetail: string; retryAfterMs?: number };
export type ParsedFlowStepResult =
  | { ok: true; id?: string }
  | { ok: false; kind: "retry_later"; afterMs: number }
  | { ok: false; kind: "rejected"; code: FailureCode; message: string; isSetupProblem: boolean; adminDetail: string };

const FORBIDDEN_CLIENT_TERMS = /(?<![\p{L}\p{N}_])(mcp|прокси|proxy|шлюз[ауеом]*|gateway|antidebot)(?![\p{L}\p{N}_])/iu;
const VIDEO_URL_EXT = /\.(?:mp4|webm|mov)$/i;
const NEUTRAL_SERVICE_DOWN = "Сервис временно недоступен, кредиты вернулись";
const NON_GEN_RE = /(status|list|delete|remove|upload|get_flow_run|get_generations|flow_node|create_flow|connect_flow|run_flow)/i;

const PROCESSING_STATUSES = new Set(["pending", "queued", "generating", "running", "processing", "in_progress", "started"]);
const FAILED_STATUSES = new Set(["failed", "error", "cancelled", "canceled", "rejected"]);
const COMPLETED_STATUSES = new Set(["completed", "succeeded", "success", "done", "ready", "finished"]);

const RESULT_URL_KEYS = ["full_res_url", "fullResUrl", "content_url", "image_url", "video_url", "output_url", "result_url", "download_url", "media_url", "url"];
const MIME_KEYS = ["content_mime_type", "mime_type", "mimeType", "content_type"];
const NESTED_RESULT_KEYS = ["generations", "outputs", "images", "videos", "results", "media", "artifacts", "sessions", "runs", "nodes"];
const STATUS_CONTAINER_KEYS = ["sessions", "runs", "results", "outputs", "nodes", "generations"];
const SESSION_CONTAINER_KEYS = new Set(["sessions", "runs", "results", "outputs"]);
const REASON_KEYS = ["failure_reason", "error", "code"];
const MSG_KEYS = ["error_message", "message", "detail"];
const TASK_ID_KEYS = ["flow_run_id", "run_id", "generation_id", "task_id", "id"];
const EMPTY_FLOW_RESULT_KEYS = ["generations", "sessions", "runs", "results", "outputs", "items", "images", "videos"];

const FAILURE_REASON_MAP: Record<string, FailureCode> = {
  moderated: "content_rejected", content_policy_violation: "content_rejected", safety_blocked: "content_rejected",
  timeout: "timeout", invalid_parameters: "invalid_request", validation_error: "invalid_request",
  charging_failed: "provider_no_funds", insufficient_credits: "provider_no_funds", paid_plan_required: "provider_no_funds",
  model_access_denied: "model_unavailable", model_unavailable: "model_unavailable",
  model_error: "provider_unavailable", internal_error: "provider_unavailable", dependency_failed: "provider_unavailable",
};
const ERROR_TEXT_RULES: [RegExp, FailureCode, boolean, number?][] = [
  [/rate.?limit|too many requests|\b429\b/, "provider_unavailable", false, 5_000],
  [/moderat|content.?policy|safety|nsfw|prohibited/, "content_rejected", false],
  [/insufficient.?credit|quota|balance|payment|paid.?plan|charging_failed/, "provider_no_funds", true],
  [/model_access_denied|model.?not.?found|unsupported.?model|access.?denied/, "model_unavailable", false],
  [/invalid.?param|validation|bad.?request/, "invalid_request", false],
  [/timeout|timed out/, "timeout", false],
  [/proxy|quarantin|oauth|mcp_not_connected|unauthorized|\b401\b/, "provider_unavailable", true],
];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const opt = <K extends string, V>(k: K, v: V | undefined): Partial<Record<K, V>> => (v !== undefined ? { [k]: v } as Partial<Record<K, V>> : {});
const schemaProperties = (tool: McpTool) => (isRecord(tool.inputSchema?.properties) ? tool.inputSchema.properties : null);
const hasParam = (props: Record<string, unknown> | null, keys: string[]) => (props ? keys.find((k) => k in props) ?? null : null);
const pickParam = (props: Record<string, unknown> | null, keys: string[]) => hasParam(props, keys) ?? keys[0]!;

export const formatFlowTaskId = (flowId: string, sessionId: string) => `flow:${flowId}:${sessionId}`;
export const formatFlowOnlyTaskId = (flowId: string) => `flow:${flowId}`;

export function parseFlowTaskId(taskId: string): ParsedFlowTaskId | null {
  if (!taskId.startsWith("flow:")) return null;
  const rest = taskId.slice(5), sep = rest.indexOf(":");
  if (sep < 0) {
    const flowId = rest.trim();
    return flowId ? { flowId } : null;
  }
  if (sep === 0) return null;
  const flowId = rest.slice(0, sep).trim(), sessionId = rest.slice(sep + 1).trim();
  return flowId && sessionId ? { flowId, sessionId } : null;
}

function isFlowEditorUrl(url: string): boolean {
  try { const u = new URL(url); return /(?:^|\.)elevenlabs\.io$/i.test(u.hostname) && /^\/app\/flows(?:\/|$)/i.test(u.pathname); }
  catch { return /\/app\/flows(?:\/|$)/i.test(url); }
}

function isVideoResult(mimeType: string, kind: "image" | "video" | undefined, url: string): boolean {
  const m = mimeType.trim().toLowerCase();
  if (m.startsWith("video/")) return true;
  if (m.startsWith("image/")) return false;
  if (kind) return kind === "video";
  try { return VIDEO_URL_EXT.test(new URL(url).pathname); } catch { return VIDEO_URL_EXT.test(url.split(/[?#]/, 1)[0] ?? ""); }
}

export const neutralClientMessage = (raw: string | undefined, fallback = NEUTRAL_SERVICE_DOWN): string => {
  const cleaned = (raw ?? "").trim();
  return !cleaned || FORBIDDEN_CLIENT_TERMS.test(cleaned) ? fallback : cleaned;
};

function findTool(tools: McpTool[], exact: string[], patterns: RegExp[], exclude?: RegExp): McpTool | null {
  for (const name of exact) {
    const found = tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (found) return found;
  }
  for (const re of patterns) {
    const found = tools.find((t) => re.test(t.name) && !exclude?.test(t.name));
    if (found) return found;
  }
  return null;
}

export function resolveMcpTools(tools: McpTool[]): ResolvedMcpTools {
  const find = (exact: string[], patterns: RegExp[], exclude?: RegExp) => findTool(tools, exact, patterns, exclude);
  const pair = (base: string, re: RegExp) => find([`creative_${base}`, base], [re]);
  return {
    generateImage: find(["creative_generate_image", "generate_image"], [/(^|_)generate_image$/i, /image.*generat|generat.*image/i], NON_GEN_RE),
    generateVideo: find(["creative_generate_video", "generate_video"], [/(^|_)generate_video$/i, /video.*generat|generat.*video/i], NON_GEN_RE),
    getStatus: find(["creative_get_flow_run_status", "get_flow_run_status", "creative_get_generation_status", "creative_get_status"], [/flow_run_status/i, /generation_status/i, /get_.*status/i, /_status$/i]),
    getGenerations: pair("get_generations", /get_generations$/i),
    uploadAsset: find(["creative_upload_asset", "upload_asset", "upload_media", "creative_upload_media"], [/upload.*(asset|media|file|image)/i], /(create_asset_upload|finalize_asset_upload)/i),
    createAssetUpload: pair("create_asset_upload", /create_asset_upload$/i),
    finalizeAssetUpload: pair("finalize_asset_upload", /finalize_asset_upload$/i),
    createFlow: pair("create_flow", /(^|_)create_flow$/i),
    addFlowAssetNode: pair("add_flow_asset_node", /add_flow_asset_node$/i),
    addFlowNode: pair("add_flow_node", /add_flow_node$/i),
    connectFlowNodes: pair("connect_flow_nodes", /connect_flow_nodes$/i),
    runFlowNodes: pair("run_flow_nodes", /run_flow_nodes$/i),
  };
}

export const hasLiveAssetUpload = (t: ResolvedMcpTools) => Boolean(t.createAssetUpload && t.finalizeAssetUpload);
export const hasLiveFlowProtocol = (t: ResolvedMcpTools) => Boolean(t.createFlow && t.addFlowAssetNode && t.addFlowNode && t.connectFlowNodes && t.runFlowNodes);
export const hasModelParameters = (tool: McpTool) => hasParam(schemaProperties(tool), ["model_parameters"]) !== null;
export const taskHasReferencesOrFrames = (task: ImageTask | VideoTask) =>
  task.references.length > 0 || (task.kind === "video" && (task.frames.length > 0 || (task.videoReferences?.length ?? 0) > 0 || (task.audioReferences?.length ?? 0) > 0));
export const imageReferencePortOf = (model: ElevenLabsImageModel) => model.imagePort ?? "images";
export const videoReferencePortsOf = (model: ElevenLabsVideoModel) => ({
  startFrame: "start_frame" as const, endFrame: "end_frame" as const,
  image: model.imagePort ?? "reference_images", video: model.videoPort ?? "reference_videos", audio: model.audioPort ?? "reference_audios",
});

export function expectsStringReference(tool: McpTool, paramName: string): boolean {
  const field = schemaProperties(tool)?.[paramName];
  return isRecord(field) && (field.type === "string" || (field.type === "array" && isRecord(field.items) && field.items.type === "string"));
}

export function expectsUploadedAsset(tool: McpTool, paramName: string): boolean {
  const field = schemaProperties(tool)?.[paramName];
  if (!isRecord(field)) return false;
  if (/asset_id|asset id/i.test(String(field.description ?? ""))) return true;
  if (field.type === "array" && isRecord(field.items)) {
    if (/asset_id|asset id/i.test(String(field.items.description ?? ""))) return true;
    if (isRecord(field.items.properties) && "asset_id" in field.items.properties && !("content_base64" in field.items.properties)) return true;
  }
  return false;
}

type Inline = { type: "inline_base64"; content_base64: string; mime_type: string };

export function inlineOf(dataUri: string): Inline {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(dataUri);
  if (!match) throw new Error("картинка-вход не в виде data URI");
  return { type: "inline_base64", content_base64: match[2]!, mime_type: match[1]! };
}

function formatImageRef(ref: ReferenceInput, tool: McpTool, paramName: string, uploadedRefs?: Map<string, string>, role?: "subject"): unknown {
  const uploaded = uploadedRefs?.get(ref.dataUri);
  if (expectsStringReference(tool, paramName)) return uploaded ?? ref.url ?? ref.dataUri;
  const val = uploaded ? (/^https?:\/\//i.test(uploaded) ? { type: "url", url: uploaded } : { type: "asset", asset_id: uploaded })
    : ref.url ? { type: "url", url: ref.url } : inlineOf(ref.dataUri);
  return role ? { image: val, role } : val;
}

const formatAssetIds = (items: { mediaId: string }[], tool: McpTool, key: string) =>
  expectsStringReference(tool, key) ? items.map((x) => x.mediaId) : items.map((x) => ({ type: "asset", asset_id: x.mediaId }));

function initToolArgs(props: Record<string, unknown> | null, elModel: string, prompt: string, modelParameters: Record<string, unknown>) {
  const modelParamsKey = hasParam(props, ["model_parameters"]);
  const args: Record<string, unknown> = {
    [pickParam(props, ["model_id", "model"])]: elModel,
    [pickParam(props, ["prompt", "text"])]: prompt,
  };
  if (modelParamsKey) {
    args[modelParamsKey] = modelParameters;
    const countKey = hasParam(props, ["generations_count"]);
    if (countKey) args[countKey] = 1;
  }
  return { args, modelParamsKey };
}

export function buildImageModelParameters(task: ImageTask): BuiltModelParameters<ElevenLabsImageModel> {
  const model = ELEVENLABS_MCP_IMAGE_MODELS[task.modelId];
  if (!model) return { kind: "unsupported", message: `Модели ${task.modelId} нет у ElevenLabs` };
  const modelParameters: Record<string, unknown> = { aspect_ratio: task.aspect ?? "auto" };
  if (model.resolutions) modelParameters.resolution = model.resolutions.includes(task.resolution) ? task.resolution : model.resolutions[0];
  if (model.qualities && task.quality && model.qualities.includes(task.quality)) modelParameters.quality = task.quality;
  if (model.background && task.background) modelParameters.background = task.background === "transparent" ? "transparent" : "opaque";
  return { kind: "ok", model, modelParameters };
}

export function promptForMcpTask(task: ImageTask | VideoTask): string {
  if (task.kind === "video") {
    return promptForModel(task.modelId, task.prompt, {
      frames: task.frames.length,
      images: task.references.length,
      videos: task.videoReferences?.length ?? 0,
      audios: task.audioReferences?.length ?? 0,
    });
  }
  return promptForModel(task.modelId, task.prompt, { frames: 0, images: task.references.length, videos: 0 });
}

export function buildImageToolArgs(task: ImageTask, tool: McpTool, uploadedRefs?: Map<string, string>): BuiltToolArgs {
  const built = buildImageModelParameters(task);
  if (built.kind === "unsupported") return built;
  const { model, modelParameters } = built, props = schemaProperties(tool);
  const { args, modelParamsKey } = initToolArgs(props, model.elModel, promptForMcpTask(task), modelParameters);
  if (!modelParamsKey) {
    args[pickParam(props, ["aspect_ratio", "aspectRatio", "aspect"])] = modelParameters.aspect_ratio;
    if (modelParameters.resolution !== undefined) args[pickParam(props, ["resolution", "size"])] = modelParameters.resolution;
    if (modelParameters.quality !== undefined) args[pickParam(props, ["quality"])] = modelParameters.quality;
    if (model.background) args[pickParam(props, ["background"])] = task.background === "transparent" ? "transparent" : "opaque";
  }
  if (task.references.length > 0) {
    const keys = ["images", "reference_images", "input_images", "references"];
    const refParam = modelParamsKey ? hasParam(props, keys) : pickParam(props, keys);
    if (!refParam) return { kind: "unsupported", message: "Передача референсов временно недоступна" };
    args[refParam] = task.references.map((r) => formatImageRef(r, tool, refParam, uploadedRefs));
  }
  return { kind: "image", args };
}

function resolutionFromSize(task: VideoTask, table: Record<string, string>): string | undefined {
  if (!task.size || !("resolution" in task.size)) return undefined;
  const wanted = task.size.resolution.toLowerCase();
  return Object.values(table).find((v) => v.toLowerCase() === wanted);
}

export function buildVideoModelParameters(task: VideoTask): BuiltModelParameters<ElevenLabsVideoModel> {
  const model = ELEVENLABS_MCP_VIDEO_MODELS[task.modelId];
  if (!model) return { kind: "unsupported", message: `Модели ${task.modelId} нет у ElevenLabs` };
  if (model.references.form === "veo-subject" && task.references.length > 0 && task.duration !== VEO_REFERENCE_DURATION) {
    return { kind: "unsupported", message: `С референсами Veo делает только ролик на ${VEO_REFERENCE_DURATION} секунд` };
  }
  const resolution = model.noResolutionParam ? undefined : (model.resolutions[task.resolution ?? ""] ?? resolutionFromSize(task, model.resolutions));
  const hasFrame = task.frames.some((f) => f.slot === "first" || f.slot === "last");
  const modelParameters: Record<string, unknown> = {};
  if (!model.noAspectParam) {
    if (model.references.form === "plain" && hasFrame && model.autoAspect) modelParameters.aspect_ratio = "auto";
    else if (task.aspect) modelParameters.aspect_ratio = task.aspect;
  }
  if (resolution) modelParameters.resolution = resolution;
  modelParameters.duration_secs = task.duration;
  if (task.sound !== undefined && model.audioParam) modelParameters[model.audioParam] = task.sound;
  return { kind: "ok", model, modelParameters };
}

export function buildVideoToolArgs(task: VideoTask, tool: McpTool, uploadedRefs?: Map<string, string>): BuiltToolArgs {
  const built = buildVideoModelParameters(task);
  if (built.kind === "unsupported") return built;
  const { model, modelParameters } = built, props = schemaProperties(tool);
  const { args, modelParamsKey } = initToolArgs(props, model.elModel, promptForMcpTask(task), modelParameters);
  if (!modelParamsKey) {
    if (modelParameters.aspect_ratio !== undefined) args[pickParam(props, ["aspect_ratio", "aspectRatio", "aspect"])] = modelParameters.aspect_ratio;
    if (modelParameters.resolution !== undefined) args[pickParam(props, ["resolution"])] = modelParameters.resolution;
    args[pickParam(props, ["duration_secs", "duration_seconds", "duration"])] = task.duration;
    if (task.sound !== undefined && model.audioParam) {
      args[pickParam(props, [model.audioParam, "generate_audio", "with_audio", "audio", "sound"])] = task.sound;
    }
  }
  const attach = (candidates: string[], make: (k: string) => unknown) => {
    const key = modelParamsKey ? hasParam(props, candidates) : pickParam(props, candidates);
    if (!key) return false;
    args[key] = make(key);
    return true;
  };
  const unsupported = { kind: "unsupported" as const, message: "Передача кадров и референсов временно недоступна" };
  const first = task.frames.find((f) => f.slot === "first"), last = task.frames.find((f) => f.slot === "last");
  if (first && !attach(["start_frame", "first_frame", "start_image", "image"], (k) => formatImageRef(first, tool, k, uploadedRefs))) return unsupported;
  if (last && !attach(["end_frame", "last_frame", "end_image"], (k) => formatImageRef(last, tool, k, uploadedRefs))) return unsupported;
  if (task.references.length > 0) {
    const role = model.references.form === "veo-subject" ? "subject" : undefined;
    if (!attach(["images", "reference_images", "references"], (k) => task.references.map((r) => formatImageRef(r, tool, k, uploadedRefs, role)))) return unsupported;
  }
  if (task.videoReferences?.length && !attach(["videos", "video_references"], (k) => formatAssetIds(task.videoReferences!, tool, k))) return unsupported;
  if (task.audioReferences?.length && !attach(["audios", "audio_references"], (k) => formatAssetIds(task.audioReferences!, tool, k))) return unsupported;
  return { kind: "video", args };
}

export function buildStatusToolArgs(taskId: string, tool: McpTool, kind?: "image" | "video"): Record<string, unknown> {
  const props = schemaProperties(tool), flowRef = parseFlowTaskId(taskId);
  if (flowRef) {
    const flowIdKey = hasParam(props, ["flow_id", "flowId"]), sessionIdsKey = hasParam(props, ["session_ids", "sessionIds"]);
    if (flowIdKey && flowRef.sessionId && sessionIdsKey) return { [flowIdKey]: flowRef.flowId, [sessionIdsKey]: [flowRef.sessionId] };
    if (flowIdKey && !flowRef.sessionId) return { [flowIdKey]: flowRef.flowId };
  }
  const args: Record<string, unknown> = { [pickParam(props, TASK_ID_KEYS)]: taskId };
  const kindKey = kind ? hasParam(props, ["kind", "media_type", "type"]) : null;
  if (kindKey) args[kindKey] = kind;
  return args;
}

export function buildGenerationsToolArgs(flowId: string | undefined, generationIds: string[], tool: McpTool): Record<string, unknown> {
  const props = schemaProperties(tool);
  const args: Record<string, unknown> = flowId ? { [hasParam(props, ["flow_id", "flowId"]) ?? "flow_id"]: flowId } : {};
  const genIdsKey = hasParam(props, ["generation_ids", "generationIds", "ids"]);
  if (generationIds.length === 0) {
    const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
    const requiredGenIdsKey =
      (genIdsKey && required.includes(genIdsKey) ? genIdsKey : null) ??
      ["generation_ids", "generationIds", "ids"].find((k) => required.includes(k)) ??
      null;
    if (requiredGenIdsKey) args[requiredGenIdsKey] = [];
    return args;
  }
  if (genIdsKey) args[genIdsKey] = generationIds;
  else {
    const singleKey = hasParam(props, ["generation_id", "generationId", "id"]);
    args[singleKey ?? "generation_ids"] = singleKey ? generationIds[0] : generationIds;
  }
  return args;
}

export function parseDataUriForUpload(dataUri: string): { mimeType: string; bytes: Buffer; ext: string; base64: string } {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(dataUri);
  if (!match) throw new Error("файл не в виде data URI");
  const mimeType = match[1]!.trim(), base64 = match[2]!;
  const ext = (mimeType.split("/")[1]?.split("+")[0] ?? "bin").replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  return { mimeType, bytes: Buffer.from(base64, "base64"), ext, base64 };
}

const uniqueAssetName = (ext: string) => `asset-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;

export function buildCreateAssetUploadArgs(dataUri: string, tool?: McpTool): { args: Record<string, unknown>; mimeType: string; bytes: Buffer } {
  const { mimeType, bytes, ext } = parseDataUriForUpload(dataUri);
  const props = tool ? schemaProperties(tool) : null;
  return {
    args: {
      [pickParam(props, ["name", "filename"])]: uniqueAssetName(ext),
      [pickParam(props, ["mime_type", "mimeType", "content_type"])]: mimeType,
      [pickParam(props, ["file_size", "fileSize", "size_bytes", "size"])]: bytes.byteLength,
    },
    mimeType, bytes,
  };
}

export const buildFinalizeAssetUploadArgs = (assetId: string, tool?: McpTool): Record<string, unknown> => ({
  [pickParam(tool ? schemaProperties(tool) : null, ["asset_id", "assetId", "id"])]: assetId,
});

export function buildUploadToolArgs(dataUri: string, tool: McpTool): Record<string, unknown> {
  const { mimeType, ext, base64 } = parseDataUriForUpload(dataUri), props = schemaProperties(tool);
  const dataUriKey = hasParam(props, ["data_uri", "dataUri", "file_data_uri"]);
  if (dataUriKey) return { [dataUriKey]: dataUri };
  const args: Record<string, unknown> = {
    [pickParam(props, ["content_base64", "data", "base64", "content"])]: base64,
    [pickParam(props, ["mime_type", "mimeType", "content_type"])]: mimeType,
  };
  const nameKey = hasParam(props, ["name", "filename"]);
  if (nameKey) args[nameKey] = uniqueAssetName(ext);
  return args;
}

const firstString = (obj: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) if (typeof obj[k] === "string" && obj[k].trim()) return obj[k].trim();
  return undefined;
};
const firstPositiveNumber = (obj: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) { const v = obj[k]; if (typeof v === "number" && Number.isFinite(v) && v > 0) return v; }
  return undefined;
};
const isMediaUrl = (s: string): boolean => (/^https?:\/\//i.test(s) || /^data:/i.test(s)) && !isFlowEditorUrl(s);
const firstMediaUrl = (obj: Record<string, unknown>) => {
  for (const k of RESULT_URL_KEYS) { const v = obj[k]; if (typeof v === "string" && isMediaUrl(v.trim())) return v.trim(); }
  return undefined;
};
const firstStringFromAny = (records: Record<string, unknown>[], keys: string[]) => {
  for (const rec of records) { const v = firstString(rec, keys); if (v !== undefined) return v; }
  return undefined;
};

function extractFlowTaskId(data: Record<string, unknown> | null, fallbackFlowId?: string): string | undefined {
  if (!data) return undefined;
  const flowId = firstString(data, ["flow_id", "flowId"]) ?? fallbackFlowId;
  if (!flowId) return undefined;
  const rawSessions = data.session_ids ?? data.sessionIds;
  if (Array.isArray(rawSessions)) {
    const first = rawSessions.find((x): x is string => typeof x === "string" && x.trim().length > 0);
    if (first) return formatFlowTaskId(flowId, first.trim());
  }
  const single = firstString(data, ["session_id", "sessionId"]);
  return single ? formatFlowTaskId(flowId, single) : undefined;
}

function statusSubjects(data: Record<string, unknown> | null, sessionId?: string): Record<string, unknown>[] {
  if (!data) return [];
  const collectAll = (roots: Record<string, unknown>[]) => {
    const list: Record<string, unknown>[] = [], seen = new Set<Record<string, unknown>>();
    const push = (e: unknown) => { if (isRecord(e) && !seen.has(e)) { seen.add(e); list.push(e); } };
    roots.forEach(push);
    for (let i = 0; i < list.length && i < 64; i++) {
      const parent = list[i]!;
      for (const key of STATUS_CONTAINER_KEYS) {
        const val = parent[key];
        if (Array.isArray(val)) val.forEach(push);
        else if (isRecord(val)) Object.values(val).forEach(push);
      }
    }
    return list;
  };
  if (sessionId) {
    const matched: Record<string, unknown>[] = [];
    let hasForeignSessions = false;
    const dataMatchesSelf = data.session_id === sessionId || data.sessionId === sessionId;
    for (const key of STATUS_CONTAINER_KEYS) {
      const val = data[key];
      const isSessionContainer = SESSION_CONTAINER_KEYS.has(key);
      if (Array.isArray(val)) {
        const hit = val.find((it) => isRecord(it) && (it.session_id === sessionId || it.sessionId === sessionId || it.id === sessionId));
        if (isRecord(hit)) matched.push(hit);
        else if (
          isSessionContainer &&
          !dataMatchesSelf &&
          val.some(
            (it) =>
              isRecord(it) &&
              ((typeof it.session_id === "string" && it.session_id.trim() !== "") ||
                (typeof it.sessionId === "string" && it.sessionId.trim() !== "") ||
                (typeof it.id === "string" && it.id.trim() !== "")),
          )
        ) {
          hasForeignSessions = true;
        }
      } else if (isRecord(val)) {
        if (isRecord(val[sessionId])) matched.push(val[sessionId] as Record<string, unknown>);
        else if (isSessionContainer && !dataMatchesSelf && Object.values(val).some(isRecord)) hasForeignSessions = true;
      }
    }
    if (matched.length > 0) return [...collectAll(matched), data];
    if (hasForeignSessions) return [];
  }
  return collectAll([data]);
}

function extractGenerationIds(data: Record<string, unknown> | null, sessionId?: string): string[] {
  const ids: string[] = [], seen = new Set<string>();
  const add = (v: unknown) => { if (typeof v === "string" && v.trim() && !seen.has(v.trim())) { seen.add(v.trim()); ids.push(v.trim()); } };
  for (const rec of statusSubjects(data, sessionId)) {
    for (const k of ["generation_ids", "generationIds"]) if (Array.isArray(rec[k])) (rec[k] as unknown[]).forEach(add);
    add(rec.generation_id); add(rec.generationId);
    if (Array.isArray(rec.generations)) {
      for (const item of rec.generations) add(typeof item === "string" ? item : isRecord(item) ? item.generation_id ?? item.generationId ?? item.id : undefined);
    }
  }
  return ids;
}

function extractPayloadData(result: McpToolCallResult) {
  let data: Record<string, unknown> | null = isRecord(result.structuredContent) ? result.structuredContent : null;
  const textParts: string[] = [];
  let inlineMedia: { dataUri: string; mimeType: string } | null = null;
  let resourceUrl: { url: string; mimeType?: string } | null = null;

  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      const t = block.text.trim();
      if (!data && ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) {
        try { const p: unknown = JSON.parse(t); data = isRecord(p) ? p : Array.isArray(p) ? { results: p } : null; } catch {}
      }
    } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      inlineMedia ??= { dataUri: `data:${block.mimeType};base64,${block.data}`, mimeType: block.mimeType };
    } else if (block.type === "resource" && isRecord(block.resource)) {
      const res = block.resource, mime = typeof res.mimeType === "string" && res.mimeType.trim() ? res.mimeType.trim() : undefined;
      if (typeof res.blob === "string" && !inlineMedia) {
        const blobMime = mime ?? "application/octet-stream";
        inlineMedia = { dataUri: `data:${blobMime};base64,${res.blob}`, mimeType: blobMime };
      } else if (typeof res.uri === "string" && /^https:\/\//i.test(res.uri) && !isFlowEditorUrl(res.uri) && !resourceUrl) {
        resourceUrl = { url: res.uri, ...opt("mimeType", mime) };
      }
    } else if (block.type === "resource_link" && typeof block.uri === "string" && /^https:\/\//i.test(block.uri) && !isFlowEditorUrl(block.uri)) {
      resourceUrl ??= { url: block.uri, ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}) };
    }
  }
  return { data, text: textParts.join("\n").trim(), inlineMedia, resourceUrl };
}

function extractResultUrl(data: Record<string, unknown> | null, depth = 0): { url?: string; mimeType?: string } {
  if (!data) return {};
  const url = firstMediaUrl(data);
  let mimeType = firstString(data, MIME_KEYS);
  if (url || depth >= 2) return { url, mimeType };
  for (const key of NESTED_RESULT_KEYS) {
    const val = data[key], items = Array.isArray(val) ? val : isRecord(val) ? [val] : [];
    for (const item of items) {
      if (typeof item === "string" && isMediaUrl(item.trim())) return { url: item.trim(), mimeType };
      if (isRecord(item)) {
        const nested = extractResultUrl(item, depth + 1);
        mimeType ??= nested.mimeType;
        if (nested.url) return { url: nested.url, mimeType };
      }
    }
  }
  return { mimeType };
}

function extractProviderCredits(data: Record<string, unknown> | null, sessionId?: string): number | undefined {
  for (const rec of statusSubjects(data, sessionId)) {
    const direct = firstPositiveNumber(rec, ["actual_provider_credits", "credits_used", "credit_cost", "cost_credits", "credits", "character_cost"]);
    if (direct !== undefined) return direct;
    for (const k of ["usage", "billing", "cost"]) {
      if (isRecord(rec[k])) {
        const v = firstPositiveNumber(rec[k] as Record<string, unknown>, ["credits_used", "credits", "credit_cost", "cost_credits"]);
        if (v !== undefined) return v;
      }
    }
  }
  return undefined;
}

function classifyToolError(records: Record<string, unknown>[], fallbackMsg: string) {
  const reason = firstStringFromAny(records, REASON_KEYS) ?? "";
  const rawMsg = firstStringFromAny(records, MSG_KEYS) ?? fallbackMsg;
  const mapped = reason ? FAILURE_REASON_MAP[reason.toLowerCase()] : undefined;
  if (mapped) return { rawMsg, reason, code: mapped, isSetupProblem: mapped === "provider_no_funds" || mapped === "provider_misconfigured" };
  const combined = `${reason} ${rawMsg}`.toLowerCase();
  for (const [re, code, isSetupProblem, retryAfterMs] of ERROR_TEXT_RULES) {
    if (re.test(combined)) return { rawMsg, reason, code, isSetupProblem, ...opt("retryAfterMs", retryAfterMs) };
  }
  return { rawMsg, reason, code: "provider_unavailable" as FailureCode, isSetupProblem: false };
}

const rejectPayload = (err: ReturnType<typeof classifyToolError>, fallback?: string) => ({
  code: err.code,
  message: err.isSetupProblem ? NEUTRAL_SERVICE_DOWN : neutralClientMessage(err.rawMsg, fallback),
  isSetupProblem: err.isSetupProblem,
  adminDetail: err.rawMsg,
});

const mediaEventOf = (taskId: string, mediaId: string, url: string, mimeType: string, kind: "image" | "video" | undefined, costUsd: number | null): ProviderEvent =>
  isVideoResult(mimeType, kind, url)
    ? { kind: "video", taskId, videoId: mediaId, url, costUsd }
    : { kind: "image", taskId, imageId: mediaId, url, costUsd };

function hasExplicitEmptyFlowList(data: Record<string, unknown> | null): boolean {
  if (!data) return false;
  let foundCollection = false;
  for (const key of EMPTY_FLOW_RESULT_KEYS) {
    if (!(key in data)) continue;
    const val = data[key];
    if (Array.isArray(val)) {
      if (val.length > 0) return false;
      foundCollection = true;
    } else if (isRecord(val)) {
      if (Object.keys(val).length > 0) return false;
      foundCollection = true;
    } else if (val !== null && val !== undefined) {
      return false;
    }
  }
  return foundCollection;
}

export function parseSubmitToolResult(result: McpToolCallResult, task: ImageTask | VideoTask, fallbackFlowId?: string): ParsedSubmitResult {
  const { data, text, inlineMedia, resourceUrl } = extractPayloadData(result), recs = data ? [data] : [];
  if (result.isError) {
    const err = classifyToolError(recs, text || "Генерация не удалась");
    return err.retryAfterMs !== undefined ? { kind: "retry_later", afterMs: err.retryAfterMs } : { kind: "rejected", ...rejectPayload(err) };
  }
  const credits = extractProviderCredits(data);
  const status = (data && firstString(data, ["status", "state"]))?.toLowerCase();
  if (status && FAILED_STATUSES.has(status)) {
    const reason = (data && firstString(data, REASON_KEYS)) ?? "";
    return { kind: "rejected", ...rejectPayload(classifyToolError(recs, reason || "Генерация не удалась")) };
  }
  const extracted = extractResultUrl(data);
  const readyUrl = extracted.url ?? resourceUrl?.url ?? inlineMedia?.dataUri;
  const mimeType = extracted.mimeType ?? resourceUrl?.mimeType ?? inlineMedia?.mimeType ?? "";
  const isReady = Boolean(readyUrl && (status === undefined || COMPLETED_STATUSES.has(status)));
  const externalId =
    extractFlowTaskId(data, fallbackFlowId) ??
    (data ? firstString(data, TASK_ID_KEYS) : undefined) ??
    (fallbackFlowId ? formatFlowOnlyTaskId(fallbackFlowId) : undefined) ??
    (isReady || inlineMedia || resourceUrl ? `mcp-sync:${task.taskId}` : "");
  if (isReady && externalId) {
    return { kind: "accepted", externalId, immediateEvent: mediaEventOf(externalId, externalId, readyUrl!, mimeType, task.kind === "video" ? "video" : "image", null), ...opt("actualProviderCredits", credits) };
  }
  if (!externalId) throw new Error("Поставщик принял задачу без идентификатора");
  return { kind: "accepted", externalId, ...opt("actualProviderCredits", credits) };
}

function parsePollPayload(
  result: McpToolCallResult, taskId: string, kind: "image" | "video" | undefined, mode: "status" | "generations", fallbackCredits?: number,
): ParsedStatusResult {
  const { data, text, inlineMedia, resourceUrl } = extractPayloadData(result);
  const parsedFlow = parseFlowTaskId(taskId);
  const isFlowOnly = Boolean(parsedFlow && !parsedFlow.sessionId);
  if (result.isError) {
    const err = classifyToolError(data ? [data] : [], text);
    if ((mode === "status" || isFlowOnly) && /not.?found|\b404\b/i.test(`${err.reason} ${err.rawMsg}`)) return { event: { kind: "unknown_task", taskId } };
    if (err.retryAfterMs !== undefined) return { event: null, rateLimitedMs: err.retryAfterMs };
    return { event: null, isSetupProblem: err.isSetupProblem, adminDetail: err.rawMsg };
  }
  const flowRef = mode === "status" ? parsedFlow : null;
  const subjects = statusSubjects(data, flowRef?.sessionId);
  if (flowRef?.sessionId && data && subjects.length === 0) return { event: null };
  const matchedSession = Boolean(flowRef?.sessionId && subjects.length > 0 && subjects[0] !== data);
  const credits = extractProviderCredits(data, flowRef?.sessionId) ?? fallbackCredits;
  const id = mode === "generations" || flowRef ? taskId : (data && firstString(data, TASK_ID_KEYS)) ?? taskId;
  const status = firstStringFromAny(subjects, ["status", "state"])?.toLowerCase();
  const creditOpt = opt("actualProviderCredits", credits);

  if (mode === "status" && status && PROCESSING_STATUSES.has(status)) return { event: { kind: "processing", taskId: id }, ...creditOpt };
  if (status && FAILED_STATUSES.has(status)) {
    const err = classifyToolError(subjects, (firstStringFromAny(subjects, REASON_KEYS) ?? "") || "Генерация не удалась");
    const rej = rejectPayload(err);
    return { event: { kind: "failed", taskId: id, code: rej.code, message: rej.message }, isSetupProblem: rej.isSetupProblem, adminDetail: rej.adminDetail, ...creditOpt };
  }
  const extracted = matchedSession ? extractResultUrl(subjects[0]!) : extractResultUrl(data);
  const topUrl = matchedSession && !extracted.url && data ? firstMediaUrl(data) : undefined;
  const readyUrl = extracted.url ?? topUrl ?? resourceUrl?.url ?? inlineMedia?.dataUri;
  const mimeType = extracted.mimeType ?? resourceUrl?.mimeType ?? inlineMedia?.mimeType ?? "";
  const generationIds = extractGenerationIds(data, flowRef?.sessionId);
  if (readyUrl) {
    const mediaId = mode === "generations" ? (generationIds[0] ?? taskId) : (flowRef && generationIds[0] ? generationIds[0] : id);
    return { event: mediaEventOf(id, mediaId, readyUrl, mimeType, kind, null), ...creditOpt };
  }
  if (mode === "generations" && status && PROCESSING_STATUSES.has(status)) return { event: { kind: "processing", taskId }, ...creditOpt };
  if (status && COMPLETED_STATUSES.has(status)) {
    const flowId = mode === "status" ? (flowRef?.flowId ?? firstStringFromAny(subjects, ["flow_id", "flowId"])) : undefined;
    const needsGenerations =
      mode === "status" && generationIds.length > 0
        ? { ...opt("flowId", flowId), generationIds }
        : mode === "status" && flowRef && !flowRef.sessionId
          ? { flowId: flowRef.flowId, generationIds: [] }
          : undefined;
    return {
      event: { kind: "failed", taskId: id, code: "unknown", message: "Сервис не вернул ссылку на результат" },
      ...(needsGenerations ? { needsGenerations } : {}),
      ...creditOpt,
    };
  }
  if (isFlowOnly && !status && generationIds.length === 0 && hasExplicitEmptyFlowList(data)) {
    return { event: { kind: "unknown_task", taskId }, ...creditOpt };
  }
  return { event: null };
}

export const parseStatusToolResult = (result: McpToolCallResult, taskId: string, kind?: "image" | "video") =>
  parsePollPayload(result, taskId, kind, "status");
export const parseGenerationsToolResult = (result: McpToolCallResult, taskId: string, kind?: "image" | "video", fallbackCredits?: number) =>
  parsePollPayload(result, taskId, kind, "generations", fallbackCredits);

export function parseUploadToolResult(result: McpToolCallResult): string | null {
  if (result.isError) return null;
  const { data } = extractPayloadData(result);
  return data ? firstString(data, ["asset_id", "media_id", "file_id", "id", "url"]) ?? null : null;
}

export function parseCreateAssetUploadResult(result: McpToolCallResult): ParsedCreateAssetUploadResult {
  const { data, text } = extractPayloadData(result);
  if (result.isError) {
    const err = classifyToolError(data ? [data] : [], text || "Не удалось подготовить загрузку файла");
    const nonRetryable = err.isSetupProblem || err.code === "invalid_request" || err.code === "content_rejected" || err.code === "reference_rejected";
    return {
      ok: false,
      ...rejectPayload(err, "Не удалось загрузить файл-референс"),
      code: err.code === "invalid_request" ? "reference_rejected" : err.code,
      retryable: !nonRetryable,
      ...opt("retryAfterMs", err.retryAfterMs),
    };
  }
  const assetId = data ? firstString(data, ["asset_id", "assetId", "id"]) : undefined;
  const uploadUrl = data ? firstString(data, ["upload_url", "uploadUrl", "signed_url", "url"]) : undefined;
  const maxFileSizeBytes = data ? firstPositiveNumber(data, ["max_file_size_bytes", "maxFileSizeBytes"]) : undefined;
  if (!assetId || !uploadUrl) {
    return { ok: false, code: "provider_unavailable", message: "Не удалось загрузить файл-референс", retryable: true, isSetupProblem: false, adminDetail: `creative_create_asset_upload не вернул asset_id/upload_url: ${text.slice(0, 200)}` };
  }
  return { ok: true, assetId, uploadUrl, ...opt("maxFileSizeBytes", maxFileSizeBytes) };
}

export function parseFlowStepResult(result: McpToolCallResult, idKeys: string[], fallbackError: string): ParsedFlowStepResult {
  const { data, text } = extractPayloadData(result);
  if (result.isError) {
    const err = classifyToolError(data ? [data] : [], text || fallbackError);
    return err.retryAfterMs !== undefined ? { ok: false, kind: "retry_later", afterMs: err.retryAfterMs } : { ok: false, kind: "rejected", ...rejectPayload(err, fallbackError) };
  }
  if (!idKeys.length) return { ok: true };
  const id = data ? firstString(data, idKeys) : undefined;
  if (!id) return { ok: false, kind: "rejected", code: "provider_unavailable", message: NEUTRAL_SERVICE_DOWN, isSetupProblem: false, adminDetail: `${fallbackError}: в ответе нет поля ${idKeys[0]} (${text.slice(0, 200)})` };
  return { ok: true, id };
}

export type { McpContentBlock };
