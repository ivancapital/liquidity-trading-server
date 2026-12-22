/**
 * Liquidation heatmap helpers shared by the live script functions (`discover.ts`) and the backtester
 * (`research/server/src/backtest/functions.ts`), so both read walls the same way. No imports on purpose.
 *
 * `levels` are the heatmap price levels in ascending order and `volumes` the liquidation volume of one
 * heatmap column on each of them.
 */

export type HeatmapWall = {
  /** price level of the wall edge nearest to the search price */
  start: number,
  /** price level of the far edge */
  end: number,
  /** total volume of the wall */
  volume: number,
};

/** Default `maxGap` of `liquidation_new_volume`, in price. */
export const DEFAULT_NEW_WALL_MAX_GAP = 500;

/** Index of the price level closest to `price`, -1 without levels. */
export const nearestLevelIndex = (levels: number[], price: number): number => {
  var nearest = -1;

  for (var i = 0; i < levels.length; i++) {
    if (nearest == -1 || Math.abs(levels[i] - price) < Math.abs(levels[nearest] - price))
      nearest = i;
  }

  return nearest;
}

/**
 * Volume a column (`levels`, `volumes`) holds at `price`, a level of another column whose levels are `step` apart;
 * null when the column does not cover that price.
 *
 * The two columns may be on different price grids. The level is matched by price; when the grids do not line up
 * the largest of the neighbouring levels is taken.
 */
const volumeAtPrice = (levels: number[], volumes: number[], price: number, step: number): number | null => {
  const ownStep = levels.length > 1 ? levels[1] - levels[0] : 0;
  const j = ownStep > 0 ? Math.round((price - levels[0]) / ownStep) : -1;

  if (j < 0 || j >= levels.length || Math.abs(levels[j] - price) > 0.6 * step)
    return null;

  const aligned = Math.abs(levels[j] - price) <= 0.01 * step;

  return aligned ? volumes[j] : Math.max(volumes[j], volumes[j - 1] ?? 0, volumes[j + 1] ?? 0);
}

/**
 * Volume the levels of one column between the prices `low` and `high` hold above what the same prices hold in
 * another column (`otherLevels`, `otherVolumes`): all of a level's volume when the other column is empty there,
 * nothing when it holds as much or more. A price the other column does not cover counts as nothing
 * (see `volumeAtPrice` for columns on different price grids).
 */
const volumeAbove = (levels: number[], volumes: number[], otherLevels: number[], otherVolumes: number[], low: number, high: number): number => {
  const step = levels.length > 1 ? levels[1] - levels[0] : 0;
  var total = 0;

  for (var i = 0; i < levels.length; i++) {
    const level = levels[i];

    if (!(volumes[i] > 0) || level < low || level > high)
      continue;

    const otherVolume = volumeAtPrice(otherLevels, otherVolumes, level, step);
    if (otherVolume == null)
      continue;

    total += Math.max(0, volumes[i] - otherVolume);
  }

  return total;
}

/**
 * Volume that was taken out between a wall of an older column and the current price.
 *
 * The wall is the nearest one in the older column (`oldLevels`, `oldVolumes`), searched from `oldPrice`, the price
 * at that time: the nearest support wall below it (`isSupport`) or the nearest resistance wall above it. The levels
 * from the start of that wall to `price` are compared between the older and the current column (`levels`, `volumes`):
 * a level counts with the volume it has lost since the older column, all of it when the level is empty now.
 * 0 when the older column has no such wall. See `volumeAtPrice` for columns on different price grids.
 */
export const sweptVolumeSinceWall = (levels: number[], volumes: number[], oldLevels: number[], oldVolumes: number[],
                                     oldPrice: number, price: number, isSupport: boolean): number => {
  const wall = findHeatmapWall(oldLevels, oldVolumes, oldPrice, isSupport);
  if (wall == null)
    return 0;

  return volumeAbove(oldLevels, oldVolumes, levels, volumes, Math.min(wall.start, price), Math.max(wall.start, price));
}

/**
 * Total volume of the walls of the current column (`levels`, `volumes`) that are new since an older column
 * (`oldLevels`, `oldVolumes`).
 *
 * The walls are taken one after the other from `price`: the support walls below it (`isSupport`) or the resistance
 * walls above it, nearest first. A wall is new when the older column is empty on every one of its price levels;
 * it then counts with its whole volume. A wall that already held volume on any of its levels back then is not
 * counted, and neither is one the older column does not cover. The search stops at the first wall that starts
 * more than `maxGap` (in price) away from the start of the nearest wall.
 * See `volumeAtPrice` for columns on different price grids.
 */
export const newWallVolume = (levels: number[], volumes: number[], oldLevels: number[], oldVolumes: number[],
                              price: number, isSupport: boolean, maxGap: number): number => {
  const direction = isSupport ? -1 : 1;
  const step = levels.length > 1 ? levels[1] - levels[0] : 0;
  var index = searchStartIndex(levels, price, isSupport);
  var first = -1;
  var total = 0;

  while (index >= 0 && index < levels.length) {
    if (!(volumes[index] > 0)) {
      index += direction;
      continue;
    }

    // a wall starts here
    if (first == -1)
      first = index;

    if (Math.abs(levels[index] - levels[first]) > maxGap)
      break;

    var volume = 0;
    var existed = false;

    for (; index >= 0 && index < levels.length && volumes[index] > 0; index += direction) {
      volume += volumes[index];
      existed = existed || volumeAtPrice(oldLevels, oldVolumes, levels[index], step) !== 0;
    }

    if (!existed)
      total += volume;
  }

  return total;
}

/**
 * Index of the level a wall search from `price` starts on: the level at or below it for support walls, the level
 * at or above it for resistance walls; -1 when there is none.
 */
const searchStartIndex = (levels: number[], price: number, isSupport: boolean): number => {
  const index = levels.findIndex(level => level >= price);

  if (!isSupport)
    return index;

  return index == -1 ? levels.length - 1 : (levels[index] > price ? index - 1 : index);
}

/**
 * Nearest wall from `price` whose total volume is at least `minVolume`. A wall is a run of continuous price
 * levels with volume. Support walls are searched downward, resistance walls upward; a search that starts
 * inside a wall takes the part of it from `price` on. Returns null when there is no such wall.
 */
export const findHeatmapWall = (levels: number[], volumes: number[], price: number, isSupport: boolean, minVolume: number = 0): HeatmapWall | null => {
  const step = isSupport ? -1 : 1;
  var index = searchStartIndex(levels, price, isSupport);

  var start = -1;
  var volume = 0;

  for (; index >= 0 && index < levels.length; index += step) {
    if (volumes[index] > 0) {
      if (start == -1)
        start = index;

      volume += volumes[index];
      continue;
    }

    if (start != -1 && volume >= minVolume)
      break;

    start = -1;
    volume = 0;
  }

  if (start == -1 || volume < minVolume)
    return null;

  return { start: levels[start], end: levels[index - step], volume };
}
