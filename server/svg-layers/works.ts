// «Слои»: чтение и сохранение правленого SVG новой работой ленты.
import { and, eq, isNull } from "drizzle-orm";
import { LAYERS_LABEL, LAYERS_MODEL_ID, type AgentSvgLayer, type EditSvgLayersInput } from "@shared/api/svg-layers";
import { applyLayerEdits, attrOf, cleanSvg, embeddedImages, findLayers, isUnchanged, serializeSvg, type LayerEdits, type SvgElement } from "@shared/svg-layers";
import { generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { processImage, readFile } from "../files/index.ts";
import { saveEditWork, type EditOrigin, type LoadedSource } from "../image-edit/works.ts";

export type LayersError = { status: "error"; code: "not_found" | "not_svg" | "bad_svg" | "no_layers" | "foreign_image"; message: string };
export type LayersDone = { status: "ok"; resultId: string };
export type LayersAskError = { status: "error"; code: "bad_input" | "nothing_to_change"; message: string };

const failed = (code: LayersError["code"], message: string): LayersError => ({ status: "error", code, message });

async function loadSvgSource(deps: AppDeps, userId: string, resultId: string): Promise<LoadedSource | LayersError> {
  const [row] = await deps.db
    .select({ result: results, prompt: generations.prompt })
    .from(results).innerJoin(generations, eq(generations.id, results.generationId))
    .where(and(eq(results.id, resultId), eq(results.userId, userId), isNull(results.deletedAt)));
  if (!row) return failed("not_found", "Картинка не найдена");
  const key = row.result.originalKey ?? "";
  if (row.result.status !== "ready" || row.result.kind !== "image" || !key.endsWith(".svg")) return failed("not_svg", "Слои есть только у SVG");
  const file = await readFile(deps.config, key);
  return file ? { data: file.data, prompt: row.prompt, sourceResultId: resultId, referenceId: null } : failed("not_found", "Картинка не найдена");
}

export async function saveLayersWork(deps: AppDeps, userId: string, sourceResultId: string, svgText: string, origin: EditOrigin): Promise<LayersDone | LayersError> {
  const loaded = await loadSvgSource(deps, userId, sourceResultId);
  if ("status" in loaded) return loaded;
  const clean = cleanSvg(svgText);
  if (!clean.ok) return failed("bad_svg", "Файл не читается как SVG");
  if (!findLayers(clean.root).length) return failed("no_layers", "В файле не осталось ничего видимого");
  const own = cleanSvg(loaded.data.toString("utf8"));
  const allowed = own.ok ? embeddedImages(own.root) : new Set<string>();
  for (const image of embeddedImages(clean.root)) if (!allowed.has(image)) return failed("foreign_image", "В файле картинка, которой не было в исходном");
  const file = Buffer.from(clean.svg, "utf8");
  let processed;
  try { processed = await processImage(file); } catch { return failed("bad_svg", "Файл не читается как SVG"); }
  if (processed.originalFormat !== "svg") return failed("bad_svg", "Файл не читается как SVG");
  const saved = await saveEditWork(deps, userId, loaded, { modelId: LAYERS_MODEL_ID, file, processed, params: {}, label: LAYERS_LABEL }, origin);
  return { status: "ok", resultId: saved.resultId };
}

async function ownSvg(deps: AppDeps, userId: string, resultId: string): Promise<{ root: SvgElement; width: number; height: number } | LayersError> {
  const loaded = await loadSvgSource(deps, userId, resultId);
  if ("status" in loaded) return loaded;
  const own = cleanSvg(loaded.data.toString("utf8"));
  if (!own.ok) return failed("bad_svg", "Файл не читается как SVG");
  const box = (attrOf(own.root, "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0) return { root: own.root, width: box[2]!, height: box[3]! };
  const [size] = await deps.db.select({ width: results.width, height: results.height }).from(results).where(eq(results.id, resultId));
  return { root: own.root, width: size?.width ?? 0, height: size?.height ?? 0 };
}

export async function listLayers(deps: AppDeps, userId: string, resultId: string): Promise<{ status: "layers"; width: number; height: number; layers: AgentSvgLayer[] } | LayersError> {
  const svg = await ownSvg(deps, userId, resultId);
  if ("status" in svg) return svg;
  return { status: "layers", width: svg.width, height: svg.height, layers: findLayers(svg.root).map(({ key, name, hidden, texts }) => ({ key, name, hidden, texts })) };
}

export async function editLayersWork(
  deps: AppDeps, userId: string, ask: Pick<EditSvgLayersInput, "resultId" | "hide" | "show" | "moves" | "texts">, origin: EditOrigin,
): Promise<LayersDone | LayersError | LayersAskError> {
  const svg = await ownSvg(deps, userId, ask.resultId);
  if ("status" in svg) return svg;
  const layers = findLayers(svg.root);
  const layerKeys = new Set(layers.map((l) => l.key)), textKeys = new Set(layers.flatMap((l) => l.texts.map((s) => s.key)));
  const unknown = [
    ...[...(ask.hide ?? []), ...(ask.show ?? []), ...(ask.moves ?? []).map((m) => m.key)].filter((k) => !layerKeys.has(k)),
    ...(ask.texts ?? []).map((l) => l.key).filter((k) => !textKeys.has(k)),
  ];
  if (unknown.length) return { status: "error", code: "bad_input", message: `Нет слоёв или строк с ключами ${unknown.join(", ")}: возьми ключи из списка (list: true)` };
  const edits: LayerEdits = {
    moves: Object.fromEntries((ask.moves ?? []).map(({ key, x, y }) => [key, { x, y }])),
    hidden: Object.fromEntries([...(ask.show ?? []).map((k) => [k, false] as const), ...(ask.hide ?? []).map((k) => [k, true] as const)]),
    texts: Object.fromEntries((ask.texts ?? []).map(({ key, text }) => [key, text])),
  };
  if (isUnchanged(svg.root, edits)) return { status: "error", code: "nothing_to_change", message: "Правка ничего не меняет: сохранять нечего" };
  return saveLayersWork(deps, userId, ask.resultId, serializeSvg(applyLayerEdits(svg.root, edits)), origin);
}
