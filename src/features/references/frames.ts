import type { Reference } from "@shared/api/references";
import type { VideoModel } from "@shared/video-types";
import { promptBar } from "@/features/prompt-bar/store";
import { checkFrame, checkReferenceFile, frameSlotProblem, storedSize } from "./checks";
import { referenceFromResult } from "./from-result";
import { promptReferenceOf, readImageSize, uploadFile, whileChecking } from "./uploads";

const latestChoice = { first: 0, last: 0 };
let choices = 0;

function choose(slot: "first" | "last"): () => boolean {
  const choice = ++choices;
  latestChoice[slot] = choice;
  return () => latestChoice[slot] === choice;
}

function frameProblem(model: VideoModel | null, image: { width: number; height: number; bytes?: number | null }): string | null {
  if (!model) return null;
  const check = checkFrame(model, { ...storedSize(image), bytes: typeof image.bytes === "number" ? image.bytes : undefined });
  return check.ok ? null : check.message;
}

function checkSlot(slot: "first" | "last") {
  const model = promptBar.videoModel();
  const problem = model && frameSlotProblem(model, slot);
  if (problem) throw new Error(problem);
}

function placeFrame(reference: Reference, slot: "first" | "last") {
  checkSlot(slot);
  const problem = frameProblem(promptBar.videoModel(), reference);
  if (problem) throw new Error(problem);
  promptBar.setFrame(slot, promptReferenceOf(reference));
  promptBar.setMode("video");
}

export function setReferenceAsFrame(reference: Reference, slot: "first" | "last"): void {
  choose(slot);
  placeFrame(reference, slot);
}

export function removeFrame(slot: "first" | "last"): void {
  choose(slot);
  promptBar.clearFrame(slot);
}

export async function addResultAsFrame(resultId: string, slot: "first" | "last", from: "image" | "video-last-frame"): Promise<void> {
  checkSlot(slot);
  const latest = choose(slot);
  const reference = await referenceFromResult(resultId, from === "video-last-frame" ? "last" : undefined);
  if (latest()) placeFrame(reference, slot);
}

export async function addFrameFile(slot: "first" | "last", file: File, onError: (message: string) => void): Promise<void> {
  const fileCheck = checkReferenceFile(file);
  if (!fileCheck.ok) return onError(`${file.name}: ${fileCheck.message}`);
  const latest = choose(slot);
  const size = await whileChecking(readImageSize(file));
  if (!latest()) return;
  const early = size && frameProblem(promptBar.videoModel(), size);
  if (early) return onError(early);
  await uploadFile(file, onError, (reference) => {
    if (!latest()) return;
    const problem = frameProblem(promptBar.videoModel(), reference);
    if (problem) return onError(problem);
    promptBar.setFrame(slot, promptReferenceOf(reference));
  }, slot);
}
