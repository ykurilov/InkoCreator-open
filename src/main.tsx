import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { RenderGuard } from "./app/RenderGuard";
import { applyThemeChoice, storedThemeChoice } from "./app/theme";
import { guardCatalogsWith } from "./lib/bootstrap";
import { guardCatalog } from "./lib/catalog-guard";
import { guardStrayFileDrops } from "./lib/fileDropGuard";
import { reportPageErrors } from "./lib/pageErrorReport";
import { reloadOnStaleBuild } from "./lib/staleBuildReload";
import { keepVisit } from "./lib/visit";
import "./styles.css";

reportPageErrors();
applyThemeChoice(storedThemeChoice());
guardStrayFileDrops();
guardCatalogsWith(guardCatalog);
reloadOnStaleBuild();
keepVisit();

function mount() {
  const root = document.getElementById("root");
  if (!root) return document.addEventListener("DOMContentLoaded", mount, { once: true });
  createRoot(root).render(<StrictMode><RenderGuard place="page"><App /></RenderGuard></StrictMode>);
}

mount();
