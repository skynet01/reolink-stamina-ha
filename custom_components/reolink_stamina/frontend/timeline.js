import { sortTriggers, triggerMeta } from "./format.js";

// All arithmetic uses instants. A recorder can change UTC offset within one day.
export function cameraTrack(events, selected) {
  return events
    .filter((row) => row.entry_id === selected.entry_id && row.channel === selected.channel && row.playable)
    .map((row) => ({ row, start: Date.parse(row.start), end: Date.parse(row.end) }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => b.start - a.start);
}

export function recordingAt(track, time) {
  // At a shared boundary the new segment owns the first frame.
  return track.find(({ start, end }) => start <= time && time < end);
}

/**
 * Which recording the ruler is drawn around. The one playing, if any; otherwise the one it
 * already showed, so that opening the timeline plays nothing and new rows do not move it.
 */
export function rulerRow(events, selected, previous) {
  if (selected?.playable) return selected;
  const playable = events.filter((row) => row.playable);
  return (
    playable.find((row) => row.id === previous?.id) ||
    playable.find((row) => row.entry_id === previous?.entry_id && row.channel === previous?.channel) ||
    playable[0] ||
    null
  );
}

const ZOOM_KEY = "reolink_stamina.timeline_zoom";
export const ZOOM_MINUTES = [1, 5, 15, 30, 60, 180, 360, 720];
const OPENING_ZOOM = 2;

export function readZoom() {
  try {
    const saved = localStorage.getItem(ZOOM_KEY);
    const zoom = Number(saved);
    return saved !== null && ZOOM_MINUTES[zoom] ? zoom : OPENING_ZOOM;
  } catch {
    return OPENING_ZOOM;
  }
}

export function saveZoom(zoom) {
  try {
    localStorage.setItem(ZOOM_KEY, String(zoom));
  } catch {
    // Private browsing or a full quota: the zoom simply starts over next time.
  }
}

/**
 * The bars to draw, as `{start, end}`. Events each keep their own, so their heights read as
 * durations; continuous footage joins only where files touch or overlap, so that whatever is
 * painted can be seeked to. `track` is newest first.
 */
export function coverage(track, continuous) {
  const blocks = [];
  for (const { start, end } of track) {
    const last = blocks.at(-1);
    if (continuous && last && end >= last.start) {
      last.start = Math.min(last.start, start);
      last.end = Math.max(last.end, end);
    } else blocks.push({ start, end });
  }
  return blocks;
}

/**
 * Detection tags down the ruler. `top` maps an instant to pixels; anything closer than
 * `spacing` to the tag above joins it, and the tag then plays its most significant row.
 * Scheduled footage is not a detection, so it gets no tag. Only rows whose position falls
 * between `min` and `max` are looked at: this runs on every frame of a drag.
 */
export function detectionTags(track, top, spacing, min = -Infinity, max = Infinity) {
  const tags = [];
  for (const { start, row } of track) {
    const pos = top(start);
    // Newest first, so positions only grow from here.
    if (pos > max) break;
    if (pos < min) continue;
    const kinds = sortTriggers((row.kinds || row.triggers || []).filter((kind) => kind !== "timer"));
    if (!kinds.length) continue;
    let tag = tags.at(-1);
    if (!tag || pos - tag.pos >= spacing) tags.push((tag = { pos, row, kinds: [], hits: [] }));
    else if (triggerMeta(kinds[0]).rank < triggerMeta(tag.kinds[0]).rank) tag.row = row;
    tag.hits.push({ start, row });
    tag.kinds = sortTriggers(new Set([...tag.kinds, ...kinds]));
  }
  return tags;
}

export function timeAt(center, pixelsBelow, msPerPixel) {
  return center - pixelsBelow * msPerPixel;
}
