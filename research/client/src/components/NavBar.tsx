import iconUrl from '../../icon.svg';
import { IVAN_CAPITAL_URL } from '../links';
import { onLinkClick, routePath, type Page } from '../router';

export const SITE_TITLE = 'Liquidity Trade Research';

const ITEMS: { page: Page; label: string }[] = [
  { page: 'chart', label: 'Chart' },
  { page: 'backtest', label: 'BackTest' },
  { page: 'scripts', label: 'Scripts' },
];

/** Site menu: icon and title (to the index page) followed by the pages on the left, Ivan Capital on the right. */
export function NavBar({ page, running }: { page: Page; running?: boolean }) {
  return (
    <header className="nav">
      <div className="nav-inner">
        <div className="nav-left">
          <a href="/" className="logo" aria-label={`${SITE_TITLE} home`} onClick={(e) => onLinkClick(e, '/')}>
            <img className="logo-mark" src={iconUrl} alt="" aria-hidden="true" />
            <span className="logo-text">{SITE_TITLE}</span>
          </a>
          <nav aria-label="Pages">
            {ITEMS.map((item) => {
              const path = routePath(item.page);
              return (
                <a
                  key={item.page}
                  href={path}
                  data-label={item.label}
                  aria-current={page === item.page ? 'page' : undefined}
                  onClick={(e) => onLinkClick(e, path)}
                >
                  {item.label}
                  {item.page === 'backtest' && running ? <span className="nav-dot" title="A backtest is running" /> : null}
                </a>
              );
            })}
          </nav>
        </div>
        <p className="nav-slogan">
          Trading is all about <em>liquidity</em>
        </p>
        {/* A new tab, so a running backtest and the open scripts are not left behind. */}
        <a className="nav-external" href={IVAN_CAPITAL_URL} target="_blank" rel="noopener noreferrer" title="Ivan Capital website (opens in a new tab)">
          <img className="nav-external-mark" src={iconUrl} alt="" aria-hidden="true" />
          <span>Ivan Capital</span>
          <span className="nav-external-arrow" aria-hidden="true">↗</span>
        </a>
      </div>
    </header>
  );
}
