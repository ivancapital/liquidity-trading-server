import { useCallback, useEffect, useState } from 'react';
import type { DiscoveryScriptCard, ExecutionScriptCard, ScriptsResponse } from '../../../shared/scripts';
import { api } from '../api';
import { onLinkClick, routePath, type ScriptsTab } from '../router';
import { DocsLink } from './DocsLink';

interface Props {
  tab: ScriptsTab;
  /** Opens an execution script as a tab of the BackTest page and goes there. */
  onOpenInBacktest: (name: string, text: string) => void;
  onApiError: (e: Error, report: (message: string) => void) => void;
}

/**
 * Scripts this browser has liked, so the button shows it and a second click takes the like back.
 * Discovery scripts are stored by file, execution scripts as "execution:<file>".
 */
const LIKED_STORAGE = 'mts-research-liked';

function readLiked(): Set<string> {
  try {
    return new Set(JSON.parse(window.localStorage.getItem(LIKED_STORAGE) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

function storeLiked(liked: Set<string>): void {
  try {
    window.localStorage.setItem(LIKED_STORAGE, JSON.stringify([...liked]));
  } catch {
    /* storage unavailable: the like still counts on the server */
  }
}

const likedKey = (kind: ScriptsTab, file: string) => (kind === 'discovery' ? file : `execution:${file}`);

const TABS: { key: ScriptsTab; label: string }[] = [
  { key: 'execution', label: 'Execution Scripts' },
  { key: 'discovery', label: 'Discovery Scripts' },
];

/** Name of the BackTest tab a script opens in: its file name, as a .txt script file. */
const tabName = (file: string) => file.slice(file.lastIndexOf('/') + 1).replace(/\.json$/, '.txt');

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const money = (v: number) => `${v < 0 ? '-' : v > 0 ? '+' : ''}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

export function ScriptsPage({ tab, onOpenInBacktest, onApiError }: Props) {
  const [data, setData] = useState<ScriptsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liked, setLiked] = useState(readLiked);
  const [viewing, setViewing] = useState<{ name: string; file: string; text: string } | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    api
      .scripts(ac.signal)
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((e: Error) => onApiError(e, setError));
    return () => ac.abort();
  }, [onApiError]);

  const toggleLike = useCallback(
    (kind: ScriptsTab, file: string) => {
      const key = likedKey(kind, file);
      const like = !liked.has(key);
      api
        .likeScript(kind, file, like)
        .then(({ likes }) => {
          setData(
            (d) =>
              d &&
              (kind === 'discovery'
                ? { ...d, discovery: d.discovery.map((s) => (s.file === file ? { ...s, likes } : s)) }
                : { ...d, execution: d.execution.map((s) => (s.file === file ? { ...s, likes } : s)) }),
          );
          setLiked((prev) => {
            const next = new Set(prev);
            if (like) next.add(key);
            else next.delete(key);
            storeLiked(next);
            return next;
          });
        })
        .catch((e: Error) => onApiError(e, setError));
    },
    [liked, onApiError],
  );

  useEffect(() => {
    if (!viewing) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setViewing(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewing]);

  const list = data ? (tab === 'discovery' ? data.discovery : data.execution) : [];
  /** Category headings only when the tab has more than one group of scripts. */
  const groupCount = data ? data.categories[tab].filter((c) => list.some((s) => s.category === c.key)).length : 0;

  return (
    <main className="page scripts-page">
      <div className="page-head">
        <div>
          <div className="page-title">
            <h1>Scripts</h1>
            <DocsLink />
          </div>
          <p className="muted">
            {tab === 'discovery'
              ? 'Example discovery scripts: run once per symbol by the trading server, they pick the symbols worth watching.'
              : 'Example execution scripts with their backtest over the whole local history (default settings).'}
          </p>
        </div>
        <div className="tabs" role="tablist" aria-label="Script type">
          {TABS.map((t) => {
            const path = routePath('scripts', t.key);
            return (
              <a key={t.key} href={path} role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'active' : ''} onClick={(e) => onLinkClick(e, path)}>
                {t.label}
                {data ? <span className="tab-count">{(t.key === 'discovery' ? data.discovery : data.execution).length}</span> : null}
              </a>
            );
          })}
        </div>
      </div>

      {error ? <div className="error">{error}</div> : null}
      {!data && !error ? <div className="page-empty">Loading scripts…</div> : null}
      {data && list.length === 0 ? (
        <div className="page-empty">
          No {tab} scripts yet. Add script files to <code>research/scripts/{tab}/&lt;category&gt;/</code>, or run <code>npm run import-scripts</code>.
        </div>
      ) : null}

      {data
        ? data.categories[tab].map((c) => {
            const inGroup = list.filter((s) => s.category === c.key);
            if (inGroup.length === 0) return null;
            return (
              <section key={c.key} className="card-group" aria-label={c.label}>
                {groupCount > 1 ? (
                  <h2 className="card-group-head">
                    {c.label}
                    <span className="tab-count">{inGroup.length}</span>
                  </h2>
                ) : null}
                <div className="card-grid">
                  {tab === 'discovery'
                    ? data.discovery
                        .filter((s) => s.category === c.key)
                        .map((s) => <DiscoveryCard key={s.file} script={s} liked={liked.has(likedKey('discovery', s.file))} onLike={() => toggleLike('discovery', s.file)} onView={() => setViewing(s)} />)
                    : data.execution
                        .filter((s) => s.category === c.key)
                        .map((s) => (
                          <ExecutionCard
                            key={s.file}
                            script={s}
                            liked={liked.has(likedKey('execution', s.file))}
                            onLike={() => toggleLike('execution', s.file)}
                            onView={() => setViewing(s)}
                            onOpen={() => onOpenInBacktest(tabName(s.file), s.text)}
                          />
                        ))}
                </div>
              </section>
            );
          })
        : null}

      {tab === 'execution' && data?.execution.some((s) => !s.performance || !s.performance.current) ? (
        <p className="page-note muted">
          Scripts without numbers, or marked “changed since run”, are refreshed with <code>npm run script-performance</code> in the research folder.
        </p>
      ) : null}

      {viewing ? (
        <div className="modal-backdrop" onClick={() => setViewing(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label={viewing.name} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div>
                <h2>{viewing.name}</h2>
                <span className="muted">{viewing.file}</span>
              </div>
              <button type="button" className="ghost" onClick={() => setViewing(null)} autoFocus>
                Close
              </button>
            </div>
            <pre className="modal-code">{viewing.text}</pre>
          </div>
        </div>
      ) : null}
    </main>
  );
}

function DiscoveryCard({ script, liked, onLike, onView }: { script: DiscoveryScriptCard; liked: boolean; onLike: () => void; onView: () => void }) {
  return (
    <article className="script-card">
      <header>
        <h2>{script.name}</h2>
        <p>{script.description}</p>
      </header>
      <div className="card-stats two">
        <Stat label="Symbols" value={script.symbolCount == null ? '–' : script.symbolCount.toLocaleString('en-US')} title="Symbols the script selected on its last live run" />
        <Stat label="Liked" value={script.likes.toLocaleString('en-US')} />
      </div>
      <footer>
        <LikeButton liked={liked} onLike={onLike} />
        <button type="button" className="ghost" onClick={onView}>
          View script
        </button>
      </footer>
    </article>
  );
}

function ExecutionCard({
  script,
  liked,
  onLike,
  onView,
  onOpen,
}: {
  script: ExecutionScriptCard;
  liked: boolean;
  onLike: () => void;
  onView: () => void;
  onOpen: () => void;
}) {
  const p = script.performance;
  return (
    <article className="script-card">
      <header>
        <h2>{script.name}</h2>
        <p>{script.description}</p>
      </header>
      {p ? (
        <>
          <div className="card-stats six">
            <Stat label="Trades" value={p.trades.toLocaleString('en-US')} />
            <Stat label="Win rate" value={p.trades ? pct(p.winRate) : '–'} />
            <Stat
              label="Profit factor"
              value={!p.trades ? '–' : p.profitFactor == null ? '∞' : p.profitFactor.toFixed(2)}
              tone={!p.trades ? undefined : p.profitFactor == null || p.profitFactor >= 1 ? 'up' : 'down'}
              title={p.trades && p.profitFactor == null ? 'No losing trade' : undefined}
            />
            <Stat
              label="Net P&L"
              value={money(p.totalPnl)}
              sub={`${p.returnPct >= 0 ? '+' : ''}${p.returnPct.toFixed(1)}%`}
              tone={p.totalPnl >= 0 ? 'up' : 'down'}
              title={`USDT on a ${p.startBalance.toLocaleString('en-US')} USDT start balance`}
            />
            <Stat label="MDD" value={`${p.maxDrawdownPct.toFixed(1)}%`} sub={`${Math.round(p.maxDrawdownUsd).toLocaleString('en-US')} USDT`} tone="down" title="Maximum drawdown" />
            <Stat label="Liked" value={script.likes.toLocaleString('en-US')} />
          </div>
          {!p.current || p.error ? (
            <div className="card-meta muted">
              {!p.current ? <span className="card-flag" title="The script file changed after this backtest">changed since run</span> : null}
              {p.error ? (
                <span className="card-flag down" title={p.error}>
                  stopped early
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <div className="card-stats-empty muted">
          Not backtested yet{script.symbols?.length ? ` · set up for ${script.symbols.join(', ')}` : ''} · {script.likes.toLocaleString('en-US')} liked.
        </div>
      )}
      <footer>
        <button type="button" className="primary" onClick={onOpen} title="Open this script in a tab of the BackTest page">
          Open in BackTest
        </button>
        <button type="button" className="ghost" onClick={onView}>
          View script
        </button>
        <LikeButton liked={liked} onLike={onLike} />
      </footer>
    </article>
  );
}

function LikeButton({ liked, onLike }: { liked: boolean; onLike: () => void }) {
  return (
    <button type="button" className={`like${liked ? ' liked' : ''}`} onClick={onLike} aria-pressed={liked} title={liked ? 'Take back your like' : 'Like this script'}>
      <span aria-hidden="true">{liked ? '♥' : '♡'}</span> {liked ? 'Liked' : 'Like'}
    </button>
  );
}

function Stat({ label, value, sub, tone, title }: { label: string; value: string; sub?: string; tone?: 'up' | 'down'; title?: string }) {
  return (
    <div className="card-stat" title={title}>
      <div className="card-stat-label">{label}</div>
      <div className={`card-stat-value${tone ? ` tone-${tone}` : ''}`}>{value}</div>
      {sub ? <div className={`card-stat-sub${tone ? ` tone-${tone}` : ''}`}>{sub}</div> : null}
    </div>
  );
}
