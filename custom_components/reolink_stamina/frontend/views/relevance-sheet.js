/**
 * Why one row was marked, or was not, and the paging between the detections inside it.
 *
 * Its own element rather than a section of the list, because the two answer different
 * questions and shared only a store: the list is a scroller of hundreds of rows reconciled
 * on every patch, and this is one dialog rendered when somebody asks for it. Keeping them
 * together meant every change to a bar chart risked the scroll position of the list.
 *
 * A sheet rather than a popover: positioned against a row inside a scroller, a popover gets
 * clipped by the scroller sooner or later, and on a phone a sheet is what people expect.
 */

import { adoptStyles, el, icon } from "../dom.js";
import { SHARED } from "../theme.js";
import { addDays, formatDayLabel, isoDate, parseIsoDate, stateWords } from "../format.js";
import { tellStory } from "../story.js";
import { timelineClocks } from "../timeline.js";

/** Counted afresh every night, so an hour old is as good as new. */
const LEARNED_FOR_MS = 3_600_000;

const STYLES = /* css */ `
:host { display: contents; }

/*
 * Read from the top: what happened and whether it matters, when this camera is usually busy,
 * what was different, what was not, and how the house was. Orange only ever means "not how it
 * usually is", so an ordinary event has none.
 */
.sheet {
  width: min(560px, calc(100vw - 28px));
  max-height: min(86vh, 820px);
  padding: 0;
  border: 1px solid var(--rv-line);
  border-radius: var(--rv-radius);
  background: var(--rv-surface);
  color: var(--rv-text);
  box-shadow: var(--rv-shadow-lifted);
  overflow: hidden;
}
  /*
   * The flex column and "min-height: 0" below are what make the body scroll in Safari, which
   * gives the scrolling child its full content height otherwise and lets the dialog clip it.
   *
   * Scoped to [open], and that matters: a dialog's "display: none" while closed comes from
   * the browser's own stylesheet, so setting a display here unconditionally overrides it and
   * the dialog never goes away again.
   */
.sheet[open] { display: flex; flex-direction: column; }
.sheet::backdrop { background: rgba(0, 0, 0, 0.42); }
/* The dialog takes focus itself so the close button does not open with a ring around it.
   Safari then draws the ring around the whole modal, which is never useful: a dialog is not
   a control, and everything inside it that is keeps its own. */
.sheet:focus, .sheet:focus-visible { outline: none; }

/*
 * Full-screen on a phone. A dialog inset by fourteen pixels on a 390px screen is a box with a
 * sliver of dimmed panel around it — the inset reads as an accident rather than as a frame,
 * and it costs the width the content actually wanted.
 */
@media (max-width: 700px) {
  .sheet {
    /* Fixed rather than covering the screen by size alone: a modal dialog is centred by the
       browser, and one exactly as tall as the viewport still moves when the keyboard opens. */
    position: fixed;
    inset: 0;
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0;
    border: 0;
    border-radius: 0;
    /* Being placed against the viewport is also how it escapes the offset Home Assistant's
       layout starts at, so at this size nothing is holding it off the status bar but this —
       the same case the full-screen player already handles. Without it the date and the close
       button sit under the clock. */
    padding: var(--rv-safe-top) var(--rv-safe-right) var(--rv-safe-bottom) var(--rv-safe-left);
  }
}

.sheet__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}
/*
 * A segment holds whatever fired inside it, so a busy evening is one row with three
 * detections in it. Stacked, they were a long scroll with no sense of how many there were
 * or which one you were on; paged, the count is stated and each one gets the whole sheet.
 */
.sheet__foot {
  flex: 0 0 auto;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 24px 16px;
  border-top: 1px solid var(--rv-line);
}
.sheet__foot[hidden] { display: none; }
.sheet__count { font-size: 0.78rem; color: var(--rv-text-dim); font-variant-numeric: tabular-nums; }
.sheet__pager { display: flex; gap: 8px; }

.sheet__head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 16px;
  padding: 20px 24px 0;
}
.sheet__when { font-size: 0.84rem; color: var(--soft); }
.sheet__close {
  border: 0; background: none; color: var(--rv-text-dim); cursor: pointer;
  padding: 4px; border-radius: 50%; display: inline-flex; flex: 0 0 auto;
}
.sheet__close:hover { background: color-mix(in srgb, var(--rv-text) 10%, transparent); }

/* The sheet with nothing to show, made to look like a state rather than a failure. */
.blank { padding: 30px 24px 34px; text-align: center; }
.blank .icon {
  --mdc-icon-size: 30px; width: 30px; height: 30px;
  color: color-mix(in srgb, var(--rv-text-dim) 60%, transparent);
}
.blank__body { margin-top: 12px; font-size: 0.9rem; }
.blank__aside {
  margin-top: 8px; font-size: 0.8rem; color: var(--rv-text-dim);
  max-width: 42ch; margin-inline: auto;
}

/* Sentences rather than captions, so they are easier to read than a theme's dimmest text. */
:host { --soft: color-mix(in srgb, var(--rv-text) 74%, var(--rv-surface)); }
:host { --odd: #ff9f43; --usual: color-mix(in srgb, var(--rv-ok) 70%, var(--rv-text-dim)); }
.verdict { padding: 6px 24px 18px; }
.headline { margin: 0; font-size: 1.32rem; line-height: 1.28; font-weight: 650; letter-spacing: -0.01em; text-wrap: balance; }
.verdict__line {
  display: flex; gap: 10px; margin-top: 12px; padding: 10px 12px; border-radius: 10px;
  background: color-mix(in srgb, var(--rv-text) 7%, transparent); font-size: 0.9rem; line-height: 1.5;
}
.dot { flex: none; width: 9px; height: 9px; margin-top: 0.42em; border-radius: 50%; background: var(--usual); }
.dot[data-odd="true"] { background: var(--odd); }

.section { padding: 16px 24px 18px; border-top: 1px solid var(--rv-line); }
.section__title { margin: 0 0 8px; font-size: 0.92rem; font-weight: 600; }
.fact { display: flex; gap: 11px; padding: 6px 0; }
.fact b { display: block; font-size: 0.92rem; font-weight: 600; }
.fact span:not(.dot) { display: block; font-size: 0.86rem; line-height: 1.45; color: var(--soft); }

.hours { display: flex; align-items: flex-end; gap: 2px; height: 116px; padding-top: 24px; border-bottom: 1px solid var(--rv-line); }
.hours i {
  position: relative; flex: 1; min-height: 2px; border-radius: 3px 3px 0 0;
  background: color-mix(in srgb, var(--rv-text) 26%, var(--rv-surface));
}
.hours i[data-me="true"] { background: var(--rv-text); min-height: 4px; }
.hours i[data-me="true"][data-odd="true"] { background: var(--odd); }
.hours i[data-me="true"]::after {
  content: "This one"; position: absolute; bottom: calc(100% + 5px); left: 50%; transform: translateX(-50%);
  white-space: nowrap; font: 600 0.76rem var(--ha-font-family-body, Roboto, system-ui, sans-serif); font-style: normal; color: var(--rv-text);
}
/* Held inside the chart at either end of the day. */
.hours i[data-me="true"]:nth-child(-n+2)::after { left: 0; transform: none; }
.hours i[data-me="true"]:nth-child(n+23)::after { left: auto; right: 0; transform: none; }
.hours__axis { display: flex; justify-content: space-between; margin-top: 4px; font-size: 0.76rem; color: var(--soft); }
.hours--waiting { border-color: transparent; }

.house { display: flex; flex-wrap: wrap; gap: 8px; }
.house span { padding: 4px 12px; border: 1px solid var(--rv-line); border-radius: var(--rv-radius-pill); font-size: 0.84rem; }
.house span[data-odd="true"] { border-color: var(--odd); }
.house__note { margin: 8px 0 0; font-size: 0.84rem; color: var(--soft); }

.note {
  margin: 0; padding: 14px 24px 20px; border-top: 1px solid var(--rv-line);
  font-size: 0.82rem; line-height: 1.55; color: var(--soft);
}
.note b { color: var(--rv-text); font-weight: 600; }

@media (max-width: 620px) {
  .sheet__head { padding: 14px 16px 0; }
  .sheet__foot { padding: 10px 16px 14px; }
  .verdict, .section, .note { padding-left: 16px; padding-right: 16px; }
}
`;

export class RelevanceSheet extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + STYLES);
    this._built = false;
    /** What each camera has learned, by target key, for as long as the panel is open. */
    this._learned = new Map();
  }

  set store(store) {
    this._store = store;
  }

  /** Open the sheet for one row. */
  open(event) {
    if (!this._built) this._build();
    this._showDetail(event);
  }

  _build() {
    this._detailHead = el("div", { class: "sheet__headwrap" });
    this._detailBody = el("div", { class: "sheet__scroll" });
    this._detailFoot = el("div", { class: "sheet__foot", hidden: true });

    this._detail = el(
      "dialog",
      {
        class: "sheet",
        // showModal focuses the first focusable child, which would open the sheet with a ring
        // around its close button. The dialog takes focus itself instead.
        tabindex: "-1",
        autofocus: true,
        // Left and right page through a segment that holds several detections, because
        // reaching for a footer button to compare two of them is the wrong amount of work.
        onkeydown: (keyEvent) => {
          if (keyEvent.key === "ArrowLeft") this._page(-1);
          if (keyEvent.key === "ArrowRight") this._page(1);
        },
      },
      this._detailHead,
      this._detailBody,
      this._detailFoot
    );

    this.shadowRoot.append(this._detail);
    this._built = true;
  }

  _showDetail(event) {
    const store = this._store;
    this._sheet = {
      event,
      known: store.relevanceFor(event.entry_id, event.channel),
      found: store.eventRelevance(event),
      at: 0,
    };

    this._renderDetail();
    this._detail.showModal();
    this._detail.focus();
    // The dialog is kept between rows, and with it how far down the last one was read.
    this._detailBody.scrollTop = 0;
    this._learn(event);
  }

  /** The camera's own history, for the chart and the counts. The rest is on screen meanwhile. */
  async _learn(event) {
    const key = `${event.entry_id}:${event.channel}`;
    const known = this._learned.get(key);
    if (known && Date.now() - known.at < LEARNED_FOR_MS) return;
    let kinds = [];
    try {
      const learned = await this._store.api.relevanceProfile([{ entryId: event.entry_id, channel: event.channel }]);
      kinds = learned.kinds || [];
      this._learned.set(key, { at: Date.now(), kinds, days: learned.coverage?.days || 0 });
    } catch (err) {
      console.debug("Camera history unavailable", err);
      this._learned.set(key, { at: Date.now() - LEARNED_FOR_MS, kinds: [], days: 0 });
    }
    if (this._sheet?.event === event && this._detail.open) this._renderDetail();
  }

  /** Which camera and when, for the detection being looked at rather than for its recording. */
  _renderHead(event, at) {
    const clocks = timelineClocks(this._store.api?.hass?.locale);
    // A recording filed under one day can hold something seen just before that midnight.
    let day = event.start.slice(0, 10);
    const seen = clocks.date.format(new Date(at));
    if (seen !== clocks.date.format(new Date(event.start))) {
      day = isoDate(addDays(parseIsoDate(day), Date.parse(at) < Date.parse(event.start) ? -1 : 1));
    }
    this._detailHead.replaceChildren(
      el(
        "div",
        { class: "sheet__head" },
        el("div", { class: "sheet__when", text: `${event.camera} · ${formatDayLabel(day)}, ${clocks.clock.format(new Date(at))}` }),
        el(
          "button",
          { class: "sheet__close", "aria-label": "Close", onclick: () => this._detail.close() },
          icon("mdi:close")
        )
      )
    );
  }

  /** Move to another detection inside the same recording, if there is one. */
  _page(step) {
    const sheet = this._sheet;
    if (!sheet || sheet.found.length < 2) return;
    const next = sheet.at + step;
    if (next < 0 || next >= sheet.found.length) return;
    sheet.at = next;
    this._renderDetail();
    this._detailBody.scrollTop = 0;
  }

  /** Draw whichever detection is being looked at, and the footer that moves between them. */
  _renderDetail() {
    const { event, known, found, at } = this._sheet;

    this._renderHead(event, found[at]?.at || event.start);
    this._detailBody.replaceChildren();
    if (!known) {
      this._detailBody.append(
        el("p", { class: "note", text: "Learning what is normal is switched off." })
      );
    } else if (found.length === 0) {
      // A header and one grey line in a 680px sheet reads as a modal that failed to load.
      // The state is legitimate — a stretch of footage the journal has nothing for, or a
      // camera still collecting — and it should look like an answer rather than an absence.
      this._detailBody.append(
        el(
          "div",
          { class: "blank" },
          icon("mdi:timeline-text-outline"),
          el("p", { class: "blank__body", html: this._collectingNote(known) }),
          el("p", {
            class: "blank__aside",
            text:
              "Detections are counted as the sensors report them, which is not always the " +
              "same as what the recorder tagged this recording with.",
          })
        )
      );
    } else {
      this._detailBody.append(...this._detailFor(found[at], known, event));
    }

    // Only when there is somewhere to go: one detection needs no footer saying so.
    this._detailFoot.hidden = found.length < 2;
    if (found.length < 2) return;

    this._detailFoot.replaceChildren(
      el("span", {
        class: "sheet__count",
        text: `Detection ${at + 1} of ${found.length} in this recording`,
      }),
      el(
        "div",
        { class: "sheet__pager" },
        el(
          "button",
          { class: "btn btn--quiet", disabled: at === 0, onclick: () => this._page(-1) },
          icon("mdi:chevron-left"),
          "Previous"
        ),
        el(
          "button",
          {
            class: "btn btn--quiet",
            disabled: at === found.length - 1,
            onclick: () => this._page(1),
          },
          "Next",
          icon("mdi:chevron-right")
        )
      )
    );
  }

  /**
   * What the panel says while a camera has too little behind it to compare anything.
   *
   * Names the requirement that is actually outstanding. It used to recite both — "a
   * fortnight, and a few hundred detections" — at a camera that had four hundred and ninety
   * three of them and was short only of the calendar, which reads as the panel not knowing
   * what it is waiting for.
   */
  _collectingNote(known) {
    const seen = known.coverage || { days: 0, events: 0 };
    const needs = known.needs || null;
    if (!needs) {
      return `Still collecting: <b>${seen.days} days</b> and <b>${seen.events} detections</b> so far.`;
    }

    const shortOfDays = seen.days < needs.days;
    const shortOfEvents = seen.events < needs.events;

    if (shortOfDays && shortOfEvents) {
      return (
        `Still collecting: <b>${seen.days} of ${needs.days} days</b> and ` +
        `<b>${seen.events} of ${needs.events} detections</b>.`
      );
    }
    if (shortOfDays) {
      return (
        `Still collecting: <b>${seen.days} of ${needs.days} days</b>. It has seen ` +
        `${seen.events} detections, which is already enough — a camera needs a full week ` +
        `as well, because a Saturday does not look like a Tuesday.`
      );
    }
    if (shortOfEvents) {
      return (
        `This camera has been watched for <b>${seen.days} days</b> but has seen only ` +
        `<b>${seen.events} of the ${needs.events} detections</b> it needs to be compared ` +
        `against itself.`
      );
    }
    return `Nothing was recorded inside this stretch of footage.`;
  }

  /** One detection, told in words. See `story.js`, which decides all of them. */
  _detailFor(item, known, event) {
    const hass = this._store.api?.hass;
    const learned = this._learned.get(`${event.entry_id}:${event.channel}`);
    const kinds = learned?.kinds || [];
    const clocks = timelineClocks(hass?.locale);
    const hourName = (hour) => {
      const at = new Date(2026, 0, 28, hour);
      const { hourCycle } = clocks.clock.resolvedOptions();
      return hourCycle === "h23" || hourCycle === "h24" ? clocks.clock.format(at)
        : hour === 12 ? "noon" : clocks.clock.format(at).replace(":00", "");
    };
    const story = tellStory(item, {
      camera: event.camera,
      profile: kinds.find((each) => each.kind === item.kind) || null,
      kinds,
      locale: hass?.locale?.language,
      hourName,
      stateWords: (entity, state) => stateWords(hass, entity, state),
    });

    const section = (title, ...children) =>
      el("section", { class: "section" }, el("h3", { class: "section__title", text: title }), ...children);
    const fact = ({ title, text, odd }) =>
      el("div", { class: "fact" }, el("span", { class: "dot", dataset: { odd: String(odd) } }), el("div", {}, el("b", { text: title }), el("span", { text })));

    const blocks = [
      el(
        "div",
        { class: "verdict" },
        el("h2", { class: "headline", text: story.headline }),
        story.line && el(
          "div",
          { class: "verdict__line" },
          el("span", { class: "dot", dataset: { odd: String(story.tone === "look") } }),
          el("span", { text: story.line })
        )
      ),
    ];
    if (story.clock) {
      const most = Math.max(...story.clock.hours, 1);
      blocks.push(section(story.clock.title,
        el("div", { class: "hours", role: "img", "aria-label": `${story.clock.title}, by hour. This one was at ${hourName(story.clock.hour)}.` },
          ...story.clock.hours.map((events, hour) => el("i", {
            dataset: { me: String(hour === story.clock.hour), odd: String(story.clock.odd) },
            style: { height: `${(events / most) * 100}%` },
            title: `${hourName(hour)}: ${events.toLocaleString(hass?.locale?.language)}`,
          }))),
        el("div", { class: "hours__axis", "aria-hidden": "true" }, ...[0, 6, 12, 18, 0].map((hour) => el("span", { text: hourName(hour) })))));
    } else if (!learned) {
      // Its room is kept, so nothing below it jumps when it arrives.
      blocks.push(section("When this camera is busy", el("div", { class: "hours hours--waiting" }), el("div", { class: "hours__axis", text: "Loading…" })));
    }
    if (story.different.length) blocks.push(section("What was different", ...story.different.map(fact)));
    if (story.normal.length) blocks.push(section("What was normal", ...story.normal.map(fact)));
    if (story.house.length) {
      blocks.push(section("The house at that moment",
        el("div", { class: "house" }, ...story.house.map(({ text, odd }) => el("span", { dataset: { odd: String(odd) }, text }))),
        el("p", { class: "house__note", text: story.houseNote })));
    }
    if (item.threshold === null || item.threshold === undefined) {
      blocks.push(el("p", { class: "note", html: this._collectingNote(known) }));
    } else if (story.basis) {
      const months = Math.round(learned.days / 30);
      const span = months >= 2 ? `${months} months` : `${Math.max(1, Math.round(learned.days))} days`;
      blocks.push(el("p", { class: "note", text: `${story.basis} over ${span}.` }));
    }
    return blocks;
  }
}

if (!customElements.get("reolink-relevance-sheet")) {
  customElements.define("reolink-relevance-sheet", RelevanceSheet);
}
