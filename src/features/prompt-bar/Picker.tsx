import { useEffect, useRef, useState, type ReactNode } from "react";
import { CheckIcon } from "@phosphor-icons/react";
import { Icon, List, ListRow, Sheet, type IconComponent } from "@ykurilov/ds-react";
import { useIsMobile } from "@/lib/useIsMobile";
import { useBackToClose } from "./sheet-gestures";

export type PickerOption = { value: string; label: string; caption?: ReactNode; meta?: ReactNode; icon?: IconComponent; unavailable?: string };

export function Picker({
  title, options, value, onChange, trigger, width = 280, content,
}: {
  title: string; options?: PickerOption[]; value: string | undefined; onChange: (value: string) => void;
  trigger: (state: { open: boolean; toggle: () => void }) => ReactNode; width?: number;
  content?: (state: { choose: (value: string) => void; mobile: boolean }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || mobile) return undefined;
    const onDown = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { setOpen(false); rootRef.current?.querySelector("button")?.focus(); } };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open, mobile]);

  const sheet = useBackToClose(open && mobile, setOpen);
  const choose = (next: string) => {
    if (mobile) return sheet.close(() => onChange(next));
    onChange(next);
    setOpen(false);
  };
  const list = content ? content({ choose, mobile }) : (
    <List className="picker__list" aria-label={title}>
      {(options ?? []).map((opt) => (
        <ListRow
          key={opt.value}
          icon={opt.icon}
          title={opt.label}
          caption={opt.unavailable ?? opt.caption}
          selected={opt.value === value}
          {...(opt.unavailable ? { className: "picker__row--off", "aria-disabled": true } : { onClick: () => choose(opt.value) })}
          trailing={<>{opt.meta && <span className="picker__meta">{opt.meta}</span>}<span className="picker__check">{opt.value === value && <Icon icon={CheckIcon} size={16} />}</span></>}
        />
      ))}
    </List>
  );

  return (
    <div className="picker" ref={rootRef}>
      {trigger({ open, toggle: () => (!mobile ? setOpen((v) => !v) : open ? sheet.close() : sheet.open()) })}
      {open && !mobile && (
        <div className="picker__pop" style={{ width }} role="dialog" aria-label={title}>
          <div className="picker__title yk-mono-label">{title}</div>
          {list}
        </div>
      )}
      {mobile && <Sheet open={open} onClose={() => sheet.close()} title={title}>{list}</Sheet>}
    </div>
  );
}
