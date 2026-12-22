import { useEffect, useState } from "react";

export const tip = (label: string) => ({ "aria-label": label, "data-tip": label });

const TIP_TARGET = "[data-tip], .icon-segmented .yk-segmented__item";
type TipState = { text: string; x: number; y: number; below: boolean };

export function TipLayer() {
  const [tipState, setTipState] = useState<TipState | null>(null);
  useEffect(() => {
    if (!window.matchMedia("(hover: hover)").matches) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hide = () => { clearTimeout(timer); setTipState(null); };
    const onOver = (event: PointerEvent) => {
      const el = (event.target as Element | null)?.closest?.<HTMLElement>(TIP_TARGET);
      const text = el?.dataset.tip || el?.textContent?.trim();
      if (!el || !text) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const rect = el.getBoundingClientRect();
        const below = rect.top < 48;
        setTipState({ text, x: Math.min(Math.max(rect.left + rect.width / 2, 80), window.innerWidth - 80), y: below ? rect.bottom + 8 : rect.top - 8, below });
      }, 350);
    };
    const onOut = (event: PointerEvent) => {
      const el = (event.target as Element | null)?.closest?.<HTMLElement>(TIP_TARGET);
      if (el && !el.contains(event.relatedTarget as Node | null)) hide();
    };
    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerout", onOut);
    document.addEventListener("pointerdown", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerout", onOut);
      document.removeEventListener("pointerdown", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, []);
  if (!tipState) return null;
  return <div className={`tip${tipState.below ? " tip--below" : ""}`} role="presentation" data-testid="tip" style={{ left: tipState.x, top: tipState.y }}>{tipState.text}</div>;
}
