import { adoptStyles, el, icon } from "../dom.js";
import { SHARED } from "../theme.js";
import { triggerMeta } from "../format.js";
import {
  ZOOM_MINUTES,
  cameraTrack,
  coverage,
  detectionTags,
  readZoom,
  recordingAt,
  saveZoom,
  timeAt,
} from "../timeline.js";

const MINUTE = 60000;
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const styles = `
:host { display:flex; flex-direction:column; min-height:0; min-width:0;
  background:var(--rv-surface); container-type:inline-size; }
:host([hidden]) { display:none; }
header { display:flex; align-items:center; gap:2px; padding:2px 4px; border-bottom:1px solid var(--rv-line); }
select { flex:1; min-width:0; color:inherit; background:var(--rv-surface); border:0; font:inherit;
  text-overflow:ellipsis; }
.track { flex:1; min-height:0; position:relative; overflow:hidden; touch-action:none;
  cursor:grab; user-select:none; font:11px ui-monospace,monospace; }
.track:active { cursor:grabbing; }
.tick,.segment,.needle,.tag { position:absolute; }
.tick { left:0; right:0; border-top:1px solid var(--rv-line); }
.tick::before { content:""; position:absolute; width:4px; top:0; height:120px;
  background:repeating-linear-gradient(to bottom,var(--rv-text-dim) 0 1px,transparent 1px 10px); opacity:.5; }
.tick span { position:absolute; top:-7px; left:7px; background:var(--rv-surface); color:var(--rv-text-dim); }
.segment { left:64px; width:14px; border-radius:3px;
  background:color-mix(in srgb,var(--rv-accent) 42%,var(--rv-surface)); }
.segment.active { background:var(--rv-accent); }
.tag { left:82px; display:flex; gap:2px; padding:0; border-radius:var(--rv-radius-pill); }
.tag .chip { width:22px; height:22px; padding:0; justify-content:center; font-size:10px; }
.tag .icon { --mdc-icon-size:15px; width:15px; height:15px; }
.tag.active .chip { box-shadow:inset 0 0 0 1.5px currentColor; }
.needle { top:50%; left:0; right:0; border-top:2px solid #dc3131; pointer-events:none; }
.needle span { position:absolute; transform:translateY(-50%); padding:3px 4px; background:#c62828;
  color:white; border-radius:4px; text-align:center; }
.needle span[data-gap]::after { content:"Gap"; display:block; }
footer { display:flex; justify-content:space-between; align-items:center; padding:5px 10px;
  border-top:1px solid var(--rv-line); font-size:13px; color:var(--rv-text-dim); }
footer button { color:var(--rv-accent); padding:6px; white-space:nowrap; }
/* The narrow column: the camera and close share a row, zoom takes the next. */
@container (max-width: 230px) {
  header { flex-wrap:wrap; justify-content:center; }
  header select { flex-basis:calc(100% - 34px); }
  header .icon-btn { width:32px; height:32px; }
  header .close { order:1; }
  header .zoom { order:2; }
  footer { flex-wrap:wrap; justify-content:space-around; padding:3px 4px; font-size:12px; }
  footer span { flex-basis:100%; text-align:center; }
  footer button { padding:4px 2px; }
}
`;

class RecordingTimeline extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + styles);
    this._zoom = readZoom();
    this._rows = [];
    this._blocks = [];
    this._camera = el("select", { "aria-label": "Timeline camera", onchange: () => {
      const row = this._cameras.get(this._camera.value);
      if (row) this._select(row, null);
    } });
    const zoom = (delta, title, name) => el("button", {
      class: "icon-btn zoom", title, "aria-label": title,
      onclick: () => this._changeZoom(delta),
    }, icon(name));
    this._in = zoom(-1, "Zoom in", "mdi:magnify-plus-outline");
    this._out = zoom(1, "Zoom out", "mdi:magnify-minus-outline");
    this._layer = el("div");
    this._stamp = el("span");
    this._track = el("div", {
      class: "track", tabindex: "0", role: "slider", "aria-orientation": "vertical",
      "aria-label": "Recording time",
      onpointerdown: (e) => this._down(e),
      onpointermove: (e) => this._move(e),
      onpointerup: (e) => this._up(e),
      onpointercancel: () => this._follow(),
      onkeydown: (e) => this._key(e),
    }, this._layer, el("div", { class: "needle" }, this._stamp));
    this._track.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) return this._changeZoom(Math.sign(e.deltaY));
      this._browse(this._center - e.deltaY * (e.deltaMode ? 16 : 1) * this._scale);
    }, { passive: false });
    this._day = el("span");
    const close = el("button", {
      class: "icon-btn close", title: "Close timeline", "aria-label": "Close timeline",
      onclick: () => this.dispatchEvent(new CustomEvent("timeline-close")),
    }, icon("mdi:close"));
    this._now = el("button", { text: "Now playing", onclick: () => this._follow() });
    this._latest = el("button", { text: "Latest", onclick: () => this._select(this._rows[0].row, 0) });
    this.shadowRoot.append(
      el("header", {}, this._camera, this._in, this._out, close),
      this._track,
      el("footer", {}, this._day, this._now, this._latest),
    );
    this._resize = new ResizeObserver(() => this._draw());
  }

  connectedCallback() { this._resize.observe(this._track); }
  disconnectedCallback() {
    this._resize.disconnect();
    this._cancel();
  }

  /** The recording the ruler is drawn around, whether or not it is playing. */
  get row() {
    return this._selected;
  }

  /** `row` places the ruler; `playingId` is the selection, which may be nothing at all. */
  update(store, row, playingId) {
    if (!row) {
      this._cancel();
      this._selected = null;
      this._playingId = null;
      this._rows = [];
      this._blocks = [];
      this._camera.replaceChildren();
      this._camera.title = "";
      this._stamp.removeAttribute("data-gap");
      this._layer.replaceChildren();
      this._stamp.textContent = this._day.textContent = "";
      this._track.inert = true;
      this._now.disabled = this._latest.disabled = this._in.disabled = this._out.disabled = true;
      return;
    }
    this._cameras = new Map();
    for (const event of store.events) {
      const key = store.cameraKey(event.entry_id, event.channel);
      if (event.playable && !this._cameras.has(key)) this._cameras.set(key, event);
    }
    this._camera.replaceChildren(...Array.from(this._cameras, ([value, event]) =>
      el("option", { value, text: event.camera, selected: event.channel === row.channel && event.entry_id === row.entry_id })
    ));
    this._camera.title = row.camera;
    this._rows = cameraTrack(store.events, row);
    this._continuous = store.allRecordings;
    this._blocks = coverage(this._rows, this._continuous);
    this._track.inert = !this._rows.length;
    if (this._selected?.id !== row.id) {
      this._cancel();
      this._center = this._playing = Date.parse(row.start);
    }
    this._selected = row;
    this._playingId = playingId;
    this._now.disabled = playingId !== row.id;
    this._latest.disabled = !this._rows.length;
    this._draw();
  }

  /** Forget where the ruler was, so the next update scrolls to the row it is given. */
  reveal() {
    this._cancel();
    this._selected = null;
  }

  position(id, seconds) {
    if (id !== this._selected?.id || !Number.isFinite(seconds)) return;
    const start = Date.parse(this._selected.start);
    const end = Date.parse(this._selected.end);
    this._playing = start + Math.floor(seconds) * 1000;
    if (!this._browsing && this._selected.all_recordings && this._playing >= end) {
      const next = recordingAt(this._rows, end);
      if (next && next.start > start) {
        this._select(next.row, Math.floor((end - next.start) / 1000));
        return;
      }
    }
    if (!this._browsing && this._center !== this._playing) this._follow();
  }

  get _scale() { return ZOOM_MINUTES[this._zoom] * MINUTE / 120; }

  _changeZoom(delta) {
    this._zoom = Math.max(0, Math.min(ZOOM_MINUTES.length - 1, this._zoom + delta));
    saveZoom(this._zoom);
    this._draw();
  }

  _cancel() {
    clearTimeout(this._timer);
    this._drag = null;
    this._browsing = false;
  }

  _follow() {
    this._cancel();
    this._center = this._playing;
    this._draw();
  }

  _down(e) {
    if (e.button !== 0 || !e.isPrimary || e.target.closest("button")) return;
    this._cancel();
    this._browsing = true;
    this._track.setPointerCapture(e.pointerId);
    this._drag = { id: e.pointerId, y: e.clientY, center: this._center };
  }

  _move(e) {
    if (this._drag?.id !== e.pointerId) return;
    this._pan(this._drag.center + (e.clientY - this._drag.y) * this._scale);
  }

  _up(e) {
    if (this._drag?.id !== e.pointerId) return;
    if (Math.abs(e.clientY - this._drag.y) < 4) {
      const box = this._track.getBoundingClientRect();
      this._pan(timeAt(this._drag.center, e.clientY - box.top - box.height / 2, this._scale));
    } else this._move(e);
    this._drag = null;
    this._commit();
  }

  _key(e) {
    if (e.target !== this._track) return;
    const step = e.shiftKey ? MINUTE : 1000;
    const target = {
      ArrowUp: this._center + step, ArrowDown: this._center - step,
      Home: this._rows.at(-1).start, End: this._rows[0].end - 1000,
    }[e.key];
    if (target === undefined) return;
    e.preventDefault();
    this._browse(target);
  }

  _pan(time) {
    this._center = Math.max(this._rows.at(-1).start, Math.min(this._rows[0].end - 1, time));
    this._draw();
  }

  _browse(time) {
    this._browsing = true;
    this._pan(time);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._commit(), 200);
  }

  _commit() {
    const hit = recordingAt(this._rows, this._center);
    // Leave the ruler in a gap until the user moves it or returns to playback.
    if (hit) this._select(hit.row, Math.floor((this._center - hit.start) / 1000));
  }

  _select(row, seek) {
    this._cancel();
    if (row.id !== this._selected?.id) this._selected = null;
    this.dispatchEvent(new CustomEvent("timeline-seek", { detail: { row, seek } }));
  }

  _draw() {
    if (!this._selected || !this._rows.length) return;
    const height = this._track.clientHeight;
    if (!height) return;
    const top = this._center + height / 2 * this._scale;
    const bottom = this._center - height / 2 * this._scale;
    const y = (time) => (top - time) / this._scale;
    const tick = this._scale * 120;
    const nodes = [];
    const offset = new Date(this._center).getTimezoneOffset() * MINUTE;
    for (let t = Math.ceil((top - offset) / tick) * tick + offset; t >= bottom; t -= tick) {
      nodes.push(el("div", { class: "tick", style: { top: y(t) + "px" } },
        el("span", { text: clock.format(t) })));
    }
    // Events keep a hairline between them; continuous footage runs on unbroken.
    const inset = this._continuous ? 0 : 1;
    const bar = (start, end, name) => {
      if (end < bottom || start > top) return;
      const size = (end - start) / this._scale;
      const trim = size > 4 ? inset : 0;
      nodes.push(el("div", { class: name,
        style: { top: y(end) + trim + "px", height: Math.max(2, size - 2 * trim) + "px" } }));
    };
    for (const { start, end } of this._blocks) bar(start, end, "segment");
    const playing = this._rows.find(({ row }) => row.id === this._playingId);
    if (playing) bar(playing.start, playing.end, "segment active");

    // A tag sits just above the instant its event began.
    const tags = detectionTags(this._rows, (time) => y(time) - 22, 24, -46, height + 24);
    for (const { pos, row, kinds, hits } of tags) {
      if (pos < -22 || pos > height) continue;
      const names = kinds.map((kind) => triggerMeta(kind).label).join(", ");
      const label = `${names} at ${hits.map((hit) => clock.format(hit.start)).join(", ")}`;
      const shown = kinds.length > 3 ? kinds.slice(0, 2) : kinds;
      const active = hits.some((hit) => hit.row.id === this._playingId);
      nodes.push(el("button", {
        class: active ? "tag active" : "tag", style: { top: pos + "px" },
        title: label, "aria-label": label,
        onclick: () => this._select(row, row.all_recordings ? 0 : null),
      },
        ...shown.map((kind) => el("span", { class: "chip", dataset: { tone: triggerMeta(kind).tone } },
          icon(triggerMeta(kind).icon))),
        kinds.length > shown.length &&
          el("span", { class: "chip", text: "+" + (kinds.length - shown.length) })));
    }
    this._layer.replaceChildren(...nodes);
    const stamp = new Date(this._center).toTimeString().slice(0, 8);
    const gap = !recordingAt(this._rows, this._center);
    this._stamp.textContent = stamp;
    this._stamp.toggleAttribute("data-gap", gap);
    this._day.textContent = date.format(this._center);
    this._track.setAttribute("aria-valuemin", this._rows.at(-1).start);
    this._track.setAttribute("aria-valuemax", this._rows[0].end);
    this._track.setAttribute("aria-valuenow", Math.min(this._center, this._rows[0].end));
    this._track.setAttribute("aria-valuetext", this._day.textContent + " " + stamp + (gap ? ", gap" : ""));
    this._in.disabled = this._zoom === 0;
    this._out.disabled = this._zoom === ZOOM_MINUTES.length - 1;
  }
}

if (!customElements.get("reolink-recording-timeline")) {
  customElements.define("reolink-recording-timeline", RecordingTimeline);
}
