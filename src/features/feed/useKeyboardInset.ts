import { useEffect, type RefObject } from "react";

const KEYBOARD_MIN_HEIGHT = 120;
type VisibleArea = { offsetTop: number; height: number };

export const keyboardCoveredHeight = (shellBottom: number, visible: VisibleArea): number =>
  Math.max(0, Math.round(shellBottom - (visible.offsetTop + visible.height)));

export function useKeyboardInset(shell: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const update = () => {
      const shellBottom = shell.current?.getBoundingClientRect().bottom ?? window.innerHeight;
      root.style.setProperty("--keyboard-inset", `${keyboardCoveredHeight(shellBottom, viewport)}px`);
      if (window.innerHeight - viewport.height > KEYBOARD_MIN_HEIGHT) root.dataset.keyboard = "open";
      else delete root.dataset.keyboard;
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    const observer = new ResizeObserver(update);
    if (shell.current) observer.observe(shell.current);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      observer.disconnect();
      root.style.removeProperty("--keyboard-inset");
      delete root.dataset.keyboard;
    };
  }, [shell]);
}
