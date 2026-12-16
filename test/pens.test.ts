import { describe, expect, it } from 'vitest';
import { colorName, DEFAULT_PEN, listPens, normalizeColor, penLabel, penOf, strokesForPen } from '../src/pens';

describe('pens', () => {
  it('normalizes hex colours and rejects anything else', () => {
    expect(normalizeColor('#1D4ED8')).toBe('#1d4ed8');
    expect(normalizeColor(' #f00 ')).toBe('#ff0000');
    for (const bad of ['red', '#12345', '1d4ed8', 'rgb(0,0,0)', 3, null, undefined]) expect(normalizeColor(bad)).toBeUndefined();
  });

  it('lists the pens in order of first use, uncoloured strokes as the default pen', () => {
    const strokes = [{ color: '#dc2626' }, {}, { color: '#dc2626' }, { color: '#1d4ed8' }];
    expect(listPens(strokes)).toEqual([
      { color: '#dc2626', strokes: 2 },
      { color: DEFAULT_PEN, strokes: 1 },
      { color: '#1d4ed8', strokes: 1 },
    ]);
    expect(listPens([])).toEqual([]);
    expect(penOf({})).toBe(DEFAULT_PEN);
  });

  it('picks the strokes of one pen, or all of them', () => {
    const strokes = [{ id: 1, color: '#dc2626' }, { id: 2 }, { id: 3, color: '#1d4ed8' }];
    expect(strokesForPen(strokes, '#dc2626').map((s) => s.id)).toEqual([1]);
    expect(strokesForPen(strokes, DEFAULT_PEN).map((s) => s.id)).toEqual([2]);
    expect(strokesForPen(strokes, undefined).map((s) => s.id)).toEqual([1, 2, 3]);
    expect(strokesForPen(strokes, '#00ff00')).toEqual([]);
  });

  it('names colours plainly', () => {
    expect(colorName('#1d4ed8')).toBe('blue');
    expect(colorName('#dc2626')).toBe('red');
    expect(colorName('#000000')).toBe('black');
    expect(colorName('#16a34a')).toBe('green');
    expect(penLabel('#1d4ed8')).toBe('blue #1d4ed8');
  });
});
