import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { characterSheets, generationReferences, references, results } from "../db/schema.ts";
import type { AppDeps } from "../deps.ts";
import { logWarning } from "../error-log/index.ts";
import { fileKey, readFile, saveFile } from "../files/index.ts";
import { fitForProvider } from "./resolve.ts";

type ResultRow = typeof results.$inferSelect;
type ReferenceRow = typeof references.$inferSelect;

export async function releaseResultReferences(tx: Tx, deps: AppDeps, result: ResultRow): Promise<string[]> {
  const rows = await tx.select().from(references).where(eq(references.resultId, result.id)).for("update");
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const used = new Set((await tx.selectDistinct({ id: generationReferences.referenceId }).from(generationReferences).where(inArray(generationReferences.referenceId, ids))).map((r) => r.id));
  await tx.delete(characterSheets).where(inArray(characterSheets.referenceId, ids));
  const unused = rows.filter((r) => !used.has(r.id));
  if (unused.length > 0) await tx.delete(references).where(inArray(references.id, unused.map((r) => r.id)));
  for (const row of rows) if (used.has(row.id)) await keepWithOwnFiles(tx, deps, row, result);
  return unused.flatMap((r) => [r.fileKey, r.thumbKey].filter((k): k is string => k !== null));
}

async function keepWithOwnFiles(tx: Tx, deps: AppDeps, row: ReferenceRow, result: ResultRow): Promise<void> {
  const own: Partial<ReferenceRow> = {};
  if (row.kind !== "video") {
    const sourceKey = row.source === "video_frame" ? result.lastFrameKey : result.originalKey;
    const file = sourceKey ? await readFile(deps.config, sourceKey) : null;
    const targetKey = fileKey(row.userId, "reference", row.id, "webp");
    if (file) {
      const data = await fitForProvider(file.data);
      own.mime = "image/webp";
      own.bytes = data.length;
      await saveFile(deps.config, targetKey, data, "image/webp");
      own.fileKey = targetKey;
    } else {
      // CHECK-ограничение references_source_fields требует file_key IS NOT NULL при source = 'upload' (а result_id
      // нельзя оставить из-за FK references_result_id ON DELETE NO ACTION). Файла работы уже нет, поэтому работа всё
      // равно стирается, а референс сохраняет формальный ключ — открывается в подробностях, отправка падает как раньше.
      own.fileKey = row.fileKey ?? targetKey;
      logWarning("references.source_file_missing", `у референса нет файла работы (${sourceKey ? "ключ есть" : "без ключа"})`, {
        module: "references/release", userId: row.userId, details: { referenceId: row.id, resultId: result.id },
      });
    }
  }
  if (!row.thumbKey && result.thumbKey) {
    const thumb = await readFile(deps.config, result.thumbKey);
    if (thumb) {
      own.thumbKey = fileKey(row.userId, "thumb", row.id, path.extname(result.thumbKey).slice(1));
      await saveFile(deps.config, own.thumbKey, thumb.data, thumb.mime);
    }
  }
  await tx
    .update(references)
    .set({ ...own, source: "upload", resultId: null, width: row.width ?? result.width, height: row.height ?? result.height, removedAt: row.removedAt ?? deps.clock.now() })
    .where(eq(references.id, row.id));
}
