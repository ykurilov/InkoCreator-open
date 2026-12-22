import { useState } from "react";
import { HUES, MIXER_CHANNELS, type HueId, type MixerChannelId } from "@shared/photo-edit/controls";
import type { Mixer } from "@shared/photo-edit/recipe";
import { ControlSlider } from "./Slider";

const CENTER: Record<HueId, number> = { red: 0, orange: 30, yellow: 58, green: 120, aqua: 180, blue: 222, purple: 270, magenta: 315 };

const trackOf = (hue: HueId, channel: MixerChannelId) => {
  const c = CENTER[hue];
  if (channel === "hue") return `linear-gradient(90deg, hsl(${c - 30} 85% 52%), hsl(${c} 85% 52%), hsl(${c + 30} 85% 52%))`;
  if (channel === "sat") return `linear-gradient(90deg, hsl(${c} 0% 55%), hsl(${c} 95% 50%))`;
  return `linear-gradient(90deg, hsl(${c} 70% 18%), hsl(${c} 70% 50%), hsl(${c} 70% 85%))`;
};

export function MixerPanel({ mixer, onMixer }: { mixer: Mixer | undefined; onMixer: (hue: HueId, channel: MixerChannelId, value: number) => void }) {
  const [channel, setChannel] = useState<MixerChannelId>("hue");
  const spec = MIXER_CHANNELS.find((c) => c.id === channel)!;
  return (
    <div className="mixer" data-testid="mixer-panel">
      <div className="lr-seg" role="radiogroup" aria-label="Что менять у цветов">
        {MIXER_CHANNELS.map((option) => (
          <button key={option.id} type="button" role="radio" className="lr-seg__item" aria-checked={channel === option.id} onClick={() => setChannel(option.id)} data-testid={`mixer-channel-${option.id}`}>
            {option.label}
            {HUES.some((hue) => mixer?.[hue.id]?.[option.id]) && <i className="editor__dot" aria-label="есть изменения" />}
          </button>
        ))}
      </div>
      {HUES.map((hue) => (
        <ControlSlider
          key={`${hue.id}-${channel}`}
          control={spec}
          label={hue.label}
          value={mixer?.[hue.id]?.[channel] ?? 0}
          onChange={(value) => onMixer(hue.id, channel, value)}
          track={trackOf(hue.id, channel)}
          testId={`mixer-${hue.id}-${channel}`}
        />
      ))}
    </div>
  );
}
