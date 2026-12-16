import type { Polyline, Rect } from './geometry';
import { fractal2 } from './noise';

// Noise waves: rows of horizontal sine waves across the sheet whose local
// amplitude and frequency follow a seeded Perlin noise field, in two layers
// meant for two pens. The "inverted" layer waves hardest where the noise is
// low and lies flat on the high ground. The "ridges" layer is the opposite: it
// is drawn only where the noise rises above a level, so on a second pen it picks
// out the ridges that the first layer leaves flat. Coordinates are paper mm.

export interface NoiseWavesOptions {
  seed: number;
  /** Size of the noise features: distance over which the field changes a lot, mm. */
  scale: number;
  /** Noise layers, each at twice the frequency and half the weight. 1 is smooth. */
  octaves: number;
  /** Number of wave rows. */
  rows: number;
  /** Largest wave height (centre to crest) in multiples of the row gap. */
  amplitude: number;
  /** Waves per cm where the layer is calm. */
  freqMin: number;
  /** Waves per cm where the layer is strongest. */
  freqMax: number;
  /** Draw the inverted layer. */
  inverted: boolean;
  invertedColor: string;
  /** Draw the ridges layer. */
  ridges: boolean;
  ridgesColor: string;
  /** Share of the noise range (0–1) above which the ridges layer is drawn. */
  ridgeLevel: number;
}

export interface NoiseWaves {
  inverted: Polyline[];
  ridges: Polyline[];
  /** Distance between row centre lines, mm. */
  gap: number;
}

/** The ridges layer is left out where its strength is below this, so it does not retrace flat rows. */
const RIDGE_MIN = 0.02;
/** Ridge pieces shorter than this are specks, not worth a pen lift. */
const RIDGE_MIN_LENGTH = 1;
/** Samples per wave at the local frequency. */
const SAMPLES_PER_WAVE = 16;
/** Longest step along a row, mm: fine enough to follow the noise itself. */
const MAX_STEP = 1;
const MIN_STEP = 0.05;

const clamp01 = (t: number) => (t < 0 ? 0 : t > 1 ? 1 : t);
const smoothstep = (t: number) => t * t * (3 - 2 * t);

/** Row gap that fits `rows` centre lines plus `amplitude` gaps of swing at the top and bottom into `height`. */
export function rowGap(height: number, rows: number, amplitude: number): number {
  return height / (Math.max(1, rows - 1) + 2 * amplitude);
}

/**
 * The noise field over `box` scaled to 0..1: sampled on a grid (every row,
 * about every mm across) to find its range, then read anywhere in between.
 */
export function noiseField(box: Rect, o: Pick<NoiseWavesOptions, 'seed' | 'scale' | 'octaves' | 'rows'>, rowYs: number[]): (x: number, y: number) => number {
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
 * One row as a sine wave whose amplitude and frequency follow `drive` (0..1).
 * The phase is the integral of the frequency, so a change in frequency bends
 * the wave without a jump. Where `keep` is false the row is broken.
 */
function waveRow(
  x0: number,
  x1: number,
  y: number,
  drive: (x: number) => number,
  o: Pick<NoiseWavesOptions, 'freqMin' | 'freqMax'>,
  amp: number,
  keep: (d: number) => boolean,
): Polyline[] {
  const freq = (d: number) => (o.freqMin + (o.freqMax - o.freqMin) * d) / 10; // waves per mm
  const out: Polyline[] = [];
  let cur: Polyline = [];
  let x = x0;
  let d = drive(x);
  let f = freq(d);
  let phase = 0;
  for (;;) {
    if (keep(d)) cur.push({ x, y: y - amp * d * Math.sin(phase) });
    else if (cur.length) {
      out.push(cur);
      cur = [];
    }
    if (x >= x1) break;
    const step = Math.min(MAX_STEP, Math.max(MIN_STEP, 1 / (Math.max(f, 1e-9) * SAMPLES_PER_WAVE)));
    const nx = Math.min(x1, x + step);
    const nd = drive(nx);
    const nf = freq(nd);
    phase += Math.PI * (f + nf) * (nx - x); // 2π × trapezoid of the frequency
    x = nx;
    d = nd;
    f = nf;
  }
  if (cur.length) out.push(cur);
  return out;
}

const pieceLength = (l: Polyline) => (l.length < 2 ? 0 : l[l.length - 1].x - l[0].x);

export function noiseWaves(box: Rect, o: NoiseWavesOptions): NoiseWaves {
  const w = box.maxX - box.minX;
  const h = box.maxY - box.minY;
  const rows = Math.max(1, Math.round(o.rows));
  const gap = rowGap(h, rows, o.amplitude);
  const amp = o.amplitude * gap;
  // One row sits in the middle; more are spread so the outer waves just reach the edges.
  const rowYs = Array.from({ length: rows }, (_, i) => (rows === 1 ? box.minY + h / 2 : box.minY + amp + i * gap));
  const out: NoiseWaves = { inverted: [], ridges: [], gap };
  if (!(w > 0) || !(h > 0)) return out;
  const field = noiseField(box, o, rowYs);
  const level = clamp01(o.ridgeLevel);
  rowYs.forEach((y, i) => {
    // Alternate directions so the pen sweeps back and forth.
    const flip = i % 2 === 1;
    const orient = (l: Polyline) => (flip ? l.reverse() : l);
    if (o.inverted) {
      const lines = waveRow(box.minX, box.maxX, y, (x) => smoothstep(1 - field(x, y)), o, amp, () => true);
      out.inverted.push(...lines.map(orient));
    }
    if (o.ridges) {
      const ridge = (x: number) => smoothstep(clamp01(level >= 1 ? 0 : (field(x, y) - level) / (1 - level)));
      const lines = waveRow(box.minX, box.maxX, y, ridge, o, amp, (d) => d >= RIDGE_MIN);
      const pieces = lines.filter((l) => pieceLength(l) >= RIDGE_MIN_LENGTH);
      (flip ? pieces.reverse() : pieces).forEach((l) => out.ridges.push(orient(l)));
    }
  });
  return out;
}
