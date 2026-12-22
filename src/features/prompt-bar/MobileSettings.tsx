import { useRef, useState, type ReactNode } from "react";
import { CaretDownIcon, CheckIcon, CopyIcon, GearSixIcon, XIcon } from "@phosphor-icons/react";
import { Button, Icon, Sheet } from "@ykurilov/ds-react";
import { tip } from "@/app/TipLayer";
import { useBackToClose, useSwipeDownToClose } from "./sheet-gestures";
import type { ParamGroup } from "./video-options";

const CHIPS_FROM = 6;
const HEAD = ".yk-sheet__grip, .yk-sheet__title, .settings-sheet__close";

export function AspectShape({ value }: { value: string }) {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value);
  const ratio = m ? [Number(m[1]), Number(m[2])] : null;
  const box = 18;
  const [w, h] = ratio ? (ratio[0]! >= ratio[1]! ? [box, (box * ratio[1]!) / ratio[0]!] : [(box * ratio[0]!) / ratio[1]!, box]) : [box, box];
  return (
    <span className="aspect-shape" aria-hidden="true">
      <i className={ratio ? "aspect-shape__frame" : "aspect-shape__frame aspect-shape__frame--free"} style={{ width: w, height: h }} />
    </span>
  );
}

export function ParamChoices({ group, onPick }: { group: ParamGroup; onPick: (value: string) => void }) {
  const chips = group.shapes || group.options.length >= CHIPS_FROM;
  const notes = group.shapes ? group.options.filter((item) => item.caption) : [];
  return (
    <div className={chips ? "settings-choices settings-choices--chips" : "settings-choices"} role="group" aria-label={group.title}>
      {group.options.map((item) => {
        const selected = item.value === group.value;
        return (
          <button key={item.value} type="button" className={chips ? "settings-chip" : "settings-option"} aria-pressed={selected}
            disabled={item.unavailable !== undefined} onClick={() => onPick(item.value)}>
            {group.shapes && <AspectShape value={item.value} />}
            <span className="settings-option__label">{item.label}</span>
            {item.unavailable
              ? <span className="settings-option__caption settings-option__caption--off">{item.unavailable}</span>
              : item.caption && !group.shapes && <span className="settings-option__caption">{item.caption}</span>}
            {!chips && <span className="settings-option__check">{selected && <Icon icon={CheckIcon} size={16} />}</span>}
          </button>
        );
      })}
      {notes.map((item) => <p key={item.value} className="settings-choices__note">{item.label} — {item.caption}</p>)}
    </div>
  );
}

export function MobileSettings({ groups, count, variants, math }: { groups: ParamGroup[]; count: ReactNode; variants: number; math: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sheet = useBackToClose(open, setOpen);
  useSwipeDownToClose(open, bodyRef, HEAD, () => sheet.close());

  return (
    <>
      <Button variant="secondary" size="sm" icon={GearSixIcon} onClick={() => { setExpanded(null); sheet.open(); }}
        aria-haspopup="dialog" aria-expanded={open} {...tip(variants > 1 ? `Настройки · вариантов: ${variants}` : "Настройки")}
        className="param-button param-button--settings" data-testid="settings-button" />
      <Sheet open={open} onClose={() => sheet.close()} title="Настройки">
        <Button variant="ghost" size="sm" icon={XIcon} className="settings-sheet__close" aria-label="Закрыть" onClick={() => sheet.close()} />
        <div className="settings-sheet" ref={bodyRef}>
          {groups.map((group) => {
            const isOpen = expanded === group.title;
            return (
              <section key={group.title} className="settings-sheet__group" aria-label={group.title}>
                <button type="button" className="settings-row" aria-expanded={isOpen} aria-label={`${group.title}: ${group.current}`}
                  onClick={() => setExpanded(isOpen ? null : group.title)}>
                  <Icon icon={group.icon} size={18} className="settings-row__icon" />
                  <span className="settings-row__title">{group.title}</span>
                  <span className="settings-row__value">{group.current}</span>
                  <Icon icon={CaretDownIcon} size={14} className="settings-row__caret" />
                </button>
                {isOpen && <ParamChoices group={group} onPick={(v) => { group.onChange(v); setExpanded(null); }} />}
              </section>
            );
          })}
          <section className="settings-sheet__group settings-sheet__count" aria-label="Варианты">
            <Icon icon={CopyIcon} size={18} className="settings-row__icon" />
            <span className="settings-row__title">Варианты</span>
            {math}
            {count}
          </section>
        </div>
      </Sheet>
    </>
  );
}
