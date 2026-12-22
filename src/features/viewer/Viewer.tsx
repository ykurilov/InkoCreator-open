import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowsClockwiseIcon, CaretDownIcon, CaretLeftIcon, CaretRightIcon, ImageSquareIcon,
  PaintBrushIcon, SkipBackIcon, SkipForwardIcon, SlidersHorizontalIcon, StackIcon, TrashIcon, XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, EmptyState, useToast } from "@ykurilov/ds-react";
import { useLocation, useSearch } from "wouter";
import type { FeedItem, FeedTab } from "@shared/api/feed";
import { isImageEdit } from "@shared/api/image-edit";
import { isCharacterSheet } from "@shared/character-sheet-label";
import { tip } from "@/app/TipLayer";
import { FEED_TABS } from "@/features/feed/cache";
import { useDeleteResult } from "@/features/feed/useDeleteResult";
import type { LaunchResult } from "@/features/prompt-bar/launch";
import { ShareButton } from "@/features/share/ShareButton";
import { ApiRequestError } from "@/lib/api";
import { holdStaleReloadFor } from "@/lib/staleBuildReload";
import { addAsFrame, addAsReference, continueFromLastFrame, repeatWork, toggleFavorite } from "./actions";
import { canBrushEdit } from "./brush-edit";
import { BrushEdit } from "./BrushEdit";
import { busyActionOf, busyButton, finishBusy, startBusy, type ViewerBusy, type ViewerBusyAction } from "./busy";
import { canCrop } from "./crop";
import { resumeOf, type Resume } from "./editor/draft";
import { ImageEditor, type LeaveEditor } from "./editor/ImageEditor";
import { createViewerLayers, placeLayers, useLayersFocus, ViewerLayersContext } from "./layers";
import { PhoneViewer, usePhoneViewer, type ViewerActions } from "./PhoneViewer";
import { useGenerationDetails, useViewerResult, viewerKeys } from "./queries";
import { canRepeatWork } from "./repeat";
import { SaveResultButton } from "./SaveResultButton";
import { canEditLayers, SvgLayersEditor } from "./svg-layers/SvgLayersEditor";
import { useNeighbors } from "./useNeighbors";
import { errorText, FavoriteButton, formatDate, Frame, ResultDetails, useCatalog } from "./ViewerParts";
import "./viewer.css";

const SAVED_NOTICE_MS = 6_000;

function ViewerScreen({ item, tab }: { item: FeedItem; tab: FeedTab }) {
  const client = useQueryClient();
  const toast = useToast();
  const [, navigate] = useLocation();
  const catalog = useCatalog();
  const details = useGenerationDetails(item.generationId).data;
  const closeRef = useRef<HTMLButtonElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const phoneRootRef = useRef<HTMLDivElement>(null);
  const removeResult = useDeleteResult();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [layers] = useState(createViewerLayers);
  const [brushFor, setBrushFor] = useState<string | null>(null);
  const [editFor, setEditFor] = useState<{ id: string; resume: Resume | null } | null>(null);
  const [layersFor, setLayersFor] = useState<string | null>(null);
  const leaveEditor = useRef<LeaveEditor | null>(null);

  useEffect(() => { setBrushFor(null); setEditFor(null); setLayersFor(null); }, [item.id]);

  const busyRef = useRef<ViewerBusy>({});
  const [busyByWork, setBusyByWork] = useState<ViewerBusy>({});
  const busy = busyActionOf(busyByWork, item.id);
  const query = tab === "all" ? "" : `?tab=${tab}`;
  const close = () => navigate(`/${query}`);
  const neighbors = useNeighbors(tab, item.id, (other) => navigate(`/r/${other.id}${query}`, { replace: true }));

  useEffect(() => {
    (viewerRef.current ?? closeRef.current)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && e.target.closest("input, textarea, [contenteditable]");
      const overlay = document.querySelector(".yk-overlay, .picker__pop, .add-menu, .mask-menu");
      if (e.key === "Escape" && !typing && !overlay && !e.defaultPrevented) navigate(`/${query}`);
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = overflow; };
  }, [navigate, query]);

  const updateBusy = (next: ViewerBusy) => { busyRef.current = next; setBusyByWork(next); };
  const whileBusy = (action: ViewerBusyAction, run: () => Promise<unknown>, fallback: string, onOk: () => void) => {
    const started = startBusy(busyRef.current, item.id, action);
    if (!started) return;
    updateBusy(started);
    void run().then(onOk, (err: unknown) => toast.show({ message: errorText(err, fallback) })).finally(() => updateBusy(finishBusy(busyRef.current, item.id)));
  };

  const reportLaunch = (result: LaunchResult, accepted: string) => {
    if (result.joined) return result.ok;
    toast.show({ message: result.ok ? (result.notice ?? accepted) : result.message });
    return result.ok;
  };
  const reportEdit = (r: LaunchResult) => reportLaunch(r, "Меняем — результат появится в ленте");

  const favorite = () => toggleFavorite(client, item, !item.isFavorite).catch((err: unknown) => toast.show({ message: errorText(err, "Не получилось обновить избранное") }));
  const repeat = () => whileBusy("repeat", () => repeatWork(client, item), "Не получилось повторить", () => navigate("/"));
  const asReference = () => whileBusy("reference", () => addAsReference(item.id), "Не получилось добавить референс", () => toast.show({ message: "Добавлено в референсы" }));
  const asFrame = (slot: "first" | "last") => whileBusy(slot, () => addAsFrame(item.id, slot), "Не получилось поставить кадр", () => navigate("/"));
  const continueVideo = () => whileBusy("continue", () => continueFromLastFrame(item.id), "Не получилось продолжить с последнего кадра", () => navigate("/"));
  const remove = () => {
    close();
    removeResult(item);
    client.removeQueries({ queryKey: viewerKeys.result(item.id) });
    client.removeQueries({ queryKey: ["result-neighbors"] });
  };

  const ready = item.status === "ready";
  const sheet = isCharacterSheet(item);
  const phone = usePhoneViewer();
  const layersFocus = useLayersFocus(layers);
  const covered = (brushFor === item.id && catalog !== undefined) || editFor?.id === item.id || layersFor === item.id;

  useLayoutEffect(() => {
    const root = (phone ? phoneRootRef : viewerRef).current;
    if (root) placeLayers(layers, root, { covered, focused: layersFocus.current });
  }, [phone, layers, covered, layersFocus]);

  const canRepeat = !sheet && canRepeatWork(item, details);
  const brushEditable = catalog !== undefined && canBrushEdit(item);
  const resume = isImageEdit(item) ? resumeOf(details) : null;
  const editable = !(isImageEdit(item) && !details) && (canCrop(item) || (item.status === "failed" && resume !== null));
  const layersEditable = canEditLayers(item);
  const openBrush = () => setBrushFor(item.id);
  const openEditor = () => setEditFor({ id: item.id, resume });
  const openLayers = () => setLayersFor(item.id);
  const editorOpen = editFor?.id === item.id;
  const layersOpen = layersFor === item.id;

  const editSaved = (result: FeedItem, open: boolean) => {
    holdStaleReloadFor(SAVED_NOTICE_MS);
    if (open) { setEditFor(null); setLayersFor(null); }
    toast.show({
      message: result.status === "pending" ? "Сохраняю — правка уже в ленте" : "Сохранено в ленте",
      actionLabel: "Открыть",
      onAction: () => {
        const go = () => navigate(`/r/${result.id}${query}`);
        if (leaveEditor.current) leaveEditor.current(go); else go();
      },
      duration: SAVED_NOTICE_MS,
    });
  };

  const overlays = (
    <ViewerLayersContext value={layers}>
      {brushFor === item.id && catalog && <BrushEdit item={item} catalog={catalog} onClose={() => setBrushFor(null)} onLaunched={reportEdit} />}
      {editFor && editorOpen && <ImageEditor item={editFor.resume?.item ?? item} resume={editFor.resume} phone={phone} onClose={() => setEditFor(null)} onSaved={editSaved} leaveRef={leaveEditor} />}
      {layersOpen && <SvgLayersEditor item={item} onClose={() => setLayersFor(null)} onSaved={editSaved} leaveRef={leaveEditor} />}
    </ViewerLayersContext>
  );

  if (phone) {
    const actions: ViewerActions = { close, favorite, repeat, asReference, asFrame, continueVideo, remove, brushEdit: openBrush, edit: openEditor, layers: openLayers, busy };
    return (
      <>
        <PhoneViewer rootRef={phoneRootRef} item={item} details={details} catalog={catalog} actions={actions} canRepeat={canRepeat}
          brushEditable={brushEditable} editable={editable} layersEditable={layersEditable}
          neighbors={neighbors} closeRef={closeRef} />
        {overlays}
      </>
    );
  }

  return (
    <>
      <div ref={viewerRef} tabIndex={-1} className={`viewer${detailsOpen ? " viewer--details-open" : ""}`} role="dialog" aria-modal="true" aria-label="Просмотр результата" data-testid="viewer">
        <div className="viewer__layout">
          <div className="viewer__stage" {...neighbors.swipe}>
            <Frame key={item.id} item={item} />
            <Button variant="secondary" icon={CaretLeftIcon} {...tip("Предыдущий")} className="viewer__nav viewer__nav--prev" disabled={!neighbors.prev} onClick={neighbors.goPrev} />
            <Button variant="secondary" icon={CaretRightIcon} {...tip("Следующий")} className="viewer__nav viewer__nav--next" disabled={!neighbors.next} onClick={neighbors.goNext} />
          </div>

          <aside className="viewer__panel" aria-label="Сведения о результате">
            <header className="viewer__head">
              <div className="viewer__who"><strong>Вы</strong><span>{formatDate(item.createdAt)}</span></div>
              <div className="viewer__head-actions">
                <Button variant="secondary" icon={CaretDownIcon} className="viewer__details-toggle" aria-expanded={detailsOpen} onClick={() => setDetailsOpen((o) => !o)}>Подробнее</Button>
                {brushEditable && <Button variant="ghost" icon={PaintBrushIcon} {...tip("Править кистью")} aria-haspopup="dialog" aria-expanded={brushFor === item.id} onClick={openBrush} data-testid="viewer-brush-edit" />}
                {editable && <Button variant="ghost" icon={SlidersHorizontalIcon} {...tip("Редактировать: кадр, цвет и свет")} aria-haspopup="dialog" aria-expanded={editorOpen} onClick={openEditor} data-testid="viewer-edit" />}
                {layersEditable && <Button variant="ghost" icon={StackIcon} {...tip("Слои: сдвинуть, спрятать, поправить надписи")} aria-haspopup="dialog" aria-expanded={layersOpen} onClick={openLayers} data-testid="viewer-layers" />}
                <FavoriteButton isFavorite={item.isFavorite} disabled={!ready} onClick={favorite} />
                <Button ref={closeRef} variant="ghost" icon={XIcon} {...tip("Закрыть")} onClick={close} />
              </div>
            </header>

            <ResultDetails item={item} details={details} catalog={catalog} />

            <footer className="viewer__actions">
              <div className="viewer__actions-main">
                {item.status === "failed" && editable && <Button icon={SlidersHorizontalIcon} onClick={openEditor} data-testid="viewer-edit-again">Вернуться к правке</Button>}
                {canRepeat && <Button icon={ArrowsClockwiseIcon} onClick={repeat} {...busyButton(busy, "repeat")}>Повторить</Button>}
                <SaveResultButton item={item} look="text" variant={canRepeat || (item.status === "failed" && editable) ? "secondary" : "primary"} />
              </div>
              <div className="viewer__actions-more">
                <ShareButton item={item} look="link" />
                {item.kind === "video" ? (
                  <Button variant="link" icon={SkipForwardIcon} onClick={continueVideo} {...busyButton(busy, "continue", !item.lastFrameReady)} data-testid="viewer-continue">
                    Продолжить с последнего кадра
                  </Button>
                ) : (
                  <Button variant="link" icon={ImageSquareIcon} onClick={asReference} {...busyButton(busy, "reference", !ready)}>Как референс</Button>
                )}
                {item.kind === "image" && !sheet && (
                  <>
                    <Button variant="link" icon={SkipBackIcon} onClick={() => asFrame("first")} {...busyButton(busy, "first", !ready)} data-testid="viewer-as-first-frame">Как первый кадр</Button>
                    <Button variant="link" icon={SkipForwardIcon} onClick={() => asFrame("last")} {...busyButton(busy, "last", !ready)} data-testid="viewer-as-last-frame">Как последний кадр</Button>
                  </>
                )}
              </div>
              <div className="viewer__danger">
                <Button variant="link" size="sm" icon={TrashIcon} className="viewer__delete" onClick={remove} disabled={item.status === "pending"} data-testid="viewer-delete">Удалить</Button>
              </div>
            </footer>
          </aside>
        </div>
      </div>
      {overlays}
    </>
  );
}

function LoadFailed({ error, retry }: { error: unknown; retry: () => void }) {
  const [, navigate] = useLocation();
  const notFound = error instanceof ApiRequestError && error.status === 404;
  return (
    <div className="viewer viewer--empty" role="dialog" aria-modal="true" aria-label="Просмотр результата">
      <EmptyState
        title={notFound ? "Результат не найден" : "Не получилось открыть результат"}
        description={notFound ? "Возможно, ссылка устарела." : "Проверьте интернет и попробуйте ещё раз."}
        actions={<>{!notFound && <Button onClick={retry}>Повторить</Button>}<Button variant="secondary" onClick={() => navigate("/")}>В студию</Button></>}
      />
    </div>
  );
}

function Loading() {
  const [, navigate] = useLocation();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, [contenteditable]"))) navigate("/"); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate]);
  return (
    <div className="viewer viewer--empty" role="dialog" aria-modal="true" aria-label="Просмотр результата" aria-busy>
      <Button variant="ghost" icon={XIcon} {...tip("Закрыть")} className="viewer__loading-close" onClick={() => navigate("/")} />
    </div>
  );
}

export function Viewer({ params }: { params: { id: string } }) {
  const requested = new URLSearchParams(useSearch()).get("tab");
  const tab = FEED_TABS.find((known) => known === requested) ?? "all";
  const { data: item, isError, error, refetch } = useViewerResult(params.id);
  const gone = error instanceof ApiRequestError && error.status === 404;
  if (item && !gone) return <ViewerScreen item={item} tab={tab} />;
  if (isError) return <LoadFailed error={error} retry={() => void refetch()} />;
  return <Loading />;
}
