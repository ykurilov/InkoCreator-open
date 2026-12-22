import { useCallback, useEffect, useSyncExternalStore } from "react";
import { readStored, writeStored } from "./storage";

export type Theme = "light" | "dark";
export type ThemeChoice = Theme | "system";
export const THEME_STORAGE_KEY = "yk-theme";

const BAR_COLORS: Record<Theme, string> = { light: "#FFFFFF", dark: "#0F0F0F" };
const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

export function storedThemeChoice(): ThemeChoice {
  const value = readStored(THEME_STORAGE_KEY);
  return value === "light" || value === "dark" ? value : "system";
}

export const resolveTheme = (choice: ThemeChoice): Theme => (choice !== "system" ? choice : darkQuery().matches ? "dark" : "light");

export function applyThemeChoice(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme;
  else root.dataset.theme = choice;
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.dataset.systemColor ??= meta.content;
    meta.content = choice === "system" ? meta.dataset.systemColor : BAR_COLORS[choice];
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const query = darkQuery();
  query.addEventListener("change", listener);
  return () => { listeners.delete(listener); query.removeEventListener("change", listener); };
}

export function useTheme() {
  const choice = useSyncExternalStore(subscribe, storedThemeChoice);
  const theme = useSyncExternalStore(subscribe, () => resolveTheme(storedThemeChoice()));
  useEffect(() => applyThemeChoice(storedThemeChoice()), []);
  const choose = useCallback((next: ThemeChoice) => {
    writeStored(THEME_STORAGE_KEY, next);
    applyThemeChoice(next);
    listeners.forEach((listener) => listener());
  }, []);
  return { choice, theme, choose };
}
