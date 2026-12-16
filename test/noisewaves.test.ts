import { describe, expect, it } from 'vitest';
import { buildGenerate, DEFAULT_GENERATE_OPTIONS, sanitizeGenerateOptions, type GenerateOptions } from '../src/generate';
import { drawableRect, insideRect, type Polyline } from '../src/geometry';
import { buildJob } from '../src/job';
import { newId, type Stroke } from '../src/drawing';
import { noiseField, noiseWaves, rowGap, type NoiseWavesOptions } from '../src/noisewaves';
import { DEFAULT_SETTINGS } from '../src/settings';

const box = { minX: 10, minY: 10, maxX: 190, maxY: 140 };
const base: NoiseWavesOptions = { ...DEFAULT_GENERATE_OPTIONS.noisewaves, rows: 20 };
const area = drawableRect(200, 150, 10);
const gen = (nw: Partial<NoiseWavesOptions> = {}): GenerateOptions => ({
  ...DEFAULT_GENERATE_OPTIONS,
  style: 'noisewaves',
  noisewaves: { ...base, ...nw },
});

const ys = (l: Polyline) => l.map((p) => p.y);

describe('noiseWaves', () => {
  it('is the same drawing for the same seed and a different one for another seed', () => {
    const a = noiseWaves(box, base);
    expect(noiseWaves(box, base)).toEqual(a);
    expect(noiseWaves(box, { ...base, seed: 2 })).not.toEqual(a);
  });

  it('draws one inverted line per row, across the full width', () => {
    for (const rows of [2, 7, 33]) {
      const w = noiseWaves(box, { ...base, rows });
      expect(w.inverted).toHaveLength(rows);
      for (const l of w.inverted) {
        const xs = l.map((p) => p.x).sort((a, b) => a - b);
        expect(xs[0]).toBeCloseTo(box.minX, 6);
        expect(xs[xs.length - 1]).toBeCloseTo(box.maxX, 6);
      }
    }
  });

  it('keeps every wave within its amplitude of its row and inside the box', () => {
    const o = { ...base, amplitude: 2 };
    const w = noiseWaves(box, o);
    const gap = rowGap(box.maxY - box.minY, o.rows, o.amplitude);
    expect(w.gap).toBeCloseTo(gap, 9);
    const amp = o.amplitude * gap;
    // Rows go top to bottom, one line each.
    w.inverted.forEach((l, i) => {
      const centre = box.minY + amp + i * gap;
      for (const y of ys(l)) expect(Math.abs(y - centre)).toBeLessThanOrEqual(amp + 1e-9);
    });
    for (const l of [...w.inverted, ...w.ridges]) for (const p of l) expect(insideRect(p, box)).toBe(true);
    // The outer waves reach the edges: the box is filled top to bottom.
    const all = w.inverted.flatMap(ys);
    expect(Math.min(...all)).toBeLessThan(box.minY + amp * 0.5);
    expect(Math.max(...all)).toBeGreaterThan(box.maxY - amp * 0.5);
  });

  it('bends smoothly: no jumps between neighbouring points', () => {
    const o = { ...base, freqMax: 5 };
    const w = noiseWaves(box, o);
    const amp = o.amplitude * w.gap;
    for (const l of [...w.inverted, ...w.ridges]) {
      for (let i = 1; i < l.length; i++) {
        // At 16 samples per wave a sine moves at most amp·2π/16 per step, plus a little for the changing amplitude.
        expect(Math.abs(l[i].y - l[i - 1].y)).toBeLessThan(amp * 0.5);
        expect(Math.abs(l[i].x - l[i - 1].x)).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });

  it('draws the ridges only where the noise is above the level', () => {
    const rows = 20;
    const amp = base.amplitude * rowGap(box.maxY - box.minY, rows, base.amplitude);
    const rowYs = Array.from({ length: rows }, (_, i) => box.minY + amp + i * rowGap(box.maxY - box.minY, rows, base.amplitude));
    const field = noiseField(box, base, rowYs);
    const w = noiseWaves(box, { ...base, ridgeLevel: 0.6 });
    expect(w.ridges.length).toBeGreaterThan(0);
    for (const l of w.ridges) {
      // Each piece sits on a row; find it from the piece's mean height.
      const mean = ys(l).reduce((s, y) => s + y, 0) / l.length;
      const row = rowYs.reduce((best, y) => (Math.abs(y - mean) < Math.abs(best - mean) ? y : best));
      for (const p of l) expect(field(p.x, row)).toBeGreaterThan(0.6);
    }
    // A higher level leaves less red.
    const len = (ls: Polyline[]) => ls.reduce((s, l) => s + l.length, 0);
    expect(len(noiseWaves(box, { ...base, ridgeLevel: 0.85 }).ridges)).toBeLessThan(len(w.ridges));
  });

  it('leaves a layer out when it is off', () => {
    expect(noiseWaves(box, { ...base, inverted: false }).inverted).toEqual([]);
    expect(noiseWaves(box, { ...base, ridges: false }).ridges).toEqual([]);
  });

  it('scales the noise to 0..1 over the area', () => {
    const rowYs = [20, 60, 100, 130];
    const f = noiseField(box, base, rowYs);
    let lo = Infinity;
    let hi = -Infinity;
    for (const y of rowYs) {
      for (let x = box.minX; x <= box.maxX; x += 0.5) {
        lo = Math.min(lo, f(x, y));
        hi = Math.max(hi, f(x, y));
      }
    }
    expect(lo).toBeLessThan(0.02);
    expect(hi).toBeGreaterThan(0.98);
  });
});

describe('noise waves in Generate', () => {
  it('stays inside the margin, repeats for a seed and colours each layer', () => {
    const o = gen();
    const r = buildGenerate(area, o);
    expect(buildGenerate(area, o)).toEqual(r);
    expect(r.colors).toHaveLength(r.lines.length);
    for (const l of r.lines) for (const p of l) expect(insideRect(p, area)).toBe(true);
    const blue = r.colors!.filter((c) => c === base.invertedColor).length;
    const red = r.colors!.filter((c) => c === base.ridgesColor).length;
    expect(blue).toBe(base.rows);
    expect(red).toBeGreaterThan(0);
    expect(blue + red).toBe(r.lines.length);
    // The inverted layer comes first, so it is drawn first and sits under the ridges.
    expect(r.colors!.slice(0, blue).every((c) => c === base.invertedColor)).toBe(true);
  });

  it('uses the chosen colours and says when both layers are off', () => {
    const r = buildGenerate(area, gen({ invertedColor: '#000000', ridgesColor: '#00aa00' }));
    expect(new Set(r.colors)).toEqual(new Set(['#000000', '#00aa00']));
    const off = buildGenerate(area, gen({ inverted: false, ridges: false }));
    expect(off.lines).toEqual([]);
    expect(off.notes.join(' ')).toMatch(/Both layers are off/);
  });

  it('sanitizes the options', () => {
    const o = sanitizeGenerateOptions({
      style: 'noisewaves',
      noisewaves: { rows: '1', amplitude: '99', octaves: '9', ridgeLevel: '2', invertedColor: '#ABC', ridgesColor: 'red', inverted: false },
    });
    expect(o.style).toBe('noisewaves');
    expect(o.noisewaves).toMatchObject({ rows: 2, amplitude: 10, octaves: 4, ridgeLevel: 0.95, invertedColor: '#aabbcc', inverted: false });
    expect(o.noisewaves.ridgesColor).toBe(DEFAULT_GENERATE_OPTIONS.noisewaves.ridgesColor);
  });

  it('plots one colour at a time inside the margin', () => {
    const r = buildGenerate(area, gen());
    const strokes: Stroke[] = r.lines.map((points, i) => ({ id: newId(), kind: 'freehand', points, color: r.colors![i] }));
    const settings = { ...DEFAULT_SETTINGS, paperWidth: 200, paperHeight: 150, margin: 10 };
    const all = buildJob(strokes, settings);
    const blue = buildJob(strokes, settings, base.invertedColor);
    const red = buildJob(strokes, settings, base.ridgesColor);
    for (const j of [all, blue, red]) expect(j.bounds.ok).toBe(true);
    expect(blue.plan.inputCount).toBe(base.rows);
    expect(blue.plan.inputCount + red.plan.inputCount).toBe(all.plan.inputCount);
  });
});
