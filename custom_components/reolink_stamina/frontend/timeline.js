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

export function timeAt(center, pixelsBelow, msPerPixel) {
  return center - pixelsBelow * msPerPixel;
}
