import { useEffect, type RefObject } from "react";

export function useStudioInsets(header: RefObject<HTMLElement | null>, dock: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = document.documentElement;
    const update = () => {
      if (dock.current) root.style.setProperty("--prompt-dock-clearance", `${Math.max(0, Math.round(window.innerHeight - dock.current.getBoundingClientRect().top))}px`);
      if (header.current) root.style.setProperty("--studio-header-bottom", `${Math.round(header.current.getBoundingClientRect().bottom)}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    if (dock.current) observer.observe(dock.current);
    if (header.current) observer.observe(header.current);
    const viewport = window.visualViewport;
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      root.style.removeProperty("--prompt-dock-clearance");
      root.style.removeProperty("--studio-header-bottom");
    };
  }, [header, dock]);
}
