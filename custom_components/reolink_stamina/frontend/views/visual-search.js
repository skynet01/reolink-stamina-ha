import { adoptStyles, el, icon } from "../dom.js";
import { formatTime } from "../format.js";
import { SHARED } from "../theme.js";
import { rankedMatches, sameScope, searchScope, SEARCH_LIMIT } from "../visual-search.js";

const STYLES = /* css */ `
:host { display: contents; }
dialog {
  padding: 0; width: min(560px, calc(100vw - 24px)); max-width: none;
  max-height: min(82dvh, 720px); overscroll-behavior: contain;
  border: 1px solid var(--rv-line); border-radius: var(--rv-radius);
  background: var(--rv-surface); color: var(--rv-text); box-shadow: var(--rv-shadow-lifted);
}
dialog::backdrop { background: rgba(0, 0, 0, 0.42); }
form { padding: 10px 18px 14px; }
header { margin: 0 -8px 10px 0; justify-content: space-between; }
input[type=search] {
  flex: 1; min-width: 0; padding: 10px 12px; font: inherit; font-size: 16px;
  background: var(--rv-surface-sunken); color: inherit;
  border: 1px solid var(--rv-line); border-radius: var(--rv-radius-sm);
}
input[type=checkbox] { margin: 0; accent-color: var(--rv-accent); width: 17px; height: 17px; }
label { min-height: 36px; margin-top: 6px; cursor: pointer; }
.privacy { margin-left: 23px; line-height: 1.4; }
.status { background: var(--rv-bg); padding: 12px 18px; line-height: 1.4; }
.result {
  width: 100%; text-align: left; padding: 14px 18px;
  border-top: 1px solid var(--rv-line); overflow-wrap: anywhere;
}
.result:hover, .result[aria-current=true] {
  background: color-mix(in srgb, var(--rv-accent) 10%, transparent);
}
.result:focus-visible { outline-offset: -3px; }
.result .icon { color: var(--rv-accent); }
.meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
.description { margin-top: 6px; line-height: 1.4; }
`;

const PROVIDERS = { clip: "Local search", ollama: "Local Ollama", cloudflare: "Cloudflare" };

class VisualSearch extends HTMLElement {
  _build() {
    this.attachShadow({ mode: "open" });
    adoptStyles(this.shadowRoot, SHARED + STYLES);
    this._query = el("input", {
      type: "search", maxlength: 240, required: true, autofocus: true, autocomplete: "off",
      placeholder: "Cat in the morning", "aria-label": "Describe what you saw",
      oninput: () => this._reset(),
    });
    this._submit = el("button", { type: "submit", class: "btn btn--primary", text: "Search" });
    this._verify = el("input", { type: "checkbox", "aria-describedby": "privacy", onchange: () => this._reset() });
    this._status = el("div", { role: "status", class: "status small" });
    this._results = el("div", { class: "results" });
    this._dialog = el(
      "dialog",
      {
        "aria-labelledby": "search-title",
        onkeydown: (event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            // A native search input would clear the query on the first Escape.
            event.preventDefault();
            this.close();
          }
        },
        oncancel: () => this.close(),
      },
      el("form", { onsubmit: (event) => { event.preventDefault(); this._search(); } },
        el("header", { class: "row" },
          el("h2", { id: "search-title", class: "h2", text: "Search footage" }),
          el("button", { type: "button", class: "icon-btn", "aria-label": "Close search",
            onclick: () => this.close() }, icon("mdi:close"))
        ),
        el("div", { class: "row row--tight" }, this._query, this._submit),
        el("label", { class: "row row--tight" }, this._verify, "Check top matches with a vision model"),
        el("div", { id: "privacy", class: "privacy small dim" })
      ),
      this._status,
      this._results
    );
    this.shadowRoot.append(this._dialog);
  }

  open(store) {
    if (!store.options.visual_search) return;
    if (!this._dialog) this._build();
    this._store = store;
    this.shadowRoot.getElementById("privacy").textContent = store.options.search_cloudflare
      ? "If checked, Stamina may send your search and up to three images to Cloudflare."
      : "Use the vision model on your search host, if available. Cloudflare is off.";
    this._dialog.showModal();
    this.refresh();
    this._query.select();
  }

  close() {
    if (!this._dialog?.open) return;
    this._dialog.close();
    this._verify.checked = false;
    if (this._pending) this._reset();
  }

  refresh() {
    if (!this._dialog?.open) return;
    const rows = searchScope(this._store);
    if (!this._rows || !sameScope(this._rows, rows)) {
      const updated = this._pending || this._results.children.length;
      this._rows = rows;
      this._reset();
      if (updated && rows.size) this._status.textContent = "The event list changed. Search again to include the latest recordings.";
    }
    for (const button of this._results.children) {
      button.setAttribute("aria-current", String(button.dataset.id === this._store.selectedEventId));
    }
  }

  _reset() {
    this._pending = null;
    this._results.replaceChildren();
    const count = this._rows.size;
    this._submit.disabled = !count || !this._query.value.trim();
    this._status.textContent = !count ? "No playable events. Try different filters."
      : count === SEARCH_LIMIT ? "Searching the newest 2,000 events. Narrow the filters to find older footage."
      : `Search ${count} playable event${count === 1 ? "" : "s"} with the current filters.`;
  }

  async _search() {
    this.refresh();
    if (this._submit.disabled) return;
    this._reset();
    const pending = Symbol();
    this._pending = pending;
    const verify = this._verify.checked;
    // Consent covers one submission, even when the dialog stays open.
    this._verify.checked = false;
    this._submit.disabled = true;
    this._status.textContent = verify ? "Searching and checking the top matches..." : "Searching locally...";
    try {
      const response = await this._store.api.visualSearch(this._query.value.trim(), [...this._rows.keys()], verify);
      this.refresh();
      if (this._pending !== pending) return;
      const hits = rankedMatches(this._rows, response.matches);
      const coverage = `${response.indexed} of ${response.eligible ?? this._rows.size} events indexed.`;
      const checked = hits.filter(({ match }) => match.provider !== "clip");
      const rejected = checked.length && checked.every(({ match }) =>
        match.provider === "cloudflare" && /^no:/i.test(match.description));
      const summary = response.eligible === 0 ? "No recordings in that time range. Try another time or camera."
        : !response.indexed ? "No images yet. Search covers new detections after setup."
        : !hits.length ? "No matches. Try a different description."
        : verify && response.provider === "clip" ? "Vision unavailable. Showing local matches."
        : rejected ? "The model ruled out the images it checked. Other results are unverified."
        : "Closest matches first.";
      this._status.textContent = `${coverage} ${summary}`;
      this._results.replaceChildren(...hits.map((hit) => this._result(hit)));
    } catch {
      if (this._pending === pending) this._status.textContent = "Search failed. Check the local search service and try again.";
    } finally {
      if (this._pending === pending) {
        this._pending = null;
        this._submit.disabled = false;
      }
    }
  }

  _result({ row, match, seek }) {
    const at = new Date(match.at * 1000);
    const day = at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return el("button", {
      class: "row result", dataset: { id: row.id },
      "aria-current": String(this._store.selectedEventId === row.id),
      onclick: (event) => {
        this.refresh();
        if (!event.currentTarget.isConnected) return;
        this.close();
        this.dispatchEvent(new CustomEvent("search-seek", { detail: { row, seek } }));
      },
    },
    icon("mdi:play-circle-outline", "icon--lg"),
    el("div", { class: "spacer" },
      el("div", { class: "h3", text: row.camera }),
      el("div", { class: "meta small dim" },
        el("span", { class: "tabular", text: `${day}, ${formatTime(at)}` }),
        el("span", { text: PROVIDERS[match.provider] || "Local search" })
      ),
      match.description && el("div", { class: "description", text: match.description })
    ));
  }
}

if (!customElements.get("reolink-visual-search")) customElements.define("reolink-visual-search", VisualSearch);
