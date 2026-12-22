// Ссылки на референсы в промпте (@Image_N, @Video_N, @Audio_N) и разметка черновика панели.

export type MentionKind = "image" | "video" | "audio";
export const MENTION_NAMES: Record<MentionKind, string> = { image: "Image", video: "Video", audio: "Audio" };
const LEGACY_NAMES: Record<MentionKind, string[]> = { image: [], video: [], audio: [] };
const KINDS: readonly MentionKind[] = ["image", "video", "audio"];

export const mentionLabel = (kind: MentionKind, number: number): string => `@${MENTION_NAMES[kind]}_${number}`;
export const missingMention = (kind: MentionKind): string => `@${MENTION_NAMES[kind]}_?`;

const namesOf = (kind: MentionKind) => [MENTION_NAMES[kind], ...LEGACY_NAMES[kind]].join("|");
const ANY_NAME = `(?:${KINDS.map(namesOf).join("|")})_[1-9]\\d*`;
const MENTION = new RegExp(
  `(?<=^|[^\\p{L}\\p{N}_@]|(?<![\\p{L}\\p{N}_@])@${ANY_NAME})@(?:${KINDS.map((k) => `(${namesOf(k)})`).join("|")})_([1-9]\\d*)(?![\\p{L}\\p{N}_])`,
  "giu",
);
const DRAFT_MENTION = /\uE000(image|video|audio):([0-9a-f-]{36})\uE001/g;

export const draftMention = (kind: MentionKind, id: string): string => `\uE000${kind}:${id}\uE001`;
export const plainDraftText = (text: string): string => text.replace(/[\uE000\uE001]/g, "");

export type MentionPart = { kind: "text"; text: string } | { kind: "mention"; of: MentionKind; number: number; text: string };
export type DraftPart = { kind: "text"; text: string } | { kind: "ref"; of: MentionKind; id: string };
export type MentionRef = { id: string; kind: MentionKind };
export type RemapResult =
  | { ok: true; prompt: string }
  | { ok: false; mention: string; of: MentionKind; reason: "unknown" | "not_sent"; count: number };

function split<T>(text: string, pattern: RegExp, part: (match: RegExpMatchArray) => T): ({ kind: "text"; text: string } | T)[] {
  const parts: ({ kind: "text"; text: string } | T)[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    parts.push(part(match));
    last = match.index + match[0].length;
  }
  if (last < text.length || parts.length === 0) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

export const splitMentions = (text: string): MentionPart[] =>
  split(text, MENTION, (m) => ({ kind: "mention" as const, of: KINDS[m.slice(1, 1 + KINDS.length).findIndex(Boolean)]!, number: Number(m[1 + KINDS.length]), text: m[0] }));

export const splitDraft = (draft: string): DraftPart[] =>
  split(draft, DRAFT_MENTION, (m) => ({ kind: "ref" as const, of: m[1] as MentionKind, id: m[2]! }));

export const hasMentions = (text: string): boolean => splitMentions(text).some((p) => p.kind === "mention");

const idsOfKind = (refs: readonly MentionRef[], kind: MentionKind) => refs.filter((r) => r.kind === kind).map((r) => r.id);

export function labelOf(refs: readonly MentionRef[], kind: MentionKind, id: string): string {
  const ref = refs.find((c) => c.id === id);
  return ref ? mentionLabel(ref.kind, idsOfKind(refs, ref.kind).indexOf(id) + 1) : missingMention(kind);
}

const uniqueRefs = (refs: readonly MentionRef[]) => refs.filter((r, i) => refs.findIndex((o) => o.id === r.id) === i);

export function remapMentions(
  prompt: string,
  asked: readonly MentionRef[],
  sent: readonly string[],
  kinds: readonly MentionKind[] = KINDS,
): RemapResult {
  const sentRefs = uniqueRefs(asked.filter((r) => sent.includes(r.id)));
  let out = "";
  for (const part of splitMentions(prompt)) {
    if (part.kind === "text" || !kinds.includes(part.of)) { out += part.text; continue; }
    const ofKind = idsOfKind(asked, part.of);
    const id = ofKind[part.number - 1];
    const label = mentionLabel(part.of, part.number);
    if (id === undefined) return { ok: false, mention: label, of: part.of, reason: "unknown", count: ofKind.length };
    if (!sent.includes(id)) return { ok: false, mention: label, of: part.of, reason: "not_sent", count: ofKind.length };
    out += labelOf(sentRefs, part.of, id);
  }
  return { ok: true, prompt: out };
}

export function draftToCanonical(draft: string, refs: readonly MentionRef[]): { prompt: string; missing: string[] } {
  const missing: string[] = [];
  const prompt = splitDraft(draft)
    .map((p) => {
      if (p.kind === "text") return p.text;
      if (!refs.some((r) => r.id === p.id)) missing.push(p.id);
      return labelOf(refs, p.of, p.id);
    })
    .join("");
  return { prompt, missing };
}

export const canonicalToDraft = (prompt: string, refs: readonly MentionRef[]): string =>
  splitMentions(prompt)
    .map((p) => {
      if (p.kind === "text") return p.text;
      const id = idsOfKind(refs, p.of)[p.number - 1];
      return id === undefined ? p.text : draftMention(p.of, id);
    })
    .join("");
