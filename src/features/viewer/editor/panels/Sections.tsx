import { useState, type ReactNode } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { GLOBAL_CONTROLS, type SectionId } from "@shared/photo-edit/controls";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import { globalValue, setCurve, setGlobal, setGradingControl, setMixer, setWheel } from "../draft";
import { CurvePanel } from "./CurvePanel";
import { GradingPanel } from "./GradingPanel";
import { MixerPanel } from "./MixerPanel";
import { ControlSlider } from "./Slider";

export type SubId = "sliders" | "curve" | "mixer" | "grading";
export const SUBS: Record<SectionId, { id: SubId; label: string }[]> = {
  light: [{ id: "sliders", label: "Свет" }, { id: "curve", label: "Кривая" }],
  color: [{ id: "sliders", label: "Цвет" }, { id: "mixer", label: "По оттенкам" }, { id: "grading", label: "Тонирование" }],
  detail: [{ id: "sliders", label: "Детали" }],
  effects: [{ id: "sliders", label: "Эффекты" }],
};

const TRACKS: Partial<Record<string, string>> = {
  temperature: "linear-gradient(90deg, #4f7fd9, #c9c9c9 50%, #e0b63d)",
  tint: "linear-gradient(90deg, #4fae5a, #c9c9c9 50%, #c24fc0)",
};

export function subChanged(recipe: EditRecipe, section: SectionId, sub: SubId): boolean {
  if (sub === "curve") return !!recipe.curve && Object.values(recipe.curve).some(Boolean);
  if (sub === "mixer") return !!recipe.mixer && Object.values(recipe.mixer).some((hue) => hue && Object.values(hue).some(Boolean));
  if (sub === "grading") return !!recipe.grading && Object.entries(recipe.grading).some(([, v]) => (typeof v === "object" ? v.sat || v.lum : false));
  return GLOBAL_CONTROLS.some((control) => control.section === section && globalValue(recipe, control.id) !== control.neutral);
}

type Props = { recipe: EditRecipe; onRecipe: (change: (recipe: EditRecipe) => EditRecipe) => void };

function SubPanel({ section, sub, recipe, onRecipe }: Props & { section: SectionId; sub: SubId }) {
  if (sub === "curve") return <CurvePanel curve={recipe.curve} onCurve={(channel, points) => onRecipe((r) => setCurve(r, channel, points))} />;
  if (sub === "mixer") return <MixerPanel mixer={recipe.mixer} onMixer={(hue, channel, value) => onRecipe((r) => setMixer(r, hue, channel, value))} />;
  if (sub === "grading") {
    return (
      <GradingPanel
        grading={recipe.grading}
        onWheel={(wheel, values) => onRecipe((r) => setWheel(r, wheel, values))}
        onControl={(id, value) => onRecipe((r) => setGradingControl(r, id, value))}
      />
    );
  }
  return (
    <div className="tune__group">
      {GLOBAL_CONTROLS.filter((control) => control.section === section).map((control) => (
        <ControlSlider
          key={control.id}
          control={control}
          value={globalValue(recipe, control.id)}
          onChange={(value) => onRecipe((r) => setGlobal(r, control.id, value))}
          track={TRACKS[control.id]}
          testId={`adjust-${control.id}`}
        />
      ))}
    </div>
  );
}

export const SectionPart = SubPanel;

export function SectionBody({ section, recipe, onRecipe }: Props & { section: SectionId }) {
  const [open, setOpen] = useState<SubId | null>(null);
  return (
    <>
      <SubPanel section={section} sub="sliders" recipe={recipe} onRecipe={onRecipe} />
      {SUBS[section].filter((sub) => sub.id !== "sliders").map((sub) => (
        <Disclosure
          key={sub.id}
          label={sub.label}
          open={open === sub.id}
          changed={subChanged(recipe, section, sub.id)}
          onToggle={() => setOpen(open === sub.id ? null : sub.id)}
          testId={`sub-${sub.id}`}
        >
          <SubPanel section={section} sub={sub.id} recipe={recipe} onRecipe={onRecipe} />
        </Disclosure>
      ))}
    </>
  );
}

export function Disclosure({
  label, open, changed, onToggle, testId, level = "sub", children,
}: {
  label: string;
  open: boolean;
  changed: boolean;
  onToggle: () => void;
  testId: string;
  level?: "section" | "sub";
  children: ReactNode;
}) {
  return (
    <section className={`fold fold--${level}`} data-open={open || undefined}>
      <h3 className="fold__title">
        <button type="button" className="fold__toggle" aria-expanded={open} onClick={onToggle} data-testid={testId}>
          <span>{label}</span>
          {changed && <i className="editor__dot" aria-label="есть изменения" />}
          <CaretDownIcon className="fold__caret" aria-hidden />
        </button>
      </h3>
      {open && <div className="fold__body">{children}</div>}
    </section>
  );
}
