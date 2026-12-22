import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { draftMention, labelOf, plainDraftText, splitDraft, splitMentions, type MentionKind, type MentionRef } from "@shared/prompt-mentions";
import { elsewhereIds, mentionKindOf, mentionRefsOf } from "./mentions";
import type { PromptReference } from "./video-draft";

export type PromptEditorHandle = { openMentions: () => void };
type Props = {
  value: string; onChange: (draft: string) => void; references: PromptReference[];
  otherReferences?: PromptReference[]; notSent?: Record<string, string>; placeholder: string; onSubmit: () => void;
};
type Query = { node: Text; start: number; end: number; text: string };
type ChipContext = { refs: readonly MentionRef[]; otherRefs: readonly MentionRef[]; elsewhere: ReadonlySet<string>; notSent: Record<string, string>; thumbs: ReadonlyMap<string, string | null> };

const QUERY_BEFORE_CARET = /(?:^|[\s(«"'])@([\p{L}\p{N}_]{0,12})$/u;
const MENU_WIDTH = 260, MENU_GAP = 6, EDGE = 8;
const chipFaces = new WeakMap<HTMLElement, string>();
const ICONS: Record<MentionKind, string> = {
  image: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 11l3.5-3.5 3 3 2-2L14 12"/></svg>`,
  video: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.5 3.8v8.4l6.8-4.2z"/></svg>`,
  audio: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M6 12V3.5l7-1.5V10.5"/><circle cx="4.5" cy="12" r="1.5"/><circle cx="11.5" cy="10.5" r="1.5"/></svg>`,
};

function serialize(root: HTMLElement): string {
  let out = "";
  const walk = (parent: Node) => {
    parent.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) out += plainDraftText((node as Text).data).replace(/\u00a0/g, " ");
      else if (node instanceof HTMLElement) {
        if (node.dataset.refId) out += draftMention(node.dataset.kind as MentionKind, node.dataset.refId);
        else if (node.tagName === "BR") out += "\n";
        else {
          if ((node.tagName === "DIV" || node.tagName === "P") && out !== "" && !out.endsWith("\n")) out += "\n";
          walk(node);
        }
      }
    });
  };
  walk(root);
  return root.lastChild instanceof HTMLBRElement ? out.slice(0, -1) : out;
}

function drawChip(chip: HTMLElement, label: string, kind: MentionKind, thumb: string | null | undefined) {
  const face = JSON.stringify([label, kind, thumb]);
  if (chipFaces.get(chip) === face) return;
  chipFaces.set(chip, face);
  if (thumb === undefined) return void (chip.textContent = label);
  const picture: HTMLElement = thumb
    ? Object.assign(document.createElement("img"), { src: thumb, alt: "", draggable: false })
    : Object.assign(document.createElement("span"), { innerHTML: ICONS[kind] });
  picture.classList.add("mention__thumb");
  chip.replaceChildren(picture, Object.assign(document.createElement("span"), { className: "mention__at", textContent: "@" }), label.slice(1));
}

function chipLabel(chip: HTMLElement, { refs, otherRefs, elsewhere, notSent, thumbs }: ChipContext) {
  const id = chip.dataset.refId!, kind = chip.dataset.kind as MentionKind;
  const off = elsewhere.has(id);
  const missing = !off && !refs.some((r) => r.id === id);
  const warn = !missing && !off && id in notSent;
  const working = !off && !missing && !warn;
  drawChip(chip, labelOf(off ? otherRefs : refs, kind, id), kind, working ? (thumbs.get(id) ?? null) : undefined);
  chip.classList.toggle("mention--ref", working);
  chip.classList.toggle("mention--off", off);
  chip.classList.toggle("mention--missing", missing);
  chip.classList.toggle("mention--warn", warn);
  const reason = off ? "Референс из другого режима — здесь ссылка не работает и в запуск не уйдёт"
    : missing ? "Этот референс убран из панели — нажмите, чтобы выбрать другой" : notSent[id];
  if (reason) chip.title = reason; else chip.removeAttribute("title");
  chip.tabIndex = 0;
  chip.setAttribute("role", "button");
  chip.setAttribute("aria-haspopup", "listbox");
}

const chipAt = (root: HTMLElement, target: EventTarget | null) => {
  const chip = target instanceof Element ? target.closest<HTMLElement>("[data-ref-id]") : null;
  return chip && root.contains(chip) ? chip : null;
};
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);
const textHtml = (text: string) => escapeHtml(text).split("\n").join("<br>");
const chipHtml = (kind: MentionKind, id: string, label: string) =>
  `<span class="mention" contenteditable="false" data-ref-id="${id}" data-kind="${kind}">${escapeHtml(label)}</span>`;
const insertHtml = (html: string) => document.execCommand("insertHTML", false, html);

function select(range: Range) {
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function caretAtEnd(root: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  select(range);
}

function insertLineBreak(root: HTMLElement) {
  const sel = window.getSelection();
  const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  if (range?.collapsed) {
    const { startContainer: node, startOffset: offset } = range;
    const before = node instanceof Text ? (offset === 0 ? node.previousSibling : null) : node.childNodes[offset - 1];
    const rest = range.cloneRange();
    rest.setEnd(root, root.childNodes.length);
    if (before instanceof HTMLElement && before.dataset.refId && rest.toString() !== "") return insertHtml("\n");
  }
  document.execCommand("insertLineBreak");
}

function render(root: HTMLElement, draft: string) {
  const nodes: Node[] = [];
  for (const part of splitDraft(draft)) {
    if (part.kind === "ref") {
      const chip = Object.assign(document.createElement("span"), { className: "mention", contentEditable: "false" });
      chip.dataset.refId = part.id;
      chip.dataset.kind = part.of;
      nodes.push(chip);
    } else {
      part.text.split("\n").forEach((line, i) => {
        if (i > 0) nodes.push(document.createElement("br"));
        if (line) nodes.push(document.createTextNode(line));
      });
    }
  }
  root.replaceChildren(...nodes);
  if (draft.endsWith("\n")) root.append(document.createElement("br"));
}

export function focusPromptInput() {
  const root = document.getElementById("prompt-input");
  if (!root) return;
  root.focus();
  caretAtEnd(root);
}

function rangeAtPoint(x: number, y: number): Range | null {
  if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
  const pos = (document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint?.(x, y);
  if (!pos) return null;
  const range = document.createRange();
  range.setStart(pos.offsetNode, pos.offset);
  range.collapse(true);
  return range;
}

function queryAtCaret(root: HTMLElement): Query | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const { anchorNode, anchorOffset } = sel;
  if (!(anchorNode instanceof Text) || !root.contains(anchorNode)) return null;
  const match = QUERY_BEFORE_CARET.exec(anchorNode.data.slice(0, anchorOffset));
  return match ? { node: anchorNode, start: anchorOffset - match[1]!.length - 1, end: anchorOffset, text: match[1]! } : null;
}

function matches(label: string, text: string): boolean {
  const q = text.toLowerCase(), name = label.slice(1).toLowerCase();
  return name.startsWith(q) || name.slice(name.indexOf("_") + 1).startsWith(q);
}

function textBeforeCaret(root: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return "";
  const range = sel.getRangeAt(0).cloneRange();
  range.setStart(root, 0);
  return range.toString();
}

export const PromptEditor = forwardRef<PromptEditorHandle, Props>(function PromptEditor(
  { value, onChange, references, otherReferences = [], notSent = {}, placeholder, onSubmit },
  ref,
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState<Query | null>(null);
  const [chipTarget, setChipTarget] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const dismissed = useRef(false);
  const askedByButton = useRef(false);

  const refs = mentionRefsOf(references);
  const otherRefs = mentionRefsOf(otherReferences);
  const thumbs = new Map([...references, ...otherReferences].map((r) => [r.id, r.thumbUrl ?? null]));
  const chips: ChipContext = { refs, otherRefs, elsewhere: elsewhereIds(references, otherReferences), notSent, thumbs };
  const refsKey = JSON.stringify([refs, otherRefs, [...thumbs]]);
  const notSentKey = JSON.stringify(notSent);

  const labeled = references.map((reference, i) => ({ reference, label: labelOf(refs, refs[i]!.kind, reference.id) }));
  const chipKind = chipTarget?.dataset.kind as MentionKind | undefined;
  const items = query
    ? labeled.filter((item) => matches(item.label, query.text))
    : chipKind ? labeled.filter((item) => mentionKindOf(item.reference) === chipKind) : [];
  const hint = query && references.length === 0 && query.text === "" && askedByButton.current
    ? "Сначала добавьте референс — «+» над полем"
    : !query && chipKind && items.length === 0
      ? `Здесь нет ${chipKind === "video" ? "видео" : "картинок"} — добавьте через «+» над полем`
      : null;
  const menuOpen = (query !== null || chipTarget !== null) && (items.length > 0 || hint !== null);

  const emit = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const next = serialize(root);
    if (next !== value) onChange(next);
  }, [onChange, value]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || serialize(root) === value) return;
    render(root, value);
    root.querySelectorAll<HTMLElement>("[data-ref-id]").forEach((c) => chipLabel(c, chips));
    if (document.activeElement === root) caretAtEnd(root);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  useLayoutEffect(() => {
    rootRef.current?.querySelectorAll<HTMLElement>("[data-ref-id]").forEach((c) => chipLabel(c, chips));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refsKey, notSentKey, value]);

  const refreshQuery = useCallback(() => {
    const root = rootRef.current;
    if (!root || document.activeElement !== root) return setQuery(null);
    const next = queryAtCaret(root);
    if (!next || dismissed.current) { askedByButton.current = false; return setQuery(null); }
    setQuery((prev) => {
      if (prev?.node !== next.node || prev.start !== next.start || prev.text !== next.text) setActive(0);
      return next;
    });
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", refreshQuery);
    return () => document.removeEventListener("selectionchange", refreshQuery);
  }, [refreshQuery]);

  const place = useCallback(() => {
    if (!(query || chipTarget) || !menuRef.current) return setPosition(null);
    const caret = query
      ? (() => { const r = document.createRange(); r.setStart(query.node, query.start); r.setEnd(query.node, Math.min(query.start + 1, query.node.length)); return r.getBoundingClientRect(); })()
      : chipTarget!.getBoundingClientRect();
    const vp = window.visualViewport;
    const top0 = vp?.offsetTop ?? 0, left0 = vp?.offsetLeft ?? 0;
    const width = vp?.width ?? window.innerWidth, height = vp?.height ?? window.innerHeight;
    const menuH = menuRef.current.offsetHeight, menuW = Math.min(MENU_WIDTH, width - EDGE * 2);
    const above = caret.top - MENU_GAP - menuH;
    setPosition({
      left: Math.max(left0 + EDGE, Math.min(caret.left, left0 + width - menuW - EDGE)),
      top: above >= top0 + EDGE ? above : Math.min(caret.bottom + MENU_GAP, top0 + height - menuH - EDGE),
    });
  }, [query, chipTarget]);

  useLayoutEffect(() => { if (!menuOpen) setPosition(null); else place(); }, [menuOpen, place, items.length]);

  useEffect(() => {
    if (!menuOpen) return;
    const vp = window.visualViewport;
    vp?.addEventListener("resize", place);
    vp?.addEventListener("scroll", place);
    window.addEventListener("scroll", place, true);
    return () => { vp?.removeEventListener("resize", place); vp?.removeEventListener("scroll", place); window.removeEventListener("scroll", place, true); };
  }, [menuOpen, place]);

  const openChipMenu = (chip: HTMLElement) => {
    setQuery(null);
    setChipTarget(chip);
    const current = labeled.filter((i) => mentionKindOf(i.reference) === chip.dataset.kind).findIndex((i) => i.reference.id === chip.dataset.refId);
    setActive(Math.max(0, current));
  };

  useEffect(() => {
    if (!chipTarget) return;
    chipTarget.setAttribute("aria-expanded", "true");
    return () => chipTarget.setAttribute("aria-expanded", "false");
  }, [chipTarget]);

  const pick = (reference: PromptReference) => {
    const root = rootRef.current;
    if (!root || !(query || chipTarget)) return;
    const kind = mentionKindOf(reference);
    const range = document.createRange();
    if (query) {
      range.setStart(query.node, query.start);
      range.setEnd(query.node, query.end);
      select(range);
      insertHtml(`${chipHtml(kind, reference.id, labelOf(refs, kind, reference.id))} `);
    } else {
      chipTarget!.dataset.refId = reference.id;
      chipTarget!.dataset.kind = kind;
      chipLabel(chipTarget!, chips);
      root.focus();
      range.setStartAfter(chipTarget!);
      select(range);
    }
    askedByButton.current = false;
    setQuery(null);
    setChipTarget(null);
    emit();
  };

  const pickActive = useRef<() => boolean>(() => false);
  pickActive.current = () => {
    const item = menuOpen ? items[active] : undefined;
    if (item) pick(item.reference);
    return item !== undefined;
  };
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType !== "insertParagraph" && e.inputType !== "insertLineBreak") return;
      if (pickActive.current()) return e.preventDefault();
      if (e.inputType === "insertParagraph") { e.preventDefault(); insertLineBreak(root); }
    };
    root.addEventListener("beforeinput", onBeforeInput);
    return () => root.removeEventListener("beforeinput", onBeforeInput);
  }, []);

  useImperativeHandle(ref, () => ({
    openMentions() {
      const root = rootRef.current;
      if (!root) return;
      root.focus();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !root.contains(sel.anchorNode)) caretAtEnd(root);
      askedByButton.current = true;
      dismissed.current = false;
      setChipTarget(null);
      if (queryAtCaret(root)) return refreshQuery();
      document.execCommand("insertText", false, /[^\s(«"']$/u.test(textBeforeCaret(root)) ? " @" : "@");
    },
  }), [refreshQuery]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const chip = chipAt(event.currentTarget, event.target);
    if (chip && !chipTarget && (event.key === "Enter" || event.key === " ") && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      return openChipMenu(chip);
    }
    if (menuOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (items.length > 0) setActive((i) => (i + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey && items[active]) {
        event.preventDefault();
        return pick(items[active]!.reference);
      }
      if (event.key === "Escape") {
        event.preventDefault();
        dismissed.current = query !== null;
        askedByButton.current = false;
        setQuery(null);
        setChipTarget(null);
        return;
      }
    }
    if (chip) { if (event.key === "Enter" || event.key === " ") event.preventDefault(); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) onSubmit();
      else insertLineBreak(event.currentTarget);
    }
  };

  const insertText = (raw: string) => {
    const text = plainDraftText(raw.replace(/\r\n?/g, "\n"));
    if (!text) return;
    insertHtml(splitMentions(text).map((part) => {
      if (part.kind === "text") return textHtml(part.text);
      const id = refs.filter((r) => r.kind === part.of)[part.number - 1]?.id;
      return id ? chipHtml(part.of, id, labelOf(refs, part.of, id)) : textHtml(part.text);
    }).join(""));
    emit();
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.clipboardData.files.length > 0) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) insertText(e.clipboardData.getData("text/plain"));
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer.files.length > 0 || !e.dataTransfer.types.includes("text/plain")) return;
    e.preventDefault();
    const range = rangeAtPoint(e.clientX, e.clientY);
    if (!range || !rootRef.current?.contains(range.startContainer)) return;
    rootRef.current.focus();
    select(range);
    insertText(e.dataTransfer.getData("text/plain"));
  };

  return (
    <>
      <div
        ref={rootRef} id="prompt-input" className="prompt-bar__input" role="textbox" aria-multiline="true" aria-label="Промпт"
        data-reload-safe aria-placeholder={placeholder} aria-autocomplete="list" aria-expanded={menuOpen}
        aria-controls={menuOpen ? "prompt-mentions" : undefined} aria-activedescendant={menuOpen && items[active] ? `prompt-mention-${active}` : undefined}
        data-placeholder={placeholder} data-empty={value === "" || undefined} contentEditable suppressContentEditableWarning spellCheck
        onInput={() => { dismissed.current = false; setChipTarget(null); emit(); refreshQuery(); }}
        onKeyDown={onKeyDown}
        onClick={(e) => { const c = chipAt(e.currentTarget, e.target); if (c) openChipMenu(c); else setChipTarget(null); }}
        onPaste={onPaste} onDrop={onDrop}
        onBlur={(e) => { setQuery(null); if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setChipTarget(null); }}
      />
      {menuOpen && createPortal(
        <div
          ref={menuRef} id="prompt-mentions" className="mention-menu" role="listbox"
          aria-label={chipTarget ? "Сменить референс" : "Ссылка на референс"} data-testid="mention-menu"
          style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
        >
          {hint && <p className="mention-menu__hint">{hint}</p>}
          {items.map((item, i) => (
            <div
              key={item.reference.id} id={`prompt-mention-${i}`} role="option" aria-selected={i === active} className="mention-menu__item"
              onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onPointerEnter={() => setActive(i)} onClick={() => pick(item.reference)}
            >
              <span className="mention-menu__thumb">{item.reference.thumbUrl && <img src={item.reference.thumbUrl} alt="" />}</span>
              <span className="mention-menu__name">{item.label}</span>
              <span className="mention-menu__note">
                {notSent[item.reference.id] ? "не уйдёт в модель" : item.reference.kind === "video" ? "видео" : item.reference.kind === "audio" ? "аудио" : ""}
              </span>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
});
