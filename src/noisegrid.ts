import { DEFAULT_FLOW_STEP, flowField } from './flowfield';
import type { Polyline, Rect } from './geometry';
import { fractal2 } from './noise';
import { noiseWaves, type NoiseWavesOptions } from './noisewaves';
import { buildRidges } from './ridgeline';
import { orderLines } from './stipple';

// Noise grid: n × m small Perlin noise drawings on one sheet, all with the
// same settings but each from its own seed. The drawings themselves come from
// the Ridgelines, Noise waves and Flow field code. Coordinates are paper mm.

export type NoiseCellStyle = 'graph' | 'waves' | 'flow';
export const NOISE_CELL_STYLES: NoiseCellStyle[] = ['graph', 'waves', 'flow'];

export interface NoiseGridOptions {
  /** Base seed; every cell's own seed is derived from it. */
  seed: number;
  cols: number;
  rows: number;
  /** Space between neighbouring cells, across and down, mm. */
  gap: number;
  cell: NoiseCellStyle;
  /** Draw each cell's outline. */
  border: boolean;
  /** Size of the noise features, mm. */
  scale: number;
  /** Noise layers (graph and waves). 1 is smooth. */
  octaves: number;
  /** Graph: lines per cell. */
  lines: number;
  /** Graph: the highest noise value rises this many line gaps above its baseline. */
  height: number;
  /** Waves: rows per layer in each cell. */
  waveRows: number;
  /** Waves: see NoiseWavesOptions. */
  amplitude: number;
  contours: number;
  ripple: number;
  inverted: boolean;
  invertedColor: string;
  ridges: boolean;
  ridgesColor: string;
  /** Flow: how far lines turn. */
  curl: number;
  /** Flow: gap between lines, mm. */
  spacing: number;
}

export const MAX_GRID = 20;
/** Cells narrower or lower than this are not worth drawing, mm. */
export const MIN_CELL = 5;
/** Graph: distance between noise samples along a line, mm. */
const GRAPH_STEP = 0.5;

export interface GridCell {
  col: number;
  row: number;
  rect: Rect;
}

/**
 * Cell rectangles that fill `area` with `gap` between them, in plotting order:
 * grid row by grid row from the top, every other row right to left so the pen
 * always moves on to a neighbouring cell. Empty when the gaps leave no room.
 */
export function gridCells(area: Rect, cols: number, rows: number, gap: number): GridCell[] {
  const w = (area.maxX - area.minX - gap * (cols - 1)) / cols;
  const h = (area.maxY - area.minY - gap * (rows - 1)) / rows;
  if (!(w >= MIN_CELL) || !(h >= MIN_CELL)) return [];
  const out: GridCell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let k = 0; k < cols; k++) {
      const col = row % 2 === 0 ? k : cols - 1 - k;
      const minX = area.minX + col * (w + gap);
      const minY = area.minY + row * (h + gap);
      out.push({ col, row, rect: { minX, minY, maxX: minX + w, maxY: minY + h } });
    }
  }
  return out;
}

/**
 * Seed of one cell: a 32-bit mix of the base seed and the cell's place. It is
 * one-to-one for a given base seed, so no two cells of a grid share a seed, and
 * it does not depend on the grid's size.
 */
export function cellSeed(seed: number, col: number, row: number): number {
  let h = (Math.imul(seed, 0x9e3779b1) + row * 256 + col) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** A line of a cell. `row` is its place in the cell's drawing order. */
export interface CellLine {
  line: Polyline;
  row: number;
  color?: string;
}

/** Stacked line graph of the noise with hidden lines removed, filling `rect`. */
function graphCell(rect: Rect, o: NoiseGridOptions, seed: number): CellLine[] {
  const width = rect.maxX - rect.minX;
  // Leave the headroom fitRidges adds for the back row's peaks, so the graph just fills the cell.
  const depth = (rect.maxY - rect.minY) / (1 + o.height / (o.lines - 1));
  const nx = Math.max(2, Math.ceil(width / GRAPH_STEP) + 1);
  const ny = o.lines;
  const noise = fractal2(seed, o.octaves);
  const values = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) values[j * nx + i] = noise((width * i) / (nx - 1) / o.scale, (depth * j) / (ny - 1) / o.scale);
  }
  const r = buildRidges({ nx, ny, values, min: -1, max: 1 }, { width, height: depth }, rect, {
    lines: o.lines,
    height: o.height,
    baseline: false,
    smoothing: 0,
    simplify: 0,
    minLength: 0.5,
  });
  // From the top down and back and forth, the way it is plotted, so the travel estimate is right.
  const byRow: CellLine[][] = Array.from({ length: ny }, () => []);
  r.lines.forEach((line, i) => byRow[r.rowOf[i]].push({ line, row: r.rowOf[i] }));
  return byRow.flatMap((pieces, row) => (row % 2 === 0 ? pieces : pieces.map((p) => ({ ...p, line: p.line.slice().reverse() })).reverse()));
}

/** Both layers of Noise waves, as one sweep down the cell. */
function wavesCell(rect: Rect, o: NoiseGridOptions, seed: number, fixed: Pick<NoiseWavesOptions, 'freqMin' | 'freqMax' | 'ridgeShift'>): CellLine[] {
  const waves = noiseWaves(rect, { ...fixed, ...o, seed, rows: o.waveRows });
  return [
    ...waves.inverted.map((line, i) => ({ line, row: 2 * i, color: o.invertedColor })),
    ...waves.ridges.map((line, i) => ({ line, row: 2 * i + 1, color: o.ridgesColor })),
  ];
}

/** Streamlines, numbered along a short path so they plot in that order. */
function flowCell(rect: Rect, o: NoiseGridOptions, seed: number): CellLine[] {
  const diagonal = Math.hypot(rect.maxX - rect.minX, rect.maxY - rect.minY);
  const lines = flowField(rect, {
    seed,
    scale: o.scale,
    curl: o.curl,
    spacing: o.spacing,
    step: DEFAULT_FLOW_STEP,
    maxLength: 4 * diagonal,
    minLength: Math.min(8, 2 * o.spacing, diagonal / 4),
  });
  return orderLines(lines, { x: rect.minX, y: rect.minY }).map((line, row) => ({ line, row }));
}

/** The lines of one cell, inside `rect` up to rounding. */
export function noiseCell(rect: Rect, o: NoiseGridOptions, seed: number, waves: Pick<NoiseWavesOptions, 'freqMin' | 'freqMax' | 'ridgeShift'>): CellLine[] {
  switch (o.cell) {
    case 'graph':
      return graphCell(rect, o, seed);
    case 'waves':
      return wavesCell(rect, o, seed, waves);
    case 'flow':
      return flowCell(rect, o, seed);
  }
}

export function cellBorder(r: Rect): Polyline {
  return [
    { x: r.minX, y: r.minY },
    { x: r.maxX, y: r.minY },
    { x: r.maxX, y: r.maxY },
    { x: r.minX, y: r.maxY },
    { x: r.minX, y: r.minY },
  ];
}
