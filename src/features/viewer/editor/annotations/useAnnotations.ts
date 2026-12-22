import { useCallback, useEffect, useRef, useState } from "react";
import type { CropFrame } from "@shared/crop";
import type { AnnotationFont } from "@shared/photo-edit/annotation-text";
import { MAX_ANNOTATIONS, type Annotation, type AnnotationColor, type AnnotationPoint, type ImageSize } from "@shared/photo-edit/annotations";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import { useCanvasDeleteUndo } from "../editor-shared";
import {
  canUndoNotes, createNote, DEFAULT_NOTE_STYLE, endTextInput, lineWidthFor, nearestStep, notesOf, pushHistory,
  removeNote, restyle, restyleInInput, textSizeFor, textStep, typedText, undoNotes, withNotes,
  type LineStep, type NoteStyle, type NoteTool, type TextSession, type TextStep,
} from "./annotation-draft";

export type AnnotationsController = ReturnType<typeof useAnnotations>;

export function useAnnotations({
  recipe, onRecipe, frame, image, font, fontFailed, retryFont, fontStale, open, locked,
}: {
  recipe: EditRecipe; onRecipe: (change: (recipe: EditRecipe) => EditRecipe) => void;
  frame: CropFrame; image: ImageSize; font: AnnotationFont | null;
  fontFailed: boolean; retryFont: () => void; fontStale: boolean; open: boolean; locked: boolean;
}) {
  const notes = notesOf(recipe);
  const listRef = useRef(notes);
  listRef.current = notes;
  const [tool, setTool] = useState<NoteTool>("arrow");
  const [style, setStyle] = useState<NoteStyle>(DEFAULT_NOTE_STYLE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [past, setPastState] = useState<Annotation[][]>([]);
  const pastRef = useRef(past);
  const setPast = useCallback((next: Annotation[][] | ((p: Annotation[][]) => Annotation[][])) => {
    pastRef.current = typeof next === "function" ? next(pastRef.current) : next;
    setPastState(pastRef.current);
  }, []);
  const [editing, setEditingState] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  const setEditing = useCallback((id: string | null) => { editingRef.current = id; setEditingState(id); }, []);
  const [dropped, setDropped] = useState<string[]>([]);
  const [clipped, setClipped] = useState(false);
  const textInput = useRef<HTMLTextAreaElement | null>(null);
  const gestureBase = useRef<Annotation[] | null>(null);
  const textBase = useRef<Annotation[] | null>(null);

  const resetText = useCallback(() => { textBase.current = null; setEditing(null); setDropped([]); setClipped(false); }, [setEditing]);
  const put = useCallback((list: Annotation[]) => { listRef.current = list; onRecipe((r) => withNotes(r, list)); }, [onRecipe]);
  const commit = useCallback((next: Annotation[]) => { setPast((p) => pushHistory(p, listRef.current)); put(next); }, [put, setPast]);
  const selected = notes.find((note) => note.id === selectedId) ?? null;
  const session = (): TextSession | null => (editingRef.current && textBase.current ? { id: editingRef.current, base: textBase.current } : null);
  const startText = useCallback((id: string) => { textBase.current = listRef.current; setEditing(id); }, [setEditing]);

  const finishText = useCallback(() => {
    const id = editingRef.current, base = textBase.current;
    resetText();
    if (!id) return;
    const done = endTextInput(listRef.current, base, id);
    if (done.list !== listRef.current) {
      put(done.list);
      setSelectedId((cur) => (cur === id ? null : cur));
    }
    if (done.step) setPast((p) => pushHistory(p, done.step!));
  }, [put, resetText, setPast]);

  const select = useCallback((id: string | null) => {
    if (editingRef.current && editingRef.current === id) return;
    if (editingRef.current) finishText();
    setSelectedId(id);
    const note = listRef.current.find((n) => n.id === id);
    if (note?.kind === "text") startText(note.id);
  }, [finishText, startText]);

  useEffect(() => {
    if (open) return;
    finishText();
    setSelectedId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const applyToSelected = (change: { color?: AnnotationColor; width?: number; size?: number }) => {
    if (!selected) return;
    const next = restyle(selected, change);
    if (JSON.stringify(next) === JSON.stringify(selected)) return;
    const list = listRef.current.map((n) => (n.id === selected.id ? next : n));
    const typing = editingRef.current === selected.id ? session() : null;
    if (!typing) return commit(list);
    const done = restyleInInput(listRef.current, typing, list);
    for (const step of done.steps) setPast((p) => pushHistory(p, step));
    textBase.current = done.base;
    put(list);
  };

  const remove = () => {
    if (!selected) return;
    const done = removeNote(listRef.current, selected.id, editingRef.current === selected.id ? textBase.current : null);
    resetText();
    setSelectedId(null);
    for (const step of done.steps) setPast((p) => pushHistory(p, step));
    put(done.list);
  };

  const focusText = () => {
    if (selected?.kind !== "text" || editingRef.current === selected.id) return;
    if (editingRef.current) finishText();
    startText(selected.id);
  };

  const blurText = () => {
    const note = listRef.current.find((n) => n.id === editingRef.current);
    if (!(note?.kind === "text" && !note.text.trim())) finishText();
  };

  const clear = () => { gestureBase.current = null; resetText(); setSelectedId(null); setPast([]); put([]); };

  const undo = () => {
    const before = listRef.current;
    const next = undoNotes(before, pastRef.current, session());
    if (editingRef.current) resetText();
    setPast(next.past);
    if (next.list === before) return;
    put(next.list);
    setSelectedId((id) => (next.list.some((n) => n.id === id) ? id : null));
  };

  useCanvasDeleteUndo(open && !locked, remove, undo);

  const full = notes.length >= MAX_ANNOTATIONS;
  const step = selected ? nearestStep(selected, frame, image) : null;

  return {
    notes, tool, style, selected, select, editing, textInput, dropped, clipped,
    focusText, blurText, finishText, remove, clear, undo, full, frame, image, font, fontFailed, retryFont, fontStale,
    canUndo: canUndoNotes(notes, past, session()),
    lineStep: selected && selected.kind !== "text" ? (step as LineStep) : style.line,
    textStep: selected?.kind === "text" ? (step as TextStep) : style.text,
    onTool: (next: NoteTool) => { setTool(next); select(null); },
    setColor: (color: AnnotationColor) => { setStyle((s) => ({ ...s, color })); applyToSelected({ color }); },
    setLine: (line: LineStep) => { setStyle((s) => ({ ...s, line })); applyToSelected({ width: lineWidthFor(line, frame, image) }); },
    setText: (text: TextStep) => { setStyle((s) => ({ ...s, text })); applyToSelected({ size: textSizeFor(text, frame, image) }); },
    begin: () => {
      const typing = session();
      gestureBase.current = listRef.current;
      if (!typing) return;
      const note = listRef.current.find((n) => n.id === typing.id);
      if (note?.kind === "text" && !note.text.trim()) { gestureBase.current = null; return; }
      const typed = textStep(listRef.current, typing);
      if (typed) setPast((p) => pushHistory(p, typed));
      textBase.current = null;
    },
    live: (change: (list: Annotation[]) => Annotation[]) => put(change(listRef.current)),
    end: () => {
      const base = gestureBase.current;
      gestureBase.current = null;
      if (base && base !== listRef.current && JSON.stringify(base) !== JSON.stringify(listRef.current)) setPast((p) => pushHistory(p, base));
      if (editingRef.current && !textBase.current) textBase.current = listRef.current;
    },
    add: (kind: NoteTool, from: AnnotationPoint, to: AnnotationPoint) => {
      if (full || (kind === "text" && !font)) return;
      if (editingRef.current) finishText();
      const note = createNote(kind, from, to, style, frame, image, listRef.current);
      if (kind === "text") { startText(note.id); put([...listRef.current, note]); }
      else commit([...listRef.current, note]);
      setSelectedId(note.id);
    },
    typeText: (value: string) => {
      const id = editingRef.current;
      if (!id || !font) return;
      const { text, dropped: removed, clipped: cut } = typedText(value, font);
      setDropped(removed);
      setClipped(cut);
      put(listRef.current.map((n) => (n.id === id && n.kind === "text" ? { ...n, text } : n)));
    },
  };
}
