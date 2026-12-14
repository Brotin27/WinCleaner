// Renders WinCleaner's event sounds to sounds/<style>/<event>.wav and sounds/manifest.json.
// The same files are played by the app (Web Audio) and by scheduled runs (toast.ps1).
// Run: node scripts/generate-sounds.js
//
// The voices follow the approved canvas prototype: sine/triangle partials with exponential
// gain envelopes on one bus, a 9 kHz low-pass dry path, a decaying-noise convolution reverb
// (normalized the same way as a Web Audio ConvolverNode) and a gentle compressor.
const fs = require("fs");
const path = require("path");

const SR = 44100;
const OUT_DIR = path.join(__dirname, "..", "sounds");
const FLOOR = 0.0001;
const START = 0.005;

const N = {
  A4: 440, C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99, C6: 1046.5, D6: 1174.66,
  E6: 1318.51, G6: 1567.98, B6: 1975.53, C7: 2093, D7: 2349.32,
};

function prng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Piecewise exponential automation: [[time, value], ...]; holds the last value afterwards.
function expCurve(points, t) {
  if (t <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [t1, v1] = points[i];
    if (t <= t1) {
      const [t0, v0] = points[i - 1];
      return v0 * Math.pow(v1 / v0, (t - t0) / (t1 - t0));
    }
  }
  return points[points.length - 1][1];
}

function biquad(type, freq, q) {
  const w0 = (2 * Math.PI * Math.min(freq, SR * 0.49)) / SR;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  if (type === "lowpass") {
    // Web Audio treats low-pass Q in dB.
    const alpha = sin / (2 * Math.pow(10, q / 20));
    const a0 = 1 + alpha;
    return { b0: (1 - cos) / 2 / a0, b1: (1 - cos) / a0, b2: (1 - cos) / 2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
  }
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha;
  return { b0: alpha / a0, b1: 0, b2: -alpha / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
}

function makeFilterState() {
  return { x1: 0, x2: 0, y1: 0, y2: 0 };
}

function runBiquad(c, s, x) {
  const y = c.b0 * x + c.b1 * s.x1 + c.b2 * s.x2 - c.a1 * s.y1 - c.a2 * s.y2;
  s.x2 = s.x1;
  s.x1 = x;
  s.y2 = s.y1;
  s.y1 = y;
  return y;
}

class Bus {
  constructor(seconds) {
    this.data = new Float64Array(Math.ceil(seconds * SR));
    this.rand = prng(9001);
  }

  // Oscillator with frequency and gain automation, optional per-voice low-pass.
  voice({ t, d, freq, gain, type = "sine", lowpass = null }) {
    const i0 = Math.floor(t * SR);
    const i1 = Math.min(this.data.length, Math.ceil((t + d + 0.05) * SR));
    let phase = 0;
    const lp = lowpass ? biquad("lowpass", lowpass, 1) : null;
    const st = makeFilterState();
    for (let i = i0; i < i1; i++) {
      const time = i / SR;
      const f = expCurve(freq, time);
      phase += (2 * Math.PI * f) / SR;
      let x;
      if (type === "triangle") x = (2 / Math.PI) * Math.asin(Math.sin(phase));
      else x = Math.sin(phase);
      if (lp) x = runBiquad(lp, st, x);
      this.data[i] += x * expCurve(gain, time);
    }
  }

  tone(f, t, d, v, type = "sine", atk = 0.005, det = 0) {
    const fr = f * Math.pow(2, det / 1200);
    this.voice({ t, d, type, freq: [[t, fr]], gain: [[t, FLOOR], [t + atk, v], [t + d, FLOOR]] });
  }

  glass(f, t, v, d) {
    this.tone(f, t, d, v, "sine", 0.006);
    this.tone(f * 2.756, t, d * 0.42, v * 0.3, "sine", 0.004);
    this.tone(f * 5.404, t, d * 0.2, v * 0.1, "sine", 0.003);
    this.tone(f, t, d * 0.9, v * 0.22, "sine", 0.006, 7);
  }

  mallet(f, t, v, d) {
    this.tone(f, t, d, v, "sine", 0.002);
    this.tone(f * 3.93, t, d * 0.22, v * 0.28, "sine", 0.0015);
    this.tone(f * 10.1, t, 0.04, v * 0.08, "sine", 0.001);
  }

  bub(f, t, v, d, up) {
    const f0 = up ? f * 0.62 : f * 1.35;
    const f1 = up ? f * 1.28 : f * 0.55;
    this.voice({ t, d, freq: [[t, f0], [t + d * 0.75, f1]], gain: [[t, FLOOR], [t + 0.01, v], [t + d, FLOOR]] });
  }

  soft(f, t, v, d) {
    this.voice({
      t, d, type: "triangle", lowpass: f * 2.2,
      freq: [[t, f], [t + d, f * 0.97]],
      gain: [[t, FLOOR], [t + 0.012, v], [t + d, FLOOR]],
    });
  }

  // Band-passed noise sweep.
  air(t, d, v, f0, f1) {
    const i0 = Math.floor(t * SR);
    const i1 = Math.min(this.data.length, Math.ceil((t + d) * SR));
    const freq = [[t, f0], [t + d * 0.45, f1], [t + d, f0 * 1.2]];
    const gain = [[t, FLOOR], [t + d * 0.4, v], [t + d, FLOOR]];
    const st = makeFilterState();
    for (let i = i0; i < i1; i++) {
      const time = i / SR;
      const c = biquad("bandpass", expCurve(freq, time), 0.9);
      const y = runBiquad(c, st, this.rand() * 2 - 1);
      this.data[i] += y * expCurve(gain, time);
    }
  }
}

const STYLES = {
  glass: {
    wet: 0.26,
    scan: (b, t) => { b.glass(N.E6, t, 0.07, 0.9); b.glass(N.B6, t + 0.085, 0.055, 1); },
    clean: (b, t) => { b.air(t, 0.75, 0.045, 380, 2400); b.glass(N.G5, t + 0.06, 0.05, 1.1); b.glass(N.D6, t + 0.16, 0.04, 1.1); },
    done: (b, t) => { [N.C6, N.E6, N.G6, N.D7].forEach((f, i) => b.glass(f, t + i * 0.07, 0.07 - i * 0.009, 1.5)); },
    error: (b, t) => { b.soft(N.E5, t, 0.09, 0.32); b.soft(N.C5, t + 0.15, 0.09, 0.55); },
  },
  marimba: {
    wet: 0.14,
    scan: (b, t) => { b.mallet(N.G5, t, 0.13, 0.45); b.mallet(N.D6, t + 0.09, 0.11, 0.5); },
    clean: (b, t) => { [N.C5, N.G5, N.C6].forEach((f, i) => b.mallet(f, t + i * 0.06, 0.12, 0.5)); },
    done: (b, t) => { [N.C5, N.E5, N.G5, N.C6, N.E6].forEach((f, i) => b.mallet(f, t + i * 0.065, 0.13, 0.7)); },
    error: (b, t) => { b.mallet(N.D5, t, 0.13, 0.4); b.mallet(N.A4, t + 0.13, 0.13, 0.6); },
  },
  bubble: {
    wet: 0.18,
    scan: (b, t) => { b.bub(N.C6, t, 0.12, 0.14, 1); b.bub(N.G6, t + 0.1, 0.1, 0.14, 1); },
    clean: (b, t) => {
      b.bub(N.G5, t, 0.11, 0.13, 1); b.bub(N.C6, t + 0.07, 0.1, 0.13, 1); b.bub(N.E6, t + 0.14, 0.09, 0.13, 1);
      b.air(t + 0.05, 0.5, 0.025, 700, 3200);
    },
    done: (b, t) => { [N.C6, N.E6, N.G6, N.C7].forEach((f, i) => b.bub(f, t + i * 0.075, 0.11, 0.16, 1)); b.glass(N.C7, t + 0.32, 0.03, 0.9); },
    error: (b, t) => { b.bub(N.E5, t, 0.13, 0.26, 0); b.bub(N.C5, t + 0.18, 0.12, 0.32, 0); },
  },
};
const EVENTS = ["scan", "clean", "done", "error"];

// ---------------------------------------------------------------- convolution reverb

const FFT_SIZE = 1 << 18;

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function buildImpulse() {
  const len = Math.floor(SR * 2.2);
  const rand = prng(42);
  const channels = [new Float64Array(len), new Float64Array(len)];
  let power = 0;
  for (const ch of channels) {
    for (let i = 0; i < len; i++) {
      ch[i] = (rand() * 2 - 1) * Math.pow(1 - i / len, 3.2);
      power += ch[i] * ch[i];
    }
  }
  // Same normalization as a Web Audio ConvolverNode with normalize = true.
  const scale = (1 / Math.sqrt(power / (2 * len))) * Math.pow(10, -58 / 20) * (44100 / SR);
  return channels.map((ch) => {
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);
    for (let i = 0; i < len; i++) re[i] = ch[i] * scale;
    fft(re, im, false);
    return { re, im };
  });
}

function convolve(signal, ir) {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  re.set(signal.subarray(0, Math.min(signal.length, FFT_SIZE)));
  fft(re, im, false);
  for (let i = 0; i < FFT_SIZE; i++) {
    const r = re[i] * ir.re[i] - im[i] * ir.im[i];
    im[i] = re[i] * ir.im[i] + im[i] * ir.re[i];
    re[i] = r;
  }
  fft(re, im, true);
  return re;
}

// ---------------------------------------------------------------- mix and output

function compress(left, right) {
  const threshold = -16;
  const knee = 10;
  const ratio = 3.5;
  const curve = (x) => {
    const over = x - threshold;
    if (2 * over < -knee) return x;
    if (2 * Math.abs(over) <= knee) return x + ((1 / ratio - 1) * Math.pow(over + knee / 2, 2)) / (2 * knee);
    return threshold + over / ratio;
  };
  const makeup = Math.pow(1 / Math.pow(10, curve(0) / 20), 0.6);
  const att = Math.exp(-1 / (0.004 * SR));
  const rel = Math.exp(-1 / (0.2 * SR));
  let env = 0;
  for (let i = 0; i < left.length; i++) {
    const peak = Math.max(Math.abs(left[i]), Math.abs(right[i]), 1e-9);
    const level = 20 * Math.log10(peak);
    const reduction = curve(level) - level;
    env = reduction < env ? att * env + (1 - att) * reduction : rel * env + (1 - rel) * reduction;
    const g = Math.pow(10, env / 20) * makeup;
    left[i] *= g;
    right[i] *= g;
  }
}

function render(style, event, impulse) {
  const def = STYLES[style];
  const bus = new Bus(2.6);
  def[event](bus, START);
  const dry = new Float64Array(bus.data.length);
  const lp = biquad("lowpass", 9000, 1);
  const st = makeFilterState();
  for (let i = 0; i < dry.length; i++) dry[i] = runBiquad(lp, st, bus.data[i]);
  const wetL = convolve(bus.data, impulse[0]);
  const wetR = convolve(bus.data, impulse[1]);
  const length = Math.min(FFT_SIZE, bus.data.length + impulse.length + Math.floor(SR * 2.2));
  const left = new Float64Array(length);
  const right = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const d = i < dry.length ? dry[i] : 0;
    left[i] = d + def.wet * wetL[i];
    right[i] = d + def.wet * wetR[i];
  }
  compress(left, right);
  return { left, right };
}

function trim(sound, threshold) {
  let end = sound.left.length - 1;
  while (end > 0 && Math.abs(sound.left[end]) < threshold && Math.abs(sound.right[end]) < threshold) end--;
  end = Math.min(sound.left.length, end + Math.floor(SR * 0.01));
  const fade = Math.floor(SR * 0.02);
  for (let i = 0; i < fade && end - 1 - i >= 0; i++) {
    const g = i / fade;
    sound.left[end - 1 - i] *= g;
    sound.right[end - 1 - i] *= g;
  }
  return { left: sound.left.subarray(0, end), right: sound.right.subarray(0, end) };
}

function writeWav(file, sound, gain) {
  const frames = sound.left.length;
  const buf = Buffer.alloc(44 + frames * 4);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + frames * 4, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, sound.left[i] * gain));
    const r = Math.max(-1, Math.min(1, sound.right[i] * gain));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 46 + i * 4);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

function main() {
  const impulse = buildImpulse();
  const renders = [];
  let peak = 0;
  for (const style of Object.keys(STYLES)) {
    for (const event of EVENTS) {
      const sound = render(style, event, impulse);
      for (let i = 0; i < sound.left.length; i++) peak = Math.max(peak, Math.abs(sound.left[i]), Math.abs(sound.right[i]));
      renders.push({ style, event, sound });
    }
  }
  // Keep the loudest sound below -1 dBFS at full volume; relative levels stay as designed.
  const gain = Math.min(1, 0.89 / peak);
  const manifest = {};
  for (const { style, event, sound } of renders) {
    // End each file once its reverb tail is 45 dB below the sound's own peak.
    let own = 0;
    for (let i = 0; i < sound.left.length; i++) own = Math.max(own, Math.abs(sound.left[i]), Math.abs(sound.right[i]));
    const trimmed = trim(sound, own * Math.pow(10, -45 / 20));
    writeWav(path.join(OUT_DIR, style, `${event}.wav`), trimmed, gain);
    manifest[style] = manifest[style] || {};
    manifest[style][event] = Math.round((trimmed.left.length / SR) * 100) / 100;
  }
  fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`Peak ${peak.toFixed(3)}, gain ${gain.toFixed(3)}`);
  console.log(JSON.stringify(manifest));
}

main();
