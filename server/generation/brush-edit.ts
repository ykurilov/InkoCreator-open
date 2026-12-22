import { and, eq, isNull, sql } from "drizzle-orm";
import { editRequestSchema, type EditRequest } from "@shared/api/brush-edit";
import { editLaunchOf, editPriceOf, editReferenceLimit, editsWhole, NOTES_LABEL, REMOVE_LABEL } from "@shared/brush-edit";
import { sizeOf, validateParams } from "@shared/catalog";
import { modelPromptIssue } from "@shared/model-mentions";
import type { Annotation } from "@shared/photo-edit/annotations";
import { editAreaOf, wholeAreaOf } from "../brush-edit/files.ts";
import { newId } from "../db/ids.ts";
import { generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { fileKey, readFile, saveFile } from "../files/index.ts";
import { dropUnreferencedFiles, settleFreshWrites } from "../files/orphans.ts";
import { referencedIn } from "../files/referenced.ts";
import { HttpError, invalid } from "../http/errors.ts";
import { drawableAnnotations } from "../image-edit/annotate.ts";
import { launchAccessFor } from "../key-sets/client-access.ts";
import * as references from "../references/index.ts";
import { commitLaunch, repeatedLaunch, requestHashOf, type LaunchOutcome, type LaunchPlan } from "./launch.ts";
import { providerCatalog } from "./provider-catalog.ts";

const notFound = () => new HttpError(404, "not_found", "Картинка не найдена");
const notEditable = () => new HttpError(422, "invalid", "Эту картинку нельзя править кистью");

async function editableSource(deps: AppDeps, userId: string, resultId: string) {
  const [result] = await deps.db.select().from(results).where(and(eq(results.id, resultId), eq(results.userId, userId), isNull(results.deletedAt)));
  if (!result) throw notFound();
  const key = result.originalKey ?? "";
  if (result.status !== "ready" || result.kind !== "image" || !key || key.endsWith(".svg") || key.endsWith(".gif")) throw notEditable();
  return { ...result, originalKey: key };
}

async function maskOf(input: EditRequest, width: number, height: number, notes?: Annotation[]): Promise<{ mask: Buffer; whole: boolean }> {
  const png = Buffer.from(input.mask.slice(input.mask.indexOf(",") + 1), "base64");
  const area = await editAreaOf(png, width, height, notes).catch(() => {
    throw invalid([{ path: "mask", message: "Не получилось прочитать выделение. Закрасьте область ещё раз" }]);
  });
  if (!area && input.action === "remove") throw invalid([{ path: "mask", message: "Сотрите ластиком, что убрать" }]);
  if (area) return { mask: area, whole: false };
  return { mask: await wholeAreaOf(width, height), whole: true };
}

async function prepareEdit(deps: AppDeps, userId: string, input: EditRequest): Promise<{ plan: LaunchPlan; maskKey: string }> {
  const source = await editableSource(deps, userId, input.sourceResultId);
  const client = await launchAccessFor(deps, userId);
  const { models, priceTable } = providerCatalog(client.access);
  const model = models.find((m) => m.id === input.modelId);
  if (!model) throw invalid([{ path: "modelId", message: "Такой модели нет" }]);
  const uniqueRefIds = [...new Set(input.referenceIds)];
  const notes = input.action === "remove" ? undefined : drawableAnnotations(input.annotations, source);

  const byNotes = input.action === "edit" && input.prompt.length === 0;
  if (byNotes && !notes?.length) throw invalid([{ path: "prompt", message: "Напишите, что сделать в выделенном" }]);
  const notesOnly = input.action === "edit" && !!input.notesOnly && !!notes?.length;
  const { mask, whole } = await maskOf(input, source.width, source.height, notes);
  const ask = { action: input.action, notes, notesOnly, whole };

  const limit = editReferenceLimit(model, uniqueRefIds.length, ask);
  if (!limit) throw invalid([{ path: "modelId", message: `${model.name} не умеет править по картинке — выберите другую модель` }]);
  if (limit.message) throw invalid([{ path: "referenceIds", message: limit.message }]);

  const launch = editLaunchOf(model, { ...ask, prompt: input.prompt, references: uniqueRefIds.length, resolution: input.resolution, quality: input.quality, source })!;
  const issues = validateParams({ modelId: input.modelId, quality: input.quality, resolution: input.resolution, aspect: launch.aspect, count: input.count, referenceCount: launch.referenceCount }, models);
  if (issues.length > 0) throw invalid(issues);
  const promptIssue = modelPromptIssue(input.modelId, launch.modelPrompt);
  if (promptIssue) throw invalid([{ path: "prompt", message: promptIssue }]);

  const priceTotal = editPriceOf({ ...input, references: uniqueRefIds.length, source, notes, notesOnly, whole }, client.markup, priceTable, models);
  if (priceTotal === null) throw invalid([{ path: "modelId", message: "Такое сочетание параметров недоступно" }]);
  if (input.expectedPrice !== priceTotal) {
    throw new HttpError(409, "price_changed", "Цена изменилась. Проверьте и запустите ещё раз", { price: priceTotal, priceVersion: priceTable.version });
  }

  const refs = await references.resolveForGeneration(deps, userId, uniqueRefIds);
  if (!(await readFile(deps.config, source.originalKey))) throw notEditable();
  const maskKey = fileKey(userId, "mask", newId(), "png");
  await settleFreshWrites(deps.config, [maskKey], [saveFile(deps.config, maskKey, mask, "image/png")], "generation/brush-edit", referencedIn(deps.db));

  return {
    maskKey,
    plan: {
      kind: "image",
      prompt: input.action === "remove" ? REMOVE_LABEL : byNotes ? NOTES_LABEL : input.prompt.trim(),
      params: {
        ...(input.quality !== undefined ? { quality: input.quality } : {}),
        resolution: input.resolution,
        aspect: launch.aspect,
        ...sizeOf(input.modelId, input.resolution, launch.aspect)!,
        edit: {
          maskKey,
          keepRest: input.keepRest && !editsWhole(ask),
          ...(input.action === "remove" ? { action: "remove" as const } : {}),
          ...(notes ? { notes } : {}),
          ...(byNotes ? { byNotes: true as const } : {}),
          ...(notesOnly ? { notesOnly: true as const } : {}),
          ...(editsWhole(ask) ? { whole: true as const } : {}),
        },
      },
      pricePerImage: priceTotal / input.count,
      priceTotal,
      priceVersion: priceTable.version,
      timeoutMs: deps.config.generationTimeoutMs,
      pending: { width: source.width, height: source.height },
      links: refs.map((ref, position) => ({ referenceId: ref.id, role: "reference", position })),
      dropped: [],
      target: { kind: "image", modelId: input.modelId },
      client,
      priceAtSettings: (markup, access) => {
        const { models: freshModels, priceTable: freshTable } = providerCatalog(access);
        const nextTotal = editPriceOf({ ...input, references: uniqueRefIds.length, source, notes, notesOnly, whole }, markup, freshTable, freshModels);
        return { priceTotal: nextTotal ?? priceTotal, priceVersion: freshTable.version };
      },
    },
  };
}

export async function launchEdit(deps: AppDeps, userId: string, body: unknown): Promise<LaunchOutcome> {
  const input = editRequestSchema.parse(body);
  const { clientId, expectedPrice: _p, ...asked } = input;
  const repeated = await repeatedLaunch(deps, userId, clientId, asked);
  if (repeated) return repeated;
  const { plan, maskKey } = await prepareEdit(deps, userId, input);
  const dropMask = () =>
    dropUnreferencedFiles(
      deps.config,
      [maskKey],
      async () => (await deps.db.select({ id: generations.id }).from(generations).where(and(eq(generations.userId, userId), eq(generations.clientId, clientId), sql`${generations.params} #>> '{edit,maskKey}' = ${maskKey}`))).length > 0,
      "generation/brush-edit",
    );
  try {
    const outcome = await commitLaunch(deps, userId, plan, { clientId, requestHash: requestHashOf(asked), modelId: input.modelId, count: input.count, sourceResultId: input.sourceResultId });
    if (!outcome.created) await dropMask();
    return outcome;
  } catch (error) {
    await dropMask();
    throw error;
  }
}
