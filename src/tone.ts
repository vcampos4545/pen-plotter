import type { Point } from './geometry';
import type { Placement } from './topo';

export type { Placement };

// Greyscale photo data for the Photo tool. A ToneGrid holds darkness, 0 for
// white paper and 1 for full ink, row-major with row 0 at the top.

export interface ToneGrid {
  width: number;
  height: number;
  values: Float32Array;
}

export interface ToneOptions {
  /** -100..100, added to the luminance. */
  brightness: number;
  /** -100..100, stretches (positive) or flattens (negative) around mid-grey. */
  contrast: number;
  /** 0.2..5. Above 1 lifts the mid-tones (lighter), below 1 darkens them. */
  gamma: number;
  invert: boolean;
}

export const DEFAULT_TONE: ToneOptions = { brightness: 0, contrast: 0, gamma: 1, invert: false };

/** Rec. 709 luminance (0 black .. 1 white) of RGBA pixels, transparent pixels composited on white. */
export function luminance(rgba: ArrayLike<number>, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let i = 0; i < out.length; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const y = (0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) / 255;
    out[i] = y * a + (1 - a);
  }
  return out;
}

/** Brightness, contrast and gamma on luminance, then optional invert. Returns darkness. */
export function adjustTone(lum: ArrayLike<number>, width: number, height: number, o: ToneOptions): ToneGrid {
  const c = Math.max(-100, Math.min(95, o.contrast)) / 100;
  const factor = (1 + c) / (1 - c);
  const b = o.brightness / 100;
  const g = Math.max(0.05, o.gamma);
  const values = new Float32Array(width * height);
  for (let i = 0; i < values.length; i++) {
    let v = (lum[i] + b - 0.5) * factor + 0.5;
    v = Math.min(1, Math.max(0, v)) ** (1 / g);
    values[i] = o.invert ? v : 1 - v;
  }
  return { width, height, values };
}

/**
 * Darkness at a paper point, bilinear between pixel centres. Outside the
 * placement the paper is white (0).
 */
export function sampler(grid: ToneGrid, place: Placement): (p: Point) => number {
  const { width: w, height: h, values } = grid;
  const sx = w / place.width;
  const sy = h / place.height;
  return (p) => {
    const gx = (p.x - place.x) * sx;
    const gy = (p.y - place.y) * sy;
    if (!(gx >= 0 && gx <= w && gy >= 0 && gy <= h)) return 0;
    const u = Math.min(w - 1, Math.max(0, gx - 0.5));
    const v = Math.min(h - 1, Math.max(0, gy - 0.5));
    const i0 = Math.floor(u);
    const j0 = Math.floor(v);
    // A 1-pixel-wide or -tall grid has no neighbour to blend with on that axis.
    const i1 = Math.min(w - 1, i0 + 1);
    const j1 = Math.min(h - 1, j0 + 1);
    const fu = u - i0;
    const fv = v - j0;
    const top = values[j0 * w + i0] * (1 - fu) + values[j0 * w + i1] * fu;
    const bottom = values[j1 * w + i0] * (1 - fu) + values[j1 * w + i1] * fu;
    return top * (1 - fv) + bottom * fv;
  };
}

/** Grid coordinates (pixel units, 0 at the top-left corner of pixel 0) to paper mm. */
export function gridToPlace(p: Point, grid: ToneGrid, place: Placement): Point {
  return { x: place.x + (p.x / grid.width) * place.width, y: place.y + (p.y / grid.height) * place.height };
}

/** Value at fraction q (0..1) of a 256-bin histogram of values in 0..1. */
function percentile(hist: Uint32Array, total: number, q: number): number {
  const target = q * total;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return (i + 0.5) / hist.length;
  }
  return 1;
}

/** The strongest contrast auto tone sets: higher would turn sensor noise into ink. */
const AUTO_MAX_CONTRAST = 80;

/**
 * Tone settings that make a photo read well without touching the sliders:
 * auto levels stretch the 1st..99th percentile of luminance to black..white,
 * then a gentle gamma moves the median toward mid-grey. Returns slider values
 * (whole brightness and contrast, gamma to 0.05), so they stay editable.
 */
export function autoTone(lum: ArrayLike<number>, invert = false): ToneOptions {
  const flat = { ...DEFAULT_TONE, invert };
  if (lum.length === 0) return flat;
  const hist = new Uint32Array(256);
  for (let i = 0; i < lum.length; i++) hist[Math.min(255, Math.max(0, Math.floor(lum[i] * 256)))]++;
  const lo = percentile(hist, lum.length, 0.01);
  const hi = percentile(hist, lum.length, 0.99);
  // A flat image has nothing to stretch.
  if (hi - lo < 2 / 256) return flat;
  const want = 1 / (hi - lo);
  const contrast = Math.min(AUTO_MAX_CONTRAST, Math.max(0, Math.round((100 * (want - 1)) / (want + 1))));
  const brightness = Math.max(-100, Math.min(100, Math.round(100 * (0.5 - (lo + hi) / 2))));
  // Where the median lands after levels, and the gamma that would put it on
  // mid-grey. Half of that correction (in log terms) keeps the photo's mood.
  const c = contrast / 100;
  const factor = (1 + c) / (1 - c);
  const median = Math.min(1, Math.max(0, (percentile(hist, lum.length, 0.5) + brightness / 100 - 0.5) * factor + 0.5));
  let gamma = 1;
  if (median > 0.02 && median < 0.98) gamma = Math.sqrt(Math.log(median) / Math.log(0.5));
  gamma = Math.round(Math.min(2, Math.max(0.5, gamma)) * 20) / 20;
  return { brightness, contrast, gamma, invert };
}
