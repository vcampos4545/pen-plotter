import { describe, expect, it } from 'vitest';
import { fromJSON, fromSVG, strokesFromLines, toJSON, toSVG, type Stroke } from '../src/drawing';
import { toMachine } from '../src/gcode';
import { buildGenerate, DEFAULT_GENERATE_OPTIONS } from '../src/generate';
import { drawableRect } from '../src/geometry';
import { buildJob, flattenStrokes } from '../src/job';
import { buildPhoto, DEFAULT_PHOTO_OPTIONS, type PhotoOptions } from '../src/photo';
import { planStrokes } from '../src/planner';
import { buildRidges, DEFAULT_RIDGE_OPTIONS } from '../src/ridgeline';
import { DEFAULT_SETTINGS } from '../src/settings';

// Generators that draw the sheet as horizontal rows must be plotted row by row,
// from the top down, all the way through to the G-code.

const S = DEFAULT_SETTINGS;
const area = drawableRect(S.paperWidth, S.paperHeight, S.margin);
const place = { x: area.minX, y: area.minY, width: area.maxX - area.minX, height: area.maxY - area.minY };

const noise = (o: Partial<typeof DEFAULT_GENERATE_OPTIONS.noisewaves> = {}) => {
  const r = buildGenerate(area, { ...DEFAULT_GENERATE_OPTIONS, style: 'noisewaves', noisewaves: { ...DEFAULT_GENERATE_OPTIONS.noisewaves, ...o } });
  return strokesFromLines(r.lines, r.colors, r.rowOf);
};
const photo = (o: Partial<PhotoOptions>) => {
  const n = 120;
  const luminance = Float32Array.from({ length: n * n }, (_, k) => 0.5 + 0.5 * Math.sin((k % n) / 9) * Math.cos(Math.floor(k / n) / 13));
  const r = buildPhoto({ luminance, width: n, height: n, place, area, options: { ...DEFAULT_PHOTO_OPTIONS, ...o } });
  return strokesFromLines(r.lines, r.colors, r.rowOf);
};
const ridges = () => {
  const n = 200;
  const values = Float32Array.from({ length: n * n }, (_, k) => {
    const x = k % n;
    const y = Math.floor(k / n);
    return 500 + 300 * Math.sin(x / 14) * Math.cos(y / 22) + 150 * Math.sin(x / 5 + y / 7);
  });
  const r = buildRidges({ nx: n, ny: n, values, min: 0, max: 1000 }, { width: 1000, height: 1000 }, area, DEFAULT_RIDGE_OPTIONS);
  return strokesFromLines(r.lines, undefined, r.rowOf);
};

type Pt = [number, number];
const segKey = (a: Pt, b: Pt) => [a, b].map((p) => p.map((v) => v.toFixed(3)).join(',')).sort().join(' ');

/** Every pen-down segment of the program, in order. */
function drawn(gcode: string[]): Array<[Pt, Pt]> {
  const out: Array<[Pt, Pt]> = [];
  let pos: Pt = [0, 0];
  for (const l of gcode) {
    const m = /^G([01]) X(\S+) Y(\S+)/.exec(l);
    if (!m) continue;
    const next: Pt = [Number(m[2]), Number(m[3])];
    if (m[1] === '1') out.push([pos, next]);
    pos = next;
  }
  return out;
}

/** The row of each drawn segment, in G-code order; segments two rows share are left out. */
function rowsDrawn(strokes: Stroke[], gcode: string[]): Array<{ row: number; dx: number }> {
  const rowOf = new Map<string, number>();
  for (const s of strokes) {
    if (!s.row) continue;
    for (const l of flattenStrokes([s], S.simplifyTolerance)) {
      const m = l.map((p) => toMachine(p, S));
      for (let i = 1; i < m.length; i++) {
        const k = segKey([m[i - 1].x, m[i - 1].y], [m[i].x, m[i].y]);
        rowOf.set(k, rowOf.has(k) && rowOf.get(k) !== s.row.index ? NaN : s.row.index);
      }
    }
  }
  const out: Array<{ row: number; dx: number }> = [];
  for (const [a, b] of drawn(gcode)) {
    const row = rowOf.get(segKey(a, b));
    if (row !== undefined && !Number.isNaN(row)) out.push({ row, dx: b[0] - a[0] });
  }
  return out;
}

const cases: Array<[string, () => Stroke[], string?]> = [
  ['noise waves, blue pen', () => noise(), DEFAULT_GENERATE_OPTIONS.noisewaves.invertedColor],
  ['noise waves, red pen', () => noise(), DEFAULT_GENERATE_OPTIONS.noisewaves.ridgesColor],
  ['noise waves, both layers with one pen', () => noise()],
  ['ridgelines', ridges],
  ['photo wave rows', () => photo({ style: 'squiggle', squiggle: { ...DEFAULT_PHOTO_OPTIONS.squiggle, join: false } })],
  ['horizontal hatching', () => photo({ style: 'hatch', hatch: { spacing: 1.5, angle: 0, layers: 1 } })],
];

describe('row order in the G-code', () => {
  it.each(cases)('%s: goes down the sheet row by row', (_name, make, pen) => {
    const all = make();
    const strokes = pen ? all.filter((s) => s.color === pen) : all;
    const seq = rowsDrawn(strokes, buildJob(all, S, pen).gcode);
    expect(new Set(seq.map((s) => s.row)).size).toBe(new Set(strokes.map((s) => s.row!.index)).size);
    const back = seq.filter((s, i) => i > 0 && s.row < seq[i - 1].row);
    expect(back).toHaveLength(0);
    // Row numbers run down the sheet: the first one is above the last.
    const y = (row: number) => {
      const ys = strokes.filter((s) => s.row!.index === row).flatMap((s) => s.points.map((p) => p.y));
      return ys.reduce((a, b) => a + b, 0) / ys.length;
    };
    expect(y(seq[0].row)).toBeLessThan(y(seq[seq.length - 1].row) - 200);
    // Within a row the pen moves one way, also across gaps.
    const dir = new Map<number, number>();
    for (const { row, dx } of seq) {
      if (Math.abs(dx) < 1e-9) continue;
      expect(Math.sign(dx)).toBe(dir.get(row) ?? Math.sign(dx));
      dir.set(row, Math.sign(dx));
    }
  });

  it('sweeps full rows back and forth', () => {
    const strokes = noise({ ridges: false });
    const seq = rowsDrawn(strokes, buildJob(strokes, S).gcode);
    const dirs = new Map(seq.filter((s) => s.dx !== 0).map((s) => [s.row, Math.sign(s.dx)]));
    const list = [...dirs.values()];
    expect(list.every((d, i) => i === 0 || d === -list[i - 1])).toBe(true);
  });

  it('survives saving and exporting', () => {
    const strokes = ridges();
    const tags = strokes.map((s) => s.row);
    expect(fromJSON(JSON.parse(JSON.stringify(toJSON(strokes, 400, 400)))).map((s) => s.row)).toEqual(tags);
    expect(fromSVG(toSVG(strokes, 400, 400)).map((s) => s.row)).toEqual(tags);
    expect(fromJSON({ strokes: [{ points: [[1, 2]], row: { group: 3, index: 'x' } }] })[0].row).toBeUndefined();
    expect(fromSVG(toSVG([{ id: 'a', kind: 'line', points: [{ x: 1, y: 2 }] }], 400, 400))[0].row).toBeUndefined();
  });
});

describe('planning rows', () => {
  const line = (x0: number, x1: number, y: number) => [{ x: x0, y }, { x: x1, y }];
  const tag = (index: number, group = 'g') => ({ group, index });

  it('keeps row order, turns rows to save travel, and keeps the pieces of a row in order', () => {
    const input = [line(0, 4, 30), line(6, 10, 30), line(0, 10, 10), line(0, 3, 20), line(5, 10, 20)];
    const { strokes } = planStrokes(input, { rows: [tag(2), tag(2), tag(0), tag(1), tag(1)] });
    expect(strokes).toEqual([line(0, 10, 10), line(10, 5, 20), line(3, 0, 20), line(0, 4, 30), line(6, 10, 30)]);
  });

  it('does not join rows out of order where their ends touch', () => {
    // Rows 0 and 2 share an end point; row 1 comes between them.
    const input = [line(0, 10, 10), line(0, 9, 12), [{ x: 10, y: 10 }, { x: 0, y: 14 }]];
    const { strokes } = planStrokes(input, { rows: [tag(0), tag(1), tag(2)], mergeTolerance: 0.1 });
    expect(strokes).toHaveLength(3);
    expect(strokes[1].map((p) => p.y)).toEqual([12, 12]);
  });

  it('keeps the pen down between consecutive rows that touch', () => {
    const { strokes, mergedCount } = planStrokes([line(0, 10, 10), line(0, 10, 10.05)], { rows: [tag(0), tag(1)], mergeTolerance: 0.1 });
    expect(strokes).toHaveLength(1);
    expect(mergedCount).toBe(1);
  });

  it('optimizes free strokes as before, then draws each group in turn', () => {
    const free = [line(50, 60, 0), line(10, 20, 0), line(30, 40, 0)];
    const rows = [line(0, 10, 40), line(0, 10, 50), line(0, 10, 5)];
    const plan = planStrokes([...rows, ...free], { rows: [tag(1, 'a'), tag(0, 'b'), tag(0, 'a')] });
    expect(plan.strokes.slice(0, 3)).toEqual(planStrokes(free).strokes);
    expect(plan.strokes.slice(3).map((s) => s[0].y)).toEqual([5, 40, 50]);
    expect(plan.inputCount).toBe(6);
  });
});
