#!/usr/bin/env node
// Builds fixtures/lines.wav and fixtures/clip_lines.json: three consecutive
// lines of the example recording, so drafts can move from one line to the next.
//   node tools/build-lines-fixture.mjs [--src V:/hyrule-nail-remixes]
// The middle line is clip c1's hand-checked cuts. The others are the
// aligner's cuts (hubert-large-q4), with "it" and "fuck" of the first line
// moved to the dev-set onsets, because the aligner put them over 0.5 s late.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFile } from './lib/node-audio.mjs';
import { buildClip } from '../src/speech/clip.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const SRC = args.includes('--src') ? args[args.indexOf('--src') + 1] : (process.env.REMIX_FIXTURE_SRC || path.resolve(ROOT, '../hyrule-nail-remixes'));
const out = (f) => path.join(ROOT, 'fixtures', f);
const C1_AT = 2.6; // where clip1.wav starts in the recording

execFileSync('ffmpeg', ['-v', 'error', '-y', '-t', '9', '-i', path.join(SRC, 'work/vox_vocals.wav'), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', out('lines.wav')]);
const { channels: [mono], sampleRate } = await decodeFile(out('lines.wav'));
const c1 = JSON.parse(fs.readFileSync(out('clip_c1.json'), 'utf8')).syllables;
const line = (edges) => edges.slice(1).map((end, i) => ({ start: edges[i], end }));
const clip = buildClip({
  id: 'lines', audio: 'lines.wav', sampleRate, mono,
  transcript: 'god damn it fuck moth.er fuck.er son of a bitch get in the fuck.ing hole',
  slices: [
    ...line([0.43, 0.977, 1.4, 1.8, 2.7]),
    ...c1.map((s) => ({ start: C1_AT + s.start, end: C1_AT + s.end })),
    ...line([6.122, 6.599, 6.888, 7.133, 7.462, 7.792, 8.6]),
  ],
});
// The middle line keeps every measurement of c1, so it plays exactly as c1 does.
c1.forEach((s, i) => {
  const t = clip.syllables[4 + i];
  Object.assign(t, s, { id: t.id, word: t.word, phrase: t.phrase, start: s.start + C1_AT, end: s.end + C1_AT, anchor: s.anchor + C1_AT });
});
fs.writeFileSync(out('clip_lines.json'), JSON.stringify(clip, null, 1));
for (const s of clip.syllables) console.log(s.label.padEnd(6), s.start.toFixed(3), s.anchor.toFixed(3), s.end.toFixed(3), `${s.loudness_db} dB`, `${s.f0_hz} Hz`, s.f0_confident);
