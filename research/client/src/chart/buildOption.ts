import type { CandlestickSeriesOption, EChartsOption } from 'echarts';
import type { Trade } from '../../../shared/backtest';
import type { BookHeatmap, Ohlc } from '../../../shared/types';
import { formatClock, formatCompact, formatDateTime, formatMillions, formatPrice, formatSigned, type TimeZoneMode } from '../format';
import { BOOK_GRADIENT, BOOK_SURFACE, CANDLE_DOWN, CANDLE_UP, COLOR_SCHEMES, NET_LONG, NET_SHORT, SPOT_CVD, UI } from './colors';
import { slotIndexFor, type ChartData } from './data';

/** Visible price span: 'full' = every heatmap level, otherwise +-percent around the last close. */
export type PriceRange = 'full' | 3 | 2 | 1 | 0.5;
export const PRICE_RANGES: PriceRange[] = ['full', 3, 2, 1, 0.5];

export interface ChartSettings {
  colorScheme: 1 | 2;
  /** Fraction of the window's max cell that saturates the colour scale (Coinglass "maxBase"). */
  threshold: number;
  tz: TimeZoneMode;
  showNetPositions: boolean;
  /** Order-book liquidity heatmap pane (fetched separately, only while on). */
  showOrderBook: boolean;
  /** Colour range of the order-book pane as fractions of the window's largest bin (dragged on its colour bar). */
  bookRange: [number, number];
  priceRange: PriceRange;
}

const HEAT_SERIES = 'Liquidation leverage';
const CANDLE_SERIES = 'Price';
const NET_LONG_SERIES = 'Net long (cumulative)';
const NET_SHORT_SERIES = 'Net short (cumulative)';
const SPOT_CVD_SERIES = 'Spot CVD, 8 exchanges (cumulative)';
const BOOK_SERIES = 'Order book liquidity';
const BOOK_PRICE_SERIES = 'Price (order book pane)';

type MarkPointItem = NonNullable<NonNullable<CandlestickSeriesOption['markPoint']>['data']>[number];
type MarkLineData = NonNullable<NonNullable<CandlestickSeriesOption['markLine']>['data']>;

// Vertical layout (pixels). The heatmap pane takes whatever the chart box leaves after the fixed parts.
const TOP_PAD = 56;
const BOTTOM_PAD = 34;
const NET_PANE_HEIGHT = 92;
const NET_PANE_GAP = 22;
/** Minimum height of the liquidation heatmap pane; the chart box grows to guarantee it. */
export const HEAT_MIN_HEIGHT = 600;

const BOOK_PANE_HEIGHT = 450;
/** `id` of the order-book colour bar; its drag events carry it as `visualMapId`. */
export const BOOK_VISUAL_MAP_ID = 'book';
/** Default colour range of the order-book pane, fractions of the span's largest bin (Coinglass: handles at 0 and 50 %). */
export const DEFAULT_BOOK_RANGE: [number, number] = [0, 0.5];
/**
 * Colours for cells outside the handles. ECharts maps out-of-range values over the whole
 * [min, max] scale, so the list is darkest up to the low handle and brightest from the high
 * handle on (positions as fractions of the scale), which gives every such cell the end colour.
 */
function bookOutOfRange(lo: number, hi: number): string[] {
  const n = 256;
  const darkest = BOOK_GRADIENT[0];
  const brightest = BOOK_GRADIENT[BOOK_GRADIENT.length - 1];
  return Array.from({ length: n }, (_, i) => (i / (n - 1) < (lo + hi) / 2 ? darkest : brightest));
}

/** Gap under every lower pane (exported so the chart host can measure the lower block from the grids). */
export const PANE_GAP = NET_PANE_GAP;

type LowerPaneKind = 'book' | 'netLong' | 'netShort' | 'spot';
interface LowerPane {
  kind: LowerPaneKind;
  height: number;
}

/** Panes drawn under the main heatmap, top to bottom: net long, net short, spot CVD, order book. */
export function lowerPanes(s: Pick<ChartSettings, 'showNetPositions' | 'showOrderBook'>, d: Pick<ChartData, 'hasSpotFlow' | 'book'> | null): LowerPane[] {
  const panes: LowerPane[] = [];
  if (s.showNetPositions) {
    panes.push({ kind: 'netLong', height: NET_PANE_HEIGHT }, { kind: 'netShort', height: NET_PANE_HEIGHT });
    if (d?.hasSpotFlow) panes.push({ kind: 'spot', height: NET_PANE_HEIGHT });
  }
  if (s.showOrderBook && d?.book) panes.push({ kind: 'book', height: BOOK_PANE_HEIGHT });
  return panes;
}

/** Pixels taken by the lower panes (each pane plus its gap). */
export function lowerPanesTotal(panes: { height: number }[]): number {
  return panes.reduce((sum, p) => sum + p.height + PANE_GAP, 0);
}

/** Chart box height needed so that the heatmap pane is at least HEAT_MIN_HEIGHT tall. */
export function chartMinHeight(lowerTotal: number): number {
  return TOP_PAD + HEAT_MIN_HEIGHT + lowerTotal + BOTTOM_PAD;
}

/** Height of the heatmap pane for a given chart box height. */
export function heatPaneHeight(chartHeight: number, lowerTotal: number): number {
  return Math.max(0, chartHeight - TOP_PAD - BOTTOM_PAD - lowerTotal);
}

/** Pick the contiguous run of heatmap levels to display for the chosen price range. */
function visibleLevelRange(d: ChartData, range: PriceRange, trade: Trade | null): [number, number] {
  const levels = d.priceLevels;
  const last = levels.length - 1;
  if (range === 'full' || levels.length < 8) return [0, last];

  const candles = d.candles.filter((c): c is NonNullable<typeof c> => c != null);
  const center = d.lastClose ?? (levels[0] + levels[last]) / 2;
  let lo = center * (1 - range / 100);
  let hi = center * (1 + range / 100);
  // Never clip the candles themselves, nor a highlighted trade's levels.
  for (const c of candles) {
    if (c.low < lo) lo = c.low;
    if (c.high > hi) hi = c.high;
  }
  if (trade) {
    for (const v of [trade.entryPrice, trade.exitPrice]) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  let start = levels.findIndex((p) => p >= lo);
  if (start < 0) start = last;
  let end = last;
  for (let i = last; i >= 0; i--) {
    if (levels[i] <= hi) {
      end = i;
      break;
    }
  }
  start = Math.max(0, start - 1);
  end = Math.min(last, end + 1);
  while (end - start < 6 && (start > 0 || end < last)) {
    if (start > 0) start--;
    if (end < last) end++;
  }
  return [start, end];
}

export function buildOption(d: ChartData, s: ChartSettings, trade: Trade | null = null, allTrades: Trade[] = []): EChartsOption {
  const scheme = COLOR_SCHEMES.find((c) => c.id === s.colorScheme) ?? COLOR_SCHEMES[0];
  const n = d.slots.length;
  const step = d.step;

  const overlaps = (t: Trade) => t.entryTs <= d.endTs && t.exitTs >= d.startTs;
  const tradeVisible = trade && overlaps(trade) ? trade : null;
  const otherTrades = allTrades.filter((t) => t.id !== trade?.id && overlaps(t));

  const [yStart, yEnd] = visibleLevelRange(d, s.priceRange, tradeVisible);
  const levels = d.priceLevels.slice(yStart, yEnd + 1);

  // Only non-empty cells are sent; the grid background paints the base colour.
  const cells: number[][] = [];
  for (const [x, y, v] of d.liq) {
    if (y >= yStart && y <= yEnd && v > 0) cells.push([x, y - yStart, v]);
  }

  const spanMs = d.endTs - d.startTs;
  const withDate = spanMs > 36 * 3_600_000;
  const xLabels = d.slots.map((slot) => (withDate ? formatDateTime(slot.timestamp, s.tz).slice(5) : formatClock(slot.timestamp, s.tz)));
  const labelInterval = Math.max(0, Math.ceil(n / 12) - 1);
  const candles = d.candles.map((c) => (c ? [c.open, c.close, c.low, c.high] : ['-', '-', '-', '-']));
  const toCandle = (o: Ohlc | null) => (o ? [o[0], o[3], o[2], o[1]] : ['-', '-', '-', '-']);
  const netLong = d.netLongCum.map(toCandle);
  const netShort = d.netShortCum.map(toCandle);
  const spotCvd = d.spotCvdCum.map(toCandle);

  const heatMax = Math.max(d.liqMax * s.threshold, 0.1);
  const panes = lowerPanes(s, d);
  const netPane = panes.some((p) => p.kind === 'netLong');
  const spotPane = panes.some((p) => p.kind === 'spot');
  const book: BookHeatmap | null = panes.some((p) => p.kind === 'book') ? d.book : null;
  const bookLevels = book?.priceLevels ?? [];
  const bookStep = book?.binSize ?? 1;
  const bookMax = Math.max(book?.max ?? 0, 0.01);
  const bookRange: [number, number] = [
    bookMax * Math.min(s.bookRange[0], s.bookRange[1]),
    bookMax * Math.max(s.bookRange[0], s.bookRange[1]),
  ];

  // Layout (pixels from the top/bottom of the canvas).
  const topPad = TOP_PAD;
  const bottomPad = BOTTOM_PAD;
  const leftPad = 68;
  const rightPad = 84;
  const panesTotal = lowerPanesTotal(panes);

  const grids: EChartsOption['grid'] = [
    { left: leftPad, right: rightPad, top: topPad, bottom: bottomPad + panesTotal, show: true, backgroundColor: scheme.gradient[0], borderWidth: 0 },
  ];
  // Lower pane k (top to bottom) uses grid and x-axis index k + 1; its bottom is the sum of the panes below it.
  const paneBottom: number[] = [];
  let below = bottomPad;
  for (let k = panes.length - 1; k >= 0; k--) {
    paneBottom[k] = below;
    below += panes[k].height + PANE_GAP;
  }
  panes.forEach((p, k) => {
    grids.push({ left: leftPad, right: rightPad, height: p.height, bottom: paneBottom[k], ...(p.kind === 'book' ? { show: true, backgroundColor: BOOK_SURFACE, borderWidth: 0 } : {}) });
  });
  const gridOf = (kind: LowerPaneKind) => panes.findIndex((p) => p.kind === kind) + 1;

  const xAxisFor = (gridIndex: number, showLabels: boolean) => ({
    type: 'category' as const,
    gridIndex,
    data: xLabels,
    boundaryGap: true,
    axisLine: { lineStyle: { color: UI.axis } },
    axisTick: { show: false },
    axisPointer: { show: true, type: 'line' as const, lineStyle: { color: UI.pointer, type: 'dashed' as const }, label: { show: false } },
    splitLine: { show: false },
    axisLabel: { show: showLabels, color: UI.textMuted, fontSize: 11, interval: labelInterval },
  });
  const lowerXAxes = panes.map((_, k) => xAxisFor(k + 1, k === panes.length - 1));

  /** Price scale shared visually with a heatmap grid: row i spans [level_i - step/2, level_i + step/2]. */
  const priceAxis = (gridIndex: number, lv: number[], st: number) => ({
    type: 'value' as const,
    gridIndex,
    position: 'right' as const,
    min: lv[0] - st / 2,
    max: lv[lv.length - 1] + st / 2,
    scale: true,
    splitNumber: gridIndex === 0 ? 8 : 4,
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: true, lineStyle: { color: UI.grid } },
    axisLabel: { color: UI.textMuted, fontSize: 11, showMinLabel: false, showMaxLabel: false, formatter: (v: number) => formatPrice(v, 0) },
    axisPointer: {
      show: true,
      type: 'line' as const,
      lineStyle: { color: UI.pointer, type: 'dashed' as const },
      label: { show: true, backgroundColor: '#2b3139', color: UI.text, formatter: (p: { value: unknown }) => formatPrice(Number(p.value), 0) },
    },
  });

  const netAxis = (gridIndex: number, name: string) => ({
    type: 'value' as const,
    gridIndex,
    position: 'right' as const,
    scale: true,
    splitNumber: 2,
    name,
    nameLocation: 'end' as const,
    nameGap: 6,
    nameTextStyle: { color: UI.textMuted, fontSize: 10, align: 'right' as const, padding: [0, 0, 0, 0] },
    axisLine: { show: false },
    axisTick: { show: false },
    splitLine: { show: true, lineStyle: { color: UI.grid } },
    axisLabel: { color: UI.textMuted, fontSize: 10, formatter: (v: number) => formatCompact(v) },
  });

  const slotTitle = (idx: number) => {
    const slot = d.slots[idx];
    if (!slot) return '';
    if (d.bucketMs <= 5 * 60_000) return formatDateTime(slot.timestamp, s.tz);
    return `${formatDateTime(slot.timestamp, s.tz)} → ${formatClock(slot.timestamp + d.bucketMs, s.tz)}`;
  };

  // y axes: main heatmap rows (0) and price (1), then per lower pane (the book pane takes two).
  const yAxes: Exclude<NonNullable<EChartsOption['yAxis']>, unknown[]>[] = [
    { type: 'category', gridIndex: 0, data: levels.map((_, i) => String(i)), show: false },
    priceAxis(0, levels, step),
  ];
  const yIndex: Partial<Record<LowerPaneKind, number>> = {};
  for (const p of panes) {
    const g = gridOf(p.kind);
    yIndex[p.kind] = yAxes.length;
    if (p.kind === 'book') {
      yAxes.push({ type: 'category', gridIndex: g, data: bookLevels.map((_, i) => String(i)), show: false }, priceAxis(g, bookLevels, bookStep));
    } else {
      yAxes.push(netAxis(g, p.kind === 'netLong' ? 'Net long' : p.kind === 'netShort' ? 'Net short' : 'Spot CVD (BTC)'));
    }
  }
  const barWidth = n > 120 ? '70%' : '58%';

  const option: EChartsOption = {
    backgroundColor: 'transparent',
    animation: false,
    textStyle: { color: UI.text, fontFamily: 'Inter, "Segoe UI", system-ui, sans-serif' },
    legend: {
      top: 10,
      left: leftPad,
      itemWidth: 14,
      itemHeight: 10,
      textStyle: { color: UI.text, fontSize: 12 },
      inactiveColor: '#4b5059',
      data: [
        { name: HEAT_SERIES, icon: 'roundRect', itemStyle: { color: scheme.gradient[Math.floor(scheme.gradient.length * 0.6)] } },
        { name: CANDLE_SERIES, icon: 'roundRect', itemStyle: { color: CANDLE_UP, borderWidth: 0 } },
        ...(netPane
          ? [
              { name: NET_LONG_SERIES, icon: 'roundRect', itemStyle: { color: NET_LONG } },
              { name: NET_SHORT_SERIES, icon: 'roundRect', itemStyle: { color: NET_SHORT } },
            ]
          : []),
        ...(spotPane ? [{ name: SPOT_CVD_SERIES, icon: 'roundRect', itemStyle: { color: SPOT_CVD } }] : []),
        ...(book ? [{ name: BOOK_SERIES, icon: 'roundRect', itemStyle: { color: BOOK_GRADIENT[200] } }] : []),
      ],
    },
    grid: grids,
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: UI.tooltipBg,
      borderColor: UI.tooltipBorder,
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: UI.text, fontSize: 12 },
      extraCssText: 'box-shadow: 0 6px 24px rgba(0,0,0,0.45); border-radius: 6px;',
      formatter: (raw) => {
        const p = Array.isArray(raw) ? raw[0] : raw;
        const idx = p.dataIndex ?? 0;
        if (p.seriesName === BOOK_SERIES) {
          const [x, y, v] = p.value as number[];
          return tip(slotTitle(x), [
            ['Price bin', `${formatPrice(bookLevels[y], 0)} ±${formatPrice(bookStep / 2, 0)}`],
            ['Resting orders', `${formatCompact(v)} BTC`],
          ]);
        }
        if (p.seriesType === 'heatmap') {
          const [x, y, v] = p.value as number[];
          return tip(slotTitle(x), [
            ['Price level', `${formatPrice(levels[y], 0)} ±${formatPrice(step / 2, 0)}`],
            [HEAT_SERIES, v > 0 ? formatMillions(v) : '0'],
          ]);
        }
        if (p.seriesName === CANDLE_SERIES || p.seriesName === BOOK_PRICE_SERIES) {
          const c = d.candles[idx];
          if (!c) return tip(slotTitle(idx), [['Candle', 'missing']]);
          const change = ((c.close - c.open) / c.open) * 100;
          const nl = d.netLongCum[idx];
          const ns = d.netShortCum[idx];
          const sc = d.spotCvdCum[idx];
          return tip(slotTitle(idx), [
            ['Open', formatPrice(c.open)],
            ['High', formatPrice(c.high)],
            ['Low', formatPrice(c.low)],
            ['Close', `${formatPrice(c.close)} (${change >= 0 ? '+' : ''}${change.toFixed(2)}%)`],
            ['Volume', `${formatCompact(c.volume)} BTC`],
            ['Trades', c.trades.toLocaleString('en-US')],
            ...(nl ? ([['Net long Δ', formatSigned(nl[3] - nl[0])]] as [string, string][]) : []),
            ...(ns ? ([['Net short Δ', formatSigned(ns[3] - ns[0])]] as [string, string][]) : []),
            ...(sc ? ([['Spot CVD Δ', `${formatSigned(sc[3] - sc[0])} BTC`]] as [string, string][]) : []),
          ]);
        }
        if (p.seriesName === NET_LONG_SERIES || p.seriesName === NET_SHORT_SERIES || p.seriesName === SPOT_CVD_SERIES) {
          const o = (p.seriesName === NET_LONG_SERIES ? d.netLongCum : p.seriesName === NET_SHORT_SERIES ? d.netShortCum : d.spotCvdCum)[idx];
          if (!o) return tip(slotTitle(idx), [[p.seriesName, 'no data']]);
          const unit = p.seriesName === SPOT_CVD_SERIES ? ' BTC' : '';
          return tip(`${p.seriesName} · ${slotTitle(idx)}`, [
            ['Open', formatSigned(o[0]) + unit],
            ['High', formatSigned(o[1]) + unit],
            ['Low', formatSigned(o[2]) + unit],
            ['Close', formatSigned(o[3]) + unit],
            ['Change', formatSigned(o[3] - o[0]) + unit],
          ]);
        }
        return '';
      },
    },
    xAxis: [xAxisFor(0, panes.length === 0), ...lowerXAxes],
    yAxis: yAxes,
    visualMap: [
      {
        type: 'continuous',
        seriesIndex: 0,
        min: 0,
        max: heatMax,
        calculable: false,
        hoverLink: false,
        orient: 'vertical',
        left: 8,
        top: topPad + 6,
        itemWidth: 12,
        itemHeight: 120,
        text: [formatMillions(heatMax), '0'],
        textGap: 6,
        textStyle: { color: UI.textMuted, fontSize: 11 },
        inRange: { color: scheme.gradient },
      },
      ...(book
        ? [
            {
              id: BOOK_VISUAL_MAP_ID,
              type: 'continuous' as const,
              seriesIndex: 2,
              min: 0,
              max: bookMax,
              range: bookRange,
              // Coinglass Liquidity Heatmap logic: a straight scale from 0 to the span's largest cell; the
              // gradient lies between the two handles, cells below the low handle are darkest and cells
              // above the high handle brightest. The selection is applied on release and kept in the settings.
              calculable: true,
              realtime: false,
              hoverLink: false,
              orient: 'vertical' as const,
              left: 8,
              bottom: paneBottom[gridOf('book') - 1] + 4,
              itemWidth: 12,
              itemHeight: BOOK_PANE_HEIGHT - 44,
              formatter: (v: unknown) => `${formatCompact(Number(v))} BTC`,
              textStyle: { color: UI.textMuted, fontSize: 11 },
              inRange: { color: BOOK_GRADIENT },
              outOfRange: { color: bookOutOfRange(bookRange[0] / bookMax, bookRange[1] / bookMax) },
            },
          ]
        : []),
    ],
    series: [
      {
        name: HEAT_SERIES,
        type: 'heatmap',
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: cells,
        // Render in one pass: progressive chunks left later columns blank when the option is replaced quickly.
        progressive: 0,
        emphasis: { itemStyle: { borderColor: '#fff', borderWidth: 1 } },
        itemStyle: { borderWidth: 0 },
        z: 1,
      },
      {
        name: CANDLE_SERIES,
        type: 'candlestick',
        xAxisIndex: 0,
        yAxisIndex: 1,
        data: candles,
        barWidth,
        itemStyle: { color: CANDLE_UP, color0: CANDLE_DOWN, borderColor: CANDLE_UP, borderColor0: CANDLE_DOWN, borderWidth: n > 200 ? 0.8 : 1.2 },
        emphasis: { itemStyle: { borderWidth: 2 } },
        z: 5,
        markLine: {
          silent: true,
          symbol: 'none',
          animation: false,
          label: { show: true, position: 'insideEndTop', fontSize: 11 },
          data: [
            ...(tradeVisible ? tradeLines(tradeVisible) : []),
            ...(tradeVisible ? tradePath(tradeVisible, d) : []),
          ] as MarkLineData,
        },
        markPoint:
          tradeVisible || otherTrades.length
            ? {
                silent: true,
                animation: false,
                data: [...(tradeVisible ? tradePoints(tradeVisible, d) : []), ...otherTrades.flatMap((t) => tradePoints(t, d, true))],
              }
            : undefined,
      },
      // Series index 2 is the order-book heatmap (the second visualMap points at it).
      ...(book
        ? [
            {
              name: BOOK_SERIES,
              type: 'heatmap' as const,
              xAxisIndex: gridOf('book'),
              yAxisIndex: yIndex.book,
              data: book.cells,
              progressive: 0,
              emphasis: { itemStyle: { borderColor: '#fff', borderWidth: 1 } },
              itemStyle: { borderWidth: 0 },
              z: 1,
            },
            {
              name: BOOK_PRICE_SERIES,
              type: 'candlestick' as const,
              xAxisIndex: gridOf('book'),
              yAxisIndex: (yIndex.book ?? 0) + 1,
              data: candles,
              barWidth,
              itemStyle: { color: CANDLE_UP, color0: CANDLE_DOWN, borderColor: CANDLE_UP, borderColor0: CANDLE_DOWN, borderWidth: n > 200 ? 0.8 : 1.2 },
              z: 5,
            },
          ]
        : []),
      ...(netPane
        ? [
            {
              name: NET_LONG_SERIES,
              type: 'candlestick' as const,
              xAxisIndex: gridOf('netLong'),
              yAxisIndex: yIndex.netLong,
              data: netLong,
              barWidth,
              itemStyle: { color: NET_LONG, color0: CANDLE_DOWN, borderColor: NET_LONG, borderColor0: CANDLE_DOWN, borderWidth: 1 },
            },
            {
              name: NET_SHORT_SERIES,
              type: 'candlestick' as const,
              xAxisIndex: gridOf('netShort'),
              yAxisIndex: yIndex.netShort,
              data: netShort,
              barWidth,
              itemStyle: { color: NET_SHORT, color0: CANDLE_DOWN, borderColor: NET_SHORT, borderColor0: CANDLE_DOWN, borderWidth: 1 },
            },
          ]
        : []),
      ...(spotPane
        ? [
            {
              name: SPOT_CVD_SERIES,
              type: 'candlestick' as const,
              xAxisIndex: gridOf('spot'),
              yAxisIndex: yIndex.spot,
              data: spotCvd,
              barWidth,
              itemStyle: { color: SPOT_CVD, color0: CANDLE_DOWN, borderColor: SPOT_CVD, borderColor0: CANDLE_DOWN, borderWidth: 1 },
            },
          ]
        : []),
    ],
  };

  return option;
}

const TRADE_COLORS = { entry: '#ffffff', loss: CANDLE_DOWN, win: CANDLE_UP };

const signed = (v: number) => `${v >= 0 ? '+' : '-'}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

/** Average entry and exit price of the selected trade as horizontal lines. */
function tradeLines(t: Trade) {
  const line = (y: number, color: string, text: string, type: 'solid' | 'dashed') => ({
    yAxis: y,
    lineStyle: { color, type, width: 1 },
    label: { color, formatter: () => text, position: 'insideStartTop' as const },
  });
  const result = t.pnl >= 0 ? TRADE_COLORS.win : TRADE_COLORS.loss;
  return [
    line(t.entryPrice, TRADE_COLORS.entry, `#${t.id} ${t.side} entry ${formatPrice(t.entryPrice, 0)}`, 'solid'),
    line(t.exitPrice, result, `exit ${formatPrice(t.exitPrice, 0)} (${t.exitReason})`, 'dashed'),
  ];
}

/** Fractional slot position of a timestamp: bucket i spans [i - 0.5, i + 0.5] on the category axis. */
function slotPos(d: ChartData, ts: number): number {
  return (ts - d.startTs) / d.bucketMs;
}

type Pt = [number, number];

/** Clip the straight segment a→b to the visible slot range [lo, hi] (x only); null when fully outside. */
function clipX(a: Pt, b: Pt, lo: number, hi: number): [Pt, Pt] | null {
  let [x0, y0] = a;
  let [x1, y1] = b;
  if (x1 < x0) [x0, y0, x1, y1] = [x1, y1, x0, y0];
  if (x1 < lo || x0 > hi) return null;
  const yAt = (x: number) => (x1 === x0 ? y0 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0));
  const cx0 = Math.max(x0, lo);
  const cx1 = Math.min(x1, hi);
  return [
    [cx0, yAt(cx0)],
    [cx1, yAt(cx1)],
  ];
}

/** Open→close path of the selected trade, coloured by its result and clipped to the chart. */
function tradePath(t: Trade, d: ChartData): MarkLineData {
  const exitPos = slotPos(d, t.exitTs);
  const seg = clipX([slotPos(d, t.entryTs), t.entryPrice], [exitPos, t.exitPrice], -0.5, d.slots.length - 0.5);
  if (!seg) return [];
  const color = t.pnl >= 0 ? TRADE_COLORS.win : TRADE_COLORS.loss;
  return [
    [
      { name: `path-${t.id}`, coord: seg[0], symbol: 'none', lineStyle: { color, width: 2, type: 'solid', opacity: 0.9 }, label: { show: false } },
      { coord: seg[1], symbol: seg[1][0] === exitPos ? 'none' : 'arrow', symbolSize: 9 },
    ],
  ];
}

/** Open and close markers of a trade; the selected trade also shows every fill in between. */
function tradePoints(t: Trade, d: ChartData, dim = false): MarkPointItem[] {
  const data: MarkPointItem[] = [];
  const long = t.side === 'long';
  const sideColor = long ? CANDLE_UP : CANDLE_DOWN;
  const resultColor = t.pnl >= 0 ? TRADE_COLORS.win : TRADE_COLORS.loss;

  const entryX = slotIndexFor(d, t.entryTs);
  if (entryX >= 0) {
    data.push({
      name: `entry-${t.id}`,
      coord: [entryX, t.entryPrice],
      value: dim ? `#${t.id}` : `OPEN #${t.id} ${long ? 'BUY' : 'SELL'} ${formatPrice(t.entryPrice, 0)}`,
      symbol: long ? 'triangle' : 'path://M0,0 L10,0 L5,10 Z',
      symbolSize: dim ? 10 : 14,
      symbolOffset: [0, long ? 14 : -14],
      itemStyle: { color: sideColor, borderColor: '#fff', borderWidth: dim ? 0 : 1, opacity: dim ? 0.8 : 1 },
      label: { show: true, color: dim ? UI.textMuted : '#fff', fontSize: 10, position: long ? 'bottom' : 'top' },
    });
  }

  if (!dim) {
    // adds and partial closes between the first and the last fill
    t.fills.slice(1, -1).forEach((f, i) => {
      const x = slotIndexFor(d, f.ts);
      if (x < 0) return;
      data.push({
        name: `fill-${t.id}-${i}`,
        coord: [x, f.price],
        value: `${f.side} ${f.qty} @ ${formatPrice(f.price, 0)} (${f.reason})`,
        symbol: 'diamond',
        symbolSize: 8,
        itemStyle: { color: f.side === 'BUY' ? CANDLE_UP : CANDLE_DOWN, borderColor: '#fff', borderWidth: 1 },
        label: { show: false },
      });
    });
  }

  const exitX = slotIndexFor(d, t.exitTs);
  if (exitX >= 0) {
    const last = t.fills[t.fills.length - 1];
    const price = last ? last.price : t.exitPrice;
    const text = dim ? t.exitReason : `CLOSE ${t.exitReason} ${formatPrice(price, 0)} (${signed(t.pnl)} USD)`;
    data.push({
      name: `exit-${t.id}`,
      coord: [exitX, price],
      value: text,
      symbol: 'circle',
      symbolSize: dim ? 7 : 11,
      itemStyle: { color: resultColor, borderColor: '#fff', borderWidth: dim ? 0 : 1.5, opacity: dim ? 0.8 : 1 },
      // keep the label inside the plot near the right edge
      label: { show: !dim, color: '#fff', fontSize: 10, position: exitX > d.slots.length * 0.82 ? 'left' : 'right', formatter: text },
    });
  }
  return data;
}

function tip(title: string, rows: [string, string][]): string {
  const body = rows
    .map(
      ([k, v]) =>
        `<div style="display:flex;justify-content:space-between;gap:18px;line-height:1.6"><span style="color:${UI.textMuted}">${k}</span><span style="font-variant-numeric:tabular-nums">${v}</span></div>`,
    )
    .join('');
  return `<div style="font-weight:600;margin-bottom:4px">${title}</div>${body}`;
}
