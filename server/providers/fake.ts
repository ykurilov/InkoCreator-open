import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { ELEVENLABS_MCP_RESULT_HOST } from "./elevenlabs-mcp/mcp-client.ts";
import type {
  GenerationProvider,
  GenerationTask,
  ImageTask,
  PollOptions,
  ProviderEvent,
  ProviderName,
  SubmitOutcome,
  TaskKeyInput,
} from "./types.ts";

export type FakeScenario = "success" | "partial" | "error" | "content_rejected" | "hang" | "retry_later" | "rejected" | "slow" | "late";
const SCENARIOS: FakeScenario[] = ["success", "partial", "error", "content_rejected", "hang", "retry_later", "rejected", "slow", "late"];

export type FakeProviderOptions = {
  scenario?: FakeScenario | ((task: GenerationTask) => FakeScenario);
  delayMs?: number;
  slowMs?: number;
  lateMs?: number;
  now?: () => number;
  sharedDir?: string;
  name?: ProviderName;
  taskIds?: "ours" | "theirs";
  variantsPerTask?: "all" | 1;
  minPollIntervalMs?: number;
};

const SAMPLE_SIDE = 128;
let imageBytes: Buffer[] | undefined;
const fakeImageBytes = () =>
  (imageBytes ??= (["apple", "pear"] as const).map((name) => readFileSync(new URL(`../../tests/fixtures/images/${name}.webp`, import.meta.url))));

const sizedImageUrls = new Map<string, Promise<string[]>>();
function fakeImageUrls(task: ImageTask): Promise<string[]> {
  const full = task.prompt.includes("[fake-size:full]");
  const scale = task.width && task.height ? (full ? 1 : SAMPLE_SIDE / Math.min(task.width, task.height)) : 1;
  const width = task.width && task.height ? Math.max(1, Math.round(task.width * scale)) : SAMPLE_SIDE;
  const height = task.width && task.height ? Math.max(1, Math.round(task.height * scale)) : SAMPLE_SIDE;
  const png = task.background === "transparent";
  const key = `${width}x${height}${png ? "-png" : ""}`;
  let urls = sizedImageUrls.get(key);
  if (!urls) {
    urls = Promise.all(
      fakeImageBytes().map(async (bytes) => {
        if (png) return `data:image/png;base64,${(await sharp(bytes).resize(width, height, { fit: "cover" }).ensureAlpha().png().toBuffer()).toString("base64")}`;
        const sized = width === SAMPLE_SIDE && height === SAMPLE_SIDE ? bytes : await sharp(bytes).resize(width, height, { fit: "cover" }).webp().toBuffer();
        return `data:image/webp;base64,${sized.toString("base64")}`;
      }),
    );
    sizedImageUrls.set(key, urls);
  }
  return urls;
}

let svgUrl: string | undefined;
let videoUrl: string | undefined;
const fakeSvgUrl = () => (svgUrl ??= `data:image/svg+xml;base64,${readFileSync(new URL("../../tests/fixtures/svg/scene.svg", import.meta.url)).toString("base64")}`);
const fakeVideoUrl = () => (videoUrl ??= `data:video/mp4;base64,${readFileSync(new URL("../../tests/fixtures/video/tiny.mp4", import.meta.url)).toString("base64")}`);

async function imageUrlsOf(task: GenerationTask): Promise<string[]> {
  if (task.kind === "video") return [];
  return /\[fake:svg\]/.test(task.prompt) ? [fakeSvgUrl()] : fakeImageUrls(task);
}

type Accepted = { id: string; task: GenerationTask; scenario: FakeScenario; readyAt: number; imageUrls: string[] };
type SharedTask = Omit<Accepted, "imageUrls">;

function sharedStore(dir: string) {
  const tasksDir = path.join(dir, "tasks");
  mkdirSync(tasksDir, { recursive: true });
  const fileOf = (taskId: string) => path.join(tasksDir, `${taskId}.json`);
  return {
    logSubmit: (taskId: string) => appendFileSync(path.join(dir, "submits.log"), `${taskId}\n`),
    save: (entry: SharedTask) => writeFileSync(fileOf(entry.id), JSON.stringify(entry)),
    load(taskId: string): SharedTask | null {
      try { return JSON.parse(readFileSync(fileOf(taskId), "utf8")) as SharedTask; } catch { return null; }
    },
  };
}

export function createFakeProvider(options: FakeProviderOptions = {}) {
  const delayMs = options.delayMs ?? 300;
  const slowMs = options.slowMs ?? 10_000;
  const lateMs = options.lateMs ?? 46 * 60_000;
  const now = options.now ?? Date.now;
  const accepted = new Map<string, Accepted>();
  const shared = options.sharedDir ? sharedStore(options.sharedDir) : null;
  const deferredOnce = new Set<string>();
  const submitted: GenerationTask[] = [];
  const taskIds = options.taskIds ?? "ours";
  const byKey = new Map<string, string>();
  const created: string[] = [];
  const released: string[] = [];
  const uploadedMedia: string[] = [];

  const scenarioOf = (task: GenerationTask): FakeScenario => {
    if (typeof options.scenario === "function") return options.scenario(task);
    if (options.scenario) return options.scenario;
    const marked = /\[fake:([a-z_]+)\]/.exec(task.prompt)?.[1] as FakeScenario | undefined;
    return marked && SCENARIOS.includes(marked) ? marked : "success";
  };

  async function submit(task: GenerationTask): Promise<SubmitOutcome> {
    submitted.push(task);
    shared?.logSubmit(task.taskId);
    const scenario = scenarioOf(task);
    if (scenario === "rejected") return { kind: "rejected", code: "invalid_request", message: "fake: задача отклонена" };
    if (scenario === "retry_later" && !deferredOnce.has(task.taskId)) {
      deferredOnce.add(task.taskId);
      return { kind: "retry_later", afterMs: 10 };
    }
    const known = byKey.get(task.taskId);
    if (known) return { kind: "accepted", externalId: known };
    const id = taskIds === "theirs" ? `media_${randomUUID()}` : task.taskId;
    if (taskIds === "theirs") { byKey.set(task.taskId, id); created.push(id); }
    const readyAt = now() + (scenario === "slow" ? slowMs : scenario === "late" ? lateMs : delayMs);
    const entry = { id, task, scenario, readyAt, imageUrls: await imageUrlsOf(task) };
    accepted.set(id, entry);
    shared?.save({ id, task, scenario, readyAt });
    return taskIds === "theirs" ? { kind: "accepted", externalId: id } : { kind: "accepted" };
  }

  const variantId = (taskId: string, i: number) => `${taskId.slice(0, 24)}${String(i).padStart(12, "0")}`;
  const variant = ({ id: taskId, task, imageUrls }: Accepted, i: number): ProviderEvent =>
    task.kind === "video"
      ? { kind: "video", taskId, videoId: variantId(taskId, i), url: fakeVideoUrl(), costUsd: null }
      : { kind: "image", taskId, imageId: variantId(taskId, i), url: imageUrls[i % imageUrls.length]!, costUsd: null };

  async function acceptedTask(taskId: string): Promise<Accepted | undefined> {
    const local = accepted.get(taskId);
    if (local || !shared) return local;
    const stored = shared.load(taskId);
    if (!stored) return undefined;
    const entry = { ...stored, imageUrls: await imageUrlsOf(stored.task) };
    accepted.set(taskId, entry);
    return entry;
  }

  function eventsOf(entry: Accepted | undefined, taskId: string, verifyUnknown: boolean): ProviderEvent[] {
    if (!entry) return [verifyUnknown ? { kind: "unknown_task", taskId } : { kind: "processing", taskId }];
    if (entry.scenario === "hang" || now() < entry.readyAt) return [{ kind: "processing", taskId }];
    if (entry.scenario === "partial") {
      const ready = Math.max(1, Math.floor(entry.task.count / 2));
      return [...Array.from({ length: ready }, (_, i) => variant(entry, i)), { kind: "failed", taskId, code: "unknown", message: "fake: часть вариантов не получена" }];
    }
    if (entry.scenario === "error") return [{ kind: "failed", taskId, code: "provider_unavailable", message: "fake: сбой провайдера" }];
    if (entry.scenario === "content_rejected") return [{ kind: "failed", taskId, code: "content_rejected", message: "fake: отказ по правилам содержания" }];
    return Array.from({ length: entry.task.count }, (_, i) => variant(entry, i));
  }

  const provider: GenerationProvider & { submitted: GenerationTask[]; uploadedMedia: string[]; created: string[]; released: string[] } = {
    name: options.name ?? "elevenlabs",
    taskIds,
    variantsPerTask: options.variantsPerTask ?? "all",
    ...(options.minPollIntervalMs !== undefined ? { minPollIntervalMs: options.minPollIntervalMs } : {}),
    resultHost: ELEVENLABS_MCP_RESULT_HOST,
    taskKey: ({ generationId, providerTaskId, variantIndex, attempt }: TaskKeyInput) =>
      taskIds === "theirs" ? `${generationId}:${variantIndex ?? "all"}:${attempt}` : attempt === 1 ? providerTaskId : randomUUID(),
    release: async (taskId: string) => { released.push(taskId); },
    submit,
    async poll(ids: string[], pollOptions: PollOptions = {}) {
      const entries = await Promise.all(ids.map(acceptedTask));
      return ids.flatMap((id, i) => eventsOf(entries[i], id, pollOptions.verifyUnknown ?? false));
    },
    async uploadMedia(dataUri: string) {
      uploadedMedia.push(dataUri);
      return `00000000-0000-4000-8000-${String(uploadedMedia.length).padStart(12, "0")}`;
    },
    submitted,
    uploadedMedia,
    created,
    released,
  };
  return provider;
}
