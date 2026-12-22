/**
 * Snapshot line payload formats.
 *
 * Format 1 (liquidity-quote-server, 2026-08 … 2026-11): the field between the pipes is plain JSON
 *   {"liq":[[barsBack,yIdx,usdM],...],"y":[...],"ob":[[ts,[[price,size],...]]],"netP":[..],...}
 *   ~36 KB per 30-column snapshot, ~170 KB at 200 columns.
 *
 * Format 2 (newer saver, `npm run convert-info`): the field starts with 'z' followed by base64(deflate(compact JSON)):
 *   {"v":2,"yg":[first,step,count],"l":[[v0,v1,...],...],"ob":[[ts,firstPrice,step,[sizes...]]],"netP":[..],"aggSpot":[..],"tz":0}
 *   - yg : the uniform price grid as first/step/count (`y` with the full list when not uniform)
 *   - l  : one dense array per column (index = barsBack), liquidation per level in 0.1 USD M as integers
 *   - ob : each book column as first price / step / dense sizes (legacy [ts, levels] when not uniform)
 *   ~1.7 KB per 30-column snapshot, ~3 KB at 200 columns (20–60x smaller), still one line per bar.
 *
 * `decodeInfo` returns the same RawInfo for both, so every reader is format-agnostic.
 */
import zlib from 'node:zlib';
import type { RawInfo } from './infoStore.js';

const MARKER = 'z';
const EPS = 1e-6;

type DenseBook = [number, number, number, number[]];
type LegacyBook = RawInfo['ob'][number];

interface CompactInfo {
  v: 2;
  /** Uniform price grid as [first, step, count] ... */
  yg?: [number, number, number];
  /** ... or the full level list when the grid is not uniform. */
  y?: number[];
  l: number[][];
  ob: (DenseBook | LegacyBook)[];
  netP: [number, number];
  aggSpot?: [number, number];
  tz?: number;
}

/** [first, step, count] when every value sits on a uniform grid, else null. */
function uniformGrid(values: number[]): [number, number, number] | null {
  if (values.length < 2) return null;
  const step = values[1] - values[0];
  if (!(step > 0)) return null;
  for (let i = 0; i < values.length; i++) {
    if (Math.abs(values[i] - (values[0] + i * step)) > EPS) return null;
  }
  return [values[0], step, values.length];
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function expandGrid(first: number, step: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => round6(first + i * step));
}

function encodeBook(col: LegacyBook): DenseBook | LegacyBook {
  const [ts, levels] = col;
  if (!Array.isArray(levels) || levels.length < 2) return col;
  const prices = levels.map((l) => Number(l[0]));
  let step = Infinity;
  for (let i = 1; i < prices.length; i++) {
    const d = prices[i] - prices[i - 1];
    if (d > 0 && d < step) step = d;
  }
  if (!Number.isFinite(step) || step <= 0) return col;
  const first = prices[0];
  const idx = prices.map((p) => (p - first) / step);
  if (idx.some((i) => i < 0 || Math.abs(i - Math.round(i)) > EPS)) return col;
  const count = Math.round(idx[idx.length - 1]) + 1;
  if (count > 50_000) return col;
  // A bid and an ask can rest at the same price; keep such columns verbatim so nothing is merged.
  if (new Set(idx.map((i) => Math.round(i))).size !== idx.length) return col;
  const sizes = new Array<number>(count).fill(0);
  levels.forEach((l, i) => (sizes[Math.round(idx[i])] = Number(l[1])));
  return [ts, first, step, sizes];
}

function decodeBook(col: DenseBook | LegacyBook): LegacyBook {
  if (col.length === 4) {
    const [ts, first, step, sizes] = col as DenseBook;
    const levels: [number, number][] = [];
    sizes.forEach((q, i) => {
      if (q) levels.push([round6(first + i * step), q]);
    });
    return [ts, levels];
  }
  return col as LegacyBook;
}

/** Encode a snapshot payload as the compact format-2 field (marker + base64 deflate). */
export function encodeInfo(raw: RawInfo): string {
  const y = raw.y.map(Number);
  const grid = uniformGrid(y);
  let cols = 0;
  for (const [bb] of raw.liq) if (bb + 1 > cols) cols = bb + 1;
  const l = Array.from({ length: cols }, () => new Array<number>(y.length).fill(0));
  for (const [bb, yi, v] of raw.liq) {
    if (bb >= 0 && yi >= 0 && yi < y.length && v > 0) l[bb][yi] += Math.round(v * 10);
  }
  const compact: CompactInfo = {
    v: 2,
    ...(grid ? { yg: grid } : { y }),
    l,
    ob: (raw.ob ?? []).map(encodeBook),
    netP: raw.netP,
    ...(raw.aggSpot ? { aggSpot: raw.aggSpot } : {}),
    ...(raw.tz !== undefined ? { tz: raw.tz } : {}),
  };
  return MARKER + zlib.deflateSync(Buffer.from(JSON.stringify(compact), 'utf8'), { level: 9 }).toString('base64');
}

export const isCompactInfo = (field: string) => field.startsWith(MARKER);

/** Parse the payload field of a snapshot line, whichever format it is in. */
export function decodeInfo(field: string): RawInfo {
  if (!isCompactInfo(field)) return JSON.parse(field) as RawInfo;
  const c = JSON.parse(zlib.inflateSync(Buffer.from(field.slice(1), 'base64')).toString('utf8')) as CompactInfo;
  const y = c.yg ? expandGrid(c.yg[0], c.yg[1], c.yg[2]) : (c.y ?? []);
  // The cell list and the order book are the expensive parts and many readers need only one of them, or
  // neither (the backtester reads the dense columns, see `denseColumns`): both are built on first use.
  const raw = {} as RawInfo;
  lazy(raw, 'liq', () => {
    const liq: [number, number, number][] = [];
    c.l.forEach((col, bb) => {
      col.forEach((v, yi) => {
        if (v) liq.push([bb, yi, v / 10]);
      });
    });
    return liq;
  });
  raw.y = y;
  lazy(raw, 'ob', () => c.ob.map(decodeBook));
  raw.netP = c.netP;
  if (c.aggSpot) raw.aggSpot = c.aggSpot;
  if (c.tz !== undefined) raw.tz = c.tz;
  dense.set(raw, c.l);
  bookTimes.set(raw, c.ob[0]?.[0]);
  return raw;
}

/** Defines `key` as a value that is built by `build` the first time it is read. */
function lazy<K extends keyof RawInfo>(raw: RawInfo, key: K, build: () => RawInfo[K]): void {
  Object.defineProperty(raw, key, {
    enumerable: true,
    configurable: true,
    get() {
      const value = build();
      Object.defineProperty(raw, key, { value, enumerable: true, configurable: true, writable: true });
      return value;
    },
  });
}

const dense = new WeakMap<RawInfo, number[][]>();

/**
 * The heatmap of a format 2 snapshot as it is stored: one array per column (index = bars back) with the
 * liquidation leverage of every price level in 0.1 USD M. Undefined for a format 1 snapshot, whose
 * cells are in `liq`. Reading this does not build `liq`.
 */
export const denseColumns = (raw: RawInfo): number[][] | undefined => dense.get(raw);

const bookTimes = new WeakMap<RawInfo, number | undefined>();

/** Timestamp (epoch seconds) of the snapshot's first order book column, read without building `ob`. */
export const bookTime = (raw: RawInfo): number | undefined => (bookTimes.has(raw) ? bookTimes.get(raw) : raw.ob?.[0]?.[0]);
