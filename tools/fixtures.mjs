#!/usr/bin/env node
// Builds fixtures/ (gitignored: copyrighted audio stays out of the repo) from
// the hyrule-nail-remixes working folder:
//   fixtures/hyrule_castle.flac  Hyrule Castle, The Wind Waker (Hajime Wakai), 248.8 s
//   fixtures/clip1.wav           "mother fucker son of a bitch", cut from the
//                                Demucs-separated vocal (vox_vocals.wav) 2.60-6.00 s
//   fixtures/clip1_raw.wav       the same span from the unseparated vox.mp3
//   fixtures/hyrule_basicpitch.mid  basic-pitch transcription (auto-detected,
//                                NOT a fan MIDI: weak test of the alignment controls)
//   node tools/fixtures.mjs [--src V:/Development/hyrule-nail-remixes]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const SRC = args.includes('--src') ? args[args.indexOf('--src') + 1] : (process.env.REMIX_FIXTURE_SRC || 'V:/Development/hyrule-nail-remixes');
const OUT = path.join(ROOT, 'fixtures');
fs.mkdirSync(OUT, { recursive: true });
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: 'inherit' });

fs.copyFileSync(path.join(SRC, 'src/hyrule.flac'), path.join(OUT, 'hyrule_castle.flac'));
ff('-ss', '2.60', '-to', '6.00', '-i', path.join(SRC, 'work/vox_vocals.wav'), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', path.join(OUT, 'clip1.wav'));
ff('-ss', '2.60', '-to', '6.00', '-i', path.join(SRC, 'src/vox.mp3'), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', path.join(OUT, 'clip1_raw.wav'));
ff('-i', path.join(SRC, 'src/vox.mp3'), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', path.join(OUT, 'vox_full.wav'));
fs.copyFileSync(path.join(SRC, 'work/hyrule.mid'), path.join(OUT, 'hyrule_basicpitch.mid'));
fs.copyFileSync(path.join(SRC, 'work/align.json'), path.join(OUT, 'vox_align_whisper.json'));
for (const f of fs.readdirSync(OUT)) console.log(`${f.padEnd(28)} ${fs.statSync(path.join(OUT, f)).size} bytes`);
