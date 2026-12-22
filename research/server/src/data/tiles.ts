import { config } from '../config.js';
import type { SnapshotColumn } from './columnStore.js';

/**
 * Consecutive snapshots.
 *
 * A snapshot holds the heatmap of its own bar and of the bars before it; how many differs between files
 * (30, 150, ...). To look further back than one snapshot reaches, snapshots are read end to end: the
 * anchor snapshot covers its full length, the snapshot taken just before that span covers the next
 * stretch with its own full length, and so on. Each bar is then read from exactly one snapshot.
 */

export interface TileHit {
  /** The snapshot that covers the bar. */
  tile: SnapshotColumn;
  /** Column of the bar inside that snapshot (0 = the snapshot's own bar). */
  barsBack: number;
  /** Snapshots walked to get there, the anchor included. */
  depth: number;
}

/** Index of the newest column with `ts <= at`, or -1. `sorted` is ascending by ts. */
function newestAtOrBefore(sorted: SnapshotColumn[], at: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].ts <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Walks consecutive snapshots back from `anchorTs` until one covers the bar at `targetTs`.
 * Returns null when no snapshot covers it: the bar is older than the columns given, or the snapshot
 * that should start a stretch is missing and the bar falls in the hole before the next older one.
 */
export function findTile(sorted: SnapshotColumn[], anchorTs: number, targetTs: number): TileHit | null {
  const barMs = config.timeframe * 1000;
  let wanted = anchorTs;
  for (let depth = 1; wanted >= targetTs; depth++) {
    const i = newestAtOrBefore(sorted, wanted);
    if (i < 0) return null;
    const tile = sorted[i];
    if (tile.ts < targetTs) return null;
    const barsBack = Math.round((tile.ts - targetTs) / barMs);
    const length = Math.max(1, tile.len);
    if (barsBack < length) return { tile, barsBack, depth };
    wanted = tile.ts - length * barMs;
  }
  return null;
}
