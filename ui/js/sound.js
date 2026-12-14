// Event sounds. Plays the same WAV files the scheduled runs use, through one gain node
// so the master volume applies to cues and previews alike.

export const STYLE_NAMES = { glass: "Glass", marimba: "Marimba", bubble: "Bubble" };

export const EVENT_META = [
  { key: "scan", name: "Scan started", sub: "Scan begins", color: "--blue", icon: "scan-search" },
  { key: "clean", name: "Cleanup started", sub: "Cleaning begins", color: "--orange", icon: "trash-2" },
  { key: "done", name: "Completed", sub: "Run finishes", color: "--green", icon: "check" },
  { key: "error", name: "Error", sub: "Run fails", color: "--red", icon: "triangle-alert" },
];

export function createSound() {
  const settings = {
    enabled: true,
    volume: 0.6,
    style: "glass",
    events: { scan: true, clean: true, done: true, error: true },
  };
  const buffers = new Map();
  let ctx = null;
  let master = null;
  let manifest = null;
  let previewSrc = null;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = settings.volume;
      master.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx;
  }

  ["pointerdown", "keydown"].forEach((type) =>
    window.addEventListener(type, () => ctx && ctx.state === "suspended" && ctx.resume().catch(() => {}), { capture: true })
  );

  function load(style, event) {
    const key = `${style}/${event}`;
    if (!buffers.has(key)) {
      const c = ensure();
      if (!c) return Promise.reject(new Error("Audio is not available"));
      const p = fetch(`/sounds/${style}/${event}.wav`)
        .then((r) => {
          if (!r.ok) throw new Error("Sound file missing");
          return r.arrayBuffer();
        })
        .then((data) => c.decodeAudioData(data))
        .catch((e) => {
          buffers.delete(key);
          throw e;
        });
      buffers.set(key, p);
    }
    return buffers.get(key);
  }

  async function play(style, event, exclusive = false) {
    const c = ensure();
    if (!c) return false;
    try {
      const buffer = await load(style, event);
      const src = c.createBufferSource();
      src.buffer = buffer;
      src.connect(master);
      // A new preview replaces the one still playing instead of stacking on top of it.
      if (exclusive) {
        if (previewSrc) {
          try {
            previewSrc.stop();
          } catch {
            /* already ended */
          }
        }
        previewSrc = src;
      }
      src.start();
      return true;
    } catch {
      return false;
    }
  }

  return {
    settings,
    configure(next) {
      Object.assign(settings, next, { events: { ...settings.events, ...(next.events || {}) } });
      if (master) master.gain.setTargetAtTime(settings.volume, ctx.currentTime, 0.03);
    },
    setVolume(v) {
      settings.volume = v;
      if (master) master.gain.setTargetAtTime(v, ctx.currentTime, 0.03);
    },
    /** Run cue: respects the master switch and the per-event switches. */
    cue(event) {
      if (!settings.enabled || !settings.events[event]) return false;
      play(settings.style, event);
      return true;
    },
    /** Explicit preview from the Sounds sheet. */
    preview(event, style) {
      play(style || settings.style, event, true);
    },
    warm() {
      for (const e of EVENT_META) load(settings.style, e.key).catch(() => {});
    },
    async durations() {
      if (!manifest) {
        try {
          const r = await fetch("/sounds/manifest.json");
          if (r.ok) manifest = await r.json();
        } catch {
          /* tried again next time */
        }
      }
      return manifest || {};
    },
  };
}
