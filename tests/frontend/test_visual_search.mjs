// Visual search narrows the filtered list without changing its playback order.
import assert from "node:assert/strict";
import { StaminaApi } from "../../custom_components/reolink_stamina/frontend/api.js";
import { StaminaStore } from "../../custom_components/reolink_stamina/frontend/store.js";
import { rankedMatches, sameScope, searchScope } from "../../custom_components/reolink_stamina/frontend/visual-search.js";

const api = new StaminaApi({ callWS: (payload) => payload });
const store = new StaminaStore(api);
const row = (id, extra = {}) => ({
  id, start: "2026-12-14T13:00:00-07:00", end: "2026-12-14T13:05:00-07:00",
  triggers: ["person"], entry_id: "a", channel: 1, playable: true, ...extra,
});
store.cameras = [{ entry_id: "a", channel: 1 }];
store.buckets.set("one", { events: [
  row("drive"), row("gate"), row("broken", { playable: false }),
  row("hidden", { triggers: ["timer"] }), row("old-camera", { channel: 2 }),
] });
const rows = searchScope(store);
assert.deepEqual([...rows.keys()], ["drive", "gate"]);
assert.deepEqual(await api.visualSearch("white pickup", [...rows.keys()]), {
  type: "reolink_stamina/visual_search", events: ["drive", "gate"], query: "white pickup", verify: false,
});
assert.equal((await api.visualSearch("white pickup", ["gate"], true)).verify, true);

const at = Date.parse("2026-12-14T20:00:00Z") / 1000;
const results = rankedMatches(rows, [
  { id: "gate", at: at + 72 }, { id: "hidden", at }, { id: "drive", at: at + 300 },
  { id: "drive", at: at - 1 }, { id: "gate", at: "bad" }, { id: "drive", at },
]);
assert.deepEqual(results.map(({ row, seek }) => [row.id, seek]), [["gate", 72], ["drive", 0]]);
assert.equal(sameScope(rows, searchScope(store)), true);
assert.equal(sameScope(rows, new Map(rows).set("drive", row("drive", { end: "2026-12-14T20:06:00Z" }))), false);
store.toggleFilter("person");
assert.equal(sameScope(rows, searchScope(store)), false);

const many = Array.from({ length: 2001 }, (_, i) => row(String(i)));
const limited = searchScope({ events: many, isCameraSelected: () => true });
assert.equal(limited.size, 2000);
assert.equal(limited.has("2000"), false);
console.log("  ok visual search");
