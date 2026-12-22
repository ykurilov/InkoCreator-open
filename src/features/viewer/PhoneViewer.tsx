import { useRef, useState, type RefObject } from "react";
import {
  ArrowsClockwiseIcon, CaretLeftIcon, CaretRightIcon, DotsThreeIcon, ImageSquareIcon, InfoIcon,
  PaintBrushIcon, SkipBackIcon, SkipForwardIcon, SlidersHorizontalIcon, StackIcon, TrashIcon, XIcon,
} from "@phosphor-icons/react";
import { Button, Sheet } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import type { GenerationDetails } from "@shared/api/generations";
import { isCharacterSheet } from "@shared/character-sheet-label";
import { tip } from "@/app/TipLayer";
import { useBackToClose } from "@/features/prompt-bar/sheet-gestures";
import { SHARE_TITLE, ShareButton } from "@/features/share/ShareButton";
import { SharePanel } from "@/features/share/SharePanel";
import { useMediaQuery } from "@/lib/useIsMobile";
import { busyButton, type ViewerBusyAction } from "./busy";
import { formatChoiceOf } from "./download-format";
import { SaveOtherFormatRow, SaveResultButton } from "./SaveResultButton";
import { PAGE_GAP_PX } from "./swipe";
import type { useNeighbors } from "./useNeighbors";
import { usePhoneSwipes } from "./usePhoneSwipes";
import { useStageGestures, type DragPhase, type StageDrag } from "./useStageGestures";
import { useStripPaging } from "./useStripPaging";
import { FavoriteButton, Frame, ResultDetails, type Catalog } from "./ViewerParts";

const NARROW_WINDOW = "(max-width: 700px)";
const PHONE_SCREEN_MAX_PX = 500;
const phoneScreen = () => window.matchMedia("(pointer: coarse)").matches && Math.min(window.screen.width, window.screen.height) <= PHONE_SCREEN_MAX_PX;

export function usePhoneViewer(): boolean {
  const narrow = useMediaQuery(NARROW_WINDOW);
  const [phone] = useState(phoneScreen);
  return narrow || phone;
}

export type ViewerActions = {
  close: () => void; favorite: () => void; repeat: () => void; asReference: () => void;
  asFrame: (slot: "first" | "last") => void; continueVideo: () => void; remove: () => void;
  brushEdit: () => void; edit: () => void; layers: () => void; busy: ViewerBusyAction | null;
};

type SheetMode = "details" | "actions" | "share";
const SHEET_TITLES: Record<SheetMode, string> = {
  details: "Подробнее", actions: "Действия", share: SHARE_TITLE,
};

export function PhoneViewer({
  item, details, catalog, actions, canRepeat, brushEditable, editable, layersEditable, neighbors, closeRef, rootRef,
}: {
  item: FeedItem; details?: GenerationDetails; catalog?: Catalog; actions: ViewerActions;
  canRepeat: boolean; brushEditable: boolean; editable: boolean; layersEditable: boolean;
  neighbors: ReturnType<typeof useNeighbors>; closeRef: RefObject<HTMLButtonElement | null>; rootRef: RefObject<HTMLDivElement | null>;
}) {
  const [chromeHidden, setChromeHidden] = useState(false);
  const [sheet, setSheet] = useState<SheetMode | null>(null);
  const back = useBackToClose(sheet !== null, (open) => { if (!open) setSheet(null); });
  const openSheet = (mode: SheetMode) => { back.open(); setSheet(mode); };
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const dimRef = useRef<HTMLDivElement>(null);
  const ready = item.status === "ready";
  const characterSheet = isCharacterSheet(item);
  const video = item.kind === "video";

  const toggleChrome = () => {
    if (video) return;
    const active = document.activeElement;
    if (!chromeHidden && active instanceof HTMLElement && active.closest(".viewer__bar, .viewer__side")) rootRef.current?.focus({ preventScroll: true });
    setChromeHidden((h) => !h);
  };

  const onVerticalDrag = usePhoneSwipes({
    rootRef, stageRef, frameRef, dimRef, resultId: item.id, sheetOpen: sheet !== null,
    openSheet: () => openSheet("details"), closeSheet: () => back.close(), close: actions.close,
  });
  const onPageDrag = useStripPaging({ stripRef, itemId: item.id, hasPrev: neighbors.prev !== null, hasNext: neighbors.next !== null, goPrev: neighbors.goPrev, goNext: neighbors.goNext });
  const onDrag = (phase: DragPhase, drag: StageDrag) => {
    if (phase === "abort") {
      onPageDrag(phase, { ...drag, axis: "horizontal" });
      if (drag.axis !== "horizontal") onVerticalDrag(phase, drag);
    } else if (drag.axis === "horizontal") onPageDrag(phase, drag);
    else onVerticalDrag(phase, drag);
  };
  const { zoomed } = useStageGestures({ stageRef, frameRef, zoomable: !video && ready, resetKey: item.id, onTap: toggleChrome, onDrag });

  const fromSheet = (action: () => void) => () => back.close(action);
  const formatChoice = formatChoiceOf(item);

  const sheetActions = (
    <div className="viewer-sheet__actions" role="group" aria-label="Действия">
      {video ? (
        <Button variant="secondary" icon={SkipForwardIcon} onClick={fromSheet(actions.continueVideo)} {...busyButton(actions.busy, "continue", !item.lastFrameReady)} className="viewer-sheet__main" data-testid="viewer-continue">
          Продолжить с последнего кадра
        </Button>
      ) : (
        <Button variant="secondary" icon={ImageSquareIcon} onClick={fromSheet(actions.asReference)} {...busyButton(actions.busy, "reference", !ready)} className="viewer-sheet__main">
          Как референс
        </Button>
      )}
      <div className="viewer-sheet__list">
        {formatChoice && <SaveOtherFormatRow item={item} choice={formatChoice} className="viewer-sheet__row" onDone={() => back.close()} />}
        {brushEditable && <Button variant="link" icon={PaintBrushIcon} onClick={fromSheet(actions.brushEdit)} className="viewer-sheet__row" data-testid="viewer-brush-edit">Править кистью</Button>}
        {editable && <Button variant="link" icon={SlidersHorizontalIcon} onClick={fromSheet(actions.edit)} className="viewer-sheet__row" data-testid="viewer-edit">Редактировать</Button>}
        {layersEditable && <Button variant="link" icon={StackIcon} onClick={fromSheet(actions.layers)} className="viewer-sheet__row" data-testid="viewer-layers">Слои</Button>}
        {!video && !characterSheet && (
          <>
            <Button variant="link" icon={SkipBackIcon} onClick={fromSheet(() => actions.asFrame("first"))} {...busyButton(actions.busy, "first", !ready)} className="viewer-sheet__row" data-testid="viewer-as-first-frame">Как первый кадр</Button>
            <Button variant="link" icon={SkipForwardIcon} onClick={fromSheet(() => actions.asFrame("last"))} {...busyButton(actions.busy, "last", !ready)} className="viewer-sheet__row" data-testid="viewer-as-last-frame">Как последний кадр</Button>
          </>
        )}
        <Button variant="link" icon={TrashIcon} onClick={fromSheet(actions.remove)} disabled={item.status === "pending"} className="viewer-sheet__row viewer-sheet__row--delete" data-testid="viewer-delete">Удалить</Button>
      </div>
    </div>
  );

  const slides = [
    ...(neighbors.prev ? [{ slide: neighbors.prev, place: "prev" }] : []),
    { slide: item, place: "current" },
    ...(neighbors.next ? [{ slide: neighbors.next, place: "next" }] : []),
  ];
  const classes = ["viewer", "viewer--phone", video && "viewer--video", chromeHidden && !sheet && !video && "viewer--chrome-hidden"].filter(Boolean).join(" ");

  return (
    <div ref={rootRef} tabIndex={-1} className={classes} role="dialog" aria-modal="true" aria-label="Просмотр результата" data-testid="viewer">
      <div className="viewer__dim" ref={dimRef} aria-hidden />
      <div className="viewer__stage" ref={stageRef} data-zoomed={zoomed ? "true" : undefined} data-testid="viewer-stage">
        <div className="viewer__strip" ref={stripRef} style={{ ["--viewer-page-gap" as string]: `${PAGE_GAP_PX}px` }}>
          {slides.map(({ slide, place }) => (
            <div key={slide.id} className={`viewer__slide viewer__slide--${place}${slide.kind === "video" ? " viewer__slide--video" : ""}`} aria-hidden={place === "current" ? undefined : true}>
              <Frame item={slide} frameRef={place === "current" ? frameRef : undefined} peek={place !== "current"} />
            </div>
          ))}
        </div>
      </div>

      <Button variant="secondary" icon={CaretLeftIcon} {...tip("Предыдущий")} className="viewer__side viewer__side--prev" disabled={!neighbors.prev} onClick={neighbors.goPrev} />
      <Button variant="secondary" icon={CaretRightIcon} {...tip("Следующий")} className="viewer__side viewer__side--next" disabled={!neighbors.next} onClick={neighbors.goNext} />

      <div className="viewer__bar viewer__bar--top">
        <Button ref={closeRef} variant="ghost" icon={XIcon} {...tip("Закрыть")} className="viewer__chip" onClick={actions.close} />
        <Button variant="ghost" icon={InfoIcon} {...tip("Подробнее")} aria-haspopup="dialog" aria-expanded={sheet === "details"} className="viewer__chip" onClick={() => openSheet("details")} />
      </div>

      <div className="viewer__bar viewer__bar--bottom" role="toolbar" aria-label="Действия с работой">
        <SaveResultButton item={item} look="icon" />
        <ShareButton item={item} look="icon" onOpen={() => openSheet("share")} />
        <FavoriteButton isFavorite={item.isFavorite} disabled={!ready} onClick={actions.favorite} />
        {canRepeat && <Button variant="ghost" icon={ArrowsClockwiseIcon} {...tip("Повторить")} onClick={actions.repeat} {...busyButton(actions.busy, "repeat")} />}
        {item.status === "failed" && editable && <Button variant="ghost" icon={SlidersHorizontalIcon} {...tip("Вернуться к правке")} onClick={actions.edit} data-testid="viewer-edit-again" />}
        <Button variant="ghost" icon={DotsThreeIcon} {...tip("Ещё")} aria-haspopup="dialog" aria-expanded={sheet === "actions"} onClick={() => openSheet("actions")} data-testid="viewer-more" />
      </div>

      <Sheet open={sheet !== null} onClose={() => back.close()} title={SHEET_TITLES[sheet ?? "details"]}>
        {sheet === "share" ? (
          <SharePanel resultId={item.id} />
        ) : (
          <div className="viewer-sheet" data-testid="viewer-details-sheet">
            {sheet === "actions" && sheetActions}
            <ResultDetails item={item} details={details} catalog={catalog} />
            {sheet === "details" && sheetActions}
          </div>
        )}
      </Sheet>
    </div>
  );
}
