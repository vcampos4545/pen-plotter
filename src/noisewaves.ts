import type { Polyline, Rect } from './geometry';
import { fractal2 } from './noise';

// Noise waves: hundreds of close rows across the sheet, each lifted and
// lowered by a seeded Perlin noise field, in two layers meant for two pens.
//
// Each row is displaced by a sine of the noise value at that point, not of the
// distance along the row, so the relief depends only on where a point sits in
// the field. Neighbouring rows therefore rise and fall together, and where the
// field is steep their slopes stack up into dark bands that follow the noise's
// iso-lines, like the contours of a topographic map: one band every half turn
// of the sine. On top of that each row carries fine, small waves whose height
// and tightness follow the layer's drive, which gives the paper its tone.
//
// The "inverted" layer is driven by 1 − noise, so its relief is tallest and its
// fine waves strongest in the hollows. The "ridges" layer is driven by the noise
// itself and is strongest on the high ground. Both cover the whole sheet; the
// ridges layer's contours can be shifted to sit between the inverted ones.
// Coordinates are paper mm.

export interface NoiseWavesOptions {
  seed: number;
  /** Size of the noise features: distance over which the field changes a lot, mm. */
  scale: number;
  /** Noise layers, each at twice the frequency and half the weight. 1 is smooth. */
  octaves: number;
  /** Number of rows in each layer. */
  rows: number;
  /** Tallest relief (centre to crest) in multiples of the row gap. */
  amplitude: number;
  /** Contour bands across the noise range: the relief turns half a sine per band. */
  contours: number;
  /** Tallest fine wave on a row, in multiples of the row gap. 0 leaves the rows smooth. */
  ripple: number;
  /** Fine waves per cm where a layer is calm. */
  freqMin: number;
  /** Fine waves per cm where a layer is strongest. */
  freqMax: number;
  /** Draw the inverted layer. */
  inverted: boolean;
  invertedColor: string;
  /** Draw the ridges layer. */
  ridges: boolean;
  ridgesColor: string;
  /** How far the ridges layer's contours sit from the inverted layer's, in bands (0–1). */
  ridgeShift: number;
}

export interface NoiseWaves {
  inverted: Polyline[];
  ridges: Polyline[];
  /** Distance between row centre lines, mm. */
  gap: number;
}

/** Share of the full relief a layer keeps where its drive is 0, so contours show everywhere. */
const RELIEF_FLOOR = 0.4;
/** Samples per fine wave at its tightest. */
const SAMPLES_PER_WAVE = 10;
/** Longest step along a row, mm: fine enough to follow the relief. */
const MAX_STEP = 0.25;
const MIN_STEP = 0.02;

const clamp01 = (t: number) => (t < 0 ? 0 : t > 1 ? 1 : t);

/** Row gap that fits `rows` centre lines plus `swing` gaps of swing at the top and bottom into `height`. */
export function rowGap(height: number, rows: number, swing: number): number {
  return height / (Math.max(1, rows - 1) + 2 * swing);
}

/**
 * The noise field over `box` scaled to 0..1: sampled on a grid (every row,
 * about every mm across) to find its range, then read anywhere in between.
 */
export function noiseField(box: Rect, o: Pick<NoiseWavesOptions, 'seed' | 'scale' | 'octaves'>, rowYs: number[]): (x: number, y: number) => number {
  const noise = fractal2(o.seed, o.octaves);
  const raw = (x: number, y: number) => noise((x - box.minX) / o.scale, (y - box.minY) / o.scale);
  const w = box.maxX - box.minX;
  const cols = Math.min(500, Math.max(2, Math.ceil(w) + 1));
  let lo = Infinity;
  let hi = -Infinity;
  for (const y of rowYs) {
    for (let c = 0; c < cols; c++) {
      const v = raw(box.minX + (w * c) / (cols - 1), y);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  const span = hi - lo;
  if (!(span > 1e-9)) return () => 0.5;
  return (x, y) => clamp01((raw(x, y) - lo) / span);
}

/**
 * How far a layer lifts a row at a point whose noise value is `v` (0..1),
 * leaving out the fine waves: amp · (floor + (1 − floor) · drive) · sin(π · contours · v + shift),
 * where drive is 1 − v for the inverted layer and v for the ridges layer.
 */
export function relief(v: number, inverted: boolean, o: Pick<NoiseWavesOptions, 'contours' | 'ridgeShift'>, amp: number): number {
  const drive = inverted ? 1 - v : v;
  const shift = inverted ? 0 : Math.PI * o.ridgeShift;
  return amp * (RELIEF_FLOOR + (1 - RELIEF_FLOOR) * drive) * Math.sin(Math.PI * o.contours * v + shift);
}

/**
 * One row of one layer: its relief plus fine waves. The fine waves' phase is
 * the integral of their frequency, so they tighten and relax without a jump.
 */
function waveRow(
  x0: number,
  x1: number,
  y: number,
  field: (x: number) => number,
  inverted: boolean,
  o: Pick<NoiseWavesOptions, 'contours' | 'ridgeShift' | 'freqMin' | 'freqMax'>,
  amp: number,
  ripple: number,
): Polyline {
  const freq = (d: number) => (o.freqMin + (o.freqMax - o.freqMin) * d) / 10; // waves per mm
  const tightest = Math.max(o.freqMin, o.freqMax) / 10;
  const step = ripple > 0 && tightest > 0 ? Math.min(MAX_STEP, Math.max(MIN_STEP, 1 / (tightest * SAMPLES_PER_WAVE))) : MAX_STEP;
  const n = Math.max(1, Math.ceil((x1 - x0) / step));
  const out: Polyline = [];
  let phase = 0;
  let prevX = x0;
  let prevF = 0;
  for (let i = 0; i <= n; i++) {
    const x = i === n ? x1 : x0 + ((x1 - x0) * i) / n;
    const v = field(x);
    const drive = inverted ? 1 - v : v;
    const f = freq(drive);
    if (i > 0) phase += Math.PI * (f + prevF) * (x - prevX); // 2π × trapezoid of the frequency
    out.push({ x, y: y + relief(v, inverted, o, amp) + ripple * drive * Math.sin(phase) });
    prevX = x;
    prevF = f;
  }
  return out;
}

export function noiseWaves(box: Rect, o: NoiseWavesOptions): NoiseWaves {
  const w = box.maxX - box.minX;
  const h = box.maxY - box.minY;
  const rows = Math.max(1, Math.round(o.rows));
  const gap = rowGap(h, rows, o.amplitude + o.ripple);
  const amp = o.amplitude * gap;
  const ripple = o.ripple * gap;
  const swing = amp + ripple;
  // One row sits in the middle; more are spread so the outer swings just reach the edges.
  const rowYs = Array.from({ length: rows }, (_, i) => (rows === 1 ? box.minY + h / 2 : box.minY + swing + i * gap));
  const out: NoiseWaves = { inverted: [], ridges: [], gap };
  if (!(w > 0) || !(h > 0)) return out;
  const field = noiseField(box, o, rowYs);
  rowYs.forEach((y, i) => {
    // Alternate directions so the pen sweeps back and forth.
    const flip = i % 2 === 1;
    const along = (x: number) => field(x, y);
    for (const inverted of [true, false]) {
      if (!(inverted ? o.inverted : o.ridges)) continue;
      const line = waveRow(box.minX, box.maxX, y, along, inverted, o, amp, ripple);
      (inverted ? out.inverted : out.ridges).push(flip ? line.reverse() : line);
    }
  });
  return out;
}
