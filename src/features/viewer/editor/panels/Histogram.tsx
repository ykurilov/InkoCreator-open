import { useEffect, useRef } from "react";
import type { Histogram as HistogramData } from "@shared/photo-edit/pixels";

const CLIP = 0.001;
const W = 256;
const H = 72;

export function Histogram({ data }: { data: HistogramData | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !data) return;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, W, H);
    let top = 1;
    for (const channel of [data.r, data.g, data.b]) for (let i = 1; i < 255; i++) top = Math.max(top, channel[i]!);
    ctx.globalCompositeOperation = "lighter";
    for (const [channel, color] of [[data.r, "rgb(229 72 77 / .75)"], [data.g, "rgb(48 164 108 / .75)"], [data.b, "rgb(62 123 250 / .75)"]] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let i = 0; i < 256; i++) ctx.lineTo(i, H - Math.min(1, channel[i]! / top) * (H - 2));
      ctx.lineTo(W, H);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalCompositeOperation = "source-over";
  }, [data]);
  const dark = (data?.clippedDark ?? 0) > CLIP;
  const light = (data?.clippedLight ?? 0) > CLIP;
  return (
    <div className="histo" data-testid="editor-histogram" aria-label="Гистограмма" role="img">
      <canvas ref={ref} width={W} height={H} className="histo__canvas" />
      <i className="histo__clip histo__clip--dark" data-on={dark || undefined} title={dark ? "Тени выбиты в чёрное" : undefined} aria-hidden />
      <i className="histo__clip histo__clip--light" data-on={light || undefined} title={light ? "Света выбиты в белое" : undefined} aria-hidden />
      {(dark || light) && <span className="visually-hidden">{[dark && "тени выбиты в чёрное", light && "света выбиты в белое"].filter(Boolean).join(", ")}</span>}
    </div>
  );
}
