import type { Trade } from '../../../shared/backtest';
import { formatDateTime, formatPrice, type TimeZoneMode } from '../format';

/** 'trade' frames the whole trade (open to close); the others jump to one snapshot. */
export type TradeView = 'trade' | 'entry' | 'exit';

const VIEW_TITLES: Record<TradeView, string> = {
  trade: 'Frame the whole trade: open and close points with the path between them',
  entry: 'Jump to the entry snapshot',
  exit: 'Jump to the exit snapshot',
};

interface Props {
  trade: Trade;
  tz: TimeZoneMode;
  view: TradeView | null;
  onView: (view: TradeView) => void;
  onPrev: () => void;
  onNext: () => void;
  onClear: () => void;
  following: boolean;
  onToggleFollow: () => void;
}

const usd = (v: number) => `${v < 0 ? '-' : ''}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDT`;

/** Summary of the selected backtest trade with jumps to its entry and exit snapshots. */
export function TradeStrip({ trade: t, tz, view, onView, onPrev, onNext, onClear, following, onToggleFollow }: Props) {
  const tone = t.pnl >= 0 ? 'tone-up' : 'tone-down';
  return (
    <div className="trade-strip">
      <div className="trade-id">
        <span className={`pill ${t.side}`}>{t.side.toUpperCase()}</span>
        <strong>#{t.id}</strong>
        <span className="muted">opened {formatDateTime(t.entryTs, tz)}</span>
      </div>
      <div className="trade-facts">
        <span>
          entry <b>{formatPrice(t.entryPrice)}</b>
        </span>
        <span>
          exit <b>{formatPrice(t.exitPrice)}</b> ({t.exitReason})
        </span>
        <span>
          size <b>{Number(t.qty.toFixed(6))}</b>
        </span>
        <span>
          fills <b>{t.fills.length}</b>
        </span>
        <span>
          held <b>{((t.barsHeld * 5) / 60).toFixed(1)} h</b>
        </span>
        <span>
          fees <b>{usd(t.fees)}</b>
        </span>
        <span>
          result{' '}
          <b className={tone}>
            {t.returnPct >= 0 ? '+' : ''}
            {t.returnPct.toFixed(2)}% · {usd(t.pnl)}
          </b>
        </span>
      </div>
      <div className="trade-nav">
        <div className="seg">
          {(['trade', 'entry', 'exit'] as TradeView[]).map((v) => (
            <button key={v} type="button" className={view === v ? 'active' : ''} onClick={() => onView(v)} title={VIEW_TITLES[v]}>
              {v === 'trade' ? 'whole trade' : v}
            </button>
          ))}
        </div>
        <button type="button" className={`ghost${following ? ' active' : ''}`} onClick={onToggleFollow} title="Step through the trade snapshot by snapshot">
          {following ? 'Stop' : 'Follow ▶'}
        </button>
        <div className="transport">
          <button type="button" onClick={onPrev} title="Previous trade">
            &lt; trade
          </button>
          <button type="button" onClick={onNext} title="Next trade">
            trade &gt;
          </button>
        </div>
        <button type="button" className="ghost" onClick={onClear} title="Deselect trade">
          ×
        </button>
      </div>
    </div>
  );
}
