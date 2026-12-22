import { compileRecipe } from "@shared/photo-edit/compile";
import type { Region } from "@shared/photo-edit/layers";
import { normalizeRecipe } from "@shared/photo-edit/recipe";
import type { Pixels } from "@shared/photo-edit/pixels";
import { maskStore, previewLayers } from "@/features/viewer/editor/gl/preview-jobs";
import { GlRenderer } from "@/features/viewer/editor/gl/renderer";

// Страница теста совпадения (photo-edit-parity.spec.ts): шейдер экрана на тех же пикселях, слоях и рецептах, что и
// эталон. Собирается в один файл и подключается в пустую страницу Chrome.

let renderer: GlRenderer | null = null;
let masks = maskStore();

const fromBase64 = (b64: string) => Uint8ClampedArray.from(atob(b64), (c) => c.charCodeAt(0));
function toBase64(bytes: Uint8Array) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const api = {
  /** Картинка RGBA и слои «один раз на картинку». */
  load(b64: string, width: number, height: number, scale: number) {
    renderer?.dispose();
    const canvas = document.createElement("canvas");
    renderer = GlRenderer.create(canvas);
    if (!renderer) throw new Error("WebGL2 недоступен");
    const source = { data: fromBase64(b64), width, height, channels: 4 as const };
    renderer.setSource(source);
    renderer.setLayers(previewLayers(source, scale));
    masks = maskStore();
    masks.reset(source as Pixels);
  },
  /** Маски нейросети для выделений: maskId → 8 бит (base64), как их получает экран. */
  areas(list: Record<string, { b64: string; width: number; height: number }>) {
    masks.addAreas(Object.fromEntries(Object.entries(list).map(([id, { b64, width, height }]) => [id, { data: fromBase64(b64), width, height }])));
  },
  /** Кадр с рецептом — пиксели RGBA сверху вниз (base64). Веса выделений — тем же путём, что у экрана. */
  render(recipe: unknown, frame: Region | null, showMask: string | null = null) {
    const normal = normalizeRecipe(recipe);
    const list = normal.masks ?? [];
    renderer!.setMasks(list.map((mask) => mask.id), masks.textures(list));
    const edit = compileRecipe(normal);
    const area = frame ?? { left: 0, top: 0, width: renderer!.size.width, height: renderer!.size.height };
    return toBase64(renderer!.read(edit, area, area.width, area.height, showMask));
  },
  /** Время кадра на холсте экрана (мс): n кадров подряд с концом по readPixels одной точки. */
  bench(recipe: unknown, n: number) {
    const normal = normalizeRecipe(recipe);
    const list = normal.masks ?? [];
    renderer!.setMasks(list.map((mask) => mask.id), masks.textures(list));
    const edit = compileRecipe(normal);
    const area = { left: 0, top: 0, width: renderer!.size.width, height: renderer!.size.height };
    renderer!.draw(edit, area);
    renderer!.finish();
    const start = performance.now();
    for (let i = 0; i < n; i += 1) {
      renderer!.draw(edit, area);
      renderer!.finish();
    }
    return (performance.now() - start) / n;
  },
};

(window as unknown as { PhotoGlParity: typeof api }).PhotoGlParity = api;
