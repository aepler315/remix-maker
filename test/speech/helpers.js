// Shared test helpers for the speech area: a minimal PCM WAV reader (tests
// must not depend on src/audio/wav.js, owned elsewhere), fixture lookup and
// deterministic synthetic speech-like signals.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(ROOT, 'fixtures');

/** Absolute fixture path, or null when it is missing (tests then skip). */
export function fixture(name) {
  const p = path.join(FIXTURES, name);
  return fs.existsSync(p) ? p : null;
}

/** Skip option for node:test when a fixture is missing. */
export function skipUnless(...names) {
  const missing = names.filter((n) => !fixture(n));
  return missing.length ? `fixture missing: ${missing.join(', ')} (run npm run fixtures)` : false;
}

/** 16/24-bit PCM or 32-bit float WAV -> { sampleRate, mono: Float32Array } (channels averaged). */
export function readWavMono(file) {
  const b = fs.readFileSync(file);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') fmt = { tag: dv.getUint16(off + 8, true), ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) };
    else if (id === 'data') data = { off: off + 8, size: Math.min(size, b.length - off - 8) };
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error(`${file}: not a WAV file`);
  const bytes = fmt.bits / 8, frame = bytes * fmt.ch, n = Math.floor(data.size / frame);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const o = data.off + i * frame + c * bytes;
      if (fmt.tag === 3 && bytes === 4) acc += dv.getFloat32(o, true);
      else if (bytes === 2) acc += dv.getInt16(o, true) / 32768;
      else if (bytes === 3) acc += ((dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608);
      else throw new Error(`${file}: unsupported WAV format`);
    }
    mono[i] = acc / fmt.ch;
  }
  return { sampleRate: fmt.sr, mono };
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Writes a vowel-like harmonic complex into `out` from t0 to t1 (seconds):
 * f0 with harmonics rolling off, raised-cosine attack and release.
 */
export function addVowel(out, sampleRate, { t0, t1, f0, amp = 0.3, attackMs = 15, releaseMs = 30, harmonics = 8 }) {
  const a = Math.round(t0 * sampleRate), b = Math.min(out.length, Math.round(t1 * sampleRate));
  const att = Math.max(1, Math.round(attackMs * sampleRate / 1000)), rel = Math.max(1, Math.round(releaseMs * sampleRate / 1000));
  for (let i = a; i < b; i++) {
    const t = (i - a) / sampleRate;
    let g = 1;
    if (i - a < att) g = 0.5 - 0.5 * Math.cos(Math.PI * (i - a) / att);
    if (b - i < rel) g *= 0.5 - 0.5 * Math.cos(Math.PI * (b - i) / rel);
    let v = 0;
    for (let h = 1; h <= harmonics; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
    out[i] += amp * g * v;
  }
  return out;
}

/** Adds white noise (deterministic) between t0 and t1. */
export function addNoise(out, sampleRate, { t0 = 0, t1 = out.length / sampleRate, amp = 0.01, seed = 7 } = {}) {
  const r = rng(seed);
  const a = Math.round(t0 * sampleRate), b = Math.min(out.length, Math.round(t1 * sampleRate));
  for (let i = a; i < b; i++) out[i] += amp * (2 * r() - 1);
  return out;
}

/** The example clip's hand-tuned vowel onsets (clip1 seconds), from the
 *  prior hyrule-nail-remixes vox.py (vox_vocals 3.075 ... 5.15 minus the
 *  2.60 s cut). No of/a: that script never placed them. */
export const CLIP1_ORACLE = { moth: 0.475, er1: 0.81, fuck: 1.23, er2: 1.53, son: 1.84, bitch: 2.55 };
