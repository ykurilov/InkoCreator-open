// Модуль «Править кистью»: файлы правки для отправки модели и склейки результата.
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { editModelPrompt } from "@shared/brush-edit";
import { generations, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { readFile } from "../files/index.ts";
import { composeEditFile, editInputsOf, sourceFrameOf } from "./files.ts";

export { composeEditFile, editAreaOf, editFrameOf, editInputsOf, normalizeMask, sourceFrameOf, wholeAreaOf } from "./files.ts";

type GenerationRow = typeof generations.$inferSelect;
type EditParams = NonNullable<Extract<GenerationRow["params"], { kind?: "image" }>["edit"]>;
export type EditTaskInputs<R> = { prompt: string; references: (R | { dataUri: string })[] };

export function editOf(generation: Pick<GenerationRow, "params">): EditParams | null {
  return generation.params.kind !== "video" ? (generation.params.edit ?? null) : null;
}

async function editFiles(deps: Pick<AppDeps, "db" | "config">, generation: Pick<GenerationRow, "sourceResultId">, edit: EditParams) {
  const [source] = generation.sourceResultId
    ? await deps.db.select({ originalKey: results.originalKey }).from(results).where(eq(results.id, generation.sourceResultId))
    : [];
  const [original, mask] = await Promise.all([source?.originalKey ? readFile(deps.config, source.originalKey) : null, readFile(deps.config, edit.maskKey)]);
  return original && mask ? { original: original.data, mask: mask.data } : null;
}

export async function editTaskInputs<R>(
  deps: Pick<AppDeps, "db" | "config">,
  generation: GenerationRow,
  edit: EditParams,
  samples: R[],
): Promise<EditTaskInputs<R>> {
  const files = await editFiles(deps, generation, edit);
  if (!files) throw new Error("правка кистью: оригинала или маски больше нет");
  const params = generation.params.kind !== "video" ? generation.params : null;
  const notesOnly = edit.notesOnly === true;
  const whole = edit.whole === true;
  const prompt = edit.byNotes ? "" : generation.prompt;
  const aspect = params?.aspect;
  const inputs = await editInputsOf(files.original, files.mask, edit.notes, { notesOnly, whole, aspect });
  return {
    prompt: editModelPrompt(prompt, { action: edit.action, references: samples.length, notes: edit.notes, notesOnly, whole }),
    references: [...inputs.references.map((dataUri) => ({ dataUri })), ...samples],
  };
}

export async function editedResult(deps: Pick<AppDeps, "db" | "config">, generation: GenerationRow, modelOutput: Buffer): Promise<Buffer> {
  const edit = editOf(generation);
  if (!edit) return modelOutput;
  const files = await editFiles(deps, generation, edit);
  if (!files) return modelOutput;
  if (!edit.keepRest) {
    const source = await sharp(files.original).metadata();
    return sourceFrameOf(modelOutput, { width: source.width ?? 1, height: source.height ?? 1 });
  }
  return composeEditFile(modelOutput, files.original, files.mask, { grow: edit.action !== "remove" });
}
