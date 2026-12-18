import test from 'node:test';
import assert from 'node:assert/strict';
import { pitchSetMargin, keyConfidences, keyFeatures, keyFeaturesAsync, KEY_FEATURE_OPTIONS } from '../../src/analysis/keyConfidence.js';
import { exportSongJson } from '../../src/analysis/songJson.js';
import { SEMITONE_LO } from '../../vendor/midio-pixel/src/audio/PitchTracker.js';

const KEY = (name) => {
  const pcs = { C: 0, Db: 1, D: 2, Eb: 3, E: 4, F: 5, Gb: 6, G: 7, Ab: 8, A: 9, Bb: 10, B: 11 };
  const minor = name.endsWith('m');
  return pcs[minor ? name.slice(0, -1) : name] + (minor ? 12 : 0);
};
const scoresOf = (pairs, base = 0.3) => {
  const s = new Float64Array(24).fill(base);
  for (const [k, v] of Object.entries(pairs)) s[KEY(k)] = v;
  return s;
};

test('pitch-set margin ignores the relative key (same notes) and counts the parallel key (other notes)', () => {
  // C major and A minor tie: the notes are certain, the mode is not.
  assert.equal(pitchSetMargin(scoresOf({ C: 0.6, Am: 0.6, G: 0.5 }), KEY('C')), 1);
  // D major ties D minor (F major's notes): the notes themselves are in doubt,
  // however far both lead the rest (Hyrule Castle's second region).
  assert.equal(pitchSetMargin(scoresOf({ D: 0.511, Dm: 0.511, Bm: 0.44 }), KEY('D')), 0);
  // The pitch set takes the better of the pair: A minor named, C major scored higher.
  assert.ok(Math.abs(pitchSetMargin(scoresOf({ C: 0.62, Am: 0.58, F: 0.56 }), KEY('Am')) - (0.62 - 0.56) / 0.08) < 1e-9);
});

/** Pitch features of a passage: every frame sounds `pcs` (C4 octave). */
function features(spans, rate = 22050 / KEY_FEATURE_OPTIONS.hop) {
  const frames = [];
  for (const { seconds, pcs } of spans) {
    for (let f = 0; f < Math.round(seconds * rate); f++) {
      const s = new Float32Array(60);
      for (const pc of pcs) s[48 + pc - SEMITONE_LO] = 1;
      frames.push(s);
    }
  }
  return { rate, frames, brightness: new Float32Array(frames.length) };
}

test('keyConfidences: a clear C major passage is sure of its notes; per region, aligned with the vendored regions', () => {
  const bars = Array.from({ length: 16 }, (_, i) => ({ ms: i * 2000, numerator: 4 }));
  const tri = { C: [0, 4, 7], F: [5, 9, 0], G: [7, 11, 2], Am: [9, 0, 4], D: [2, 6, 9], A: [9, 1, 4] };
  // Eight bars of C major chords, then eight of D major (a modulation).
  const names = ['C', 'F', 'G', 'C', 'Am', 'F', 'G', 'C', 'D', 'G', 'A', 'D', 'G', 'A', 'D', 'D'];
  const feats = features(names.map((n) => ({ seconds: 2, pcs: tri[n] })));
  const chords = names.map((n, i) => ({ tMs: i * 2000, endMs: (i + 1) * 2000, root: tri[n][0], quality: n.endsWith('m') ? 'minor' : 'major', confidence: 1 }));
  const result = {
    barGrid: bars, beatPeriodMs: 500, durationMs: 32000,
    harmony: {
      key: { tonic: 0, mode: 'major', confidence: 0 },
      regions: [{ tMs: 0, endMs: 16000, tonic: 0, mode: 'major', confidence: 0.2 }, { tMs: 16000, endMs: 32000, tonic: 2, mode: 'major', confidence: 0.3 }],
      chords,
    },
  };
  const kc = keyConfidences(feats, result);
  assert.equal(kc.regions.length, 2);
  assert.ok(kc.regions[0].confidence > 0.5, JSON.stringify(kc));
  assert.ok(kc.regions[1].confidence > 0.5, JSON.stringify(kc));
  // Two regions: the song key is its home region's reading.
  assert.deepEqual(kc.key, kc.regions[0]);
  // The exporter writes the pitch-set margin as `confidence` and keeps the
  // vendored confidence as `mode_confidence`.
  const song = exportSongJson(result, { sampleRate: 44100, durationS: 32, keyConfidence: kc });
  assert.deepEqual(song.key, { tonic: 'C', scale: 'major', confidence: kc.key.confidence, mode_confidence: 0 });
  assert.deepEqual(song.key_regions.map((r) => [r.tonic, r.confidence, r.mode_confidence]),
    [['C', kc.regions[0].confidence, 0.2], ['D', kc.regions[1].confidence, 0.3]]);
});

test('keyConfidences: no features (silence, too short) gives null and the exporter falls back to the vendored confidence', () => {
  assert.equal(keyFeatures(new Float32Array(100), 22050), null);
  assert.equal(keyConfidences(null, { harmony: { key: { tonic: 0, mode: 'major' } } }), null);
  const song = exportSongJson({ barGrid: [], beatPeriodMs: 500, durationMs: 4000, harmony: { key: { tonic: 9, mode: 'minor', confidence: 0.4 }, regions: [], chords: [] } },
    { sampleRate: 44100, durationS: 4 });
  assert.deepEqual(song.key, { tonic: 'A', scale: 'minor', confidence: 0.4, mode_confidence: 0.4 });
});

test('keyFeaturesAsync in pieces (with a caller yielder) is bit-identical to keyFeatures', async () => {
  const rate = 11025, n = rate * 7 + 1234;
  const x = new Float32Array(n);
  let seed = 3;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    x[i] = 0.3 * Math.sin((2 * Math.PI * 261.63 * i) / rate) + 0.2 * Math.sin((2 * Math.PI * 392 * i) / rate) + 0.05 * (seed / 4294967296 - 0.5);
  }
  const whole = keyFeatures(x, rate);
  let calls = 0;
  const pieces = await keyFeaturesAsync(x, rate, { maybeYield: async () => { calls++; return false; } });
  assert.ok(calls > 1, 'it went in pieces');
  assert.equal(pieces.rate, whole.rate);
  assert.equal(pieces.frames.length, whole.frames.length);
  for (let f = 0; f < whole.frames.length; f++) assert.deepEqual(pieces.frames[f], whole.frames[f], `frame ${f}`);
  assert.deepEqual(pieces.brightness, whole.brightness);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(keyFeaturesAsync(x, rate, { maybeYield: async () => false, abortSignal: ac.signal }));
});
