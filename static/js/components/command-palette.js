/**
 * ParkPulse — CommandPalette
 *
 * ⌘K / Ctrl+K from anywhere. Searches plates, jumps to bays 1–12 by number,
 * starts a scan, switches density, and changes view. Keyboard-first: arrows
 * move, Enter runs, Escape leaves.
 *
 * Commands can be supplied dynamically (the caller's function is re-run each
 * time the palette opens), so the list always reflects the current lot.
 */

import { el, clear } from "../dom.js";
import { openDialog, closeDialog } from "./dialog.js";

/**
 * @typedef {Object} Command
 * @property {string} id
 * @property {string} label
 * @property {string} [group]
 * @property {string} [hint]
 * @property {string} [keywords]
 * @property {() => void} run
 */

/** Subsequence match with a bias towards early, contiguous hits. */
function score(text, needle) {
  if (!needle) return 1;
  const haystack = text.toLowerCase();
  const target = needle.toLowerCase();

  if (haystack.includes(target)) return 100 - haystack.indexOf(target);

  let index = 0;
  let points = 0;
  for (const char of target) {
    const found = haystack.indexOf(char, index);
    if (found === -1) return 0;
    points += found === index ? 2 : 1;
    index = found + 1;
  }
  return points;
}

/**
 * @param {{commands: () => Command[], placeholder?: string}} options
 */
export function createCommandPalette(options) {
  const { commands, placeholder = "Search plates, bays, or actions…" } = options;

  /** @type {Command[]} */
  let results = [];
  let active = 0;

  const input = el("input", {
    className: "cmdk__input",
    attrs: {
      type: "text",
      role: "combobox",
      "aria-expanded": "true",
      "aria-controls": "cmdkList",
      "aria-autocomplete": "list",
      placeholder,
      "aria-label": "Command palette",
      autocomplete: "off",
      spellcheck: "false",
    },
    on: {
      input: () => render(input.value),
      keydown: (event) => {
        const keyboard = /** @type {KeyboardEvent} */ (event);
        if (keyboard.key === "ArrowDown") {
          keyboard.preventDefault();
          move(1);
        } else if (keyboard.key === "ArrowUp") {
          keyboard.preventDefault();
          move(-1);
        } else if (keyboard.key === "Enter") {
          keyboard.preventDefault();
          commit();
        }
      },
    },
  });

  const list = el("ul", {
    className: "cmdk__list",
    attrs: { id: "cmdkList", role: "listbox", "aria-label": "Commands" },
  });

  const empty = el("p", { className: "cmdk__empty", textContent: "No matches. Try a plate or a bay number.", hidden: true });
  const footer = el("p", { className: "cmdk__footer" }, [
    el("span", {}, [el("kbd", { textContent: "↑↓" }), " move"]),
    el("span", {}, [el("kbd", { textContent: "↵" }), " run"]),
    el("span", {}, [el("kbd", { textContent: "esc" }), " close"]),
  ]);

  const sheet = el("div", { className: "cmdk" }, [
    el("div", { className: "cmdk__field" }, [
      el("span", { className: "cmdk__glyph", textContent: "⌘K", attrs: { "aria-hidden": "true" } }),
      input,
    ]),
    list,
    empty,
    footer,
  ]);

  const dialog = /** @type {HTMLDialogElement} */ (
    el("dialog", { className: "sheet cmdk-sheet", attrs: { "aria-label": "Command palette" } }, [sheet])
  );

  document.body.append(dialog);

  dialog.addEventListener("close", () => {
    input.value = "";
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });

  function render(queryText) {
    const all = commands() || [];
    results = all
      .map((command) => ({
        command,
        weight: score(
          `${command.label} ${command.group || ""} ${command.keywords || ""}`,
          queryText.trim(),
        ),
      }))
      .filter((entry) => entry.weight > 0)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 12)
      .map((entry) => entry.command);

    active = 0;
    clear(list);

    if (!results.length) {
      empty.hidden = false;
      input.removeAttribute("aria-activedescendant");
      return;
    }

    empty.hidden = true;

    results.forEach((command, index) => {
      const option = el("li", {
        className: `cmdk__item${index === active ? " is-active" : ""}`,
        attrs: {
          id: `cmdk-option-${index}`,
          role: "option",
          "aria-selected": index === active ? "true" : "false",
        },
      }, [
        el("span", { className: "cmdk__item-label", textContent: command.label }),
        command.group
          ? el("span", { className: "cmdk__item-group", textContent: command.group })
          : "",
        command.hint ? el("span", { className: "cmdk__item-hint", textContent: command.hint }) : "",
      ]);

      option.addEventListener("pointerenter", () => setActive(index, false));
      option.addEventListener("click", () => {
        setActive(index, false);
        commit();
      });

      list.append(option);
    });

    input.setAttribute("aria-activedescendant", `cmdk-option-${active}`);
  }

  function setActive(index, scroll = true) {
    active = index;
    Array.from(list.children).forEach((node, i) => {
      node.classList.toggle("is-active", i === index);
      node.setAttribute("aria-selected", i === index ? "true" : "false");
    });
    input.setAttribute("aria-activedescendant", `cmdk-option-${index}`);
    if (scroll) {
      /** @type {HTMLElement|undefined} */ (list.children[index])?.scrollIntoView({
        block: "nearest",
      });
    }
  }

  function move(delta) {
    if (!results.length) return;
    setActive((active + delta + results.length) % results.length);
  }

  function commit() {
    const command = results[active];
    if (!command) return;
    closeDialog(dialog);
    // Let the dialog finish closing before the command steals focus.
    window.setTimeout(() => command.run(), 0);
  }

  function open() {
    render("");
    openDialog(dialog, { focus: input });
  }

  document.addEventListener("keydown", (event) => {
    const keyboard = /** @type {KeyboardEvent} */ (event);
    const target = keyboard.target;
    const typing =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);

    if ((keyboard.metaKey || keyboard.ctrlKey) && keyboard.key.toLowerCase() === "k") {
      keyboard.preventDefault();
      if (dialog.open) closeDialog(dialog);
      else open();
      return;
    }

    // "/" focuses the palette only when the operator is not already typing.
    if (keyboard.key === "/" && !typing && !dialog.open) {
      keyboard.preventDefault();
      open();
    }
  });

  return { open, close: () => closeDialog(dialog), element: dialog };
}
