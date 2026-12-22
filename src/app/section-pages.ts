import type { QueryClient } from "@tanstack/react-query";
import { lazyChunk } from "@/lib/lazyChunk";
import { preloadSending } from "@/features/feed/sending-store";
import { preloadModelPicker } from "@/features/model-sets/lazy";
import { prefetchSectionData } from "./section-preload";

export const ViewerPage = lazyChunk(() => import("@/features/viewer").then((m) => ({ default: m.Viewer })));
export const AdminPage = lazyChunk(() => import("@/features/admin"));
export const SettingsPage = lazyChunk(() => import("@/features/settings"));

const SECTION_CODE: ReadonlyArray<readonly [(path: string) => boolean, readonly { preload(): void }[]]> = [
  [(p) => p.startsWith("/r/"), [ViewerPage]],
  [(p) => p === "/admin" || p.startsWith("/admin/") || p === "/settings/admin" || p.startsWith("/settings/admin/"), [AdminPage]],
  [(p) => p === "/settings" || p.startsWith("/settings/"), [SettingsPage]],
];

export function preloadSection(client: QueryClient, path: string) {
  for (const [matches, chunks] of SECTION_CODE) {
    if (!matches(path)) continue;
    for (const chunk of chunks) chunk.preload();
    break;
  }
  void prefetchSectionData(client, path);
}

export const preloadViewerCode = () => ViewerPage.preload();

export function preloadCommonSections() {
  ViewerPage.preload();
  SettingsPage.preload();
  preloadModelPicker();
  preloadSending();
}
