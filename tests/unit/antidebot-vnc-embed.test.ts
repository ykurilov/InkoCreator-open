import { describe, expect, it } from "vitest";
import { renderAntidebotVncEmbedHtml } from "@server/admin/antidebot-vnc-embed";

function runEmbedScript(html: string) {
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Не найден встроенный <script type=\"module\">");
  // Заменяем ES-импорт RFB на переданный извне мок-класс, чтобы прогнать реальную логику скрипта.
  const body = match[1]!.replace(/import\s+RFB\s+from\s+["'][^"']+["'];?/, "");

  type Listener = (event?: unknown) => void;
  const instances: FakeRfb[] = [];
  class FakeRfb {
    readonly listeners = new Map<string, Listener[]>();
    readonly events: string[] = [];
    scaleViewport = false;
    resizeSession = false;
    clipViewport = false;
    background = "";
    constructor(
      readonly container: unknown,
      readonly url: string,
    ) {
      instances.push(this);
    }
    addEventListener(type: string, fn: Listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, detail?: unknown) {
      for (const fn of this.listeners.get(type) ?? []) fn({ detail });
    }
    focus() {
      this.events.push("focus");
    }
    clipboardPasteFrom(text: string) {
      this.events.push(`clipboard:${text}`);
    }
    sendKey(keysym: number, code: string | null, down: boolean) {
      this.events.push(`key:${keysym}:${code ?? ""}:${down ? "1" : "0"}`);
    }
    disconnect() {
      this.events.push("disconnect");
    }
  }

  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const windowListeners = new Map<string, Listener[]>();

  const statusAttrs = new Map<string, string>();
  const statusEl = {
    textContent: "",
    setAttribute(k: string, v: string) {
      statusAttrs.set(k, v);
    },
    removeAttribute(k: string) {
      statusAttrs.delete(k);
    },
    getAttribute(k: string) {
      return statusAttrs.get(k) ?? null;
    },
  };
  const screenEl = {};
  const documentMock = {
    getElementById(id: string) {
      if (id === "screen") return screenEl;
      if (id === "status") return statusEl;
      return null;
    },
  };
  const windowMock = {
    location: { protocol: "https:", host: "studio.test", origin: "https://studio.test" },
    setTimeout(fn: () => void, ms: number) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    addEventListener(type: string, fn: Listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
  };
  const navigatorMock = {
    platform: "Linux",
    userAgent: "TestAgent",
    clipboard: {
      writeText: () => Promise.resolve(),
      readText: () => Promise.resolve(""),
    },
  };

  const runner = new Function("RFB", "window", "document", "navigator", body);
  runner(FakeRfb, windowMock, documentMock, navigatorMock);

  return {
    instances,
    statusEl,
    timers,
    fireWindow(type: string, event: unknown = {}) {
      for (const fn of windowListeners.get(type) ?? []) fn(event);
    },
    flushNextTimer() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      timers.delete(id);
      entry.fn();
      return true;
    },
  };
}

describe("renderAntidebotVncEmbedHtml", () => {
  it("отдаёт чистую HTML-страницу с RFB и нативной вставкой через clipboardPasteFrom + Ctrl+V без посимвольного набора", () => {
    const html = renderAntidebotVncEmbedHtml("/api/admin/antidebot/vnc/websockify");
    expect(html).toContain('import RFB from "./core/rfb.js"');
    expect(html).toContain("/api/admin/antidebot/vnc/websockify");
    expect(html).toContain("scaleViewport = true");
    expect(html).toContain("resizeSession = false");
    expect(html).toContain("clipViewport = false");
    expect(html).toContain("anko-vnc-paste");

    // Нативная невидимая вставка через X11-буфер, Ctrl+V и последующую очистку по счётчику pasteSeq.
    expect(html).toContain("function pasteText(text)");
    expect(html).toContain("client.clipboardPasteFrom(text)");
    expect(html).toContain('client.clipboardPasteFrom("")');
    expect(html).toContain("const XK_V = 0x0076");
    expect(html).toContain("pasteSeq");
    expect(html).toContain("PASTE_CLIPBOARD_SYNC_MS = 50");
    expect(html).toContain("PASTE_CLIPBOARD_CLEAR_MS = 600");

    // Без посимвольного пулемёта, логов и открытых полей ввода.
    expect(html).not.toContain("textToX11Keysyms");
    expect(html).not.toContain("console.log");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("<input");
  });

  it("очищает удалённый буфер сразу при connect и перед disconnect в beforeunload", () => {
    const html = renderAntidebotVncEmbedHtml("/api/admin/antidebot/vnc/websockify");
    const env = runEmbedScript(html);
    expect(env.instances).toHaveLength(1);
    const client = env.instances[0]!;

    client.emit("connect");
    expect(client.events).toContain("clipboard:");

    client.events.length = 0;
    env.fireWindow("beforeunload");
    const clearIdx = client.events.indexOf("clipboard:");
    const discIdx = client.events.indexOf("disconnect");
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(discIdx).toBeGreaterThan(clearIdx);
  });

  it("останавливает бесконечный reconnect после серии мгновенных отказов (401/403) и просит обновить админку", () => {
    const html = renderAntidebotVncEmbedHtml("/api/admin/antidebot/vnc/websockify");
    const env = runEmbedScript(html);
    // Сначала было успешное подключение, затем сессия истекла и сервер оборвал WS
    env.instances[0]!.emit("connect");
    env.instances[0]!.emit("disconnect", { clean: false });

    // Имитируем отказы на переподключении (connect не приходит, сразу disconnect)
    for (let i = 0; i < 10; i++) {
      if (!env.flushNextTimer()) break;
      const latest = env.instances[env.instances.length - 1]!;
      latest.emit("disconnect", { clean: false });
    }

    // После ограниченного числа неудачных попыток таймер переподключения больше не ставится
    expect(env.timers.size).toBe(0);
    expect(env.instances.length).toBeLessThanOrEqual(5);
    expect(env.statusEl.textContent).toContain("Сессия истекла — обновите страницу админки");
  });
});
