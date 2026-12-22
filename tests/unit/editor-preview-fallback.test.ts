import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileRecipe } from "@shared/photo-edit/compile";
import { PreviewEngine, type PreviewState } from "@/features/viewer/editor/gl/preview-engine";

// Живая картинка редактора: WebGL2 в браузере есть, но шейдер на этой видеокарте не собрался. Холст уже занят
// видеокартой и рисовать на процессоре в него нельзя — движок просит новый холст и рисует запасным путём.

type FakeCanvas = {
  width: number;
  height: number;
  kind: string | null;
  frames: number;
  getContext: (kind: string) => unknown;
  addEventListener: () => void;
  toBlob: (done: (blob: Blob | null) => void) => void;
};

/** Видеокарта, на которой шейдер не собирается. */
function brokenGl() {
  return {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    MAX_TEXTURE_SIZE: 3,
    getParameter: () => 4096,
    getExtension: () => null,
    createProgram: () => ({}),
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => false,
    getShaderInfoLog: () => "не собрался",
    isContextLost: () => false,
  };
}

function fakeCanvas(): FakeCanvas {
  const canvas: FakeCanvas = {
    width: 300,
    height: 150,
    kind: null,
    frames: 0,
    // Как в браузере: первый вид отрисовки занимает холст, другой вид — null.
    getContext(kind) {
      if (canvas.kind && canvas.kind !== kind) return null;
      canvas.kind = kind;
      if (kind === "webgl2") return brokenGl();
      return {
        drawImage: () => {},
        getImageData: (_x: number, _y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4).fill(128) }),
        putImageData: () => (canvas.frames += 1),
      };
    },
    addEventListener: () => {},
    toBlob: (done) => done(null),
  };
  return canvas;
}

class FakeImage {
  naturalWidth = 8;
  naturalHeight = 6;
  decoding = "";
  src = "";
  decode() {
    return Promise.resolve();
  }
}

class FakeImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

beforeEach(() => {
  vi.stubGlobal("document", { createElement: () => fakeCanvas() });
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("ImageData", FakeImageData);
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("window", globalThis);
});

afterEach(() => vi.unstubAllGlobals());

describe("живая картинка редактора: сбой подготовки WebGL", () => {
  it("шейдер не собрался — новый холст и картинка запасным путём на процессоре", async () => {
    const states: PreviewState[] = [];
    const canvases = [fakeCanvas()];
    let engine: PreviewEngine;
    engine = new PreviewEngine({
      state: (state) => states.push(state),
      histogram: () => {},
      // Интерфейс ставит на место занятого холста новый.
      replaceCanvas: () => {
        const fresh = fakeCanvas();
        canvases.push(fresh);
        engine.setCanvas(fresh as unknown as HTMLCanvasElement);
      },
    });
    engine.setCanvas(canvases[0] as unknown as HTMLCanvasElement);
    engine.update({ edit: compileRecipe({ v: 2 }), masks: [], showMask: null, frame: null, before: false });
    await engine.load("blob:picture", { width: 8, height: 6 }, false);

    await vi.waitFor(() => expect(canvases.at(-1)!.frames).toBeGreaterThan(0), { timeout: 3000 });
    expect(canvases[0]!.kind).toBe("webgl2");
    expect(canvases.at(-1)!.kind).toBe("2d");
    expect(states).toEqual(["ready"]);
    engine.dispose();
  });
});
