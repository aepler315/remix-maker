import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeWav, encodeWav } from '../../src/audio/wav.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');
const HAVE_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

// --- helpers ---------------------------------------------------------------

function u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); return b; }
function u16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return b; }
function ascii(s) { return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
/** A chunk with its pad byte; `declared` overrides the size field. */
function chunk(id, body, declared = body.length) {
  return cat(ascii(id), u32(declared), body, body.length & 1 ? new Uint8Array(1) : new Uint8Array(0));
}
function fmtBody(tag, nch, sr, bits, { blockAlign = nch * Math.ceil(bits / 8), sub = null } = {}) {
  const base = cat(u16(tag), u16(nch), u32(sr), u32(sr * blockAlign), u16(blockAlign), u16(bits));
  if (sub === null) return base;
  const guidTail = Uint8Array.from([0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]);
  return cat(base, u16(22), u16(bits), u32(0), u16(sub), guidTail);
}
function riff(...chunks) {
  const body = cat(ascii('WAVE'), ...chunks);
  return cat(ascii('RIFF'), u32(body.length), body);
}
function maxErr(a, b) {
  assert.equal(a.length, b.length);
  let e = 0;
  for (let i = 0; i < a.length; i++) e = Math.max(e, Math.abs(a[i] - b[i]));
  return e;
}
function tone(n, f, amp = 0.8, sr = 44100) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / sr));
}

// --- encode ----------------------------------------------------------------

test('16-bit round trip is exact on the integer grid without dither', () => {
  const x = Float32Array.from({ length: 2000 }, (_, i) => ((i * 37) % 65536 - 32768) / 32768);
  const d = decodeWav(encodeWav([x], 44100, { bitDepth: 16, dither: false }));
  assert.equal(d.sampleRate, 44100);
  assert.equal(d.bitDepth, 16);
  assert.equal(d.format, 'pcm');
  assert.deepEqual(d.channels[0], x);
});

test('24-bit round trip is exact on the integer grid', () => {
  const x = Float32Array.from({ length: 3001 }, (_, i) => (((i * 7919) % 16777216) - 8388608) / 8388608);
  const d = decodeWav(encodeWav([x, x], 48000, { bitDepth: 24 }));
  assert.equal(d.sampleRate, 48000);
  assert.equal(d.channels.length, 2);
  assert.deepEqual(d.channels[0], x);
  assert.deepEqual(d.channels[1], x);
});

test('32-bit float round trip is bit-exact, keeps overs, and writes NaN as 0', () => {
  const x = Float32Array.from([0, 1, -1, 1.5, -3.25, 1e-30, 0.123456789, NaN]);
  const d = decodeWav(encodeWav([x], 44100, { bitDepth: 32 }));
  assert.equal(d.format, 'float');
  assert.deepEqual(Array.from(d.channels[0]), [0, 1, -1, 1.5, -3.25, Math.fround(1e-30), Math.fround(0.123456789), 0]);
});

test('integer encodes saturate and never wrap', () => {
  const x = Float32Array.from([1, 1.5, -1, -1.5, 1e9, -1e9, Infinity, -Infinity, NaN]);
  const d16 = decodeWav(encodeWav([x], 8000, { bitDepth: 16, dither: false })).channels[0];
  assert.deepEqual(Array.from(d16, (v) => Math.round(v * 32768)), [32767, 32767, -32768, -32768, 32767, -32768, 32767, -32768, 0]);
  const d24 = decodeWav(encodeWav([x], 8000, { bitDepth: 24 })).channels[0];
  assert.deepEqual(Array.from(d24, (v) => Math.round(v * 8388608)),
    [8388607, 8388607, -8388608, -8388608, 8388607, -8388608, 8388607, -8388608, 0]);
  // Dither must not push a full-scale sample over the edge either.
  const dd = decodeWav(encodeWav([new Float32Array(5000).fill(1)], 8000, { bitDepth: 16 })).channels[0];
  for (const v of dd) assert.ok(v > 0.99 && v <= 32767 / 32768);
});

test('16-bit TPDF dither: bounded, unbiased, deterministic per seed', () => {
  const n = 40000;
  const x = new Float32Array(n).fill(0.3 + 0.37 / 32768); // between two codes
  const a = encodeWav([x], 44100, { bitDepth: 16, seed: 1 });
  const b = encodeWav([x], 44100, { bitDepth: 16, seed: 1 });
  const c = encodeWav([x], 44100, { bitDepth: 16, seed: 2 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  const d = decodeWav(a).channels[0];
  let mean = 0;
  for (let i = 0; i < n; i++) {
    const errLsb = (d[i] - x[i]) * 32768;
    assert.ok(Math.abs(errLsb) < 1.5 + 1e-9, `error ${errLsb} LSB`);
    mean += errLsb;
  }
  mean /= n;
  assert.ok(Math.abs(mean) < 0.02, `dither bias ${mean} LSB`);
  // Silence dithers to at most ±1 LSB, and not to a constant.
  const s = decodeWav(encodeWav([new Float32Array(10000)], 44100)).channels[0];
  const codes = new Set(Array.from(s, (v) => v * 32768));
  for (const v of codes) assert.ok(v >= -1 && v <= 1);
  assert.ok(codes.size > 1);
});

test('header layout: 16-bit PCM is the canonical 44-byte header', () => {
  const w = encodeWav([new Float32Array(10), new Float32Array(10)], 44100, { bitDepth: 16 });
  const dv = new DataView(w.buffer);
  assert.equal(w.length, 44 + 40);
  assert.equal(String.fromCharCode(...w.subarray(0, 4)), 'RIFF');
  assert.equal(dv.getUint32(4, true), w.length - 8);
  assert.equal(String.fromCharCode(...w.subarray(8, 16)), 'WAVEfmt ');
  assert.equal(dv.getUint32(16, true), 16);
  assert.equal(dv.getUint16(20, true), 1);
  assert.equal(dv.getUint16(22, true), 2);
  assert.equal(dv.getUint32(24, true), 44100);
  assert.equal(dv.getUint32(28, true), 44100 * 4);
  assert.equal(dv.getUint16(32, true), 4);
  assert.equal(dv.getUint16(34, true), 16);
  assert.equal(String.fromCharCode(...w.subarray(36, 40)), 'data');
  assert.equal(dv.getUint32(40, true), 40);
});

test('header layout: float has tag 3, cbSize 0 and a fact chunk', () => {
  const w = encodeWav([new Float32Array(7)], 22050, { bitDepth: 32 });
  const dv = new DataView(w.buffer);
  assert.equal(dv.getUint32(16, true), 18);
  assert.equal(dv.getUint16(20, true), 3);
  assert.equal(dv.getUint16(36, true), 0);
  assert.equal(String.fromCharCode(...w.subarray(38, 42)), 'fact');
  assert.equal(dv.getUint32(46, true), 7);
  assert.equal(String.fromCharCode(...w.subarray(50, 54)), 'data');
  assert.equal(dv.getUint32(54, true), 28);
  assert.equal(w.length, 58 + 28);
});

test('odd data size gets a pad byte counted in the RIFF size', () => {
  const w = encodeWav([Float32Array.from([0.5])], 44100, { bitDepth: 24 });
  const dv = new DataView(w.buffer);
  assert.equal(dv.getUint32(40, true), 3);
  assert.equal(w.length, 44 + 3 + 1);
  assert.equal(dv.getUint32(4, true), w.length - 8);
  assert.equal(decodeWav(w).channels[0][0], 0.5);
});

test('more than two channels are written as WAVE_FORMAT_EXTENSIBLE and round-trip', () => {
  const chans = [0.1, -0.2, 0.3, -0.4, 0.5, -0.6].map((v) => new Float32Array(50).fill(v));
  for (const bitDepth of [16, 24, 32]) {
    const w = encodeWav(chans, 48000, { bitDepth, dither: false });
    assert.equal(new DataView(w.buffer).getUint16(20, true), 0xfffe);
    const d = decodeWav(w);
    assert.equal(d.channels.length, 6);
    for (let c = 0; c < 6; c++) assert.ok(maxErr(d.channels[c], chans[c]) < 2 / 32768);
  }
});

test('channels of unequal length are zero-padded to the longest', () => {
  const d = decodeWav(encodeWav([Float32Array.from([0.5, 0.5, 0.5]), Float32Array.from([0.25])], 44100, { bitDepth: 32 }));
  assert.deepEqual(Array.from(d.channels[0]), [0.5, 0.5, 0.5]);
  assert.deepEqual(Array.from(d.channels[1]), [0.25, 0, 0]);
});

test('encodeWav rejects what it cannot write', () => {
  assert.throws(() => encodeWav([], 44100), /at least one channel/);
  assert.throws(() => encodeWav([new Float32Array(1)], 44100, { bitDepth: 8 }), /bitDepth/);
  assert.throws(() => encodeWav([new Float32Array(1)], 0), /sample rate/);
});

// --- decode ----------------------------------------------------------------

test('decodes 8-bit unsigned PCM', () => {
  const w = riff(chunk('fmt ', fmtBody(1, 1, 8000, 8)), chunk('data', Uint8Array.from([0, 64, 128, 192, 255])));
  const d = decodeWav(w);
  assert.deepEqual(Array.from(d.channels[0]), [-1, -0.5, 0, 0.5, 127 / 128]);
});

test('decodes 32-bit integer PCM (tag 1) and float64 (tag 3)', () => {
  const ints = new Int32Array([-2147483648, 0, 1073741824, 2147483647]);
  const d = decodeWav(riff(chunk('fmt ', fmtBody(1, 1, 44100, 32)), chunk('data', new Uint8Array(ints.buffer))));
  assert.deepEqual(Array.from(d.channels[0]), [-1, 0, 0.5, Math.fround(2147483647 / 2147483648)]);
  const f64 = new Float64Array([0.25, -0.75, 0.1]);
  const e = decodeWav(riff(chunk('fmt ', fmtBody(3, 1, 44100, 64)), chunk('data', new Uint8Array(f64.buffer))));
  assert.equal(e.format, 'float');
  assert.deepEqual(Array.from(e.channels[0]), [0.25, -0.75, Math.fround(0.1)]);
});

test('decodes WAVE_FORMAT_EXTENSIBLE by its SubFormat (PCM 24, float 32)', () => {
  const pcm = Uint8Array.from([0x00, 0x00, 0x40, 0x00, 0x00, 0xc0]); // +0.5, −0.5
  const d = decodeWav(riff(chunk('fmt ', fmtBody(0xfffe, 1, 96000, 24, { sub: 1 })), chunk('data', pcm)));
  assert.equal(d.sampleRate, 96000);
  assert.deepEqual(Array.from(d.channels[0]), [0.5, -0.5]);
  const f = new Float32Array([0.5, -0.25, 0.125, 1]);
  const e = decodeWav(riff(chunk('fmt ', fmtBody(0xfffe, 2, 44100, 32, { sub: 3 })), chunk('data', new Uint8Array(f.buffer))));
  assert.deepEqual(Array.from(e.channels[0]), [0.5, 0.125]);
  assert.deepEqual(Array.from(e.channels[1]), [-0.25, 1]);
});

test('skips LIST and unknown chunks, honours odd-size pad bytes, finds fmt after data', () => {
  const samples = new Int16Array([16384, -16384, 8192]);
  const data = new Uint8Array(samples.buffer);
  const list = chunk('LIST', cat(ascii('INFOISFT'), u32(5), ascii('abcde'), new Uint8Array(1))); // odd inner size
  const junk = chunk('junk', ascii('xyz')); // odd: 3 bytes + pad
  const w = riff(junk, chunk('data', data), list, chunk('fmt ', fmtBody(1, 1, 44100, 16)), chunk('cue ', new Uint8Array(4)));
  const d = decodeWav(w);
  assert.deepEqual(Array.from(d.channels[0]), [0.5, -0.5, 0.25]);
  // The odd chunk is what shifts every later offset; without the pad the next id would be misread.
  const w2 = riff(chunk('fmt ', fmtBody(1, 1, 44100, 16)), chunk('bext', ascii('a')), chunk('data', data));
  assert.deepEqual(Array.from(decodeWav(w2).channels[0]), [0.5, -0.5, 0.25]);
});

test('clamps a data size that runs past the end (truncated or streamed files, RF64)', () => {
  const samples = new Int16Array([16384, -16384, 8192, 4096]);
  const fmt = chunk('fmt ', fmtBody(1, 2, 44100, 16));
  const truncated = riff(fmt, cat(ascii('data'), u32(1000), new Uint8Array(samples.buffer)));
  let d = decodeWav(truncated);
  assert.deepEqual(Array.from(d.channels[0]), [0.5, 0.25]);
  assert.deepEqual(Array.from(d.channels[1]), [-0.5, 0.125]);
  const streamed = riff(fmt, cat(ascii('data'), u32(0xffffffff), new Uint8Array(samples.buffer), Uint8Array.from([7])));
  d = decodeWav(streamed);
  assert.equal(d.frames, 2); // the trailing partial frame is dropped
  const rf64 = cat(ascii('RF64'), u32(0xffffffff), ascii('WAVE'), chunk('ds64', new Uint8Array(28)), fmt,
    cat(ascii('data'), u32(0xffffffff), new Uint8Array(samples.buffer)));
  assert.deepEqual(Array.from(decodeWav(rf64).channels[0]), [0.5, 0.25]);
});

test('respects a padded blockAlign and odd container sizes (20-bit in 24)', () => {
  // 1 channel, 24-bit container, but blockAlign 4 (padded frames).
  const bytes = Uint8Array.from([0x00, 0x00, 0x40, 0xee, 0x00, 0x00, 0xc0, 0xee]);
  const d = decodeWav(riff(chunk('fmt ', fmtBody(1, 1, 44100, 20, { blockAlign: 4 })), chunk('data', bytes)));
  assert.deepEqual(Array.from(d.channels[0]), [0.5, -0.5]);
});

test('accepts ArrayBuffer and unaligned views (DataView fallback matches the fast path)', () => {
  const x = tone(999, 441, 0.7);
  for (const bitDepth of [16, 24, 32]) {
    const w = encodeWav([x, x], 44100, { bitDepth, dither: false });
    const ref = decodeWav(w);
    assert.deepEqual(decodeWav(w.buffer).channels, ref.channels);
    const shifted = new Uint8Array(w.length + 1);
    shifted.set(w, 1);
    assert.deepEqual(decodeWav(shifted.subarray(1)).channels, ref.channels, `unaligned ${bitDepth}`);
  }
});

test('decodeWav rejects what it cannot read', () => {
  assert.throws(() => decodeWav(new Uint8Array(4)), /too short/);
  assert.throws(() => decodeWav(ascii('RIFX\0\0\0\0WAVE')), /RIFX/);
  assert.throws(() => decodeWav(ascii('RIFF\0\0\0\0AVI ')), /not a RIFF\/WAVE/);
  assert.throws(() => decodeWav(riff(chunk('data', new Uint8Array(4)))), /no fmt/);
  assert.throws(() => decodeWav(riff(chunk('fmt ', fmtBody(1, 1, 8000, 16)))), /no data/);
  assert.throws(() => decodeWav(riff(chunk('fmt ', fmtBody(2, 1, 8000, 4)), chunk('data', new Uint8Array(4)))), /format tag 0x2/);
  assert.throws(() => decodeWav(riff(chunk('fmt ', fmtBody(3, 1, 8000, 16)), chunk('data', new Uint8Array(4)))), /float bit depth/);
});

// --- interop ---------------------------------------------------------------

test('interop: ffmpeg reads what we write, and we read what ffmpeg writes', { skip: !HAVE_FFMPEG && 'ffmpeg not on PATH' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rm-wav-'));
  try {
    const sr = 44100;
    const L = tone(4410, 440, 0.9);
    const R = tone(4410, 660, -0.5);
    const ffDecode = (file) => {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-acodec', 'pcm_f32le', '-'], { maxBuffer: 1 << 26 });
      const f = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
      const l = new Float32Array(f.length / 2);
      const r = new Float32Array(f.length / 2);
      for (let i = 0; i < l.length; i++) { l[i] = f[2 * i]; r[i] = f[2 * i + 1]; }
      return [l, r];
    };

    // Ours → ffmpeg: ffmpeg must see the same samples we decode ourselves.
    for (const bitDepth of [16, 24, 32]) {
      const file = join(dir, `ours${bitDepth}.wav`);
      const w = encodeWav([L, R], sr, { bitDepth, seed: 7 });
      writeFileSync(file, w);
      const mine = decodeWav(w).channels;
      const theirs = ffDecode(file);
      assert.equal(maxErr(theirs[0], mine[0]), 0, `ffmpeg vs us, ${bitDepth}-bit L`);
      assert.equal(maxErr(theirs[1], mine[1]), 0, `ffmpeg vs us, ${bitDepth}-bit R`);
    }

    // ffmpeg → ours, from the float master, across every PCM layout ffmpeg
    // writes (16/u8 plain, 24/32 EXTENSIBLE, float with fact, all with LIST).
    const master = join(dir, 'master.wav');
    writeFileSync(master, encodeWav([L, R], sr, { bitDepth: 32 }));
    const tags = {};
    for (const [codec, tol] of [['pcm_u8', 1 / 128], ['pcm_s16le', 1 / 32768], ['pcm_s24le', 1 / 8388608],
      ['pcm_s32le', 1e-7], ['pcm_f32le', 0], ['pcm_f64le', 0]]) {
      const file = join(dir, `${codec}.wav`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', master, '-c:a', codec, file]);
      const bytes = readFileSync(file);
      tags[codec] = bytes.readUInt16LE(20);
      const d = decodeWav(bytes);
      assert.equal(d.sampleRate, sr);
      assert.ok(maxErr(d.channels[0], L) <= tol, `${codec} L`);
      assert.ok(maxErr(d.channels[1], R) <= tol, `${codec} R`);
      assert.ok(bytes.includes(Buffer.from('LIST')), `${codec} should carry a LIST chunk`);
    }
    assert.equal(tags.pcm_s24le, 0xfffe, 'ffmpeg writes 24-bit as EXTENSIBLE');
    assert.equal(tags.pcm_f32le, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fixture: clip1.wav decodes sample-exact against ffmpeg', {
  skip: (!existsSync(join(FIXTURES, 'clip1.wav')) && 'fixtures/ missing (npm run fixtures)') || (!HAVE_FFMPEG && 'ffmpeg not on PATH'),
}, () => {
  const file = join(FIXTURES, 'clip1.wav');
  const d = decodeWav(readFileSync(file));
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-acodec', 'pcm_f32le', '-'], { maxBuffer: 1 << 26 });
  const ref = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  assert.equal(d.sampleRate, 44100);
  assert.equal(d.channels.length, 1);
  assert.ok(Math.abs(d.frames / d.sampleRate - 3.4) < 0.01, `duration ${d.frames / d.sampleRate}`);
  assert.equal(maxErr(d.channels[0], ref), 0);
});
