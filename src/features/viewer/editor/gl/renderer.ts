import { CURVE_SIZE, HUE_TABLE_SIZE, PARAM_COUNT, type CompiledEdit } from "@shared/photo-edit/compile";
import { MAX_MASKS } from "@shared/photo-edit/controls";
import type { CoarseLayers, FineLayers, Region } from "@shared/photo-edit/layers";
import type { Pixels } from "@shared/photo-edit/pixels";
import { FLAG, FRAGMENT_SHADER, LOCAL_VECS, VERTEX_SHADER } from "./shader";

const GRAIN_UNIT_SHARE = 1 / 2000, GRAIN_CELL_MIN = 0.5, GRAIN_CELL_RANGE = 3;
type Gl = WebGL2RenderingContext;

const UNIFORMS = [
  "uSource", "uCoarse0", "uCoarse1", "uFine0", "uFine1", "uCurves", "uMixer", "uFull", "uCoarseSize", "uFrame", "uTarget", "uFlags", "uParams",
  "uAir", "uVibrance", "uColorNoise", "uWheels", "uGrade", "uVignette", "uGrain", "uMask0", "uMask1", "uMaskCount", "uLocal", "uShowMask",
] as const;
type UniformName = (typeof UNIFORMS)[number];
const UNIT = { source: 0, coarse0: 1, coarse1: 2, fine0: 3, fine1: 4, curves: 5, mixer: 6, mask0: 8, mask1: 9 } as const;
type UnitName = keyof typeof UNIT;
const UNIT_UNIFORMS: readonly [UnitName, UniformName][] = [
  ["source", "uSource"], ["coarse0", "uCoarse0"], ["coarse1", "uCoarse1"], ["fine0", "uFine0"], ["fine1", "uFine1"],
  ["curves", "uCurves"], ["mixer", "uMixer"], ["mask0", "uMask0"], ["mask1", "uMask1"],
];
const MASK_TEXTURES = ["mask0", "mask1"] as const;

export function hasWebGl2(): { maxTexture: number } | null {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return null;
    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return { maxTexture };
  } catch { return null; }
}

function compile(gl: Gl, type: number, source: string) {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`Шейдер: ${gl.getShaderInfoLog(shader)}`);
  return shader;
}

export class GlRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: Gl;
  private readonly program: WebGLProgram;
  private readonly uniforms: Record<UniformName, WebGLUniformLocation | null>;
  private readonly textures: Record<UnitName, WebGLTexture>;
  private source: { width: number; height: number } | null = null;
  private coarse: { width: number; height: number; tone: boolean; clarity: boolean; haze: boolean; air: [number, number, number] } | null = null;
  private fine: { texture: boolean; sharp: boolean; nr: boolean; chroma: boolean } | null = null;
  private tables: { curves: Float32Array | null; mixer: Float32Array | null } = { curves: null, mixer: null };
  private target: { framebuffer: WebGLFramebuffer; texture: WebGLTexture; width: number; height: number } | null = null;
  private maskIds: string[] = [];
  private readonly local = new Float32Array(MAX_MASKS * LOCAL_VECS * 4);

  static create(canvas: HTMLCanvasElement): GlRenderer | null {
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false });
    if (!gl) return null;
    try { return new GlRenderer(canvas, gl); } catch { return null; }
  }

  private constructor(canvas: HTMLCanvasElement, gl: Gl) {
    this.canvas = canvas;
    this.gl = gl;
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Шейдер: ${gl.getProgramInfoLog(program)}`);
    this.program = program;
    gl.useProgram(program);
    this.uniforms = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])) as Record<UniformName, WebGLUniformLocation | null>;
    this.textures = Object.fromEntries(
      Object.entries(UNIT).map(([name, unit]) => {
        const texture = gl.createTexture()!;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) {
          gl.texParameteri(gl.TEXTURE_2D, p, v);
        }
        return [name, texture];
      }),
    ) as Record<UnitName, WebGLTexture>;
    for (const [unit, uniform] of UNIT_UNIFORMS) gl.uniform1i(this.uniforms[uniform], UNIT[unit]);
    const f4 = new Float32Array(4);
    this.upload("curves", gl.R32F, 1, 1, gl.RED, gl.FLOAT, new Float32Array(1));
    for (const name of ["mixer", "coarse0", "coarse1"] as const) this.upload(name, gl.RGBA32F, 1, 1, gl.RGBA, gl.FLOAT, f4);
    this.upload("fine0", gl.RGBA32I, 1, 1, gl.RGBA_INTEGER, gl.INT, new Int32Array(4));
    this.upload("fine1", gl.RG32I, 1, 1, gl.RG_INTEGER, gl.INT, new Int32Array(2));
    this.upload("source", gl.RGBA8UI, 1, 1, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(4));
    for (const name of MASK_TEXTURES) this.upload(name, gl.RGBA16F, 1, 1, gl.RGBA, gl.FLOAT, f4);
  }

  get size() { return this.source ?? { width: 0, height: 0 }; }
  get lost() { return this.gl.isContextLost(); }
  get hasFine() { return this.fine !== null; }

  private upload(name: UnitName, internal: number, width: number, height: number, format: number, type: number, data: ArrayBufferView) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + UNIT[name]);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[name]);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, type, data);
  }

  setSource(pixels: Pixels) {
    const { width, height } = pixels;
    let data = pixels.data;
    if (pixels.channels === 3) {
      const rgba = new Uint8Array(width * height * 4);
      for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
        rgba[j] = data[i]!; rgba[j + 1] = data[i + 1]!; rgba[j + 2] = data[i + 2]!; rgba[j + 3] = 255;
      }
      data = rgba;
    }
    const gl = this.gl;
    this.upload("source", gl.RGBA8UI, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    this.source = { width, height };
    this.maskIds = [];
  }

  setLayers({ coarse, fine }: { coarse?: CoarseLayers; fine?: FineLayers | null }) {
    const gl = this.gl;
    if (coarse) {
      const n = coarse.width * coarse.height;
      const first = new Float32Array(n * 4), second = new Float32Array(n * 4);
      for (let i = 0; i < n; i += 1) {
        first[i * 4] = coarse.tone?.a[i] ?? 0; first[i * 4 + 1] = coarse.tone?.b[i] ?? 0;
        first[i * 4 + 2] = coarse.clarity?.a[i] ?? 0; first[i * 4 + 3] = coarse.clarity?.b[i] ?? 0;
        second[i * 4] = coarse.haze?.a[i] ?? 0; second[i * 4 + 1] = coarse.haze?.b[i] ?? 0;
      }
      this.upload("coarse0", gl.RGBA32F, coarse.width, coarse.height, gl.RGBA, gl.FLOAT, first);
      this.upload("coarse1", gl.RGBA32F, coarse.width, coarse.height, gl.RGBA, gl.FLOAT, second);
      this.coarse = { width: coarse.width, height: coarse.height, tone: !!coarse.tone, clarity: !!coarse.clarity, haze: !!coarse.haze, air: coarse.haze?.air ?? [0, 0, 0] };
    }
    if (fine) {
      if (fine.left !== 0 || fine.top !== 0 || fine.width !== this.source?.width || fine.height !== this.source?.height) throw new RangeError("Мелкие слои — не по всей картинке");
      const n = fine.width * fine.height, first = new Int32Array(n * 4);
      for (let i = 0; i < n; i += 1) {
        first[i * 4] = fine.texture?.[i] ?? 0; first[i * 4 + 1] = fine.sharp?.[i] ?? 0; first[i * 4 + 2] = fine.nr?.[i] ?? 0;
      }
      this.upload("fine0", gl.RGBA32I, fine.width, fine.height, gl.RGBA_INTEGER, gl.INT, first);
      const chroma = !!(fine.cbBlur && fine.crBlur);
      if (chroma) {
        const second = new Int32Array(n * 2);
        for (let i = 0; i < n; i += 1) { second[i * 2] = fine.cbBlur![i]!; second[i * 2 + 1] = fine.crBlur![i]!; }
        this.upload("fine1", gl.RG32I, fine.width, fine.height, gl.RG_INTEGER, gl.INT, second);
      }
      this.fine = { texture: !!fine.texture, sharp: !!fine.sharp, nr: !!fine.nr, chroma };
    }
  }

  setMasks(ids: string[], textures: Float32Array[]) {
    const { gl, source } = this;
    if (!source || ids.length > MAX_MASKS || textures.length !== Math.ceil(ids.length / 4)) throw new RangeError("Выделения не подходят");
    textures.forEach((data, t) => this.upload(MASK_TEXTURES[t]!, gl.RGBA16F, source.width, source.height, gl.RGBA, gl.FLOAT, data));
    this.maskIds = ids;
  }

  private setTables(edit: CompiledEdit) {
    const gl = this.gl;
    if (edit.curves && edit.curves !== this.tables.curves) this.upload("curves", gl.R32F, CURVE_SIZE, 4, gl.RED, gl.FLOAT, edit.curves);
    if (edit.mixer && edit.mixer !== this.tables.mixer) {
      const rgba = new Float32Array(HUE_TABLE_SIZE * 4);
      for (let i = 0; i < HUE_TABLE_SIZE; i += 1) rgba.set(edit.mixer.subarray(i * 3, i * 3 + 3), i * 4);
      this.upload("mixer", gl.RGBA32F, HUE_TABLE_SIZE, 1, gl.RGBA, gl.FLOAT, rgba);
    }
    this.tables = { curves: edit.curves, mixer: edit.mixer };
  }

  private pass(edit: CompiledEdit, frame: Region, width: number, height: number, showMask: string | null = null) {
    const { gl, uniforms: u, source, coarse, fine } = this;
    if (!source) throw new Error("Нет картинки");
    this.setTables(edit);
    const flagPairs: readonly [unknown, number][] = [
      [edit.neutral, FLAG.neutral], [edit.needs.linear, FLAG.linear], [coarse?.tone, FLAG.tone], [coarse?.clarity, FLAG.clarity],
      [coarse?.haze, FLAG.haze], [fine?.texture, FLAG.texture], [fine?.sharp, FLAG.sharp], [fine?.nr, FLAG.nr], [fine?.chroma, FLAG.chroma],
      [edit.curves, FLAG.curves], [edit.mixer, FLAG.mixer], [edit.grading, FLAG.grading], [edit.vignette, FLAG.vignette], [edit.grain, FLAG.grain],
    ];
    let flags = 0;
    for (const [on, bit] of flagPairs) if (on) flags |= bit;

    gl.useProgram(this.program);
    gl.uniform1i(u.uFlags, flags);
    gl.uniform2i(u.uFull, source.width, source.height);
    gl.uniform2i(u.uCoarseSize, coarse?.width ?? 1, coarse?.height ?? 1);
    gl.uniform4i(u.uFrame, frame.left, frame.top, frame.width, frame.height);
    gl.uniform2i(u.uTarget, width, height);
    gl.uniform1fv(u.uParams, edit.params);
    gl.uniform3fv(u.uAir, coarse?.air ?? [0, 0, 0]);
    gl.uniform1f(u.uVibrance, edit.vibrance);
    gl.uniform1f(u.uColorNoise, edit.colorNoise);

    const local = this.local.fill(0);
    for (const [slot, id] of this.maskIds.entries()) {
      const mask = edit.masks.find((m) => m.id === id);
      if (mask) local.set(mask.local.subarray(0, PARAM_COUNT), slot * LOCAL_VECS * 4);
    }
    gl.uniform1i(u.uMaskCount, edit.neutral ? 0 : this.maskIds.length);
    gl.uniform4fv(u.uLocal, local);
    gl.uniform1i(u.uShowMask, showMask === null ? -1 : this.maskIds.indexOf(showMask));
    if (edit.grading) {
      gl.uniform4fv(u.uWheels, edit.grading.wheels);
      gl.uniform2f(u.uGrade, 0.5 - 0.25 * edit.grading.balance, 0.05 + 0.25 * edit.grading.blending);
    }
    if (edit.vignette) {
      const { amount, midpoint, feather } = edit.vignette;
      const from = 0.2 + 0.7 * midpoint;
      gl.uniform3f(u.uVignette, amount, from * (1 - 0.7 * feather), from + (1.05 - from) * feather + 0.02);
    }
    if (edit.grain) {
      const cell = Math.max(frame.width, frame.height) * GRAIN_UNIT_SHARE * (GRAIN_CELL_MIN + GRAIN_CELL_RANGE * edit.grain.size);
      gl.uniform3f(u.uGrain, edit.grain.amount, edit.grain.roughness, cell);
    }
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  draw(edit: CompiledEdit, frame: Region, showMask: string | null = null) {
    if (this.canvas.width !== frame.width) this.canvas.width = frame.width;
    if (this.canvas.height !== frame.height) this.canvas.height = frame.height;
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.pass(edit, frame, frame.width, frame.height, showMask);
  }

  finish() { this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, new Uint8Array(4)); }

  private bindTarget(width: number, height: number) {
    const gl = this.gl;
    if (!this.target || this.target.width !== width || this.target.height !== height) {
      if (this.target) { gl.deleteFramebuffer(this.target.framebuffer); gl.deleteTexture(this.target.texture); }
      const texture = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
      const framebuffer = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      this.target = { framebuffer, texture, width, height };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target.framebuffer);
  }

  read(edit: CompiledEdit, frame: Region, width: number, height: number, showMask: string | null = null): Uint8Array {
    const gl = this.gl;
    this.bindTarget(width, height);
    this.pass(edit, frame, width, height, showMask);
    const out = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return flipRows(out, width, height);
  }

  readLater(edit: CompiledEdit, frame: Region, width: number, height: number): Promise<Uint8Array> {
    const gl = this.gl;
    this.bindTarget(width, height);
    this.pass(edit, frame, width, height);
    const buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, width * height * 4, gl.STREAM_READ);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return new Promise((resolve, reject) => {
      const poll = () => {
        if (gl.isContextLost() || !sync) return reject(new Error("Видеокарта недоступна"));
        const status = gl.clientWaitSync(sync, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) return void setTimeout(poll, 4);
        gl.deleteSync(sync);
        if (status === gl.WAIT_FAILED) return reject(new Error("Видеокарта не ответила"));
        const out = new Uint8Array(width * height * 4);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteBuffer(buffer);
        resolve(flipRows(out, width, height));
      };
      setTimeout(poll, 0);
    });
  }

  dispose() {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    for (const texture of Object.values(this.textures)) gl.deleteTexture(texture);
    if (this.target) { gl.deleteFramebuffer(this.target.framebuffer); gl.deleteTexture(this.target.texture); this.target = null; }
    gl.deleteProgram(this.program);
  }
}

function flipRows(data: Uint8Array, width: number, height: number): Uint8Array {
  const row = width * 4, out = new Uint8Array(data.length);
  for (let y = 0; y < height; y += 1) out.set(data.subarray((height - 1 - y) * row, (height - y) * row), y * row);
  return out;
}
