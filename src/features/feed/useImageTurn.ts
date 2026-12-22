import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createImageQueue, type ImageQueue } from "./image-queue";

export const IMAGE_LIMIT = 3;
const IMAGE_TIMEOUT_MS = 8000;
const IMAGE_FAST_MS = 150;

const shown = new Set<string>();
const cards = new Map<string, Element>();
const nearCards = new Set<string>();
const keyOf = new WeakMap<Element, string>();
let queue: ImageQueue | null = null;
let feedScroller: Element | null = null;
let nearObserver: { root: Element; observer: IntersectionObserver } | null = null;

const feedScrollerOf = (element: Element) => element.closest(".feed-scroll");

function observeNear(key: string, element: Element) {
  const root = feedScrollerOf(element);
  if (!root) return void nearCards.add(key);
  if (nearObserver?.root !== root) {
    nearObserver?.observer.disconnect();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const near = keyOf.get(entry.target);
          if (!near) continue;
          if (entry.isIntersecting) nearCards.add(near);
          else nearCards.delete(near);
        }
        queue?.update();
      },
      { root, rootMargin: "100% 0px" },
    );
    nearObserver = { root, observer };
    for (const card of cards.values()) if (feedScrollerOf(card) === root) observer.observe(card);
  }
  nearObserver.observer.observe(element);
}

function feedImageQueue(): ImageQueue {
  if (queue) return queue;
  const created = createImageQueue({
    limit: IMAGE_LIMIT,
    margins: () => ({ ahead: window.innerHeight, behind: window.innerHeight / 2 }),
    timeoutMs: IMAGE_TIMEOUT_MS,
    fastMs: IMAGE_FAST_MS,
    near: () => nearCards,
    boxOf: (key) => {
      const element = cards.get(key);
      if (!element) return null;
      const { top, bottom, left } = element.getBoundingClientRect();
      return { key, top, bottom, left };
    },
    viewport: () => ({ top: 0, bottom: window.innerHeight }),
    schedule: (run) => requestAnimationFrame(run),
  });
  let lastScrollTop = 0;
  document.addEventListener(
    "scroll",
    (event) => {
      const target = event.target === document ? document.scrollingElement : event.target;
      if (!(target instanceof Element)) return;
      if (target !== feedScroller) {
        if (target.matches(".feed-scroll") || target.querySelector(".feed")) {
          feedScroller = target;
          lastScrollTop = target.scrollTop;
        }
        return created.update();
      }
      const direction = target.scrollTop < lastScrollTop ? "up" : "down";
      lastScrollTop = target.scrollTop;
      created.update(direction);
    },
    { capture: true, passive: true },
  );
  window.addEventListener("resize", () => created.update(), { passive: true });
  return (queue = created);
}

export function refreshImageQueue() {
  queue?.update();
}

export function useImageTurn(src: string | null, card: RefObject<Element | null>): { turn: boolean; done: (loaded: boolean) => void } {
  const key = useId();
  const [turn, setTurn] = useState(() => src !== null && shown.has(src));
  const turnNow = useRef(turn);
  const release = useRef<((loaded: boolean) => void) | null>(null);
  useEffect(() => {
    const element = card.current;
    if (!src || !element) return;
    const pass = (next: boolean) => { turnNow.current = next; setTurn(next); };
    if (shown.has(src)) return pass(true);
    cards.set(key, element);
    keyOf.set(element, key);
    const free = feedImageQueue().enqueue(key, () => pass(true), () => pass(false));
    observeNear(key, element);
    nearCards.add(key);
    release.current = (loaded) => {
      release.current = null;
      cards.delete(key);
      nearCards.delete(key);
      nearObserver?.observer.unobserve(element);
      free(loaded);
    };
    return () => release.current?.(false);
  }, [key, card, src]);
  return {
    turn,
    done(loaded) {
      if (!turnNow.current) return;
      if (loaded && src) shown.add(src);
      release.current?.(loaded);
    },
  };
}
