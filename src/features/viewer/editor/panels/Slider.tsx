import type { CSSProperties } from "react";
import { formatControl, type ControlSpec } from "@shared/photo-edit/controls";

const spokenValue = (control: ControlSpec, value: number) =>
  value === control.neutral
    ? "без изменений"
    : `${value > control.neutral ? control.high : control.low} на ${formatControl({ ...control, neutral: 0 }, Math.abs(value - control.neutral)).replace("+", "")}`;

const fillOf = (control: ControlSpec, value: number) => {
  const at = (v: number) => ((v - control.min) / (control.max - control.min)) * 100;
  const zero = at(control.neutral);
  return { ["--from" as string]: `${Math.min(zero, at(value))}%`, ["--to" as string]: `${Math.max(zero, at(value))}%` } as CSSProperties;
};

export function ControlSlider({
  control, value, onChange, testId, track, label = control.label,
}: {
  control: ControlSpec;
  value: number;
  onChange: (value: number) => void;
  testId: string;
  track?: string;
  label?: string;
}) {
  return (
    <label className="tune__row" onDoubleClick={() => onChange(control.neutral)}>
      <span className="tune__name">{label}</span>
      <output className="tune__value" aria-hidden data-changed={value !== control.neutral || undefined}>{formatControl(control, value)}</output>
      <input
        type="range"
        className={`tune__slider${track ? " tune__slider--painted" : ""}`}
        min={control.min}
        max={control.max}
        step={control.divisor ? 5 : 1}
        value={value}
        style={{ ...fillOf(control, value), ...(track ? { ["--track" as string]: track } : {}) } as CSSProperties}
        aria-valuetext={spokenValue(control, value)}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
        data-testid={testId}
      />
    </label>
  );
}
