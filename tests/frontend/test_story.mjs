// What the Unusual sheet says about a detection: the counts it states and the comparisons it makes.
import assert from "node:assert/strict";
import { stateWords } from "../../custom_components/reolink_stamina/frontend/format.js";
import { busyHours, spanWords, tellStory } from "../../custom_components/reolink_stamina/frontend/story.js";

const hourName = (hour) => `${hour}h`;
const hours = (fill) => Array.from({ length: 24 }, (_, hour) => ({ hour, events: fill(hour) }));
const daytime = hours((hour) => (hour >= 8 && hour < 20 ? 100 : 1));
const term = (name, label, contribution, extra = {}) => ({ name, label, contribution, seen: 0, subject: "", ...extra });
const profile = {
  kind: "person", events: 1212, clock: daytime,
  duration: [{ value: "~4s", events: 900 }, { value: "~8s", events: 280 }, { value: "~32s", events: 32 }],
  signals: [
    { entity_id: "alarm_control_panel.home", label: "Home", values: [{ value: "disarmed", events: 99 }, { value: "armed_away", events: 1 }] },
    { entity_id: "binary_sensor.door", label: "Front Door", values: [{ value: "off", events: 95 }, { value: "on", events: 5 }] },
  ],
};
const known = { camera: "Yard", profile, kinds: [profile, { kind: "motion", events: 1212 }], locale: "en-US", hourName,
  stateWords: (id, state) => (id === "binary_sensor.door" ? { off: "Closed", on: "Open" }[state] : "") };
const item = (terms, extra) => ({ kind: "person", duration: 5, unusual: true, threshold: 1.4, terms, ...extra });

// The hour: how many there were, when most are, and which side of that this one is.
{
  const story = tellStory(item([term("clock", "05:42", 3), term("solar", "after dark", 1.2), term("duration", "~4s", -2)]), known);
  assert.equal(story.headline, "A person on Yard earlier than usual");
  assert.equal(story.line, "Not an alarm. Only the hour was different.", "the dark is part of the hour");
  assert.equal(story.tone, "calm");
  assert.deepEqual(story.different.map((fact) => fact.title), ["The hour", "It was dark"]);
  assert.equal(story.different[0].text, "Only 1 of 1,212 sightings were between 5h and 6h. Most are between 8h and 19h.");
  assert.deepEqual([story.clock.title, story.clock.hour, story.clock.odd], ["When this camera sees people", 5, true]);
  assert.equal(story.normal[0].text, "5 seconds. Most last 4 to 8 seconds.");
  assert.equal(tellStory(item([term("clock", "21:10", 3)]), known).headline, "A person on Yard later than usual");
}

// An armed alarm is worth a look, however little else is different, and says so first.
{
  const alarm = term("signal", "armed_away", 4, { subject: "Home", seen: 1 });
  const story = tellStory(item([alarm, term("clock", "12:00", -1), term("signal", "off", -0.6, { subject: "Front Door" })]), known);
  assert.equal(story.headline, "A person on Yard while the alarm was set to Away");
  assert.equal(story.tone, "look");
  assert.equal(story.line, "Worth a look. The alarm was set to Away.");
  assert.equal(story.different[0].text, "The same was true for only 1 of 100 earlier sightings.");
  assert.deepEqual(story.house, [{ text: "Alarm set to Away", odd: true }, { text: "Front Door closed", odd: false }]);
}

// Length: this long or longer, this short or shorter, against what most are.
{
  const long = tellStory(item([term("duration", "~32s", 2)], { duration: 40 }), known).different[0];
  assert.deepEqual([long.title, long.text], ["It lasted 40 seconds", "Only 32 of 1,212 were this long. Most last 4 to 8 seconds."]);
  assert.match(tellStory(item([term("duration", "~1s", 2)], { duration: 1 }), known).headline, /that lasted less than usual$/);
  // Too short to time is short, and one that never ended has no length to compare.
  assert.match(tellStory(item([term("duration", "instant", 2)], { duration: 0 }), known).headline, /that lasted less than usual$/);
  assert.match(tellStory(item([term("duration", "open", 2)], { duration: null }), known).headline, /of an unusual length$/);
  const slow = { ...known, profile: { ...profile, duration: [{ value: "~64s", events: 900 }] } };
  assert.match(tellStory(item([term("duration", "~1s", 2)], { duration: 1 }), slow).different[0].text, /Most last 64 seconds to 2 minutes\.$/);
}

// A camera in day mode under a floodlight does not contradict the dark around it.
{
  const lit = { ...profile, signals: [{ entity_id: "select.x", label: "Yard Day night state", values: [{ value: "day", events: 10 }] }] };
  const story = tellStory(item([term("solar", "after dark", 0), term("signal", "day", 0.1, { subject: "Yard Day night state" })]), { ...known, profile: lit });
  assert.ok(![...story.different, ...story.normal].some((fact) => /day mode/.test(fact.text)));
  assert.equal(story.house.length, 0, "and it is not listed twice");
}

// Not marked, still learning, and nothing learned yet.
{
  const calm = [term("clock", "12:00", -1)];
  assert.match(tellStory(item(calm, { unusual: false }), known).line, /^Nothing stands out/);
  assert.match(tellStory(item([term("clock", "03:00", 2)], { unusual: false }), known).line, /not enough to be marked/);
  assert.equal(tellStory(item(calm, { unusual: false, threshold: null }), known).line, "");
  const bare = tellStory(item([term("clock", "03:00", 2), term("kind", "Person", 1), term("weekend", "a Sunday", 1, { seen: 3 })]), { camera: "Yard", hourName });
  assert.equal(bare.clock, null);
  assert.ok(!/undefined|NaN|null/.test(JSON.stringify([bare.headline, bare.line, bare.different, bare.normal])), JSON.stringify(bare));
}

// The usual hours may run across midnight, or there may be none.
assert.deepEqual(busyHours(hours((hour) => (hour >= 22 || hour < 3 ? 50 : 0))), { start: 22, end: 3 });
assert.equal(busyHours(hours(() => 10)), null);
assert.equal(busyHours(hours(() => 0)), null);
assert.deepEqual([0.4, 1, 72, 300, 9000].map(spanWords), ["Less than a second", "1 second", "72 seconds", "5 minutes", "3 hours"]);

// Home Assistant names the states it knows; the ranges numbers are counted in are left alone.
const hass = { states: { "binary_sensor.door": {} }, formatEntityState: (_, state) => (state === "off" ? "Closed" : state) };
assert.equal(stateWords(hass, "binary_sensor.door", "off"), "Closed");
assert.equal(stateWords(hass, "binary_sensor.door", "12 to 18"), "");
assert.equal(stateWords(hass, "binary_sensor.gone", "off"), "");
assert.equal(stateWords(undefined, "binary_sensor.door", "off"), "");
console.log("  ok story");
