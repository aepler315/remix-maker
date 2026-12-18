// Standard MIDI File reading and melody alignment for Melody mode (spec
// "Pitch": a MIDI file of the song is the accurate melody source; its notes
// are already in beats, so lining it up is choosing a track, an offset, a
// beat scale and how to reduce chords to one note).
//
// A MIDI beat is a quarter note: songBeat = offsetBeats + (tick / ppq) x
// beatScale. Tempo events therefore never move a note's beat position; they
// are reported for display only.

const decoder = typeof TextDecoder === 'function' ? new TextDecoder('latin1') : null;
function text(bytes, a, b) {
  if (decoder) return decoder.decode(bytes.subarray(a, b));
  let s = '';
  for (let i = a; i < b; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/** Data bytes after a channel-voice status nibble. */
const DATA_LEN = { 0x8: 2, 0x9: 2, 0xa: 2, 0xb: 2, 0xc: 1, 0xd: 1, 0xe: 2 };
/** Data bytes of system common/real-time messages (never legal in a file
 *  outside sysex, but tolerated so one stray byte cannot derail a track). */
const SYS_LEN = { 0xf1: 1, 0xf2: 2, 0xf3: 1, 0xf6: 0, 0xf8: 0, 0xfa: 0, 0xfb: 0, 0xfc: 0, 0xfe: 0 };

function readVlq(bytes, pos, end) {
  let v = 0;
  for (let i = 0; i < 4 && pos < end; i++) {
    const b = bytes[pos++];
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) return [v, pos];
  }
  return [v, pos];
}

function parseTrack(bytes, start, end, index, tempos, timeSigs, warnings) {
  const notes = [];
  const open = new Map(); // (channel << 7 | key) -> FIFO of note-ons
  let name = null, program = null;
  const channels = new Set();
  let pos = start, tick = 0, running = 0;
  while (pos < end) {
    let delta;
    [delta, pos] = readVlq(bytes, pos, end);
    tick += delta;
    if (pos >= end) break;
    let status = bytes[pos];
    if (status < 0x80) {
      // Running status: reuse the last channel status. Meta and sysex events
      // are not allowed to cancel it here: files that rely on that are common
      // and a strict reading would lose their notes.
      if (!running) { warnings.push(`track ${index}: data byte without status at ${pos}`); pos++; continue; }
      status = running;
    } else pos++;
    if (status === 0xff) {
      if (pos >= end) break;
      const type = bytes[pos++];
      let len;
      [len, pos] = readVlq(bytes, pos, end);
      const dEnd = Math.min(end, pos + len);
      if (type === 0x03 && name === null) name = text(bytes, pos, dEnd).replace(/\0+$/, '').trim();
      else if (type === 0x51 && len >= 3) tempos.push({ tick, usPerQuarter: (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2] });
      else if (type === 0x58 && len >= 2) timeSigs.push({ tick, numerator: bytes[pos], denominator: 2 ** bytes[pos + 1] });
      pos = dEnd;
      if (type === 0x2f) break;
      continue;
    }
    if (status === 0xf0 || status === 0xf7) {
      let len;
      [len, pos] = readVlq(bytes, pos, end);
      pos = Math.min(end, pos + len);
      continue;
    }
    if (status >= 0xf0) { pos += SYS_LEN[status] ?? 0; continue; }
    running = status;
    const kind = status >> 4, ch = status & 0x0f;
    const need = DATA_LEN[kind];
    if (pos + need > end) break;
    const d1 = bytes[pos] & 0x7f, d2 = need > 1 ? bytes[pos + 1] & 0x7f : 0;
    pos += need;
    if (kind === 0x9 && d2 > 0) {
      const k = (ch << 7) | d1;
      if (!open.has(k)) open.set(k, []);
      open.get(k).push({ tick, velocity: d2 });
      channels.add(ch);
    } else if (kind === 0x8 || kind === 0x9) {
      // Note-off, or note-on at velocity 0: closes the oldest open note of
      // that key and channel (first in, first out).
      const q = open.get((ch << 7) | d1);
      const on = q?.shift();
      if (on) notes.push({ tick: on.tick, durTicks: tick - on.tick, midi: d1, velocity: on.velocity, channel: ch });
    } else if (kind === 0xc && program === null) program = d1;
  }
  // A note never released ends with its track.
  for (const [k, q] of open) for (const on of q) notes.push({ tick: on.tick, durTicks: Math.max(0, tick - on.tick), midi: k & 0x7f, velocity: on.velocity, channel: k >> 7 });
  notes.sort((a, b) => a.tick - b.tick || a.midi - b.midi);
  return { index, name, notes, channels: [...channels].sort((a, b) => a - b), program, endTick: tick };
}

/**
 * Parse a Standard MIDI File (format 0, 1 or 2).
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{format: number, ppq: number, smpte: object|null,
 *   tracks: Array<{index: number, name: string|null, notes: Array<{tick, durTicks, midi, velocity, channel}>, channels: number[], program: number|null, endTick: number}>,
 *   tempos: Array<{tick, usPerQuarter}>, timeSigs: Array<{tick, numerator, denominator}>, warnings: string[]}}
 */
export function parseMidi(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const u32 = (p) => ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
  const u16 = (p) => (bytes[p] << 8) | bytes[p + 1];
  // RIFF-wrapped MIDI (.rmi) carries the SMF in its 'data' chunk.
  let base = 0;
  if (text(bytes, 0, 4) === 'RIFF') {
    const at = text(bytes, 0, Math.min(bytes.length, 64)).indexOf('MThd');
    if (at > 0) base = at;
  }
  if (bytes.length < base + 14 || text(bytes, base, base + 4) !== 'MThd') throw new Error('Not a Standard MIDI File (no MThd header)');
  const hLen = u32(base + 4);
  const format = u16(base + 8), ntrks = u16(base + 10), division = u16(base + 12);
  let ppq = division, smpte = null;
  if (division & 0x8000) {
    // SMPTE time: ticks are fractions of a second, not of a beat. Treat the
    // file as 120 BPM so its notes still land somewhere sensible; the caller
    // sees `smpte` and can say so.
    const fps = 256 - (division >> 8), tpf = division & 0xff;
    smpte = { fps, ticksPerFrame: tpf };
    ppq = (fps * tpf) / 2;
  }
  if (!(ppq > 0)) throw new Error('MIDI file has zero ticks per quarter note');
  const tracks = [], tempos = [], timeSigs = [], warnings = [];
  let pos = base + 8 + hLen;
  while (pos + 8 <= bytes.length && tracks.length < Math.max(ntrks, 1) + 64) {
    const id = text(bytes, pos, pos + 4), len = u32(pos + 4);
    const start = pos + 8, end = Math.min(bytes.length, start + len);
    if (id === 'MTrk') tracks.push(parseTrack(bytes, start, end, tracks.length, tempos, timeSigs, warnings));
    pos = start + len;
  }
  if (tracks.length !== ntrks) warnings.push(`header says ${ntrks} tracks, found ${tracks.length}`);
  tempos.sort((a, b) => a.tick - b.tick);
  timeSigs.sort((a, b) => a.tick - b.tick);
  return { format, ppq, smpte, tracks, tempos, timeSigs, warnings };
}

/** Which candidate a chord pick keeps: true when `a` beats `b`. A full tie
 *  goes to the later start, so a re-attack takes over from the held note. */
function wins(a, b, pick) {
  if (pick === 'lowest') {
    if (a.midi !== b.midi) return a.midi < b.midi;
  } else if (pick === 'loudest') {
    if (a.velocity !== b.velocity) return a.velocity > b.velocity;
    if (a.midi !== b.midi) return a.midi > b.midi;
  } else if (a.midi !== b.midi) return a.midi > b.midi;
  if (a.velocity !== b.velocity) return a.velocity > b.velocity;
  return a.start > b.start;
}

/**
 * One track's notes as a single melody line in song beats.
 *
 * Reduction rule (ARCHITECTURE: notes that start within 1/32 beat of one
 * another or overlap are reduced to one per `chordPick`): a sweep over note
 * starts and ends keeps, at every moment, the `chordPick` winner among the
 * notes sounding then. When the winner ends, the best note still sounding
 * takes over from that tick, so a held note is not lost just because a
 * shorter, preferred note sat on top of it for a while. Starts within 1/32
 * beat are snapped to the earliest of them, so a sloppily played chord is one
 * onset rather than a run of slivers (each start within 1/32 beat of the
 * previous one joins it); a new note of the winner's own pitch
 * re-attacks it (a new segment).
 * @param {ReturnType<typeof parseMidi>} parsed
 * @param {{track?: number, offsetBeats?: number, beatScale?: number,
 *   chordPick?: 'highest'|'lowest'|'loudest', channel?: number|null, excludeDrums?: boolean}} [opts]
 *   `channel` narrows a format 0 file (one track, many channels) to one part;
 *   `excludeDrums` drops General MIDI channel 10.
 * @returns {Array<{start_beat: number, end_beat: number, midi: number, confidence: 1, velocity: number}>}
 */
export function midiMelody(parsed, {
  track = 0, offsetBeats = 0, beatScale = 1, chordPick = 'highest', channel = null, excludeDrums = true,
} = {}) {
  const t = parsed?.tracks?.find((x) => x.index === track) ?? parsed?.tracks?.[track];
  if (!t) return [];
  const ppq = parsed.ppq;
  const tol = ppq / 32;
  // A zero-length note (on and off at one tick, common in exports and drum
  // parts) never sounds, so it must not cut the note that does.
  const src = t.notes.filter((n) => (channel === null || channel === undefined || n.channel === channel)
    && !(excludeDrums && n.channel === 9) && n.durTicks > 0);
  src.sort((a, b) => a.tick - b.tick || b.midi - a.midi);

  // Onset clusters snap to their first tick; ends stay where they were. A
  // note joins the cluster when it starts within 1/32 beat of the previous
  // note, not of the first: a rolled chord (0, 10, 20 ticks at 480 ppq) is
  // one onset, where measuring from the first note split off its top note
  // and left a sliver of a lower one on the chord's beat. A melody's own
  // notes are never that close; a cluster still spans 1/8 beat at most, so
  // a glissando of very short notes is not folded into its first note.
  const notes = new Array(src.length);
  for (let i = 0, c0 = 0; i < src.length; i++) {
    if (i > 0 && (src[i].tick - src[i - 1].tick > tol || src[i].tick - src[c0].tick > 4 * tol)) c0 = i;
    const n = src[i], start = src[c0].tick;
    notes[i] = { start, end: n.tick + n.durTicks, midi: n.midi, velocity: n.velocity };
  }
  const byEnd = notes.slice().sort((a, b) => a.end - b.end);

  const segs = []; // [startTick, endTick, note, resumed]
  const sounding = [];
  let cur = null, curStart = 0, curResumed = false;
  const close = (tick) => { if (cur && tick > curStart) segs.push([curStart, tick, cur, curResumed]); cur = null; };
  for (let si = 0, ei = 0; si < notes.length || ei < byEnd.length;) {
    const tick = Math.min(si < notes.length ? notes[si].start : Infinity, ei < byEnd.length ? byEnd[ei].end : Infinity);
    for (; ei < byEnd.length && byEnd[ei].end <= tick; ei++) {
      const k = sounding.indexOf(byEnd[ei]);
      if (k >= 0) sounding.splice(k, 1);
    }
    const firstNew = sounding.length;
    for (; si < notes.length && notes[si].start === tick; si++) sounding.push(notes[si]);
    let best = null;
    for (const n of sounding) if (!best || wins(n, best, chordPick)) best = n;
    // A new note at the winning pitch re-attacks it even when the held one is
    // louder.
    if (best && best.start !== tick) {
      for (let k = firstNew; k < sounding.length; k++) if (sounding[k].midi === best.midi) { best = sounding[k]; break; }
    }
    if (best === cur) continue;
    close(tick);
    if (best) { cur = best; curStart = tick; curResumed = best.start !== tick; }
  }
  close(cur ? cur.end : 0);

  const scale = Number.isFinite(beatScale) && beatScale > 0 ? beatScale : 1;
  const off = Number.isFinite(offsetBeats) ? offsetBeats : 0;
  const out = [];
  for (const [a, b, n, resumed] of segs) {
    // A held note resuming for less than 1/32 beat between two others is an
    // artefact of slightly early or late playing, not a note.
    if (resumed && b - a < tol) continue;
    out.push({
      start_beat: off + (a / ppq) * scale,
      end_beat: off + (b / ppq) * scale,
      midi: n.midi,
      confidence: 1,
      velocity: n.velocity,
    });
  }
  return out;
}

/**
 * How well aligned MIDI notes fit the song (spec: "A MIDI whose length or
 * structure differs from the recording is flagged and stays usable section
 * by section").
 * @param {Array<{start_beat: number, end_beat: number}>} notes midiMelody output
 * @param {{beats: Array, sections?: Array<{label, start_beat, end_beat}>}} song
 * @returns {{lengthRatio: number, flags: string[], messages: string[], midiStartBeat: number|null,
 *   midiEndBeat: number|null, songEndBeat: number, sectionBeats: number,
 *   sections: Array<{index: number, label: string, notes: number, coverage: number}>}}
 *   `flags` are stable codes: 'no-notes', 'ends-early', 'ends-late', 'starts-before-song'.
 *   `coverage` is the share of a section's beats with a note sounding.
 */
export function midiFitReport(notes, song) {
  const songEnd = Math.max(1, (song?.beats?.length ?? 1) - 1);
  const sections = song?.sections?.length ? song.sections : [{ label: 'A', start_beat: 0, end_beat: songEnd }];
  const lens = sections.map((s) => s.end_beat - s.start_beat).filter((x) => x > 0).sort((a, b) => a - b);
  // "One section" is the song's typical section length.
  const sectionBeats = lens.length ? lens[lens.length >> 1] : 32;
  const flags = [], messages = [];
  if (!notes?.length) {
    return { lengthRatio: 0, flags: ['no-notes'], messages: ['The MIDI track has no notes.'], midiStartBeat: null, midiEndBeat: null,
      songEndBeat: songEnd, sectionBeats, sections: sections.map((s, i) => ({ index: i, label: s.label, notes: 0, coverage: 0 })) };
  }
  let first = Infinity, last = -Infinity;
  for (const n of notes) { if (n.start_beat < first) first = n.start_beat; if (n.end_beat > last) last = n.end_beat; }
  const lengthRatio = last / songEnd;
  if (last < songEnd - sectionBeats) {
    flags.push('ends-early');
    messages.push(`The MIDI ends ${(songEnd - last).toFixed(1)} beats before the song (one section is about ${sectionBeats} beats).`);
  } else if (last > songEnd + sectionBeats) {
    flags.push('ends-late');
    messages.push(`The MIDI runs ${(last - songEnd).toFixed(1)} beats past the song (one section is about ${sectionBeats} beats).`);
  }
  if (first < -1e-9) {
    flags.push('starts-before-song');
    messages.push(`The MIDI starts ${(-first).toFixed(2)} beats before the song's first beat.`);
  }
  // Per-section coverage, from a sweep over sorted note spans.
  const spans = notes.map((n) => [n.start_beat, n.end_beat]).sort((a, b) => a[0] - b[0]);
  const report = sections.map((s, i) => {
    let covered = 0, count = 0, reach = s.start_beat;
    for (const [a, b] of spans) {
      if (b <= s.start_beat) continue;
      if (a >= s.end_beat) break;
      if (a >= s.start_beat) count++;
      const lo = Math.max(a, reach), hi = Math.min(b, s.end_beat);
      if (hi > lo) { covered += hi - lo; reach = hi; }
    }
    const len = s.end_beat - s.start_beat;
    return { index: i, label: s.label, notes: count, coverage: len > 0 ? Math.round((covered / len) * 1000) / 1000 : 0 };
  });
  return { lengthRatio: Math.round(lengthRatio * 1000) / 1000, flags, messages, midiStartBeat: first, midiEndBeat: last, songEndBeat: songEnd, sectionBeats, sections: report };
}
