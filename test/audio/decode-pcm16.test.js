import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rescalePcm16, pcmBits } from '../../src/audio/decode.js';

function lattice(n, posScale, seed = 1) {
  const d = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const k = (s % 65536) - 32768;
    d[i] = k > 0 ? k / posScale : k / 32768;
  }
  return d;
}

test('Chrome-scaled 16-bit samples are put on the k/32768 scale', () => {
  const chrome = lattice(20000, 32767);
  const node = lattice(20000, 32768);
  assert.equal(rescalePcm16([chrome]), true);
  assert.deepEqual(chrome, node);
});

test('samples already on k/32768 are left alone', () => {
  const d = lattice(20000, 32768);
  const before = d.slice();
  assert.equal(rescalePcm16([d]), false);
  assert.deepEqual(d, before);
});

test('float audio (not on either lattice) is left alone', () => {
  const d = new Float32Array(5000).map((_, i) => Math.sin(i * 0.013) * 0.7);
  const before = d.slice();
  assert.equal(rescalePcm16([d]), false);
  assert.deepEqual(d, before);
});

test('silence and very quiet audio are left alone', () => {
  assert.equal(rescalePcm16([new Float32Array(1000)]), false);
  assert.equal(rescalePcm16([new Float32Array(1000).fill(3 / 32767)]), false);
});

function wavHeader(fmt, bits) {
  const u8 = new Uint8Array(44);
  const dv = new DataView(u8.buffer);
  u8.set([82, 73, 70, 70], 0); dv.setUint32(4, 36, true); u8.set([87, 65, 86, 69], 8);
  u8.set([102, 109, 116, 32], 12); dv.setUint32(16, 16, true);
  dv.setUint16(20, fmt, true); dv.setUint16(22, 1, true); dv.setUint32(24, 44100, true);
  dv.setUint16(34, bits, true);
  u8.set([100, 97, 116, 97], 36);
  return u8;
}

test('pcmBits reads WAV PCM and FLAC bit depths, null for float WAV', () => {
  assert.equal(pcmBits(wavHeader(1, 16)), 16);
  assert.equal(pcmBits(wavHeader(1, 24)), 24);
  assert.equal(pcmBits(wavHeader(3, 32)), null);
  const flac = new Uint8Array(42);
  flac.set([0x66, 0x4c, 0x61, 0x43], 0);
  // STREAMINFO body at 8: bps-1 = 15 -> low bit of byte 20 is 0, high nibble of byte 21 is 0xF.
  flac[8 + 12] = 0x00; flac[8 + 13] = 0xf0;
  assert.equal(pcmBits(flac), 16);
  assert.equal(pcmBits(new Uint8Array([1, 2, 3])), null);
});
