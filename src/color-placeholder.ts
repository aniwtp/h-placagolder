/*!
 * color-placeholder — vanilla TS library, no dependencies.
 *
 * Renders a blurred OKLCH mesh placeholder from a packed palette hash
 * (output of Rust `pack_palette`: 2 bytes BE per color, h:6|l:5|c:5)
 * and can show it in an <img> while the real image is loading.
 *
 * Usage:
 *   import { render, url, load } from 'color-placeholder';
 *   // or <script src="color-placeholder.js"></script> -> global ColorPlaceholder
 *
 *   const bytes = new Uint8Array([139, 130, 214, 132, ...]); // pack_palette output
 *   const dataUrl = ColorPlaceholder.url(bytes, 480, 320);
 *   ColorPlaceholder.load(imgEl, realImageUrl, bytes);
 */

const MAX_C = 0.4; // как в Rust: c_u8 = chroma / MAX_C * 255
const BASE_W = 0.02; // вес базового среднего цвета (страховка от дыр у краёв)
const MESH_MAX_DIM = 96; // разрешение низкополигонного поля

type HashBytes = Uint8Array | number[];

export interface RenderOptions {
  width?: number;
  height?: number;
  softness?: number;
  blur?: number;
  seed?: number;
  maxDim?: number;
}

export interface LoadOptions extends RenderOptions {
  onLoad?: (img: HTMLImageElement) => void;
  onError?: (img: HTMLImageElement) => void;
}

interface Point {
  h: number;
  l: number;
  c: number;
  L: number;
  a: number;
  b: number;
}

interface Cell {
  L: number;
  a: number;
  b: number;
  x: number;
  y: number;
}

// ---------------- LUT ----------------
const EXP_LUT = new Float32Array(257);
for (let i = 0; i <= 256; i++) EXP_LUT[i] = Math.exp(-(i * 6.25) / 256);

const LIN2SRGB = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  const c = i / 4095;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  LIN2SRGB[i] = Math.round(Math.min(1, Math.max(0, s)) * 255);
}
function lin2srgb(c: number): number {
  if (c <= 0) return 0;
  if (c >= 1) return 255;
  return LIN2SRGB[(c * 4095 + 0.5) | 0];
}

// ---------------- переиспользуемые буферы ----------------
let scratchN = 0;
let fieldBuf: Float32Array | null = null;
let tmpBuf: Float32Array | null = null;
let wBuf: Float32Array | null = null;
let meshCv: HTMLCanvasElement | null = null;
let meshCtx: CanvasRenderingContext2D | null = null;
let meshImg: ImageData | null = null;

// ---------------- палитра: packed байты BE, h:6|l:5|c:5 ----------------
function mkPoint(h: number, l: number, c: number): Point {
  const hDeg = (h / 255) * 360;
  const C = (c / 255) * MAX_C;
  const rad = (hDeg * Math.PI) / 180;
  return { h, l, c, L: l / 255, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}
function decodeU16(v: number): Point {
  const h6 = (v >> 10) & 63,
    l5 = (v >> 5) & 31,
    c5 = v & 31;
  return mkPoint((h6 << 2) | (h6 >> 4), (l5 << 3) | (l5 >> 2), (c5 << 3) | (c5 >> 2));
}
// Единственный вход: список байтов (Uint8Array | number[]) — вывод pack_palette.
export function parseBytes(bytes: HashBytes): Point[] {
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (arr.length === 0) throw new Error('Пустой хеш палитры.');
  if (arr.length % 2 !== 0)
    throw new Error(`Packed-байты: нужно чётное количество, получено ${arr.length}.`);
  const pts: Point[] = [];
  for (let i = 0; i < arr.length; i += 2) pts.push(decodeU16((arr[i] << 8) | arr[i + 1]));
  return pts;
}

// ---------------- раскладка: best-candidate scatter + seeded RNG ----------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Детерминированный seed из самих байтов хеша: одна палитра → одна раскладка.
export function seedFromBytes(bytes: HashBytes): number {
  let h = 0x811c9dc5;
  const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  for (let i = 0; i < arr.length; i++) {
    h ^= arr[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function makeLayout(points: Point[], cellCount: number, seed: number, aspect: number): Cell[] {
  const rnd = mulberry32(seed);
  const cells: Cell[] = [];
  for (let i = 0; i < cellCount; i++) {
    let bx = 0.5,
      by = 0.5,
      bd = -1;
    for (let k = 0; k < 10; k++) {
      const x = rnd(),
        y = rnd();
      let dm = 1e9;
      for (let j = 0; j < cells.length; j++) {
        const c = cells[j];
        const dx = (x - c.x) * aspect,
          dy = y - c.y;
        const d = dx * dx + dy * dy;
        if (d < dm) dm = d;
      }
      if (dm > bd) {
        bd = dm;
        bx = x;
        by = y;
      }
    }
    const p = points[i % points.length];
    cells.push({ L: p.L, a: p.a, b: p.b, x: bx, y: by });
  }
  return cells;
}

// ---------------- box blur, interleaved stride 3, края — clamp ----------------
function boxBlurH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const iw = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const base = y * w * 3;
    let s0 = 0,
      s1 = 0,
      s2 = 0;
    for (let k = -r; k <= r; k++) {
      const x = k < 0 ? 0 : k >= w ? w - 1 : k;
      const i = base + x * 3;
      s0 += src[i];
      s1 += src[i + 1];
      s2 += src[i + 2];
    }
    for (let x = 0; x < w; x++) {
      const o = base + x * 3;
      dst[o] = s0 * iw;
      dst[o + 1] = s1 * iw;
      dst[o + 2] = s2 * iw;
      const ia = base + (x + r + 1 >= w ? w - 1 : x + r + 1) * 3;
      const ib = base + (x - r < 0 ? 0 : x - r) * 3;
      s0 += src[ia] - src[ib];
      s1 += src[ia + 1] - src[ib + 1];
      s2 += src[ia + 2] - src[ib + 2];
    }
  }
}
function boxBlurV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number): void {
  const iw = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    const col = x * 3;
    let s0 = 0,
      s1 = 0,
      s2 = 0;
    for (let k = -r; k <= r; k++) {
      const y = k < 0 ? 0 : k >= h ? h - 1 : k;
      const i = y * w * 3 + col;
      s0 += src[i];
      s1 += src[i + 1];
      s2 += src[i + 2];
    }
    for (let y = 0; y < h; y++) {
      const o = y * w * 3 + col;
      dst[o] = s0 * iw;
      dst[o + 1] = s1 * iw;
      dst[o + 2] = s2 * iw;
      const ya = y + r + 1 >= h ? h - 1 : y + r + 1;
      const yb = y - r < 0 ? 0 : y - r;
      const ia = ya * w * 3 + col,
        ib = yb * w * 3 + col;
      s0 += src[ia] - src[ib];
      s1 += src[ia + 1] - src[ib + 1];
      s2 += src[ia + 2] - src[ib + 2];
    }
  }
}

// ---------------- рендер поля: сплат + база + blur + Lab→sRGB ----------------
function renderField(
  cells: Cell[],
  outW: number,
  outH: number,
  softness: number,
  blurFrac: number,
  maxLow: number,
): { cv: HTMLCanvasElement; sx: number; sy: number; sw: number; sh: number } {
  const aspect = outW / outH;
  let visW: number, visH: number;
  if (aspect >= 1) {
    visW = maxLow;
    visH = Math.max(8, Math.round(maxLow / aspect));
  } else {
    visH = maxLow;
    visW = Math.max(8, Math.round(maxLow * aspect));
  }

  const sigma = Math.max(1.2, softness * Math.max(visW, visH));
  const rLow = Math.min(12, Math.round(blurFrac * visW));
  const M = Math.min(12, Math.max(6, rLow + 2));
  const W = visW + 2 * M,
    H = visH + 2 * M;
  const n = W * H;

  if (!meshCv) {
    meshCv = document.createElement('canvas');
    meshCtx = meshCv.getContext('2d')!;
  }
  if (meshCv.width !== W || meshCv.height !== H) {
    meshCv.width = W;
    meshCv.height = H;
  }
  if (!meshImg || meshImg.width !== W || meshImg.height !== H) meshImg = meshCtx!.createImageData(W, H);
  if (scratchN < n) {
    scratchN = n;
    fieldBuf = new Float32Array(n * 3);
    tmpBuf = new Float32Array(n * 3);
    wBuf = new Float32Array(n);
  }
  fieldBuf!.fill(0, 0, n * 3);
  wBuf!.fill(0, 0, n);

  let aL = 0,
    aA = 0,
    aB = 0;
  for (let i = 0; i < cells.length; i++) {
    aL += cells[i].L;
    aA += cells[i].a;
    aB += cells[i].b;
  }
  const invC = 1 / cells.length;
  aL *= invC;
  aA *= invC;
  aB *= invC;

  const inv2s2 = 1 / (2 * sigma * sigma);
  const wScale = inv2s2 * (256 / 6.25);
  const R = 2.5 * sigma,
    R2 = R * R;

  for (let ci = 0; ci < cells.length; ci++) {
    const c = cells[ci];
    const cx = M + c.x * visW,
      cy = M + c.y * visH;
    let x0 = Math.ceil(cx - R),
      x1 = Math.floor(cx + R);
    let y0 = Math.ceil(cy - R),
      y1 = Math.floor(cy + R);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > W - 1) x1 = W - 1;
    if (y1 > H - 1) y1 = H - 1;
    const L = c.L,
      A = c.a,
      B = c.b;

    for (let py = y0; py <= y1; py++) {
      const dy = py + 0.5 - cy;
      const dy2 = dy * dy;
      if (dy2 > R2) continue;
      const rowBase = py * W;
      for (let px = x0; px <= x1; px++) {
        const dx = px + 0.5 - cx;
        const d2 = dx * dx + dy2;
        if (d2 > R2) continue;
        const w = EXP_LUT[(d2 * wScale + 0.5) | 0];
        const pi = rowBase + px;
        wBuf![pi] += w;
        const fi = pi * 3;
        fieldBuf![fi] += w * L;
        fieldBuf![fi + 1] += w * A;
        fieldBuf![fi + 2] += w * B;
      }
    }
  }

  for (let pi = 0, fi = 0; pi < n; pi++, fi += 3) {
    const iw = 1 / (wBuf![pi] + BASE_W);
    fieldBuf![fi] = (fieldBuf![fi] + BASE_W * aL) * iw;
    fieldBuf![fi + 1] = (fieldBuf![fi + 1] + BASE_W * aA) * iw;
    fieldBuf![fi + 2] = (fieldBuf![fi + 2] + BASE_W * aB) * iw;
  }

  if (rLow >= 1) {
    for (let it = 0; it < 2; it++) {
      boxBlurH(fieldBuf!, tmpBuf!, W, H, rLow);
      boxBlurV(tmpBuf!, fieldBuf!, W, H, rLow);
    }
  }

  const d = meshImg!.data;
  for (let pi = 0, fi = 0, di = 0; pi < n; pi++, fi += 3, di += 4) {
    const L = fieldBuf![fi],
      A = fieldBuf![fi + 1],
      B = fieldBuf![fi + 2];
    const l_ = L + 0.3963377774 * A + 0.2158037573 * B;
    const m_ = L - 0.1055613458 * A - 0.0638541728 * B;
    const s_ = L - 0.0894841775 * A - 1.291485548 * B;
    const l = l_ * l_ * l_,
      m = m_ * m_ * m_,
      s = s_ * s_ * s_;
    d[di] = lin2srgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
    d[di + 1] = lin2srgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
    d[di + 2] = lin2srgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
    d[di + 3] = 255;
  }
  meshCtx!.putImageData(meshImg!, 0, 0);

  return { cv: meshCv, sx: M, sy: M, sw: visW, sh: visH };
}

function renderToCanvas(canvas: HTMLCanvasElement, hash: HashBytes, opts: RenderOptions = {}): HTMLCanvasElement {
  const width = Math.max(2, opts.width || canvas.width || 480);
  const height = Math.max(2, opts.height || canvas.height || 320);
  const points = parseBytes(hash);
  const seed = opts.seed != null ? opts.seed : seedFromBytes(hash);
  const cellCount = Math.min(24, Math.max(3, points.length * 2));
  const cells = makeLayout(points, cellCount, seed, width / height);
  const mesh = renderField(
    cells,
    width,
    height,
    opts.softness != null ? opts.softness : 0.15,
    opts.blur != null ? opts.blur / width : 0.05,
    opts.maxDim || MESH_MAX_DIM,
  );

  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  canvas.width = width;
  canvas.height = height;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(mesh.cv, mesh.sx, mesh.sy, mesh.sw, mesh.sh, 0, 0, width, height);
  return canvas;
}

// ---------------- публичный API ----------------

/** URL(data:) плейсхолдера — можно сразу присвоить в img.src или CSS background. */
export function url(hash: HashBytes, width: number, height: number, opts: RenderOptions = {}): string {
  const cv = document.createElement('canvas');
  renderToCanvas(cv, hash, { ...opts, width, height });
  return cv.toDataURL('image/png');
}

/** Рисует плейсхолдер в <canvas>. */
export function render(canvas: HTMLCanvasElement, hash: HashBytes, opts: RenderOptions = {}): HTMLCanvasElement {
  return renderToCanvas(canvas, hash, opts);
}

/** Основной сценарий: в <img> сразу ставится плейсхолдер из хеша,
 *  параллельно грузится src; после загрузки он подменяет плейсхолдер. */
export function load(img: HTMLImageElement, src: string, hash: HashBytes, opts: LoadOptions = {}): HTMLImageElement {
  const w = opts.width || parseInt(img.getAttribute('width'), 10) || 480;
  const h = opts.height || parseInt(img.getAttribute('height'), 10) || 320;
  img.src = url(hash, w, h, opts);
  const pre = new Image();
  pre.decoding = 'async';
  pre.onload = function () {
    img.src = src;
    if (opts.onLoad) opts.onLoad(img);
  };
  pre.onerror = function () {
    if (opts.onError) opts.onError(img);
  };
  pre.src = src;
  return pre;
}

declare global {
  interface Window {
    ColorPlaceholder: typeof api;
  }
}

const api = { render, url, load, parseBytes, seedFromBytes };
export default api;

// UMD-глобал для <script src="..."> подключения.
if (typeof window !== 'undefined') window.ColorPlaceholder = api;
