#!/usr/bin/env node
// Audio-first word flow evaluation in real Chrome (owner decision
// 2026-12-18: detect words, the user types each one, syllables per word).
// Deterministic inputs, one Chrome at a time, closed in finally:
//
//   1. word detection, model (detectWordsWithAligner, the Clips screen's
//      entry point, through the real worker) and envelope (detectWordsEnvelope):
//        - clip1 against the acoustic reference (.smoke/accept/m2-truth):
//          the 6 word starts and the end, nearest segment edge to each
//          (target: 6 words, every edge within 40 ms), plus the extra,
//          merged and split segments;
//        - vox_full against fixtures/vox_align_whisper.json words (count,
//          one-to-one matches, edge errors; its word starts are unreliable:
//          its MOTHER starts ~425 ms before the voice) and against the dev-set
//          vowel onsets grouped per spoken word (isolated / merged / split);
//   2. syllables per typed segment (syllablesForWords, aligner on cached
//      emissions):
//        - clip1, the truth word segments typed with the right words
//          (oracle: only moth|er and fuck|er are aligned, the rest are the
//          given edges), and the detected segments typed by a simulated user
//          (each truth syllable goes to the segment holding its midpoint; a
//          segment with none is skipped; a word cut in two is typed as its
//          parts), all 9 edges against the old whole-clip result
//          15 -12 -37 -5 21 -6 36 4 -20 ms (re-measured here with align());
//        - the rant (vox_full) with the detected segments typed from the
//          dev-set onsets, so the typed words include "God damn it": onsets
//          inside their own syllable's slice and anchor errors, against the
//          whole-clip align() of the same words on the same emissions (prior
//          39/50), with the last six syllables (the tail) listed;
//        - the same typed segments with no model (envelope inside each segment);
//        - the rant typed the other way (review 2026-12-18): whole words in
//          the segment of their first syllable, no merges;
//        - the rant as the review typed it in the labeler (REVIEW_RANT,
//          2026-12-19), whose aligned boxes had slices under 30 ms;
//   3. determinism (detection twice with a model rerun, syllables twice),
//      model reuse (alignWords after detect reruns nothing), per-segment
//      errors (a wrong box comes back on its segment, the others unchanged),
//      no slice under MIN_SYLLABLE_S in any per-segment result (a one-syllable
//      box's slice is its segment, not a cut, but none here is shorter either:
//      the list marks such a slice "single"), and a crowded
//      box (39 syllables in clip1's 793 ms "son of a" segment) comes back as
//      an error with no slices, the others unchanged and the labels in step;
//   4. speed (review 2026-12-18): alignWords after detect runs on the main
//      thread (every box of the rant in one call); a new clip key costs one
//      worker run, then it is local; wait: false answers with the envelope at
//      once and the aligner's slices later; a typed word on clip1 does not
//      wait for vox_full's detection under a new key (the busy worker).
//
//   node tools/eval-words.mjs [--backend=webgpu|wasm] [--port=8441] [--headed] [--out=file.json]
// Exits 0 without running when fixtures/ or the model mirror is absent.
// --rescore re-scores the raw page results saved in --out without Chrome.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from './lib/browser.mjs';
import { readWavMono } from '../test/speech/helpers.js';
import { measureSlice } from '../src/speech/measure.js';
import { buildClip } from '../src/speech/clip.js';
import { syllabify } from '../src/speech/syllabify.js';
import { detectWordsEnvelope, syllablesFromSegments, MIN_SYLLABLE_S } from '../src/speech/words.js';
import { MODELS, DEFAULT_MODEL } from '../src/speech/align/models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const PORT = Number(arg('port', 8441));
const BACKEND = arg('backend', 'webgpu');
const HEADED = process.argv.includes('--headed');
const OUT = arg('out', path.join(ROOT, '.smoke/words/detect/eval-words.json'));

const need = ['fixtures/clip1.wav', 'fixtures/vox_full.wav', 'fixtures/vox_align_whisper.json', '.smoke/accept/m2-truth/truth.json',
  path.join('models', MODELS[DEFAULT_MODEL].repo.replace('/', '_'), MODELS[DEFAULT_MODEL].file)];
const missing = need.filter((f) => !fs.existsSync(path.join(ROOT, f)));
if (missing.length) { console.log(`eval-words: skipped, missing ${missing.join(', ')}`); process.exit(0); }

// ------------------------------------------------------------- references

const TRUTH = JSON.parse(fs.readFileSync(path.join(ROOT, '.smoke/accept/m2-truth/truth.json'), 'utf8')).syllables;
// Syllable edges: start of "moth", the 7 syllable boundaries, end of "bitch".
const SYL_EDGES = [...TRUTH.map((s) => s.start), TRUTH[TRUTH.length - 1].end];
const CLIP1_TEXT = 'mother fucker son of a bitch';
const CLIP1_WORDS = [['mother', 0.445, 1.158], ['fucker', 1.158, 1.685], ['son', 1.685, 2.085], ['of', 2.085, 2.17], ['a', 2.17, 2.495], ['bitch', 2.495, 3.3]];
const WORD_EDGES = [...CLIP1_WORDS.map((w) => w[1]), 3.3];
const OLD_WHOLE_CLIP_MS = [15, -12, -37, -5, 21, -6, 36, 4, -20];
const OWNER = "Mother fucker son of a bitch. Get in the fuck in hole. Why won't the nail go through the fuck in floor. You're a nail! You're a nail! Go in the hole! Go in the fuck in hole you stew pid son of a bitch! Fuck!";
const FULL = `God damn it. Fuck. ${OWNER}`;
// Same as VOX_ONSETS in test/speech/fixtures.test.js and tools/eval-align.mjs:
// dev-set vowel onsets per syllable of FULL, vox seconds (null: none placed).
const VOX_ONSETS = [
  [['GOD', 0.48], ['DAMN', 1.03], ['IT', 1.42]], [['FUCK', 1.86]],
  [['MO', 3.075], ['THER', 3.41], ['FUCK', 3.83], ['ER', 4.13], ['SON', 4.44], ['OF', null], ['A', null], ['BITCH', 5.15]],
  [['GET', 6.16], ['IN', 6.62], ['THE', 6.92], ['FUCK', 7.21], ['ING', 7.48], ['HOLE', 7.87]],
  [['WHY', 8.80], ['WONT', 9.12], ['THE', 9.38], ['NAIL', 9.53], ['GO', 9.93], ['THROUGH', 10.34], ['THE', 10.60], ['FUCK', 10.725], ['ING', 11.0], ['FLOOR', 11.24]],
  [['YOURE', 12.23], ['A', 12.48], ['NAIL', 12.58]], [['YOURE', 13.61], ['A', 13.87], ['NAIL', 14.01]],
  [['GO', 14.92], ['IN', 15.12], ['THE', 15.33], ['HOLE', 15.53]],
  [['GO', 16.385], ['IN', 16.64], ['THE', 16.93], ['FUCK', 17.39], ['ING', 17.70], ['HOLE', 18.09]],
  [['YOU', 18.64], ['STU', 19.075], ['PID', 19.54], ['SON', 19.97], ['OF', 20.25], ['A', 20.52], ['BITCH', 20.92]],
  [['FUCK', 22.765]],
].flat();
// Typing positions for the two unplaced onsets ("of a" in the first "son of
// a bitch"): evenly between SON (4.44) and BITCH (5.15). Not scored.
const TYPE_AT = VOX_ONSETS.map(([, t], i) => t ?? (i === 7 ? 4.44 + (5.15 - 4.44) / 3 : 4.44 + (2 * (5.15 - 4.44)) / 3));
// The review's rant typing (2026-12-19, .smoke/words/review-labeler/rant.mjs on WebGPU): the
// labeler's model segments of vox_full, each typed with the words a user hears in it, skipping the
// empty ones. 52 syllables, in VOX_ONSETS order ("fuckin" for FUCK ER, "you're" for YOURE). Per
// segment alignment gave it four slices under 30 ms: moth 29, the 25, a 20, of 20.
const REVIEW_RANT = [[0.387, 0.911, 'god'], [0.911, 1.56, 'damn'], [1.56, 2.412, 'it fuck'], [2.412, 2.658, ''], [2.658, 2.975, 'mother'],
  [2.975, 3.569, 'fuckin'], [3.569, 4.085, 'son'], [4.085, 4.364, 'of'], [4.364, 5.035, 'a'], [5.035, 5.884, 'bitch'], [6.124, 6.599, 'get'],
  [6.599, 6.892, 'in'], [6.892, 7.171, 'the'], [7.171, 7.792, 'fucking'], [7.792, 8.475, 'hole'], [8.733, 9.366, "why won't"], [9.366, 9.516, 'the'],
  [9.516, 10.229, 'nail go'], [10.229, 10.556, 'through'], [10.556, 10.689, ''], [10.689, 11.178, 'the fucking'], [11.178, 11.867, 'floor'],
  [12.167, 12.43, "you're"], [12.43, 12.528, ''], [12.528, 13.268, 'a nail'], [13.555, 13.86, "you're"], [13.86, 13.94, 'a'], [13.94, 14.725, 'nail'],
  [14.858, 16.038, 'go in the hole'], [16.343, 16.621, 'go'], [16.621, 17.311, 'in the'], [17.312, 17.66, 'fucking'], [17.66, 18.033, ''],
  [18.033, 18.507, 'hole'], [18.507, 19.039, 'you'], [19.04, 19.739, 'stupid son'], [19.959, 20.757, 'of a'], [20.881, 21.652, 'bitch'],
  [22.709, 22.91, ''], [22.91, 23.306, 'fuck'], [23.306, 23.694, ''], [23.695, 24.015, ''], [24.015, 24.347, ''], [24.425, 24.804, ''],
  [24.838, 25.217, ''], [25.233, 25.597, ''], [25.598, 25.926, ''], [25.926, 26.251, ''], [26.251, 26.649, ''], [26.649, 26.985, ''],
].map(([start, end, text]) => ({ start, end, text, skip: !text }));
const WHISPER = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures/vox_align_whisper.json'), 'utf8')).flatMap((p) => p.w.map((w) => [w.w, w.s, w.e]));
const VOX_WORDS = (() => {
  // Dev-set onsets grouped per spoken word of FULL, for detection scoring.
  const parsed = syllabify(FULL);
  const words = parsed.words.map((w) => ({ text: w, onsets: [] }));
  parsed.syllables.forEach((s, i) => { if (VOX_ONSETS[i][1] != null) words[s.word].onsets.push(VOX_ONSETS[i][1]); });
  return words.filter((w) => w.onsets.length);
})();

const audio = { clip1: readWavMono(path.join(ROOT, 'fixtures/clip1.wav')), vox_full: readWavMono(path.join(ROOT, 'fixtures/vox_full.wav')) };
const FILES = { clip1: 'fixtures/clip1.wav', vox_full: 'fixtures/vox_full.wav' };

// ------------------------------------------------------------- scoring

const ms = (x) => Math.round(x * 1000);
const med = (x) => { const s = [...x].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const span = (s) => `${s.start.toFixed(3)}-${s.end.toFixed(3)}`;

/** Nearest segment edge to each reference word edge (starts: any edge; the final end: segment ends). */
function edgeErrors(segs, edges) {
  const starts = segs.map((s) => s.start), ends = segs.map((s) => s.end);
  return edges.map((e, i) => {
    const pool = i === edges.length - 1 ? ends : [...starts, ...ends];
    return ms(pool.reduce((m, x) => (Math.abs(x - e) < Math.abs(m) ? x - e : m), Infinity));
  });
}

/** Segments against reference words [[text, start, end]]: a segment holds the words whose midpoint it contains. */
function scoreWords(segs, ref) {
  const mid = (r) => (r[1] + r[2]) / 2;
  const out = { segments: segs.length, ref: ref.length, oneToOne: 0, merged: 0, split: 0, extra: 0, missed: 0, startErrMs: [], endErrMs: [], detail: [] };
  const holders = ref.map((r) => segs.map((s, j) => (mid(r) >= s.start && mid(r) < s.end ? j : -1)).filter((j) => j >= 0));
  const overlaps = ref.map((r) => segs.map((s, j) => (Math.min(s.end, r[2]) - Math.max(s.start, r[1]) > 0.3 * (r[2] - r[1]) ? j : -1)).filter((j) => j >= 0));
  segs.forEach((s, j) => {
    const has = ref.map((r, i) => (holders[i].includes(j) ? i : -1)).filter((i) => i >= 0);
    if (!has.length) { out.extra++; out.detail.push(`extra ${span(s)} "${s.guess ?? ''}"`); } else if (has.length > 1) { out.merged++; out.detail.push(`merged ${has.map((i) => ref[i][0]).join('+')} ${span(s)}`); }
  });
  ref.forEach((r, i) => {
    if (!holders[i].length) { out.missed++; out.detail.push(`missed ${r[0]}@${r[1].toFixed(2)}`); return; }
    if (overlaps[i].length > 1) { out.split++; out.detail.push(`split ${r[0]} into ${overlaps[i].length}`); }
    const j = holders[i][0];
    if (ref.filter((_, k) => holders[k].includes(j)).length === 1 && overlaps[i].length <= 1) {
      out.oneToOne++;
      out.startErrMs.push(ms(segs[j].start - r[1]));
      out.endErrMs.push(ms(segs[j].end - r[2]));
    }
  });
  out.medAbsStartMs = med(out.startErrMs.map(Math.abs));
  out.medAbsEndMs = med(out.endErrMs.map(Math.abs));
  return out;
}

/** Segments against the dev-set words of the rant: isolated (alone in one segment), in a merged segment, split, missed. */
function scoreDev(segs) {
  const holder = (t) => segs.findIndex((s) => t >= s.start && t < s.end);
  const per = VOX_WORDS.map((w) => [...new Set(w.onsets.map(holder))]);
  const segWords = segs.map(() => []);
  let isolated = 0, inMerged = 0, split = 0, missed = 0;
  per.forEach((h, i) => { if (h.includes(-1)) missed++; else if (h.length > 1) split++; h.filter((j) => j >= 0).forEach((j) => segWords[j].push(i)); });
  per.forEach((h) => { if (h.length === 1 && h[0] >= 0) { if (segWords[h[0]].length === 1) isolated++; else inMerged++; } });
  const extra = segWords.map((x, j) => (x.length ? null : segs[j])).filter(Boolean);
  return { devWords: VOX_WORDS.length, isolated, inMerged, split, missed, extraSegs: extra.length, extraAfter23s: extra.filter((s) => s.start >= 23.3).length };
}

function scoreDetection(name, segs) {
  if (name === 'clip1') {
    const err = edgeErrors(segs, WORD_EDGES);
    return { count: segs.length, edgeErrMs: err, within40: err.filter((e) => Math.abs(e) <= 40).length, of: err.length, words: scoreWords(segs, CLIP1_WORDS), spans: segs.map((s) => `${span(s)} "${s.guess ?? ''}"`) };
  }
  return { count: segs.length, whisperWords: WHISPER.length, whisper: scoreWords(segs, WHISPER), dev: scoreDev(segs) };
}

/**
 * A simulated user typing each segment: syllable k (its word w, its label)
 * goes to the segment holding at[k] (else the nearest one); a segment's text
 * is its syllables, the parts of one word run together, words apart; a
 * segment with no syllable is skipped.
 */
function typeSegments(segs, transcript, at) {
  const parsed = syllabify(transcript);
  const tokens = transcript.split(/\s+/).filter(Boolean);
  const box = at.map((t) => {
    let j = segs.findIndex((s) => t >= s.start && t < s.end);
    if (j < 0) j = segs.reduce((b, s, k) => (Math.min(Math.abs(t - s.start), Math.abs(t - s.end)) < Math.min(Math.abs(t - segs[b].start), Math.abs(t - segs[b].end)) ? k : b), 0);
    return j;
  });
  const parts = segs.map(() => []);
  parsed.syllables.forEach((s, k) => {
    const p = parts[box[k]];
    const last = p[p.length - 1];
    if (last && last.word === s.word) last.syl.push(s.label); else p.push({ word: s.word, syl: [s.label] });
  });
  const nWordSyl = parsed.syllables.reduce((n, s) => { n[s.word] = (n[s.word] || 0) + 1; return n; }, {});
  const typed = segs.map((s, j) => {
    const text = parts[j].map((w) => (w.syl.length === nWordSyl[w.word] ? tokens[w.word].replace(/[.!?,]+$/, '') : w.syl.join(''))).join(' ');
    return { start: s.start, end: s.end, text, skip: !text };
  });
  return { typed, gapSyllables: at.filter((t) => !segs.some((s) => t >= s.start && t < s.end)).length };
}

/**
 * The other way a user types (review 2026-12-18): each whole word goes in the
 * segment holding its first syllable's position, and nothing is merged; a
 * segment that only holds later syllables of a word typed elsewhere stays
 * unlabelled (no slices), one holding no syllable at all is skipped.
 */
function typeSegmentsWhole(segs, transcript, at) {
  const parsed = syllabify(transcript);
  const tokens = transcript.split(/\s+/).filter(Boolean);
  const seg = (t) => {
    let j = segs.findIndex((s) => t >= s.start && t < s.end);
    if (j < 0) j = segs.reduce((b, s, k) => (Math.min(Math.abs(t - s.start), Math.abs(t - s.end)) < Math.min(Math.abs(t - segs[b].start), Math.abs(t - segs[b].end)) ? k : b), 0);
    return j;
  };
  const words = segs.map(() => []), held = segs.map(() => false);
  parsed.syllables.forEach((s, k) => {
    const j = seg(at[k]);
    held[j] = true;
    if (k === 0 || parsed.syllables[k - 1].word !== s.word) words[j].push(tokens[s.word].replace(/[.!?,]+$/, ''));
  });
  return segs.map((s, j) => ({ start: s.start, end: s.end, text: words[j].join(' '), skip: !held[j] }));
}

/** Syllable edges: first start, each next syllable's start, last end. */
const sylEdges = (slices) => [slices[0].start, ...slices.slice(1).map((s) => s.start), slices[slices.length - 1].end];

function scoreClip1Syllables(r) {
  if (r.slices.length !== 8) return { error: `${r.slices.length} slices for 8 syllables`, labels: r.labels };
  const err = sylEdges(r.slices).map((t, i) => ms(t - SYL_EDGES[i]));
  return { errMs: err, within30: err.filter((e) => Math.abs(e) <= 30).length, within40: err.filter((e) => Math.abs(e) <= 40).length, maxAbsMs: Math.max(...err.map(Math.abs)), labels: r.labels, methods: r.segments.map((s) => s.method) };
}

/** Syllable indices that sit in a box of several syllables (only those are split by a method; a one-syllable box is its segment). */
const multiIdx = (r) => new Set(r.segmentOf.map((k, i) => (r.segments[k].count > 1 ? i : -1)).filter((i) => i >= 0));

/**
 * Dev onsets inside their own syllable's slice, anchors, and the tail (last
 * six syllables). `multi`: the syllables whose boxes hold several; own-slice
 * is also counted over those alone, since the typing rule puts every
 * one-syllable box around its onset by construction.
 */
function scoreVoxSyllables(slices, labels, multi = null) {
  const au = audio.vox_full;
  if (slices.length !== VOX_ONSETS.length) return { error: `${slices.length} slices for ${VOX_ONSETS.length} syllables` };
  let own = 0, n = 0, ownM = 0, nM = 0;
  const anc = [];
  const rows = [];
  VOX_ONSETS.forEach(([lab, t], i) => {
    const s = slices[i];
    const inOwn = t != null && t >= s.start && t < s.end;
    if (t != null) {
      n++;
      if (inOwn) own++;
      if (multi?.has(i)) { nM++; if (inOwn) ownM++; }
      if (s.end > s.start) anc.push(Math.abs(measureSlice(au.mono, au.sampleRate, s).anchor - t) * 1000);
    }
    rows.push({ syl: lab, label: labels?.[i], onset: t, slice: span(s), own: t == null ? null : inOwn });
  });
  return { ownSlice: own, of: n, ownInMultiBoxes: multi ? ownM : null, ofMulti: multi ? nM : null, anchorMedianMs: +med(anc).toFixed(1), anchorWithin50: anc.filter((e) => e <= 50).length, tail: rows.slice(-6), missed: rows.filter((r) => r.own === false).map((r) => `${r.syl}@${r.onset} in ${r.slice}`) };
}

const MIN_US = Math.round(MIN_SYLLABLE_S * 1e6);
/** Slices shorter than MIN_SYLLABLE_S in a syllablesFromSegments-shaped result (whole microseconds,
 *  the precision of r6'd slice times), and the boxes refused because they are too crowded. */
function shortSlices(r) {
  const us = r.slices.map((s) => Math.round((s.end - s.start) * 1e6));
  const short = us.map((u, i) => (u < MIN_US ? i : -1)).filter((i) => i >= 0);
  const crowded = (r.segments || []).filter((g) => g && g.status === 'error' && /do(es)? not fit in/.test(g.error?.message || '') && !/letters/.test(g.error.message));
  return {
    slices: us.length, short: short.length, minMs: us.length ? Math.min(...us) / 1000 : null,
    list: short.map((i) => `${r.labels?.[i] ?? '?'} ${(us[i] / 1000).toFixed(1)} ms (${r.segments?.[r.segmentOf?.[i]]?.method ?? '?'})`),
    crowded: crowded.map((g) => `"${g.text.length > 24 ? `${g.text.slice(0, 24)}...` : g.text}" ${g.count} slices: ${g.error.message}`),
  };
}

// ------------------------------------------------------------- page

const PAGE_HELPERS = () => {
  window.__wav = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const b = await res.arrayBuffer();
    const dv = new DataView(b);
    let off = 12, fmt = null, data = null;
    while (off + 8 <= b.byteLength) {
      const id = String.fromCharCode(...new Uint8Array(b, off, 4)), size = dv.getUint32(off + 4, true);
      if (id === 'fmt ') fmt = { tag: dv.getUint16(off + 8, true), ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true) };
      else if (id === 'data') data = { off: off + 8, size: Math.min(size, b.byteLength - off - 8) };
      off += 8 + size + (size & 1);
    }
    const bytes = fmt.bits / 8, frame = bytes * fmt.ch, n = Math.floor(data.size / frame);
    const mono = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let c = 0; c < fmt.ch; c++) {
        const o = data.off + i * frame + c * bytes;
        acc += fmt.tag === 3 ? dv.getFloat32(o, true) : bytes === 2 ? dv.getInt16(o, true) / 32768 : ((dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608);
      }
      mono[i] = acc / fmt.ch;
    }
    return { mono, sampleRate: fmt.sr };
  };
  window.__aligner = null;
  window.__load = async (model, backend) => {
    const { AlignerClient } = await import('/src/speech/align/client.js');
    const a = new AlignerClient({ model, backend, baseUrl: '/models' });
    const t0 = performance.now();
    const info = await a.load();
    window.__aligner = a;
    return { info, loadMs: Math.round(performance.now() - t0) };
  };
  const plainSeg = (s) => ({ start: s.start, end: s.end, confidence: s.confidence, guess: s.guess, level_db: s.level_db });
  window.__detect = async (name, clipKey) => {
    const { detectWordsWithAligner } = await import('/src/speech/align/index.js');
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const phases = new Set();
    const t0 = performance.now();
    const r = await detectWordsWithAligner(au.mono, au.sampleRate, { aligner: window.__aligner, clipKey, onProgress: (p) => phases.add(p.phase) });
    return { source: r.source, fallbackReason: r.fallbackReason ?? null, backend: r.backend, emissionsReused: r.emissionsReused, ms: r.ms, wallMs: Math.round(performance.now() - t0), phases: [...phases], segments: r.segments.map(plainSeg) };
  };
  window.__syllables = async (name, clipKey, segments) => {
    const { syllablesForWords } = await import('/src/speech/align/index.js');
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const t0 = performance.now();
    const r = await syllablesForWords(au.mono, au.sampleRate, segments, { aligner: window.__aligner, clipKey });
    return { source: r.source, fallbackReason: r.fallbackReason, emissionsReused: r.emissionsReused, local: r.local ?? false, ms: r.ms, wallMs: Math.round(performance.now() - t0), slices: r.slices, labels: r.labels, transcript: r.transcript, confidence: r.confidence, segmentOf: r.segmentOf, segments: r.segments };
  };
  // wait: false on a clip whose model output is not on the main thread: the envelope split at once, the aligner's later.
  window.__syllablesNoWait = async (name, clipKey, segments) => {
    const { syllablesForWords } = await import('/src/speech/align/index.js');
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const t0 = performance.now();
    const r = await syllablesForWords(au.mono, au.sampleRate, segments, { aligner: window.__aligner, clipKey, wait: false });
    const nowMs = Math.round((performance.now() - t0) * 10) / 10;
    const later = r.pending ? await r.pending : null;
    return { nowMs, nowSource: r.source, pending: !!r.pending, laterMs: Math.round(performance.now() - t0), laterSource: later?.source ?? null, laterLocal: later?.local ?? false, laterSlices: later?.slices ?? null };
  };
  // The review's busy worker: a new clip's detection runs the model while a word is typed on a clip whose output is kept.
  window.__busy = async (busyName, busyKey, name, clipKey, segments) => {
    const { detectWordsWithAligner, syllablesForWords } = await import('/src/speech/align/index.js');
    const busy = await window.__wav(`/eval-audio/${busyName}.bin`);
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const t0 = performance.now();
    let detectMs = null;
    const det = detectWordsWithAligner(busy.mono, busy.sampleRate, { aligner: window.__aligner, clipKey: busyKey }).then((d) => { detectMs = Math.round(performance.now() - t0); return d; });
    const r = await syllablesForWords(au.mono, au.sampleRate, segments, { aligner: window.__aligner, clipKey });
    const sylMs = Math.round((performance.now() - t0) * 10) / 10;
    const detectDoneFirst = detectMs != null;
    const d = await det;
    return { sylMs, local: r.local ?? false, detectMs, detectDoneFirst, detectSource: d.source, detectReused: d.emissionsReused, slices: r.slices };
  };
  window.__clipJson = async (name, typed, source) => {
    const { buildClip, validateClip } = await import('/src/speech/clip.js');
    const { syllablesForWords } = await import('/src/speech/align/index.js');
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const r = await syllablesForWords(au.mono, au.sampleRate, typed, { aligner: window.__aligner, clipKey: name });
    const json = buildClip({ id: name, audio: `${name}.wav`, sampleRate: au.sampleRate, slices: r.slices, mono: au.mono, wordSegments: typed, wordSource: source });
    const back = JSON.parse(JSON.stringify(json));
    return { transcript: json.transcript, syllables: json.syllables.length, wordSegments: json.word_segments.length, wordSource: json.word_source, valid: validateClip(back), roundTrip: JSON.stringify(back) === JSON.stringify(json) };
  };
  window.__align = async (name, clipKey, text) => {
    const au = await window.__wav(`/eval-audio/${name}.bin`);
    const r = await window.__aligner.align(au.mono, au.sampleRate, text, { clipKey });
    return { slices: r.slices, labels: r.labels, cuts: r.cuts, speech: r.speech, emissionsReused: r.emissionsReused, ms: r.ms };
  };
};

// ------------------------------------------------------------- main

const RESCORE = process.argv.includes('--rescore');
const report = RESCORE ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { date: new Date().toISOString(), port: PORT, backendAsked: BACKEND, model: DEFAULT_MODEL };
const server = RESCORE ? null : await startServer(PORT);
let browser = null;
const logs = report.logs ?? [];
if (!RESCORE) try {
  browser = await chromium.launch({ channel: 'chrome', headless: !HEADED, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(600000);
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text()}`); });
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  // Audio through page.route as octet-stream (Chrome's .wav requests come back 204 here).
  await page.route('**/eval-audio/*.bin', (route) => {
    const k = path.basename(new URL(route.request().url()).pathname, '.bin');
    route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fs.readFileSync(path.join(ROOT, FILES[k])) });
  });
  await page.goto(`${server.url}/package.json`);
  await page.evaluate(PAGE_HELPERS);
  const step = async (label, fn) => { const t0 = Date.now(); process.stdout.write(`${label} ... `); const r = await fn(); process.stdout.write(`${((Date.now() - t0) / 1000).toFixed(1)} s\n`); return r; };

  // Envelope fallback: the same entry point before the model is loaded.
  report.pageEnvelope = await step('detect, no model (page)', () => page.evaluate(async () => ({ clip1: await window.__detect('clip1', 'clip1'), vox_full: await window.__detect('vox_full', 'vox_full') })));
  const load = await step(`load ${DEFAULT_MODEL} @${BACKEND}`, () => page.evaluate(([m, b]) => window.__load(m, b), [DEFAULT_MODEL, BACKEND]));
  report.load = load;
  const det = {};
  det.clip1 = await step('detect clip1', () => page.evaluate(() => window.__detect('clip1', 'clip1')));
  det.clip1Again = await step('detect clip1 again, model rerun', () => page.evaluate(() => window.__detect('clip1', null)));
  det.vox_full = await step('detect vox_full', () => page.evaluate(() => window.__detect('vox_full', 'vox_full')));
  det.vox_fullAgain = await step('detect vox_full again (cached model output)', () => page.evaluate(() => window.__detect('vox_full', 'vox_full')));
  report.detect = det;

  // Syllables per typed segment.
  const syl = {};
  const oracle = CLIP1_WORDS.map(([text, start, end]) => ({ start, end, text }));
  syl.clip1Oracle = await step('syllables clip1, truth segments', () => page.evaluate(([s]) => window.__syllables('clip1', 'clip1', s), [oracle]));
  const t1 = typeSegments(det.clip1.segments, CLIP1_TEXT, TRUTH.map((s) => (s.start + s.end) / 2));
  syl.clip1Typed = { typed: t1.typed, gapSyllables: t1.gapSyllables };
  syl.clip1Detected = await step('syllables clip1, detected + typed', () => page.evaluate(([s]) => window.__syllables('clip1', 'clip1', s), [t1.typed]));
  syl.clip1DetectedAgain = await page.evaluate(([s]) => window.__syllables('clip1', 'clip1', s), [t1.typed]);
  const tv = typeSegments(det.vox_full.segments, FULL, TYPE_AT);
  syl.voxTyped = { typed: tv.typed, gapSyllables: tv.gapSyllables };
  syl.voxDetected = await step('syllables vox_full, detected + typed', () => page.evaluate(([s]) => window.__syllables('vox_full', 'vox_full', s), [tv.typed]));
  // The other typing: whole words in the segment of their first syllable, no merges.
  const tw = typeSegmentsWhole(det.vox_full.segments, FULL, TYPE_AT);
  syl.voxWholeTyped = { typed: tw };
  syl.voxWhole = await step('syllables vox_full, whole words typed', () => page.evaluate(([s]) => window.__syllables('vox_full', 'vox_full', s), [tw]));
  syl.voxReview = await step('syllables vox_full, the review\'s typing', () => page.evaluate(([s]) => window.__syllables('vox_full', 'vox_full', s), [REVIEW_RANT]));
  // Speed: a clip whose model output is not on the main thread (new key) costs one worker run, then it is local;
  // wait: false answers at once; a typed word does not wait for another clip's detection.
  syl.coldFirst = await step('syllables vox_full, new clip key (worker run)', () => page.evaluate(([s]) => window.__syllables('vox_full', 'vox_cold', s), [tv.typed]));
  syl.coldSecond = await page.evaluate(([s]) => window.__syllables('vox_full', 'vox_cold', s), [tv.typed]);
  syl.noWait = await step('syllables vox_full, wait: false, new clip key', () => page.evaluate(([s]) => window.__syllablesNoWait('vox_full', 'vox_nowait', s), [tv.typed]));
  syl.busy = await step('syllables clip1 while vox_full is detected under a new key', () => page.evaluate(([s]) => window.__busy('vox_full', 'vox_busy', 'clip1', 'clip1', s), [t1.typed]));
  // A wrong box: the "son of a" segment typed as something else.
  const wrongAt = t1.typed.findIndex((s) => /son/.test(s.text));
  const wrong = t1.typed.map((s, j) => (j === wrongAt ? { ...s, text: 'supercalifragilistic expialidocious' } : s));
  syl.clip1Wrong = await step('syllables clip1, one wrong box', () => page.evaluate(([s]) => window.__syllables('clip1', 'clip1', s), [wrong]));
  syl.wrongAt = wrongAt;
  // A box with more syllables than its segment holds at MIN_SYLLABLE_S each (the review's 39 in
  // clip1's 793 ms "son of a" segment, which came back as 20 ms slices): an error, no slices.
  const crowded = t1.typed.map((s, j) => (j === wrongAt ? { ...s, text: Array(13).fill('son of a').join(' ') } : s));
  syl.clip1Crowded = await step('syllables clip1, one crowded box', () => page.evaluate(([s]) => window.__syllables('clip1', 'clip1', s), [crowded]));
  // Whole-clip baselines on the same cached emissions.
  syl.clip1WholeClip = await step('align() clip1 whole clip', () => page.evaluate(([t]) => window.__align('clip1', 'clip1', t), [CLIP1_TEXT]));
  syl.voxWholeClip = await step('align() vox_full whole clip', () => page.evaluate(([t]) => window.__align('vox_full', 'vox_full', t), [FULL]));
  report.syllables = syl;
  report.clipJson = await step('clip json from typed segments (page)', () => page.evaluate(([t]) => window.__clipJson('clip1', t, 'aligner'), [t1.typed]));
  await ctx.close();
} finally {
  await browser?.close().catch(() => {});
  server?.close();
}
report.logs = logs.slice(0, 30);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 1)); // raw, before scoring

// ------------------------------------------------------------- score

const S = {};
const d = report.detect;
S.backend = report.load.info.backend;
S.fallbackReason = report.load.info.fallbackReason;
S.detect = {
  clip1: { source: d.clip1.source, ...scoreDetection('clip1', d.clip1.segments), modelMs: Math.round(d.clip1.ms?.model ?? -1), detectMs: +(d.clip1.ms?.detect ?? -1).toFixed(1), phases: d.clip1.phases },
  vox_full: { source: d.vox_full.source, ...scoreDetection('vox_full', d.vox_full.segments), modelMs: Math.round(d.vox_full.ms?.model ?? -1), detectMs: +(d.vox_full.ms?.detect ?? -1).toFixed(1) },
};
const envNode = { clip1: detectWordsEnvelope(audio.clip1.mono, audio.clip1.sampleRate), vox_full: detectWordsEnvelope(audio.vox_full.mono, audio.vox_full.sampleRate) };
S.envelope = {
  clip1: scoreDetection('clip1', envNode.clip1.segments),
  vox_full: scoreDetection('vox_full', envNode.vox_full.segments),
  pageSource: [report.pageEnvelope.clip1.source, report.pageEnvelope.vox_full.source],
  pageMatchesNode: JSON.stringify(report.pageEnvelope.clip1.segments) === JSON.stringify(envNode.clip1.segments.map((s) => ({ start: s.start, end: s.end, confidence: s.confidence, guess: s.guess, level_db: s.level_db })))
    && report.pageEnvelope.vox_full.segments.length === envNode.vox_full.segments.length,
};
const sy = report.syllables;
S.syllables = {
  clip1Oracle: { ...scoreClip1Syllables(sy.clip1Oracle), source: sy.clip1Oracle.source, alignMs: sy.clip1Oracle.ms?.align },
  clip1Detected: { ...scoreClip1Syllables(sy.clip1Detected), source: sy.clip1Detected.source, typed: sy.clip1Typed.typed.map((t) => (t.skip ? '(skip)' : t.text)).join(' | '), transcript: sy.clip1Detected.transcript },
  clip1WholeClipNow: { errMs: sylEdges(sy.clip1WholeClip.slices).map((t, i) => ms(t - SYL_EDGES[i])), old: OLD_WHOLE_CLIP_MS },
  vox: {
    perSegment: { ...scoreVoxSyllables(sy.voxDetected.slices, sy.voxDetected.labels, multiIdx(sy.voxDetected)), source: sy.voxDetected.source, emissionsReused: sy.voxDetected.emissionsReused, alignMs: sy.voxDetected.ms?.align, gapSyllables: sy.voxTyped.gapSyllables, errors: sy.voxDetected.segments.filter((s) => s.error).map((s) => `${s.text}: ${s.error.message}`) },
    wholeClip: scoreVoxSyllables(sy.voxWholeClip.slices, sy.voxWholeClip.labels, multiIdx(sy.voxDetected)),
    // Whole words typed (no merges): the unlabelled half-word segments make no slices, so score
    // the labels present against the onsets of the same syllables.
    wholeWords: sy.voxWhole ? {
      ...scoreVoxSyllables(sy.voxWhole.slices, sy.voxWhole.labels, multiIdx(sy.voxWhole)),
      unlabeled: sy.voxWhole.segments.filter((s) => s.status === 'unlabeled').length,
      errors: sy.voxWhole.segments.filter((s) => s.error).map((s) => `${s.text}: ${s.error.message}`),
    } : null,
    review: sy.voxReview ? { ...scoreVoxSyllables(sy.voxReview.slices, sy.voxReview.labels, multiIdx(sy.voxReview)), source: sy.voxReview.source } : null,
    typedHead: sy.voxTyped.typed.filter((t) => !t.skip).slice(0, 6).map((t) => t.text).join(' | '),
    typedTranscript: sy.voxDetected.transcript,
  },
};
// No model: the same typed segments, envelope split inside each.
const noModel = {};
{
  const r1 = noModel.clip1 = syllablesFromSegments(audio.clip1.mono, audio.clip1.sampleRate, sy.clip1Typed.typed);
  const rv = noModel.vox = syllablesFromSegments(audio.vox_full.mono, audio.vox_full.sampleRate, sy.voxTyped.typed);
  S.syllables.noModel = { clip1Detected: scoreClip1Syllables(r1), vox: scoreVoxSyllables(rv.slices, rv.labels, multiIdx(rv)) };
  const envTyped = typeSegments(envNode.clip1.segments, CLIP1_TEXT, TRUTH.map((s) => (s.start + s.end) / 2)).typed;
  noModel.clip1EnvSegs = syllablesFromSegments(audio.clip1.mono, audio.clip1.sampleRate, envTyped);
  S.syllables.noModel.clip1EnvelopeSegments = scoreClip1Syllables(noModel.clip1EnvSegs);
  const envVox = typeSegments(envNode.vox_full.segments, FULL, TYPE_AT).typed;
  const rve = noModel.voxEnvSegs = syllablesFromSegments(audio.vox_full.mono, audio.vox_full.sampleRate, envVox);
  S.syllables.noModel.voxEnvelopeSegments = scoreVoxSyllables(rve.slices, rve.labels, multiIdx(rve));
}
// Slices under MIN_SYLLABLE_S (counted in whole microseconds, the precision of the slice times) in
// every per-segment result, and the boxes refused as too crowded (2026-12-19: per-segment alignment
// wrote 10-29 ms slices, and crowded boxes 20 ms equal parts).
S.shortSlices = Object.fromEntries(Object.entries({
  clip1Oracle: sy.clip1Oracle, clip1Detected: sy.clip1Detected, clip1Wrong: sy.clip1Wrong, clip1Crowded: sy.clip1Crowded,
  vox: sy.voxDetected, voxWhole: sy.voxWhole, voxReview: sy.voxReview, voxCold: sy.coldFirst,
  noModelClip1: noModel.clip1, noModelVox: noModel.vox, noModelClip1EnvSegs: noModel.clip1EnvSegs, noModelVoxEnvSegs: noModel.voxEnvSegs,
  noModelVoxReview: syllablesFromSegments(audio.vox_full.mono, audio.vox_full.sampleRate, REVIEW_RANT),
}).filter(([, r]) => r?.slices).map(([k, r]) => [k, shortSlices(r)]));
// The same as buildClip stores them (edges at zero crossings): the review read its numbers from the saved clip.
for (const [k, r, name] of [['savedClip1Wrong', sy.clip1Wrong, 'clip1'], ['savedVoxReview', sy.voxReview, 'vox_full']]) {
  if (!r?.slices) continue;
  const a = audio[name];
  const clip = buildClip({ id: k, audio: `${name}.wav`, sampleRate: a.sampleRate, transcript: r.transcript, slices: r.slices, mono: a.mono });
  const words = clip.syllables.filter((x) => x.kind === 'word');
  S.shortSlices[k] = shortSlices({ slices: words, labels: words.map((x) => x.label), segments: [], segmentOf: [] });
}
S.speed = sy.coldFirst ? {
  // Main thread: every box of the typed rant aligned in one local call (model output kept after detect).
  voxLocal: { local: sy.voxDetected.local, alignMs: +(sy.voxDetected.ms?.align ?? -1).toFixed(1), wallMs: sy.voxDetected.wallMs },
  clip1Local: { local: sy.clip1Detected.local, alignMs: +(sy.clip1Detected.ms?.align ?? -1).toFixed(1), wallMs: sy.clip1Detected.wallMs },
  coldFirst: { local: sy.coldFirst.local, modelMs: Math.round(sy.coldFirst.ms?.model ?? -1), wallMs: sy.coldFirst.wallMs },
  coldSecond: { local: sy.coldSecond.local, wallMs: sy.coldSecond.wallMs, sameSlices: JSON.stringify(sy.coldSecond.slices) === JSON.stringify(sy.coldFirst.slices) },
  noWait: { nowMs: sy.noWait.nowMs, nowSource: sy.noWait.nowSource, pending: sy.noWait.pending, laterMs: sy.noWait.laterMs, laterSource: sy.noWait.laterSource, sameAsWait: JSON.stringify(sy.noWait.laterSlices) === JSON.stringify(sy.voxDetected.slices) },
  busy: { sylMs: sy.busy.sylMs, local: sy.busy.local, detectMs: sy.busy.detectMs, detectDoneFirst: sy.busy.detectDoneFirst, sameSlices: JSON.stringify(sy.busy.slices) === JSON.stringify(sy.clip1Detected.slices) },
} : null;
const others = (r, k) => r.slices.filter((_, i) => r.segmentOf[i] !== k);
S.checks = {
  detectDeterministic: JSON.stringify(d.clip1.segments) === JSON.stringify(d.clip1Again.segments),
  detectModelRerun: d.clip1Again.emissionsReused === false,
  voxDetectReused: d.vox_fullAgain.emissionsReused === true && JSON.stringify(d.vox_full.segments) === JSON.stringify(d.vox_fullAgain.segments),
  alignWordsReused: sy.clip1Detected.emissionsReused === true && sy.voxDetected.emissionsReused === true,
  alignWordsLocal: sy.clip1Detected.local === true && sy.voxDetected.local === true,
  syllablesDeterministic: JSON.stringify(sy.clip1Detected.slices) === JSON.stringify(sy.clip1DetectedAgain.slices),
  wrongBox: (() => {
    const k = sy.wrongAt, seg = sy.clip1Wrong.segments[k];
    return { segment: k, status: seg?.status, error: seg?.error?.message ?? null, othersUnchanged: JSON.stringify(others(sy.clip1Wrong, k)) === JSON.stringify(others(sy.clip1Detected, k)) };
  })(),
  crowdedBox: sy.clip1Crowded ? (() => {
    const k = sy.wrongAt, seg = sy.clip1Crowded.segments[k];
    return {
      segment: k, status: seg?.status, count: seg?.count, method: seg?.method ?? null, error: seg?.error?.message ?? null,
      othersUnchanged: JSON.stringify(others(sy.clip1Crowded, k)) === JSON.stringify(others(sy.clip1Detected, k)),
      labelsInStep: JSON.stringify(syllabify(sy.clip1Crowded.transcript).syllables.map((s) => s.label)) === JSON.stringify(sy.clip1Crowded.labels)
        && sy.clip1Crowded.labels.length === sy.clip1Crowded.slices.length,
    };
  })() : null,
  typedIncludesGodDamnIt: /^God damn it\b/.test(sy.voxDetected.transcript || ''),
  clipJson: report.clipJson ? { ok: report.clipJson.valid.ok, warnings: report.clipJson.valid.warnings, roundTrip: report.clipJson.roundTrip, transcript: report.clipJson.transcript, syllables: report.clipJson.syllables } : null,
  pageErrors: report.logs.filter((l) => l.startsWith('[pageerror]')),
};
report.scored = S;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 1));

// ------------------------------------------------------------- summary
const line = (k, v) => console.log(`${k.padEnd(40)} ${v}`);
const c = S.detect.clip1, v = S.detect.vox_full;
line('backend', `${S.backend}${S.fallbackReason ? ` (fallback: ${S.fallbackReason.slice(0, 80)})` : ''}, load ${report.load.loadMs} ms`);
line('detect clip1 (model)', `${c.count} segments, edges ${c.edgeErrMs.join(' ')} ms, within 40: ${c.within40}/${c.of}; model ${c.modelMs} ms, detect ${c.detectMs} ms`);
line('', c.spans.join(' '));
line('', c.words.detail.join('; '));
line('detect clip1 (envelope)', `${S.envelope.clip1.count} segments, edges ${S.envelope.clip1.edgeErrMs.join(' ')} ms, within 40: ${S.envelope.clip1.within40}/${S.envelope.clip1.of}`);
line('detect vox_full (model)', `${v.count} segs / ${v.whisperWords} whisper words: 1:1 ${v.whisper.oneToOne}, merged ${v.whisper.merged}, split ${v.whisper.split}, extra ${v.whisper.extra}, med |start| ${v.whisper.medAbsStartMs} |end| ${v.whisper.medAbsEndMs} ms; dev ${JSON.stringify(v.dev)}; model ${v.modelMs} ms`);
const ev = S.envelope.vox_full;
line('detect vox_full (envelope)', `${ev.count} segs: 1:1 ${ev.whisper.oneToOne}, merged ${ev.whisper.merged}, split ${ev.whisper.split}, extra ${ev.whisper.extra}; dev ${JSON.stringify(ev.dev)}`);
const so = S.syllables;
line('syllables clip1 oracle', `errs ${so.clip1Oracle.errMs?.join(' ')} (${so.clip1Oracle.methods?.join(',')})`);
line('syllables clip1 detected+typed', `errs ${so.clip1Detected.errMs?.join(' ') ?? so.clip1Detected.error} | within 30: ${so.clip1Detected.within30}/9, 40: ${so.clip1Detected.within40}/9 | typed ${so.clip1Detected.typed}`);
line('  whole-clip align() now / old', `${so.clip1WholeClipNow.errMs.join(' ')} / ${OLD_WHOLE_CLIP_MS.join(' ')}`);
line('  no model, detected / envelope segs', `${so.noModel.clip1Detected.errMs?.join(' ') ?? so.noModel.clip1Detected.error} / ${so.noModel.clip1EnvelopeSegments.errMs?.join(' ') ?? so.noModel.clip1EnvelopeSegments.error}`);
const pv = so.vox.perSegment, wv = so.vox.wholeClip;
line('rant per segment (typed)', `own ${pv.ownSlice}/${pv.of} (in boxes of several: ${pv.ownInMultiBoxes}/${pv.ofMulti}), anchor med ${pv.anchorMedianMs} w50 ${pv.anchorWithin50} | errors ${pv.errors.length} | head "${so.vox.typedHead}"`);
line('rant whole-clip align() (prior 39/50)', `own ${wv.ownSlice}/${wv.of} (same syllables: ${wv.ownInMultiBoxes}/${wv.ofMulti}), anchor med ${wv.anchorMedianMs} w50 ${wv.anchorWithin50}`);
line('  tail per segment', pv.tail?.map((r) => `${r.syl}${r.own ? '' : '(miss)'}`).join(' '));
line('  tail whole clip', wv.tail?.map((r) => `${r.syl}${r.own ? '' : '(miss)'}`).join(' '));
line('  missed per segment', (pv.missed || []).join('; '));
const nm = so.noModel.vox, ne = so.noModel.voxEnvelopeSegments;
line('  no model: detected / envelope segs', `own ${nm.ownSlice}/${nm.of} (several: ${nm.ownInMultiBoxes}/${nm.ofMulti}), anchor med ${nm.anchorMedianMs} w50 ${nm.anchorWithin50} / own ${ne.ownSlice}/${ne.of} (several: ${ne.ownInMultiBoxes}/${ne.ofMulti}), anchor med ${ne.anchorMedianMs} w50 ${ne.anchorWithin50}`);
const ww = so.vox.wholeWords;
const rr = so.vox.review;
if (rr) line('rant, the review\'s typing', `own ${rr.ownSlice}/${rr.of} (in boxes of several: ${rr.ownInMultiBoxes}/${rr.ofMulti}), anchor med ${rr.anchorMedianMs} w50 ${rr.anchorWithin50} | missed ${(rr.missed || []).join('; ')}${rr.error ? ` | ${rr.error}` : ''}`);
if (ww) line('rant, whole words typed (no merges)', `own ${ww.ownSlice}/${ww.of}, anchor med ${ww.anchorMedianMs} w50 ${ww.anchorWithin50}, unlabelled ${ww.unlabeled} | tail ${ww.tail?.map((r) => `${r.syl}${r.own ? '' : '(miss)'}`).join(' ')} | missed ${(ww.missed || []).join('; ')}`);
if (S.speed) {
  const sp = S.speed;
  line('speed: rant, every box, main thread', `${sp.voxLocal.alignMs} ms (wall ${sp.voxLocal.wallMs} ms, local ${sp.voxLocal.local}); clip1 ${sp.clip1Local.alignMs} ms`);
  line('speed: new clip key, first / second', `${sp.coldFirst.wallMs} ms (model ${sp.coldFirst.modelMs} ms, local ${sp.coldFirst.local}) / ${sp.coldSecond.wallMs} ms (local ${sp.coldSecond.local}, same slices ${sp.coldSecond.sameSlices})`);
  line('speed: wait: false', `envelope in ${sp.noWait.nowMs} ms (${sp.noWait.nowSource}, pending ${sp.noWait.pending}); aligner ${sp.noWait.laterMs} ms (${sp.noWait.laterSource}, same as wait ${sp.noWait.sameAsWait})`);
  line('speed: typed word while another clip detects', `${sp.busy.sylMs} ms (local ${sp.busy.local}, same slices ${sp.busy.sameSlices}); the detection took ${sp.busy.detectMs} ms, done first: ${sp.busy.detectDoneFirst}`);
}
for (const [k, v] of Object.entries(S.shortSlices)) {
  line(k === Object.keys(S.shortSlices)[0] ? `slices < ${MIN_US / 1000} ms` : '', `${k}: ${v.short} of ${v.slices}, shortest ${v.minMs} ms${v.list.length ? ` | ${v.list.slice(0, 6).join(', ')}${v.list.length > 6 ? ', ...' : ''}` : ''}${v.crowded.length ? ` | crowded: ${v.crowded.join('; ')}` : ''}`);
}
line('checks', JSON.stringify(S.checks));
console.log(`report: ${path.relative(ROOT, OUT)}`);

const fails = [];
if (!S.checks.detectDeterministic) fails.push('detection not deterministic across model runs');
if (!S.checks.voxDetectReused || !S.checks.alignWordsReused) fails.push('model output not reused');
if (!S.checks.alignWordsLocal) fails.push('alignWords after detect did not run on the main thread');
if (S.speed) {
  if (S.speed.busy.detectDoneFirst || !S.speed.busy.local || !S.speed.busy.sameSlices) fails.push(`a typed word waited for another clip's detection: ${JSON.stringify(S.speed.busy)}`);
  if (!S.speed.noWait.pending || S.speed.noWait.nowSource !== 'envelope' || S.speed.noWait.laterSource !== 'aligner' || !S.speed.noWait.sameAsWait) fails.push(`wait: false: ${JSON.stringify(S.speed.noWait)}`);
  if (S.speed.coldFirst.local || !S.speed.coldSecond.local || !S.speed.coldSecond.sameSlices) fails.push(`new clip key: ${JSON.stringify(S.speed)}`);
}
if (!S.checks.syllablesDeterministic) fails.push('syllables not deterministic');
if (!S.checks.wrongBox.othersUnchanged) fails.push('a wrong box changed other segments');
const shorts = Object.entries(S.shortSlices).filter(([, v]) => v.short).map(([k, v]) => `${k} ${v.short} (${v.list.slice(0, 4).join(', ')})`);
if (shorts.length) fails.push(`slices shorter than ${MIN_US / 1000} ms: ${shorts.join('; ')}`);
const cb = S.checks.crowdedBox;
if (cb && !(cb.status === 'error' && cb.count === 0 && cb.othersUnchanged && cb.labelsInStep)) fails.push(`a crowded box: ${JSON.stringify(cb)}`);
if (!S.checks.typedIncludesGodDamnIt) fails.push('typed rant lost "God damn it"');
if (!S.checks.clipJson?.ok || !S.checks.clipJson.roundTrip || S.checks.clipJson.syllables !== 8) fails.push(`clip json from typed segments: ${JSON.stringify(S.checks.clipJson)}`);
if (S.detect.clip1.source !== 'aligner' || S.detect.vox_full.source !== 'aligner') fails.push('detection fell back to the envelope');
if (S.checks.pageErrors.length) fails.push(`page errors ${S.checks.pageErrors.join(' | ')}`);
if (fails.length) { console.log(`CHECKS FAILED\n  ${fails.join('\n  ')}`); process.exitCode = 1; } else console.log('checks: pass');
