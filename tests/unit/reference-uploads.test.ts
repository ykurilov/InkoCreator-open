import { afterEach, describe, expect, it, vi } from "vitest";

// Пачка референсов: @Image_N следует порядку выбора, а не окончания загрузки; референс попадает в режим,
// где загрузку начали, даже если человек успел переключиться.

const loadUser = vi.fn(async (_options?: { signal?: AbortSignal }): Promise<{ id: string; roles: string[] } | null> => null);
vi.mock("@/lib/auth-client", () => ({ loadUser: (options?: { signal?: AbortSignal }) => loadUser(options), loginUrl: () => "/api/auth/login" }));

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const reference = (n: number) => ({ id: id(n), kind: "image", thumbUrl: null, width: 1024, height: 1024, durationMs: null, bytes: null, source: "upload" });
const photo = (n: number) => new File([new Uint8Array(10)], `${n}.png`, { type: "image/png" });

/** Загрузки, которые тест завершает сам, в нужном ему порядке. */
let pending: Map<string, (ok?: boolean | 401 | 413) => void>;
let xhrs: FakeXhr[] = [];
/** Файлы, ушедшие на сервер, — какими их увидит сервер. */
let sent: File[] = [];

class FakeXhr {
  status = 0;
  response: unknown = null;
  responseType = "";
  withCredentials = false;
  upload = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  aborted = false;
  constructor() {
    xhrs.push(this);
  }
  open() {}
  abort() {
    this.aborted = true;
  }
  send(form: FormData) {
    const file = form.get("file") as File;
    sent.push(file);
    const name = file.name;
    pending.set(name, (ok = true) => {
      if (!ok) return this.onerror?.();
      // Прокси отказал в слишком большом теле своей страницей, а не JSON: в ответе пусто.
      if (ok === 413) {
        this.status = 413;
        return this.onload?.();
      }
      if (ok === 401) {
        this.status = 401;
        this.response = { error: "unauthenticated", message: "Нужно войти" };
        return this.onload?.();
      }
      this.status = 201;
      this.response = reference(Number.parseInt(name, 10));
      this.onload?.();
    });
  }
}

/** `sizes: "manual"` — размер картинок тест называет сам; иначе браузер сразу читает 1024×1024. */
async function setup({ sizes = "at-once" }: { sizes?: "at-once" | "manual" } = {}) {
  vi.resetModules();
  pending = new Map();
  xhrs = [];
  sent = [];
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  images = [];
  measureAtOnce = sizes === "at-once";
  vi.stubGlobal("Image", FakeImage);
  const { promptBar } = await import("@/features/prompt-bar/store");
  const { addReferenceFiles, cancelUpload, currentUploads: getUploads, isUploading, UPLOAD_STALL_MS } = await import("@/features/references/uploads");
  promptBar.setUser("anna");
  return { promptBar, addReferenceFiles, cancelUpload, getUploads, isUploading, UPLOAD_STALL_MS };
}

/** Картинки, чей размер браузер читает сейчас: тест сам говорит, какой размер прочитался. */
let images: FakeImage[];
let measureAtOnce: boolean;

class FakeImage {
  naturalWidth = 0;
  naturalHeight = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_url: string) {
    if (measureAtOnce) setTimeout(() => this.measured(1024, 1024));
    else images.push(this);
  }
  removeAttribute() {}
  measured(width: number, height: number) {
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.onload?.();
  }
}


const until = async (check: () => boolean) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => vi.unstubAllGlobals());

describe("загрузка пачки референсов", () => {
  it("картинка, которая после ужатия до 2048 слишком узкая, не отправляется", async () => {
    const t = await setup({ sizes: "manual" });
    const errors: string[] = [];
    const done = t.addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
    await until(() => images.length === 1);
    images[0]!.measured(8000, 256);
    await done;
    expect(errors).toEqual([expect.stringMatching(/слишком маленькая.*66 px/)]);
    expect(pending.size).toBe(0);
  });

  it("пока браузер проверяет выбранный файл, «Создать» уже ждёт; отклонённый файл её отпускает", async () => {
    const t = await setup({ sizes: "manual" });
    const done = t.addReferenceFiles([photo(1)], () => undefined, { videos: false });
    expect(t.isUploading()).toBe(true);
    await until(() => images.length === 1);
    images[0]!.measured(8000, 256);
    await done;
    expect(t.isUploading()).toBe(false);
  });

  it("встают в порядке выбора, даже если последний загрузился первым", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    const done = addReferenceFiles([photo(1), photo(2), photo(3)], () => undefined, { videos: false });
    await until(() => pending.size === 3);
    pending.get("3.png")!();
    pending.get("1.png")!();
    pending.get("2.png")!();
    await done;
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(2), id(3)]);
  });

  it("сбой одной загрузки не держит и не путает остальные", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    const errors: string[] = [];
    const done = addReferenceFiles([photo(1), photo(2), photo(3)], (message) => void errors.push(message), { videos: false });
    await until(() => pending.size === 3);
    pending.get("2.png")!(false);
    pending.get("3.png")!();
    pending.get("1.png")!();
    await done;
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(3)]);
    expect(errors).toHaveLength(1);
  });

  it("отклонённый файл не уходит в загрузку и не мешает подходящим, даже если показ ошибки что-то вернул", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    const errors: string[] = [];
    // Как toast.show: показ ошибки возвращает номер уведомления.
    const showError = (message: string) => (errors.push(message), "toast-1") as unknown as void;
    const notes = new File(["текст"], "notes.txt", { type: "text/plain" });
    const done = addReferenceFiles([photo(1), notes, photo(2)], showError, { videos: false });
    await until(() => pending.size === 2);
    pending.get("1.png")!();
    pending.get("2.png")!();
    await done;
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(2)]);
    expect(errors).toEqual([expect.stringMatching(/^notes\.txt: /)]);
  });

  it("референс попадает в режим, где загрузку начали", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    const done = addReferenceFiles([photo(1)], () => undefined, { videos: false });
    await until(() => pending.size === 1);
    promptBar.setMode("video");
    pending.get("1.png")!();
    await done;
    expect(promptBar.get().references).toEqual([]);
    promptBar.setMode("image");
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1)]);
  });

  it("сессия истекла посреди загрузки — один раз оживляет вход и отправляет файл заново", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    loadUser.mockResolvedValueOnce({ id: "anna", roles: [] });
    const errors: string[] = [];
    const done = addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
    await until(() => pending.size === 1);
    const expired = pending.get("1.png")!;
    pending.delete("1.png");
    expired(401);
    await until(() => pending.size === 1);
    pending.get("1.png")!();
    await done;
    expect(errors).toEqual([]);
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1)]);
    expect(loadUser).toHaveBeenCalledTimes(1);
  });

  it("загрузка без ответа и без хода отправки обрывается с понятной ошибкой и не держит «Создать»", async () => {
    vi.useFakeTimers();
    try {
      const { addReferenceFiles, UPLOAD_STALL_MS } = await setup();
      const errors: string[] = [];
      const done = addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(pending.size).toBe(1);
      await vi.advanceTimersByTimeAsync(UPLOAD_STALL_MS);
      await done;
      expect(errors).toEqual([expect.stringMatching(/^1\.png: Загрузка зависла/)]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("размеры пачки читаются не больше трёх разом: большие фото не распаковываются все сразу, а нечитаемые не ждут по одному", async () => {
    const t = await setup({ sizes: "manual" });
    const done = t.addReferenceFiles([photo(1), photo(2), photo(3), photo(4)], () => undefined, { videos: false });
    await until(() => images.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(images).toHaveLength(3);
    images[1]!.measured(1024, 1024);
    await until(() => images.length === 4);
    for (const image of [images[0]!, images[2]!, images[3]!]) image.measured(1024, 1024);
    await until(() => pending.size === 4);
    for (const n of [1, 2, 3, 4]) pending.get(`${n}.png`)!();
    await done;
    expect(t.promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(2), id(3), id(4)]);
  });

  it("прокси отказал в большом файле своей страницей — понятный предел, а не общая фраза", async () => {
    const t = await setup();
    const errors: string[] = [];
    const done = t.addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
    await until(() => pending.size === 1);
    pending.get("1.png")!(413);
    await done;
    expect(errors).toEqual(["1.png: Файл слишком большой: картинка и аудио — до 20 МБ, видео — до 100 МБ"]);
  });

  it("размер картинки не прочитался за 2 с — файл уходит, решит сервер; «Создать» не висит", async () => {
    vi.useFakeTimers();
    try {
      const t = await setup({ sizes: "manual" });
      const done = t.addReferenceFiles([photo(1)], () => undefined, { videos: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pending.size).toBe(1);
      pending.get("1.png")!();
      await done;
      expect(t.isUploading()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("файлы из двух выборов подряд встают в порядке выбора, даже если второй загрузился первым", async () => {
    const { promptBar, addReferenceFiles } = await setup();
    const first = addReferenceFiles([photo(1)], () => undefined, { videos: false });
    const second = addReferenceFiles([photo(2)], () => undefined, { videos: false });
    await until(() => pending.size === 2);
    pending.get("2.png")!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    pending.get("1.png")!();
    await Promise.all([first, second]);
    expect(promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(2)]);
  });

  it("отменённая загрузка: отправка обрывается, плитка уходит, ошибки нет, «Создать» свободна", async () => {
    const t = await setup();
    const errors: string[] = [];
    const done = t.addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
    await until(() => pending.size === 1);
    const [upload] = t.getUploads();
    t.cancelUpload(upload!.key);
    expect(t.getUploads()).toEqual([]);
    expect(t.isUploading()).toBe(false);
    await done;
    expect(xhrs.at(-1)!.aborted).toBe(true);
    expect(errors).toEqual([]);
    expect(t.promptBar.get().references).toEqual([]);
  });

  it("сессия истекла, а загрузку отменили, пока проверялся вход: поздний ответ проверки не уводит страницу на вход", async () => {
    const t = await setup();
    const assign = vi.fn();
    vi.stubGlobal("location", { assign, reload: vi.fn(), search: "" });
    let answer: (user: null) => void = () => {};
    loadUser.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const calls = loadUser.mock.calls.length;
    const errors: string[] = [];
    const done = t.addReferenceFiles([photo(1)], (message) => void errors.push(message), { videos: false });
    await until(() => pending.size === 1);
    const [upload] = t.getUploads();
    pending.get("1.png")!(401);
    await until(() => loadUser.mock.calls.length > calls);
    t.cancelUpload(upload!.key);
    answer(null);
    await done;
    expect(assign).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(loadUser.mock.calls.at(-1)![0]?.signal?.aborted).toBe(true);
  });

  it("«Как референс» и кадр из работы: пока сервер готовит картинку, «Создать» ждёт", async () => {
    const t = await setup();
    const answers: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => answers.push(() => resolve(Response.json(reference(answers.length), { status: 201 }))))));
    const { addResultAsReference } = await import("@/features/references/from-result");
    const { addResultAsFrame } = await import("@/features/references/frames");
    const asReference = addResultAsReference("r1");
    await until(() => answers.length === 1);
    expect(t.isUploading()).toBe(true);
    answers[0]!();
    await asReference;
    expect(t.isUploading()).toBe(false);

    const asFrame = addResultAsFrame("r2", "first", "image");
    await until(() => answers.length === 2);
    expect(t.isUploading()).toBe(true);
    answers[1]!();
    await asFrame;
    expect(t.isUploading()).toBe(false);
  });

  it("«Как референс» добавляет картинку в референсы панели", async () => {
    const t = await setup();
    const { publicCatalog } = await import("@shared/catalog");
    const catalog = publicCatalog(1);
    t.promptBar.setCatalog(catalog);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(reference(1), { status: 201 })));
    const { addResultAsReference } = await import("@/features/references/from-result");
    t.promptBar.setSettings({ modelId: "nano-banana-3" }, catalog);
    await addResultAsReference("r1");
    expect(t.promptBar.get().references).toHaveLength(1);
  });

  it("файл без типа от браузера (photo.AVIF) уходит с типом по расширению: сервер его принимает, имя и байты прежние", async () => {
    const t = await setup();
    const avif = new File([new Uint8Array([1, 2, 3])], "1.AVIF", { type: "" });
    const done = t.addReferenceFiles([avif], () => undefined, { videos: false });
    await until(() => pending.size === 1);
    pending.get("1.AVIF")!();
    await done;
    expect(sent.map((file) => [file.name, file.type, file.size])).toEqual([["1.AVIF", "image/avif", 3]]);
  });

  it("файл с типом «неизвестные данные» уходит с типом по расширению", async () => {
    const t = await setup();
    const jpg = new File([new Uint8Array([1, 2, 3])], "1.jpg", { type: "application/octet-stream" });
    const done = t.addReferenceFiles([jpg], () => undefined, { videos: false });
    await until(() => pending.size === 1);
    pending.get("1.jpg")!();
    await done;
    expect(sent.map((file) => [file.name, file.type, file.size])).toEqual([["1.jpg", "image/jpeg", 3]]);
  });

  it("предел трёх проверок разом — общий: два быстрых выбора подряд не читают больше трёх файлов сразу", async () => {
    const t = await setup({ sizes: "manual" });
    const first = t.addReferenceFiles([photo(1), photo(2)], () => undefined, { videos: false });
    const second = t.addReferenceFiles([photo(3), photo(4)], () => undefined, { videos: false });
    await until(() => images.length >= 3);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(images).toHaveLength(3);
    images[0]!.measured(1024, 1024);
    await until(() => images.length === 4);
    for (const image of images.slice(1)) image.measured(1024, 1024);
    await until(() => pending.size === 4);
    for (const n of [1, 2, 3, 4]) pending.get(`${n}.png`)!();
    await Promise.all([first, second]);
    expect(t.promptBar.get().references.map((ref) => ref.id)).toEqual([id(1), id(2), id(3), id(4)]);
  });
});
