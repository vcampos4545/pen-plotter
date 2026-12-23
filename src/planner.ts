import { dist, type Point, type Polyline } from './geometry';

// Path planning: merge touching strokes, then order and orient them so the pen
// travels as little as possible while lifted. The tour starts at `origin` and
// returns there, matching the generated G-code.
//
// Strokes tagged as rows skip all of that: they are drawn row by row in the
// order the generator gave them, and only each row's direction is chosen.

/**
 * Marks a stroke as part of a row in a drawing made of ordered rows. Rows with
 * the same `group` are drawn in ascending `index`. A row broken into several
 * strokes lists them in order along the row, all pointing the same way.
 */
export interface RowTag {
  group: string;
  index: number;
}

export interface PlanOptions {
  origin?: Point;
  /** Endpoints closer than this (mm) are joined into one stroke. */
  mergeTolerance?: number;
  /** Wall-clock budget for the 2-opt improvement pass, in ms. */
  timeLimitMs?: number;
  /** Row of each input stroke, parallel to the input. Untagged strokes are ordered freely. */
  rows?: ReadonlyArray<RowTag | undefined>;
}

export interface PlanResult {
  strokes: Polyline[];
  /** Pen-up travel of the input, in input order and direction. */
  travelBefore: number;
  /** Pen-up travel after merging and optimization. */
  travelAfter: number;
  drawLength: number;
  inputCount: number;
  mergedCount: number;
  /** True when 2-opt stopped because it ran out of time, not because it converged. */
  timedOut: boolean;
  elapsedMs: number;
}

const ORIGIN: Point = { x: 0, y: 0 };

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Total pen-up distance: origin -> each stroke in order -> back to origin. */
export function penUpDistance(strokes: Polyline[], origin: Point = ORIGIN): number {
  let total = 0;
  let pos = origin;
  for (const s of strokes) {
    if (s.length === 0) continue;
    total += dist(pos, s[0]);
    pos = s[s.length - 1];
  }
  return total + dist(pos, origin);
}

export function drawDistance(strokes: Polyline[]): number {
  let total = 0;
  for (const s of strokes) for (let i = 1; i < s.length; i++) total += dist(s[i - 1], s[i]);
  return total;
}

/**
 * Join strokes whose endpoints coincide within `tolerance` so the pen stays
 * down across them. Strokes may be reversed to make the join. A spatial grid
 * keeps lookups near constant time.
 */
export function mergeStrokes(strokes: Polyline[], tolerance = 0.05): Polyline[] {
  const list = strokes.filter((s) => s.length > 0);
  const n = list.length;
  if (n <= 1 || tolerance <= 0) return list.map((s) => s.slice());

  const cell = tolerance;
  const grid = new Map<string, number[]>(); // cell -> endpoint ids (stroke * 2 + end)
  const key = (p: Point) => `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`;
  const endpoint = (id: number) => {
    const s = list[id >> 1];
    return id & 1 ? s[s.length - 1] : s[0];
  };
  for (let id = 0; id < n * 2; id++) {
    const k = key(endpoint(id));
    const bucket = grid.get(k);
    if (bucket) bucket.push(id);
    else grid.set(k, [id]);
  }

  const used = new Uint8Array(n);
  // Find an unused stroke with an endpoint within tolerance of p.
  const findNear = (p: Point): number => {
    const cx = Math.floor(p.x / cell);
    const cy = Math.floor(p.y / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx},${cy + dy}`);
        if (!bucket) continue;
        for (const id of bucket) {
          if (!used[id >> 1] && dist(endpoint(id), p) <= tolerance) return id;
        }
      }
    }
    return -1;
  };

  const out: Polyline[] = [];
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let chain = list[i].slice();

    // Grow forward from the chain's end.
    for (;;) {
      const id = findNear(chain[chain.length - 1]);
      if (id < 0) break;
      used[id >> 1] = 1;
      const s = list[id >> 1];
      const next = id & 1 ? s.slice().reverse() : s;
      for (let k = 1; k < next.length; k++) chain.push(next[k]);
    }
    // Grow backward from the chain's start.
    for (;;) {
      const id = findNear(chain[0]);
      if (id < 0) break;
      used[id >> 1] = 1;
      const s = list[id >> 1];
      const prev = id & 1 ? s : s.slice().reverse();
      chain = prev.slice(0, -1).concat(chain);
    }
    out.push(chain);
  }
  return out;
}

/** Greedy nearest neighbor: repeatedly draw the stroke whose nearer end is closest. */
export function greedyOrder(strokes: Polyline[], origin: Point = ORIGIN): Polyline[] {
  const n = strokes.length;
  const used = new Uint8Array(n);
  const out: Polyline[] = [];
  let pos = origin;
  for (let step = 0; step < n; step++) {
    let best = -1;
    let bestDist = Infinity;
    let bestReversed = false;
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const s = strokes[i];
      const dStart = dist(pos, s[0]);
      if (dStart < bestDist) {
        bestDist = dStart;
        best = i;
        bestReversed = false;
      }
      const dEnd = dist(pos, s[s.length - 1]);
      if (dEnd < bestDist) {
        bestDist = dEnd;
        best = i;
        bestReversed = true;
      }
    }
    used[best] = 1;
    const chosen = bestReversed ? strokes[best].slice().reverse() : strokes[best];
    out.push(chosen);
    pos = chosen[chosen.length - 1];
  }
  return out;
}

/**
 * 2-opt over oriented strokes. Reversing positions i..j reverses their order
 * and flips each stroke, which only changes the two boundary travel moves.
 * With i === j this is a single-stroke flip. Runs until no move improves the
 * tour or `deadline` (a performance.now() timestamp) passes.
 */
export function twoOpt(
  strokes: Polyline[],
  origin: Point = ORIGIN,
  deadline = Infinity,
): { strokes: Polyline[]; timedOut: boolean } {
  const n = strokes.length;
  if (n === 0) return { strokes: [], timedOut: false };

  // Per position: stroke index, whether flipped, and cached start/end coords.
  const idx = Array.from({ length: n }, (_, i) => i);
  const flip = new Uint8Array(n);
  const sx = new Float64Array(n);
  const sy = new Float64Array(n);
  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const s = strokes[k];
    sx[k] = s[0].x;
    sy[k] = s[0].y;
    ex[k] = s[s.length - 1].x;
    ey[k] = s[s.length - 1].y;
  }
  const ox = origin.x;
  const oy = origin.y;
  const d = (ax: number, ay: number, bx: number, by: number) => Math.hypot(ax - bx, ay - by);

  let improved = true;
  let timedOut = false;
  while (improved && !timedOut) {
    improved = false;
    for (let i = 0; i < n && !timedOut; i++) {
      if (now() > deadline) {
        timedOut = true;
        break;
      }
      // End of the stroke before position i (origin when i === 0).
      const px = i === 0 ? ox : ex[i - 1];
      const py = i === 0 ? oy : ey[i - 1];
      for (let j = i; j < n; j++) {
        // Start of the stroke after position j (origin when j is last).
        const qx = j === n - 1 ? ox : sx[j + 1];
        const qy = j === n - 1 ? oy : sy[j + 1];
        const before = d(px, py, sx[i], sy[i]) + d(ex[j], ey[j], qx, qy);
        const after = d(px, py, ex[j], ey[j]) + d(sx[i], sy[i], qx, qy);
        if (after < before - 1e-9) {
          // Reverse positions i..j and flip every stroke in the range.
          for (let a = i, b = j; a <= b; a++, b--) {
            const ia = idx[a], fa = flip[a], sxa = sx[a], sya = sy[a], exa = ex[a], eya = ey[a];
            const ib = idx[b], fb = flip[b], sxb = sx[b], syb = sy[b], exb = ex[b], eyb = ey[b];
            idx[a] = ib;
            flip[a] = fb ^ 1;
            sx[a] = exb;
            sy[a] = eyb;
            ex[a] = sxb;
            ey[a] = syb;
            idx[b] = ia;
            flip[b] = fa ^ 1;
            sx[b] = exa;
            sy[b] = eya;
            ex[b] = sxa;
            ey[b] = sya;
          }
          improved = true;
        }
      }
    }
  }

  const out = idx.map((s, k) => (flip[k] ? strokes[s].slice().reverse() : strokes[s]));
  return { strokes: out, timedOut };
}

/**
 * Collect tagged strokes into rows in drawing order: groups by first
 * appearance, then rows by index. Strokes of one row keep their input order.
 */
export function groupRows(strokes: Polyline[], tags: readonly RowTag[]): Polyline[][] {
  const groups = new Map<string, Map<number, Polyline[]>>();
  strokes.forEach((s, i) => {
    const { group, index } = tags[i];
    let rows = groups.get(group);
    if (!rows) groups.set(group, (rows = new Map()));
    const row = rows.get(index);
    if (row) row.push(s);
    else rows.set(index, [s]);
  });
  return [...groups.values()].flatMap((rows) => [...rows].sort((a, b) => a[0] - b[0]).map(([, row]) => row));
}

/**
 * Draw `rows` in the given order, from `start` and ending with a move to `end`,
 * picking each row's direction so the total pen-up travel is as short as that
 * order allows. Reversing a row reverses its strokes and their order.
 */
export function orientRows(rows: Polyline[][], start: Point, end: Point): Polyline[] {
  const n = rows.length;
  if (n === 0) return [];
  // Where the pen enters and leaves row k, forward (0) or reversed (1).
  const enter = (k: number, dir: number): Point => {
    const row = rows[k];
    const last = row[row.length - 1];
    return dir === 0 ? row[0][0] : last[last.length - 1];
  };
  const leave = (k: number, dir: number) => enter(k, 1 - dir);
  // Shortest travel into each direction of row k, and the direction before it.
  const from: Array<[number, number]> = [];
  let cost = [dist(start, enter(0, 0)), dist(start, enter(0, 1))];
  for (let k = 1; k < n; k++) {
    const via = [0, 1].map((dir) => [0, 1].map((prev) => cost[prev] + dist(leave(k - 1, prev), enter(k, dir))));
    const pick = via.map(([a, b]) => (b < a ? 1 : 0));
    from.push([pick[0], pick[1]]);
    cost = via.map((v, dir) => v[pick[dir]]);
  }
  let dir = cost[1] + dist(leave(n - 1, 1), end) < cost[0] + dist(leave(n - 1, 0), end) ? 1 : 0;
  const out: Polyline[][] = new Array(n);
  for (let k = n - 1; k >= 0; k--) {
    out[k] = dir === 0 ? rows[k] : rows[k].map((s) => s.slice().reverse()).reverse();
    if (k > 0) dir = from[k - 1][dir];
  }
  return out.flat();
}

/** Join each stroke to the one before it when the pen is already there. Never reorders. */
export function joinConsecutive(strokes: Polyline[], tolerance: number): Polyline[] {
  const out: Polyline[] = [];
  for (const s of strokes) {
    const prev = out[out.length - 1];
    if (prev && tolerance > 0 && dist(prev[prev.length - 1], s[0]) <= tolerance) {
      for (let k = 1; k < s.length; k++) prev.push(s[k]);
    } else {
      out.push(s.slice());
    }
  }
  return out;
}

/**
 * Full planning pass. Free strokes: merge -> greedy nearest neighbor -> 2-opt
 * (time capped). Row strokes follow, in row order.
 */
export function planStrokes(input: Polyline[], options: PlanOptions = {}): PlanResult {
  const origin = options.origin ?? ORIGIN;
  const started = now();
  const strokes = input.filter((s) => s.length > 0);
  const tolerance = options.mergeTolerance ?? 0.05;
  const free: Polyline[] = [];
  const inRows: Polyline[] = [];
  const tags: RowTag[] = [];
  input.forEach((s, i) => {
    if (s.length === 0) return;
    const tag = options.rows?.[i];
    if (tag) {
      inRows.push(s);
      tags.push(tag);
    } else {
      free.push(s);
    }
  });
  const merged = mergeStrokes(free, tolerance);
  const greedy = greedyOrder(merged, origin);
  const { strokes: optimized, timedOut } = twoOpt(greedy, origin, started + (options.timeLimitMs ?? 1000));
  const last = optimized[optimized.length - 1];
  const rows = joinConsecutive(orientRows(groupRows(inRows, tags), last ? last[last.length - 1] : origin, origin), tolerance);
  const planned = [...optimized, ...rows];
  return {
    strokes: planned,
    travelBefore: penUpDistance(strokes, origin),
    travelAfter: penUpDistance(planned, origin),
    drawLength: drawDistance(planned),
    inputCount: strokes.length,
    mergedCount: planned.length,
    timedOut,
    elapsedMs: now() - started,
  };
}
