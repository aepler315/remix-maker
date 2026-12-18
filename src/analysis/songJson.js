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
 * @returns {object} song.json
 */
export function exportSongJson(result, {
  audio = null, hash = null, fingerprint = null, sampleRate, durationS, tuningCents = 0,
  refinedBeatTimes = null, gridFit = null,
} = {}) {
  const durS = Number.isFinite(durationS) ? durationS : (result.durationMs || 0) / 1000;
  const beats = beatsFromResult(result, durS);
  const analysedGrid = new BeatGrid(beats.times.map((t, i) => ({ t, downbeat: beats.downbeat[i] })));
  let times = beats.times;
  const refined = Array.isArray(refinedBeatTimes) && refinedBeatTimes.length === beats.times.length
    && refinedBeatTimes.every((t, i) => Number.isFinite(t) && (i === 0 || t > refinedBeatTimes[i - 1]));
  if (refined) times = refinedBeatTimes.map(r5);
  // A fitted grid can slide its first beat before 0 s or its last past the
  // end of the audio. Those beats are dropped (keeping two at least), and
  // every bar-derived position shifts by the number dropped at the start.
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
  const key = { tonic: keyName(k.tonic, k.mode), scale: k.mode === 'minor' ? 'minor' : 'major', confidence: conf(k.confidence) };

  const regions = (harmony.regions || []).map((r) => ({
    start_beat: startBeatOf(r.tMs),
    end_beat: endBeatOf(r.endMs),
    tonic: keyName(r.tonic, r.mode),
    scale: r.mode === 'minor' ? 'minor' : 'major',
    confidence: conf(r.confidence),
    tonicPc: mod12(r.tonic), mode: r.mode,
  })).filter((r) => r.end_beat > r.start_beat && r.start_beat <= lastPos);
  const regionAt = (pos) => regions.find((r) => pos >= r.start_beat && pos < r.end_beat) || null;

  // Chords spell with the key region they sit in (a modulation to a flat
  // key spells its chords with flats), else the song key.
  const chordByStart = new Map();
  for (const c of harmony.chords || []) if (c) chordByStart.set(c.tMs, c);
  const chords = [];
  for (const w of windows) {
    let c = chordByStart.get(w.startMs);
    if (!c) for (const [t, cc] of chordByStart) if (Math.abs(t - w.startMs) < 1e-3) { c = cc; break; }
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

  const melody = [];
  for (const e of result.timeline || []) {
    if (e.role !== Role.MELODY || !Number.isFinite(e.tMs) || !Number.isFinite(e.pitch)) continue;
    const s = grid.posAt(e.tMs / 1000), en = grid.posAt((e.tMs + (e.durMs || 0)) / 1000);
    if (!(en > s)) continue;
    melody.push({ start_beat: r4(s), end_beat: r4(en), midi: Math.round(e.pitch * 100) / 100, confidence: conf(e.pitchConfidence ?? 0) });
  }
  melody.sort((a, b) => a.start_beat - b.start_beat || a.midi - b.midi);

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
