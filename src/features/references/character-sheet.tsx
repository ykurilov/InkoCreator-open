import { useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ClockCounterClockwiseIcon, ImagesIcon, UploadSimpleIcon, UserFocusIcon, XIcon } from "@phosphor-icons/react";
import { Banner, Button, Icon, TextField } from "@ykurilov/ds-react";
import { createCharacterSheetResponseSchema, MAX_SHEET_FACES, type CreateCharacterSheetResponse } from "@shared/api/character-sheets";
import type { Reference } from "@shared/api/references";
import { REFERENCE_LIMITS } from "@shared/limits";
import { promptBar } from "@/features/prompt-bar/store";
import { useBackClosesSheet } from "@/features/prompt-bar/sheet-gestures";
import { api, ApiRequestError } from "@/lib/api";
import { queryKeys } from "@/lib/bootstrap";
import { useIsMobile } from "@/lib/useIsMobile";
import { ResponsiveModal, UploadedPicker, WorksPicker, type PickedImage } from "./add-from";
import { checkReferenceFile } from "./checks";
import { uploadedKey } from "./remove-uploaded";
import { promptReferenceOf, uploadFile, useUploads } from "./uploads";
import "./character-sheet.css";

const MAX_PHOTOS = MAX_SHEET_FACES + 1;
const NAME_MAX = 60;
type Photo = Pick<Reference, "id" | "thumbUrl" | "width" | "height">;

export type SheetAttempt = { clientId: string; key: string };

export const SHEET_PENDING_TTL_MS = 15 * 60_000;
export const SHEET_PENDING_MAX = 5;
const SHEET_STORAGE_KEY_PREFIX = "yk-character-sheet-pending";

type StoredSheetPending = { clientId: string; at: number };

function sheetStorageKeyFor(client: QueryClient): string {
  const user =
    client.getQueryData<{ id?: string }>(queryKeys.user)
    ?? client.getQueryData<{ user?: { id?: string } }>(queryKeys.bootstrap)?.user;
  return user?.id ? `${SHEET_STORAGE_KEY_PREFIX}:${user.id}` : SHEET_STORAGE_KEY_PREFIX;
}

function pruneStoredSheets(map: Map<string, StoredSheetPending>, now: number): boolean {
  let changed = false;
  for (const [key, entry] of map) {
    if (now - entry.at >= SHEET_PENDING_TTL_MS) {
      map.delete(key);
      changed = true;
    }
  }
  while (map.size > SHEET_PENDING_MAX) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, entry] of map) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    map.delete(oldestKey);
    changed = true;
  }
  return changed;
}

function writeStoredSheets(storageKey: string, map: Map<string, StoredSheetPending>): void {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    if (map.size === 0) storage.removeItem(storageKey);
    else storage.setItem(storageKey, JSON.stringify([...map.entries()]));
  } catch { /* приватный режим, SSR или запрет записи */ }
}

function readStoredSheets(storageKey: string, now: number): Map<string, StoredSheetPending> | null {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage || typeof storage.getItem !== "function") return null;
    const raw = storage.getItem(storageKey);
    const map = new Map<string, StoredSheetPending>();
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return map;
    let changed = false;
    for (const item of parsed) {
      if (
        Array.isArray(item)
        && typeof item[0] === "string"
        && item[1]
        && typeof item[1].clientId === "string"
        && typeof item[1].at === "number"
        && Number.isFinite(item[1].at)
        && now - item[1].at < SHEET_PENDING_TTL_MS
      ) {
        map.set(item[0], { clientId: item[1].clientId, at: item[1].at });
      } else {
        changed = true;
      }
    }
    if (pruneStoredSheets(map, now) || changed) writeStoredSheets(storageKey, map);
    return map;
  } catch {
    return null;
  }
}

export function rememberSheetAttempt(client: QueryClient, attempt: SheetAttempt, now: number = Date.now()): void {
  const storageKey = sheetStorageKeyFor(client);
  const map = readStoredSheets(storageKey, now);
  if (!map) return;
  map.delete(attempt.key);
  map.set(attempt.key, { clientId: attempt.clientId, at: now });
  pruneStoredSheets(map, now);
  writeStoredSheets(storageKey, map);
}

export function clearSheetAttempt(client: QueryClient, attempt: SheetAttempt, now: number = Date.now()): void {
  const storageKey = sheetStorageKeyFor(client);
  const map = readStoredSheets(storageKey, now);
  if (!map) return;
  if (map.get(attempt.key)?.clientId === attempt.clientId) {
    map.delete(attempt.key);
    writeStoredSheets(storageKey, map);
  }
}

export function resolveSheetAttempt(
  client: QueryClient,
  current: SheetAttempt | null,
  key: string,
  newId: () => string = () => crypto.randomUUID(),
  now: number = Date.now(),
): SheetAttempt {
  let attempt: SheetAttempt;
  if (current && current.key === key) {
    attempt = current;
  } else {
    const stored = readStoredSheets(sheetStorageKeyFor(client), now)?.get(key);
    attempt = stored ? { clientId: stored.clientId, key } : nextSheetAttempt(current, key, newId);
  }
  rememberSheetAttempt(client, attempt, now);
  return attempt;
}

export const sheetAttemptKey = (faceReferenceIds: string[], bodyReferenceId: string, name: string): string =>
  JSON.stringify({ faceReferenceIds, bodyReferenceId, name });

export function nextSheetAttempt(current: SheetAttempt | null, key: string, newId: () => string = () => crypto.randomUUID()): SheetAttempt {
  if (current && current.key === key) return current;
  return { clientId: newId(), key };
}

export function shouldResetSheetClientId(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  if (error.code === "in_progress") return false;
  return error.status >= 400 && error.status < 500;
}

function bodyOf(photos: Photo[], chosen: string | null): string | null {
  if (chosen && photos.some((p) => p.id === chosen)) return chosen;
  return photos.reduce<Photo | null>((best, p) => (!best || p.height / p.width > best.height / best.width ? p : best), null)?.id ?? null;
}

const failureOf = (error: unknown): { message: string; faceless: string[] } => {
  if (error instanceof ApiRequestError) {
    const ids = (error.body as { referenceIds?: unknown }).referenceIds;
    return { message: error.message, faceless: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [] };
  }
  return { message: error instanceof Error ? error.message : "Не получилось собрать карту. Попробуйте ещё раз", faceless: [] };
};

export function CharacterSheetDialog({ onClose: closeWindow }: { onClose: () => void }) {
  const mobile = useIsMobile();
  const client = useQueryClient();
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [chosenBody, setChosenBody] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [picking, setPicking] = useState<"uploaded" | "works" | null>(null);
  const [building, setBuilding] = useState(false);
  const [failure, setFailure] = useState<{ message: string; faceless: string[] } | null>(null);
  const [done, setDone] = useState<CreateCharacterSheetResponse | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const uploading = useUploads().length > 0;
  const lastInLine = useRef<Promise<unknown>>(Promise.resolve());
  const attemptRef = useRef<SheetAttempt | null>(null);
  const onClose = useBackClosesSheet(mobile, closeWindow, building);

  const bodyId = bodyOf(photos, chosenBody);
  const faces = photos.length === 1 ? photos : photos.filter((p) => p.id !== bodyId);
  const room = MAX_PHOTOS - photos.length;
  const trimmed = name.trim();
  const ready = photos.length >= 1 && trimmed.length > 0 && !uploading;
  const close = () => { if (!building) { attemptRef.current = null; onClose(); } };

  const addPhotos = (added: Photo[]) => {
    setFailure(null);
    setPhotos((cur) => [...cur, ...added.filter((p) => !cur.some((own) => own.id === p.id))].slice(0, MAX_PHOTOS));
  };

  const addFiles = (files: File[]) => {
    setFileError(null);
    for (const file of files.slice(0, room)) {
      const check = checkReferenceFile(file);
      if (!check.ok) { setFileError(`${file.name}: ${check.message}`); continue; }
      const before = lastInLine.current;
      const upload = uploadFile(file, setFileError, async (ref, sig) => { await before; if (!sig.aborted) addPhotos([ref]); });
      lastInLine.current = Promise.allSettled([before, upload]);
    }
  };

  const build = async () => {
    if (!bodyId) return;
    setBuilding(true);
    setFailure(null);
    const faceReferenceIds = faces.map((p) => p.id);
    const attempt = resolveSheetAttempt(client, attemptRef.current, sheetAttemptKey(faceReferenceIds, bodyId, trimmed));
    attemptRef.current = attempt;
    try {
      const sheet = createCharacterSheetResponseSchema.parse(
        await api("/api/character-sheets", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ faceReferenceIds, bodyReferenceId: bodyId, name: trimmed, clientId: attempt.clientId }),
        }),
      );
      clearSheetAttempt(client, attempt);
      attemptRef.current = null;
      void client.invalidateQueries({ queryKey: uploadedKey });
      setDone(sheet);
    } catch (error) {
      if (shouldResetSheetClientId(error)) {
        clearSheetAttempt(client, attempt);
        attemptRef.current = null;
      } else {
        rememberSheetAttempt(client, attempt);
      }
      setFailure(failureOf(error));
    }
    finally { setBuilding(false); }
  };

  if (picking) {
    const target = { slots: { image: room, video: 0 }, videoBlock: null };
    const pickFor = { onPick: (items: PickedImage[]) => addPhotos(items), into: "встанут на карту", full: "Фото уже пять — больше на карту не поместится" };
    return picking === "uploaded"
      ? <UploadedPicker {...target} pickFor={pickFor} onClose={() => setPicking(null)} />
      : <WorksPicker {...target} pickFor={pickFor} onClose={() => setPicking(null)} />;
  }

  return (
    <ResponsiveModal mobile={mobile} title="Карта персонажа" onClose={close}>
      {done ? (
        <div className="works sheet" data-testid="sheet-done">
          <Button variant="ghost" size="sm" icon={XIcon} aria-label="Закрыть" className="works__close" onClick={onClose} />
          <p className="works__sub">Карта «{trimmed}» готова. Она в «Загруженных» и среди ваших работ.</p>
          <div className="sheet__result">
            {done.reference.thumbUrl && <img src={done.reference.thumbUrl} alt={`Карта персонажа «${trimmed}»`} className="sheet__result-img" data-testid="sheet-result" />}
          </div>
          {!done.bodyFaceFound && (
            <Banner tone="neutral" data-testid="sheet-body-warning">
              На фото в рост лицо не нашлось, поэтому кадр взят по самому заметному месту. Если вышло не так, соберите карту заново с другим фото.
            </Banner>
          )}
          <div className="works__foot">
            <Button variant="outline" className="works__cancel" onClick={onClose}>Готово</Button>
            <Button variant="primary" data-testid="sheet-use" onClick={() => { promptBar.addReference(promptReferenceOf(done.reference)); onClose(); }}>Добавить в референсы</Button>
          </div>
        </div>
      ) : (
        <div className="works sheet" data-testid="sheet-dialog">
          <Button variant="ghost" size="sm" icon={XIcon} aria-label="Закрыть" className="works__close" disabled={building} onClick={close} />
          <p className="works__sub">Выберите до пяти своих фото: лица с разных сторон и одно в рост. Лучше всего четыре лица и одно в рост — по такой карте нейросеть лучше узнаёт человека. Карта бесплатная.</p>
          <div className="works__grid sheet__grid">
            <div className="works__cells" data-testid="sheet-photos">
              {photos.map((photo) => {
                const isBody = photo.id === bodyId && photos.length > 1;
                const faceNumber = faces.findIndex((f) => f.id === photo.id) + 1;
                const faceless = failure?.faceless.includes(photo.id) ?? false;
                return (
                  <div key={photo.id} className={`sheet__tile${faceless ? " sheet__tile--faceless" : ""}`} data-testid="sheet-photo" data-role={isBody ? "body" : "face"}>
                    {photo.thumbUrl && <img src={photo.thumbUrl} alt="" className="works__img" />}
                    <span className="sheet__badge">{isBody ? "В рост" : photos.length === 1 ? "Лицо и в рост" : `Лицо ${faceNumber}`}</span>
                    {faceless && <span className="sheet__noface">нет лица</span>}
                    <button type="button" className="sheet__remove" aria-label="Убрать фото" disabled={building} onClick={() => { setFailure(null); setPhotos((c) => c.filter((p) => p.id !== photo.id)); }}>
                      <Icon icon={XIcon} size={12} />
                    </button>
                    {photos.length > 1 && !isBody && (
                      <button type="button" className="sheet__make-body" disabled={building} onClick={() => { setChosenBody(photo.id); }}>
                        <Icon icon={UserFocusIcon} size={12} /> В рост
                      </button>
                    )}
                  </div>
                );
              })}
              {room > 0 && (
                <div className="sheet__add">
                  <label className={`sheet__add-button${building ? " sheet__add-button--off" : ""}`}>
                    <Icon icon={UploadSimpleIcon} size={16} />С компьютера
                    <input type="file" multiple accept={REFERENCE_LIMITS.referenceTypes.join(",")} className="visually-hidden" disabled={building} data-testid="sheet-input"
                      onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ""; addFiles(files); }} />
                  </label>
                  <button type="button" className="sheet__add-button" disabled={building} onClick={() => setPicking("uploaded")} data-testid="sheet-from-uploaded">
                    <Icon icon={ClockCounterClockwiseIcon} size={16} />Из загруженных
                  </button>
                  <button type="button" className="sheet__add-button" disabled={building} onClick={() => setPicking("works")} data-testid="sheet-from-works">
                    <Icon icon={ImagesIcon} size={16} />Из моих работ
                  </button>
                </div>
              )}
            </div>
            {fileError && <p className="works__hint" role="status">{fileError}</p>}
            {photos.length > 1 && <p className="sheet__hint">Фото «В рост» — то, где человека видно целиком или по пояс. Можно поменять кнопкой «В рост» на другом фото.</p>}
          </div>
          <TextField label="Чья карта" name="sheet-name" maxLength={NAME_MAX} value={name} onChange={(e) => { setName(e.target.value); }} disabled={building} />
          {failure && <Banner tone="danger" data-testid="sheet-error">{failure.message}</Banner>}
          <div className="works__foot">
            {uploading && <span className="works__hint">Фото загружается…</span>}
            <Button variant="outline" className="works__cancel" disabled={building} onClick={close}>Отмена</Button>
            <Button variant="primary" disabled={!ready} loading={building} onClick={() => void build()} data-testid="sheet-build">
              {building ? "Собираем карту…" : "Создать карту"}
            </Button>
          </div>
        </div>
      )}
    </ResponsiveModal>
  );
}
