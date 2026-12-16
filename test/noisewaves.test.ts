import { describe, expect, it } from 'vitest';
import { buildGenerate, DEFAULT_GENERATE_OPTIONS, sanitizeGenerateOptions, type GenerateOptions } from '../src/generate';
import { drawableRect, insideRect, type Polyline } from '../src/geometry';
import { buildJob } from '../src/job';
import { newId, type Stroke } from '../src/drawing';
import { noiseField, noiseWaves, relief, rowGap, type NoiseWavesOptions } from '../src/noisewaves';
import { STORAGE_POINT_LIMIT } from '../src/photo';
import { DEFAULT_SETTINGS } from '../src/settings';

const box = { minX: 10, minY: 10, maxX: 190, maxY: 140 };
const base: NoiseWavesOptions = { ...DEFAULT_GENERATE_OPTIONS.noisewaves, rows: 40 };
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

  it('draws one line per row in each layer, across the full width', () => {
    for (const rows of [2, 7, 33]) {
      const w = noiseWaves(box, { ...base, rows });
      expect(w.inverted).toHaveLength(rows);
      expect(w.ridges).toHaveLength(rows);
      for (const l of [...w.inverted, ...w.ridges]) {
        const xs = l.map((p) => p.x).sort((a, b) => a - b);
        expect(xs[0]).toBeCloseTo(box.minX, 6);
        expect(xs[xs.length - 1]).toBeCloseTo(box.maxX, 6);
      }
    }
  });

  it('keeps every row within its relief and fine waves of its centre and inside the box', () => {
    const o = { ...base, amplitude: 2, ripple: 0.5 };
    const w = noiseWaves(box, o);
    const gap = rowGap(box.maxY - box.minY, o.rows, o.amplitude + o.ripple);
    expect(w.gap).toBeCloseTo(gap, 9);
    const swing = (o.amplitude + o.ripple) * gap;
    // Rows go top to bottom, one line each.
    for (const layer of [w.inverted, w.ridges]) {
      layer.forEach((l, i) => {
        const centre = box.minY + swing + i * gap;
        for (const y of ys(l)) expect(Math.abs(y - centre)).toBeLessThanOrEqual(swing + 1e-9);
      });
    }
    for (const l of [...w.inverted, ...w.ridges]) for (const p of l) expect(insideRect(p, box)).toBe(true);
    // The outer rows swing out to the edges: the box is filled top to bottom.
    const all = w.inverted.flatMap(ys);
    expect(Math.min(...all)).toBeLessThan(box.minY + swing * 0.5);
    expect(Math.max(...all)).toBeGreaterThan(box.maxY - swing * 0.5);
  });

  it('lifts each point by a sine of the noise there, not of the distance along the row', () => {
    const o = { ...base, ripple: 0 };
    const w = noiseWaves(box, o);
    const swing = o.amplitude * w.gap;
    const rowYs = w.inverted.map((_, i) => box.minY + swing + i * w.gap);
    const field = noiseField(box, o, rowYs);
    for (const [layer, inverted] of [[w.inverted, true], [w.ridges, false]] as const) {
      layer.forEach((l, i) => {
        for (const p of l) expect(p.y - rowYs[i]).toBeCloseTo(relief(field(p.x, rowYs[i]), inverted, o, swing), 9);
      });
    }
  });

  it('keeps neighbouring rows in step, so their crests line up into contours', () => {
    const o = { ...base, rows: 120, ripple: 0 };
    const w = noiseWaves(box, o);
    // Lift of each row above its centre, sampled at the same x on every row.
    const lift = (l: Polyline, i: number) => {
      const centre = box.minY + o.amplitude * w.gap + i * w.gap;
      const sorted = [...l].sort((a, b) => a.x - b.x);
      return Array.from({ length: 100 }, (_, k) => {
        const x = box.minX + ((box.maxX - box.minX) * (k + 0.5)) / 100;
        const j = sorted.findIndex((p) => p.x >= x);
        return sorted[j].y - centre;
      });
    };
    const lifts = w.inverted.map(lift);
    const corr = (a: number[], b: number[]) => {
      const dot = (p: number[], q: number[]) => p.reduce((s, v, k) => s + v * q[k], 0);
      return dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
    };
    let sum = 0;
    for (let i = 1; i < lifts.length; i++) sum += corr(lifts[i - 1], lifts[i]);
    expect(sum / (lifts.length - 1)).toBeGreaterThan(0.9);
  });

  it('turns the relief more often with more contours', () => {
    const crossings = (contours: number) => {
      const o = { ...base, contours, ripple: 0 };
      const w = noiseWaves(box, o);
      let n = 0;
      w.inverted.forEach((l, i) => {
        const centre = box.minY + o.amplitude * w.gap + i * w.gap;
        for (let k = 1; k < l.length; k++) if (Math.sign(l[k].y - centre) !== Math.sign(l[k - 1].y - centre)) n++;
      });
      return n;
    };
    expect(crossings(10)).toBeGreaterThan(crossings(3) * 2);
  });

  it('makes the inverted relief tallest in the hollows and the ridges relief tallest on the high ground', () => {
    const o = { ...base, contours: 7.5 };
    const amp = 1;
    const mean = (inverted: boolean, from: number, to: number) => {
      let s = 0;
      let n = 0;
      for (let v = from; v <= to; v += 0.001, n++) s += Math.abs(relief(v, inverted, o, amp));
      return s / n;
    };
    expect(mean(true, 0, 0.25)).toBeGreaterThan(mean(true, 0.75, 1) * 1.5);
    expect(mean(false, 0.75, 1)).toBeGreaterThan(mean(false, 0, 0.25) * 1.5);
    // Both layers keep some relief everywhere, so both cover the sheet.
    expect(mean(true, 0.75, 1)).toBeGreaterThan(0.2);
    expect(mean(false, 0, 0.25)).toBeGreaterThan(0.2);
  });

  it('shifts the ridges contours against the inverted ones by the ridges shift', () => {
    // Shift 0 lifts both layers the same way, a full band (1) the opposite way.
    for (let v = 0.01; v < 1; v += 0.01) {
      const inv = relief(v, true, { ...base, ridgeShift: 0 }, 1);
      const same = relief(v, false, { ...base, ridgeShift: 0 }, 1);
      const opposite = relief(v, false, { ...base, ridgeShift: 1 }, 1);
      if (Math.abs(inv) < 1e-6) continue;
      expect(Math.sign(same)).toBe(Math.sign(inv));
      expect(Math.sign(opposite)).toBe(-Math.sign(inv));
    }
  });

  it('adds fine waves that are smooth, with no jumps between neighbouring points', () => {
    const smooth = noiseWaves(box, { ...base, ripple: 0 });
    const o = { ...base, ripple: 0.5, freqMax: 10 };
    const w = noiseWaves(box, o);
    expect(w.inverted).not.toEqual(smooth.inverted);
    const amp = (o.amplitude + o.ripple) * w.gap;
    for (const l of [...w.inverted, ...w.ridges]) {
      for (let i = 1; i < l.length; i++) {
        expect(Math.abs(l[i].y - l[i - 1].y)).toBeLessThan(amp * 0.5);
        expect(Math.abs(l[i].x - l[i - 1].x)).toBeLessThanOrEqual(0.25 + 1e-9);
      }
    }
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
    expect(red).toBe(base.rows);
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
      noisewaves: { rows: '1', amplitude: '99', contours: -3, ripple: '9', octaves: '9', ridgeShift: '2', invertedColor: '#ABC', ridgesColor: 'red', inverted: false },
    });
    expect(o.style).toBe('noisewaves');
    expect(o.noisewaves).toMatchObject({ rows: 2, amplitude: 20, contours: 0, ripple: 5, octaves: 4, ridgeShift: 1, invertedColor: '#aabbcc', inverted: false });
    expect(o.noisewaves.ridgesColor).toBe(DEFAULT_GENERATE_OPTIONS.noisewaves.ridgesColor);
  });

  it('starts noise waves saved by the old look from the new defaults', () => {
    const old = { seed: 9, scale: 120, rows: 70, amplitude: 0.9, freqMin: 0.3, freqMax: 2.5, ridgeLevel: 0.5, invertedColor: '#000000' };
    expect(sanitizeGenerateOptions({ style: 'noisewaves', noisewaves: old }).noisewaves).toEqual(DEFAULT_GENERATE_OPTIONS.noisewaves);
  });

  it('keeps the default plottable on a 400 mm sheet', () => {
    const big = drawableRect(400, 400, 10);
    const r = buildGenerate(big, { ...DEFAULT_GENERATE_OPTIONS, style: 'noisewaves' });
    const points = r.lines.reduce((s, l) => s + l.length, 0);
    expect(points).toBeLessThan(STORAGE_POINT_LIMIT);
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
