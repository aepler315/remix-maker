// Pure exporter: midio-pixel's audioToTimeline result -> song.json
// (ARCHITECTURE "Data formats / song.json").
//
// Every position in song.json is in beats on the file's own `beats`. Chords,
// key regions and sections are all computed by midio-pixel on bar windows,
// so they are mapped by BAR INDEX to the beat index of that bar's downbeat,
// never through a time lookup: that keeps them on whole beats through the
// grid re-lock, the sub-beat refinement and any later grid edit by the user.
// Melody notes are real audio times and are placed with posAt on the final
// grid.
//
// Key confidences (a contract addition; keyConfidence.js has the why):
//   key.confidence, key_regions[].confidence
//       how sure the analysis is of the key's PITCH SET, the seven notes
//       Key-snap snaps to: the margin of the better of the key and its
//       relative key (same notes) over the best key with a different pitch
//       set, on the vendored 0.08-score scale, 0..1.
//   key.mode_confidence, key_regions[].mode_confidence
//       the vendored Harmony confidence, unchanged: a region's key's margin
//       over the best key outside its own signature (the key and its
//       relative), the song key's that of its home region (a one-region
//       song's also capped by the runner-up of all 24 keys). It is not a
//       major-versus-relative-minor margin: the relative is excluded from
//       its rivals, and the parallel key is not, so it falls with the pitch
//       set's margin (Hyrule Castle's two regions: 0.983 and 0, against
//       pitch-set 0.977 and 0).
// Without pitch evidence (meta.keyConfidence absent) `confidence` falls back
// to the vendored number too.
//
// tempo_curve (an addition; the spec's "tempo drift curve"): one
// { beat, bpm } per bar of the final beats, from tempoCurve(). The version
// is unchanged: readers that do not know the field ignore it.

import { Role } from '../../vendor/midio-pixel/src/core/NoteEvent.js';
import { ANALYSIS_REVISION } from '../../vendor/midio-pixel/src/audio/AnalysisRevision.js';
import { BeatGrid } from '../core/grid.js';
import { pcName, keyPrefersFlats, mod12 } from '../core/music.js';

export const SONG_JSON_VERSION = 1;
export const MIDIO_COMMIT = 'aa50582';
export const SONGPRINT_COMMIT = 'ae99887';
/** Confidence floor buildDriftAwareBarGrid uses before trusting a window's
 *  local period; the tail after the last bar follows the same rule. */
const LOCAL_TEMPO_FLOOR = 0.2;
const FALLBACK_PERIOD_MS = 500;
/** The spec's +/-30 ms beat refinement radius, in seconds. */
const START_TOLERANCE_S = 0.03;

const PRIMES = ['', '′', '″', '‴', '⁗'];

/** Section label for the n-th (0-based) new label and its k-th (0-based)
 *  occurrence: A, A′, A″, A‴, A⁗, then A′′′′′ and so on. */
export function sectionLabel(letterIndex, occurrence) {
  let base = '';
  let i = letterIndex;
  do { base = String.fromCharCode(65 + (i % 26)) + base; i = Math.floor(i / 26) - 1; } while (i >= 0);
  return base + (occurrence < PRIMES.length ? PRIMES[occurrence] : '′'.repeat(occurrence));
}

/** The label with its primes stripped (A″ -> A). */
export function baseLabel(label) {
  return String(label).replace(/[′″‴⁗']+$/u, '');
}

const r5 = (x) => Math.round(x * 1e5) / 1e5;
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const r3 = (x) => Math.round(x * 1e3) / 1e3;
const conf = (x) => (Number.isFinite(x) ? r3(Math.max(0, Math.min(1, x))) : null);

function localPeriodMs(result, tMs) {
  const curve = result.localTempo || [];
  let seg = null;
  for (const c of curve) { if (c.tMs <= tMs) seg = c; else break; }
  const global = result.beatPeriodMs > 0 ? result.beatPeriodMs : FALLBACK_PERIOD_MS;
  return seg && seg.confidence >= LOCAL_TEMPO_FLOOR && seg.beatPeriodMs > 0 ? seg.beatPeriodMs : global;
}

/**
 * The beat grid implied by an analysis result, before any re-lock or
 * refinement (ARCHITECTURE "Beats"): each drift-aware bar divided by its
 * numerator, the last bar ending at bar.ms + numerator x beatPeriodMs, a
 * pickup extended backward with the first bar's period (t >= 0 only), and a
 * tail continued at the local period until the end of the audio.
 * @param {object} result audioToTimeline result
 * @param {number} durationS audio duration in seconds
 * @returns {{times: number[], downbeat: boolean[], barBeat: number[], pickup: number,
 *   periodMs: number, freeTime: boolean, meter: number}}
 *   `barBeat[i]` is the beat index of barGrid[i]'s downbeat.
 */
export function beatsFromResult(result, durationS) {
  const durMs = Math.max(0, durationS * 1000);
  const bars = Array.isArray(result?.barGrid) ? result.barGrid : [];
  const times = [], downbeat = [], barBeat = [];
  const globalMs = result?.beatPeriodMs > 0 ? result.beatPeriodMs : FALLBACK_PERIOD_MS;
  const push = (ms, down) => { times.push(ms / 1000); downbeat.push(down); };

  if (!bars.length) {
    // Free time: an even fallback grid with a downbeat every four beats.
    const p = globalMs >= 200 && globalMs <= 2000 ? globalMs : FALLBACK_PERIOD_MS;
    for (let k = 0; k * p < durMs || times.length < 2; k++) push(k * p, k % 4 === 0);
    return { times: times.map(r5), downbeat, barBeat, pickup: 0, periodMs: p, freeTime: true, meter: 4 };
  }

  const num = (b) => Math.max(1, Math.round(b.numerator || 4));
  const measured = bars.length > 1 ? (bars[1].ms - bars[0].ms) / num(bars[0]) : globalMs;
  const firstPeriod = measured > 0 ? measured : globalMs;
  const pickup = [];
  for (let t = bars[0].ms - firstPeriod; t >= 0; t -= firstPeriod) pickup.push(t);
  for (let k = pickup.length - 1; k >= 0; k--) push(pickup[k], false);

  let lastEnd = 0, lastMeter = num(bars[0]);
  for (let i = 0; i < bars.length; i++) {
    const n = num(bars[i]);
    const end = i + 1 < bars.length ? bars[i + 1].ms : bars[i].ms + n * globalMs;
    const p = (end - bars[i].ms) / n;
    if (bars[i].ms >= durMs) break;
    barBeat.push(times.length);
    // A bar that does not move forward (a duplicate or out-of-order entry)
    // gets no beats of its own: BeatGrid needs strictly increasing beats.
    if (!(p > 0) || (times.length && bars[i].ms / 1000 <= times[times.length - 1])) continue;
    for (let k = 0; k < n; k++) {
      const t = bars[i].ms + k * p;
      if (t >= durMs) break;
      push(t, k === 0);
    }
    lastEnd = end; lastMeter = n;
  }
  // The tail: whole beats at the local period, the meter carried on.
  for (let t = lastEnd, k = 0; t < durMs; k++) {
    push(t, k % lastMeter === 0);
    t += localPeriodMs(result, t);
  }
  // BeatGrid needs two beats; a song shorter than a beat still gets them.
  while (times.length < 2) push((times.length ? times[times.length - 1] * 1000 : 0) + globalMs, false);
  return { times: times.map(r5), downbeat, barBeat, pickup: pickup.length, periodMs: globalMs, freeTime: false, meter: lastMeter };
}

/** The chord windows audioToTimeline analysed, as [startMs, endMs] with
 *  their beat spans: a pickup window when the first bar starts more than
 *  1.5 beats in, then one per bar (or 2 s steps in free time). */
function chordWindows(result, beats, sampleDurMs, grid) {
  const bars = result.barGrid || [];
  // The analysis ends its last window at its own (envelope-frame) duration;
  // matching that number lets the last key region map by window, not time.
  const durMs = result.durationMs > 0 ? result.durationMs : sampleDurMs;
  const out = [];
  if (bars.length) {
    const kept = beats.barBeat.length;
    if (bars[0].ms > (result.beatPeriodMs || FALLBACK_PERIOD_MS) * 1.5) {
      out.push({ startMs: 0, endMs: bars[0].ms, startBeat: 0, endBeat: beats.barBeat[0] ?? 0 });
    }
    for (let i = 0; i < kept; i++) {
      const n = Math.max(1, Math.round(bars[i].numerator || 4));
      const startBeat = beats.barBeat[i];
      // The last bar keeps its nominal length even when the recording ends
      // inside it, so a placement on its final beats still finds its chord.
      const endBeat = i + 1 < kept ? beats.barBeat[i + 1] : startBeat + n;
      out.push({ startMs: bars[i].ms, endMs: i + 1 < bars.length ? bars[i + 1].ms : durMs, startBeat, endBeat });
    }
  } else {
    for (let t = 0; t < durMs; t += 2000) {
      out.push({ startMs: t, endMs: Math.min(durMs, t + 2000), startBeat: Math.max(0, Math.round(grid.posAt(t / 1000))),
        endBeat: Math.max(0, Math.round(grid.posAt(Math.min(durMs, t + 2000) / 1000))) });
    }
  }
  return out;
}

/** Map a window-start time to its beat, matching analysed windows exactly
 *  and falling back to the nearest beat on the unrefined grid. */
function makeStartMapper(windows, grid, lead = 0) {
  const byStart = new Map(windows.map((w) => [w.startMs, w.startBeat]));
  return (ms) => {
    if (ms <= 0) return 0;
    if (byStart.has(ms)) return byStart.get(ms);
    for (const w of windows) if (Math.abs(w.startMs - ms) < 1e-3) return w.startBeat;
    return Math.max(0, Math.round(grid.posAt(ms / 1000)) - lead);
  };
}

function makeEndMapper(windows, grid, lead = 0) {
  return (ms) => {
    for (let i = windows.length - 1; i >= 0; i--) if (Math.abs(windows[i].endMs - ms) < 1e-3) return windows[i].endBeat;
    return Math.max(0, Math.round(grid.posAt(ms / 1000)) - lead);
  };
}

function keyName(tonic, mode) {
  return pcName(tonic, { flats: keyPrefersFlats(mod12(tonic), mode) });
}

/** Sections from the structure result (ARCHITECTURE "Sections"). */
export function exportSections(structure, { lastPos, startBeatOf }) {
  const last = Math.max(1, lastPos);
  const bounds = structure?.boundariesMs;
  const labels = structure?.labels;
  if (!Array.isArray(bounds) || !bounds.length || !Array.isArray(labels)) {
    return [{ label: 'A', start_beat: 0, end_beat: last, repeat_of: null }];
  }
  const raw = [];
  for (let i = 0; i < bounds.length; i++) {
    const start = i === 0 ? 0 : Math.max(0, startBeatOf(bounds[i]));
    // A boundary on or past the last beat would open an empty final section.
    if (i > 0 && start >= last) continue;
    const prev = raw[raw.length - 1];
    if (prev && start < prev.start) continue;
    // Two boundaries rounding to one beat: the earlier section is now empty,
    // so the span from here belongs to the later boundary and its label.
    if (prev && start === prev.start) { prev.label = labels[i] ?? i; continue; }
    raw.push({ start, label: labels[i] ?? i });
  }
  const letters = new Map(), seen = new Map(), first = new Map();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i].label;
    if (!letters.has(id)) letters.set(id, letters.size);
    const occ = seen.get(id) || 0;
    seen.set(id, occ + 1);
    const label = sectionLabel(letters.get(id), occ);
    const base = baseLabel(label);
    if (!first.has(base)) first.set(base, out.length);
    out.push({
      label,
      start_beat: raw[i].start,
      end_beat: i + 1 < raw.length ? raw[i + 1].start : last,
      repeat_of: first.get(base) === out.length ? null : first.get(base),
    });
  }
  return out;
}

/**
 * The tempo drift curve of a beat list: one { beat, bpm } per bar, `beat`
 * the bar's first beat index (a pickup before the first downbeat counts as
 * a bar starting at beat 0), `bpm` the bar's mean tempo from its beat times
 * (beats in the bar / its duration up to the next bar's first beat; the
 * last bar from the beats it has). Exported so a grid edit can recompute it.
 * @param {Array<{t: number, downbeat?: boolean}>} beats
 * @returns {Array<{beat: number, bpm: number}>}
 */
export function tempoCurve(beats) {
  const n = Array.isArray(beats) ? beats.length : 0;
  if (n < 2) return [];
  const starts = [];
  for (let i = 0; i < n; i++) if (beats[i]?.downbeat) starts.push(i);
  if (!starts.length || starts[0] > 0) starts.unshift(0);
  const out = [];
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k];
    const b = k + 1 < starts.length ? starts[k + 1] : n - 1;
    const dt = beats[b].t - beats[a].t;
    if (b > a && dt > 0) out.push({ beat: a, bpm: Math.round((60 * (b - a) / dt) * 100) / 100 });
    else if (out.length) out.push({ beat: a, bpm: out[out.length - 1].bpm });
  }
  return out;
}

/** Most bars with no detected chord that a chord held on both sides spans. */
export const MAX_BRIDGE_BARS = 2;

/** Shortest detected melody note kept, in beats. */
const MELODY_MIN_BEATS = 1 / 16;
/** Onsets closer than this (beats) are one onset. */
const MELODY_ONSET_BEATS = 1 / 32;

/**
 * The spec's correction step for the detected melody: midio's MELODY events
 * become one monophonic line in beats. midio gives every note an estimated
 * sustain (OnsetDetector estimateSustainMs, capped at 1.6 s), so on Hyrule
 * Castle 1,099 of 1,201 notes overlap the previous one, up to 12 sound at
 * once, and a "highest sounding note" lookup (core/melody noteAt) mostly
 * returned a note from up to 1.6 s before instead of the current one. Here a
 * note ends where the next one starts; of notes starting together the most
 * confident (then the highest) is kept; notes start no earlier than beat 0;
 * and anything shorter than 1/16 beat, before or after that, is dropped.
 * Octaves are left alone: Melody mode uses only the pitch class.
 */
function correctMelody(timeline, grid) {
  const raw = [];
  for (const e of timeline) {
    if (e.role !== Role.MELODY || !Number.isFinite(e.tMs) || !Number.isFinite(e.pitch)) continue;
    const s = Math.max(0, grid.posAt(e.tMs / 1000)), en = grid.posAt((e.tMs + (e.durMs || 0)) / 1000);
    if (!(en - s >= MELODY_MIN_BEATS)) continue;
    raw.push({ s, en, midi: Math.round(e.pitch * 100) / 100, c: Number.isFinite(e.pitchConfidence) ? e.pitchConfidence : 0 });
  }
  raw.sort((a, b) => a.s - b.s || b.c - a.c || b.midi - a.midi);
  // A cluster chains onsets each within 1/32 beat of the previous one (as
  // midi.js does), over 1/8 beat at most.
  const kept = [];
  let lastStart = -Infinity;
  for (const n of raw) {
    const prev = kept[kept.length - 1];
    const s = n.s;
    if (prev && s - lastStart < MELODY_ONSET_BEATS && s - prev.s < 4 * MELODY_ONSET_BEATS) {
      if (n.c > prev.c || (n.c === prev.c && n.midi > prev.midi)) { n.s = prev.s; kept[kept.length - 1] = n; }
    } else kept.push(n);
    lastStart = s;
  }
  const out = [];
  for (let i = 0; i < kept.length; i++) {
    const n = kept[i];
    const end = i + 1 < kept.length ? Math.min(n.en, kept[i + 1].s) : n.en;
    if (!(end - n.s >= MELODY_MIN_BEATS)) continue;
    out.push({ start_beat: r4(n.s), end_beat: r4(end), midi: n.midi, confidence: conf(n.c) });
  }
  return out;
}

/**
 * song.json from an audioToTimeline result.
 * @param {object} result audioToTimeline result
 * @param {object} meta
 * @param {string} [meta.audio] file name
 * @param {string} [meta.hash] hex sha-256 (with or without the "sha256:" prefix)
 * @param {string|null} [meta.fingerprint] SongFingerprint key
 * @param {number} meta.sampleRate
 * @param {number} meta.durationS from the decoded sample count
 * @param {number} [meta.tuningCents]
 * @param {number[]} [meta.refinedBeatTimes] final beat times, aligned with
 *   beatsFromResult(result).times; they replace the analysed times
 * @param {object} [meta.gridFit] re-lock/refine summary for `analysis`
 * @param {object} [meta.keyConfidence] keyConfidence.js keyConfidences(): the
 *   pitch-set `confidence` of the key and of each region (see the top)
 * @returns {object} song.json
 */
export function exportSongJson(result, {
  audio = null, hash = null, fingerprint = null, sampleRate, durationS, tuningCents = 0,
  refinedBeatTimes = null, gridFit = null, keyConfidence = null,
} = {}) {
  const durS = Number.isFinite(durationS) ? durationS : (result.durationMs || 0) / 1000;
  const beats = beatsFromResult(result, durS);
  const analysedGrid = new BeatGrid(beats.times.map((t, i) => ({ t, downbeat: beats.downbeat[i] })));
  let times = beats.times;
  const refined = Array.isArray(refinedBeatTimes) && refinedBeatTimes.length === beats.times.length
    && refinedBeatTimes.every((t, i) => Number.isFinite(t) && (i === 0 || t > refinedBeatTimes[i - 1]));
  if (refined) times = refinedBeatTimes.map(r5);
  // A fitted first beat less than the refinement radius before 0 s is the
  // beat at the very start of the audio, moved there by the drift
  // correction's offset for its whole window: it is kept, at 0 s. (A truth
  // song starting on a beat lost that beat and its downbeat to -1.6 ms.)
  if (refined && times[0] < 0 && times[0] > -START_TOLERANCE_S && beats.times[0] >= 0 && times.length > 1 && times[1] > 0) times[0] = 0;
  // Beyond that, a fitted grid can slide its first beat before 0 s or its
  // last past the end of the audio. Those beats are dropped (keeping two at
  // least), and every bar-derived position shifts by the number dropped at
  // the start.
  let lead = 0, end = times.length;
  while (lead < times.length - 2 && times[lead] < 0) lead++;
  while (end - lead > 2 && times[end - 1] >= durS) end--;
  const beatList = [];
  for (let i = lead; i < end; i++) beatList.push({ t: times[i], downbeat: beats.downbeat[i] });
  const grid = new BeatGrid(beatList);
  const lastPos = beatList.length - 1;
  const durMs = durS * 1000;

  const windows = chordWindows(result, beats, durMs, analysedGrid);
  if (lead) for (const w of windows) { w.startBeat = Math.max(0, w.startBeat - lead); w.endBeat = Math.max(0, w.endBeat - lead); }
  const startBeatOf = makeStartMapper(windows, analysedGrid, lead);
  const endBeatOf = makeEndMapper(windows, analysedGrid, lead);

  const harmony = result.harmony || {};
  const k = harmony.key || { tonic: result.analysis?.tonic ?? 0, mode: result.analysis?.mode ?? 'major', confidence: 0 };
  const kc = keyConfidence?.key ?? null;
  const key = {
    tonic: keyName(k.tonic, k.mode), scale: k.mode === 'minor' ? 'minor' : 'major',
    confidence: conf(kc ? kc.confidence : k.confidence),
    mode_confidence: conf(k.confidence),
  };

  // Key regions end where the chords do: the nominal end of the bar holding
  // the last beat, so a placement on the last beat is still in a region. A
  // region's own end can lie further on, at the end of a bar whose beats
  // fell past the audio.
  let coverEnd = lastPos + 1;
  for (const w of windows) if (w.startBeat <= lastPos && w.endBeat > coverEnd) coverEnd = w.endBeat;
  const regions = (harmony.regions || []).map((r, i) => {
    const rc = keyConfidence?.regions?.[i] ?? null;
    return {
      start_beat: startBeatOf(r.tMs),
      end_beat: Math.min(endBeatOf(r.endMs), coverEnd),
      tonic: keyName(r.tonic, r.mode),
      scale: r.mode === 'minor' ? 'minor' : 'major',
      confidence: conf(rc ? rc.confidence : r.confidence),
      mode_confidence: conf(r.confidence),
      tonicPc: mod12(r.tonic), mode: r.mode,
    };
  }).filter((r) => r.end_beat > r.start_beat && r.start_beat <= lastPos);
  const regionAt = (pos) => regions.find((r) => pos >= r.start_beat && pos < r.end_beat) || null;

  // Chords spell with the key region they sit in (a modulation to a flat
  // key spells its chords with flats), else the song key.
  const chordByStart = new Map();
  for (const c of harmony.chords || []) if (c) chordByStart.set(c.tMs, c);
  // A chord that spans bars fills every bar it covers, one entry per bar:
  //  - a Harmony chord whose endMs runs past its own window carries into the
  //    windows it still covers, until a chord starts or endMs is reached;
  //  - a held chord: Harmony finds no chord in a bar (vendored
  //    chordFromChroma returns null when the fit is weak, as a held chord
  //    decays) between bars holding the same chord, so the chord spans the
  //    gap. Up to MAX_BRIDGE_BARS bars are bridged, at half the weaker
  //    neighbour's confidence. On Hyrule Castle, beats 23-27 and 39-43 lie
  //    between two Dm bars and their best (sub-threshold) triad is Dm too
  //    (.smoke/fix/core/gapbar-chroma.mjs); without the bridge Chord mode had
  //    no chord there (acceptance verify-M1 chordgap).
  const perWin = new Array(windows.length).fill(null);
  let carry = null;
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    let c = chordByStart.get(w.startMs);
    if (!c) for (const [t, cc] of chordByStart) if (Math.abs(t - w.startMs) < 1e-3) { c = cc; break; }
    if (c) carry = c;
    else if (carry && Number.isFinite(carry.endMs) && carry.endMs > w.startMs + 1e-3) c = carry;
    else carry = null;
    perWin[i] = c || null;
  }
  for (let i = 1; i < windows.length; i++) {
    if (perWin[i] || !perWin[i - 1]) continue;
    let j = i;
    while (j < windows.length && !perWin[j]) j++;
    const a = perWin[i - 1], b = perWin[j];
    if (b && j - i <= MAX_BRIDGE_BARS && a.root === b.root && a.quality === b.quality) {
      const held = { ...a, confidence: 0.5 * Math.min(Number(a.confidence) || 0, Number(b.confidence) || 0) };
      for (let q = i; q < j; q++) perWin[q] = held;
    }
    i = j;
  }
  const chords = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i], c = perWin[i];
    // Ends stay on the nominal bar end, past the last beat if need be, so the
    // last beat itself is inside a [start, end) chord; a bar that starts
    // after the last beat (its beats fell past the end of the audio) has
    // nothing to cover.
    if (!c || !(w.endBeat > w.startBeat) || w.startBeat > lastPos) continue;
    const reg = regionAt(w.startBeat);
    const flats = reg ? keyPrefersFlats(reg.tonicPc, reg.mode) : keyPrefersFlats(mod12(k.tonic), k.mode);
    chords.push({
      start_beat: w.startBeat, end_beat: w.endBeat,
      root: pcName(c.root, { flats }), quality: c.quality === 'minor' ? 'min' : 'maj',
      confidence: conf(c.confidence),
    });
  }

  const melody = correctMelody(result.timeline || [], grid);

  const sections = exportSections(result.structure, { lastPos, startBeatOf });
  const hex = typeof hash === 'string' ? hash.replace(/^sha256:/, '') : null;
  const bpm = beats.freeTime ? 60000 / beats.periodMs : result.bpm;

  return {
    version: SONG_JSON_VERSION,
    audio,
    hash: hex ? `sha256:${hex}` : null,
    fingerprint: fingerprint ?? null,
    sample_rate: sampleRate,
    duration_s: r4(durS),
    bpm: Number.isFinite(bpm) ? Math.round(bpm * 100) / 100 : null,
    tempo_curve: tempoCurve(beatList),
    beats: beatList,
    beats_refined: !!refined,
    sections,
    key,
    key_regions: regions.map(({ tonicPc, mode, ...r }) => r),
    melody,
    chords,
    tuning_cents: Number.isFinite(tuningCents) ? Math.round(tuningCents * 100) / 100 : 0,
    analysis: {
      downbeat_confidence: conf(result.downbeatConfidence),
      phase_confidence: conf(result.phaseConfidence),
      meter_confidence: conf(result.meterConfidence),
      structure_confidence: conf(result.structure?.confidence ?? 0),
      tempo_confidence: conf(result.confidence),
      free_time: !!beats.freeTime,
      ...(gridFit ? { grid_fit: gridFit } : {}),
    },
    source: {
      engine: `midio-pixel ${ANALYSIS_REVISION}`,
      commit: MIDIO_COMMIT,
      tuning: `songprint-fable ${SONGPRINT_COMMIT}`,
    },
    grid_verified: false,
  };
}
