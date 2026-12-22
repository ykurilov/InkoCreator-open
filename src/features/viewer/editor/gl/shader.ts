import { CURVE_SIZE, HUE_TABLE_SIZE, P, PARAM_COUNT, PARAM_LIMITS, PIXEL_PARAMS } from "@shared/photo-edit/compile";
import { MAX_MASKS } from "@shared/photo-edit/controls";
import { LUMA_SCALE } from "@shared/photo-edit/layers";
import { WB_TEMPERATURE, WB_TINT_G, WB_TINT_RB } from "@shared/photo-edit/pixel";

// Шейдер живой картинки: строка в строку переписанный эталон `shared/photo-edit/pixel.ts`
// (renderStrip) — тот же порядок, те же числа, те же таблицы из compile.ts и слои из layers.ts. Числа, которые эталон
// держит внутри себя, повторены здесь; разойдутся — упадёт тест совпадения (tests/e2e/photo-edit-parity.spec.ts).

/** Что включено в этом кадре: биты uFlags. */
export const FLAG = {
  neutral: 1,
  linear: 2,
  tone: 4,
  clarity: 8,
  haze: 16,
  texture: 32,
  sharp: 64,
  nr: 128,
  chroma: 256,
  curves: 512,
  mixer: 1024,
  grading: 2048,
  vignette: 4096,
  grain: 8192,
} as const;

const f = (value: number) => (Number.isInteger(value) ? `${value}.0` : String(value));

/** Добавки одного выделения в uLocal: PARAM_COUNT чисел по четыре в vec4. */
export const LOCAL_VECS = Math.ceil(PARAM_COUNT / 4);
/** Цвет заливки, которой показывают выделение, и её плотность там, где выделено полностью. */
const SHOW_MASK_COLOR = "vec3(1.0, 0.18, 0.25)";
const SHOW_MASK_OPACITY = 0.55;
const limits = (side: 0 | 1) => PIXEL_PARAMS.map((id) => f(PARAM_LIMITS[id][side])).join(", ");

export const VERTEX_SHADER = `#version 300 es
void main() {
  // Один треугольник на весь экран.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp isampler2D;

uniform usampler2D uSource;
uniform sampler2D uCoarse0;
uniform sampler2D uCoarse1;
uniform isampler2D uFine0;
uniform isampler2D uFine1;
uniform sampler2D uCurves;
uniform sampler2D uMixer;
uniform sampler2D uMask0;
uniform sampler2D uMask1;

uniform ivec2 uFull;
uniform ivec2 uCoarseSize;
uniform ivec4 uFrame;
uniform ivec2 uTarget;
uniform int uFlags;
uniform float uParams[${PARAM_COUNT}];
uniform vec3 uAir;
uniform float uVibrance;
uniform float uColorNoise;
uniform vec4 uWheels[4];
uniform vec2 uGrade;
uniform vec3 uVignette;
uniform vec3 uGrain;
uniform int uMaskCount;
uniform vec4 uLocal[${MAX_MASKS * LOCAL_VECS}];
uniform int uShowMask;

out vec4 outColor;

#define HAS(flag) ((uFlags & (flag)) != 0)
#define LUMA_SCALE ${f(LUMA_SCALE)}
#define CURVE_LAST ${CURVE_SIZE - 1}
#define HUES ${HUE_TABLE_SIZE}

const float TONE_STOPS = 1.6;
const float SHADOWS_TO = 0.6;
const float HIGHLIGHTS_FROM = 0.4;
const float SHOULDER = 0.3;
const float DEHAZE_MIN_T = 0.1;
const float ENDS_RANGE = 0.15;
const float CONTRAST_SOFTEN = 0.6;
const float MIXER_LUM = 0.5;
const float VIBRANCE = 0.8;
const float SKIN_PROTECT = 0.35;
const float SKIN_HUE = 25.0;
const float SKIN_WIDTH = 25.0;
const float VIBRANCE_DOWN = 0.8;
const float CLARITY_AMOUNT = 1.2;
const float TEXTURE_AMOUNT = 1.5;
const float SHARP_AMOUNT = 1.6;
const float DETAIL_KNEE = 0.16;
const float VIGNETTE_DARK = 0.8;
const float VIGNETTE_LIGHT = 0.7;
const float GRAIN_STRENGTH = 0.14;
const uint GRAIN_SEED_0 = 0x9e3779b9u;
const uint GRAIN_SEED_1 = 0x7f4a7c15u;
const float PI = 3.141592653589793;
const float LIMIT_MIN[${PARAM_COUNT}] = float[](${limits(0)});
const float LIMIT_MAX[${PARAM_COUNT}] = float[](${limits(1)});

float clamp01(float v) { return clamp(v, 0.0, 1.0); }
vec3 clamp01(vec3 v) { return clamp(v, 0.0, 1.0); }
float sstep(float from, float to, float v) { float t = clamp01((v - from) / (to - from)); return t * t * (3.0 - 2.0 * t); }
float luma(vec3 c) { return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; }
float toLinear(float v) { return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4); }
float toSrgb(float v) { return v <= 0.0031308 ? v * 12.92 : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
float encode(float v) { return toSrgb(clamp01(v)); }
float decode(float v) { return toLinear(clamp01(v)); }
float encodeWide(float v) { return v <= 1.0 ? encode(v) : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
float shoulder(float v, float k) {
  if (v <= k) return v;
  if (k >= 1.0) return 1.0;
  return k + (1.0 - k) * (1.0 - exp(-(v - k) / (1.0 - k)));
}

vec3 whiteBalance(float temperature, float tint) {
  vec3 g = vec3(exp(${f(WB_TEMPERATURE)} * temperature + ${f(WB_TINT_RB)} * tint), exp(-${f(WB_TINT_G)} * tint), exp(-${f(WB_TEMPERATURE)} * temperature + ${f(WB_TINT_RB)} * tint));
  return g / luma(g);
}

float latticeNoise(int ix, int iy, uint seed) {
  uint h = (uint(ix) * 0x27d4eb2du) ^ (uint(iy) * 0x165667b1u) ^ seed;
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  h ^= h >> 16u;
  return (float(h) / 4294967295.0) * 2.0 - 1.0;
}

float valueNoise(float x, float y, uint seed) {
  float fx0 = floor(x);
  float fy0 = floor(y);
  int ix = int(fx0);
  int iy = int(fy0);
  float fx = x - fx0;
  float fy = y - fy0;
  float sx = fx * fx * (3.0 - 2.0 * fx);
  float sy = fy * fy * (3.0 - 2.0 * fy);
  float a = latticeNoise(ix, iy, seed);
  float top = a + (latticeNoise(ix + 1, iy, seed) - a) * sx;
  float c = latticeNoise(ix, iy + 1, seed);
  float bottom = c + (latticeNoise(ix + 1, iy + 1, seed) - c) * sx;
  return top + (bottom - top) * sy;
}

float curveAt(int row, float v) {
  float fi = clamp01(v) * float(CURVE_LAST);
  int i = min(CURVE_LAST - 1, int(fi));
  float a = texelFetch(uCurves, ivec2(i, row), 0).r;
  float b = texelFetch(uCurves, ivec2(i + 1, row), 0).r;
  return a + (b - a) * (fi - float(i));
}

float hueOf(vec3 c, float mx, float span) {
  float hue = mx == c.r ? (c.g - c.b) / span : mx == c.g ? 2.0 + (c.b - c.r) / span : 4.0 + (c.r - c.g) / span;
  hue *= 60.0;
  if (hue < 0.0) hue += 360.0;
  return hue;
}

void main() {
  ivec2 o = ivec2(gl_FragCoord.xy);
  int ox = o.x;
  int oy = uTarget.y - 1 - o.y;
  int x = uTarget.x == uFrame.z ? ox : min(uFrame.z - 1, int((float(ox) + 0.5) * float(uFrame.z) / float(uTarget.x)));
  int y = uTarget.y == uFrame.w ? oy : min(uFrame.w - 1, int((float(oy) + 0.5) * float(uFrame.w) / float(uTarget.y)));
  int sx = uFrame.x + x;
  int sy = uFrame.y + y;
  uvec4 src = texelFetch(uSource, ivec2(sx, sy), 0);
  float alpha = float(src.a) / 255.0;
  if (HAS(${FLAG.neutral})) {
    outColor = vec4(vec3(src.rgb) / 255.0, alpha);
    return;
  }

  float pp[${PARAM_COUNT}];
  for (int p = 0; p < ${PARAM_COUNT}; p++) pp[p] = uParams[p];
  // Выделения: настройка в точке = всё фото + Σ вес × добавка выделения, в пределах шкалы (как эталон).
  float w[${MAX_MASKS}];
  for (int k = 0; k < ${MAX_MASKS}; k++) w[k] = 0.0;
  if (uMaskCount > 0) {
    vec4 wa = texelFetch(uMask0, ivec2(sx, sy), 0);
    vec4 wb = uMaskCount > 4 ? texelFetch(uMask1, ivec2(sx, sy), 0) : vec4(0.0);
    w[0] = wa.x; w[1] = wa.y; w[2] = wa.z; w[3] = wa.w;
    w[4] = wb.x; w[5] = wb.y; w[6] = wb.z; w[7] = wb.w;
    for (int p = 0; p < ${PARAM_COUNT}; p++) {
      float value = uParams[p];
      for (int k = 0; k < uMaskCount; k++) value += w[k] * uLocal[k * ${LOCAL_VECS} + p / 4][p % 4];
      pp[p] = clamp(value, LIMIT_MIN[p], LIMIT_MAX[p]);
    }
  }

  int lq = 2126 * int(src.r) + 7152 * int(src.g) + 722 * int(src.b);
  float L = float(lq) / LUMA_SCALE;

  // Крупные слои: билинейно по уменьшенной копии, как coarseAxis эталона.
  vec4 c0 = vec4(0.0);
  vec4 c1 = vec4(0.0);
  if (HAS(${FLAG.tone | FLAG.clarity | FLAG.haze})) {
    int cw = uCoarseSize.x;
    int ch = uCoarseSize.y;
    float u = min(float(cw - 1), max(0.0, ((float(sx) + 0.5) * float(cw)) / float(uFull.x) - 0.5));
    float v = min(float(ch - 1), max(0.0, ((float(sy) + 0.5) * float(ch)) / float(uFull.y) - 0.5));
    int i0 = int(floor(u));
    int i1 = min(cw - 1, i0 + 1);
    int j0 = int(floor(v));
    int j1 = min(ch - 1, j0 + 1);
    float fu = u - float(i0);
    float fv = v - float(j0);
    vec4 a = mix(texelFetch(uCoarse0, ivec2(i0, j0), 0), texelFetch(uCoarse0, ivec2(i1, j0), 0), fu);
    vec4 b = mix(texelFetch(uCoarse0, ivec2(i0, j1), 0), texelFetch(uCoarse0, ivec2(i1, j1), 0), fu);
    c0 = a + (b - a) * fv;
    if (HAS(${FLAG.haze})) {
      a = mix(texelFetch(uCoarse1, ivec2(i0, j0), 0), texelFetch(uCoarse1, ivec2(i1, j0), 0), fu);
      b = mix(texelFetch(uCoarse1, ivec2(i0, j1), 0), texelFetch(uCoarse1, ivec2(i1, j1), 0), fu);
      c1 = a + (b - a) * fv;
    }
  }

  vec3 c;
  if (HAS(${FLAG.linear})) {
    vec3 gains = whiteBalance(pp[${P.temperature}], pp[${P.tint}]);
    float expGain = exp2(pp[${P.exposure}]);
    c = vec3(toLinear(float(src.r) / 255.0), toLinear(float(src.g) / 255.0), toLinear(float(src.b) / 255.0)) * gains * expGain;
    float dehaze = pp[${P.dehaze}];
    float t = 1.0;
    bool hazy = HAS(${FLAG.haze}) && dehaze != 0.0;
    if (hazy) {
      t = min(1.0, max(0.05, c1.x * L + c1.y));
      vec3 air = uAir * gains * expGain;
      if (dehaze > 0.0) {
        float te = max(DEHAZE_MIN_T, 1.0 - dehaze * (1.0 - t));
        c = max(vec3(0.0), (c - air) / te + air);
      } else {
        float fog = -dehaze * (0.35 + 0.5 * (1.0 - t));
        c += (air - c) * fog;
      }
    }
    float shadows = pp[${P.shadows}];
    float highlights = pp[${P.highlights}];
    if (HAS(${FLAG.tone}) && (shadows != 0.0 || highlights != 0.0)) {
      float base = decode(clamp01(c0.x * L + c0.y)) * expGain;
      if (hazy) {
        float airY = luma(uAir) * expGain;
        if (dehaze > 0.0) base = max(0.0, (base - airY) / max(DEHAZE_MIN_T, 1.0 - dehaze * (1.0 - t)) + airY);
        else base += (airY - base) * -dehaze * (0.35 + 0.5 * (1.0 - t));
      }
      float level = encodeWide(base);
      float stops = TONE_STOPS * (shadows * (1.0 - sstep(0.0, SHADOWS_TO, level)) + highlights * sstep(HIGHLIGHTS_FROM, 1.0, level));
      if (stops != 0.0) c *= exp2(stops);
    }
    float knee = 1.0 - SHOULDER * min(1.0, max(0.0, pp[${P.exposure}]));
    c = vec3(encode(shoulder(c.r, knee)), encode(shoulder(c.g, knee)), encode(shoulder(c.b, knee)));
  } else {
    c = vec3(src.rgb) / 255.0;
  }

  float whites = pp[${P.whites}];
  if (whites != 0.0) c = clamp01(c + whites * ENDS_RANGE * c * c * c);
  float blacks = pp[${P.blacks}];
  if (blacks != 0.0) {
    vec3 inv = 1.0 - c;
    c = clamp01(c + blacks * ENDS_RANGE * inv * inv * inv);
  }
  float contrast = pp[${P.contrast}];
  if (contrast > 0.0) {
    vec3 inv = 1.0 - c;
    vec3 s = mix(1.0 - 2.0 * inv * inv, 2.0 * c * c, vec3(lessThan(c, vec3(0.5))));
    c += contrast * (s - c);
  } else if (contrast < 0.0) {
    c = 0.5 + (c - 0.5) * (1.0 + CONTRAST_SOFTEN * contrast);
  }

  if (HAS(${FLAG.curves})) {
    c = vec3(curveAt(1, curveAt(0, c.r)), curveAt(2, curveAt(0, c.g)), curveAt(3, curveAt(0, c.b)));
  }

  if (HAS(${FLAG.mixer})) {
    float mx = max(c.r, max(c.g, c.b));
    float mn = min(c.r, min(c.g, c.b));
    float span = mx - mn;
    if (span > 1e-6) {
      float hue = hueOf(c, mx, span);
      float fh = mod(hue, float(HUES));
      int i = int(fh);
      int j = (i + 1) % HUES;
      float w = fh - float(i);
      vec3 m = mix(texelFetch(uMixer, ivec2(i, 0), 0).rgb, texelFetch(uMixer, ivec2(j, 0), 0).rgb, w);
      float saturation = span / mx;
      if (m.x != 0.0) {
        float y0 = luma(c);
        float angle = (m.x * PI) / 180.0;
        float co = cos(angle);
        float si = sin(angle) / sqrt(3.0);
        float third = ((1.0 - co) * (c.r + c.g + c.b)) / 3.0;
        vec3 n = vec3(c.r * co + (c.b - c.g) * si + third, c.g * co + (c.r - c.b) * si + third, c.b * co + (c.g - c.r) * si + third);
        c = n + (y0 - luma(n));
      }
      if (m.y != 0.0) {
        float yy = luma(c);
        c = yy + (c - yy) * max(0.0, 1.0 + m.y);
      }
      if (m.z != 0.0) c *= 1.0 + m.z * MIXER_LUM * saturation;
      c = clamp01(c);
    }
  }

  float sat = pp[${P.saturation}];
  if (sat != 0.0 || uVibrance != 0.0) {
    float yy = luma(c);
    float k = 1.0 + sat;
    if (uVibrance > 0.0) {
      float mx = max(c.r, max(c.g, c.b));
      float span = mx - min(c.r, min(c.g, c.b));
      float s = mx > 0.0 ? span / mx : 0.0;
      float skin = 0.0;
      if (span > 1e-6) {
        float away = abs(hueOf(c, mx, span) - SKIN_HUE);
        skin = away < SKIN_WIDTH ? (1.0 + cos((PI * away) / SKIN_WIDTH)) / 2.0 : 0.0;
      }
      k *= 1.0 + uVibrance * VIBRANCE * (1.0 - s) * (1.0 - SKIN_PROTECT * skin);
    } else if (uVibrance < 0.0) k *= 1.0 + uVibrance * VIBRANCE_DOWN;
    c = clamp01(yy + (c - yy) * k);
  }

  if (HAS(${FLAG.grading})) {
    float yy = luma(c);
    float ws = 1.0 - sstep(uGrade.x - 0.25 - uGrade.y, uGrade.x - 0.25 + uGrade.y, yy);
    float wh = sstep(uGrade.x + 0.25 - uGrade.y, uGrade.x + 0.25 + uGrade.y, yy);
    float wm = max(0.0, 1.0 - ws - wh);
    c = clamp01(c + ws * (uWheels[0].rgb + uWheels[0].a) + wm * (uWheels[1].rgb + uWheels[1].a) + wh * (uWheels[2].rgb + uWheels[2].a) + uWheels[3].rgb + uWheels[3].a);
  }

  float boost = 0.0;
  float soften = 0.0;
  float clarity = pp[${P.clarity}];
  if (HAS(${FLAG.clarity}) && clarity != 0.0) {
    float d = L - (c0.z * L + c0.w);
    if (clarity > 0.0) {
      float mid = 2.0 * luma(c) - 1.0;
      boost += clarity * CLARITY_AMOUNT * (1.0 - 0.7 * mid * mid) * d;
    } else soften += clarity * d;
  }
  if (HAS(${FLAG.texture | FLAG.sharp | FLAG.nr | FLAG.chroma})) {
    ivec4 fine = texelFetch(uFine0, ivec2(sx, sy), 0);
    float texture_ = pp[${P.texture}];
    if (HAS(${FLAG.texture}) && texture_ != 0.0) {
      float d = float(lq - fine.x) / LUMA_SCALE;
      if (texture_ > 0.0) boost += texture_ * TEXTURE_AMOUNT * d;
      else soften += texture_ * d;
    }
    float sharpness = pp[${P.sharpness}];
    if (HAS(${FLAG.sharp}) && sharpness != 0.0) {
      float d = float(lq - fine.y) / LUMA_SCALE;
      if (sharpness > 0.0) boost += sharpness * SHARP_AMOUNT * d;
      else soften += sharpness * d;
    }
    float nr = pp[${P.noiseReduction}];
    if (HAS(${FLAG.nr}) && nr > 0.0) soften += (nr * float(fine.z - lq)) / LUMA_SCALE;
    if (HAS(${FLAG.chroma}) && uColorNoise > 0.0) {
      ivec4 chroma = texelFetch(uFine1, ivec2(sx, sy), 0);
      float dcb = (uColorNoise * float(chroma.x - (10000 * int(src.b) - lq))) / LUMA_SCALE;
      float dcr = (uColorNoise * float(chroma.y - (10000 * int(src.r) - lq))) / LUMA_SCALE;
      c.r += dcr;
      c.b += dcb;
      c.g -= (0.2126 * dcr + 0.0722 * dcb) / 0.7152;
    }
  }
  float detail = boost / (1.0 + abs(boost) / DETAIL_KNEE) + soften;
  if (detail != 0.0) c += detail;

  if (HAS(${FLAG.vignette})) {
    float nx = ((float(x) + 0.5) / float(uFrame.z)) * 2.0 - 1.0;
    float ny = ((float(y) + 0.5) / float(uFrame.w)) * 2.0 - 1.0;
    float w = sstep(uVignette.y, uVignette.z, sqrt((nx * nx + ny * ny) / 2.0));
    if (w > 0.0) {
      if (uVignette.x < 0.0) c *= 1.0 + uVignette.x * VIGNETTE_DARK * w;
      else c += (1.0 - c) * (uVignette.x * VIGNETTE_LIGHT * w);
    }
  }

  if (HAS(${FLAG.grain})) {
    float gx = (float(x) + 0.5) / uGrain.z;
    float gy = (float(y) + 0.5) / uGrain.z;
    float n = valueNoise(gx, gy, GRAIN_SEED_0) * (1.0 - 0.5 * uGrain.y) + valueNoise(gx * 2.0, gy * 2.0, GRAIN_SEED_1) * 0.7 * uGrain.y;
    float mid = abs(2.0 * luma(clamp01(c)) - 1.0);
    c += n * uGrain.x * GRAIN_STRENGTH * (0.35 + 0.65 * (1.0 - mid));
  }

  if (uShowMask >= 0) c = mix(clamp01(c), ${SHOW_MASK_COLOR}, ${f(SHOW_MASK_OPACITY)} * w[uShowMask]);

  outColor = vec4(floor(clamp01(c) * 255.0 + 0.5) / 255.0, alpha);
}`;
