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

export function timeAt(center, pixelsBelow, msPerPixel) {
  return center - pixelsBelow * msPerPixel;
}
