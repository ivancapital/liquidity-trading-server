/**
 * Heatmap gradients reproduced from the Coinglass liquidation heatmap page.
 * Index 0 is the "no liquidity" base colour.
 */
export interface ColorScheme {
  id: 1 | 2;
  name: string;
  gradient: string[];
}

export const COLOR_SCHEMES: ColorScheme[] = [
  {
    id: 1,
    name: 'Purple to yellow',
    gradient: ['#46035c', '#297090', '#1fa084', '#49c161', '#f2e805'],
  },
  {
    id: 2,
    name: 'Purple to peach',
    gradient: [
      'rgb(25, 8, 49)',
      'rgb(47, 16, 85)',
      'rgb(76, 26, 105)',
      'rgb(119, 45, 109)',
      'rgb(159, 62, 113)',
      'rgb(189, 78, 113)',
      'rgb(206, 91, 108)',
      'rgb(225, 105, 104)',
      'rgb(234, 146, 127)',
      'rgb(241, 196, 160)',
      'rgb(250, 241, 190)',
    ],
  },
];

export const CANDLE_UP = '#0ecb81';
export const CANDLE_DOWN = '#f6465d';
export const NET_LONG = '#2ebd85';
/** Net short is drawn with the same colours as net long. */
export const NET_SHORT = NET_LONG;
export const SPOT_CVD = '#e6b23a';
/**
 * Order-book liquidity heatmap: the Coinglass *Liquidity Heatmap* page's dark-theme palette
 * ("Aurora"), as [colour, position %] stops. Its chart surface colour fills empty cells.
 */
export const BOOK_SURFACE = '#12151b';
export const BOOK_HEAT_STOPS: [string, number][] = [
  ['#121212', 0],
  ['#1f1037', 40],
  ['#453781', 50],
  ['#2d6583', 60],
  ['#4b9980', 70],
  ['#88cd66', 80],
  ['#e7f052', 90],
  ['#ffff00', 100],
];

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * The palette sampled at `size` evenly spaced points, interpolating linearly in RGB between the
 * positioned stops exactly as the Coinglass page builds its 256-entry lookup table. Passing the
 * samples as a visualMap colour list reproduces the stop positions, which ECharts' evenly spaced
 * gradient could not.
 */
export function bookPalette(size = 256): string[] {
  const rgb = BOOK_HEAT_STOPS.map(([c]) => hexToRgb(c));
  const at = BOOK_HEAT_STOPS.map(([, p]) => p);
  const out: string[] = [];
  for (let i = 0, k = 0; i < size; i++) {
    const pos = (i / (size - 1)) * 100;
    while (k < at.length - 2 && pos > at[k + 1]) k++;
    const r = Math.max(0, Math.min(1, (pos - at[k]) / (at[k + 1] - at[k] || 1)));
    const a = rgb[k];
    const b = rgb[k + 1];
    out.push(`rgb(${Math.round(a[0] + (b[0] - a[0]) * r)},${Math.round(a[1] + (b[1] - a[1]) * r)},${Math.round(a[2] + (b[2] - a[2]) * r)})`);
  }
  return out;
}

export const BOOK_GRADIENT = bookPalette();

export const UI = {
  text: '#d1d4dc',
  textMuted: '#8a8f98',
  grid: 'rgba(255,255,255,0.08)',
  axis: 'rgba(255,255,255,0.18)',
  tooltipBg: 'rgba(22, 26, 30, 0.96)',
  tooltipBorder: '#2b3139',
  pointer: 'rgba(255,255,255,0.45)',
};
