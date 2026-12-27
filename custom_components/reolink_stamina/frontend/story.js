/**
 * What one detection's numbers mean, in the words a person would use.
 *
 * The model counts signals and adds up how rare each one was. Shown as they are, those are
 * names, states and scores that the reader has to turn into an answer themselves. This turns
 * them into the answer: what stood out, what did not, and how the house was at that moment.
 *
 * No element is made here, so the wording can be checked without a browser. Nothing is
 * estimated either: a sentence with a number in it states a count, and where the count is not
 * known the sentence does without it.
 */

import { triggerMeta } from "./format.js";

/** At or past this a signal is part of why an event stands out. The scorer uses the same bar. */
const WORTH_SAYING = 0.5;

const KINDS = {
  person: ["A person", "people", "sightings"],
  vehicle: ["A vehicle", "vehicles", "sightings"],
  animal: ["An animal", "animals", "sightings"],
  motion: ["Motion", "motion", "detections"],
};

function kindWords(kind) {
  const label = triggerMeta(kind).label;
  return KINDS[kind] || [label, `“${label}”`, "detections"];
}

const count = (number, locale) => Number(number).toLocaleString(locale);
const upper = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const listed = (parts) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** "5 seconds", "2 minutes". */
export function spanWords(seconds) {
  const whole = Math.round(seconds);
  if (whole < 1) return "Less than a second";
  if (whole < 90) return `${whole} second${whole === 1 ? "" : "s"}`;
  const minutes = Math.round(whole / 60);
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

/** The shortest run of hours, across midnight if need be, that holds most of the day's events. */
export function busyHours(hours) {
  const total = hours.reduce((sum, hour) => sum + hour.events, 0);
  if (!total) return null;
  for (let length = 1; length <= 17; length += 1) {
    let best = null;
    for (let start = 0; start < 24; start += 1) {
      let held = 0;
      for (let i = 0; i < length; i += 1) held += hours[(start + i) % 24].events;
      if (held >= total * 0.85 && (!best || held > best.held)) best = { start, end: (start + length) % 24, held };
    }
    if (best) return { start: best.start, end: best.end };
  }
  // Spread round the clock: there is no usual time to compare with.
  return null;
}

/** Seconds a duration bucket covers, as `[from, until)`, or null for one that is not a length. */
function bucketSpan(value) {
  const from = Number(/^~(\d+)s$/.exec(value)?.[1]);
  return from ? [from, from * 2] : null;
}

/** The lengths most events have, as `[from, until)` in seconds. */
function usualLength(durations) {
  const lengths = durations.map((each) => ({ ...each, span: bucketSpan(each.value) })).filter((each) => each.span);
  const total = lengths.reduce((sum, each) => sum + each.events, 0);
  if (!total) return null;
  const range = [Infinity, 0];
  let held = 0;
  for (const each of lengths.sort((a, b) => b.events - a.events)) {
    range[0] = Math.min(range[0], each.span[0]);
    range[1] = Math.max(range[1], each.span[1]);
    held += each.events;
    if (held >= total * 0.6) break;
  }
  return range;
}

/** What a household signal was doing: `{text, odd, alarm}`. */
function houseState(term, signal, { camera, stateWords }) {
  const id = signal?.entity_id || "";
  const domain = id.split(".")[0];
  const state = term.label;
  const armed = /^armed_/.test(state) ? upper(state.slice(6).replace(/_/g, " ")) : "";
  if (domain === "alarm_control_panel" || armed || state === "disarmed") {
    const text = armed ? `Alarm set to ${armed}` : state === "disarmed" ? "Alarm off" : `Alarm ${state.replace(/_/g, " ")}`;
    return { text, alarm: Boolean(armed) || state === "triggered" };
  }
  // The camera's own floodlight needs no camera name on its own camera's page.
  const own = camera && term.subject.toLowerCase().startsWith(`${camera.toLowerCase()} `);
  const name = own ? upper(term.subject.slice(camera.length + 1)) : term.subject;
  const words = stateWords?.(id, state) || state.replace(/_/g, " ");
  return { text: /\d/.test(words) ? `${name}: ${words}` : `${name} ${words.toLowerCase()}`, alarm: false };
}

const isDayNight = (term) => term.name === "signal" && /day.?night/i.test(term.subject);

/**
 * One scored detection as a story.
 *
 * `item` is the detection as the panel receives it. `profile` is what its camera has learned
 * about this kind of thing, or null while that is unknown, and `kinds` the same for all kinds.
 * `hourName` names an hour of the day, and `stateWords(entity, state)` says what Home
 * Assistant calls a state.
 */
export function tellStory(item, { camera, profile = null, kinds = [], locale, hourName, stateWords } = {}) {
  const [noun, plural, sightings] = kindWords(item.kind);
  const n = (number) => count(number, locale);
  const term = (name) => item.terms.find((each) => each.name === name);
  const odd = (each) => Boolean(each) && each.contribution >= WORTH_SAYING;
  const total = profile?.events || 0;
  // "1 in 6" while that is easy to picture, and the plain counts once it is not.
  const often = (some, all) => (some / all > 0.66 ? "most" : some / all >= 0.1 ? `1 in ${Math.round(all / some)}` : `${n(some)} of ${n(all)}`);
  /** Each fact: what it is called, its sentence, and how it reads in the headline and verdict. */
  const facts = [];
  const add = (source, title, text, { head, short, theme = source.name, ...rest }) =>
    facts.push({ title, text, head, short, theme, odd: odd(source), weight: source.contribution, ...rest });

  const clock = term("clock");
  const hour = clock ? Number(clock.label.split(":")[0]) : null;
  const hours = profile?.clock?.length === 24 ? profile.clock : null;
  const busy = hours && busyHours(hours);
  if (clock) {
    const here = hours?.[hour].events;
    const between = `between ${hourName(hour)} and ${hourName((hour + 1) % 24)}`;
    const most = busy ? ` Most are between ${hourName(busy.start)} and ${hourName(busy.end)}.` : "";
    let when = "at an unusual hour";
    if (busy) {
      const early = (busy.start - hour + 24) % 24;
      const late = (hour - busy.end + 24) % 24;
      if (early + late < 24) when = early <= late ? "earlier than usual" : "later than usual";
    }
    add(clock, "The hour",
      here === undefined ? (odd(clock) ? "Few are at this time of day." : "A usual time of day.")
        : odd(clock) ? `${here ? `Only ${n(here)}` : "None"} of ${n(total)} ${sightings} were ${between}.${most}`
        : `${n(here)} of ${n(total)} ${sightings} were ${between}.`,
      { head: when, short: "the hour" });
  }

  // The sun and the camera's night mode are the same fact twice, so they are one line.
  const solar = term("solar");
  const mode = item.terms.find(isDayNight);
  const light = [solar, mode].filter(Boolean).sort((a, b) => b.contribution - a.contribution)[0];
  if (light) {
    const phase = solar?.label || (mode.label === "night" ? "after dark" : "in daylight");
    const dark = phase === "after dark";
    // A lit yard keeps its camera in day mode all night, which would read as a contradiction.
    const agrees = mode && (mode.label === "night") === dark;
    const values = mode && profile?.signals?.find((each) => each.label === mode.subject)?.values;
    const all = values?.reduce((sum, each) => sum + each.events, 0) || 0;
    const same = values?.find((each) => each.value === mode.label)?.events || 0;
    const share = agrees && light === mode && all ? `, as in ${often(same, all)} ${sightings}` : "";
    add(light, dark ? "It was dark" : phase === "in daylight" ? "It was daylight" : upper(phase),
      share ? `The camera was in ${mode.label} mode${share}.`
        : odd(light) ? `This camera rarely sees ${plural} ${phase}.` : `That is nothing new for ${plural} here.`,
      { head: `${phase}, which is rare here`, short: "the light" });
  }

  const kind = term("kind");
  if (kind) {
    const everything = kinds.reduce((sum, each) => sum + each.events, 0);
    add(kind, "What it was",
      !everything ? (odd(kind) ? `This camera rarely sees ${plural}.` : `This camera often sees ${plural}.`)
        : odd(kind) || total / everything < 0.02 ? `Only ${n(total)} of ${n(everything)} detections on this camera are ${plural}.`
        : `${upper(plural)} ${plural === "motion" ? "is" : "are"} ${Math.round((total / everything) * 100)}% of what this camera sees.`,
      { head: ", which it rarely sees", short: "what it saw" });
  }

  const duration = term("duration");
  if (duration) {
    const table = profile?.duration || [];
    const usual = usualLength(table);
    // Over before it could be timed is a length too, the shortest there is.
    const lengthOf = (value) => (value === "instant" ? [0, 1] : bucketSpan(value));
    const span = lengthOf(duration.label);
    const longer = Boolean(span && usual) && span[0] >= usual[1];
    const alike = span && usual ? table.filter((each) => {
      const other = lengthOf(each.value);
      return other && (longer ? other[0] >= span[0] : other[0] <= span[0]);
    }).reduce((sum, each) => sum + each.events, 0) : 0;
    const lasted = Number.isFinite(item.duration) && item.duration !== null ? spanWords(item.duration) : "";
    const from = usual && (usual[1] < 90 ? usual[0] : spanWords(usual[0]).toLowerCase());
    const most = usual ? ` Most last ${from} to ${spanWords(usual[1])}.` : "";
    add(duration, lasted && odd(duration) ? `It lasted ${lasted.toLowerCase()}` : "How long it lasted",
      odd(duration) ? (alike ? `Only ${n(alike)} of ${n(total)} were this ${longer ? "long" : "short"}.${most}` : `That is rare here.${most}`)
        : `${lasted || "A usual length"}.${most}`,
      { head: span && usual ? `that lasted ${longer ? "longer" : "less"} than usual` : "of an unusual length", short: "how long it lasted" });
  }

  const before = term("predecessor");
  if (before) {
    const [, gap, other] = /^(\d+)s after (.+)$/.exec(before.label) || [];
    const beside = /^alongside (.+)$/.exec(before.label)?.[1];
    const who = (name) => (name === camera ? "This camera" : name);
    const sentence = other ? `${who(other)} saw something ${spanWords(Number(gap)).toLowerCase()} earlier.`
      : beside ? (beside === camera ? "This camera was already seeing something." : `${beside} saw something at the same moment.`)
      : "No camera saw anything in the 2 minutes before.";
    const seen = odd(before) && total ? ` The same was true for ${before.seen ? `only ${n(before.seen)}` : "none"} of ${n(total)} earlier ${sightings}.` : "";
    const same = (other || beside) === camera;
    add(before, "Just before", sentence + seen, {
      head: same ? "soon after the last one" : other ? `right after ${other}` : beside ? `at the same moment as ${beside}` : "with nothing seen anywhere first",
      short: "what happened just before",
    });
  }

  const day = term("weekend");
  if (day) {
    const name = day.label.replace(/^a /, "");
    const days = `${name}s`;
    add(day, "The day",
      odd(day) ? `Only ${n(day.seen)}${total ? ` of ${n(total)}` : ""} ${sightings} were on ${days}.`
        : day.contribution > 0.2 ? `${upper(days)} are a little quieter than other days.`
        : day.contribution < -0.2 ? `${upper(days)} are busy here.` : `${upper(days)} are like any other day here.`,
      { head: `on ${day.label}, which is rare here`, short: "the day" });
  }

  const looks = term("novelty");
  if (looks) {
    const share = /(\d+)%/.exec(looks.label)?.[1];
    add(looks, "How it looked",
      odd(looks) || Number(share) >= 80 ? `Stranger than ${share}% of recent snapshots from this camera.` : "Close to this camera's usual view.",
      { head: "that looks different from usual", short: "how it looked" });
  }

  const house = [];
  for (const each of item.terms) {
    if (each.name !== "signal" || isDayNight(each)) continue;
    const signal = profile?.signals?.find((one) => one.label === each.subject);
    const state = houseState(each, signal, { camera, stateWords });
    house.push({ text: state.text, odd: odd(each) });
    if (!odd(each)) continue;
    const all = signal?.values.reduce((sum, one) => sum + one.events, 0) || 0;
    add(each, state.text,
      each.seen ? `The same was true for only ${n(each.seen)}${all ? ` of ${n(all)}` : ""} earlier ${sightings}.` : `Never before with ${plural} here.`,
      { head: state.alarm ? `while the alarm was ${state.text.replace(/^Alarm /, "")}` : `with ${state.text}`,
        short: state.text, theme: state.text, alarm: state.alarm });
  }
  const armed = item.terms.some((each) => each.name === "signal" && /^(armed_|triggered)/.test(each.label));

  // Strongest first, which is the order they matter in.
  facts.sort((a, b) => b.weight - a.weight);
  let different = facts.filter((fact) => fact.odd);
  if (item.unusual && !different.length) different = facts.slice(0, 1);
  const normal = facts.filter((fact) => !different.includes(fact));

  // A late hour and the dark are one thing to a reader, so they count and are named once.
  const themes = different.filter((fact) => !(fact.theme === light?.name && different.some((each) => each.theme === "clock")));
  const lead = themes[0] || different[0];
  const place = `${noun} on ${camera}`;
  const headline = item.unusual && lead ? `${place}${lead.head.startsWith(",") ? "" : " "}${lead.head}` : place;

  let tone = "plain";
  let line = "";
  if (item.unusual) {
    const names = themes.map((fact) => fact.short);
    tone = armed || themes.length > 3 ? "look" : "calm";
    if (tone === "look") {
      const alarm = item.terms.find((each) => /^(armed_|triggered)/.test(each.label));
      const others = themes.filter((fact) => !fact.alarm).map((fact) => fact.short);
      line = armed
        ? `Worth a look. The alarm was ${houseState(alarm, null, {}).text.replace(/^Alarm /, "")}${others.length ? `, and ${others.length === 1 ? "one other thing was" : "other things were"} different too: ${listed(others)}` : ""}.`
        : `Worth a look. Several things were different at once: ${listed(names)}.`;
    } else {
      const state = themes.length === 1 && !/^(the|how|what) /.test(names[0]);
      line = `Not an alarm. ${themes.length === 1 && !state ? `Only ${names[0]} was different.` : `Different this time: ${listed(names)}. The rest is normal.`}`;
    }
  } else if (item.threshold !== null && item.threshold !== undefined) {
    line = different.length ? "A little different from usual, but not enough to be marked." : "Nothing stands out. This is what this camera usually sees.";
  }

  const oddHouse = house.some((each) => each.odd);
  return {
    headline,
    tone,
    line,
    clock: hours && { title: `When this camera sees ${plural}`, hours: hours.map((each) => each.events), hour, odd: odd(clock) },
    different,
    normal,
    house,
    houseNote: !house.length ? "" : oddHouse ? "Highlighted: not how it usually is when this camera sees something." : "The same as almost every other time.",
    total,
    basis: total ? `Compared with ${n(total)} earlier ${KINDS[item.kind] ? `${sightings} of ${plural}` : sightings} on this camera` : "",
  };
}
