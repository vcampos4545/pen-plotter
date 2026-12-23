import { describe, expect, it } from 'vitest';
import { fromJSON, fromSVG, strokesFromLines, toJSON, toSVG } from '../src/drawing';
import { buildGenerate, DEFAULT_GENERATE_OPTIONS, randomizeOptions, sanitizeGenerateOptions, type GenerateOptions } from '../src/generate';
import { fromMachine } from '../src/gcode';
import { drawableRect, insideRect, type Point, type Rect } from '../src/geometry';
import { buildJob } from '../src/job';
import { cellSeed, gridCells, MAX_GRID, NOISE_CELL_STYLES, type NoiseGridOptions } from '../src/noisegrid';
import { DEFAULT_SETTINGS } from '../src/settings';
import { rng } from '../src/stipple';

const S = DEFAULT_SETTINGS;
const area = drawableRect(S.paperWidth, S.paperHeight, S.margin);
const base: NoiseGridOptions = { ...DEFAULT_GENERATE_OPTIONS.noisegrid, lines: 15, height: 6, waveRows: 12, spacing: 5 };
const gen = (o: Partial<NoiseGridOptions> = {}): GenerateOptions => ({ ...DEFAULT_GENERATE_OPTIONS, style: 'noisegrid', noisegrid: { ...base, ...o } });
const cellsOf = (o: Partial<NoiseGridOptions> = {}, within: Rect = area) => {
  const g = { ...base, ...o };
  return gridCells(within, g.cols, g.rows, g.gap);
};
/** Index in plotting order of the cell holding all of `points`, or -1. */
const cellAt = (points: Point[], cells: ReturnType<typeof gridCells>) => cells.findIndex((c) => points.every((p) => insideRect(p, c.rect, 1e-3)));

describe('gridCells', () => {
  const box = { minX: 10, minY: 20, maxX: 110, maxY: 220 };

  it('fills the area exactly, with the gap between neighbours only', () => {
    const cells = gridCells(box, 3, 4, 5);
    expect(cells).toHaveLength(12);
    const at = (col: number, row: number) => cells.find((c) => c.col === col && c.row === row)!.rect;
    for (const { rect } of cells) {
      expect(rect.maxX - rect.minX).toBeCloseTo((100 - 10) / 3);
      expect(rect.maxY - rect.minY).toBeCloseTo((200 - 15) / 4);
    }
    expect(at(0, 0)).toMatchObject({ minX: 10, minY: 20 });
    expect(at(2, 3).maxX).toBeCloseTo(110);
    expect(at(2, 3).maxY).toBeCloseTo(220);
    expect(at(1, 0).minX - at(0, 0).maxX).toBeCloseTo(5);
    expect(at(0, 1).minY - at(0, 0).maxY).toBeCloseTo(5);
  });

  it('ignores the gap along a side with one cell', () => {
    expect(gridCells(box, 1, 1, 50).map((c) => c.rect)).toEqual([box]);
    const column = gridCells(box, 1, 2, 10);
    expect(column.map((c) => c.rect)).toEqual([{ ...box, maxY: 115 }, { ...box, minY: 125 }]);
    expect(gridCells(box, 2, 1, 10).map((c) => c.rect)).toEqual([{ ...box, maxX: 55 }, { ...box, minX: 65 }]);
  });

  it('goes row by row, always on to a neighbouring cell', () => {
    const cells = gridCells(box, 3, 4, 5);
    expect(cells.slice(0, 6).map((c) => [c.col, c.row])).toEqual([[0, 0], [1, 0], [2, 0], [2, 1], [1, 1], [0, 1]]);
    for (let i = 1; i < cells.length; i++) {
      expect(Math.abs(cells[i].col - cells[i - 1].col) + Math.abs(cells[i].row - cells[i - 1].row)).toBe(1);
    }
  });

  it('has no cells when the gaps use up the room', () => {
    expect(gridCells(box, 3, 1, 50)).toEqual([]);
    const r = buildGenerate(area, gen({ gap: 200 }));
    expect(r.lines).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/smaller gap/);
  });
});

describe('cellSeed', () => {
  it('repeats, differs between cells and between base seeds', () => {
    const all = (seed: number) => Array.from({ length: MAX_GRID ** 2 }, (_, i) => cellSeed(seed, i % MAX_GRID, Math.floor(i / MAX_GRID)));
    expect(all(1)).toEqual(all(1));
    expect(new Set([...all(1), ...all(2)]).size).toBe(2 * MAX_GRID ** 2);
  });
});

describe.each(NOISE_CELL_STYLES)('noise grid of %s', (cell) => {
  it.each([[3, 4, 10], [1, 1, 10], [1, 3, 0], [4, 1, 2.5]])('%i × %i with gap %f: every stroke stays in one cell and every cell is drawn', (cols, rows, gap) => {
    const o = gen({ cell, cols, rows, gap, border: true });
    const r = buildGenerate(area, o);
    const cells = cellsOf({ cols, rows, gap });
    const used = r.lines.map((l) => cellAt(l, cells));
    expect(used).not.toContain(-1);
    // More than just the border.
    cells.forEach((_, i) => expect(used.filter((u) => u === i).length).toBeGreaterThan(3));
    expect(r.rowOf).toHaveLength(r.lines.length);
    expect(buildGenerate(area, o)).toEqual(r);
  });

  it('draws something different in every cell', () => {
    const r = buildGenerate(area, gen({ cell }));
    const cells = cellsOf();
    const shapes = cells.map((c, i) =>
      JSON.stringify(r.lines.filter((l) => cellAt(l, cells) === i).map((l) => l.map((p) => [(p.x - c.rect.minX).toFixed(1), (p.y - c.rect.minY).toFixed(1)]))),
    );
    expect(new Set(shapes).size).toBe(12);
    expect(buildGenerate(area, gen({ cell, seed: 2 })).lines).not.toEqual(r.lines);
  });

  it('is plotted one cell after the other', () => {
    const r = buildGenerate(area, gen({ cell, border: true }));
    const job = buildJob(strokesFromLines(r.lines, r.colors, r.rowOf), S);
    expect(job.bounds.ok).toBe(true);
    const cells = cellsOf();
    const order = job.plan.strokes.map((s) => cellAt(s.map((p) => fromMachine(p, S)), cells));
    expect(order.filter((c, i) => i === 0 || c !== order[i - 1])).toEqual(cells.map((_, i) => i));
  });
});

describe('noise grid', () => {
  it.each(['graph', 'waves'] as const)('%s keeps its rows in order down each cell, as far as the G-code', (cell) => {
    const r = buildGenerate(area, gen({ cell }));
    const cells = cellsOf();
    const strokes = strokesFromLines(r.lines, r.colors, r.rowOf);
    const paper = buildJob(strokes, { ...S, mergeTolerance: 0 }).plan.strokes.map((s) => s.map((p) => fromMachine(p, S)));
    const key = (l: Point[]) => [l[0], l[l.length - 1]].map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort().join(' ');
    const rowOf = new Map(r.lines.map((l, i) => [key(l), r.rowOf![i]]));
    const rows = paper.map((l) => rowOf.get(key(l))!);
    expect(rows).not.toContain(undefined);
    expect(rows).toEqual([...rows].sort((a, b) => a - b));
    // Rows run down the cell: the first one sits above the last.
    cells.forEach((_, i) => {
      const own = paper.filter((l) => cellAt(l, cells) === i);
      const mean = (l: Point[]) => l.reduce((n, p) => n + p.y, 0) / l.length;
      expect(mean(own[0])).toBeLessThan(mean(own[own.length - 1]));
    });
  });

  it('graph lines never cross a line in front', () => {
    // One cell: at any x, the visible lines are in row order from the top.
    const r = buildGenerate(area, gen({ cols: 1, rows: 1 }));
    for (let x = area.minX + 5.03; x < area.maxX; x += 7.1) {
      const hits: Array<{ row: number; y: number }> = [];
      r.lines.forEach((l, k) => {
        for (let i = 1; i < l.length; i++) {
          const [a, b] = [l[i - 1], l[i]];
          if ((a.x <= x && b.x > x) || (b.x <= x && a.x > x)) hits.push({ row: r.rowOf![k], y: a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x) });
        }
      });
      hits.sort((a, b) => a.row - b.row);
      for (let i = 1; i < hits.length; i++) expect(hits[i].y).toBeGreaterThan(hits[i - 1].y - 0.1);
    }
  });

  it('borders are off by default and add one outline per cell, drawn first', () => {
    expect(DEFAULT_GENERATE_OPTIONS.noisegrid).toMatchObject({ border: false, cell: 'graph' });
    const plain = buildGenerate(area, gen());
    const framed = buildGenerate(area, gen({ border: true }));
    expect(framed.lines).toHaveLength(plain.lines.length + 12);
    expect(framed.lines[0]).toHaveLength(5);
    expect(framed.rowOf![0]).toBe(0);
  });

  it('stays inside a reduced size', () => {
    const r = buildGenerate(area, { ...gen(), size: 50 });
    const w = area.maxX - area.minX;
    for (const p of r.lines.flat()) expect(p.x >= area.minX + w / 4 - 1e-6 && p.x <= area.maxX - w / 4 + 1e-6).toBe(true);
  });

  it('colours the waves layers, and says when both are off', () => {
    const r = buildGenerate(area, gen({ cell: 'waves' }));
    expect(r.colors).toHaveLength(r.lines.length);
    expect(new Set(r.colors)).toEqual(new Set([base.invertedColor, base.ridgesColor]));
    expect(buildGenerate(area, gen({ cell: 'waves', inverted: false, ridges: false })).notes.join(' ')).toMatch(/Both layers are off/);
  });

  it('says how many cells are empty', () => {
    expect(buildGenerate(area, gen({ cell: 'flow', spacing: 50, cols: 20, rows: 20, gap: 2 })).notes.join(' ')).toMatch(/empty/);
  });

  it('survives saving and exporting', () => {
    const r = buildGenerate(area, gen({ cell: 'waves' }));
    const strokes = strokesFromLines(r.lines, r.colors, r.rowOf);
    const strip = (list: typeof strokes) => list.map(({ points, color, row }) => ({ points, color, row }));
    expect(strip(fromJSON(JSON.parse(JSON.stringify(toJSON(strokes, 400, 400)))))).toEqual(strip(strokes));
    expect(strip(fromSVG(toSVG(strokes, 400, 400)))).toEqual(strip(strokes));
  });

  it('clamps its settings and gets a new seed from Randomize', () => {
    const o = sanitizeGenerateOptions({ style: 'noisegrid', noisegrid: { cols: '0', rows: '99', gap: '-3', cell: 'nope', border: true, seed: '7' } });
    expect(o.noisegrid).toEqual({ ...DEFAULT_GENERATE_OPTIONS.noisegrid, cols: 1, rows: MAX_GRID, gap: 0, border: true, seed: 7 });
    const next = randomizeOptions(o, rng(3));
    expect(next.noisegrid).toEqual({ ...o.noisegrid, seed: next.noisegrid.seed });
    expect(next.noisegrid.seed).not.toBe(7);
  });
});
