import type { Reference } from "@shared/api/references";
import { promptBar } from "@/features/prompt-bar/store";
import { api } from "@/lib/api";
import { promptReferenceOf, whileChecking } from "./uploads";

export const RESULT_DRAG_TYPE = "application/x-inkocreator-result";

export const resultAsReference = (resultId: string, frame?: "last") =>
  api<Reference>("/api/references/from-result", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resultId, ...(frame ? { frame } : {}) }),
  });

export const referenceFromResult = (resultId: string, frame?: "last") => whileChecking(resultAsReference(resultId, frame));

export async function addResultAsReference(resultId: string): Promise<void> {
  promptBar.addReference(promptReferenceOf(await referenceFromResult(resultId)));
}
