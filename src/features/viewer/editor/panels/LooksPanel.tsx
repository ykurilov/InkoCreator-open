import { useEffect, useRef, useState } from "react";
import { ProhibitIcon } from "@phosphor-icons/react";
import { LOOKS, type LookId } from "@shared/photo-edit/look-list";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";
import { setLook } from "../draft";
import { ControlSlider } from "./Slider";

const AMOUNT = { id: "amount", label: "Сила стиля", min: 1, max: 100, neutral: 100, low: "слабее", high: "сильнее" } as const;
const THUMB_SIDE = 160;

export function LooksPanel({
  recipe, fallbackSrc, renderThumb, onLook, onAmount,
}: {
  recipe: EditRecipe;
  fallbackSrc: string | null;
  renderThumb: (recipe: EditRecipe, longSide: number) => Promise<string | null>;
  onLook: (id: LookId | null) => void;
  onAmount: (amount: number) => void;
}) {
  const base = useRef(recipe);
  const [thumbs, setThumbs] = useState<Partial<Record<LookId | "none", string>>>({});
  useEffect(() => {
    let alive = true;
    const made: string[] = [];
    void (async () => {
      for (const id of [null, ...LOOKS.map((look) => look.id)] as (LookId | null)[]) {
        const url = await renderThumb(normalizeRecipe(setLook(base.current, id, 100)), THUMB_SIDE).catch(() => null);
        if (!alive) return;
        if (url) {
          made.push(url);
          setThumbs((current) => ({ ...current, [id ?? "none"]: url }));
        }
      }
    })();
    return () => {
      alive = false;
      for (const url of made) if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    };
  }, [renderThumb]);

  const current = recipe.look?.id ?? null;
  const tile = (id: LookId | null, label: string) => {
    const key = id ?? "none";
    const src = thumbs[key] ?? fallbackSrc;
    return (
      <button key={key} type="button" role="radio" className="look" aria-checked={current === id} onClick={() => onLook(id)} data-testid={`look-${key}`}>
        <span className="look__thumb">
          {src && <img src={src} alt="" draggable={false} data-live={thumbs[key] ? true : undefined} />}
          {id === null && <ProhibitIcon className="look__none" aria-hidden />}
        </span>
        <span className="look__label">{label}</span>
      </button>
    );
  };

  return (
    <div className="looks" data-testid="looks-panel">
      <div className="looks__grid" role="radiogroup" aria-label="Стиль">
        {tile(null, "Без стиля")}
        {LOOKS.map((look) => tile(look.id, look.label))}
      </div>
      {recipe.look && (
        <div className="looks__amount">
          <ControlSlider control={AMOUNT} value={recipe.look.amount} onChange={onAmount} testId="look-amount" />
          <p className="looks__about">{LOOKS.find((look) => look.id === recipe.look!.id)?.about}</p>
        </div>
      )}
    </div>
  );
}
