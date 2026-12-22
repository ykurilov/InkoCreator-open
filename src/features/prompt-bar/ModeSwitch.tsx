import { FilmStripIcon, ImageIcon } from "@phosphor-icons/react";
import { SegmentedControl } from "@ykurilov/ds-react";
import type { PromptMode } from "./store";

const MODE_OPTIONS = [
  { value: "image", label: "Изображение", icon: ImageIcon },
  { value: "video", label: "Видео", icon: FilmStripIcon },
];

export function ModeSwitch({ mode, onChange }: { mode: PromptMode; onChange: (mode: PromptMode) => void }) {
  return (
    <SegmentedControl
      size="sm" options={MODE_OPTIONS} value={mode} onValueChange={(v) => onChange(v as PromptMode)}
      aria-label="Что создаём" className="icon-segmented mode-switch" data-testid="mode-switch"
    />
  );
}
