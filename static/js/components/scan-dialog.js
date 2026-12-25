/**
 * ParkPulse — gate scan
 *
 * Drop or pick a gate photo (or paste one), then run it through the vision
 * pipeline. Frames are downscaled in the browser before upload so a 12 MP
 * phone photo never bumps the 16 MB request ceiling.
 *
 * If the camera sees more than one vehicle, the sheet asks which one is at the
 * barrier instead of silently allocating for the first box. Simulated events
 * let the console be exercised with no hardware and no ONNX weights.
 */

import { el, clear } from "../dom.js";
import { api, ApiError } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { toast } from "./toast.js";
import { audio } from "./audio.js";
import { plateDisplay } from "../format.js";

const MAX_EDGE = 1280;

/** @type {HTMLDialogElement|null} */
let dialog = null;
/** @type {HTMLInputElement|null} */
let fileInput = null;
/** @type {{name: string, dataUrl: string}|null} */
let frame = null;

/** @param {File} file @returns {Promise<{name: string, dataUrl: string}>} */
function downscale(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.onload = () => {
      const source = String(reader.result || "");
      const image = new Image();
      image.onerror = () => reject(new Error("That file is not an image."));
      image.onload = () => {
        const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
        if (scale === 1 && source.length < 3_000_000) {
          resolve({ name: file.name, dataUrl: source });
          return;
        }

        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.width * scale);
        canvas.height = Math.round(image.height * scale);
        const context2d = canvas.getContext("2d");
        if (!context2d) {
          resolve({ name: file.name, dataUrl: source });
          return;
        }
        context2d.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve({ name: file.name, dataUrl: canvas.toDataURL("image/jpeg", 0.86) });
      };
      image.src = source;
    };
    reader.readAsDataURL(file);
  });
}

function build() {
  const input = el("input", {
    className: "sr-only",
    attrs: { type: "file", accept: "image/*", id: "scanFile" },
  });
  fileInput = input;

  const preview = el("img", {
    className: "scan__preview",
    attrs: { alt: "Selected gate frame preview" },
  });
  preview.hidden = true;

  const drop = el("div", { className: "scan__drop" }, [
    el("p", { textContent: "Drop a gate frame here, or" }),
    el("button", {
      className: "btn btn--outline btn--sm",
      attrs: { type: "button" },
      textContent: "Choose a photo",
      on: { click: () => input.click() },
    }),
    el("p", { className: "scan__meta", textContent: "JPEG or PNG, downscaled to 1280 px before upload." }),
    preview,
  ]);

  input.addEventListener("change", () => {
    const file = input.files && input.files[0];
    if (file) void loadFile(file);
  });

  for (const type of ["dragenter", "dragover"]) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.add("is-over");
    });
  }
  for (const type of ["dragleave", "drop"]) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.remove("is-over");
    });
  }
  drop.addEventListener("drop", (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (file) void loadFile(file);
  });

  const phaseButtons = ["entry", "exit"].map((phase) =>
    el("button", {
      className: `segmented__btn${phase === "entry" ? " is-active" : ""}`,
      attrs: { type: "button", "data-phase": phase, "aria-pressed": phase === "entry" ? "true" : "false" },
      textContent: phase === "entry" ? "Entry" : "Exit",
      on: { click: () => setPhase(phase) },
    }),
  );

  const result = el("div", { className: "scan__result", attrs: { hidden: true, "aria-live": "polite" } });

  const runButton = el("button", {
    className: "btn btn--accent",
    attrs: { type: "submit", disabled: "" },
    textContent: "Run scan",
  });

  const simulate = el("div", { className: "scan__row" }, [
    el("span", { className: "scan__meta", textContent: "No camera? Simulate:" }),
    ...["clean", "borderline", "failed", "multi"].map((scenario) =>
      el("button", {
        className: "btn btn--ghost btn--sm",
        attrs: { type: "button", "data-scenario": scenario },
        textContent: scenario === "multi" ? "multi-car" : scenario,
        on: { click: () => void simulateScan(scenario, result) },
      }),
    ),
  ]);

  const form = el("form", { className: "scan", attrs: { novalidate: "" }, on: {
    submit: (event) => {
      event.preventDefault();
      void runScan(result);
    },
  } }, [
    el("div", { className: "scan__head" }, [
      el("p", { className: "eyebrow", textContent: "Gate camera" }),
      el("h2", { textContent: "Scan a vehicle" }),
      el("p", { className: "field__hint", textContent: "Entry allocates a bay by vehicle class; exit frees the bay the plate is parked in." }),
    ]),
    el("div", { className: "segmented", attrs: { role: "group", "aria-label": "Gate direction" } }, phaseButtons),
    input,
    drop,
    result,
    simulate,
    el("footer", { className: "scan__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Close",
        on: { click: () => closeDialog(dialog) },
      }),
      runButton,
    ]),
  ]);

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", { className: "sheet", attrs: { id: "scanDialog", "aria-labelledby": "scanTitle" } }, [form])
  );

  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  node.addEventListener("paste", (event) => {
    const item = Array.from(event.clipboardData?.items || []).find((entry) =>
      entry.type.startsWith("image/"),
    );
    const file = item?.getAsFile();
    if (file) {
      event.preventDefault();
      void loadFile(file);
    }
  });

  document.body.append(node);
  return { node, runButton, preview, result };
}

function setPhase(phase) {
  if (!dialog) return;
  dialog.querySelectorAll("[data-phase]").forEach((button) => {
    const active = /** @type {HTMLElement} */ (button).dataset.phase === phase;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function currentPhase() {
  const active = dialog?.querySelector("[data-phase].is-active");
  return /** @type {HTMLElement} */ (active)?.dataset.phase === "exit" ? "exit" : "entry";
}

async function loadFile(file) {
  if (!dialog) return;
  const preview = /** @type {HTMLImageElement} */ (dialog.querySelector(".scan__preview"));
  const runButton = /** @type {HTMLButtonElement} */ (dialog.querySelector('button[type="submit"]'));

  try {
    frame = await downscale(file);
    preview.src = frame.dataUrl;
    preview.hidden = false;
    runButton.disabled = false;
    runButton.focus();
  } catch (error) {
    frame = null;
    runButton.disabled = true;
    toast(error instanceof Error ? error.message : "Could not read that file.", { type: "error" });
  }
}

/** @param {HTMLElement} result */
function showResult(result, tone, title, detail) {
  result.hidden = false;
  result.className = `scan__result${tone === "error" ? " scan__result--error" : ""}`;
  clear(result);
  result.append(
    el("strong", { textContent: title }),
    detail ? el("span", { className: "scan__meta", textContent: detail }) : "",
  );
}

/** @param {HTMLElement} result */
async function runScan(result, vehicleIndex) {
  if (!frame) return;
  const body = { image: frame.dataUrl, phase: currentPhase() };
  if (vehicleIndex !== undefined) body.vehicle_index = vehicleIndex;

  showResult(result, "info", "Scanning…", "Reading the frame through the vision pipeline.");

  try {
    const payload = await api.scan(body);
    audio.blip();
    showResult(
      result,
      "ok",
      payload.message || "Scan complete.",
      [payload.plate ? plateDisplay(payload.plate) : "", payload.slot ? `bay P${String(payload.slot).padStart(2, "0")}` : ""]
        .filter(Boolean)
        .join(" · "),
    );
    toast(payload.message || "Scan complete.", { hint: payload.plate || "" });
    document.dispatchEvent(new CustomEvent("parkpulse:refresh"));
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.payload?.candidates) {
      audio.tick();
      renderCandidates(result, error.payload.candidates, () => void runScan(result));
      return;
    }

    audio.alert();
    const message = error instanceof ApiError ? error.message : "Scan failed.";
    showResult(result, "error", message, "Nothing was written to a bay. Retry or use an override.");
  }
}

/**
 * @param {HTMLElement} result
 * @param {Array<{index: number, category: string, plate: string, confidence: number|null}>} candidates
 * @param {() => void} reset
 */
function renderCandidates(result, candidates, reset) {
  result.hidden = false;
  result.className = "scan__result";
  clear(result);

  const list = el("ul", { className: "scan__candidates" });

  for (const candidate of candidates) {
    const summary = [
      candidate.plate ? plateDisplay(candidate.plate) : "no plate read",
      candidate.category || "unknown class",
      typeof candidate.confidence === "number" ? `${Math.round(candidate.confidence * 100)}%` : "",
    ].filter(Boolean).join(" · ");

    list.append(
      el("li", {}, [
        el("button", {
          className: "scan__candidate",
          attrs: { type: "button" },
          on: { click: () => void runScan(result, candidate.index) },
        }, [
          el("span", { textContent: `Vehicle ${candidate.index + 1}` }),
          el("span", { className: "scan__meta", textContent: summary }),
        ]),
      ]),
    );
  }

  result.append(
    el("strong", { textContent: `${candidates.length} vehicles in frame` }),
    el("span", { className: "scan__meta", textContent: "Pick the one at the barrier." }),
    list,
    el("button", {
      className: "btn btn--ghost btn--sm",
      attrs: { type: "button" },
      textContent: "Start over",
      on: { click: reset },
    }),
  );
}

/** @param {'clean'|'borderline'|'failed'|'multi'} scenario @param {HTMLElement} result */
async function simulateScan(scenario, result) {
  try {
    const payload = await api.simulate(scenario);
    if (scenario === "failed") audio.alert();
    else audio.blip();
    showResult(result, scenario === "failed" ? "error" : "ok", payload.message, `event #${payload.event.id} · ${payload.event.decision}`);
    toast(payload.message, { hint: "Simulated — no bay changed" });
    document.dispatchEvent(new CustomEvent("parkpulse:refresh"));
  } catch (error) {
    audio.alert();
    showResult(result, "error", error instanceof Error ? error.message : "Simulation failed.", "");
  }
}

/** @param {{phase?: 'entry'|'exit'}} [options] */
export function openScanDialog(options = {}) {
  if (!dialog) {
    const parts = build();
    dialog = parts.node;
  }

  const preview = /** @type {HTMLImageElement} */ (dialog.querySelector(".scan__preview"));
  const result = /** @type {HTMLElement} */ (dialog.querySelector(".scan__result"));
  const runButton = /** @type {HTMLButtonElement} */ (dialog.querySelector('button[type="submit"]'));

  frame = null;
  if (fileInput) fileInput.value = "";
  preview.hidden = true;
  preview.removeAttribute("src");
  result.hidden = true;
  result.replaceChildren();
  runButton.disabled = true;
  setPhase(options.phase === "exit" ? "exit" : "entry");

  openDialog(dialog, { focus: runButton });
}
