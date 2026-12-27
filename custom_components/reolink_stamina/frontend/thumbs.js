/**
 * Small pictures beside the rows of the event list.
 *
 * They are the stills AI search already keeps of detections, and for the other recordings a
 * frame Home Assistant takes from the footage. Nothing here asks the recorder for one. It
 * serves only a few playbacks at once, so Home Assistant takes them one at a time and only
 * while nobody is watching. A row whose picture is on its way is simply asked about again.
 */

import { el, icon } from "./dom.js";

export const THUMB_STYLES = /* css */ `
/* A fixed box whether or not a picture arrives, so no row changes height when one does. It
   takes most of the row, because a person in a small picture is a smudge. */
.thumb {
  position: relative;
  flex: 0 0 auto;
  width: 92px;
  height: 69px;
  border-radius: 9px;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, var(--rv-text) 5%, transparent);
  color: color-mix(in srgb, var(--rv-text-dim) 45%, transparent);
}
.thumb .icon { --mdc-icon-size: 22px; width: 22px; height: 22px; }
.thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.event:has(> .thumb) { padding-block: 5px; padding-inline-start: 6px; }
/* On a phone what was detected sits on the corner of the picture, to leave the room to it. */
@media (max-width: 620px) {
  .thumb ~ .side { gap: 8px; }
  .event:has(> .thumb) { gap: 10px; padding-inline-end: 10px; }
  .thumb + .mark {
    align-self: flex-end; z-index: 1; width: 24px; height: 24px; border-radius: 8px;
    margin: 0 3px 3px -37px;
    background: color-mix(in srgb, var(--mark-tone, var(--rv-tone-neutral)) 28%, var(--rv-surface));
  }
  .thumb + .mark .icon { --mdc-icon-size: 16px; width: 16px; height: 16px; }
}
@media (max-width: 360px) {
  .thumb { width: 76px; height: 57px; }
  .event:has(> .thumb) { gap: 8px; }
  .thumb + .mark { margin-left: -35px; }
}
`;

export function thumbBox() {
  // The row already says what this is a picture of.
  return el("span", { class: "thumb", "aria-hidden": "true" }, icon("mdi:image-outline"));
}

/** `src` is a picture, null when none was saved, or undefined while that is unknown. */
export function setThumb(box, src) {
  if (box.__src === src) return;
  box.__src = src;
  box.title = src === null ? "No picture saved for this recording" : "";
  box.querySelector("img")?.remove();
  if (!src) return;
  const image = el("img", { alt: "", decoding: "async", onerror: () => image.remove() });
  image.src = src;
  box.append(image);
}

/** As many rows as the backend answers at once, about one screen. */
const BATCH = 16;
/** About 6 KB each, so this is a few megabytes at most. */
const KEEP = 500;

/** Requests on their way at once, so a slow answer does not hold up the next screen. */
const LANES = 2;
const AHEAD = 4;

/** How soon to ask again for a picture that is on its way, twice as long each time. */
const AGAIN = 3_000;
const AGAIN_MAX = 60_000;

/**
 * Fetches pictures for the rows on screen, then for the screens either side of it.
 *
 * Nothing is queued. Which rows need one is asked every `wait` ms while the list moves and
 * again after every answer, so rows scrolled past before their turn are never requested, and
 * somebody reading down the list finds the next pictures already there. A flick, where no row
 * stays on screen from one look to the next, asks for nothing until it slows down.
 */
export class Thumbs {
  constructor({ fetch, visible, near = () => [], changed, wait = 40, retry = 30_000 }) {
    Object.assign(this, { fetch, visible, near, changed, wait, retry });
    this._known = new Map();
    this._asked = new Set();
    this._shown = null;
    this._timer = null;
    this._later = null;
    this._lanes = 0;
    this._blocked = 0;
  }

  /** A row that is still being recorded can gain a picture, so "none" holds until it grows. */
  get(event) {
    const known = this._current(event);
    return known?.again ? undefined : known?.src;
  }

  /** Whether the row shows a close-up rather than all the camera saw. */
  zoomed(event) {
    return Boolean(this._current(event)?.zoomed);
  }

  _current(event) {
    const known = this._known.get(event.id);
    return known && (known.src || known.end === event.end) ? known : undefined;
  }

  /** Whether there is a reason to ask about this row now. */
  _due(event) {
    const known = this._current(event);
    return !this._asked.has(event.id) && (!known || (known.again > 0 && known.again <= Date.now()));
  }

  /** The rows on screen may have changed. */
  poke() {
    this._timer ??= setTimeout(() => {
      this._timer = null;
      this._look();
    }, Math.max(this.wait, this._blocked - Date.now()));
  }

  stop() {
    clearTimeout(this._timer);
    clearTimeout(this._later);
    this._timer = this._later = null;
    this._shown = null;
  }

  _look() {
    // Still leaving the search host alone: ask again when that is over, whatever moved since.
    if (this._blocked > Date.now()) return this.poke();
    const visible = this.visible();
    const before = this._shown;
    this._shown = new Set(visible.map((event) => event.id));
    if (before?.size && visible.length && !visible.some((event) => before.has(event.id))) return this.poke();
    const wanted = (events) => events.filter((event) => this._due(event));
    while (this._lanes < LANES && this._blocked <= Date.now()) {
      const events = wanted(visible);
      // What is on screen never waits for a full request, and what is not never delays it.
      if (!events.length && !this._asked.size) {
        const ahead = wanted(this.near());
        // A few at a time, rather than one request for every row that scrolls into reach.
        if (ahead.length >= AHEAD) events.push(...ahead);
      }
      if (!events.length) return this._askAgain(visible);
      this._load(events.slice(0, BATCH));
    }
  }

  /** Come back for the pictures on screen that are on their way. */
  _askAgain(visible) {
    const times = visible.map((event) => this._current(event)?.again).filter(Boolean);
    clearTimeout(this._later);
    if (times.length) this._later = setTimeout(() => this.poke(), Math.max(0, Math.min(...times) - Date.now()));
  }

  async _load(events) {
    this._lanes += 1;
    for (const { id } of events) this._asked.add(id);
    try {
      const { images, coming = [], zoomed = [] } = await this.fetch(events.map((event) => event.id));
      for (const { id, end } of events) {
        const tries = (this._known.get(id)?.tries || 0) + 1;
        const again = !images[id] && coming.includes(id)
          ? Date.now() + Math.min(AGAIN_MAX, AGAIN * 2 ** (tries - 1)) : 0;
        this._known.delete(id);
        this._known.set(id, { src: images[id] || null, end, again, tries, zoomed: zoomed.includes(id) });
      }
      for (const id of this._known.keys()) {
        if (this._known.size <= KEEP) break;
        this._known.delete(id);
      }
    } catch (err) {
      // Decoration on a list that works without it. Leave the search host alone for a while.
      console.debug("Thumbnails unavailable", err);
      this._blocked = Date.now() + this.retry;
    }
    for (const { id } of events) this._asked.delete(id);
    this._lanes -= 1;
    this.changed();
    if (this._timer) return;
    if (this._blocked > Date.now()) this.poke();
    else if (this._shown) this._look();
  }
}
