import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeLayers } from "@/features/viewer/layers";

// Слой окон поверх просмотра (layers.ts): при смене вида переезжает в новый корень, пока открыто окно — закрывает
// остальное в корне от клавиатуры (inert) и возвращает фокус, который снял переезд или новая раскладка окна.
// Узлы — маленькая подделка DOM: браузер так же снимает фокус, когда узел с ним уходит из документа.

class FakeNode {
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  inert = false;
  constructor(
    readonly tagName: string,
    private readonly attributes: Record<string, string> = {},
    readonly page: FakePage | null = null,
  ) {}
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  get isConnected(): boolean {
    return this.page !== null || (this.parentElement?.isConnected ?? false);
  }
  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  append(child: FakeNode) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
  }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    const page = pageOf(parent);
    if (page && this.contains(page.activeElement)) page.activeElement = page.body;
    parent.children = parent.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  querySelector(selector: string): FakeNode | null {
    expect(selector).toBe('[role="dialog"]');
    return this.descendants().find((node) => node.getAttribute("role") === "dialog") ?? null;
  }
  querySelectorAll(tagName: string): FakeNode[] {
    return this.descendants().filter((node) => node.tagName === tagName);
  }
  focus() {
    const page = pageOf(this);
    if (page) page.activeElement = this;
  }
  private descendants(): FakeNode[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
}

class FakePage {
  readonly body: FakeNode = new FakeNode("BODY", {}, this);
  activeElement: FakeNode | null = this.body;
}

const pageOf = (node: FakeNode): FakePage | null => {
  let top = node;
  while (top.parentElement) top = top.parentElement;
  return top.page;
};

const el = (tagName: string, attributes: Record<string, string> = {}, ...children: FakeNode[]) => {
  const node = new FakeNode(tagName, attributes);
  for (const child of children) node.append(child);
  return node;
};

const asElement = (node: FakeNode) => node as unknown as HTMLElement;
const place = (layers: FakeNode, root: FakeNode, covered: boolean, focused: FakeNode | null) =>
  placeLayers(asElement(layers), asElement(root), { covered, focused: focused as unknown as Element | null });

let page: FakePage;
beforeEach(() => {
  page = new FakePage();
  vi.stubGlobal("document", page);
});
afterEach(() => vi.unstubAllGlobals());

/** Просмотр компьютера: раскладка с кнопками и слой окон в одном корне. */
function desktopViewer() {
  const remove = el("BUTTON", { "aria-label": "Удалить" });
  const layout = el("DIV", {}, remove);
  const root = el("DIV", { role: "dialog", "aria-label": "Просмотр результата" }, layout);
  page.body.append(root);
  return { root, layout, remove };
}

describe("слой окон просмотра", () => {
  it("смена вида: слой переезжает в новый корень, старый корень его больше не держит", () => {
    const desktop = desktopViewer();
    const layers = el("DIV");
    place(layers, desktop.root, false, null);
    expect(layers.parentElement).toBe(desktop.root);

    const phone = el("DIV");
    page.body.append(phone);
    place(layers, phone, false, null);
    expect(layers.parentElement).toBe(phone);
    expect(desktop.root.children).not.toContain(layers);
  });

  it("пока открыто окно, остальное в корне закрыто для клавиатуры; окно закрыли — снова открыто", () => {
    const { root, layout } = desktopViewer();
    const layers = el("DIV");
    place(layers, root, true, null);
    expect(layout.inert).toBe(true);
    expect(layers.inert).toBe(false);

    place(layers, root, false, null);
    expect(layout.inert).toBe(false);
  });

  it("окно закрыли — закрытое для клавиатуры до него так и остаётся закрытым, повторная раскладка ничего не открывает", () => {
    const { root, layout } = desktopViewer();
    const hidden = el("DIV");
    hidden.inert = true;
    root.append(hidden);
    const layers = el("DIV");
    place(layers, root, true, null);
    place(layers, root, true, null);
    expect(layout.inert).toBe(true);

    place(layers, root, false, null);
    expect(layout.inert).toBe(false);
    expect(hidden.inert).toBe(true);
  });

  it("переезд слоя снял фокус с поля в окне — фокус возвращается на то же поле", () => {
    const desktop = desktopViewer();
    const prompt = el("TEXTAREA", { "aria-label": "Что сделать в закрашенном" });
    const layers = el("DIV", {}, el("DIV", { role: "dialog", "aria-label": "Править кистью" }, prompt));
    place(layers, desktop.root, true, null);
    prompt.focus();

    const phone = el("DIV", {}, el("DIV"));
    page.body.append(phone);
    desktop.root.remove();
    expect(page.activeElement).toBe(page.body);
    place(layers, phone, true, prompt);
    expect(page.activeElement).toBe(prompt);
    expect(phone.children[0]!.inert).toBe(true);
  });

  it("окно построено заново в другой раскладке — фокус на том же по роли и имени элементе, иначе на само окно", () => {
    const desktop = desktopViewer();
    const oldFrame = el("DIV", { role: "group", "aria-label": "Рамка кадра" });
    const layers = el("DIV", {}, el("DIV", { role: "dialog", "aria-label": "Редактор" }, oldFrame));
    place(layers, desktop.root, true, null);
    oldFrame.focus();

    // Новая раскладка редактора: старый узел ушёл, на его месте двойник.
    const phone = el("DIV");
    page.body.append(phone);
    desktop.root.remove();
    layers.children[0]!.remove();
    const newFrame = el("DIV", { role: "group", "aria-label": "Рамка кадра" });
    const editor = el("DIV", { role: "dialog", "aria-label": "Редактор" }, el("BUTTON", { "aria-label": "Сохранить" }), newFrame);
    layers.append(editor);
    place(layers, phone, true, oldFrame);
    expect(page.activeElement).toBe(newFrame);

    // Двойника нет (вкладка компьютера ↔ группа телефона) — фокус на окне.
    const tab = el("BUTTON");
    editor.append(tab);
    tab.focus();
    const desktop2 = el("DIV");
    page.body.append(desktop2);
    phone.remove();
    editor.remove();
    const rebuilt = el("DIV", { role: "dialog", "aria-label": "Редактор" }, el("BUTTON"));
    layers.append(rebuilt);
    place(layers, desktop2, true, tab);
    expect(page.activeElement).toBe(rebuilt);
  });

  it("поле построено заново в другой раскладке — курсор там же, где был, набор продолжается с того же места", () => {
    const desktop = desktopViewer();
    const oldText = Object.assign(el("TEXTAREA", { "aria-label": "Текст подписи" }), { selectionStart: 3, selectionEnd: 3 });
    const layers = el("DIV", {}, el("DIV", { role: "dialog", "aria-label": "Редактор" }, oldText));
    place(layers, desktop.root, true, null);
    oldText.focus();

    const phone = el("DIV");
    page.body.append(phone);
    desktop.root.remove();
    layers.children[0]!.remove();
    const selected: number[] = [];
    const newText = Object.assign(el("TEXTAREA", { "aria-label": "Текст подписи" }), {
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange: (start: number, end: number) => selected.push(start, end),
    });
    layers.append(el("DIV", { role: "dialog", "aria-label": "Редактор" }, newText));
    place(layers, phone, true, oldText);
    expect(page.activeElement).toBe(newText);
    expect(selected).toEqual([3, 3]);
  });

  it("окно закрылось вместе с фокусом — фокус на просмотре; фокус вне окна не трогается", () => {
    const { root, remove } = desktopViewer();
    const close = el("BUTTON", { "aria-label": "Закрыть" });
    const layers = el("DIV", {}, el("DIV", { role: "dialog" }, close));
    place(layers, root, true, null);
    close.focus();
    layers.children[0]!.remove();
    place(layers, root, false, close);
    expect(page.activeElement).toBe(root);

    remove.focus();
    place(layers, root, false, close);
    expect(page.activeElement).toBe(remove);
  });
});
