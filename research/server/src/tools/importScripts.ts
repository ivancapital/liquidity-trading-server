import fs from 'node:fs';
import path from 'node:path';
import { DISCOVERY_DIR, EXECUTION_DIR } from '../scripts/catalog.js';

/**
 * Copies the trading client's script exports into research/scripts, for the Scripts page.
 *
 *   npm run import-scripts                       from ../../liquidity-trading-client/documents/scripts
 *   npm run import-scripts -- <scripts folder>   from another folder with the same layout
 *
 * The source has discovery/<category>/*.json and execution/<category>/*.json (and .txt). Only discovery/completed
 * and execution/strategies are taken (FOLDERS); each becomes a category folder of the same name (lower case, spaces
 * as dashes). Only the script and what the cards show is kept;
 * run state (logs, trades, status) is dropped. Telegram chat ids are replaced by 0, because the copies are shown on
 * the page and committed with the repository. Existing copies are overwritten; nothing is deleted.
 */
const source = path.resolve(process.argv[2] ?? path.join(process.cwd(), '..', '..', 'liquidity-trading-client', 'documents', 'scripts'));
if (!fs.existsSync(source)) {
  console.error(`no scripts folder at ${source}`);
  process.exit(1);
}

/**
 * Any `tg_...` variable set to a chat id: `tg_id = 123 // me: 123, x: 456`, `tg_ids[0] = 123 // me`, `tg_me = 123`
 * -> `... = 0 // your Telegram chat id` (the comment goes too: it may list more ids).
 */
function redactTelegramIds(script: string): { text: string; count: number } {
  let count = 0;
  const text = script.replace(/^(\s*tg_\w*(?:\[\d+\])?\s*=\s*)-?\d{5,}[^\r\n]*$/gm, (_line, head: string) => {
    count++;
    return `${head}0 // your Telegram chat id`;
  });
  return { text, count };
}

const categoryKey = (folder: string) => folder.trim().toLowerCase().replace(/\s+/g, '-');

/** The script folders of the trading client that the Scripts page shows. */
const FOLDERS = { discovery: ['completed'], execution: ['strategies'] };

let copied = 0;
let redacted = 0;
for (const kind of ['discovery', 'execution'] as const) {
  const kindDir = path.join(source, kind);
  if (!fs.existsSync(kindDir)) continue;
  const folders = fs
    .readdirSync(kindDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && FOLDERS[kind].includes(categoryKey(e.name)));
  for (const folder of folders) {
    const target = path.join(kind === 'discovery' ? DISCOVERY_DIR : EXECUTION_DIR, categoryKey(folder.name));
    for (const file of fs.readdirSync(path.join(kindDir, folder.name)).filter((f) => f.endsWith('.json') || f.endsWith('.txt'))) {
      const from = path.join(kindDir, folder.name, file);
      let out: string;
      if (file.endsWith('.txt')) {
        const r = redactTelegramIds(fs.readFileSync(from, 'utf8'));
        out = r.text;
        redacted += r.count;
      } else {
        const j = JSON.parse(fs.readFileSync(from, 'utf8')) as Record<string, unknown>;
        if (kind === 'execution') {
          const r = redactTelegramIds(String(j.ExecutionScript ?? ''));
          redacted += r.count;
          out = JSON.stringify({ Id: j.Id, Exchange: j.Exchange, TradeType: j.TradeType, Symbols: j.Symbols, ExecutionScript: r.text }, null, 2);
        } else {
          const r = redactTelegramIds(String(j.ConditionScript ?? ''));
          redacted += r.count;
          out = JSON.stringify(
            {
              Name: j.Name,
              ConditionScript: r.text,
              ResultFormat: j.ResultFormat,
              AppliedSymbols: j.AppliedSymbols,
              CheckIntervalSeconds: j.CheckIntervalSeconds,
            },
            null,
            2,
          );
        }
        out += '\n';
      }
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, file), out);
      copied++;
    }
  }
}
console.log(`copied ${copied} scripts from ${source}; ${redacted} Telegram chat ids replaced by 0`);
