/** The list of cameras to show, shared by the toolbar and the timeline. */

import { el, icon } from "./dom.js";

export const CAMERA_STYLES = /* css */ `
/* Tight enough that both buttons share a line; they wrap where even that does not fit. */
.pop__foot .btn { white-space: nowrap; padding-inline: 10px; }
/* Gives up rows on a short screen, so the two buttons under them stay on it. */
.cams { max-height: clamp(96px, 100dvh - 320px, 320px); }
.cams__group { font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--rv-text-dim); padding: 10px 6px 4px; }
.cam {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 7px 8px;
  border-radius: var(--rv-radius-sm);
  text-align: left;
  font-size: 0.88rem;
}
.cam-row { display: flex; align-items: center; gap: 4px; }
.cam-row .cam { flex: 1; min-width: 0; }
/* Always shown rather than on hover, which a phone does not have. */
.cam__only {
  flex: 0 0 auto; min-width: 48px; min-height: 34px; padding: 0 8px;
  border-radius: var(--rv-radius-sm); font-size: 0.78rem; font-weight: 600; color: var(--rv-accent);
}
.cam__only:hover:not(:disabled) { background: color-mix(in srgb, var(--rv-accent) 14%, transparent); }
.cam__only:disabled { opacity: 0.35; }
.pop__all[aria-disabled="true"] { opacity: 0.45; }
.cam:hover { background: color-mix(in srgb, var(--rv-accent) 10%, transparent); }
.check {
  width: 18px; height: 18px;
  border-radius: 5px;
  border: 2px solid color-mix(in srgb, var(--rv-text) 32%, transparent);
  display: grid; place-items: center; flex: 0 0 auto;
}
.check[data-state="on"] { background: var(--rv-accent); border-color: var(--rv-accent); color: var(--rv-text-on-accent); }
.check[data-state="off"] .icon { display: none; }
.check .icon { --mdc-icon-size: 13px; width: 13px; height: 13px; }
.pop__foot { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--rv-line); display: flex;
  justify-content: space-between; flex-wrap: wrap; gap: 8px; }
`;

/**
 * Every camera with a tick for whether it is shown. `host` is the element whose popover this
 * fills, with its `_store` and `_camsPop`. `setup`, where given, offers the way back to choosing devices.
 */
export function renderCameras(host, { changed, setup = null }) {
  const store = host._store;
  // Recorder updates arrive while this is open. Rebuilding for one that changed nothing here
  // would lose a click already under way.
  const state = JSON.stringify([store.usableDevices, store.cameras]);
  if (state === host._camsState) return;
  host._camsState = state;
  const pop = host._camsPop;
  const content = el("div", { class: "cams scroll" });
  // Every patch from the recorder redraws this list, so hold on to the reader's place.
  const scrolled = pop.querySelector(".cams")?.scrollTop || 0;
  const focused = host.shadowRoot.activeElement?.dataset.key;

  for (const device of store.usableDevices) {
    content.append(el("div", { class: "cams__group", text: device.name }));
    for (const camera of device.cameras) {
      const selected = store.isCameraSelected(device.entry_id, camera.channel);
      const key = store.cameraKey(device.entry_id, camera.channel);
      const only = `Show only ${camera.name} on ${device.name}`;
      content.append(
        el("div", { class: "cam-row" },
          el("button", {
            class: "cam", role: "checkbox", "aria-checked": String(selected), dataset: { key },
            disabled: !camera.can_playback,
            onclick: () => {
              store.toggleCamera(device.entry_id, camera.channel);
              changed();
            },
          },
            el("span", { class: "check", dataset: { state: selected ? "on" : "off" } }, icon("mdi:check")),
            el("span", { class: "truncate", text: camera.name })),
          el("button", {
            class: "cam__only", text: "Only", title: only, "aria-label": only, dataset: { key: `only:${key}` },
            disabled: !camera.can_playback,
            onclick: () => {
              store.selectOnlyCamera(device.entry_id, camera.channel);
              changed();
            },
          }))
      );
    }
  }

  pop.replaceChildren(
    content,
    el("div", { class: "pop__foot" },
      el("button", {
        class: "btn btn--quiet pop__all",
        // Not `disabled`, which would drop the focus of whoever just pressed it.
        "aria-disabled": String(store.allCamerasSelected),
        dataset: { key: "all" },
        onclick: () => {
          if (store.allCamerasSelected) return;
          store.selectAllCameras();
          changed();
        },
      }, icon("mdi:check-all"), "All cameras"),
      setup && el("button", { class: "btn btn--quiet", onclick: setup }, icon("mdi:tune-variant"), "Change devices"))
  );
  content.scrollTop = scrolled;
  if (focused) [...pop.querySelectorAll("[data-key]")].find((node) => node.dataset.key === focused)?.focus();
}
