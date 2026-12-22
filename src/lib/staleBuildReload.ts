const RELOADED_AT_KEY = "yk-stale-build-reload", BUILD_RELOAD_KEY = "yk-new-build-reload", RETRY_AFTER_MS = 60_000;
const ownFailures = new WeakSet<object>(), staleFailures = new WeakSet<object>(), holds = new Set<symbol>();
let chunkFailed = false;

export const NEW_BUILD_QUIET_MS = 60_000, NEW_BUILD_SETTLE_MS = 10_000, CONFIRM_RETRY_MS = 60_000, CONFIRM_ATTEMPTS = 5, CHUNK_QUIET_MS = 2_000;
export const SAME_BUILD_PAUSES_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];

const ACTIVITY_EVENTS = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart", "input", "scroll"];
const FIELD_KEEPS_ITSELF = "[data-reload-safe]";
const NOT_TEXT_INPUTS = ["search", "file", "range", "hidden", "submit", "button", "reset", "image", "color"];

let lastActivity = -Infinity, lastRelease = -Infinity, lastShown = -Infinity, lastBusy = -Infinity;
let newBuild: { entry: string; noticedAt: number; notBefore: number; attempts: number } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let confirming = false;
const editedFields = new Map<Element, { before?: string; typed: boolean }>();

const calmFrom = () => Math.max(lastActivity, lastRelease, lastShown, lastBusy);
const tabHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
const runningEntry = () => document.querySelector('script[type="module"][src]')?.getAttribute("src") ?? null;
const freshPage = async () => { const r = await fetch("/", { cache: "no-store" }); return r.ok ? r.text() : null; };
const storeGet = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const storeSet = (key: string, val: string) => { try { sessionStorage.setItem(key, val); } catch { /* noop */ } };

export async function withoutStaleReload<T>(load: () => Promise<T>): Promise<T> {
  try { return await load(); }
  catch (error) { if (typeof error === "object" && error) ownFailures.add(error); throw error; }
}

export const ignoreChunkFailure = (error: unknown) => { if (typeof error === "object" && error) ownFailures.add(error); };
export const awaitsStaleReload = (error: unknown) => typeof error === "object" && !!error && staleFailures.has(error) && !ownFailures.has(error);
const reloadDue = () => Date.now() - Number(storeGet(RELOADED_AT_KEY) ?? 0) >= RETRY_AFTER_MS;
const reloadNow = () => { if (reloadDue()) { storeSet(RELOADED_AT_KEY, String(Date.now())); window.location.reload(); } };

export function holdStaleReload(): () => void {
  const hold = Symbol("stale-reload-hold");
  holds.add(hold);
  return () => { if (holds.delete(hold) && !holds.size) { lastRelease = Date.now(); decide(); } };
}
export const holdStaleReloadFor = (ms: number) => void setTimeout(holdStaleReload(), ms);

function fieldValue(field: Element) {
  const input = field as HTMLInputElement;
  if (input.type === "checkbox" || input.type === "radio") return String(input.checked);
  return (field as HTMLElement).isContentEditable ? (field.textContent ?? "") : String(input.value ?? "");
}

function forgetDetachedFields() {
  for (const field of editedFields.keys()) if (!field.isConnected) editedFields.delete(field);
}

function trackField(event: Event) {
  forgetDetachedFields();
  const field = event.target as HTMLInputElement | null;
  if (!field || typeof field.closest !== "function") return;
  let entry = editedFields.get(field);
  if (!entry) {
    const editable = field.tagName === "INPUT" ? !NOT_TEXT_INPUTS.includes(field.type) : field.tagName === "TEXTAREA" || field.tagName === "SELECT" || field.isContentEditable;
    if (!editable || field.closest(FIELD_KEEPS_ITSELF)) return;
    entry = { before: event.type === "focusin" ? fieldValue(field) : undefined, typed: false };
    editedFields.set(field, entry);
  }
  if (event.type === "input") entry.typed = true;
}

const fieldShown = (field: Element) =>
  typeof (field as HTMLElement).checkVisibility === "function" ? (field as HTMLElement).checkVisibility() : field.getClientRects().length > 0;

function unsavedEdits() {
  forgetDetachedFields();
  for (const [field, { before, typed }] of editedFields) {
    if (typed && fieldValue(field) !== before && (document.activeElement === field || fieldShown(field))) return true;
  }
  return false;
}

function personBusy() {
  if (typeof document === "undefined") return false;
  const playing = typeof document.querySelectorAll === "function" && Array.from(document.querySelectorAll<HTMLMediaElement>("video, audio")).some((m) => !m.paused && !m.ended);
  return playing || document.activeElement?.tagName === "IFRAME" || unsavedEdits();
}

function readBuildReload(): { entry: string; at: number; count: number } | null {
  try {
    const saved = JSON.parse(storeGet(BUILD_RELOAD_KEY) ?? "null") as { entry?: unknown; at?: unknown; count?: unknown } | null;
    return saved && typeof saved.entry === "string" && typeof saved.at === "number"
      ? { entry: saved.entry, at: saved.at, count: typeof saved.count === "number" ? saved.count : 1 }
      : null;
  } catch { return null; }
}

export function noticeServerBuild(entry: string) {
  const running = runningEntry();
  if (!running || entry === running || newBuild?.entry === entry) return;
  const last = readBuildReload();
  const pause = last?.entry === entry ? SAME_BUILD_PAUSES_MS[Math.min(last.count, SAME_BUILD_PAUSES_MS.length) - 1]! : 0;
  const now = Date.now();
  newBuild = { entry, noticedAt: now, notBefore: Math.max(now, (last?.at ?? 0) + pause), attempts: 0 };
  decide();
}

function dueAt(): number | null {
  if (holds.size) return null;
  if (chunkFailed) return reloadDue() ? calmFrom() + CHUNK_QUIET_MS : null;
  if (!newBuild || confirming) return null;
  const quiet = tabHidden() ? NEW_BUILD_SETTLE_MS : NEW_BUILD_QUIET_MS;
  return Math.max(newBuild.noticedAt + quiet, calmFrom() + quiet, newBuild.notBefore);
}

function decide() {
  clearTimeout(timer);
  timer = undefined;
  const due = dueAt();
  if (due === null) return;
  const wait = due - Date.now();
  if (wait > 0) return void (timer = setTimeout(decide, wait));
  if (personBusy()) { lastBusy = Date.now(); return decide(); }
  if (chunkFailed) { chunkFailed = false; return reloadNow(); }
  void confirmAndReload();
}

async function confirmAndReload() {
  const build = newBuild;
  if (!build) return;
  confirming = true;
  build.attempts += 1;
  let served = false;
  try { served = (await freshPage())?.includes(`src="${build.entry}"`) ?? false; } catch { served = false; }
  confirming = false;
  if (newBuild !== build) return decide();
  if (!served) {
    if (build.attempts >= CONFIRM_ATTEMPTS) newBuild = null;
    else build.notBefore = Date.now() + CONFIRM_RETRY_MS;
    return decide();
  }
  const due = dueAt();
  if (due === null || due > Date.now() || personBusy()) return decide();
  newBuild = null;
  const last = readBuildReload();
  storeSet(BUILD_RELOAD_KEY, JSON.stringify({ entry: build.entry, at: Date.now(), count: last?.entry === build.entry ? last.count + 1 : 1 }));
  window.location.reload();
}

export function reloadOnStaleBuild() {
  const mark = () => { lastActivity = Date.now(); };
  for (const type of ACTIVITY_EVENTS) window.addEventListener(type, mark, { capture: true, passive: true });
  for (const type of ["focusin", "input"]) window.addEventListener(type, trackField, { capture: true, passive: true });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => { if (!tabHidden()) lastShown = Date.now(); decide(); });
  }
  window.addEventListener("vite:preloadError", (e) => noticeChunkFailure((e as Event & { payload?: unknown }).payload));
}

export function noticeChunkFailure(failure: unknown) {
  const known = typeof failure === "object" && failure;
  if (known && reloadDue()) staleFailures.add(failure);
  setTimeout(() => {
    if (known && ownFailures.has(failure)) return void staleFailures.delete(failure);
    void reloadIfReplaced();
  }, 0);
}

export const reloadAfterRenderCrash = () => reloadIfReplaced();

async function reloadIfReplaced(): Promise<boolean> {
  if (!reloadDue() || !(await buildReplaced())) return false;
  chunkFailed = true;
  decide();
  return true;
}

export async function buildReplaced(running?: string | null, fetchPage: () => Promise<string | null> = freshPage): Promise<boolean> {
  try {
    const current = running === undefined ? runningEntry() : running;
    if (!current) return false;
    const page = await fetchPage();
    return page !== null && !page.includes(`src="${current}"`);
  } catch { return false; }
}
