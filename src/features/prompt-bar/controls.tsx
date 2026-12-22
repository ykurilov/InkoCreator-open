import type { ReactNode } from "react";
import { CaretDownIcon, MinusIcon, PlusIcon, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { Button, Icon, MonoNum } from "@ykurilov/ds-react";
import { tip } from "@/app/TipLayer";
import { ParamChoices } from "./MobileSettings";
import { Picker } from "./Picker";
import type { ParamGroup } from "./video-options";

export function ModelTrigger({
  icon, label, open, toggle, testId,
}: { icon: PhosphorIcon; label: string; open: boolean; toggle: () => void; testId?: string }) {
  return (
    <Button
      variant="secondary"
      size="sm"
      icon={icon}
      onClick={toggle}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={`Модель: ${label}`}
      data-tip="Модель"
      className="param-button param-button--model"
      data-testid={testId}
    >
      <span className="param-button__label">{label}</span>
      <Icon icon={CaretDownIcon} size={12} className="param-button__caret" />
    </Button>
  );
}

export function Stepper({ value, max, onChange }: { value: number; max: number; onChange: (count: number) => void }) {
  return (
    <div className="stepper" role="group" aria-label="Сколько вариантов">
      <Button variant="ghost" size="sm" icon={MinusIcon} {...tip("Меньше вариантов")} disabled={value <= 1} onClick={() => onChange(value - 1)} />
      <MonoNum className="stepper__value" aria-live="polite" data-testid="variant-count">{value}/{max}</MonoNum>
      <Button variant="ghost" size="sm" icon={PlusIcon} {...tip("Больше вариантов")} disabled={value >= max} onClick={() => onChange(value + 1)} />
    </div>
  );
}

export function ParamControl({ group }: { group: ParamGroup }): ReactNode {
  const cls = group.iconOnly ? "param-button param-button--icon" : "param-button";
  const tipText = group.iconOnly ? `${group.title}: ${group.current}` : group.title;
  if (group.toggle) {
    const on = group.value === "on";
    return (
      <Button variant="secondary" size="sm" icon={group.icon} aria-pressed={on} aria-label={`${group.title}: ${on ? "включён" : "выключен"}`}
        data-tip={tipText} className={cls} onClick={() => group.onChange(on ? "off" : "on")}>
        {group.iconOnly ? null : group.current}
      </Button>
    );
  }
  return (
    <Picker
      title={group.title}
      options={group.options}
      value={group.value}
      onChange={group.onChange}
      width={group.width}
      content={group.shapes ? ({ choose }) => <ParamChoices group={group} onPick={choose} /> : undefined}
      trigger={({ open, toggle }) => (
        <Button variant="secondary" size="sm" icon={group.icon} onClick={toggle} aria-expanded={open} aria-haspopup="dialog"
          aria-label={`${group.title}: ${group.current}`} data-tip={tipText} className={cls}>
          {group.iconOnly ? null : group.current}
        </Button>
      )}
    />
  );
}
