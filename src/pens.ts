// Pen colours. A stroke may carry a colour (#rrggbb); strokes without one are
// drawn with the default black pen. The plotter holds one pen, so a drawing in
// several colours is plotted one pen at a time: pick a colour, send, swap the
// pen, pick the next.

/** The pen of a stroke that has no colour. */
export const DEFAULT_PEN = '#000000';

/** `#rgb` or `#rrggbb`, any case, as lowercase `#rrggbb`; undefined for anything else. */
export function normalizeColor(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return undefined;
}

export const penOf = (s: { color?: string }): string => s.color ?? DEFAULT_PEN;

export interface PenUse {
  color: string;
  strokes: number;
}

/** The distinct pens a drawing uses, in order of first use. */
export function listPens(strokes: readonly { color?: string }[]): PenUse[] {
  const out = new Map<string, PenUse>();
  for (const s of strokes) {
    const c = penOf(s);
    const use = out.get(c);
    if (use) use.strokes++;
    else out.set(c, { color: c, strokes: 1 });
  }
  return [...out.values()];
}

/** Strokes drawn with `pen`, or all of them when `pen` is undefined. */
export function strokesForPen<T extends { color?: string }>(strokes: readonly T[], pen: string | undefined): T[] {
  return pen === undefined ? [...strokes] : strokes.filter((s) => penOf(s) === pen);
}

const NAMED: Array<[string, number, number, number]> = [
  ['black', 0, 0, 0],
  ['grey', 128, 128, 128],
  ['white', 255, 255, 255],
  ['red', 220, 38, 38],
  ['orange', 234, 120, 20],
  ['yellow', 234, 200, 20],
  ['green', 22, 150, 60],
  ['teal', 20, 150, 150],
  ['blue', 30, 80, 220],
  ['navy', 20, 30, 110],
  ['purple', 130, 50, 200],
  ['pink', 230, 80, 160],
  ['brown', 130, 80, 40],
];

/** A plain name for a colour ("blue"), the nearest of a short list. */
export function colorName(hex: string): string {
  const c = normalizeColor(hex) ?? DEFAULT_PEN;
  const r = parseInt(c.slice(1, 3), 16);
  const g = parseInt(c.slice(3, 5), 16);
  const b = parseInt(c.slice(5, 7), 16);
  let best = NAMED[0][0];
  let bestD = Infinity;
  for (const [name, nr, ng, nb] of NAMED) {
    // Weighted RGB distance; close enough to perceived difference for naming.
    const d = 2 * (r - nr) ** 2 + 4 * (g - ng) ** 2 + 3 * (b - nb) ** 2;
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}

/** Relative lightness 0..1 of a colour (Rec. 709 weights, no gamma). */
export function colorLightness(hex: string): number {
  const c = normalizeColor(hex) ?? DEFAULT_PEN;
  const v = (k: number) => parseInt(c.slice(k, k + 2), 16) / 255;
  return 0.2126 * v(1) + 0.7152 * v(3) + 0.0722 * v(5);
}

/** Inks this light barely show on white paper (white, cream, pale yellow). */
export const isLightInk = (hex: string): boolean => colorLightness(hex) > 0.75;

/** "blue #1d4ed8", for menus, file names and G-code comments. */
export const penLabel = (hex: string): string => `${colorName(hex)} ${hex}`;
