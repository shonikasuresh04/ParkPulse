/**
 * ParkPulse — interface sound
 *
 * Procedural cues built with the Web Audio API: no files to download, no
 * autoplay until the operator has interacted with the page. Muted state is
 * remembered in localStorage and mirrored on the header toggle.
 *
 * A blip means "the gate did something". The alert is deliberately lower and
 * longer, because a failed read or an Alert plate costs money if it is missed.
 */

const MUTE_KEY = "parkpulse.muted";

/** @type {AudioContext|null} */
let context = null;
let muted = false;
// Nothing is synthesised before the operator has touched the page: browsers
// refuse to start an AudioContext otherwise and log an autoplay warning.
let unlocked = false;

try {
  muted = window.localStorage.getItem(MUTE_KEY) === "1";
} catch {
  muted = false;
}

function ensureContext() {
  if (typeof window.AudioContext !== "function") return null;
  if (!context) context = new window.AudioContext();
  if (context.state === "suspended") {
    // resume() can reject if called without a gesture; that is not an error
    // worth throwing, the next gesture unlocks it.
    context.resume().catch(() => {});
  }
  return context;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(
    "pointerdown",
    () => {
      unlocked = true;
      ensureContext();
    },
    { once: true, passive: true },
  );
}

/**
 * @param {{freq: number, duration: number, gain?: number, type?: OscillatorType,
 *          delay?: number, sweepTo?: number}} options
 */
function tone(options) {
  if (muted || !unlocked) return;
  const audio = ensureContext();
  if (!audio) return;

  const { freq, duration, gain = 0.05, type = "sine", delay = 0, sweepTo } = options;
  const start = audio.currentTime + delay;

  const oscillator = audio.createOscillator();
  const volume = audio.createGain();

  oscillator.type = type;
  oscillator.frequency.setValueAtTime(freq, start);
  if (sweepTo) oscillator.frequency.exponentialRampToValueAtTime(sweepTo, start + duration);

  // Short attack, exponential release: a click, not a beep.
  volume.gain.setValueAtTime(0.0001, start);
  volume.gain.exponentialRampToValueAtTime(gain, start + 0.008);
  volume.gain.exponentialRampToValueAtTime(0.0001, start + duration);

  oscillator.connect(volume).connect(audio.destination);
  oscillator.start(start);
  oscillator.stop(start + duration + 0.02);
}

export const audio = {
  get muted() {
    return muted;
  },

  /** @param {boolean} next */
  setMuted(next) {
    muted = Boolean(next);
    try {
      window.localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {
      /* private mode: keep the in-memory value */
    }
    return muted;
  },

  toggle() {
    return audio.setMuted(!muted);
  },

  /** Crisp confirmation for a clean read / allocation. */
  blip() {
    tone({ freq: 800, duration: 0.04, gain: 0.045 });
  },

  /** Low dual-tone for failures and Alert plates. */
  alert() {
    tone({ freq: 220, duration: 0.16, gain: 0.06, type: "triangle" });
    tone({ freq: 180, duration: 0.2, gain: 0.05, type: "triangle", delay: 0.18 });
  },

  /** Softer tick for neutral UI confirmations. */
  tick() {
    tone({ freq: 600, duration: 0.03, gain: 0.03 });
  },
};
