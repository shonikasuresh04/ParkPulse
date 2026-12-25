/**
 * ParkPulse — dialogs
 * Native <dialog> gives us the focus trap, inert background and Escape
 * handling for free. This module adds: one-at-a-time enforcement, focus
 * restoration on the invoker, and a promise-based confirm().
 */

import { qs, qsa } from "../dom.js";

/** @returns {HTMLDialogElement[]} */
const allDialogs = () => /** @type {HTMLDialogElement[]} */ (qsa("dialog.sheet"));

/**
 * @param {HTMLDialogElement|null} dialog
 * @param {{focus?: HTMLElement|null}} [options]
 */
export function openDialog(dialog, options = {}) {
  if (!dialog) return;

  for (const other of allDialogs()) {
    if (other !== dialog && other.open) other.close();
  }

  const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialog.dataset.invoker = "";
  if (invoker) lastInvoker.set(dialog, invoker);

  dialog.showModal();

  const target =
    options.focus ??
    qs("[autofocus]", dialog) ??
    qs("input, select, textarea", dialog) ??
    dialog;

  if (target instanceof HTMLElement) {
    // Wait a frame so the open animation has started before focusing.
    requestAnimationFrame(() => target.focus({ preventScroll: true }));
  }
}

/** @param {HTMLDialogElement|null} dialog */
export function closeDialog(dialog) {
  if (dialog?.open) dialog.close();
}

/** @param {HTMLDialogElement|null} dialog */
export function isOpen(dialog) {
  return Boolean(dialog?.open);
}

/** @type {WeakMap<HTMLDialogElement, HTMLElement>} */
const lastInvoker = new WeakMap();

/**
 * Promise-based confirmation dialog. Resolves true only on the accept button.
 * @param {{kicker?: string, title: string, body: string,
 *          confirmLabel?: string, cancelLabel?: string}} options
 * @returns {Promise<boolean>}
 */
export function confirmAction(options) {
  const dialog = /** @type {HTMLDialogElement|null} */ (
    document.getElementById("confirmDialog")
  );
  if (!dialog) return Promise.resolve(window.confirm(options.title));

  const {
    kicker = "Confirm",
    title,
    body,
    confirmLabel = "Confirm",
    cancelLabel = "Keep it",
  } = options;

  const kickerNode = qs("#confirmKicker", dialog);
  const titleNode = qs("#confirmTitle", dialog);
  const bodyNode = qs("#confirmBody", dialog);
  const acceptNode = qs("#confirmAccept", dialog);
  const cancelNode = qs('[data-value="cancel"]', dialog);

  if (kickerNode) kickerNode.textContent = kicker;
  if (titleNode) titleNode.textContent = title;
  if (bodyNode) bodyNode.textContent = body;
  if (acceptNode) acceptNode.textContent = confirmLabel;
  if (cancelNode) cancelNode.textContent = cancelLabel;

  return new Promise((resolve) => {
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      acceptNode?.removeEventListener("click", onAccept);
      cancelNode?.removeEventListener("click", onCancel);
      dialog.removeEventListener("close", onClose);
      resolve(value);
    };

    const onAccept = () => {
      finish(true);
      dialog.close();
    };

    const onCancel = () => {
      finish(false);
      dialog.close();
    };

    const onClose = () => finish(false);

    acceptNode?.addEventListener("click", onAccept);
    cancelNode?.addEventListener("click", onCancel);
    dialog.addEventListener("close", onClose);

    openDialog(dialog, { focus: cancelNode });
  });
}

/**
 * Wire dismissal for [data-close] controls and backdrop clicks, once per document.
 */
export function wireDialogDismissal() {
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const closer = target.closest("[data-close]");
    if (closer) {
      const dialog = closer.closest("dialog");
      if (dialog) {
        event.preventDefault();
        dialog.close();
      }
    }
  });

  // Backdrop click: the dialog element itself is the backdrop target.
  for (const dialog of allDialogs()) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });

    dialog.addEventListener("close", () => {
      const invoker = lastInvoker.get(dialog);
      if (invoker?.isConnected) invoker.focus({ preventScroll: true });
      lastInvoker.delete(dialog);
    });
  }
}

