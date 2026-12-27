// Which rows ask for a picture, when they ask, and what the panel remembers about the answer.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { StaminaApi } from "../../custom_components/reolink_stamina/frontend/api.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { Thumbs, thumbsNote } from "../../custom_components/reolink_stamina/frontend/thumbs.js";

mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
console.debug = () => {};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const tick = async (ms) => { mock.timers.tick(ms); await settle(); };
const row = (n, end = "e") => ({ id: `r${n}`, end });
const rows = (from, count) => Array.from({ length: count }, (_, i) => row(from + i));

const asked = [];
let answer = (ids) => Object.fromEntries(ids.map((id) => [id, `data:${id}`]));
let visible = rows(0, 5);
let near = [];
let painted = 0;
const thumbs = new Thumbs({
  fetch: async (ids) => { asked.push(ids); return { images: await answer(ids) }; },
  visible: () => visible,
  near: () => near,
  changed: () => { painted += 1; },
});

// A flick asks for nothing until the list slows down, and then only for what is on screen.
for (let from = 0; from < 200; from += 20) {
  visible = rows(from, 5);
  thumbs.poke();
  await tick(40);
}
assert.deepEqual(asked, [["r0", "r1", "r2", "r3", "r4"]], "only the screen it started from");
asked.length = 0;
visible = rows(300, 5);
thumbs.poke();
await tick(40);
await tick(40);
assert.deepEqual(asked, [["r300", "r301", "r302", "r303", "r304"]]);
assert.equal(thumbs.get(row(300)), "data:r300");

// Reading down the list, every row is asked for while it is still moving.
asked.length = 0;
for (let from = 301; from < 311; from += 1) {
  visible = rows(from, 5);
  thumbs.poke();
  await tick(40);
}
assert.deepEqual(asked.flat(), rows(305, 10).map((each) => each.id));

// Known rows are not asked for again.
asked.length = 0;
thumbs.poke();
await tick(1000);
assert.equal(asked.length, 0);

// The screens either side come after the one on screen, one request at a time.
near = rows(320, 20);
visible = rows(310, 6);
thumbs.poke();
await tick(40);
await settle();
assert.deepEqual(asked.map((ids) => ids.length), [1, 16, 4]);
near = [];

// A tall screen is split in two at most, and rows scrolled away meanwhile are dropped.
asked.length = 0;
const release = [];
answer = (ids) => new Promise((resolve) => { release.push(() => resolve(Object.fromEntries(ids.map((id) => [id, id])))); });
visible = rows(400, 40);
thumbs.poke();
await tick(40);
await tick(40);
assert.deepEqual(asked.map((ids) => ids[0]), ["r400", "r416"]);
visible = rows(500, 3);
thumbs.poke();
await tick(5000);
assert.equal(asked.length, 2, "a third request waits for one of them");
answer = () => ({});
for (const each of release) each();
await tick(40);
assert.deepEqual(asked.slice(2), [["r500", "r501", "r502"]]);

// No picture is an answer too, until a row still being recorded grows.
assert.equal(thumbs.get(row(500)), null);
assert.equal(thumbs.get(row(500, "later")), undefined);

// A search host that is down is left alone for half a minute, however much the list moves.
asked.length = 0;
answer = () => { throw new Error("down"); };
visible = rows(600, 2);
thumbs.poke();
await tick(40);
await tick(40);
assert.equal(asked.length, 1);
for (let i = 0; i < 20; i++) { thumbs.poke(); await tick(1000); }
assert.equal(asked.length, 1);
answer = () => ({ r600: "ok" });
await tick(15_000);
assert.equal(asked.length, 2);
assert.equal(thumbs.get(row(600)), "ok");

// Nothing runs after the list leaves the page.
visible = rows(700, 2);
thumbs.poke();
thumbs.stop();
await tick(60_000);
assert.equal(asked.length, 2);

// What is kept is bounded, oldest out first.
answer = (ids) => Object.fromEntries(ids.map((id) => [id, "x"]));
for (let from = 1000; from < 1800; from += 16) {
  visible = rows(from, 16);
  thumbs.poke();
  await tick(40);
await tick(40);
}
assert.equal(thumbs._known.size, 500);
assert.equal(thumbs.get(row(600)), undefined);
assert.equal(thumbs.get(row(1799)), "x");
mock.timers.reset();

// Off until chosen, and remembered by this browser.
const saved = new Map();
globalThis.localStorage = { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
const store = new StaminaStore({});
assert.equal(store.thumbnails, false);
store._persist();
let again = new StaminaStore({});
again._restore();
assert.equal(again.thumbnails, false);
store.toggleThumbnails();
again = new StaminaStore({});
again._restore();
assert.equal(again.thumbnails, true);

// The reason shown when there can be none.
store.loadingDevices = false;
assert.match(thumbsNote(store), /AI search/);
assert.match(thumbsNote(store), /administrators/);
store.options = { visual_search: true };
assert.equal(thumbsNote(store), "");
store.options = {};
store.deviceError = "offline";
assert.equal(thumbsNote(store), "", "an unreachable backend is not a missing feature");

const api = new StaminaApi({ callWS: async (message) => message });
assert.deepEqual(await api.thumbnails(["a"]), { type: "reolink_stamina/thumbnails", events: ["a"] });
assert.equal((await api.thumbnails(["a"], true)).large, true);

// A picture on its way is asked about again, less and less often, and only while on screen.
{
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
  const calls = [];
  let reply = { images: { b: "x" }, coming: ["a"] };
  let shown = [row(1), row(2)].map((each, i) => ({ ...each, id: "ab"[i] }));
  const list = new Thumbs({ visible: () => shown, changed() {}, fetch: async (ids) => { calls.push(ids); return reply; } });
  list.poke();
  await tick(40);
  assert.equal(list.get(shown[0]), undefined, "not the same as having none");
  assert.equal(list.get(shown[1]), "x");
  const at = [];
  for (let second = 1; second <= 100; second += 1) {
    const before = calls.length;
    await tick(1000);
    if (calls.length > before) at.push(second);
  }
  assert.deepEqual(calls.slice(1), at.map(() => ["a"]));
  assert.equal(at.length, 5, `asked again at ${at}`);
  reply = { images: { a: "y" }, coming: [], zoomed: ["a"] };
  await tick(60_000);
  await tick(40);
  assert.equal(list.get(shown[0]), "y");
  assert.deepEqual(shown.map((event) => list.zoomed(event)), [true, false], "only a close-up is one");
  const total = calls.length;
  await tick(300_000);
  assert.equal(calls.length, total);
  // Given up on: that is an answer.
  shown = [{ id: "c", end: "e" }];
  reply = { images: {}, coming: ["c"] };
  list.poke();
  await tick(40);
  await tick(40);
  reply = { images: {} };
  await tick(4000);
  await tick(40);
  assert.equal(list.get(shown[0]), null);
  list.stop();
  mock.timers.reset();
}
console.log("  ok thumbnails");

// A look that comes due while the search host is being left alone waits for that to be over.
{
  let calls = 0;
  const rows = [{ id: "a", end: 1 }];
  const later = new Thumbs({
    visible: () => rows, changed() {}, wait: 5, retry: 40,
    fetch: async () => { calls += 1; later.poke(); if (calls === 1) throw new Error("busy"); return { images: { a: "x" } }; },
  });
  const { debug } = console;
  console.debug = () => {};
  later.poke();
  await new Promise((resolve) => setTimeout(resolve, 120));
  console.debug = debug;
  assert.equal(calls, 2);
  assert.equal(later.get(rows[0]), "x");
  later.stop();
}
