import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, CandlestickChart, HeatmapChart as EHeatmapChart, LineChart } from 'echarts/charts';
import {
  AxisPointerComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  MarkPointComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';
import { BOOK_VISUAL_MAP_ID, heatPaneHeight, PANE_GAP } from '../chart/buildOption';

echarts.use([
  EHeatmapChart,
  CandlestickChart,
  BarChart,
  LineChart,
  GridComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
  LegendComponent,
  MarkLineComponent,
  MarkPointComponent,
  AxisPointerComponent,
  CanvasRenderer,
]);

interface Props {
  option: EChartsOption | null;
  className?: string;
  /** The order-book colour bar's handles were released on a new [low, high] range (data units). */
  onBookRange?: (range: [number, number]) => void;
}

interface DataRangeEvent {
  visualMapId?: string;
  selected?: unknown;
}

/** Thin ECharts wrapper: owns the instance, resizes with its container, replaces the option wholesale. */
export function HeatmapChart({ option, className, onBookRange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const onBookRangeRef = useRef(onBookRange);
  onBookRangeRef.current = onBookRange;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const chart = echarts.init(host, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    chart.on('datarangeselected', (e) => {
      const { visualMapId, selected } = e as DataRangeEvent;
      if (visualMapId !== BOOK_VISUAL_MAP_ID || !Array.isArray(selected) || selected.length !== 2) return;
      onBookRangeRef.current?.([Number(selected[0]), Number(selected[1])]);
    });
    // Debug handle (used by the headless checks); harmless in production.
    (window as unknown as { __charts?: echarts.ECharts[] }).__charts = [
      ...((window as unknown as { __charts?: echarts.ECharts[] }).__charts ?? []),
      chart,
    ];
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(host);
    return () => {
      ro.disconnect();
      // A large chart is painted over several animation frames, and zrender's dispose() does not stop the frames
      // still queued: the next one then crashes on the disposed painter ("reading 'layerStack'"). That happens when
      // a page switch removes the chart mid-paint. An immediate repaint of the cleared chart starts a new paint
      // pass, which the queued frames see and give up on.
      chart.clear();
      chart.getZr().refreshImmediately();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !option) return;
    // Scale the colour bar with the heatmap pane (every grid after the first is a lower pane).
    const grids = Array.isArray(option.grid) ? option.grid : option.grid ? [option.grid] : [];
    const lowerTotal = grids.slice(1).reduce((sum, g) => sum + Number((g as { height?: number }).height ?? 0) + PANE_GAP, 0);
    const heatH = heatPaneHeight(chart.getHeight(), lowerTotal);
    const vm = Array.isArray(option.visualMap) ? option.visualMap[0] : option.visualMap;
    if (vm && typeof vm === 'object') {
      (vm as { itemHeight?: number }).itemHeight = Math.max(120, heatH - 48);
    }
    chart.setOption(option, { notMerge: true, lazyUpdate: false });
  }, [option]);

  return <div ref={hostRef} className={className} />;
}
