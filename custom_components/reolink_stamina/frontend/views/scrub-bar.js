/**
 * The scrub bar, its buffer, and the detection markers on it.
 *
 * Custom rather than the browser's own control bar, because a native one cannot be overlaid
 * with a marker for where the trigger fired — which is the whole reason the panel draws its
 * own controls.
 *
 * It knows nothing about routes, clips or detections: it is given a position, a length and
 * a list of marks already placed as fractions along itself, and it reports back where the
 * user pointed. Everything about *what* those positions mean stays in the player.
 */

import { el } from "../dom.js";

export const SCRUB_STYLES = /* css */ `
.track {
  position: relative;
  height: 26px;
  display: flex;
  align-items: center;
  cursor: pointer;
  touch-action: none;
}
.track[aria-disabled="true"] { cursor: default; }
/* The bar is thinner than a fingertip, so touches just above and below it count as on it. */
@media (pointer: coarse) {
  .track::before { content: ""; position: absolute; inset: -12px 0 -6px; }
}
.track__rail {
  position: absolute;
  left: 0; right: 0;
  height: 5px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--rv-text) 16%, transparent);
  overflow: hidden;
}
.track__buffer { position: absolute; inset: 0 auto 0 0; background: color-mix(in srgb, var(--rv-text) 14%, transparent); width: 0; }
.track__played { position: absolute; inset: 0 auto 0 0; background: var(--rv-accent); width: 0; }
.track__knob {
  position: absolute;
  width: 13px; height: 13px;
  border-radius: 50%;
  background: var(--rv-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--rv-accent) 28%, transparent);
  transform: translateX(-50%);
  pointer-events: none;
}

/* One marker per detection, so the count in the note below matches the bar. */
.markers { position: absolute; inset: 0; pointer-events: none; }

/* The trigger marker: solid when exact, dashed when estimated, and coloured by what was
   detected — the same tones the row chips use, so a marker and its chip read as the same
   thing. The generic warn colour remains only for a marker that stands for "the trigger
   fired somewhere around here", which belongs to no single detection type. */
.marker {
  position: absolute;
  top: 2px;
  bottom: 2px;
  width: 0;
  border-left: 2px solid var(--marker-tone, var(--rv-warn));
  /* Hoverable, so the tooltip naming what fired here is actually reachable. Scrubbing
     still works through it: the track handles the pointer event and measures against its
     own rect, so which child was hit makes no difference. */
  pointer-events: auto;
}
/* A 2px line is not a hover target; this widens it without moving it. */
.marker::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: -6px;
  width: 13px;
}
.marker[data-exact="false"] { border-left-style: dashed; }
.marker::after {
  content: "";
  position: absolute;
  top: -3px;
  left: -4px;
  width: 6px; height: 6px;
  border-radius: 50%;
  background: var(--marker-tone, var(--rv-warn));
}

.marker[data-tone="person"] { --marker-tone: var(--rv-tone-person); }
.marker[data-tone="vehicle"] { --marker-tone: var(--rv-tone-vehicle); }
.marker[data-tone="animal"] { --marker-tone: var(--rv-tone-animal); }
.marker[data-tone="alert"] { --marker-tone: var(--rv-tone-alert); }
.marker[data-tone="motion"] { --marker-tone: var(--rv-tone-motion); }
.marker[data-tone="neutral"] { --marker-tone: var(--rv-tone-neutral); }

/*
 * A detection the model found unusual keeps its whole marker — line and dot — in the colour
 * of whatever was detected, and the dot is circled in red.
 *
 * The dot used to turn red, which meant the mark could only carry one of the two facts: a red
 * dot said "unusual" and stopped saying "person", and on a vehicle it overwrote the tone the
 * rest of the panel uses for vehicles. A soft band behind the whole marker carried both but
 * read as a smudge at this size. A ring is the third try and the right one: it is a shape
 * rather than a wash, it survives being two pixels wide, and it leaves the fill alone.
 */
.marker[data-unusual="true"]::after {
  /* Circled, not recoloured. The dot keeps the tone that says what was detected and gains a
     ring around it, held off the fill by a gap in the bar's own colour so the two do not
     blend into one bigger dot — the same trick that keeps a marker legible where it crosses
     a line. A ring reads as "this one" at a glance and costs the mark nothing. */
  box-shadow:
    0 0 0 1.5px var(--rv-surface),
    0 0 0 3px var(--rv-tone-alert);
}

/* What the pointer is over: the time of day, and how far in. Above the bar, kept inside it. */
.track__tip {
  position: absolute;
  bottom: calc(100% + 2px);
  left: 0;
  z-index: 2;
  padding: 5px 9px;
  border: 1px solid var(--rv-line);
  border-radius: 8px;
  background: var(--rv-surface);
  color: var(--rv-text);
  box-shadow: var(--rv-shadow-lifted);
  font-size: 0.78rem;
  line-height: 1.35;
  text-align: center;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
/* Under a finger the tip would be under the finger, so it stands clear of it, and larger. */
.track__tip.touch { bottom: calc(100% + 30px); padding: 8px 14px; font-size: 1.05rem; border-radius: 12px; }
.track__tip[hidden] { display: none; }
.track__tip b { font-weight: 650; }
.track__tip span { margin-inline-start: 7px; color: var(--rv-text-dim); }
.track__tip div { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.track__ghost {
  position: absolute; top: 4px; bottom: 4px; width: 2px; margin-left: -1px;
  border-radius: 1px; background: color-mix(in srgb, var(--rv-text) 62%, transparent);
  pointer-events: none;
}
.track__ghost[hidden] { display: none; }
`;

export class ScrubBar {
  /**
   * `onSeek` is called with a fraction of the bar; `onTogglePlay` with nothing.
   *
   * A drag seeks once, on release. Every seek reopens the recording on the recorder, so
   * following the pointer would ask a slow device for dozens of streams nobody watches; the
   * tip says where the release will land instead.
   *
   * `describe` turns seconds along the bar into `{time, offset}` for that tip.
   */
  constructor({ onSeek, onTogglePlay, describe }) {
    this._onSeek = onSeek;
    this._describe = describe || (() => ({ time: "", offset: "" }));
    this._marks = [];
    this._onTogglePlay = onTogglePlay;
    this._enabled = true;
    this._dragging = false;
    this._duration = 0;

    this._buffer = el("div", { class: "track__buffer" });
    this._played = el("div", { class: "track__played" });
    this._knob = el("div", { class: "track__knob" });
    this._markers = el("div", { class: "markers" });
    this._ghost = el("div", { class: "track__ghost", hidden: true });
    this._tip = el("div", { class: "track__tip", role: "tooltip", hidden: true });

    this.element = el(
      "div",
      {
        class: "track",
        role: "slider",
        tabindex: "0",
        "aria-label": "Seek",
        onpointerdown: (pointerEvent) => this._onPointerDown(pointerEvent),
        onpointermove: (pointerEvent) => {
          if (this._dragging || pointerEvent.pointerType !== "touch") this._point(pointerEvent.clientX);
        },
        onpointerleave: () => {
          if (!this._dragging) this._unpoint();
        },
        onkeydown: (keyEvent) => this._onKeydown(keyEvent),
      },
      el("div", { class: "track__rail" }, this._buffer, this._played),
      this._markers,
      this._ghost,
      this._knob,
      this._tip
    );
  }

  /** Whether the bar accepts a seek at all; a download the device will not range-request cannot. */
  setEnabled(enabled) {
    this._enabled = Boolean(enabled);
    this.element.setAttribute("aria-disabled", String(!this._enabled));
  }

  get enabled() {
    return this._enabled;
  }

  /** Where the playhead is, how long the clip is, and how much has arrived — all in seconds. */
  update({ position, duration, buffered }) {
    this._duration = duration;
    const ratio = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
    this._played.style.width = `${ratio * 100}%`;
    if (!this._dragging) this._knob.style.left = `${ratio * 100}%`;
    if (buffered !== null && buffered !== undefined && duration > 0) {
      this._buffer.style.width = `${Math.min(1, Math.max(0, buffered / duration)) * 100}%`;
    }
  }

  /**
   * Put the bar back to the start, with nothing played, buffered or marked.
   *
   * Called the moment the clip changes rather than waiting for the new one to report a
   * time. That report is the first `timeupdate`, which on any route that has to open a
   * stream server-side is several seconds away — and until it arrives the bar would go on
   * showing how far through the *previous* clip the viewer had got, on a clip that is not
   * playing yet. `update` then moves it to wherever playback actually begins.
   */
  reset() {
    this._duration = 0;
    this._played.style.width = "0%";
    this._knob.style.left = "0%";
    // Zeroed here rather than left to `update`, which deliberately leaves the buffer alone
    // when there is nothing to report — so it would otherwise keep the width the previous
    // clip left it at, for as long as the new one has told us nothing.
    this._buffer.style.width = "0%";
    this._marks = [];
    this._markers.replaceChildren();
    this._unpoint();
  }

  /** Marks as `{ratio, tone, exact, unusual, title}`, already placed along the bar. */
  setMarkers(marks) {
    this._marks = marks;
    this._markers.replaceChildren(
      ...marks.map((mark) =>
        el("div", {
          class: "marker",
          dataset: {
            exact: String(Boolean(mark.exact)),
            tone: mark.tone,
            unusual: String(Boolean(mark.unusual)),
          },
          style: { left: `${mark.ratio * 100}%` },
          "aria-label": mark.title,
        })
      )
    );
  }

  _ratioFromPointer(clientX) {
    const rect = this.element.getBoundingClientRect();
    return rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  }

  /** Say what is under the pointer, and while dragging bring the knob along. */
  _point(clientX) {
    const width = this.element.clientWidth;
    if (!this._enabled || !(this._duration > 0) || !width) return this._unpoint();
    const ratio = Math.min(1, Math.max(0, this._ratioFromPointer(clientX)));
    // The last second cannot be opened, so the tip does not promise it.
    const seconds = Math.min(Math.max(0, this._duration - 1), ratio * this._duration);
    const { time, offset } = this._describe(seconds);
    const mark = this._marks.find((each) => Math.abs(each.ratio - ratio) * width <= 7);
    this._tip.replaceChildren(
      ...(mark?.title ? [el("div", { text: mark.title })] : []),
      el("b", { text: time || offset }),
      ...(time ? [el("span", { text: offset })] : [])
    );
    this._tip.hidden = this._ghost.hidden = false;
    this._ghost.style.left = `${ratio * 100}%`;
    const half = this._tip.offsetWidth / 2;
    this._tip.style.left = `${Math.max(0, Math.min(width - 2 * half, ratio * width - half))}px`;
    if (this._dragging) this._knob.style.left = `${ratio * 100}%`;
  }

  _unpoint() {
    this._tip.hidden = this._ghost.hidden = true;
  }

  _onPointerDown(pointerEvent) {
    if (!this._enabled || pointerEvent.button > 0) return;
    pointerEvent.preventDefault();
    this.element.setPointerCapture(pointerEvent.pointerId);
    this._dragging = true;
    this._tip.classList.toggle("touch", pointerEvent.pointerType === "touch");
    this._point(pointerEvent.clientX);

    const finish = (upEvent) => {
      this._dragging = false;
      this.element.removeEventListener("pointerup", finish);
      this.element.removeEventListener("pointercancel", finish);
      if (upEvent.type === "pointercancel") this._knob.style.left = this._played.style.width;
      else this._onSeek(this._ratioFromPointer(upEvent.clientX));
      if (upEvent.type === "pointercancel" || upEvent.pointerType === "touch") this._unpoint();
    };
    this.element.addEventListener("pointerup", finish);
    this.element.addEventListener("pointercancel", finish);
  }

  /**
   * Arrow keys step along the bar, space plays.
   *
   * Stepping is expressed as a fraction like everything else here, so the player does not
   * have to know that the bar was what moved.
   */
  _onKeydown(keyEvent) {
    const step = keyEvent.shiftKey ? 10 : 2;
    const duration = Math.max(1, this._duration);
    const current = Number.parseFloat(this._played.style.width) / 100 || 0;
    if (keyEvent.key === "ArrowRight") {
      keyEvent.preventDefault();
      this._onSeek(current + step / duration);
    } else if (keyEvent.key === "ArrowLeft") {
      keyEvent.preventDefault();
      this._onSeek(current - step / duration);
    } else if (keyEvent.key === " ") {
      keyEvent.preventDefault();
      this._onTogglePlay();
    }
  }
}
