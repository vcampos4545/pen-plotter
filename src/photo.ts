import { detectEdges, traceEdges } from './edges';
import { estimateSeconds } from './gcode';
import { clampPoint, dist, polylineLength, type Polyline, type Rect } from './geometry';
import { isLightInk, normalizeColor } from './pens';
import { hatch, hatchRows, spiral, squiggle, type HatchOptions, type SpiralOptions, type SquiggleOptions } from './photo-styles';
import type { Settings } from './settings';
import { dedupe, simplifyRDP } from './simplify';
import { orderLines, stipple, tspPath } from './stipple';
import { adjustTone, DEFAULT_TONE, gridToPlace, type Placement, type ToneGrid, type ToneOptions } from './tone';
import { fitToArea } from './topo';

// Photo -> pen strokes in paper mm, inside the drawable area. The image is
// decoded and cropped by the dialog; everything from luminance on is here.

export type PhotoStyle = 'squiggle' | 'spiral' | 'hatch' | 'outline' | 'tsp' | 'tsp2';
export const PHOTO_STYLES: PhotoStyle[] = ['squiggle', 'spiral', 'hatch', 'outline', 'tsp', 'tsp2'];

/** 'fill' crops the photo to the drawable area's shape; 'fit' shows all of it, centred. */
export type PhotoFit = 'fill' | 'fit';

export interface OutlineOptions {
  /** Blur passes before edge detection. */
  blur: number;
  /** 0.05..1, fraction of the strong-edge level an edge must reach. */
  threshold: number;
  /** Edges shorter than this on the paper are dropped, mm. */
  minLength: number;
}

export interface TspOptions {
  /** Number of stipples the path visits. */
  points: number;
  /** Budget for stippling plus tour improvement, seconds. */
  timeLimit: number;
}

/**
 * TSP art in two inks: an inverted layer whose stipples follow lightness (white
 * ink, drawn first on dark paper), then a normal layer whose stipples follow
 * darkness (black ink, the details). Each layer is one continuous path in its
 * own colour, so it plots as one pen pass per layer.
 */
export interface TspLayersOptions {
  inverted: boolean;
  invertedColor: string;
  invertedPoints: number;
  normal: boolean;
  normalColor: string;
  normalPoints: number;
  /**
   * Each layer's stipples follow its tone raised to this power. Above 1 the
   * mid-tones thin out and each ink gathers in its own extreme, so the two
   * layers overlap less and the picture keeps its contrast.
   */
  contrast: number;
  /** Total budget for both layers, seconds, split between them by point count. */
  timeLimit: number;
  /** Seeds the stipples; the same photo, settings and seed give the same paths. */
  seed: number;
}

/** 'auto' picks dark paper when a light ink is in use, white otherwise. Otherwise a #rrggbb colour. */
export type PreviewPaper = 'auto' | string;

export interface PhotoOptions {
  style: PhotoStyle;
  fit: PhotoFit;
  /** Sheet colour in the preview only; it does not change the G-code. */
  paper: PreviewPaper;
  tone: ToneOptions;
  squiggle: SquiggleOptions;
  spiral: SpiralOptions;
  hatch: HatchOptions;
  outline: OutlineOptions;
  tsp: TspOptions;
  tsp2: TspLayersOptions;
}

export const DEFAULT_PHOTO_OPTIONS: PhotoOptions = {
  style: 'squiggle',
  fit: 'fill',
  paper: 'auto',
  tone: { ...DEFAULT_TONE },
  squiggle: { lines: 70, amplitude: 0.55, frequency: 0.8, join: true },
  spiral: { spacing: 2.5, amplitude: 0.6, frequency: 0.5 },
  hatch: { spacing: 1.5, angle: 45, layers: 3 },
  outline: { blur: 2, threshold: 0.35, minLength: 4 },
  tsp: { points: 4000, timeLimit: 3 },
  tsp2: {
    inverted: true,
    invertedColor: '#ffffff',
    invertedPoints: 6000,
    normal: true,
    normalColor: '#000000',
    normalPoints: 12000,
    contrast: 3,
    timeLimit: 10,
    seed: 1,
  },
};

/** Preview sheet colour for 'auto' when a light ink is in use: dark enough for white, light enough to still see black. */
export const DARK_PAPER = '#3a3d44';
const WHITE_PAPER = '#ffffff';

/** The inks the current style draws with, in plotting order; empty for the single-ink styles. */
export function photoInks(o: PhotoOptions): string[] {
  if (o.style !== 'tsp2') return [];
  return [...(o.tsp2.inverted ? [o.tsp2.invertedColor] : []), ...(o.tsp2.normal ? [o.tsp2.normalColor] : [])];
}

/** The preview sheet colour: the chosen one, or for 'auto' dark paper when any ink is light. */
export function previewPaper(o: PhotoOptions): string {
  if (o.paper !== 'auto') return o.paper;
  return photoInks(o).some(isLightInk) ? DARK_PAPER : WHITE_PAPER;
}

/** Longest side of the processing grid, pixels. Finer than a 0.6 mm pen on a 400 mm sheet. */
export const MAX_GRID = 640;

/** Point counts above this make the drawing too big to autosave in browser storage. */
export const STORAGE_POINT_LIMIT = 200_000;
/** Stroke counts above this make planning (and Send) noticeably slow. */
export const PLANNER_STROKE_LIMIT = 8000;

const num = (v: unknown, fallback: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const int = (v: unknown, fallback: number, min: number, max: number) => Math.round(num(v, fallback, min, max));

/** Fill gaps from the defaults and clamp every number to a usable range. */
export function sanitizePhotoOptions(raw: unknown): PhotoOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_PHOTO_OPTIONS;
  const part = (k: keyof PhotoOptions) => (o[k] && typeof o[k] === 'object' ? (o[k] as Record<string, unknown>) : {});
  const t = part('tone');
  const sq = part('squiggle');
  const sp = part('spiral');
  const h = part('hatch');
  const ol = part('outline');
  const ts = part('tsp');
  const t2 = part('tsp2');
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  return {
    style: PHOTO_STYLES.includes(o.style as PhotoStyle) ? (o.style as PhotoStyle) : d.style,
    fit: o.fit === 'fit' ? 'fit' : 'fill',
    paper: o.paper === 'auto' ? 'auto' : (normalizeColor(o.paper) ?? d.paper),
    tone: {
      brightness: num(t.brightness, d.tone.brightness, -100, 100),
      contrast: num(t.contrast, d.tone.contrast, -100, 95),
      gamma: num(t.gamma, d.tone.gamma, 0.2, 5),
      invert: t.invert === true,
    },
    squiggle: {
      lines: int(sq.lines, d.squiggle.lines, 1, 1000),
      amplitude: num(sq.amplitude, d.squiggle.amplitude, 0, 2),
      frequency: num(sq.frequency, d.squiggle.frequency, 0.05, 5),
      join: typeof sq.join === 'boolean' ? sq.join : d.squiggle.join,
    },
    spiral: {
      spacing: num(sp.spacing, d.spiral.spacing, 0.3, 50),
      amplitude: num(sp.amplitude, d.spiral.amplitude, 0, 2),
      frequency: num(sp.frequency, d.spiral.frequency, 0.05, 5),
    },
    hatch: {
      spacing: num(h.spacing, d.hatch.spacing, 0.3, 50),
      angle: num(h.angle, d.hatch.angle, -180, 180),
      layers: int(h.layers, d.hatch.layers, 1, 4),
    },
    outline: {
      blur: int(ol.blur, d.outline.blur, 0, 20),
      threshold: num(ol.threshold, d.outline.threshold, 0.05, 1),
      minLength: num(ol.minLength, d.outline.minLength, 0, 1000),
    },
    tsp: {
      points: int(ts.points, d.tsp.points, 10, 50_000),
      timeLimit: num(ts.timeLimit, d.tsp.timeLimit, 0.5, 60),
    },
    tsp2: {
      inverted: bool(t2.inverted, d.tsp2.inverted),
      invertedColor: normalizeColor(t2.invertedColor) ?? d.tsp2.invertedColor,
      invertedPoints: int(t2.invertedPoints, d.tsp2.invertedPoints, 10, 50_000),
      normal: bool(t2.normal, d.tsp2.normal),
      normalColor: normalizeColor(t2.normalColor) ?? d.tsp2.normalColor,
      normalPoints: int(t2.normalPoints, d.tsp2.normalPoints, 10, 50_000),
      contrast: num(t2.contrast, d.tsp2.contrast, 1, 4),
      timeLimit: num(t2.timeLimit, d.tsp2.timeLimit, 0.5, 120),
      seed: int(t2.seed, d.tsp2.seed, 0, 999_999),
    },
  };
}

export interface Frame {
  /** Part of the source image to use, source pixels. */
  source: { x: number; y: number; width: number; height: number };
  /** Where it lands on the paper, mm. */
  place: Placement;
  /** Processing grid size, at most MAX_GRID on the longer side. */
  gridWidth: number;
  gridHeight: number;
}

/**
 * Crop and place an image of `imgW` × `imgH` pixels. 'fill' takes the largest
 * centred crop with the drawable area's shape; 'fit' keeps the whole image and
 * fits it inside the area.
 */
export function framePhoto(imgW: number, imgH: number, area: Rect, fit: PhotoFit, maxGrid = MAX_GRID): Frame {
  const aw = area.maxX - area.minX;
  const ah = area.maxY - area.minY;
  let source = { x: 0, y: 0, width: imgW, height: imgH };
  let place: Placement;
  if (fit === 'fill') {
    const aspect = aw / ah;
    if (imgW / imgH > aspect) {
      const width = imgH * aspect;
      source = { x: (imgW - width) / 2, y: 0, width, height: imgH };
    } else {
      const height = imgW / aspect;
      source = { x: 0, y: (imgH - height) / 2, width: imgW, height };
    }
    place = { x: area.minX, y: area.minY, width: aw, height: ah };
  } else {
    place = fitToArea({ width: imgW, height: imgH }, area);
  }
  // Never upsample past the source; never go below a couple of pixels.
  const scale = Math.min(1, maxGrid / Math.max(source.width, source.height));
  return {
    source,
    place,
    gridWidth: Math.max(2, Math.round(source.width * scale)),
    gridHeight: Math.max(2, Math.round(source.height * scale)),
  };
}

export interface PhotoInput {
  /** Luminance 0 (black) .. 1 (white) of the cropped photo, row-major. */
  luminance: Float32Array;
  width: number;
  height: number;
  place: Placement;
  area: Rect;
  options: PhotoOptions;
}

export interface PhotoResult {
  lines: Polyline[];
  /** Pen colour of each line, for the styles that draw in more than one ink. Same length as `lines`. */
  colors?: string[];
  /** Row of each line drawn as part of ordered rows from the top; undefined for free lines. Same length as `lines`. */
  rowOf?: Array<number | undefined>;
  /** True when TSP ran out of its time budget before the tour stopped improving. */
  timedOut: boolean;
  /** Outline edges dropped for being shorter than minLength. */
  dropped: number;
}

/** Round to 0.01 mm (keeps saved drawings small) and keep inside the area. */
function finish(lines: Polyline[], area: Rect): Polyline[] {
  const r = (n: number) => Math.round(n * 100) / 100;
  return lines
    .map((l) => dedupe(l.map((p) => clampPoint({ x: r(p.x), y: r(p.y) }, area))))
    .filter((l) => l.length >= 2);
}

function outline(grid: ToneGrid, place: Placement, o: OutlineOptions): { lines: Polyline[]; dropped: number } {
  const mask = detectEdges(grid, { blur: o.blur, threshold: o.threshold });
  // Simplify to about half a pixel: removes the pixel staircase, keeps the shape.
  const tolerance = (0.5 * place.width) / grid.width;
  const lines = traceEdges(mask, grid.width, grid.height).map((l) =>
    simplifyRDP(l.map((p) => gridToPlace(p, grid, place)), tolerance),
  );
  const kept = lines.filter((l) => l.length >= 2 && polylineLength(l) >= o.minLength);
  return { lines: kept, dropped: lines.length - kept.length };
}

const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** One stippled TSP path over `grid`, in `budget` ms from now. */
function tspLayer(grid: ToneGrid, place: Placement, points: number, budget: number, seed = 1): { line?: Polyline; timedOut: boolean } {
  const started = clock();
  // Stippling gets 60% of the budget; the tour the rest, plus whatever stippling left over.
  const stipples = stipple(grid, points, { seed, deadline: started + budget * 0.6 });
  const { path, timedOut } = tspPath(stipples, started + budget);
  return { line: path.length >= 2 ? path.map((p) => gridToPlace(p, grid, place)) : undefined, timedOut };
}

function tsp(grid: ToneGrid, place: Placement, o: TspOptions): { lines: Polyline[]; timedOut: boolean } {
  const { line, timedOut } = tspLayer(grid, place, o.points, o.timeLimit * 1000);
  return { lines: line ? [line] : [], timedOut };
}

/**
 * A layer's stipple weights: darkness, or lightness when `invert` is set (the
 * inverted layer's stipples gather where the photo is light), raised to `power`.
 */
export function layerGrid(grid: ToneGrid, invert: boolean, power = 1): ToneGrid {
  const values = new Float32Array(grid.values.length);
  for (let k = 0; k < values.length; k++) {
    const v = Math.min(1, Math.max(0, invert ? 1 - grid.values[k] : grid.values[k]));
    values[k] = power === 1 ? v : v ** power;
  }
  return { width: grid.width, height: grid.height, values };
}

/**
 * Two-ink TSP: the inverted layer (by lightness) first, then the normal layer
 * (by darkness), each one path in its colour. The time limit covers both: each
 * layer gets a share in proportion to its points, and time the first layer
 * leaves unused passes to the second.
 */
function tspLayers(grid: ToneGrid, place: Placement, area: Rect, o: TspLayersOptions): { lines: Polyline[]; colors: string[]; timedOut: boolean } {
  const layers = [
    ...(o.inverted ? [{ grid: layerGrid(grid, true, o.contrast), points: o.invertedPoints, color: o.invertedColor, seed: o.seed * 2 + 1 }] : []),
    ...(o.normal ? [{ grid: layerGrid(grid, false, o.contrast), points: o.normalPoints, color: o.normalColor, seed: o.seed * 2 + 2 }] : []),
  ];
  const deadline = clock() + o.timeLimit * 1000;
  let pointsLeft = layers.reduce((n, l) => n + l.points, 0);
  const lines: Polyline[] = [];
  const colors: string[] = [];
  let timedOut = false;
  for (const layer of layers) {
    const budget = Math.max(0, deadline - clock()) * (layer.points / pointsLeft);
    pointsLeft -= layer.points;
    const r = tspLayer(layer.grid, place, layer.points, budget, layer.seed);
    timedOut ||= r.timedOut;
    // Finish per layer so a dropped (empty) layer cannot shift the colours.
    for (const l of finish(r.line ? [r.line] : [], area)) {
      lines.push(l);
      colors.push(layer.color);
    }
  }
  return { lines, colors, timedOut };
}

export function buildPhoto(input: PhotoInput): PhotoResult {
  const { options: o, place } = input;
  const grid = adjustTone(input.luminance, input.width, input.height, o.tone);
  let lines: Polyline[] = [];
  let rowOf: Array<number | undefined> | undefined;
  let timedOut = false;
  let dropped = 0;
  switch (o.style) {
    case 'squiggle':
      lines = squiggle(grid, place, o.squiggle);
      // Joined rows are one line already.
      if (!o.squiggle.join) rowOf = lines.map((_, r) => r);
      break;
    case 'spiral':
      lines = spiral(grid, place, o.spiral);
      break;
    case 'hatch': {
      const h = hatchRows(hatch(grid, place, o.hatch));
      const rest = orderLines(h.rest, place);
      lines = [...h.rows, ...rest];
      if (h.rows.length > 0) rowOf = [...h.rowOf, ...rest.map(() => undefined)];
      break;
    }
    case 'outline':
      ({ lines, dropped } = outline(grid, place, o.outline));
      lines = orderLines(lines, place);
      break;
    case 'tsp':
      ({ lines, timedOut } = tsp(grid, place, o.tsp));
      break;
    case 'tsp2': {
      const r = tspLayers(grid, place, input.area, o.tsp2);
      return { lines: r.lines, colors: r.colors, timedOut: r.timedOut, dropped: 0 };
    }
  }
  if (!rowOf) return { lines: finish(lines, input.area), timedOut, dropped };
  // Finished one by one so a dropped line cannot shift the row numbers.
  const finished = lines.flatMap((l, i) => finish([l], input.area).map((line) => ({ line, row: rowOf[i] })));
  return { lines: finished.map((f) => f.line), rowOf: finished.map((f) => f.row), timedOut, dropped };
}

export interface PhotoEstimate {
  lines: number;
  points: number;
  /** Pen-down length, mm. */
  drawLength: number;
  /** Pen-up travel between lines in generated order, mm. The planner usually shortens it. */
  travel: number;
  seconds: number;
}

/** Rough cost of plotting `lines`, before the planner reorders them. */
export function estimatePhoto(lines: Polyline[], s: Pick<Settings, 'drawFeed' | 'travelFeed' | 'penDwell'>): PhotoEstimate {
  let drawLength = 0;
  let travel = 0;
  let points = 0;
  for (let i = 0; i < lines.length; i++) {
    drawLength += polylineLength(lines[i]);
    points += lines[i].length;
    if (i > 0) travel += dist(lines[i - 1][lines[i - 1].length - 1], lines[i][0]);
  }
  return { lines: lines.length, points, drawLength, travel, seconds: estimateSeconds(drawLength, travel, lines.length, s) };
}
