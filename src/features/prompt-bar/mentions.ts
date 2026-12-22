import { draftMention, draftToCanonical, remapMentions, splitDraft, type MentionKind, type MentionRef } from "@shared/prompt-mentions";
import type { PromptReference } from "./video-draft";

export type MentionContext = { references: readonly PromptReference[]; otherReferences?: readonly PromptReference[] };
export type WirePrompt = { ok: true; prompt: string } | { ok: false; message: string };

export const mentionKindOf = (reference: PromptReference): MentionKind => reference.kind ?? "image";
export const mentionRefsOf = (references: readonly PromptReference[]): MentionRef[] =>
  references.map((reference) => ({ id: reference.id, kind: mentionKindOf(reference) }));

export function adoptOrphanMentions(draft: string, added: PromptReference, known: readonly PromptReference[]): string {
  const parts = splitDraft(draft);
  if (parts.some((part) => part.kind === "ref" && part.id === added.id)) return draft;
  const kind = mentionKindOf(added);
  const knownIds = new Set(known.map((r) => r.id));
  const orphanId = parts.find((part) => part.kind === "ref" && part.of === kind && !knownIds.has(part.id));
  if (!orphanId || orphanId.kind !== "ref") return draft;
  return parts.map((part) => (part.kind === "text" ? part.text : draftMention(part.of, part.id === orphanId.id ? added.id : part.id))).join("");
}

export function elsewhereIds(references: readonly PromptReference[], otherReferences: readonly PromptReference[] = []): Set<string> {
  const here = new Set(references.map((r) => r.id));
  return new Set(otherReferences.map((r) => r.id).filter((id) => !here.has(id)));
}

function activeDraft(draft: string, elsewhere: ReadonlySet<string>): string {
  if (elsewhere.size === 0) return draft;
  let out = "";
  for (const part of splitDraft(draft)) {
    if (part.kind === "ref") {
      if (!elsewhere.has(part.id)) out += draftMention(part.of, part.id);
      else if (out.endsWith(" ")) out = out.slice(0, -1);
    } else {
      out += out === "" || out.endsWith("\n") ? part.text.replace(/^ /, "") : part.text;
    }
  }
  return out.trim();
}

export const promptTextOf = (draft: string, { references, otherReferences }: MentionContext): string =>
  draftToCanonical(activeDraft(draft, elsewhereIds(references, otherReferences)), mentionRefsOf(references)).prompt;

export function wirePromptOf(
  draft: string,
  { references, otherReferences }: MentionContext,
  sentIds: readonly string[],
  kinds?: readonly MentionKind[],
): WirePrompt {
  const refs = mentionRefsOf(references);
  const canonical = draftToCanonical(activeDraft(draft, elsewhereIds(references, otherReferences)), refs);
  if (canonical.missing.length > 0) return { ok: false, message: "В промпте ссылка на убранный референс — нажмите на неё и выберите другой" };
  const remapped = remapMentions(canonical.prompt, refs, sentIds, kinds);
  if (remapped.ok) return remapped;
  return {
    ok: false,
    message: remapped.reason === "unknown"
      ? `${remapped.mention}: такого референса нет`
      : `${remapped.mention} не уйдёт в модель — уберите ссылку или выберите другую модель`,
  };
}
