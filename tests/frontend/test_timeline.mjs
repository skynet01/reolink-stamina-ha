import assert from "node:assert/strict";
import { cameraTrack, readZoom, recordingAt, rulerRow, saveZoom, timeAt } from "../../custom_components/reolink_stamina/frontend/timeline.js";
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
