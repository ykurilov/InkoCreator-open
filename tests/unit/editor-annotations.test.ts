import { describe, expect, it } from "vitest";
import { ANNOTATION_FONT } from "@shared/photo-edit/annotation-font";
import { LINE_WIDTH, normalizeAnnotations, type Annotation } from "@shared/photo-edit/annotations";
import { editOf, startDraft } from "@/features/viewer/editor/draft";
import {
  createNote,
  degenerate,
  dragHandle,
  endTextInput,
  handlesOf,
  hitNote,
  HISTORY_LIMIT,
  lineWidthFor,
  moveNote,
  nearestStep,
  notesOf,
  pushHistory,
  removeNote,
  restyle,
  restyleInInput,
  textSizeFor,
  tooSmall,
  typedText,
  undoNotes,
  canUndoNotes,
  textStep,
  withNotes,
  DEFAULT_NOTE_STYLE,
} from "@/features/viewer/editor/annotations/annotation-draft";
import { LINE_STEPS, TEXT_STEPS } from "@shared/photo-edit/annotations";
import { fontLoader } from "@/features/viewer/editor/annotations/useAnnotationFont";

// Пометки в редакторе (specs/020-image-annotations): чистая логика черновика — создание, перемещение, ручки,
// попадание пальцем или мышью, история отмены. Интерфейс только вызывает эти функции.

const IMAGE = { width: 2000, height: 1000 };
const WHOLE = { left: 0, top: 0, width: 2000, height: 1000 };
const arrow: Annotation = { id: "a", kind: "arrow", from: { x: 0.1, y: 0.5 }, to: { x: 0.5, y: 0.5 }, color: "red", width: 0.005 };
const rect: Annotation = { id: "r", kind: "rect", from: { x: 0.6, y: 0.2 }, to: { x: 0.9, y: 0.8 }, color: "yellow", width: 0.004 };
const text: Annotation = { id: "t", kind: "text", at: { x: 0.1, y: 0.1 }, text: "Кот", color: "white", size: 0.05 };

describe("рецепт и пометки", () => {
  it("withNotes кладёт список в рецепт, пустой — убирает ключ; остальное в рецепте не трогает", () => {
    const recipe = withNotes({ v: 2, global: { exposure: 10 } }, [arrow]);
    expect(recipe).toEqual({ v: 2, global: { exposure: 10 }, annotations: [arrow] });
    expect(notesOf(recipe)).toEqual([arrow]);
    expect(withNotes(recipe, [])).toEqual({ v: 2, global: { exposure: 10 } });
    expect(notesOf({ v: 2 })).toEqual([]);
  });
});

describe("толщина и размер от видимого кадра", () => {
  it("ступень — доля длинной стороны кадра, в рецепте — доля длинной стороны исходной", () => {
    const medium = LINE_STEPS.find((s) => s.id === "medium")!.share;
    expect(lineWidthFor("medium", WHOLE, IMAGE)).toBeCloseTo(medium);
    // Кадр вдвое меньше — линия в долях исходной вдвое тоньше, на экране та же.
    expect(lineWidthFor("medium", { left: 0, top: 0, width: 1000, height: 500 }, IMAGE)).toBeCloseTo(medium / 2);
    expect(textSizeFor("large", WHOLE, IMAGE)).toBeCloseTo(TEXT_STEPS.find((s) => s.id === "large")!.share);
    // Крошечный кадр — не тоньше видимого в файле (1 px исходной) и не тоньше предела схемы.
    expect(lineWidthFor("thin", { left: 0, top: 0, width: 10, height: 10 }, IMAGE)).toBe(1 / 2000);
    expect(lineWidthFor("thin", { left: 0, top: 0, width: 10, height: 10 }, { width: 20000, height: 10000 })).toBe(LINE_WIDTH.min);
  });

  it("тесный кадр (300 px из 6000): три размера подписи и три толщины линии — разные", () => {
    const image = { width: 6000, height: 4000 };
    const tight = { left: 2000, top: 1000, width: 300, height: 300 };
    expect(new Set(TEXT_STEPS.map((s) => textSizeFor(s.id, tight, image))).size).toBe(3);
    expect(new Set(LINE_STEPS.map((s) => lineWidthFor(s.id, tight, image))).size).toBe(3);
    expect(nearestStep({ ...text, size: textSizeFor("large", tight, image) }, tight, image)).toBe("large");
  });

  it("в крошечном кадре линия не тоньше 1 px, подпись не мельче 6 px исходной — в файле их видно", () => {
    const image = { width: 6000, height: 4000 };
    const tiny = { left: 100, top: 100, width: 60, height: 40 };
    expect(lineWidthFor("thin", tiny, image) * 6000).toBeGreaterThanOrEqual(1);
    expect(textSizeFor("small", tiny, image) * 6000).toBeGreaterThanOrEqual(6);
  });

  it("ступень выбранной пометки — ближайшая к её толщине", () => {
    expect(nearestStep({ ...arrow, width: lineWidthFor("thick", WHOLE, IMAGE) }, WHOLE, IMAGE)).toBe("thick");
    expect(nearestStep({ ...text, size: textSizeFor("small", WHOLE, IMAGE) }, WHOLE, IMAGE)).toBe("small");
  });
});

describe("создание", () => {
  it("стрелка и рамка — от точки нажатия до точки отпускания, стиль — текущий, id без повторов", () => {
    const made = createNote("arrow", { x: 0.2, y: 0.2 }, { x: 0.4, y: 0.3 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, [arrow]);
    expect(made).toMatchObject({ kind: "arrow", from: { x: 0.2, y: 0.2 }, to: { x: 0.4, y: 0.3 }, color: DEFAULT_NOTE_STYLE.color, width: lineWidthFor(DEFAULT_NOTE_STYLE.line, WHOLE, IMAGE) });
    expect(made.id).not.toBe(arrow.id);
    const box = createNote("rect", { x: 0.2, y: 0.2 }, { x: 0.4, y: 0.3 }, { ...DEFAULT_NOTE_STYLE, color: "blue" }, WHOLE, IMAGE, []);
    expect(box).toMatchObject({ kind: "rect", color: "blue" });
  });

  it("подпись — пустая, в точке нажатия, размер по текущей ступени", () => {
    const made = createNote("text", { x: 0.3, y: 0.4 }, { x: 0.3, y: 0.4 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, []);
    expect(made).toMatchObject({ kind: "text", at: { x: 0.3, y: 0.4 }, text: "", size: textSizeFor(DEFAULT_NOTE_STYLE.text, WHOLE, IMAGE) });
  });

  it("слишком короткий жест — не стрелка и не рамка (это касание)", () => {
    // 8 точек экрана при картинке на 1000 точек шириной.
    expect(tooSmall({ x: 0.5, y: 0.5 }, { x: 0.502, y: 0.5 }, IMAGE, 2)).toBe(true);
    expect(tooSmall({ x: 0.5, y: 0.5 }, { x: 0.52, y: 0.5 }, IMAGE, 2)).toBe(false);
  });
});

describe("перемещение и ручки", () => {
  it("сдвиг двигает все точки и не выводит пометку за картинку", () => {
    expect(moveNote(arrow, 0.1, 0.1)).toMatchObject({ from: { x: 0.2, y: 0.6 }, to: { x: 0.6, y: 0.6 } });
    // Правый край рамки не уходит дальше 1: вся рамка останавливается.
    expect(moveNote(rect, 0.5, 0)).toMatchObject({ from: { x: 0.7, y: 0.2 }, to: { x: 1, y: 0.8 } });
    expect(moveNote(text, -1, -1)).toMatchObject({ at: { x: 0, y: 0 } });
  });

  it("ручки: у стрелки — концы, у рамки — четыре угла, у подписи — нет", () => {
    expect(handlesOf(arrow).map((h) => h.id)).toEqual(["from", "to"]);
    expect(handlesOf(rect).map((h) => h.id)).toEqual(["tl", "tr", "bl", "br"]);
    expect(handlesOf(text)).toEqual([]);
  });

  it("угол рамки тянет свои стороны, конец стрелки — свой конец", () => {
    expect(dragHandle(rect, "tr", { x: 0.95, y: 0.1 })).toMatchObject({ from: { x: 0.6, y: 0.1 }, to: { x: 0.95, y: 0.8 } });
    expect(dragHandle(arrow, "to", { x: 0.7, y: 0.9 })).toMatchObject({ from: arrow.from, to: { x: 0.7, y: 0.9 } });
    expect(dragHandle(arrow, "from", { x: 2, y: -1 })).toMatchObject({ from: { x: 1, y: 0 } });
  });

  it("restyle меняет цвет и толщину или размер по виду пометки", () => {
    expect(restyle(arrow, { color: "green", width: 0.01, size: 0.1 })).toEqual({ ...arrow, color: "green", width: 0.01 });
    expect(restyle(text, { size: 0.1 })).toEqual({ ...text, size: 0.1 });
  });
});

describe("вырожденные стрелка и рамка", () => {
  it("рамка без высоты или ширины и стрелка из одной точки — не пометка; так же решает сохранение", () => {
    const flat = createNote("rect", { x: 0.1, y: 0.5 }, { x: 0.6, y: 0.5 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, []);
    // Разница меньше шага округления — после него та же точка.
    const almost = createNote("rect", { x: 0.1, y: 0.50001 }, { x: 0.6, y: 0.50004 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, []);
    const dot = createNote("arrow", { x: 0.3, y: 0.3 }, { x: 0.30001, y: 0.3 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, []);
    const line = createNote("arrow", { x: 0.1, y: 0.5 }, { x: 0.6, y: 0.5 }, DEFAULT_NOTE_STYLE, WHOLE, IMAGE, []);
    for (const note of [flat, almost, dot, rect, arrow, line, text]) expect(degenerate(note), note.id).toBe(normalizeAnnotations([note]) === undefined);
    expect([flat, almost, dot].every(degenerate)).toBe(true);
    expect([rect, arrow, line, text].some(degenerate)).toBe(false);
  });

  it("угол рамки дотянули до противоположной стороны — рамка вырождается", () => {
    expect(degenerate(dragHandle(rect, "br", { x: 0.95, y: 0.2 }))).toBe(true);
    expect(degenerate(dragHandle(arrow, "to", arrow.from))).toBe(true);
  });
});

describe("попадание", () => {
  const list = [arrow, rect, text];
  it("по линии стрелки, по краю рамки, внутри подписи; мимо — null", () => {
    expect(hitNote(list, { x: 600, y: 505 }, IMAGE, ANNOTATION_FONT, 10)).toBe("a");
    expect(hitNote(list, { x: 1205, y: 500 }, IMAGE, ANNOTATION_FONT, 10)).toBe("r");
    // Середина рамки пустая: сквозь неё можно рисовать.
    expect(hitNote(list, { x: 1500, y: 500 }, IMAGE, ANNOTATION_FONT, 10)).toBeNull();
    expect(hitNote(list, { x: 230, y: 130 }, IMAGE, ANNOTATION_FONT, 10)).toBe("t");
    expect(hitNote(list, { x: 1900, y: 950 }, IMAGE, ANNOTATION_FONT, 10)).toBeNull();
  });

  it("сверху — последняя нарисованная", () => {
    const top = { ...arrow, id: "b" };
    expect(hitNote([arrow, top], { x: 600, y: 500 }, IMAGE, ANNOTATION_FONT, 10)).toBe("b");
  });
});

describe("история отмены", () => {
  it("до 50 шагов, старые уходят", () => {
    let past: Annotation[][] = [];
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) past = pushHistory(past, [{ ...arrow, id: `n${i}` }]);
    expect(past).toHaveLength(HISTORY_LIMIT);
    expect(past[0]![0]!.id).toBe("n5");
  });
});

describe("ввод подписи и отмена", () => {
  const typed = (list: Annotation[], value: string) => list.map((n) => (n.id === "t" && n.kind === "text" ? { ...n, text: value } : n));

  it("новая подпись: с текстом — один шаг (к списку без неё), пустая — исчезает без следа", () => {
    const base = [arrow];
    const done = endTextInput(typed([arrow, { ...text, text: "" }], "Сюда"), base, "t");
    expect(done.list).toEqual([arrow, { ...text, text: "Сюда" }]);
    expect(done.step).toEqual(base);
    expect(endTextInput([arrow, { ...text, text: " " }], base, "t")).toEqual({ list: [arrow], step: null });
  });

  it("существующая подпись стёрта до пустой — удаляется, но «Отменить» её возвращает", () => {
    const base = [arrow, text];
    const done = endTextInput(typed(base, ""), base, "t");
    expect(done.list).toEqual([arrow]);
    expect(done.step).toEqual(base);
  });

  it("текст не менялся — шага нет", () => {
    expect(endTextInput([arrow, text], [arrow, text], "t")).toEqual({ list: [arrow, text], step: null });
  });

  it("«Удалить» только что набранной подписи: первая отмена возвращает её с текстом, вторая — убирает", () => {
    const base = [arrow];
    const list = [arrow, { ...text, text: "Сюда" }];
    const removed = removeNote(list, "t", base);
    expect(removed.list).toEqual([arrow]);
    expect(removed.steps).toEqual([base, list]);
  });

  it("«Удалить» новой пустой подписи — без следа; вне ввода — один шаг", () => {
    expect(removeNote([arrow, { ...text, text: "" }], "t", [arrow])).toEqual({ list: [arrow], steps: [] });
    expect(removeNote([arrow, text], "a", null)).toEqual({ list: [text], steps: [[arrow, text]] });
  });
});

describe("правка для сохранения", () => {
  it("пустая новая подпись в правку не попадает: до и после конца ввода правка та же (повтор — тот же ключ)", () => {
    const item = { id: "00000000-0000-4000-8000-000000000001", ...IMAGE };
    const draft = startDraft(item);
    const blank: Annotation = { ...text, id: "t2", text: "" };
    const typing = { ...draft, recipe: withNotes(draft.recipe, [arrow, blank]) };
    const done = { ...draft, recipe: withNotes(draft.recipe, endTextInput([arrow, blank], [arrow], "t2").list) };
    expect(JSON.stringify(editOf(item, typing))).toBe(JSON.stringify(editOf(item, done)));
  });
});

describe("«Отменить»: один шаг на одно действие", () => {
  const blank: Annotation = { ...text, text: "" };

  it("первая подпись во время ввода: отменить можно, хотя история пуста; отмена убирает её", () => {
    const session = { id: "t", base: [] };
    expect(canUndoNotes([text], [], session)).toBe(true);
    expect(undoNotes([text], [], session)).toEqual({ list: [], past: [] });
    // Выбрали подпись и ничего не меняли — отменять нечего.
    expect(canUndoNotes([text], [], { id: "t", base: [text] })).toBe(false);
  });

  it("пустая новая подпись: «Отменить» убирает только её, стрелка до неё остаётся", () => {
    const past = [[]];
    expect(canUndoNotes([arrow, blank], past, { id: "t", base: [arrow] })).toBe(true);
    expect(undoNotes([arrow, blank], past, { id: "t", base: [arrow] })).toEqual({ list: [arrow], past });
  });

  it("набранный текст — один шаг; без ввода — последний шаг истории", () => {
    const typedNote = { ...text, text: "Сюда" };
    expect(undoNotes([arrow, typedNote], [[]], { id: "t", base: [arrow, text] })).toEqual({ list: [arrow, text], past: [[]] });
    expect(undoNotes([arrow, text], [[], [arrow]], null)).toEqual({ list: [arrow], past: [[]] });
    expect(undoNotes([arrow], [], null)).toEqual({ list: [arrow], past: [] });
  });

  it("сдвиг подписи, затем правка текста: две отмены — сначала текст, потом сдвиг; пустых шагов нет", () => {
    // Подпись выбрали касанием и тут же потянули: ввод начат со списка до сдвига.
    const before = [arrow, text];
    const moved = [arrow, moveNote(text, 0.1, 0)];
    // Жест посреди ввода: набранное до жеста — свой шаг (тут ничего), жест — свой, ввод идёт дальше от сдвинутой.
    expect(textStep(before, { id: "t", base: before })).toBeNull();
    let past = pushHistory([], before);
    const edited = moved.map((n) => (n.kind === "text" ? { ...n, text: "Кот!" } : n));
    let state = undoNotes(edited, past, { id: "t", base: moved });
    expect(state.list).toEqual(moved);
    past = state.past;
    state = undoNotes(state.list, past, null);
    expect(state).toEqual({ list: before, past: [] });
  });

  it("цвет, затем размер выбранной подписи без ввода текста — два шага: «Отменить» снимает только размер", () => {
    // Подпись выбрали щелчком по фото: ввод открыт, но текст не трогали.
    const red = { ...text, color: "red" as const };
    const yellow = restyle(red, { color: "yellow" });
    const big = restyle(yellow, { size: 0.08 });
    const first = restyleInInput([arrow, red], { id: "t", base: [arrow, red] }, [arrow, yellow]);
    expect(first).toEqual({ steps: [[arrow, red]], base: [arrow, yellow] });
    const second = restyleInInput([arrow, yellow], { id: "t", base: first.base }, [arrow, big]);
    expect(second).toEqual({ steps: [[arrow, yellow]], base: [arrow, big] });
    const past = [...first.steps, ...second.steps].reduce(pushHistory, [] as Annotation[][]);
    let state = undoNotes([arrow, big], past, { id: "t", base: second.base });
    expect(state.list).toEqual([arrow, yellow]);
    state = undoNotes(state.list, state.past, null);
    expect(state).toEqual({ list: [arrow, red], past: [] });
  });

  it("стиль посреди набора: набранное — свой шаг, стиль — свой; пустая новая подпись — ещё ввод, без шага", () => {
    const typedNote = { ...text, text: "Коты" };
    const styled = restyle(typedNote, { color: "blue" });
    expect(restyleInInput([arrow, typedNote], { id: "t", base: [arrow, text] }, [arrow, styled])).toEqual({
      steps: [[arrow, text], [arrow, typedNote]],
      base: [arrow, styled],
    });
    const blank: Annotation = { ...text, text: "" };
    expect(restyleInInput([arrow, blank], { id: "t", base: [arrow] }, [arrow, restyle(blank, { color: "blue" })])).toEqual({ steps: [], base: [arrow] });
  });

  it("жест посреди ввода: набранное — свой шаг; пустая подпись — ещё не шаг", () => {
    const typedNote = { ...text, text: "Сюда" };
    expect(textStep([arrow, typedNote], { id: "t", base: [arrow, text] })).toEqual([arrow, text]);
    expect(textStep([arrow, blank], { id: "t", base: [arrow] })).toBeNull();
  });
});

describe("ввод подписи: пояснения о последнем вводе", () => {
  it("знак вне шрифта и лишние строки — только про этот ввод: исправили — пояснение гаснет", () => {
    expect(typedText("Кот 😀", ANNOTATION_FONT)).toEqual({ text: "Кот ", dropped: ["😀"], clipped: false });
    expect(typedText("Кот ", ANNOTATION_FONT)).toEqual({ text: "Кот ", dropped: [], clipped: false });
    const many = typedText("1\n2\n3\n4\n5\n6\r\n7", ANNOTATION_FONT);
    expect(many).toEqual({ text: "1\n2\n3\n4\n5", dropped: [], clipped: true });
    expect(typedText("1\n2\n3\n4\n5", ANNOTATION_FONT).clipped).toBe(false);
  });

  it("табуляция в поле — пробел, как в файле", () => {
    expect(typedText("Кот\tспит", ANNOTATION_FONT).text).toBe("Кот спит");
  });
});

describe("загрузка шрифта подписей", () => {
  it("сбой сети — ещё попытки; удалось — шрифт один на всех", async () => {
    let calls = 0;
    const load = fontLoader(async () => {
      calls += 1;
      if (calls < 3) throw new Error("сеть");
      return ANNOTATION_FONT;
    }, [0, 0]);
    expect(await load()).toBe(ANNOTATION_FONT);
    expect(await load()).toBe(ANNOTATION_FONT);
    expect(calls).toBe(3);
  });

  it("все попытки не удались — отказ; следующий вызов («Повторить») пробует снова, а не помнит отказ", async () => {
    let calls = 0;
    let online = false;
    const load = fontLoader(async () => {
      calls += 1;
      if (!online) throw new Error("сеть");
      return ANNOTATION_FONT;
    }, [0, 0]);
    await expect(load()).rejects.toThrow();
    expect(calls).toBe(3);
    online = true;
    expect(await load()).toBe(ANNOTATION_FONT);
    expect(calls).toBe(4);
  });
});
