import assert from "node:assert/strict";
import { cameraTrack, coverage, detectionTags, readZoom, recordingAt, rulerRow, saveZoom, timeAt } from "../../custom_components/reolink_stamina/frontend/timeline.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { PlaybackSource } from "../../custom_components/reolink_stamina/frontend/playback/source.js";

const row = {
  id: "first", entry_id: "nvr", channel: 0, playable: true, triggers: [],
  start: "2026-11-01T01:55:00-04:00", end: "2026-11-01T01:00:00-05:00",
};
const next = {
  ...row, id: "next", start: row.end, end: "2026-11-01T01:05:00-05:00", triggers: ["person"],
};
const other = { ...row, channel: 1, id: "other", triggers: ["timer"] };
const events = [row, other, next, { ...row, entry_id: "other", id: "another" }];
const track = cameraTrack(events, row);
assert.deepEqual(track.map((item) => item.row.id), ["next", "first"]);
const boundary = Date.parse(row.end);
assert.equal(recordingAt(track, boundary).row, next);
assert.equal(recordingAt(track, timeAt(boundary, 15, 1000)).row, row);
assert.equal(recordingAt(track, boundary - 300001), undefined);
assert.equal(recordingAt(track, Date.parse(next.end)), undefined);

// Height is duration: events stay apart, continuous footage joins up, real gaps survive.
const span = (start, end, extra = {}) => ({ start: start * 1000, end: end * 1000, row: { ...row, ...extra } });
const spans = [span(900, 960), span(600, 660), span(540, 600), span(480, 539), span(100, 160)];
assert.deepEqual(coverage(spans, false).length, 5);
assert.deepEqual(coverage(spans, true).map((b) => [b.start / 1000, b.end / 1000]),
  [[900, 960], [540, 660], [480, 539], [100, 160]]);
// What is painted is what can be seeked: even a one-second hole stays a hole.
assert.equal(recordingAt(spans, 539500), undefined);
assert.equal(coverage([span(50, 70), span(40, 60)], true).length, 1);
assert.equal(spans[1].start, 600000); // the track itself is left alone

// Tags carry detections only, and crowding merges them rather than dropping any.
const tagged = [
  span(300, 310, { id: "a", triggers: ["motion"] }),
  span(290, 300, { id: "b", triggers: ["timer"] }),
  span(280, 290, { id: "c", triggers: ["person", "timer"] }),
  span(270, 280, { id: "d", triggers: [] }),
  span(100, 110, { id: "e", triggers: ["vehicle"] }),
];
const tags = detectionTags(tagged, (start) => 400 - start / 1000, 24);
assert.deepEqual(tags.map((tag) => [tag.pos, tag.kinds, tag.row.id, tag.hits.length]),
  [[100, ["person", "motion"], "c", 2], [300, ["vehicle"], "e", 1]]);

// Only tags starting near the view are grouped at all.
assert.deepEqual(detectionTags(tagged, (start) => 400 - start / 1000, 24, 110, 200)
  .map((tag) => [tag.row.id, tag.hits.length]), [["c", 1]]);

// With nothing picked, the ruler borrows a row without selecting it, and then holds still.
const dead = { ...next, id: "dead", playable: false };
assert.equal(rulerRow([dead, other, next], null, null), other);
assert.equal(rulerRow([other, next], next, other), next);
assert.equal(rulerRow([other, next, row], null, row), row);
assert.equal(rulerRow([other, next], null, row), next); // same camera
assert.equal(rulerRow([other], null, row), other);
assert.equal(rulerRow([dead], null, row), null);

const saved = new Map();
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, String(value)),
};
assert.equal(readZoom(), 2);
saveZoom(0);
assert.equal(readZoom(), 0);
saved.set([...saved.keys()][0], "99");
assert.equal(readZoom(), 2);
delete globalThis.localStorage;

const store = new StaminaStore({});
store.buckets.set("day", { events });
assert.deepEqual(store.events, [next]);
store.allRecordings = true;
store.timeline = true;
store.selectEvent(row.id);
assert.equal(store.events.length, 4);
assert.equal(store.hasAdjacentEvent(1), false);
assert.equal(store.stepEvent(-1), true);
assert.equal(store.selectedEvent, next);
assert.equal(store.stepEvent(1), true);
assert.equal(store.selectedEvent, row);

// A late URL for the same file must never undo the user's most recent seek.
const video = { load() {}, play() {}, removeAttribute() {}, currentTime: 0 };
const source = new PlaybackSource({ video, overlay: { show() {} } });
const requests = [];
source.api = { streamUrl: () => new Promise((resolve) => requests.push(resolve)) };
source.reset({ event: row, stream: "sub" });
source._route = "remux";
const first = source.open({ seek: 60 });
const last = source.open({ seek: 120 });
requests[1]({ url: "last" });
await last;
requests[0]({ url: "first" });
await first;
assert.equal(video.src, "last");
assert.equal(source.displayTime, 120);
source.destroy();
