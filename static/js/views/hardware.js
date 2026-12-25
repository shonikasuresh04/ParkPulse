/**
 * ParkPulse — Hardware hub
 *
 * Optional automation, explained and testable from inside the console: which
 * PoE gear does what, how it is wired, and two live testers (camera snapshot,
 * barrier relay) that prove a device works before a car is waiting at the gate.
 *
 * The console is fully operational with none of this plugged in.
 */

import { el, clear } from "../dom.js";
import { api } from "../api.js";

const DEVICES = [
  {
    tag: "PoE camera · LPR",
    title: "IP camera at the boom",
    body: "Hikvision, Dahua or Axis reads the plate and POSTs it to /api/scan. A snapshot URL is enough — no NVR, no vendor cloud.",
    specs: ["Cat6 + PoE 802.3af", "RTSP or JPEG snapshot", "Night IR for plate capture"],
  },
  {
    tag: "HTTP relay",
    title: "Barrier gate relay",
    body: "Shelly, Sonoff or any dry-contact IP relay. When the console confirms a read it pings the relay to lift the boom.",
    specs: ["Shelly 1 / Sonoff 4CH", "Dry contact, 12–24 V", "LAN webhook, no cloud"],
  },
  {
    tag: "Loop detector",
    title: "Ground presence loop",
    body: "A buried loop tells the camera a car is actually there, so it only fires a capture when there is something to read.",
    specs: ["Inductive loop", "Triggers snapshot", "Cuts false reads"],
  },
];

const WIRING = [
  { title: "PoE switch", note: "802.3af/at, one port per camera" },
  { title: "IP camera", note: "Cat6 run, max 100 m" },
  { title: "ParkPulse server", note: "HTTP webhook or RTSP pull" },
  { title: "Barrier relay", note: "Dry contact out to the boom" },
];

const SAMPLE_PAYLOAD = {
  plate: "KA05HJ8821",
  phase: "entry",
  confidence: 0.93,
  gate: "gate-1",
  category: "suv",
  captured_at: "2026-01-01T09:41:00Z",
};

function deviceCard(device) {
  return el("article", { className: "hw-card" }, [
    el("p", { className: "eyebrow", textContent: device.tag }),
    el("h3", { className: "hw-card__title", textContent: device.title }),
    el("p", { className: "hw-card__body", textContent: device.body }),
    el("ul", { className: "hw-card__specs" }, device.specs.map((spec) => el("li", { textContent: spec }))),
  ]);
}

function wiring() {
  return el("section", { className: "hw-section" }, [
    el("header", { className: "hw-section__head" }, [
      el("h2", { className: "hw-section__title", textContent: "Network & wiring" }),
      el("p", {
        className: "hw-section__lede",
        textContent: "One PoE run per camera back to the switch; the server sits on the same LAN as the gate relays.",
      }),
    ]),
    el("ol", { className: "hw-wiring" },
      WIRING.map((step, index) =>
        el("li", { className: "hw-wiring__step" }, [
          el("span", { className: "hw-wiring__index", textContent: String(index + 1).padStart(2, "0") }),
          el("span", { className: "hw-wiring__title", textContent: step.title }),
          el("span", { className: "hw-wiring__note", textContent: step.note }),
          index < WIRING.length - 1
            ? el("span", { className: "hw-wiring__link", attrs: { "aria-hidden": "true" }, textContent: "→" })
            : "",
        ]),
      ),
    ),
  ]);
}

function cameraTester() {
  const input = el("input", {
    className: "input",
    attrs: {
      id: "hwCameraUrl",
      type: "url",
      placeholder: "http://192.168.1.64/ISAPI/Streaming/channels/101/picture",
      spellcheck: "false",
      autocomplete: "off",
    },
  });

  const button = el("button", {
    className: "btn btn--accent",
    attrs: { type: "button", id: "hwCameraTest" },
    textContent: "Test connection",
  });

  const result = el("div", { className: "hw-result", id: "hwCameraResult", attrs: { "aria-live": "polite" } });

  button.addEventListener("click", async () => {
    const url = input.value.trim();
    clear(result);
    if (!url) {
      result.append(el("p", { className: "hw-result__error", textContent: "Paste the camera's snapshot URL first." }));
      input.focus();
      return;
    }

    button.setAttribute("aria-busy", "true");
    button.textContent = "Testing…";
    result.append(el("p", { className: "hw-result__pending", textContent: "Fetching one frame from the camera…" }));

    try {
      const reply = await api.testCamera(url);
      clear(result);
      result.append(
        el("div", { className: "hw-frame" }, [
          el("img", {
            className: "hw-frame__img",
            attrs: { src: reply.data_url, alt: "Latest snapshot from the camera under test" },
          }),
          el("dl", { className: "hw-frame__meta" }, [
            el("div", {}, [el("dt", { textContent: "Round trip" }), el("dd", { textContent: `${reply.elapsed_ms} ms` })]),
            el("div", {}, [el("dt", { textContent: "HTTP" }), el("dd", { textContent: String(reply.status) })]),
            el("div", {}, [el("dt", { textContent: "Size" }), el("dd", { textContent: `${Math.round(reply.bytes / 1024)} KB` })]),
            el("div", {}, [el("dt", { textContent: "Type" }), el("dd", { textContent: reply.content_type })]),
          ]),
        ]),
      );
    } catch (error) {
      clear(result);
      result.append(
        el("p", {
          className: "hw-result__error",
          textContent: error instanceof Error ? error.message : "The camera did not answer.",
        }),
      );
    } finally {
      button.removeAttribute("aria-busy");
      button.textContent = "Test connection";
    }
  });

  return el("section", { className: "hw-section" }, [
    el("header", { className: "hw-section__head" }, [
      el("p", { className: "eyebrow", textContent: "Diagnostic · camera" }),
      el("h2", { className: "hw-section__title", textContent: "Camera stream tester" }),
      el("p", {
        className: "hw-section__lede",
        textContent:
          "Paste the snapshot URL the camera exposes. The server fetches one frame and shows it here, with the round-trip time.",
      }),
    ]),
    el("div", { className: "hw-tester" }, [
      el("div", { className: "hw-tester__row" }, [
        el("label", { className: "field__label", attrs: { for: "hwCameraUrl" } }, ["Snapshot URL"]),
        input,
      ]),
      button,
    ]),
    result,
    el("p", {
      className: "hw-hint",
      textContent:
        "Tip: most LPR cameras also accept a JPEG snapshot at /cgi-bin/snapshot.cgi?channel=1 — try that if the ISAPI path 401s.",
    }),
  ]);
}

function relayTester() {
  const input = el("input", {
    className: "input",
    attrs: {
      id: "hwRelayUrl",
      type: "url",
      placeholder: "http://192.168.1.120/relay/0?turn=on",
      spellcheck: "false",
      autocomplete: "off",
    },
  });

  const button = el("button", {
    className: "btn btn--accent",
    attrs: { type: "button", id: "hwRelayTest" },
    textContent: "Send test pulse",
  });

  const result = el("div", { className: "hw-result", id: "hwRelayResult", attrs: { "aria-live": "polite" } });

  button.addEventListener("click", async () => {
    const url = input.value.trim();
    clear(result);
    if (!url) {
      result.append(el("p", { className: "hw-result__error", textContent: "Paste the relay webhook URL first." }));
      input.focus();
      return;
    }

    button.setAttribute("aria-busy", "true");
    button.textContent = "Pulsing…";
    try {
      const reply = await api.testRelay(url);
      clear(result);
      result.append(
        el("dl", { className: "hw-metrics" }, [
          el("div", {}, [el("dt", { textContent: "HTTP" }), el("dd", { textContent: String(reply.status) })]),
          el("div", {}, [el("dt", { textContent: "Round trip" }), el("dd", { textContent: `${reply.elapsed_ms} ms` })]),
          el("div", {}, [el("dt", { textContent: "Reply" }), el("dd", { textContent: reply.reply || "(empty)" })]),
        ]),
      );
    } catch (error) {
      clear(result);
      result.append(
        el("p", {
          className: "hw-result__error",
          textContent: error instanceof Error ? error.message : "The relay did not answer.",
        }),
      );
    } finally {
      button.removeAttribute("aria-busy");
      button.textContent = "Send test pulse";
    }
  });

  return el("section", { className: "hw-section" }, [
    el("header", { className: "hw-section__head" }, [
      el("p", { className: "eyebrow", textContent: "Diagnostic · relay" }),
      el("h2", { className: "hw-section__title", textContent: "Barrier relay tester" }),
      el("p", {
        className: "hw-section__lede",
        textContent: "Sends a labelled test pulse and reports the HTTP status and round-trip time in milliseconds.",
      }),
    ]),
    el("div", { className: "hw-tester" }, [
      el("div", { className: "hw-tester__row" }, [
        el("label", { className: "field__label", attrs: { for: "hwRelayUrl" } }, ["Relay webhook URL"]),
        input,
      ]),
      button,
    ]),
    result,
  ]);
}

function docs() {
  const code = el("pre", { className: "hw-code" }, [
    el("code", { textContent: JSON.stringify(SAMPLE_PAYLOAD, null, 2) }),
  ]);

  const copy = el("button", {
    className: "btn btn--outline btn--sm",
    attrs: { type: "button" },
    textContent: "Copy payload",
    on: {
      click: async () => {
        try {
          await navigator.clipboard.writeText(JSON.stringify(SAMPLE_PAYLOAD, null, 2));
          copy.textContent = "Copied";
          window.setTimeout(() => {
            copy.textContent = "Copy payload";
          }, 1400);
        } catch {
          copy.textContent = "Select it by hand";
        }
      },
    },
  });

  return el("section", { className: "hw-section" }, [
    el("header", { className: "hw-section__head" }, [
      el("p", { className: "eyebrow", textContent: "Integration" }),
      el("h2", { className: "hw-section__title", textContent: "Webhook contract" }),
      el("p", {
        className: "hw-section__lede",
        textContent:
          "Point any LPR camera at POST /api/scan with this JSON body — plate text, no image needed. Anything under 0.70 confidence lands in the review queue instead of opening the gate.",
      }),
      el("p", {
        className: "hw-hint",
        textContent:
          "Cameras that only expose frames can post {\"image\": \"<base64 jpeg>\", \"phase\": \"entry\"} instead; the on-server OCR reads the plate.",
      }),
    ]),
    el("div", { className: "hw-doc" }, [
      el("div", { className: "hw-doc__bar" }, [
        el("code", { className: "hw-doc__path", textContent: "POST /api/scan" }),
        copy,
      ]),
      code,
    ]),
  ]);
}

/** @param {any} _ctx */
export function mount(_ctx) {
  const root = document.getElementById("hardwareRoot");
  if (!root) return;

  root.replaceChildren(
    el("div", { className: "hw-grid" }, DEVICES.map(deviceCard)),
    wiring(),
    el("div", { className: "hw-testers" }, [cameraTester(), relayTester()]),
    docs(),
  );
}

export function activate() {
  return Promise.resolve();
}
