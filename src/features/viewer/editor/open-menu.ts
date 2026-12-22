import { createContext, useContext, useEffect, useRef, type RefObject } from "react";

export type OpenMenu = RefObject<(() => void) | null>;
export const OpenMenuContext = createContext<OpenMenu | null>(null);

export function useOpenMenu(close: () => void) {
  const openMenu = useContext(OpenMenuContext);
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!openMenu) return undefined;
    const closeLatest = () => latest.current();
    openMenu.current = closeLatest;
    return () => { if (openMenu.current === closeLatest) openMenu.current = null; };
  }, [openMenu]);
}
