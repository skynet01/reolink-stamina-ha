/** The visible list is already newest first, with the user's filters applied. */
export const SEARCH_LIMIT = 2000;

export function searchScope(store) {
  const rows = new Map();
  for (const row of store.events) {
    // A camera toggle may still be waiting for the next subscription.
    if (row.playable && store.isCameraSelected(row.entry_id, row.channel)) rows.set(row.id, row);
    if (rows.size === SEARCH_LIMIT) break;
  }
  return rows;
}

/** A patch can extend the last recording without changing its id. */
export function sameScope(before, after) {
  if (before.size !== after.size) return false;
  for (const [id, row] of before) {
    const current = after.get(id);
    if (!current || row.start !== current.start || row.end !== current.end) return false;
  }
  return true;
}

/** Keep the service's ranking and convert UTC seconds into recording offsets. */
export function rankedMatches(rows, matches) {
  const results = [];
  for (const match of matches) {
    const row = rows.get(match.id);
    if (!row || !Number.isFinite(match.at)) continue;
    const at = match.at * 1000;
    const start = Date.parse(row.start);
    if (at >= start && at < Date.parse(row.end)) {
      results.push({ row, match, seek: Math.floor((at - start) / 1000) });
    }
  }
  return results;
}
