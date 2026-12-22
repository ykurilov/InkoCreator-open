import { lazyChunk } from "@/lib/lazyChunk";

// Окно выбора модели открывается по клику, а не на первом экране: его код — отдельный кусок. Готовится в простое после
// первого экрана (src/app/section-pages.ts), поэтому первый клик обычно не ждёт сети.
export const LazyModelPickerBody = lazyChunk(() => import("./ModelPicker").then((module) => ({ default: module.ModelPickerBody })), "compact");

export const preloadModelPicker = () => LazyModelPickerBody.preload();
