/**
 * Links to the Ivan Capital website. Override them with VITE_IVAN_CAPITAL_URL, VITE_IVAN_CAPITAL_DOCS_URL and
 * VITE_IVAN_CAPITAL_DOWNLOAD_URL in
 * research/client/.env (or in the environment of `npm run build` / `npm run dev:client`).
 */
export const IVAN_CAPITAL_URL: string = (import.meta.env.VITE_IVAN_CAPITAL_URL || 'https://ivancapital.biz').replace(/\/+$/, '');

/** Script documentation: how to write and use discovery and execution scripts. */
export const IVAN_CAPITAL_DOCS_URL: string = import.meta.env.VITE_IVAN_CAPITAL_DOCS_URL || `${IVAN_CAPITAL_URL}/docs`;

/** Download page of the Liquidity Trade client, which runs the scripts live. */
export const IVAN_CAPITAL_DOWNLOAD_URL: string = import.meta.env.VITE_IVAN_CAPITAL_DOWNLOAD_URL || `${IVAN_CAPITAL_URL}/download`;
