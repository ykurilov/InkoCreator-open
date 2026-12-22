import { Suspense, useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { ArrowRightIcon, MusicNotesIcon, PauseIcon, PlayIcon, PlusIcon, ProhibitIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { Icon, useToast } from "@ykurilov/ds-react";
import { REFERENCE_LIMITS } from "@shared/limits";
import type { VideoModel } from "@shared/video-types";
import { promptBar, usePromptBar, type PromptReference } from "@/features/prompt-bar/store";
import type { DroppedReasons } from "@/features/prompt-bar/video-options";
import { formatClock } from "@/lib/clock";
import { lazyChunk } from "@/lib/lazyChunk";
import { frameSlotProblem, referenceFileTypes } from "./checks";
import { addFrameFile, removeFrame } from "./frames";
import { addResultAsReference, RESULT_DRAG_TYPE } from "./from-result";
import { addReferenceFiles, cancelUpload, useUploads, type Upload } from "./uploads";
import type { WorkSlots } from "./works";
import "./references.css";

export { checkFrame, checkReferenceFile, referenceLimit, VIDEO_ONLY_IN_VIDEO_MODE } from "./checks";
export { addResultAsFrame } from "./frames";
export { useUploading } from "./uploads";
export { addResultAsReference, RESULT_DRAG_TYPE } from "./from-result";

let playingAudio: HTMLAudioElement | null = null;

function AudioPlayer({ referenceId, durationMs, alt }: { referenceId: string; durationMs: number | null | undefined; alt: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => () => audioRef.current?.pause(), []);
  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!audio.paused) return audio.pause();
    if (playingAudio && playingAudio !== audio) playingAudio.pause();
    playingAudio = audio;
    void audio.play().catch(() => setPlaying(false));
  };
  return (
    <>
      <button type="button" className="ref-thumb__audio" onClick={toggle} aria-label={`${playing ? "Остановить" : "Послушать"} ${alt.toLowerCase()}`} aria-pressed={playing} data-testid="audio-play">
        <Icon icon={MusicNotesIcon} size={18} className="ref-thumb__audio-note" />
        <span className="ref-thumb__video" data-testid="audio-badge">
          <Icon icon={playing ? PauseIcon : PlayIcon} size={8} weight="fill" />
          {durationMs != null ? formatClock(durationMs) : ""}
        </span>
      </button>
      <audio ref={audioRef} src={`/api/references/${referenceId}/audio`} preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
    </>
  );
}

function MediaTile({
  item, alt, removeLabel, onRemove, dimmed, reason, testId, onOpen,
}: { item: PromptReference; alt: string; removeLabel: string; onRemove: () => void; dimmed: boolean; reason?: string; testId?: string; onOpen?: () => void }) {
  const image = item.thumbUrl && <img src={item.thumbUrl} alt={alt} className="ref-thumb__img" />;
  const audio = item.kind === "audio";
  const opens = onOpen !== undefined && item.kind !== "video" && !audio;
  return (
    <span className={`ref-thumb${audio ? " ref-thumb--audio" : ""}${dimmed ? " ref-thumb--excess" : ""}${reason ? " ref-thumb--dropped" : ""}`} data-testid={testId} data-kind={item.kind ?? "image"}>
      {audio ? <AudioPlayer referenceId={item.id} durationMs={item.durationMs} alt={alt} />
        : opens ? <button type="button" className="ref-thumb__open" onClick={onOpen} aria-label={`Открыть ${alt.toLowerCase()}`}>{image}</button>
          : image}
      {item.kind === "video" && (
        <span className="ref-thumb__video" data-testid="video-badge">
          <Icon icon={PlayIcon} size={8} weight="fill" />
          {item.durationMs != null ? formatClock(item.durationMs) : ""}
        </span>
      )}
      {reason && <span className="ref-thumb__badge" data-testid="not-sent" data-tip={reason} aria-label={`Не уйдёт: ${reason}`}>не уйдёт</span>}
      <button type="button" className="ref-thumb__remove" onClick={onRemove} aria-label={removeLabel}><Icon icon={XIcon} size={12} /></button>
    </span>
  );
}

function UploadTile({ upload, testId }: { upload: Upload; testId?: string }) {
  const percent = Math.round(upload.progress * 100);
  return (
    <span className={`ref-thumb ref-thumb--uploading${upload.audio ? " ref-thumb--audio" : ""}`} data-testid={testId}>
      {upload.audio ? <span className="ref-thumb__audio" aria-hidden="true"><Icon icon={MusicNotesIcon} size={18} className="ref-thumb__audio-note" /></span>
        : upload.video ? <video src={upload.previewUrl} muted playsInline preload="metadata" className="ref-thumb__img" />
          : <img src={upload.previewUrl} alt="" className="ref-thumb__img" />}
      <span className="ref-thumb__progress" style={{ height: `${100 - percent}%` }} role="progressbar" aria-label={`Загрузка: ${upload.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} />
      <button type="button" className="ref-thumb__remove" onClick={() => cancelUpload(upload.key)} aria-label={`Отменить загрузку: ${upload.name}`}><Icon icon={XIcon} size={12} /></button>
    </span>
  );
}

const loadAddFrom = () => import("./add-from");
const AddMenu = lazyChunk(() => loadAddFrom().then((m) => ({ default: m.AddMenu })), "compact");
const WorksPicker = lazyChunk(() => loadAddFrom().then((m) => ({ default: m.WorksPicker })), "compact");
const UploadedPicker = lazyChunk(() => loadAddFrom().then((m) => ({ default: m.UploadedPicker })), "compact");
const CharacterSheetDialog = lazyChunk(() => import("./character-sheet").then((m) => ({ default: m.CharacterSheetDialog })), "compact");
const ReferencePhotoWindow = lazyChunk(() => import("./reference-photo").then((m) => ({ default: m.ReferencePhotoWindow })), "compact");

function AddFromTile({
  label, testId, state, videos, onComputer, works, uploaded, characterSheet = false,
}: {
  label: string; testId: string; state?: string; videos: boolean; onComputer: () => void;
  works: (onClose: () => void) => ReactNode; uploaded: (onClose: () => void) => ReactNode; characterSheet?: boolean;
}) {
  const tileRef = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [modal, setModal] = useState<"works" | "uploaded" | "sheet" | null>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  const preload = () => void loadAddFrom();
  const open = (next: "works" | "uploaded" | "sheet") => () => { setMenu(false); setModal(next); };
  const closeModal = () => setModal(null);

  return (
    <>
      <button ref={tileRef} type="button" className="ref-tile" aria-label={label} aria-haspopup="menu" aria-expanded={menu}
        onClick={() => setMenu((v) => !v)} onPointerEnter={preload} onFocus={preload} data-testid={testId} data-state={state}>
        <Icon icon={PlusIcon} size={16} />
      </button>
      <Suspense fallback={null}>
        {menu && tileRef.current && (
          <AddMenu anchor={tileRef.current} label={label} videos={videos} onClose={closeMenu}
            onComputer={() => { setMenu(false); onComputer(); }} onWorks={open("works")} onUploaded={open("uploaded")}
            onSheet={characterSheet ? open("sheet") : undefined} />
        )}
        {modal === "works" && works(closeModal)}
        {modal === "uploaded" && uploaded(closeModal)}
        {modal === "sheet" && <CharacterSheetDialog onClose={closeModal} />}
      </Suspense>
    </>
  );
}

const SLOT_LABEL = { first: "Первый кадр", last: "Последний кадр" } as const;
const SLOT_OBJECT = { first: "первый кадр", last: "последний кадр" } as const;

function FrameTile({ slot, model, notSent }: { slot: "first" | "last"; model: Pick<VideoModel, "name" | "limits">; notSent: string | undefined }) {
  const frame = usePromptBar().video.frames[slot];
  const uploading = useUploads().find((u) => u.slot === slot);
  const inputRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const label = SLOT_LABEL[slot];
  const unavailable = frameSlotProblem(model, slot);
  const testId = `frame-slot-${slot}`;
  const [opened, setOpened] = useState(false);

  if (uploading) return <span className="ref-strip__slot" data-testid={testId} data-state="uploading"><UploadTile upload={uploading} /></span>;
  if (frame) {
    return (
      <span className="ref-strip__slot" data-testid={testId} data-state="filled">
        <MediaTile item={frame} alt={label} removeLabel={`Убрать ${SLOT_OBJECT[slot]}`} onRemove={() => removeFrame(slot)} dimmed={notSent !== undefined} reason={notSent} onOpen={() => setOpened(true)} />
        {opened && <Suspense fallback={null}><ReferencePhotoWindow reference={frame} onClose={() => setOpened(false)} onRemove={() => removeFrame(slot)} /></Suspense>}
      </span>
    );
  }
  if (unavailable) {
    return (
      <span className="ref-strip__slot" data-tip={unavailable}>
        <button type="button" className="ref-tile ref-tile--off" disabled aria-label={`${label} недоступен: ${unavailable}`} data-testid={testId} data-state="unavailable">
          <Icon icon={ProhibitIcon} size={16} />
        </button>
      </span>
    );
  }
  return (
    <>
      <AddFromTile label={`Добавить ${SLOT_OBJECT[slot]}`} testId={testId} state="empty" videos={false} onComputer={() => inputRef.current?.click()}
        works={(onClose) => <WorksPicker frame={slot} onClose={onClose} />} uploaded={(onClose) => <UploadedPicker frame={slot} onClose={onClose} />} />
      <input ref={inputRef} type="file" accept={REFERENCE_LIMITS.referenceTypes.join(",")} className="visually-hidden" tabIndex={-1} aria-hidden="true" data-testid={`frame-input-${slot}`}
        onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void addFrameFile(slot, file, (message) => toast.show({ message })); }} />
    </>
  );
}

function AddReferenceTile({ slots, videoBlock, audioBlock }: { slots: WorkSlots; videoBlock: string | null; audioBlock?: string | null }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const videos = videoBlock === null;
  const accept = { videos, audioBlock };
  return (
    <>
      <AddFromTile label="Добавить референс" testId="reference-add" videos={videos} characterSheet onComputer={() => inputRef.current?.click()}
        works={(onClose) => <WorksPicker slots={slots} videoBlock={videoBlock} onClose={onClose} />}
        uploaded={(onClose) => <UploadedPicker slots={slots} videoBlock={videoBlock} audioBlock={audioBlock} onClose={onClose} />} />
      <input ref={inputRef} type="file" multiple accept={referenceFileTypes(accept)} className="visually-hidden" tabIndex={-1} aria-hidden="true" data-testid="reference-input"
        onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ""; void addReferenceFiles(files, (message) => toast.show({ message }), accept); }} />
    </>
  );
}

export type ReferenceStripOptions = { max?: number; notSent?: DroppedReasons["references"]; canAdd: boolean; slots: WorkSlots; videoBlock: string | null; audioBlock?: string | null };
const notSentText = (count: number) => `${count} ${count % 10 === 1 && count % 100 !== 11 ? "не уйдёт" : "не уйдут"}`;

export function ReferenceStrip({
  frames, references: options, notSentCount,
}: { frames: { model: Pick<VideoModel, "name" | "limits">; notSent: DroppedReasons } | null; references: ReferenceStripOptions; notSentCount: number }) {
  const { references } = usePromptBar();
  const uploads = useUploads().filter((u) => !u.slot);
  const showReferences = options.canAdd || references.length > 0 || uploads.length > 0;
  const [openedId, setOpenedId] = useState<string | null>(null);
  const opened = references.find((r) => r.id === openedId);
  return (
    <div className="ref-strip" data-testid="reference-strip">
      {frames && (
        <div className="ref-strip__group" role="group" aria-label="Кадры" data-testid="frame-slots">
          <span className="ref-strip__cap">Кадры</span>
          <FrameTile slot="first" model={frames.model} notSent={frames.notSent.first} />
          <Icon icon={ArrowRightIcon} size={14} className="ref-strip__arrow" />
          <FrameTile slot="last" model={frames.model} notSent={frames.notSent.last} />
        </div>
      )}
      {frames && showReferences && <span className="ref-strip__sep" aria-hidden="true" />}
      {showReferences && (
        <div className="ref-strip__group ref-strip__group--refs" role="group" aria-label="Референсы">
          <div className="prompt-bar__refs" data-testid="reference-tray">
            {references.map((ref, i) => {
              const reason = options.notSent?.[ref.id];
              return (
                <MediaTile key={ref.id} item={ref} alt={`Референс ${i + 1}`} removeLabel="Убрать референс" onRemove={() => promptBar.removeReference(ref.id)}
                  dimmed={(options.max !== undefined && i >= options.max) || reason !== undefined} reason={reason} testId="reference-thumb" onOpen={() => setOpenedId(ref.id)} />
              );
            })}
            {uploads.map((upload) => <UploadTile key={upload.key} upload={upload} testId="reference-upload" />)}
            {options.canAdd && <AddReferenceTile slots={options.slots} videoBlock={options.videoBlock} audioBlock={options.audioBlock} />}
          </div>
        </div>
      )}
      {opened && (
        <Suspense fallback={null}>
          <ReferencePhotoWindow reference={opened} onClose={() => setOpenedId(null)} onRemove={() => promptBar.removeReference(opened.id)} />
        </Suspense>
      )}
      {notSentCount > 0 && <span className="ref-strip__count" data-testid="not-sent-count"><Icon icon={WarningCircleIcon} size={14} />{notSentText(notSentCount)}</span>}
    </div>
  );
}

const accepts = (e: DragEvent) => e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes(RESULT_DRAG_TYPE);

export function useReferenceDrop({ canAdd, videoBlock, audioBlock }: Pick<ReferenceStripOptions, "canAdd" | "videoBlock" | "audioBlock">) {
  const [over, setOver] = useState(false);
  const toast = useToast();
  if (!canAdd) return {};
  const addFiles = (files: File[]) => void addReferenceFiles(files, (message) => toast.show({ message }), { videos: videoBlock === null, audioBlock });
  return {
    "data-drop": over || undefined,
    onDragEnter: (e: DragEvent) => { if (accepts(e)) { e.preventDefault(); setOver(true); } },
    onDragOver: (e: DragEvent) => { if (accepts(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } },
    onDragLeave: (e: DragEvent) => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOver(false); },
    onDrop: (e: DragEvent) => {
      if (!accepts(e)) return;
      e.preventDefault();
      setOver(false);
      const resultId = e.dataTransfer.getData(RESULT_DRAG_TYPE);
      if (resultId) {
        addResultAsReference(resultId).catch((err: unknown) => toast.show({ message: err instanceof Error ? err.message : "Не получилось добавить референс" }));
        return;
      }
      addFiles([...e.dataTransfer.files]);
    },
    onPaste: (e: ClipboardEvent) => {
      const files = [...e.clipboardData.files];
      if (files.length === 0) return;
      e.preventDefault();
      addFiles(files);
    },
  };
}

export function StripNotice({ text, testId, alert }: { text: string; testId: string; alert?: boolean }) {
  return <p className="ref-notice" role={alert ? "alert" : "status"} data-testid={testId}><Icon icon={WarningCircleIcon} size={14} className="ref-notice__icon" /><span>{text}</span></p>;
}
