import { adoptStyles, el, icon } from "../dom.js";
import { SHARED } from "../theme.js";
import {
  ZOOM_MINUTES,
  cameraTrack,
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
  background:var(--rv-surface); }
:host([hidden]) { display:none; }
header { display:flex; align-items:center; gap:4px; padding:4px 8px; border-bottom:1px solid var(--rv-line); }
select { flex:1; min-width:0; color:inherit; background:var(--rv-surface); border:0; font:inherit; }
.track { flex:1; min-height:0; position:relative; overflow:hidden; touch-action:none;
  cursor:grab; user-select:none; font:12px ui-monospace,monospace; }
.track:active { cursor:grabbing; }
.tick,.segment,.needle,.label { position:absolute; }
.tick { left:0; right:0; border-top:1px solid var(--rv-line); }
.tick::before { content:""; position:absolute; width:4px; top:0; height:120px;
  background:repeating-linear-gradient(to bottom,var(--rv-text-dim) 0 1px,transparent 1px 10px); opacity:.5; }
.tick span { position:absolute; top:-8px; left:10px; background:var(--rv-surface); color:var(--rv-text-dim); }
.segment { left:72px; width:10px; background:color-mix(in srgb,var(--rv-accent) 42%,transparent); }
.active { background:var(--rv-accent); }
.label { left:92px; right:4px; padding:4px 6px; border-radius:6px; background:var(--rv-surface-sunken);
  overflow:hidden; white-space:nowrap; text-overflow:ellipsis; text-align:left; font-size:12px; cursor:pointer; }
.label { text-transform: capitalize; }
.label:hover { color:var(--rv-accent); }
.needle { top:50%; left:0; right:0; border-top:2px solid #dc3131; pointer-events:none; }
.needle span { position:absolute; transform:translateY(-50%); padding:4px 7px; background:#c62828; color:white; border-radius:4px; }
footer { display:flex; justify-content:space-between; align-items:center; padding:5px 10px;
  border-top:1px solid var(--rv-line); font-size:13px; color:var(--rv-text-dim); }
footer button { color:var(--rv-accent); padding:6px; }
`;

class RecordingTimeline extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + styles);
    this._zoom = readZoom();
    this._rows = [];
    this._camera = el("select", { "aria-label": "Timeline camera", onchange: () => {
      const row = this._cameras.get(this._camera.value);
      if (row) this._select(row, null);
    } });
    const zoom = (delta, title, name) => el("button", {
      class: "icon-btn", title, "aria-label": title,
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
      class: "icon-btn", title: "Close timeline", "aria-label": "Close timeline",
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
      this._camera.replaceChildren();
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
    this._rows = cameraTrack(store.events, row);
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
    let last = -28;
    for (const { start, end, row } of this._rows) {
      if (end < bottom || start > top) continue;
      const active = row.id === this._playingId;
      nodes.push(el("div", { class: active ? "segment active" : "segment",
        style: { top: y(end) + "px", height: Math.max(2, (end - start) / this._scale) + "px" } }));
      const kinds = (row.kinds || row.triggers || []).filter((kind) => kind !== "timer");
      const pos = y(start) - 26;
      if (!kinds.length || pos < last + 27 || pos > height) continue;
      last = pos;
      nodes.push(el("button", { class: "label", style: { top: pos + "px" },
        text: kinds.join(", "), title: clock.format(start),
        onclick: () => this._select(row, row.all_recordings ? 0 : null) }));
    }
    this._layer.replaceChildren(...nodes);
    const stamp = new Date(this._center).toTimeString().slice(0, 8);
    this._stamp.textContent = recordingAt(this._rows, this._center) ? stamp : stamp + " · Gap";
    this._day.textContent = date.format(this._center);
    this._track.setAttribute("aria-valuemin", this._rows.at(-1).start);
    this._track.setAttribute("aria-valuemax", this._rows[0].end);
    this._track.setAttribute("aria-valuenow", Math.min(this._center, this._rows[0].end));
    this._track.setAttribute("aria-valuetext", this._day.textContent + " " + this._stamp.textContent);
    this._in.disabled = this._zoom === 0;
    this._out.disabled = this._zoom === ZOOM_MINUTES.length - 1;
  }
}

if (!customElements.get("reolink-recording-timeline")) {
  customElements.define("reolink-recording-timeline", RecordingTimeline);
}
