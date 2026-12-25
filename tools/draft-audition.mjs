#!/usr/bin/env node
// Renders one section of the fixture song with the fixture clip placed by
// each auto-draft style (src/core/autoDraft.js), for judging by ear.
//   node tools/draft-audition.mjs [section index] [vocal gain dB]
// Writes out/auto-draft/<name>.mp3 (with the song) and <name>-vocal.wav (the
// voice alone, same start). Needs fixtures/ (and tools/build-lines-fixture.mjs
// run once) and ffmpeg. The speech style is rendered twice: moving on to the
// recording's next line, and going back to the one before.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFile } from './lib/node-audio.mjs';
import { parseMidi, midiMelody } from '../src/analysis/midi.js';
import { BeatGrid, canonicalPos } from '../src/core/grid.js';
import { createProject, putEvent } from '../src/core/project.js';
import { buildRenderPlan } from '../src/core/renderPlan.js';
import { draftSection, tuneNotes, DRAFT_STYLES } from '../src/core/autoDraft.js';
import { sliceOf } from '../src/core/slices.js';
import { renderMix } from '../src/audio/exporter.js';
import { encodeWav } from '../src/audio/wav.js';
import { loadRubberBand, renderFit } from '../src/engine/rubberband.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(ROOT, ...p);
const OUT = at('out/auto-draft');
const section = Number(process.argv[2] ?? 3);
const gain = Number(process.argv[3] ?? 0);

const song = JSON.parse(fs.readFileSync(at('fixtures/hyrule_castle.song.json'), 'utf8'));
const clip = JSON.parse(fs.readFileSync(at('fixtures/clip_lines.json'), 'utf8'));
const grid = new BeatGrid(song.beats);
const { start_beat: from, end_beat: to, label } = song.sections[section];

// The transcription is in real seconds, written as 120 BPM (half a second a
// beat). Its notes start a little late, so starts go to the nearest quarter beat.
const midi = midiMelody(parseMidi(fs.readFileSync(at('fixtures/hyrule_basicpitch.mid'))), { track: 1, offsetBeats: 0, beatScale: 1, chordPick: 'highest' });
const timed = midi.map((n) => ({ ...n, start_beat: grid.posAt(n.start_beat * 0.5), end_beat: grid.posAt(n.end_beat * 0.5) }));
const melodyNotes = tuneNotes(timed, from, to).map((n) => ({ ...n, start_beat: Math.round(n.start_beat * 4) / 4 }));

const voice = await decodeFile(at('fixtures/lines.wav'));
const bed = await decodeFile(at('fixtures/hyrule_castle.flac'));
const mono = new Float32Array(voice.channels[0].length);
for (const c of voice.channels) for (let i = 0; i < mono.length; i++) mono[i] += c[i] / voice.channels.length;
const rb = await loadRubberBand(fs.readFileSync(at('vendor/rubberband-wasm/rubberband.wasm')));

fs.mkdirSync(OUT, { recursive: true });
console.log(`section ${label}, beats ${from} to ${to}`);
const LINE = 1; // "mother fucker son of a bitch"
const takes = Object.keys(DRAFT_STYLES).flatMap((style, k) => (style === 'speech'
  ? [{ style, step: 1, file: `${k + 1}a-${style}-next-line` }, { style, step: -1, file: `${k + 1}b-${style}-previous-line` }]
  : [{ style, step: 1, file: `${k + 1}-${style}` }]));
for (const { style, step, file: base } of takes) {
  const project = createProject({ clipFiles: ['clip_lines.json'], clipIds: ['lines'] });
  const events = draftSection({ clip, grid, from, to, style, melodyNotes, line: LINE, step });
  for (const e of events) putEvent(project, e);
  const plan = buildRenderPlan({ project, song, clips: [clip], grid, melodyNotes });
  const name = path.join(OUT, base);
  for (const vocalOnly of [true, false]) {
    const r = await renderMix({
      plan, bed, vocalOnly, clipOf: () => ({ mono, sampleRate: voice.sampleRate }),
      mix: { song_gain_db: 0, vocal_gain_db: gain, duck_db: 4 }, render: (job) => { const x = renderFit(rb, job); return x.samples ?? x; },
    });
    const sample = (pos) => Math.max(0, Math.round((grid.timeAt(pos) + (r.offsetSec ?? 0)) * r.sampleRate));
    const [a, b] = [sample(from - 4), sample(to + 2)];
    const wav = encodeWav(r.channels.map((c) => c.slice(a, b)), r.sampleRate, { bitDepth: 24 });
    const file = `${name}${vocalOnly ? '-vocal' : ''}.wav`;
    fs.writeFileSync(file, Buffer.from(wav.buffer ?? wav));
    if (vocalOnly) continue;
    const end = (b - a) / r.sampleRate - 1.2;
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', file, '-af', `afade=t=in:d=0.3,afade=t=out:st=${end}:d=1.2`, '-b:a', '192k', `${name}.mp3`]);
    fs.rmSync(file);
    if (r.warnings.length) console.log(r.warnings);
  }
  console.log(`${base}: ${events.length} placements`);
  console.log(`  ${events.map((e) => `${sliceOf(clip, e.syllable).label}@${canonicalPos(e.pos - from)}`).join(' ')}`);
}
