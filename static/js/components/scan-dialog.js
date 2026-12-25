/**
 * ParkPulse — gate scan sheet
 * The vision pipeline lives server-side; this component owns the three things
 * the browser must get right: previewing the chosen frame, sending it once,
 * and reporting what the gate actually read (plate, class, bay, latency).
 */

import { scanGate } from "../actions.js";
import { closeDialog, isOpen, openDialog } from "./dialog.js";
import { plateDisplay } from "../format.js";

/** @type {'entry'|'exit'} */
let phase = "entry";
/** @type {File|null} */
let file = null;
/** @type {string|null} */
let previewUrl = null;

const node = (id) => document.getElementById(id);
const dialogEl = () => /** @type {HTMLDialogElement|null} */ (node("scanDialog"));

export function wireScanDialog() {
  const dialog = dialogEl();
  const form = /** @type {HTMLFormElement|null} */ (node("scanForm"));
  const input = /** @type {HTMLInputElement|null} */ (node("scanPhoto"));
  const drop = node("scanDrop");

  if (!dialog || !form || !input) return;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitScan();
  });

  document.querySelectorAll("[data-phase]").forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.getAttribute("data-phase");
      if (next === "entry" || next === "exit") setPhase(next);
    });
  });

  input.addEventListener("change", () => {
    const chosen = input.files?.[0];
    if (chosen) setFile(chosen);
  });

  // Drop a frame straight from a desktop gate station.
  if (drop instanceof HTMLElement) {
    for (const type of ["dragenter", "dragover"]) {
      drop.addEventListener(type, (event) => {
        event.preventDefault();
        drop.dataset.dragging = "true";
      });
    }

    for (const type of ["dragleave", "dragend"]) {
      drop.addEventListener(type, () => {
        delete drop.dataset.dragging;
      });
    }

    drop.addEventListener("drop", (event) => {
      event.preventDefault();
      delete drop.dataset.dragging;
      const dropped = event.dataTransfer?.files?.[0];
      if (dropped && dropped.type.startsWith("image/")) setFile(dropped);
      else showError("That file isn't an image.");
    });
  }

  dialog.addEventListener("close", resetScan);
}

export function openScanDialog() {
  const dialog = dialogEl();
  if (!dialog) return;

  hideError();
  syncSubmit();
  openDialog(dialog, { focus: /** @type {HTMLElement|null} */ (node("scanPhoto")) });
}

/** @param {'entry'|'exit'} next */
function setPhase(next) {
  phase = next;

  document.querySelectorAll("[data-phase]").forEach((button) => {
    button.setAttribute(
      "aria-pressed",
      button.getAttribute("data-phase") === next ? "true" : "false",
    );
  });

  const hint = node("scanHint");
  if (hint && !file) {
    hint.textContent = next === "entry" ? "Choose a gate photo, or drop one here" : "Choose the exit photo, or drop one here";
  }
}

/** @param {File} chosen */
function setFile(chosen) {
  file = chosen;
  hideError();

  const preview = /** @type {HTMLImageElement|null} */ (node("scanPreview"));
  const hint = node("scanHint");

  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(chosen);

  if (preview) {
    preview.src = previewUrl;
    preview.hidden = false;
  }
  if (hint) {
    hint.textContent = `${chosen.name} · ${(chosen.size / 1024).toFixed(0)} KB — ready to scan`;
  }

  syncSubmit();
}

async function submitScan() {
  if (!file) {
    showError("Choose a gate photo first.");
    return;
  }

  const submit = /** @type {HTMLButtonElement|null} */ (node("scanSubmit"));
  const note = node("scanNote");

  if (submit) {
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    submit.textContent = "Reading…";
  }
  if (note) note.textContent = "Running detection, then plate OCR…";
  hideError();

  let image;
  try {
    image = await readAsDataUrl(file);
  } catch {
    showError("That photo could not be read. Try another file.");
    if (note) note.textContent = "Nothing was sent to the gate.";
    restoreSubmit();
    return;
  }

  const result = await scanGate({ image, phase });

  restoreSubmit();

  if (!result.ok) {
    showError(result.message);
    if (note) {
      note.textContent =
        "Check that the vehicle fills the frame and the plate is legible. Vision depends on model weights being downloaded.";
    }
    return;
  }

  renderReadout(result.data);
  if (note) note.textContent = result.data?.message ?? "Scan complete.";
}

/** @param {import('../api.js').ScanResult|undefined} data */
function renderReadout(data) {
  const readout = node("scanReadout");
  if (!readout || !data) return;

  readout.hidden = false;

  const cell = (id, text) => {
    const element = node(id);
    if (element) element.textContent = text;
  };

  cell("scanPlate", data.plate ? plateDisplay(data.plate) : "Not read");
  cell("scanCategory", data.category ? capitalise(data.category) : "—");
  cell("scanSlot", typeof data.slot === "number" ? `P${String(data.slot).padStart(2, "0")}` : "—");
  cell(
    "scanTiming",
    data.timing_ms
      ? `${Math.round(Object.values(data.timing_ms).reduce((sum, value) => sum + Number(value || 0), 0))} ms`
      : "—",
  );
}

/**
 * Encode the frame as a data URL. Uses the file's own ArrayBuffer rather than
 * FileReader: one awaitable path, no event plumbing, no stale callbacks.
 * @param {File} value
 */
async function readAsDataUrl(value) {
  const bytes = new Uint8Array(await value.arrayBuffer());
  const chunk = 0x8000;
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }

  return `data:${value.type || "image/jpeg"};base64,${btoa(binary)}`;
}

function restoreSubmit() {
  const submit = /** @type {HTMLButtonElement|null} */ (node("scanSubmit"));
  if (!submit) return;
  submit.removeAttribute("aria-busy");
  submit.textContent = "Scan photo";
  syncSubmit();
}

function syncSubmit() {
  const submit = /** @type {HTMLButtonElement|null} */ (node("scanSubmit"));
  if (submit) submit.disabled = !file;
}

function resetScan() {
  file = null;
  phase = "entry";
  setPhase("entry");

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  const preview = /** @type {HTMLImageElement|null} */ (node("scanPreview"));
  if (preview) {
    preview.hidden = true;
    preview.removeAttribute("src");
  }

  const input = /** @type {HTMLInputElement|null} */ (node("scanPhoto"));
  if (input) input.value = "";

  const readout = node("scanReadout");
  if (readout) readout.hidden = true;

  const hint = node("scanHint");
  if (hint) hint.textContent = "Choose a gate photo, or drop one here";

  const note = node("scanNote");
  if (note) {
    note.textContent =
      "Vehicle class decides the bay tier: large 1–4, medium 5–8, small 9–12. Small vehicles may use a larger bay; never the reverse.";
  }

  hideError();
  restoreSubmit();
}

/** @param {string} message */
function showError(message) {
  const error = node("scanError");
  if (!error) return;
  error.textContent = message;
  error.hidden = false;
}

function hideError() {
  const error = node("scanError");
  if (!error) return;
  error.textContent = "";
  error.hidden = true;
}

/** @param {string} value */
function capitalise(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Keeps an open sheet honest if the store changes underneath it. */
export function refreshScanDialog() {
  const dialog = dialogEl();
  if (dialog && isOpen(dialog) && file) syncSubmit();
}

export { closeDialog };
