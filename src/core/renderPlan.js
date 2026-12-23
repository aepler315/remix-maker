// The render plan: where every placed syllable starts and ends in song time,
// how long its body is, how it fades, and which note it is shifted to (spec
// "Fitting: pitch and length").
//
// A syllable is a lead-in (start → anchor) and a body (anchor → end). The
// lead-in always plays at natural length, so a syllable's audio starts at
// anchorTime − leadIn whatever happens to any body: no entry's start depends
// on another's stretch, and the plan is one pass per voice.
//
// Slots are worked out inside a voice only. A Stretch body runs to where the
// next event in its own voice begins (the next syllable's audio start, or a
// rest's time) as long as that event is in the same section; a syllable on
// another voice never cuts it short. Whatever sets the body (the next
// syllable times fill, or natural length at a section end), the first rest
// after it in the voice, in any section, still ends it. Overlap ignores
// everything but a hard rest in its own voice.
//
// Hold wins (owner decision, 2026-12-18): a placement with an explicit
// `hold` (H pressed after it) keeps sounding to pos + hold. A Stretch body
// whose next event is in a later section, or that has none, stretches to the
// hold's end instead of playing natural length (or meets the next syllable
// there when that syllable starts by the hold's end, even across a section
// boundary); an Overlap body sustains to at least the hold's end. Rests and
// hard rests still cut it, as they cut any body. endReason 'hold'.
//
// Natural (the default since 2026-12-22, owner decision): a body never
// stretches to fill its slot. It plays its natural length and the rest of the
// slot is silence; only when the next event in its voice comes sooner is it
// fitted into the slot, as Stretch does it.
//
// Note length (owner decision, 2026-12-22): a placement with `len` is fitted,
// in either length mode, to end at pos + len, shorter or longer than its
// natural body. The next syllable in its voice still ends it if its audio
// starts first, and rests cut it as usual. endReason 'length'.
//
// Joined (owner decision, 2026-12-23): a placement whose next one is joined to
// it (join.js) is fitted to meet it, longer or shorter. endReason 'next'.
//
// Note the spec's Core concepts table defines a slot anchor-to-anchor, but the
// Length section (followed here) ends the body at the next syllable's audio
// start, so the next lead-in is heard in full.

import { cutSeconds } from './trim.js';
import { isJoined } from './join.js';
import { runEnds, sliceOf } from './slices.js';
import { BeatGrid, sectionIndexAt } from './grid.js';
import { effectiveSettings, clipIdOf, holdBeats, transposeSt } from './project.js';
import { PitchContext, pitchTargetIn, DEFAULT_CONFIDENCE_THRESHOLD } from './pitchTarget.js';
import { resolveMelodyNotes } from './melody.js';
import { planWarnings } from './warnings.js';

/** A stretched body meeting the next syllable overlaps it by this much (a crossfade). */
export const CROSSFADE_MS = 10;
/** A rest (or a hard rest's cut) ends a body with a fade this long. */
export const REST_FADE_MS = 10;
/** A stretched body is never shorter than this, however close the next event. */
export const MIN_BODY_S = 0.040;
/** Slice fade when a clip json omits fade_in_ms / fade_out_ms (speech/measure uses 3–5 ms). */
export const DEFAULT_SLICE_FADE_MS = 4;

const CROSSFADE_S = CROSSFADE_MS / 1000;
const T_EPS = 1e-9;

/**
 * Syllable id → { syl, clipId, clip } across every clip.
 * @param {Array<object>|Map<string, object>|Record<string, object>|object} clips
 *   clip json objects (an array, a Map or an object keyed by clip id, or a single clip)
 * @returns {Map<string, {syl: object, clipId: string, clip: object}>}
 */
export function indexSyllables(clips) {
  const map = new Map();
  const add = (clip, idHint) => {
    if (!clip || !Array.isArray(clip.syllables)) return;
    const clipId = clip.id ?? idHint ?? clipIdOf(clip.syllables[0]?.id);
    for (const s of clip.syllables) if (s && s.id != null) map.set(String(s.id), { syl: s, clipId, clip });
  };
  if (!clips) return map;
  if (Array.isArray(clips.syllables)) add(clips, null);
  else if (Array.isArray(clips)) for (const c of clips) add(c, null);
  else if (clips instanceof Map) for (const [k, c] of clips) add(c, k);
  else if (typeof clips === 'object') for (const k of Object.keys(clips)) add(clips[k], k);
  return map;
}

// Unary + turns null into 0, which would put a missing slice time at 0 s.
function num(v) {
  return v == null || v === '' ? NaN : +v;
}

function clipRate(clip) {
  const r = +clip?.sample_rate;
  return Number.isFinite(r) && r > 0 ? r : 44100;
}

function sliceFade(v) {
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_SLICE_FADE_MS;
}

/** Body stretch ratio of a plan entry (output body / natural body); 1 for an empty body. */
export function stretchFor(entry) {
  return entry.naturalBody > 0 ? entry.bodyOut / entry.naturalBody : 1;
}

/**
 * Lengths in samples for engine/rubberband renderFit. `bodyOut` here is the
 * whole rendered body, including the crossfade tail past the meeting point,
 * so the faded-out tail has real audio under it (renderFit's output length is
 * exactly leadIn + bodyOut).
 * @returns {{ leadIn: number, bodyOut: number, total: number }}
 */
export function renderLengths(entry, sampleRate) {
  const leadIn = Math.round(entry.leadIn * sampleRate);
  const bodyOut = Math.max(1, Math.round(entry.renderBody * sampleRate));
  return { leadIn, bodyOut, total: leadIn + bodyOut };
}

/**
 * Build the render plan of a project.
 *
 * PlanEntry (contract fields first, then extras):
 *   key ("voice@pos"), voice, pos, syllableId, clipId, section (index into song.sections, -1 with none),
 *   anchorTime, leadIn, naturalBody, lengthMode, bodyOut, stretch, audioStart, audioEnd,
 *   joined / joinedPrev (a seam at its end / start), endReason ('next' | 'rest' | 'hard-rest' | 'natural' | 'section-end' | 'hold' | 'length'), fadeInMs, fadeOutMs,
 *   truncateAt, pitch (pitch.shift includes the semitone ticks; pitch.transposeSt = syllable default +
 *   placement tick, pitch.baseShift = the mode's own shift), formantPreserve, fill, warnings,
 *   + eventIndex, sectionLabel, sliceStart/sliceEnd (clip seconds), renderBody (audioEnd − anchorTime:
 *     the body to render, crossfade tail included), tail (crossfade tail seconds), soundEnd (where it
 *     actually goes silent: truncateAt or audioEnd), missing (syllable id not found in any clip),
 *     sampleRate (the clip's sample_rate, 44100 when it has none).
 *
 * endReason 'natural' = no later event in the voice at all; 'section-end' = the voice continues in a
 * later section, so the body still plays at natural length (spec: no later event within the section).
 * 'hold' = the body was held to pos + event.hold (explicit H, "Hold wins"): Stretch with no next
 * event in its section, or Overlap sustained past its natural end. holdEnd (beats) is on every
 * entry, null without a hold.
 * A Stretch entry whose sound would cross a rest in its voice (a rest past an overfilled next
 * syllable, or one early in the next section) is refitted to end at it: endReason 'rest' or
 * 'hard-rest', audioEnd = the rest time, truncateAt null, as for a rest that is the next event.
 *
 * @param {{ project: object, song: object, clips: any, grid?: BeatGrid, melodyNotes?: Array|null }} args
 *   melodyNotes: an aligned MIDI melody; null = the project's melody source (detected notes when it is
 *   "detected"; none, so Melody placements use the Chord target, when it is null or a MIDI that is not
 *   loaded).
 * @returns {Array<object>} one entry per place event, in event order
 */
export function buildRenderPlan({ project, song, clips, grid, melodyNotes = null }) {
  const g = grid ?? new BeatGrid(song.beats);
  const events = project?.events || [];
  const n = events.length;
  const sections = song?.sections?.length ? song.sections : null;
  const sylIndex = indexSyllables(clips);
  const ctx = new PitchContext({
    song,
    melodyNotes: resolveMelodyNotes({ project, song, midiNotes: melodyNotes }),
    confidenceThreshold: project?.melody?.confidence_threshold ?? DEFAULT_CONFIDENCE_THRESHOLD,
  });

  const time = new Float64Array(n); // a place's anchor time, a rest's time
  const meet = new Float64Array(n); // where a preceding body in the voice runs to: audioStart, or the rest's time
  const sec = new Int32Array(n);
  const entryAt = new Int32Array(n).fill(-1);
  const voiceLists = new Map();
  const plan = [];

  let memoPos = NaN, memoSec = -1;
  for (let i = 0; i < n; i++) {
    const e = events[i];
    const pos = +e.pos;
    const t = g.timeAt(pos);
    time[i] = t;
    if (pos !== memoPos) { memoSec = sections ? sectionIndexAt(sections, pos) : -1; memoPos = pos; }
    sec[i] = memoSec;
    let list = voiceLists.get(e.voice);
    if (!list) voiceLists.set(e.voice, (list = []));
    list.push(i);
    if (e.type !== 'place') { meet[i] = t; continue; }

    const syllableId = String(e.syllable);
    let hit = sylIndex.get(syllableId);
    if (!hit) {
      // A word: a run of syllables (slices.js), kept for its next placement.
      const [first] = runEnds(syllableId);
      const at = sylIndex.get(first), run = at && sliceOf(at.clip, syllableId);
      if (run) sylIndex.set(syllableId, (hit = { ...at, syl: run }));
    }
    const syl = hit?.syl;
    const s = effectiveSettings(project, e);
    let start = num(syl?.start), end = num(syl?.end);
    const missing = !(syl && Number.isFinite(start) && Number.isFinite(end) && end > start);
    let leadIn = 0, naturalBody = 0, fadeIn = DEFAULT_SLICE_FADE_MS, fadeOut = DEFAULT_SLICE_FADE_MS;
    if (!missing) {
      // This placement's own cuts (Q / W), unless a re-cut clip left them no audio.
      const anchor = num(syl.anchor);
      const from = start + cutSeconds(e.cut_in), to = end - cutSeconds(e.cut_out);
      if (to - from > 0.005) { start = from; end = to; }
      const a = Number.isFinite(anchor) ? Math.min(end, Math.max(start, anchor)) : start;
      leadIn = a - start;
      naturalBody = end - a;
      fadeIn = sliceFade(syl.fade_in_ms);
      fadeOut = sliceFade(syl.fade_out_ms);
    }
    // Semitone ticks (syllable default + the placement's transpose_st) add on
    // top of the mode's target, so they reach the fit job's semitones and
    // with them fitJobKey: a tick refits only the entries it changes.
    const pitch = missing
      ? { sourceMidi: null, targetMidi: null, shift: 0, skipped: true, reason: 'missing syllable', usedMode: 'natural', tuningCents: 0, transposeSt: transposeSt(e.transpose_st), baseShift: 0 }
      : pitchTargetIn(ctx, { mode: s.pitch_mode, syllable: syl, pos, manual: { semitones: s.semitones, cents: s.cents }, transpose: e.transpose_st });
    const section = sec[i];
    const entry = {
      key: `${e.voice}@${pos}`,
      eventIndex: i,
      voice: e.voice,
      pos,
      syllableId,
      clipId: hit?.clipId ?? clipIdOf(syllableId),
      section,
      sectionLabel: section >= 0 ? sections[section].label ?? null : null,
      // The clip's own rate (assembleFolder decodes at json.sample_rate, else
      // 44.1 kHz), which the engine's stretch cap counts in.
      sampleRate: clipRate(hit?.clip),
      sliceStart: missing ? null : start,
      sliceEnd: missing ? null : end,
      anchorTime: t,
      leadIn,
      naturalBody,
      lengthMode: s.length_mode === 'overlap' || s.length_mode === 'stretch' ? s.length_mode : 'natural',
      bodyOut: naturalBody,
      stretch: 1,
      audioStart: t - leadIn,
      audioEnd: t + naturalBody,
      renderBody: naturalBody,
      tail: 0,
      endReason: 'natural',
      fadeInMs: fadeIn,
      fadeOutMs: fadeOut,
      truncateAt: null,
      soundEnd: t + naturalBody,
      pitch,
      formantPreserve: !!s.formant_preserve,
      fill: Number.isFinite(num(s.fill)) ? num(s.fill) : 1,
      warnings: [],
      missing,
      holdEnd: null,
      lenEnd: null,
      joined: false,
      joinedPrev: false,
    };
    const hb = holdBeats(e.hold), lb = holdBeats(e.len);
    if (hb > 0) entry.holdEnd = pos + hb;
    else if (lb > 0) entry.lenEnd = pos + lb;
    meet[i] = entry.audioStart;
    entryAt[i] = plan.length;
    plan.push(entry);
  }

  for (const list of voiceLists.values()) {
    for (let k = 1; k < list.length; k++) {
      if (events[list[k]].pos < events[list[k - 1]].pos) { list.sort((a, b) => events[a].pos - events[b].pos); break; }
    }
    // Walk backwards so the first rest and the first hard rest after each
    // placement are known. Both apply across sections: the spec's rest rule
    // has no section qualifier, only the "no later event" rule does.
    let nextHard = -1, nextRest = -1;
    for (let k = list.length - 1; k >= 0; k--) {
      const i = list[k];
      const e = events[i];
      if (e.type !== 'place') {
        if (e.type === 'rest') { nextRest = i; if (e.hard) nextHard = i; }
        continue;
      }
      const entry = plan[entryAt[i]];
      if (entry.missing) continue;

      const after = k + 1 < list.length ? list[k + 1] : -1;
      const hEnd = entry.holdEnd;
      if (after >= 0 && entryAt[after] >= 0 && isJoined(e, events[after])) {
        // Joined: it runs to the seam whatever its own length says.
        entry.joined = true;
        plan[entryAt[after]].joinedPrev = true;
        entry.holdEnd = entry.lenEnd = null;
        entry.fill = 1;
        fitStretch(entry, events[after], meet[after], plan[entryAt[after]]);
      } else if (entry.lenEnd !== null) {
        const j = k + 1 < list.length ? list[k + 1] : -1;
        const T = g.timeAt(entry.lenEnd);
        if (j >= 0 && (events[j].pos <= entry.lenEnd + 1e-6 || meet[j] <= T + T_EPS)) fitStretch(entry, events[j], meet[j], entryAt[j] >= 0 ? plan[entryAt[j]] : null);
        else { fitHold(entry, T); entry.endReason = 'length'; }
        if (nextRest >= 0) restCeiling(entry, time[nextRest], events[nextRest].hard);
      } else if (entry.lengthMode === 'natural') {
        const j = k + 1 < list.length ? list[k + 1] : -1;
        const T = hEnd !== null ? Math.max(g.timeAt(hEnd), entry.audioEnd) : entry.audioEnd;
        if (j >= 0 && meet[j] < T - T_EPS) fitStretch(entry, events[j], meet[j], entryAt[j] >= 0 ? plan[entryAt[j]] : null);
        else if (T > entry.audioEnd + T_EPS) fitHold(entry, T);
        if (nextRest >= 0) restCeiling(entry, time[nextRest], events[nextRest].hard);
      } else if (entry.lengthMode === 'stretch') {
        const j = k + 1 < list.length ? list[k + 1] : -1;
        if (j >= 0 && sec[j] === sec[i]) fitStretch(entry, events[j], meet[j], entryAt[j] >= 0 ? plan[entryAt[j]] : null);
        // Hold wins: the next event in a later section, reached by the hold, is met as in-section.
        else if (j >= 0 && hEnd !== null && events[j].pos <= hEnd + 1e-6) fitStretch(entry, events[j], meet[j], entryAt[j] >= 0 ? plan[entryAt[j]] : null);
        // A hold only ever lengthens: a held slot (scaled by fill) shorter
        // than the natural body keeps the natural length, as Overlap does.
        else if (hEnd !== null) {
          const T = g.timeAt(hEnd);
          if ((T - entry.anchorTime) * entry.fill > entry.naturalBody + T_EPS) fitHold(entry, T);
          else if (j >= 0) entry.endReason = 'section-end';
        } else if (j >= 0) entry.endReason = 'section-end';
        // A rest ends a stretched syllable even when it is not the next event:
        // fill above 100% can carry a body over the next syllable, and a
        // section-end body plays its natural length into the next section.
        if (nextRest >= 0) restCeiling(entry, time[nextRest], events[nextRest].hard);
      } else if (hEnd !== null) {
        // Overlap sustains through the held steps: at least to the hold's end.
        const T = g.timeAt(hEnd);
        if (T - entry.anchorTime > entry.naturalBody + T_EPS) fitHold(entry, T);
      }

      if (nextHard >= 0) {
        const T = time[nextHard];
        if (T < entry.audioEnd - T_EPS) {
          entry.truncateAt = T;
          entry.fadeOutMs = REST_FADE_MS;
          entry.endReason = 'hard-rest';
        }
      }
      entry.soundEnd = entry.truncateAt ?? entry.audioEnd;
    }
  }

  const warnings = planWarnings(plan);
  for (let k = 0; k < plan.length; k++) plan[k].warnings = warnings[k];
  return plan;
}

/** Fit a Stretch body to the next event in its voice (same section). */
function fitStretch(entry, next, m, nextEntry) {
  const t = entry.anchorTime;
  const slot = m - t;
  const isPlace = next.type === 'place';
  // Fill scales the slot (50% = staccato). A rest ends the syllable, so fill
  // above 100% may run a body into the next syllable but never past a rest
  // (a rest further on is enforced by restCeiling).
  const filled = isPlace ? slot * entry.fill : Math.min(slot, slot * entry.fill);
  const bodyOut = Math.max(MIN_BODY_S, filled);
  const bodyEnd = t + bodyOut;
  let audioEnd = bodyEnd;
  entry.endReason = isPlace ? 'next' : next.hard ? 'hard-rest' : 'rest';
  if (bodyEnd >= m - T_EPS) {
    if (isPlace) {
      // Crossfade: the body runs 10 ms past the meeting point and fades out
      // over it while the next syllable fades in. A floored body that already
      // overlaps the next lead-in by more than that just fades at its end.
      audioEnd = Math.max(bodyEnd, m + CROSSFADE_S);
      entry.fadeOutMs = CROSSFADE_MS;
      if (nextEntry && !nextEntry.missing) nextEntry.fadeInMs = CROSSFADE_MS;
    } else {
      // The rest's fade finishes at the rest time.
      entry.fadeOutMs = REST_FADE_MS;
    }
  }
  entry.bodyOut = bodyOut;
  entry.stretch = stretchFor(entry);
  entry.audioEnd = audioEnd;
  entry.renderBody = audioEnd - t;
  entry.tail = audioEnd - bodyEnd;
}

/**
 * Stretch a body to end at song time T, the end of its explicit hold. Fill
 * scales the held slot as it scales any Stretch slot (Overlap passes fill 1
 * by sustaining exactly to T). The slice's own fade ends it.
 */
function fitHold(entry, T) {
  const t = entry.anchorTime;
  const slot = T - t;
  const fill = entry.lengthMode === 'stretch' ? entry.fill : 1;
  const bodyOut = Math.max(MIN_BODY_S, slot * fill);
  entry.bodyOut = bodyOut;
  entry.stretch = stretchFor(entry);
  entry.audioEnd = t + bodyOut;
  entry.renderBody = bodyOut;
  entry.tail = 0;
  entry.endReason = 'hold';
}

/**
 * Stop a Stretch syllable at a rest `T` (song seconds) in its voice that
 * falls inside its sound. The body is refitted to end there, the same shape
 * fitStretch gives a rest that is the very next event (audioEnd = T, a 10 ms
 * fade finishing at it, no truncateAt), so 'rest' means one thing whichever
 * event the rest follows. The 40 ms floor is the only thing that may pass a
 * soft rest; a hard rest inside the floor is cut by the hard-rest check.
 * Never lengthens a body: when only the crossfade tail crosses T, the tail
 * is what gets shortened.
 */
function restCeiling(entry, T, hard) {
  const t = entry.anchorTime;
  const cap = Math.max(t + MIN_BODY_S, T);
  if (!(cap < entry.audioEnd - T_EPS)) return;
  if (t + entry.bodyOut > cap) entry.bodyOut = cap - t;
  entry.audioEnd = cap;
  entry.tail = cap - (t + entry.bodyOut);
  entry.renderBody = cap - t;
  entry.stretch = stretchFor(entry);
  entry.fadeOutMs = REST_FADE_MS;
  entry.endReason = hard ? 'hard-rest' : 'rest';
}
