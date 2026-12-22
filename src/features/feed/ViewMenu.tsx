import { useCallback, useRef, useState, type CSSProperties } from "react";
import { CalendarBlankIcon, CheckIcon, ColumnsIcon, GridFourIcon, SquareIcon, SquaresFourIcon } from "@phosphor-icons/react";
import { Icon, Sheet, Switch, type IconComponent } from "@ykurilov/ds-react";
import { useBackToClose } from "@/features/prompt-bar/sheet-gestures";
import { useDismiss } from "@/lib/useDismiss";
import { useIsMobile } from "@/lib/useIsMobile";
import { updateFeedView, useFeedView } from "./useFeedView";
import { CARD_SIZES, type FeedLayout } from "./view";

const LAYOUTS: { value: FeedLayout; label: string; icon: IconComponent }[] = [
  { value: "square", label: "Квадраты", icon: SquaresFourIcon },
  { value: "masonry", label: "Плитка", icon: ColumnsIcon },
];

function ViewOptions() {
  const view = useFeedView();
  return (
    <>
      <section className="view-menu__group" aria-label="Раскладка">
        <div className="view-menu__title">Раскладка</div>
        {LAYOUTS.map((l) => (
          <button key={l.value} type="button" className="view-menu__row" aria-pressed={view.layout === l.value} onClick={() => updateFeedView({ layout: l.value })}>
            <Icon icon={l.icon} size={18} />
            <span className="view-menu__label">{l.label}</span>
            <span className="view-menu__check">{view.layout === l.value && <Icon icon={CheckIcon} size={16} />}</span>
          </button>
        ))}
      </section>
      <div className="view-menu__group">
        <label className="view-menu__row" htmlFor="feed-view-by-date">
          <Icon icon={CalendarBlankIcon} size={18} />
          <span className="view-menu__label">Разделить по датам</span>
          <Switch id="feed-view-by-date" aria-label="Разделить по датам" checked={view.byDate} onCheckedChange={(byDate) => updateFeedView({ byDate })} />
        </label>
      </div>
      <section className="view-menu__group" aria-label="Размер карточек">
        <div className="view-menu__title">Размер карточек</div>
        <div className="view-menu__size">
          <Icon icon={SquareIcon} size={12} />
          <input type="range" className="view-menu__slider" min={CARD_SIZES[0]} max={CARD_SIZES.at(-1)} step={1} value={view.size}
            onChange={(e) => updateFeedView({ size: Number(e.target.value) })} aria-label="Размер карточек"
            style={{ "--fill": `${(view.size / CARD_SIZES.at(-1)!) * 100}%` } as CSSProperties} />
          <Icon icon={SquareIcon} size={20} />
        </div>
      </section>
    </>
  );
}

export function ViewMenu() {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open && !mobile, rootRef, close);
  const sheet = useBackToClose(open && mobile, setOpen);

  return (
    <div className="view-menu" ref={rootRef}>
      <button type="button" className="view-menu__button" onClick={() => (!mobile ? setOpen((v) => !v) : open ? sheet.close() : sheet.open())}
        aria-haspopup="dialog" aria-expanded={open} aria-label="Вид" data-testid="view-menu-button">
        <Icon icon={GridFourIcon} size={18} /><span className="view-menu__button-text">Вид</span>
      </button>
      {mobile ? (
        <Sheet open={open} onClose={() => sheet.close()} title="Вид"><div className="view-menu__sheet" data-testid="view-menu"><ViewOptions /></div></Sheet>
      ) : open && (
        <div className="view-menu__pop" role="dialog" aria-label="Вид" data-testid="view-menu"><ViewOptions /></div>
      )}
    </div>
  );
}
