import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFile, toAudioBufferLike, encodeWav16, writeWav16, sha256Bytes, sha256File, hasTool } from '../../tools/lib/node-audio.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rm-analysis-'));

test('WAV writer: RIFF header, 16-bit PCM interleaved, clipped and rounded', () => {
  const L = Float32Array.from([0, 1, -1, 0.5, 2]);
  const R = Float32Array.from([0.25, -0.25, 0, -2, -0.5]);
  const b = encodeWav16([L, R], 48000);
  assert.equal(b.toString('latin1', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), b.length - 8);
  assert.equal(b.toString('latin1', 8, 16), 'WAVEfmt ');
  assert.equal(b.readUInt16LE(20), 1); // PCM
  assert.equal(b.readUInt16LE(22), 2);
  assert.equal(b.readUInt32LE(24), 48000);
  assert.equal(b.readUInt32LE(28), 48000 * 4);
  assert.equal(b.readUInt16LE(32), 4);
  assert.equal(b.readUInt16LE(34), 16);
  assert.equal(b.toString('latin1', 36, 40), 'data');
  assert.equal(b.readUInt32LE(40), 5 * 4);
  const s = (i, c) => b.readInt16LE(44 + i * 4 + c * 2);
  assert.deepEqual([s(0, 0), s(0, 1)], [0, 8192]);
  assert.deepEqual([s(1, 0), s(1, 1)], [32767, -8192]);
  // Full scale is asymmetric in 16-bit PCM: -1 reaches -32768.
  assert.equal(s(2, 0), -32768);
  assert.equal(s(4, 0), 32767); // clipped
  assert.equal(s(3, 1), -32768);
});

test('AudioBuffer stand-in', () => {
  const ch = [new Float32Array(44100), new Float32Array(44100)];
  const buf = toAudioBufferLike({ sampleRate: 44100, channels: ch });
  assert.equal(buf.sampleRate, 44100);
  assert.equal(buf.length, 44100);
  assert.equal(buf.numberOfChannels, 2);
  assert.equal(buf.duration, 1);
  assert.equal(buf.getChannelData(1), ch[1]);
});

test('sha256 of bytes and of a file agree', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.bin');
  fs.writeFileSync(f, Buffer.from('abc'));
  assert.equal(sha256Bytes(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256File(f), sha256Bytes(Buffer.from('abc')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('decode round trip through ffmpeg keeps rate, channels and samples', { skip: !hasTool('ffmpeg') && 'ffmpeg not on PATH' }, async () => {
  const dir = tmp();
  const f = path.join(dir, 'tone.wav');
  const n = 22050, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 22050); R[i] = -0.25; }
  writeWav16(f, [L, R], 22050);
  const dec = await decodeFile(f);
  assert.equal(dec.sampleRate, 22050);
  assert.equal(dec.channels.length, 2);
  assert.equal(dec.channels[0].length, n);
  for (let i = 0; i < n; i += 997) assert.ok(Math.abs(dec.channels[0][i] - L[i]) < 1e-4);
  assert.ok(Math.abs(dec.channels[1][100] + 0.25) < 1e-4);
  await assert.rejects(decodeFile(path.join(dir, 'missing.wav')));
  fs.rmSync(dir, { recursive: true, force: true });
});
