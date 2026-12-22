import { createContext, useContext, useEffect, useRef, type RefObject } from "react";

export const ViewerLayersContext = createContext<HTMLElement | null>(null);

const coveredByLayers = new WeakSet<HTMLElement>();
const OWN_FOCUS = ".yk-overlay, .add-menu, .yk-toast-region";
const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export function createViewerLayers(): HTMLElement {
  const layers = document.createElement("div");
  layers.className = "viewer__layers";
  return layers;
}

export const useViewerLayers = (): HTMLElement =>
  useContext(ViewerLayersContext) ?? document.querySelector<HTMLElement>(".viewer") ?? document.body;

export function useLayersFocus(layers: HTMLElement): RefObject<Element | null> {
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      last.current = event.target instanceof Element && layers.contains(event.target) ? event.target : null;
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, [layers]);
  return last;
}

export function placeLayers(layers: HTMLElement, root: HTMLElement, { covered, focused }: { covered: boolean; focused: Element | null }): void {
  if (layers.parentElement !== root) root.append(layers);
  for (const child of Array.from(root.children) as HTMLElement[]) {
    if (child === layers) continue;
    if (covered && !child.inert) {
      child.inert = true;
      coveredByLayers.add(child);
    } else if (!covered && coveredByLayers.delete(child)) child.inert = false;
  }
  const active = document.activeElement;
  if (!focused || (active && active !== document.body)) return;
  const same = focused.isConnected && layers.contains(focused) ? (focused as HTMLElement) : null;
  const name = !same ? focused.getAttribute("aria-label") : null;
  const role = focused.getAttribute("role");
  const twin = name
    ? Array.from(layers.querySelectorAll<HTMLElement>(focused.tagName)).find((el) => el.getAttribute("aria-label") === name && el.getAttribute("role") === role) ?? null
    : null;
  (same ?? twin ?? layers.querySelector<HTMLElement>('[role="dialog"]') ?? root).focus({ preventScroll: true });
  if (twin) {
    const from = focused as Partial<HTMLTextAreaElement>;
    const to = twin as Partial<HTMLTextAreaElement>;
    if (typeof from.selectionStart === "number" && typeof from.selectionEnd === "number" && to.setSelectionRange) {
      to.setSelectionRange(from.selectionStart, from.selectionEnd);
    }
  }
}

function tabbableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && !el.closest("[inert]") && !(el instanceof HTMLInputElement && el.type === "radio" && !el.checked),
  );
}

export function useFocusInside(rootRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    let tabbedOut: "forward" | "back" | null = null;
    const into = (root: HTMLElement, way: "forward" | "back") => {
      const items = tabbableIn(root);
      ((way === "back" ? items.at(-1) : items[0]) ?? root).focus();
    };
    const onKey = (event: KeyboardEvent) => {
      const root = rootRef.current;
      if (event.key !== "Tab") return;
      tabbedOut = null;
      const active = document.activeElement;
      const onPage = !active || active === document.body;
      if (event.defaultPrevented || !root || !(root.contains(active) || onPage)) return;
      const items = tabbableIn(root);
      const edge = event.shiftKey ? items[0] : items.at(-1);
      if (!edge || onPage || active === edge || (event.shiftKey && active === root)) {
        event.preventDefault();
        return into(root, event.shiftKey ? "back" : "forward");
      }
      tabbedOut = event.shiftKey ? "back" : "forward";
    };
    const onFocus = (event: FocusEvent) => {
      const root = rootRef.current;
      const way = tabbedOut;
      tabbedOut = null;
      const target = event.target;
      if (way && root && target instanceof Element && !root.contains(target) && !target.closest(OWN_FOCUS)) into(root, way);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocus);
    };
  }, [rootRef]);
}
