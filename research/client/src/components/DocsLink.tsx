import { IVAN_CAPITAL_DOCS_URL, IVAN_CAPITAL_DOWNLOAD_URL } from '../links';

/** "Documentation" pill to the Ivan Capital script documentation, in a new tab so the page stays as it is. */
export function DocsLink() {
  return (
    <a
      className="bt-docs"
      href={IVAN_CAPITAL_DOCS_URL}
      target="_blank"
      rel="noopener noreferrer"
      title="How to write discovery and execution scripts (Ivan Capital, opens in a new tab)"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          fill="currentColor"
          d="M2 2.75C2 1.78 2.78 1 3.75 1H13a1 1 0 0 1 1 1v10.5a.5.5 0 0 1-.5.5H4a1 1 0 0 0 0 2h9.5a.5.5 0 0 1 0 1H4a2 2 0 0 1-2-2V2.75ZM5 4.5a.5.5 0 0 0 0 1h6a.5.5 0 0 0 0-1H5Zm0 2.5a.5.5 0 0 0 0 1h4a.5.5 0 0 0 0-1H5Z"
        />
      </svg>
      Documentation
      <span className="bt-docs-arrow" aria-hidden="true">↗</span>
    </a>
  );
}

/** "Trade Live": a plain button-styled link to the download page of the Liquidity Trade client, in a new tab. */
export function RunLiveLink() {
  return (
    <a
      className="ghost bt-live"
      href={IVAN_CAPITAL_DOWNLOAD_URL}
      target="_blank"
      rel="noopener noreferrer"
      title="Download the Liquidity Trade client to run this script live (Ivan Capital, opens in a new tab)"
    >
      Trade Live
      <span className="bt-docs-arrow" aria-hidden="true">↗</span>
    </a>
  );
}
