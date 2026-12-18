#!/usr/bin/env node
// Writes the JSON fixtures the browser e2e scripts load directly, so a UI
// test can open a ready project without waiting for song analysis:
//   fixtures/hyrule_castle.song.json  (from tools/analyze.mjs output, or runs it)
//   fixtures/clip_c1.json             (proposeCuts(expected) + buildClip on clip1.wav)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFile } from './lib/node-audio.mjs';
import { proposeCuts } from '../src/speech/cuts.js';
import { buildClip } from '../src/speech/clip.js';
import { syllabify } from '../src/speech/syllabify.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FX = path.join(ROOT, 'fixtures');

const songOut = path.join(FX, 'hyrule_castle.song.json');
if (process.argv.includes('--reanalyze') || !fs.existsSync(songOut)) {
  execFileSync(process.execPath, [path.join(ROOT, 'tools/analyze.mjs'), path.join(FX, 'hyrule_castle.flac'), '--out', songOut], { stdio: 'inherit' });
}

const transcript = 'moth.er fuck.er son of a bitch';
const { sampleRate, channels } = await decodeFile(path.join(FX, 'clip1.wav'));
const mono = channels[0];
const labels = syllabify(transcript).syllables;
const prop = proposeCuts(mono, sampleRate, { expected: labels.length });
const slices = prop.slices ?? (() => {
  const b = [prop.speech.start, ...prop.cuts, prop.speech.end];
  return b.slice(0, -1).map((s, i) => ({ start: s, end: b[i + 1] }));
})();
// clip_c1_auto.json: the automatic head start. clip_c1.json: hand-checked
// cuts (test/speech/fixtures.test.js HAND_CUTS), i.e. what the slice editor
// produces once a user has confirmed the cuts. The cuts are the syllable
// boundaries of the acoustic reference (.smoke/accept/m2-truth/truth.json),
// from the start of "moth" to the end of "bitch".
const auto = buildClip({ id: 'c1', audio: 'clip1.wav', sampleRate, transcript, slices, labels, mono });
fs.writeFileSync(path.join(FX, 'clip_c1_auto.json'), `${JSON.stringify(auto, null, 1)}\n`);
const HAND_CUTS = [0.445, 0.803, 1.158, 1.49, 1.685, 2.085, 2.17, 2.495, 3.3];
const hand = HAND_CUTS.slice(0, -1).map((start, i) => ({ start, end: HAND_CUTS[i + 1] }));
const clip = buildClip({ id: 'c1', audio: 'clip1.wav', sampleRate, transcript, slices: hand, labels, mono });
fs.writeFileSync(path.join(FX, 'clip_c1.json'), `${JSON.stringify(clip, null, 1)}\n`);
console.log(`clip_c1.json: ${clip.syllables.length} syllables (expected ${labels.length}, mismatch ${prop.mismatch})`);
for (const s of clip.syllables) console.log(`  ${s.id.padEnd(5)} ${s.label.padEnd(6)} ${s.start.toFixed(3)}-${s.end.toFixed(3)} anchor ${s.anchor.toFixed(3)} f0 ${s.f0_hz?.toFixed(0) ?? '-'} voiced ${s.voiced.toFixed(2)}`);
