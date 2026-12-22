import { useEffect, useState, type MouseEvent } from 'react';

/**
 * Path based pages: "/" Chart, "/backtest", "/scripts" (execution tab, also "/scripts/execution") and
 * "/scripts/discovery". The server and the Vite dev server both answer every other path with index.html, so a
 * page survives a reload. The hash stays with the Chart page's own state (date, time, period).
 */
export type Page = 'chart' | 'backtest' | 'scripts';
export type ScriptsTab = 'discovery' | 'execution';

export interface Route {
  page: Page;
  scriptsTab: ScriptsTab;
}

const NAVIGATE_EVENT = 'mts-navigate';

export function parseRoute(pathname: string): Route {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/');
  const page: Page = parts[0] === 'backtest' ? 'backtest' : parts[0] === 'scripts' ? 'scripts' : 'chart';
  return { page, scriptsTab: page === 'scripts' && parts[1] === 'discovery' ? 'discovery' : 'execution' };
}

export function routePath(page: Page, scriptsTab: ScriptsTab = 'execution'): string {
  if (page === 'chart') return '/';
  if (page === 'scripts') return scriptsTab === 'discovery' ? '/scripts/discovery' : '/scripts';
  return `/${page}`;
}

/**
 * Moves to another page without reloading. Leaving the Chart page keeps its hash out of the other pages' URLs;
 * coming back to it restores the hash it had.
 */
let chartHash = '';
export function navigate(path: string): void {
  const current = window.location.pathname + window.location.search + window.location.hash;
  if (parseRoute(window.location.pathname).page === 'chart') chartHash = window.location.hash;
  const next = parseRoute(path).page === 'chart' && !path.includes('#') ? `${path}${chartHash}` : path;
  if (next === current) return;
  window.history.pushState(null, '', next);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
  window.scrollTo(0, 0);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  useEffect(() => {
    const update = () => setRoute(parseRoute(window.location.pathname));
    window.addEventListener('popstate', update);
    window.addEventListener(NAVIGATE_EVENT, update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener(NAVIGATE_EVENT, update);
    };
  }, []);
  return route;
}

/** A plain click on an in-app link navigates without a reload; a modified click (new tab) is left to the browser. */
export function onLinkClick(e: MouseEvent<HTMLAnchorElement>, path: string): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(path);
}
