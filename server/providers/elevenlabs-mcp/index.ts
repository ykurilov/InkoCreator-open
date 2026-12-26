// Провайдер ElevenLabs через MCP-шлюз Antidebot (PacingQueue, db-coordinator, flow-протокол).
import { logError } from "../../error-log/index.ts";
import { createLimiter } from "../../files/limiter.ts";
import { TransientFetchError } from "../patience.ts";
import {
  MediaUploadError, ProviderPollError,
  type FetchedResultStream, type GenerationProvider, type GenerationTask, type ImageTask,
  type PollOptions, type ProviderEvent, type SubmitOptions, type SubmitOutcome, type TaskKeyInput, type VideoTask,
} from "../types.ts";
import type { McpCrossProcessCoordinator, McpSlotLease } from "./db-coordinator.ts";
import {
  buildCreateAssetUploadArgs, buildFinalizeAssetUploadArgs, buildGenerationsToolArgs, buildImageModelParameters,
  buildImageToolArgs, buildStatusToolArgs, buildUploadToolArgs, buildVideoModelParameters, buildVideoToolArgs,
  expectsUploadedAsset, formatFlowOnlyTaskId, hasLiveAssetUpload, hasLiveFlowProtocol, hasModelParameters, imageReferencePortOf,
  neutralClientMessage, parseCreateAssetUploadResult, parseFlowStepResult, parseFlowTaskId, parseGenerationsToolResult,
  parseStatusToolResult, parseSubmitToolResult, parseUploadToolResult, promptForMcpTask, resolveMcpTools,
  taskHasReferencesOrFrames, videoReferencePortsOf, type ParsedFlowStepResult, type ParsedSubmitResult, type ResolvedMcpTools,
} from "./mapping.ts";
import { createMcpClient, ELEVENLABS_MCP_RESULT_HOST, McpGatewayError, type McpClientConfig, type McpClientOptions, type McpTool } from "./mcp-client.ts";
import { createPacingQueue, DEFAULT_SUBMIT_GAP_MAX_MS, DEFAULT_SUBMIT_GAP_MIN_MS, pickPacingGap, type PacingQueueOptions } from "./pacing-queue.ts";

export { ELEVENLABS_MCP_RESULT_HOST, mcpClientInfoFor } from "./mcp-client.ts";
export type { McpClientConfig as ElevenLabsMcpConfig, McpClientInfo } from "./mcp-client.ts";
export { ELEVENLABS_MCP_IMAGE_MODELS, ELEVENLABS_MCP_VIDEO_MODELS, type ElevenLabsImageModel, type ElevenLabsVideoModel } from "./models.ts";

export type ElevenLabsMcpOptions = McpClientOptions & PacingQueueOptions & {
  minPollIntervalMs?: number; minVideoPollIntervalMs?: number;
  coordinator?: McpCrossProcessCoordinator;
};

const DEFAULT_IMAGE_POLL_MIN_MS = 3_000, DEFAULT_VIDEO_POLL_MIN_MS = 10_000, DEFAULT_POLL_RETRY_MS = 5_000;
const SETUP_POLL_RETRY_MS = 60_000, ASSET_TTL_MS = 7 * 24 * 3600_000;
const NEUTRAL_SERVICE_DOWN = "Сервис временно недоступен, кредиты вернулись";
const PRE_SUBMIT_REFUSALS = new Set(["proxy_quarantined", "mcp_not_connected", "unauthorized", "oauth_refresh_failed"]);
const GROUP_ABORT_KINDS = new Set([...PRE_SUBMIT_REFUSALS, "rate_limited", "proxy_unavailable", "network_error"]);
const TRANSIENT_NODE_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND",
  "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET", "UND_ERR_ABORTED",
]);
const TRANSIENT_PG_CODES = new Set(["40001", "40P01", "55P03", "57014", "57P01", "57P02", "57P03"]);
const TRANSIENT_MESSAGE_RE =
  /connection terminated|connection reset|econnreset|econnrefused|etimedout|epipe|socket hang up|timeout|timed out|fetch failed|network|deadlock detected|too many clients|remaining connection slots|cannot connect now|terminating connection|client has encountered a connection error|pool/i;

function isTransientPreRunError(error: unknown): boolean {
  if (error instanceof TransientFetchError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  const codes = [
    (error as { code?: unknown }).code,
    (error.cause as { code?: unknown } | undefined)?.code,
  ];
  for (const code of codes) {
    if (typeof code !== "string") continue;
    if (code === "session_expired" || TRANSIENT_NODE_CODES.has(code) || TRANSIENT_PG_CODES.has(code) || code.startsWith("08") || code.startsWith("53")) {
      return true;
    }
  }
  if (TRANSIENT_MESSAGE_RE.test(error.message)) return true;
  if (error.cause instanceof Error && TRANSIENT_MESSAGE_RE.test(error.cause.message)) return true;
  return false;
}

function isRetryableMcpGatewayError(error: McpGatewayError): boolean {
  if (error.kind === "rate_limited") return true;
  if (PRE_SUBMIT_REFUSALS.has(error.kind) || error.failureCode === "reference_rejected") return false;
  if (error.kind === "network_error" || error.kind === "proxy_unavailable" || error.kind === "session_expired") return true;
  if (error.status !== undefined && (error.status >= 500 || error.status === 408 || error.status === 429)) return true;
  return false;
}

const rememberCapped = <V>(map: Map<string, V>, max: number, id: string, value: V) => {
  map.set(id, value);
  if (map.size > max) map.delete(map.keys().next().value!);
};

export function createElevenLabsMcpProvider(config: McpClientConfig, options: ElevenLabsMcpOptions = {}): GenerationProvider {
  const client = createMcpClient(config, options);
  const submitGapMinMs = options.submitGapMinMs ?? DEFAULT_SUBMIT_GAP_MIN_MS, submitGapMaxMs = options.submitGapMaxMs ?? DEFAULT_SUBMIT_GAP_MAX_MS;
  const random = options.random ?? Math.random, coordinator = options.coordinator;
  const pacingQueue = createPacingQueue(options), uploadSlot = createLimiter(1), downloadSlot = createLimiter(1);
  const kinds = new Map<string, "image" | "video">(), pendingSyncResults = new Map<string, ProviderEvent>();

  function logSetupProblem(message: string, details: Record<string, unknown> = {}): void {
    if (options.logSetupProblem) {
      options.logSetupProblem({ code: String(details.kind ?? "setup_problem"), ...(typeof details.status === "number" ? { status: details.status } : {}), ...(typeof details.gatewayCode === "string" ? { gatewayCode: details.gatewayCode } : {}), message });
      return;
    }
    logError("elevenlabs_mcp.setup_problem", message, { module: "providers/elevenlabs-mcp", provider: "elevenlabs", details });
  }

  function logGatewaySetup(error: McpGatewayError, extra: Record<string, unknown> = {}): void {
    if (error.isSetupProblem) logSetupProblem(error.adminMessage, { kind: error.kind, ...(error.status !== undefined ? { status: error.status } : {}), ...(error.gatewayCode ? { gatewayCode: error.gatewayCode } : {}), ...extra });
  }

  const resolvedTools = async () => resolveMcpTools(await client.listTools());

  function parseLegacyUploadAssetResult(uploadRes: Awaited<ReturnType<typeof client.callTool>>): string | null {
    if (uploadRes.isError) {
      const classified = parseCreateAssetUploadResult(uploadRes);
      if (!classified.ok) {
        if (classified.isSetupProblem) logSetupProblem(classified.adminDetail, { kind: "upload_setup_problem", failureCode: classified.code });
        throw new MediaUploadError(classified.message, classified.retryable, classified.code, false, classified.retryAfterMs);
      }
    }
    return parseUploadToolResult(uploadRes);
  }

  async function uploadSingleDataUri(dataUri: string, tools: ResolvedMcpTools): Promise<string> {
    if (hasLiveAssetUpload(tools)) {
      const { args, mimeType, bytes } = buildCreateAssetUploadArgs(dataUri, tools.createAssetUpload!);
      const init = parseCreateAssetUploadResult(await client.callTool(tools.createAssetUpload!.name, args));
      if (!init.ok) {
        if (init.isSetupProblem) logSetupProblem(init.adminDetail, { kind: "upload_setup_problem", failureCode: init.code });
        throw new MediaUploadError(init.message, init.retryable, init.code, false, init.retryAfterMs);
      }
      if (init.maxFileSizeBytes !== undefined && bytes.byteLength > init.maxFileSizeBytes) throw new MediaUploadError("Файл-референс слишком большой", false, "reference_rejected");
      await uploadSlot(() => client.uploadMedia(init.uploadUrl, bytes, mimeType));
      const finalized = parseFlowStepResult(await client.callTool(tools.finalizeAssetUpload!.name, buildFinalizeAssetUploadArgs(init.assetId, tools.finalizeAssetUpload!)), [], "Не удалось завершить загрузку файла-референса");
      if (!finalized.ok) {
        if (finalized.kind === "retry_later") throw new MediaUploadError(NEUTRAL_SERVICE_DOWN, true, "provider_unavailable", false, finalized.afterMs);
        if (finalized.isSetupProblem) logSetupProblem(finalized.adminDetail, { kind: "upload_finalize_setup_problem", failureCode: finalized.code });
        throw new MediaUploadError(finalized.message, !finalized.isSetupProblem && finalized.code === "provider_unavailable", finalized.code);
      }
      return init.assetId;
    }
    if (tools.uploadAsset) {
      const assetId = parseLegacyUploadAssetResult(await client.callTool(tools.uploadAsset.name, buildUploadToolArgs(dataUri, tools.uploadAsset)));
      if (!assetId) throw new MediaUploadError("Поставщик не вернул идентификатор загруженного файла", true);
      return assetId;
    }
    throw new MediaUploadError("Загрузка медиа-референсов не поддерживается для этого подключения", false, "invalid_request");
  }

  function outcomeFromFlowStepError(err: Extract<ParsedFlowStepResult, { ok: false }>): SubmitOutcome {
    if (err.kind === "retry_later") return { kind: "retry_later", afterMs: err.afterMs };
    if (err.isSetupProblem) logSetupProblem(err.adminDetail, { kind: "flow_setup_problem", failureCode: err.code });
    return { kind: "rejected", code: err.code, message: err.message };
  }

  function finalizeParsedSubmit(
    parsed: ParsedSubmitResult,
    taskKind: "image" | "video",
    onActualProviderCredits?: SubmitOptions["onActualProviderCredits"],
  ): SubmitOutcome {
    if (parsed.kind === "retry_later") return parsed;
    if (parsed.kind === "rejected") {
      if (parsed.isSetupProblem) logSetupProblem(parsed.adminDetail ?? "Ошибка настройки аккаунта ElevenLabs при запуске через MCP", { kind: "tool_setup_problem", failureCode: parsed.code });
      return { kind: "rejected", code: parsed.code, message: parsed.message };
    }
    if (parsed.actualProviderCredits !== undefined) onActualProviderCredits?.(parsed.actualProviderCredits);
    rememberCapped(kinds, 5_000, parsed.externalId, taskKind);
    if (parsed.immediateEvent) {
      rememberCapped(pendingSyncResults, 1_000, parsed.externalId, parsed.immediateEvent);
      return { kind: "accepted", externalId: parsed.externalId, immediateEvent: parsed.immediateEvent };
    }
    return { kind: "accepted", externalId: parsed.externalId };
  }

  const flowStep = async (tool: McpTool, args: Record<string, unknown>, idKeys: string[], fallbackError: string) =>
    parseFlowStepResult(await client.callTool(tool.name, args), idKeys, fallbackError);

  function preRunOutcome(error: unknown): SubmitOutcome {
    if (error instanceof MediaUploadError) {
      if (error.retryable) return { kind: "retry_later", afterMs: error.retryAfterMs ?? DEFAULT_POLL_RETRY_MS };
      return { kind: "rejected", code: error.code ?? "reference_rejected", message: neutralClientMessage(error.message) };
    }
    if (error instanceof McpGatewayError) {
      if (error.kind === "rate_limited") return { kind: "retry_later", afterMs: error.retryAfterMs ?? DEFAULT_POLL_RETRY_MS };
      logGatewaySetup(error);
      if (isRetryableMcpGatewayError(error)) {
        return { kind: "retry_later", afterMs: error.retryAfterMs ?? DEFAULT_POLL_RETRY_MS };
      }
      return { kind: "rejected", code: error.failureCode, message: error.clientMessage };
    }
    if (isTransientPreRunError(error)) {
      return { kind: "retry_later", afterMs: DEFAULT_POLL_RETRY_MS };
    }
    logError("elevenlabs_mcp.pre_run_rejected", error, { module: "providers/elevenlabs-mcp", provider: "elevenlabs" });
    return { kind: "rejected", code: "provider_unavailable", message: NEUTRAL_SERVICE_DOWN };
  }

  async function submitViaFlow(
    task: ImageTask | VideoTask,
    tools: ResolvedMcpTools,
    submitOptions: SubmitOptions | undefined,
    lease: McpSlotLease | undefined,
    markGenerateCalled: () => void,
  ): Promise<SubmitOutcome> {
    const taskKind: "image" | "video" = task.kind === "video" ? "video" : "image";
    const builtParams = task.kind === "video" ? buildVideoModelParameters(task) : buildImageModelParameters(task);
    if (builtParams.kind === "unsupported") return { kind: "rejected", code: "invalid_request", message: builtParams.message };

    const imageInputs = task.kind === "video" ? [...task.frames, ...task.references] : task.references;
    if (imageInputs.length > 0 && !hasLiveAssetUpload(tools) && !tools.uploadAsset) {
      logSetupProblem("В списке инструментов ElevenLabs MCP отсутствует инструмент загрузки файлов для референсов и кадров", { kind: "missing_upload_tool", taskKind });
      return { kind: "rejected", code: "provider_misconfigured", message: NEUTRAL_SERVICE_DOWN };
    }

    let flowId: string;
    let targetNodeId: string;
    try {
      const uploadedAssets = new Map<string, string>();
      for (const ref of imageInputs) {
        if (uploadedAssets.has(ref.dataUri)) continue;
        if (uploadedAssets.size > 0) {
          if (submitOptions?.beforeSubmit && !(await submitOptions.beforeSubmit())) return { kind: "cancelled" };
          if (lease && !(await lease.owns())) return { kind: "retry_later", afterMs: DEFAULT_POLL_RETRY_MS };
        }
        uploadedAssets.set(ref.dataUri, await uploadSingleDataUri(ref.dataUri, tools));
        await submitOptions?.touch?.().catch(() => {});
      }

      if (submitOptions?.beforeSubmit && !(await submitOptions.beforeSubmit())) return { kind: "cancelled" };
      if (lease && !(await lease.owns())) return { kind: "retry_later", afterMs: DEFAULT_POLL_RETRY_MS };

      const flowCreated = await flowStep(tools.createFlow!, {}, ["flow_id", "flowId", "id"], "Не удалось запустить генерацию");
      if (!flowCreated.ok) return outcomeFromFlowStepError(flowCreated);
      flowId = flowCreated.id!;

      const pendingAssets: Array<{ modality: "image" | "video" | "audio"; assetId: string; targetPort: string }> = [];
      if (task.kind === "video") {
        const ports = videoReferencePortsOf(builtParams.model as Parameters<typeof videoReferencePortsOf>[0]);
        const first = task.frames.find((f) => f.slot === "first"), last = task.frames.find((f) => f.slot === "last");
        if (first) pendingAssets.push({ modality: "image", assetId: uploadedAssets.get(first.dataUri)!, targetPort: ports.startFrame });
        if (last) pendingAssets.push({ modality: "image", assetId: uploadedAssets.get(last.dataUri)!, targetPort: ports.endFrame });
        for (const r of task.references) pendingAssets.push({ modality: "image", assetId: uploadedAssets.get(r.dataUri)!, targetPort: ports.image });
        for (const v of task.videoReferences ?? []) pendingAssets.push({ modality: "video", assetId: v.mediaId, targetPort: ports.video });
        for (const a of task.audioReferences ?? []) pendingAssets.push({ modality: "audio", assetId: a.mediaId, targetPort: ports.audio });
      } else {
        const port = imageReferencePortOf(builtParams.model as Parameters<typeof imageReferencePortOf>[0]);
        for (const r of task.references) pendingAssets.push({ modality: "image", assetId: uploadedAssets.get(r.dataUri)!, targetPort: port });
      }

      const assetEdges: Array<{ source_node_id: string; target_port: string }> = [];
      for (const item of pendingAssets) {
        const added = await flowStep(tools.addFlowAssetNode!, { flow_id: flowId, modality: item.modality, content_asset_id: item.assetId }, ["node_id", "nodeId", "id"], "Не удалось прикрепить файл-референс");
        if (!added.ok) return outcomeFromFlowStepError(added);
        assetEdges.push({ source_node_id: added.id!, target_port: item.targetPort });
      }
      const addedGen = await flowStep(tools.addFlowNode!, { flow_id: flowId, node_type: taskKind === "video" ? "video-generation" : "image-generation", model_id: builtParams.model.elModel, prompt: promptForMcpTask(task), model_parameters: builtParams.modelParameters }, ["node_id", "nodeId", "id"], "Не удалось подготовить генерацию");
      if (!addedGen.ok) return outcomeFromFlowStepError(addedGen);
      targetNodeId = addedGen.id!;
      const connected = await flowStep(tools.connectFlowNodes!, { flow_id: flowId, edges: assetEdges.map((e) => ({ ...e, target_node_id: targetNodeId })) }, [], "Не удалось прикрепить файлы-референсы");
      if (!connected.ok) return outcomeFromFlowStepError(connected);
    } catch (error) {
      return preRunOutcome(error);
    }

    if (submitOptions?.beforeSubmit && !(await submitOptions.beforeSubmit())) return { kind: "cancelled" };
    if (lease && !(await lease.owns())) return { kind: "retry_later", afterMs: DEFAULT_POLL_RETRY_MS };

    const preliminaryId = formatFlowOnlyTaskId(flowId);
    try {
      await submitOptions?.onExternalId?.(preliminaryId);
    } catch (error) {
      return preRunOutcome(error);
    }
    rememberCapped(kinds, 5_000, preliminaryId, taskKind);

    markGenerateCalled();
    const runRes = await client.callTool(tools.runFlowNodes!.name, { flow_id: flowId, node_ids: [targetNodeId], generations_count: 1 }, { allowSessionRetry: false });
    return finalizeParsedSubmit(parseSubmitToolResult(runRes, task, flowId), taskKind, submitOptions?.onActualProviderCredits);
  }

  async function maybeUploadImageRefs(task: ImageTask | VideoTask, tool: McpTool, uploadAssetTool: McpTool | null, touch?: () => Promise<void>) {
    if (!uploadAssetTool) return undefined;
    const needsRefs = ["images", "reference_images", "input_images", "references"].some((n) => expectsUploadedAsset(tool, n));
    const needsFrames = task.kind === "video" && ["start_frame", "first_frame", "end_frame", "last_frame"].some((n) => expectsUploadedAsset(tool, n));
    if (!needsRefs && !needsFrames) return undefined;
    const uploaded = new Map<string, string>();
    for (const ref of task.kind === "video" ? [...task.frames, ...task.references] : task.references) {
      if (ref.url || uploaded.has(ref.dataUri)) continue;
      const assetId = parseLegacyUploadAssetResult(await client.callTool(uploadAssetTool.name, buildUploadToolArgs(ref.dataUri, uploadAssetTool)));
      if (assetId) uploaded.set(ref.dataUri, assetId);
      await touch?.().catch(() => {});
    }
    return uploaded;
  }

  async function submit(task: GenerationTask, submitOptions?: SubmitOptions): Promise<SubmitOutcome> {
    let calledGenerate = false;
    const markGenerateCalled = () => { calledGenerate = true; };
    const wasSkipped = (o: unknown) => !calledGenerate || (typeof o === "object" && o !== null && (o as { kind?: string }).kind === "cancelled");

    const executeSubmit = async (lease?: McpSlotLease): Promise<SubmitOutcome> => {
      try {
        if (submitOptions?.beforeSubmit && !(await submitOptions.beforeSubmit())) return { kind: "cancelled" };
        let tools: ResolvedMcpTools;
        try {
          tools = await resolvedTools();
        } catch (error) {
          return preRunOutcome(error);
        }
        if (taskHasReferencesOrFrames(task) && hasLiveFlowProtocol(tools)) return await submitViaFlow(task, tools, submitOptions, lease, markGenerateCalled);
        const targetTool = task.kind === "video" ? tools.generateVideo : tools.generateImage;
        if (!targetTool) {
          logSetupProblem(`В списке инструментов ElevenLabs MCP отсутствует инструмент генерации ${task.kind === "video" ? "видео" : "картинок"}`, { kind: "missing_tool", taskKind: task.kind ?? "image" });
          return { kind: "rejected", code: "provider_misconfigured", message: NEUTRAL_SERVICE_DOWN };
        }
        if (taskHasReferencesOrFrames(task) && hasModelParameters(targetTool)) {
          logSetupProblem("В списке инструментов живого ElevenLabs MCP отсутствуют flow-инструменты для передачи референсов и кадров", { kind: "missing_flow_tools", taskKind: task.kind ?? "image" });
          return { kind: "rejected", code: "invalid_request", message: "Передача референсов и кадров временно недоступна" };
        }
        let uploadedRefs: Map<string, string> | undefined;
        try {
          uploadedRefs = await maybeUploadImageRefs(task, targetTool, tools.uploadAsset, submitOptions?.touch);
        } catch (error) {
          return preRunOutcome(error);
        }
        const built = task.kind === "video" ? buildVideoToolArgs(task, targetTool, uploadedRefs) : buildImageToolArgs(task, targetTool, uploadedRefs);
        if (built.kind === "unsupported") return { kind: "rejected", code: "invalid_request", message: built.message };
        if (submitOptions?.beforeSubmit && !(await submitOptions.beforeSubmit())) return { kind: "cancelled" };
        if (lease && !(await lease.owns())) return { kind: "retry_later", afterMs: DEFAULT_POLL_RETRY_MS };
        markGenerateCalled();
        return finalizeParsedSubmit(parseSubmitToolResult(await client.callTool(targetTool.name, built.args, { allowSessionRetry: false }), task), built.kind, submitOptions?.onActualProviderCredits);
      } catch (error) {
        if (!calledGenerate) return preRunOutcome(error);
        if (error instanceof MediaUploadError) {
          if (error.retryable) return { kind: "retry_later", afterMs: error.retryAfterMs ?? DEFAULT_POLL_RETRY_MS };
          return { kind: "rejected", code: error.code ?? "reference_rejected", message: neutralClientMessage(error.message) };
        }
        if (error instanceof McpGatewayError) {
          if (error.kind === "rate_limited") return { kind: "retry_later", afterMs: error.retryAfterMs ?? DEFAULT_POLL_RETRY_MS };
          logGatewaySetup(error);
          if (PRE_SUBMIT_REFUSALS.has(error.kind) || error.failureCode === "reference_rejected" || error.status === 400) {
            return { kind: "rejected", code: error.failureCode, message: error.clientMessage };
          }
        }
        throw error;
      }
    };

    const runWithCoordinator = async () => {
      if (!coordinator) return executeSubmit();
      try {
        return await coordinator.run("submit", executeSubmit, {
          submitGapMs: pickPacingGap(submitGapMinMs, submitGapMaxMs, random),
          ...(submitOptions?.beforeSubmit ? { beforeSubmit: submitOptions.beforeSubmit } : {}),
          ...(submitOptions?.touch ? { touch: submitOptions.touch } : {}),
          onCancelled: () => ({ kind: "cancelled" as const }), wasSkipped,
        });
      } catch (error) {
        if (!calledGenerate) return preRunOutcome(error);
        if (error instanceof McpGatewayError && PRE_SUBMIT_REFUSALS.has(error.kind)) {
          logGatewaySetup(error);
          return { kind: "rejected" as const, code: error.failureCode, message: error.clientMessage };
        }
        throw error;
      }
    };
    return pacingQueue.run("submit", runWithCoordinator, { ...(submitOptions?.touch ? { touch: submitOptions.touch } : {}), wasSkipped });
  }

  async function pollOne(
    id: string,
    hintKind?: "image" | "video",
    readSyncEvent?: PollOptions["readSyncEvent"],
    onActualProviderCredits?: PollOptions["onActualProviderCredits"],
  ): Promise<ProviderEvent> {
    const syncEvent = pendingSyncResults.get(id);
    if (syncEvent) return syncEvent;
    if (id.startsWith("mcp-sync:")) {
      let persisted: ProviderEvent | null | undefined;
      try {
        persisted = await readSyncEvent?.(id);
      } catch {
        throw new ProviderPollError("временная ошибка чтения результата", DEFAULT_POLL_RETRY_MS);
      }
      if (persisted) {
        rememberCapped(pendingSyncResults, 1_000, id, persisted);
        return persisted;
      }
      return { kind: "unknown_task", taskId: id };
    }
    return pacingQueue.run("poll", async () => {
      const again = pendingSyncResults.get(id);
      if (again) return again;
      try {
        const tools = await resolvedTools();
        const flowRef = parseFlowTaskId(id);
        const kind = hintKind ?? kinds.get(id);
        const statusRequired = Array.isArray(tools.getStatus?.inputSchema?.required) ? tools.getStatus.inputSchema.required : [];
        const statusNeedsSessions = statusRequired.includes("session_ids") || statusRequired.includes("sessionIds");
        let parsed: ReturnType<typeof parseStatusToolResult>;

        if (flowRef && !flowRef.sessionId && tools.getGenerations && (!tools.getStatus || statusNeedsSessions)) {
          const genRes = await client.callTool(tools.getGenerations.name, buildGenerationsToolArgs(flowRef.flowId, [], tools.getGenerations));
          parsed = parseGenerationsToolResult(genRes, id, kind);
        } else {
          if (!tools.getStatus) { logSetupProblem("В списке инструментов ElevenLabs MCP отсутствует инструмент проверки статуса генерации", { kind: "missing_status_tool" }); throw new ProviderPollError(NEUTRAL_SERVICE_DOWN, SETUP_POLL_RETRY_MS, true); }
          parsed = parseStatusToolResult(await client.callTool(tools.getStatus.name, buildStatusToolArgs(id, tools.getStatus, kind)), id, kind);
          if (parsed.needsGenerations && tools.getGenerations) {
            const genRes = await client.callTool(tools.getGenerations.name, buildGenerationsToolArgs(parsed.needsGenerations.flowId, parsed.needsGenerations.generationIds, tools.getGenerations));
            parsed = parseGenerationsToolResult(genRes, id, kind, parsed.actualProviderCredits);
          } else if (flowRef && !flowRef.sessionId && !parsed.rateLimitedMs && !parsed.isSetupProblem && (!parsed.event || parsed.event.kind === "unknown_task") && tools.getGenerations) {
            const genRes = await client.callTool(tools.getGenerations.name, buildGenerationsToolArgs(flowRef.flowId, [], tools.getGenerations));
            parsed = parseGenerationsToolResult(genRes, id, kind, parsed.actualProviderCredits);
          }
        }
        if (parsed.actualProviderCredits !== undefined) onActualProviderCredits?.(id, parsed.actualProviderCredits);
        if (parsed.isSetupProblem) logSetupProblem(parsed.adminDetail ?? "Ошибка настройки аккаунта ElevenLabs при опросе статуса", { kind: "poll_setup_problem", taskId: id });
        if (parsed.rateLimitedMs !== undefined) throw new ProviderPollError(NEUTRAL_SERVICE_DOWN, parsed.rateLimitedMs, true);
        if (!parsed.event) throw new ProviderPollError(NEUTRAL_SERVICE_DOWN, parsed.isSetupProblem ? SETUP_POLL_RETRY_MS : DEFAULT_POLL_RETRY_MS, Boolean(parsed.isSetupProblem));

        const event = parsed.event;
        if (event.kind === "failed" || event.kind === "unknown_task") kinds.delete(id);
        return event;
      } catch (error) {
        if (error instanceof ProviderPollError) throw error;
        if (error instanceof McpGatewayError) {
          logGatewaySetup(error, { phase: "poll" });
          const retryMs = error.retryAfterMs ?? (PRE_SUBMIT_REFUSALS.has(error.kind) ? SETUP_POLL_RETRY_MS : DEFAULT_POLL_RETRY_MS);
          throw new ProviderPollError(error.clientMessage, retryMs, GROUP_ABORT_KINDS.has(error.kind) || (error.status !== undefined && error.status >= 500));
        }
        throw new ProviderPollError(NEUTRAL_SERVICE_DOWN, DEFAULT_POLL_RETRY_MS);
      }
    });
  }

  async function poll(taskIds: string[], pollOptions?: PollOptions): Promise<ProviderEvent[]> {
    const events: ProviderEvent[] = [];
    let firstError: ProviderPollError | undefined, abortError: ProviderPollError | undefined, groupRetryAfterMs: number | undefined;
    for (const id of taskIds) {
      let event: ProviderEvent;
      try {
        event = await pollOne(id, pollOptions?.kinds?.get(id), pollOptions?.readSyncEvent, pollOptions?.onActualProviderCredits);
      } catch (error) {
        const pollErr = error instanceof ProviderPollError ? error : new ProviderPollError(NEUTRAL_SERVICE_DOWN, DEFAULT_POLL_RETRY_MS);
        firstError ??= pollErr;
        if (pollErr.abortBatch) {
          abortError = pollErr;
          groupRetryAfterMs = groupRetryAfterMs === undefined ? pollErr.retryAfterMs : Math.max(groupRetryAfterMs, pollErr.retryAfterMs);
          break;
        }
        pollOptions?.onTaskError?.(id, pollErr.retryAfterMs);
        continue;
      }
      events.push(event);
      await pollOptions?.onEvent?.(event);
    }
    if (events.length) { if (groupRetryAfterMs !== undefined) pollOptions?.onBackoff?.(groupRetryAfterMs); return events; }
    if (abortError) throw abortError;
    if (firstError) throw firstError;
    return events;
  }

  function fetchResultStream(url: string, maxBytes: number): Promise<FetchedResultStream> {
    let releaseSlot!: () => void, released = false;
    const slotHeld = new Promise<void>((r) => { releaseSlot = r; });
    const releaseOnce = () => { if (!released) { released = true; releaseSlot(); } };
    return new Promise<FetchedResultStream>((resolveStream, rejectStream) => {
      void downloadSlot(async () => {
        let fetched: FetchedResultStream;
        try { fetched = await client.fetchMediaStream(url, maxBytes); } catch (err) { releaseOnce(); rejectStream(err); return; }
        const reader = fetched.stream.getReader();
        resolveStream({
          ...fetched,
          stream: new ReadableStream<Uint8Array>({
            async pull(controller) {
              try { const { done, value } = await reader.read(); if (done) { releaseOnce(); controller.close(); } else controller.enqueue(value); }
              catch (err) { releaseOnce(); controller.error(err); }
            },
            async cancel(reason) { try { await reader.cancel(reason); } finally { releaseOnce(); } },
          }),
        });
        await slotHeld;
      });
    });
  }

  function toUploadMediaError(error: unknown): MediaUploadError {
    if (error instanceof MediaUploadError) return error;
    if (error instanceof McpGatewayError) {
      logGatewaySetup(error, { phase: "upload" });
      return new MediaUploadError(error.clientMessage, isRetryableMcpGatewayError(error), error.failureCode, false, error.retryAfterMs);
    }
    return new MediaUploadError("Не удалось загрузить файл-референс", isTransientPreRunError(error));
  }

  const uploadMedia = (dataUri: string) => pacingQueue.run("other", async () => {
    const runUpload = async () => {
      try { return await uploadSingleDataUri(dataUri, await resolvedTools()); } catch (error) {
        throw toUploadMediaError(error);
      }
    };
    if (!coordinator) return runUpload();
    try {
      return await coordinator.run("other", runUpload);
    } catch (error) {
      throw toUploadMediaError(error);
    }
  });

  return {
    name: "elevenlabs", resultHost: options.resultHost ?? ELEVENLABS_MCP_RESULT_HOST,
    taskIds: "theirs", uncertainSubmit: "fail", variantsPerTask: 1,
    minPollIntervalMs: options.minPollIntervalMs ?? DEFAULT_IMAGE_POLL_MIN_MS,
    minVideoPollIntervalMs: options.minVideoPollIntervalMs ?? DEFAULT_VIDEO_POLL_MIN_MS,
    mediaTtlMs: ASSET_TTL_MS, referencesBy: "data",
    taskKey: ({ generationId, variantIndex, attempt }: TaskKeyInput) => `${generationId}:${variantIndex ?? "all"}:${attempt}`,
    submit, poll, uploadMedia,
    fetchResult: (url, maxBytes) => downloadSlot(() => client.fetchMedia(url, maxBytes)),
    fetchResultStream,
    async release(taskId: string) { pendingSyncResults.delete(taskId); kinds.delete(taskId); },
    async settle() { await pacingQueue.drain(); },
    finishedTaskIds: () => [...pendingSyncResults.keys()],
  };
}
