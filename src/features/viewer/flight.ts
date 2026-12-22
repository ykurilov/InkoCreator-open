import { flyToCard } from "./swipe";

const FLY_MS = 320;
const FADE_MS = 180;
const FLY_EASING = "cubic-bezier(.2, .8, .2, 1)";
const CARD_WAIT_FRAMES = 6;
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const flightsTo = new WeakMap<HTMLElement, number>();

function snapshotOf(frame: HTMLElement, rect: DOMRect): HTMLElement {
  const shot = document.createElement("div");
  shot.className = "viewer-flight__shot";
  Object.assign(shot.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, backgroundImage: getComputedStyle(frame).backgroundImage });
  const video = frame.querySelector("video");
  if (video && video.readyState >= 2 && video.videoWidth > 0) {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    shot.append(canvas);
    return shot;
  }
  const image = frame.querySelector<HTMLImageElement>(".viewer__img--full.is-loaded") ?? frame.querySelector<HTMLImageElement>(".viewer__img");
  if (image?.currentSrc) {
    const copy = document.createElement("img");
    copy.src = image.currentSrc;
    copy.alt = "";
    shot.append(copy);
  }
  return shot;
}

function visibleCard(resultId: string): HTMLElement | null {
  const cell = document.querySelector<HTMLElement>(`[data-result-id="${CSS.escape(resultId)}"]`);
  const media = cell?.querySelector<HTMLElement>(".card-media");
  if (!cell || !media) return null;
  const rect = media.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (rect.width === 0 || x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
  return document.elementFromPoint(x, y)?.closest("[data-result-id]") === cell ? media : null;
}

async function findCard(resultId: string): Promise<HTMLElement | null> {
  for (let frame = 0; frame < CARD_WAIT_FRAMES; frame++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const card = visibleCard(resultId);
    if (card) return card;
  }
  return null;
}

export async function flyHome({ frame, resultId, dimOpacity, close }: { frame: HTMLElement; resultId: string; dimOpacity: number; close: () => void }) {
  const layer = document.createElement("div");
  let from: DOMRect;
  let dim: HTMLElement;
  let shot: HTMLElement;
  try {
    from = frame.getBoundingClientRect();
    layer.className = "viewer-flight";
    layer.setAttribute("aria-hidden", "true");
    layer.dataset.testid = "viewer-flight";
    dim = document.createElement("div");
    dim.className = "viewer-flight__dim";
    dim.style.opacity = String(dimOpacity);
    shot = snapshotOf(frame, from);
    layer.append(dim, shot);
    document.body.append(layer);
  } catch {
    layer.remove();
    close();
    return;
  }
  close();

  let card: HTMLElement | null = null;
  try {
    const fadeDim = dim.animate([{ opacity: dimOpacity }, { opacity: 0 }], { duration: reducedMotion() ? FADE_MS : FLY_MS, fill: "forwards" });
    let flight: Animation;
    if (reducedMotion()) {
      flight = shot.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, fill: "forwards" });
    } else if ((card = await findCard(resultId))) {
      const fly = flyToCard(from, card.getBoundingClientRect(), parseFloat(getComputedStyle(card).borderTopLeftRadius) || 0);
      flightsTo.set(card, (flightsTo.get(card) ?? 0) + 1);
      card.style.visibility = "hidden";
      flight = shot.animate(
        [
          { transform: "none", clipPath: "inset(0px round 0px)" },
          { transform: `translate(${fly.x}px, ${fly.y}px) scale(${fly.scale})`, clipPath: `inset(${fly.insetY}px ${fly.insetX}px round ${fly.radius}px)` },
        ],
        { duration: FLY_MS, easing: FLY_EASING, fill: "forwards" },
      );
    } else {
      flight = shot.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.85)" }], { duration: FADE_MS, easing: "ease-out", fill: "forwards" });
    }
    await Promise.allSettled([flight.finished, fadeDim.finished]);
  } finally {
    if (card) {
      const left = (flightsTo.get(card) ?? 1) - 1;
      if (left > 0) flightsTo.set(card, left);
      else {
        flightsTo.delete(card);
        card.style.visibility = "";
      }
    }
    layer.remove();
  }
}
