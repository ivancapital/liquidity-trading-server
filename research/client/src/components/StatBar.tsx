import type { SnapshotView } from '../../../shared/types';
import { formatDateTime, formatMillions, formatPercent, formatPrice, formatSigned, type TimeZoneMode } from '../format';

interface Props {
  view: SnapshotView | null;
  tz: TimeZoneMode;
}

export function StatBar({ view, tz }: Props) {
  if (!view) return <div className="stats stats-empty">Select a day and a snapshot.</div>;

  const candles = view.candles.filter((c): c is NonNullable<typeof c> => c != null);
  const first = candles[0];
  const last = candles[candles.length - 1];
  const change = first && last ? ((last.close - first.open) / first.open) * 100 : NaN;
  const current = view.netPositions[view.netPositions.length - 1];
  const hi = candles.length ? Math.max(...candles.map((c) => c.high)) : NaN;
  const lo = candles.length ? Math.min(...candles.map((c) => c.low)) : NaN;
  const missing = view.candles.length - candles.length;

  return (
    <div className="stats">
      <Tile label="Snapshot" value={formatDateTime(view.timestamp, tz)} sub={`${view.timeframe / 60}m bars · holds ${view.windowSize} bars`} />
      <Tile
        label="Last close"
        value={last ? formatPrice(last.close) : '-'}
        sub={Number.isFinite(change) ? `${formatPercent(change)} over its ${view.windowSize} bars` : ''}
        tone={change > 0 ? 'up' : change < 0 ? 'down' : undefined}
      />
      <Tile label="Snapshot high / low" value={Number.isFinite(hi) ? `${formatPrice(hi, 0)} / ${formatPrice(lo, 0)}` : '-'} sub={missing ? `${missing} bar(s) missing` : 'all bars present'} />
      <Tile
        label="Net long"
        value={current ? formatSigned(current.netLong) : '-'}
        tone={current && current.netLong > 0 ? 'up' : current && current.netLong < 0 ? 'down' : undefined}
        sub="Coinglass net_positions_v2"
      />
      <Tile
        label="Net short"
        value={current ? formatSigned(current.netShort) : '-'}
        tone={current && current.netShort > 0 ? 'up' : current && current.netShort < 0 ? 'down' : undefined}
        sub="Coinglass net_positions_v2"
      />
      <Tile label="Liquidation leverage" value={formatMillions(view.liqTotal)} sub={`max cell ${formatMillions(view.liqMax)} · ${view.priceLevels.length} levels`} />
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'up' | 'down' }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className={`tile-value${tone ? ` tone-${tone}` : ''}`}>{value}</div>
      {sub ? <div className="tile-sub">{sub}</div> : null}
    </div>
  );
}
