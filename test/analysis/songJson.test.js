import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSongJson, beatsFromResult, exportSections, sectionLabel, baseLabel, tempoCurve } from '../../src/analysis/songJson.js';
import { BeatGrid } from '../../src/core/grid.js';

/** A midio-like result: bars of 4 beats every `barMs` from `firstBarMs`,
 *  a chord on every bar, optional structure. */
function fakeResult({
  firstBarMs = 1300, barMs = 2000, bars = 10, durationMs = null, beatPeriodMs = 500, numerator = 4,
  chords = null, key = { tonic: 5, mode: 'major', confidence: 0.9 }, regions = null, structure = null, melody = [],
  localTempo = [],
} = {}) {
  const barGrid = Array.from({ length: bars }, (_, i) => ({ tick: i * numerator, ms: firstBarMs + i * barMs, numerator, denominator: 4 }));
  const dur = durationMs ?? firstBarMs + bars * barMs - 10;
  const windows = [];
  if (firstBarMs > beatPeriodMs * 1.5) windows.push([0, firstBarMs]);
  barGrid.forEach((b, i) => windows.push([b.ms, i + 1 < bars ? barGrid[i + 1].ms : dur]));
  const roots = chords || windows.map((_, i) => [5, 10, 0, 2][i % 4]);
  return {
    barGrid, durationMs: dur, bpm: 60000 / beatPeriodMs, beatPeriodMs, confidence: 0.8, freeTime: false,
    phaseConfidence: 0.7, downbeatConfidence: 0.6, meterConfidence: 0.5, localTempo,
    harmony: {
      key,
      regions: regions || [{ tMs: 0, endMs: dur, tonic: key.tonic, mode: key.mode, confidence: 0.9 }],
      chords: windows.map(([a, b], i) => (roots[i] === null ? null : { tMs: a, endMs: b, root: roots[i], quality: i % 4 === 3 ? 'minor' : 'major', confidence: 0.8 })).filter(Boolean),
    },
    structure,
    timeline: melody,
  };
}

const META = { audio: 'x.wav', hash: 'abcd', fingerprint: 'fp2_00', sampleRate: 44100, tuningCents: -12.346 };

test('beats: each bar divided by its numerator, pickup extended backward, downbeats flagged', () => {
  const r = fakeResult({ firstBarMs: 1300, barMs: 2000, bars: 3, durationMs: 7200 });
  const b = beatsFromResult(r, 7.2);
  // Pickup at 800 and 300 ms (the first bar's own period, 500 ms), t >= 0 only.
  assert.deepEqual(b.times.slice(0, 3), [0.3, 0.8, 1.3]);
  assert.equal(b.pickup, 2);
  assert.deepEqual(b.barBeat, [2, 6, 10]);
  // The last bar ends at bar.ms + 4 x beatPeriodMs, cut at the end of the audio.
  assert.deepEqual(b.times.slice(10), [5.3, 5.8, 6.3, 6.8]);
  assert.deepEqual(b.downbeat.map((d, i) => (d ? i : -1)).filter((i) => i >= 0), [2, 6, 10]);
  new BeatGrid(b.times.map((t, i) => ({ t, downbeat: b.downbeat[i] })));
});

test('beats follow a drifting bar grid bar by bar', () => {
  const r = fakeResult({ bars: 2, durationMs: 6000 });
  r.barGrid[1].ms = 3340; // the second bar starts 40 ms late
  const b = beatsFromResult(r, 6);
  assert.deepEqual(b.times.slice(2, 6), [1.3, 1.81, 2.32, 2.83]);
});

test('beats: the tail after the last bar continues at the local period with the meter carried on', () => {
  const r = fakeResult({ firstBarMs: 0, barMs: 2000, bars: 2, durationMs: 7000,
    localTempo: [{ tMs: 0, beatPeriodMs: 500, confidence: 0.1 }, { tMs: 3000, beatPeriodMs: 400, confidence: 0.5 }] });
  const b = beatsFromResult(r, 7);
  // bars at 0 and 2000; the last ends at 2000 + 4 x 500 = 4000; then 400 ms beats.
  assert.deepEqual(b.times.slice(8), [4, 4.4, 4.8, 5.2, 5.6, 6, 6.4, 6.8]);
  assert.equal(b.downbeat[8], true);
  assert.equal(b.downbeat[12], true);
  assert.equal(b.downbeat[9], false);
});

test('free time gets an even fallback grid with a downbeat every four', () => {
  const b = beatsFromResult({ barGrid: [], beatPeriodMs: 600, freeTime: true }, 3);
  assert.deepEqual(b.times, [0, 0.6, 1.2, 1.8, 2.4]);
  assert.deepEqual(b.downbeat, [true, false, false, false, true]);
  const c = beatsFromResult({ barGrid: [], beatPeriodMs: 0, freeTime: true }, 1.2);
  assert.deepEqual(c.times, [0, 0.5, 1]);
  // Shorter than a beat: still two beats for BeatGrid.
  assert.equal(beatsFromResult({ barGrid: [], beatPeriodMs: 500 }, 0.1).times.length, 2);
  const song = exportSongJson({ barGrid: [], beatPeriodMs: 600, freeTime: true, bpm: 100, harmony: {} }, { ...META, durationS: 3 });
  assert.equal(song.analysis.free_time, true);
  assert.equal(song.bpm, 100);
  new BeatGrid(song.beats);
});

test('song.json shape: fields, rounding, hash prefix, source', () => {
  const song = exportSongJson(fakeResult(), { ...META, durationS: 21.29 });
  for (const k of ['version', 'audio', 'hash', 'fingerprint', 'sample_rate', 'duration_s', 'bpm', 'beats', 'beats_refined',
    'sections', 'key', 'key_regions', 'melody', 'chords', 'tuning_cents', 'analysis', 'source', 'grid_verified']) assert.ok(k in song, k);
  assert.equal(song.version, 1);
  assert.equal(song.hash, 'sha256:abcd');
  assert.equal(exportSongJson(fakeResult(), { ...META, hash: 'sha256:ff', durationS: 21 }).hash, 'sha256:ff');
  assert.equal(song.tuning_cents, -12.35);
  assert.equal(song.bpm, 120);
  assert.equal(song.beats_refined, false);
  assert.equal(song.grid_verified, false);
  assert.deepEqual(song.source, { engine: 'midio-pixel analysis-v5', commit: 'aa50582', tuning: 'songprint-fable ae99887' });
  assert.deepEqual(Object.keys(song.analysis).slice(0, 4), ['downbeat_confidence', 'phase_confidence', 'meter_confidence', 'structure_confidence']);
  new BeatGrid(song.beats);
  assert.equal(JSON.parse(JSON.stringify(song)).beats.length, song.beats.length);
});

test('chords map by bar index to whole beats and spell with the key', () => {
  const song = exportSongJson(fakeResult(), { ...META, durationS: 21.29 });
  // F major prefers flats: pitch class 10 is Bb, not A#.
  // No pitch evidence given: the vendored confidence in both fields.
  assert.deepEqual(song.key, { tonic: 'F', scale: 'major', confidence: 0.9, mode_confidence: 0.9 });
  const [pick, b1, b2, b3] = song.chords;
  // The pickup window (0..1300 ms, two beats) gets its own chord.
  assert.deepEqual([pick.start_beat, pick.end_beat, pick.root, pick.quality], [0, 2, 'F', 'maj']);
  assert.deepEqual([b1.start_beat, b1.end_beat, b1.root], [2, 6, 'Bb']);
  assert.deepEqual([b2.start_beat, b2.end_beat, b2.root], [6, 10, 'C']);
  assert.deepEqual([b3.root, b3.quality], ['D', 'min']);
  for (const c of song.chords) assert.ok(Number.isInteger(c.start_beat) && Number.isInteger(c.end_beat));
  // The last bar keeps its nominal four beats.
  const last = song.chords.at(-1);
  assert.equal(last.end_beat - last.start_beat, 4);
});

test('chords in a sharp-key region spell with sharps, in a flat region with flats', () => {
  const r = fakeResult({
    key: { tonic: 2, mode: 'minor', confidence: 0.7 },
    chords: [null, 10, 10, 10, 10, 6, 6, 6, 6, 6, 6],
    regions: [{ tMs: 0, endMs: 9300, tonic: 2, mode: 'minor', confidence: 0.9 }, { tMs: 9300, endMs: 21290, tonic: 4, mode: 'major', confidence: 0.4 }],
  });
  const song = exportSongJson(r, { ...META, durationS: 21.29 });
  assert.deepEqual(song.key_regions.map((k) => [k.tonic, k.scale, k.start_beat]), [['D', 'minor', 0], ['E', 'major', 18]]);
  assert.equal(song.chords[0].root, 'Bb'); // D minor: flats
  assert.equal(song.chords.find((c) => c.start_beat >= 18).root, 'F#'); // E major: sharps
  // The key regions tile the analysed bars.
  assert.equal(song.key_regions[0].end_beat, song.key_regions[1].start_beat);
});

test('a bar with no chord has no entry', () => {
  const r = fakeResult({ chords: [5, null, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  const song = exportSongJson(r, { ...META, durationS: 21.29 });
  assert.ok(!song.chords.some((c) => c.start_beat === 2));
  assert.equal(song.chords.length, 10);
});

test('sections: A / B / A′ / C / B′ with repeat_of, tiling beat 0 to the last beat', () => {
  const r = fakeResult({ bars: 10 });
  const ms = (bar) => r.barGrid[bar].ms;
  r.structure = { boundariesMs: [0, ms(2), ms(4), ms(6), ms(8)], labels: [0, 1, 0, 2, 1], confidence: 0.7 };
  const song = exportSongJson(r, { ...META, durationS: 21.29 });
  assert.deepEqual(song.sections.map((s) => s.label), ['A', 'B', 'A′', 'C', 'B′']);
  assert.deepEqual(song.sections.map((s) => s.repeat_of), [null, null, 0, null, 1]);
  assert.deepEqual(song.sections.map((s) => s.start_beat), [0, 10, 18, 26, 34]);
  assert.equal(song.sections.at(-1).end_beat, song.beats.length - 1);
  for (let i = 1; i < song.sections.length; i++) assert.equal(song.sections[i].start_beat, song.sections[i - 1].end_beat);
  assert.equal(song.analysis.structure_confidence, 0.7);
});

test('sections: no structure gives one section A; boundaries that round together merge', () => {
  const song = exportSongJson(fakeResult(), { ...META, durationS: 21.29 });
  assert.deepEqual(song.sections, [{ label: 'A', start_beat: 0, end_beat: song.beats.length - 1, repeat_of: null }]);
  const s = exportSections({ boundariesMs: [0, 1000, 1001, 5000], labels: [0, 1, 2, 0] }, { lastPos: 40, startBeatOf: (ms) => Math.round(ms / 500) });
  assert.deepEqual(s.map((x) => [x.label, x.start_beat, x.end_beat]), [['A', 0, 2], ['B', 2, 10], ['A′', 10, 40]]);
});

test('regression: a boundary on or past the last beat opens no empty final section', () => {
  const at = (ms) => Math.round(ms / 500);
  for (const bounds of [[0, 4000, 9990], [0, 4000, 12000]]) {
    const s = exportSections({ boundariesMs: bounds, labels: [0, 1, 0] }, { lastPos: 20, startBeatOf: at });
    assert.deepEqual(s.map((x) => [x.label, x.start_beat, x.end_beat, x.repeat_of]), [['A', 0, 8, null], ['B', 8, 20, null]]);
  }
});

test('regression: when boundaries round together the later one keeps the span and its label', () => {
  // Boundaries at beats 8 and 8.2 both round to 8; the span 8-16 is the
  // repeat of label 0 (A′), and the section after it is the first B.
  const s = exportSections({ boundariesMs: [0, 4000, 4100, 8000], labels: [0, 1, 0, 1] }, { lastPos: 20, startBeatOf: (ms) => Math.round(ms / 500) });
  assert.deepEqual(s.map((x) => [x.label, x.start_beat, x.end_beat, x.repeat_of]), [['A', 0, 8, null], ['A′', 8, 16, 0], ['B', 16, 20, null]]);
});

test('regression: a duplicate bar in the bar grid gets no beats instead of breaking the grid', () => {
  const bars = [{ ms: 0, numerator: 4 }, { ms: 2000, numerator: 4 }, { ms: 2000, numerator: 4 }, { ms: 4000, numerator: 4 }];
  const b = beatsFromResult({ barGrid: bars, beatPeriodMs: 500 }, 6);
  for (let i = 1; i < b.times.length; i++) assert.ok(b.times[i] > b.times[i - 1], `beat ${i} not after beat ${i - 1}`);
  assert.equal(b.barBeat.length, 4);
  // The zero-length first copy (bar 1) shares its downbeat index with bar 2.
  assert.equal(b.barBeat[1], b.barBeat[2]);
  assert.equal(b.times.length, 12);
});

test('labels: primes, then more primes; letters past Z', () => {
  assert.equal(sectionLabel(0, 0), 'A');
  assert.equal(sectionLabel(0, 1), 'A′');
  assert.equal(sectionLabel(0, 2), 'A″');
  assert.equal(sectionLabel(0, 3), 'A‴');
  assert.equal(sectionLabel(1, 4), 'B⁗');
  assert.equal(sectionLabel(2, 5), 'C′′′′′');
  assert.equal(sectionLabel(26, 0), 'AA');
  assert.equal(baseLabel('A‴'), 'A');
  assert.equal(baseLabel('C′′′′′'), 'C');
});

test('refined beat times replace the analysed ones; bar-derived positions stay put', () => {
  const r = fakeResult();
  const base = beatsFromResult(r, 21.29);
  const refined = base.times.map((t, i) => t + (i % 2 ? 0.012 : -0.009));
  const song = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: refined });
  assert.equal(song.beats_refined, true);
  assert.deepEqual(song.beats.map((b) => b.t), refined.map((t) => Math.round(t * 1e5) / 1e5));
  assert.deepEqual(song.beats.map((b) => b.downbeat), base.downbeat);
  const plain = exportSongJson(r, { ...META, durationS: 21.29 });
  assert.deepEqual(song.chords, plain.chords);
  // A wrong-length or non-increasing list is ignored.
  assert.equal(exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: refined.slice(1) }).beats_refined, false);
  assert.equal(exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: refined.map(() => 1) }).beats_refined, false);
});

test('beats a fitted grid pushes before 0 s or past the end are dropped, positions shift with them', () => {
  const r = fakeResult({ firstBarMs: 1300 });
  const base = beatsFromResult(r, 21.29);
  // Everything 0.35 s earlier: the first pickup beat (0.3 s) falls below zero.
  const moved = base.times.map((t) => t - 0.35);
  const song = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: moved });
  assert.ok(song.beats[0].t >= 0);
  assert.equal(song.beats.length, base.times.length - 1);
  // The first full bar's chord now starts on beat 1, not 2.
  assert.equal(song.chords.find((c) => c.root === 'Bb').start_beat, 1);
  const late = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: base.times.map((t) => t + 0.4) });
  assert.ok(late.beats.at(-1).t < 21.29);
  // Pushed a whole bar late, the last bar's four beats fall past the end:
  // that bar's chord goes, the bar before still covers the last beat.
  const later = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: base.times.map((t) => t + 2) });
  assert.equal(later.beats.length, base.times.length - 4);
  const lastPos = later.beats.length - 1;
  assert.ok(late.chords.some((c) => c.start_beat === lastPos + 1), 'the unshifted export has a chord on that bar');
  assert.ok(later.chords.every((c) => c.start_beat <= lastPos));
  assert.ok(later.chords.some((c) => c.start_beat <= lastPos && c.end_beat > lastPos));
  assert.ok(later.key_regions.every((k) => k.start_beat <= lastPos));

  new BeatGrid(song.beats);
  new BeatGrid(late.beats);
});

test('a first beat the fit moved a hair before 0 s is kept at 0 s, with its downbeat', () => {
  const r = fakeResult({ firstBarMs: 0 });
  const base = beatsFromResult(r, 21.29);
  assert.equal(base.times[0], 0);
  // The drift correction's window offset (-0.0016 beat at 60 BPM was -1.6 ms).
  const moved = base.times.map((t) => t - 0.0016);
  const song = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: moved });
  assert.equal(song.beats.length, base.times.length);
  assert.deepEqual(song.beats[0], { t: 0, downbeat: true });
  assert.equal(song.beats[1].t, Math.round((base.times[1] - 0.0016) * 1e5) / 1e5);
  // Past the refinement radius it is still dropped.
  const far = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: base.times.map((t) => t - 0.04) });
  assert.equal(far.beats.length, base.times.length - 1);
});

test('melody: Role.MELODY events become notes in beats on the final grid', () => {
  const melody = [
    { tMs: 1300, durMs: 500, pitch: 65, role: 'MELODY', pitchConfidence: 0.81234 },
    { tMs: 2050, durMs: 250, pitch: 67, role: 'MELODY', pitchConfidence: 0.2 },
    { tMs: 2000, durMs: 90, pitch: 36, role: 'RHYTHM', pitchConfidence: 0 },
    { tMs: 2000, durMs: 900, pitch: 41, role: 'BASS', pitchConfidence: 0.9 },
  ];
  const song = exportSongJson(fakeResult({ melody }), { ...META, durationS: 21.29 });
  assert.deepEqual(song.melody, [
    { start_beat: 2, end_beat: 3, midi: 65, confidence: 0.812 },
    { start_beat: 3.5, end_beat: 4, midi: 67, confidence: 0.2 },
  ]);
});

test('melody correction: one line, a note ends where the next starts, no slivers, nothing before beat 0', () => {
  // 120 BPM from 1.3 s (beat 2 at 1300 ms; 500 ms a beat). midio-style
  // sustains: every note held for 1.6 s, so they overlap several deep.
  const ev = (tMs, pitch, c = 0.8, durMs = 1600) => ({ tMs, durMs, pitch, role: 'MELODY', pitchConfidence: c });
  const melody = [
    ev(200, 60),          // starts before beat 0 (beat 0 is at 300 ms)
    ev(1300, 62), ev(1300, 74, 0.5), ev(1310, 65, 0.9), // one onset, three notes: the most confident wins
    ev(1800, 67),
    ev(1815, 55, 0.3, 10), // a 10 ms blip: shorter than 1/16 beat
    ev(2300, 69), ev(2310, 71), // 10 ms apart: one onset, equal confidence, the higher wins
    ev(2800, 72, 0.8, 200),
  ];
  const song = exportSongJson(fakeResult({ melody }), { ...META, durationS: 21.29 });
  const m = song.melody;
  assert.deepEqual(m.map((n) => [n.start_beat, n.end_beat, n.midi]), [
    [0, 2, 60], [2, 3, 65], [3, 4, 67], [4, 5, 71], [5, 5.4, 72],
  ]);
  for (let i = 1; i < m.length; i++) assert.ok(m[i].start_beat >= m[i - 1].end_beat, `note ${i} overlaps`);
  for (const n of m) assert.ok(n.end_beat - n.start_beat >= 1 / 16 && n.start_beat >= 0);
});

test('regression: key regions end with the chords, not at a bar that fell past the audio', () => {
  const r = fakeResult({ firstBarMs: 1300 });
  const base = beatsFromResult(r, 21.29);
  // Pushed a whole bar late: the last bar's beats fall past the end.
  const later = exportSongJson(r, { ...META, durationS: 21.29, refinedBeatTimes: base.times.map((t) => t + 2) });
  const lastPos = later.beats.length - 1;
  const chordEnd = Math.max(...later.chords.map((c) => c.end_beat));
  assert.ok(later.key_regions.every((k) => k.end_beat <= chordEnd), JSON.stringify(later.key_regions));
  // The last beat is still inside a region.
  assert.ok(later.key_regions.some((k) => k.start_beat <= lastPos && lastPos < k.end_beat));
  // Unshifted, the region ends at the last chord's end too.
  const song = exportSongJson(r, { ...META, durationS: 21.29 });
  assert.equal(song.key_regions.at(-1).end_beat, song.chords.at(-1).end_beat);
});

test('regression (acceptance verify-M1 chordgap): a chord that spans two bars fills both bars', () => {
  // Harmony holds the chord of bar 1 for two bars (tMs bar 1 .. endMs bar 3): no chord starts at bar 2.
  const r = fakeResult();
  const chords = r.harmony.chords;
  const i1 = chords.findIndex((c) => c.tMs === 3300);
  chords[i1].endMs = 7300;
  chords.splice(i1 + 1, 1); // the chord that started at 5300
  const song = exportSongJson(r, { ...META, durationS: 21.29 });
  const at = (b) => song.chords.find((c) => c.start_beat <= b && b < c.end_beat);
  assert.equal(at(6)?.root, 'C', 'bar 1 (beats 6-10)');
  assert.equal(at(10)?.root, 'C', 'bar 2 (beats 10-14) is still the held chord');
  assert.equal(at(10)?.quality, 'maj');
  assert.equal(at(14)?.root, 'F', 'bar 3 has its own chord');
  // Chords tile every bar with no gap.
  for (let k = 1; k < song.chords.length; k++) assert.equal(song.chords[k].start_beat, song.chords[k - 1].end_beat);
  // A chord ending at its own bar's end is not carried: a missing chord still leaves a gap.
  const g = exportSongJson(fakeResult({ chords: [5, null, 0, 0, 0, 0, 0, 0, 0, 0, 0] }), { ...META, durationS: 21.29 });
  assert.ok(!g.chords.some((c) => c.start_beat === 2));
});

test('tempo_curve: one { beat, bpm } per bar, following a drifting grid (spec: tempo drift curve)', () => {
  const song = exportSongJson(fakeResult(), { ...META, durationS: 21.29 });
  assert.ok(Array.isArray(song.tempo_curve));
  assert.equal(song.version, 1, 'no version bump');
  const downs = song.beats.map((b, i) => (b.downbeat ? i : -1)).filter((i) => i >= 0);
  const starts = downs[0] > 0 ? [0, ...downs] : downs;
  assert.deepEqual(song.tempo_curve.map((c) => c.beat), starts);
  for (const c of song.tempo_curve) assert.ok(Math.abs(c.bpm - 120) < 0.01, `${c.beat}: ${c.bpm}`);
  // Drift: bars that speed up read faster.
  const beats = [];
  let t = 0;
  for (let i = 0; i < 17; i++) { beats.push({ t, downbeat: i % 4 === 0 }); t += 0.5 - i * 0.01; }
  const curve = tempoCurve(beats);
  assert.deepEqual(curve.map((c) => c.beat), [0, 4, 8, 12, 16]);
  for (let k = 1; k < 4; k++) assert.ok(curve[k].bpm > curve[k - 1].bpm, 'accelerating');
  assert.equal(curve[0].bpm, Math.round((60 * 4 / (beats[4].t - beats[0].t)) * 100) / 100);
  // A lone last downbeat carries the previous bar's tempo; too few beats gives none.
  assert.equal(curve[4].bpm, curve[3].bpm);
  assert.deepEqual(tempoCurve([{ t: 0, downbeat: true }]), []);
});

test('regression (acceptance verify-M1 chordgap): a no-chord bar between two bars of one chord is that chord, held', () => {
  // Hyrule Castle: Dm, (no chord: the held Dm decays below Harmony's threshold), Dm.
  const song = exportSongJson(fakeResult({ chords: [5, 10, 0, 2, 2, null, 2, null, null, null, 9] }), { ...META, durationS: 21.29 });
  const at = (b) => song.chords.find((c) => c.start_beat <= b && b < c.end_beat);
  // Windows: pickup 0-2, then a bar every 4 beats from beat 2. D maj at 14-18 and 22-26; 18-22 is bridged.
  assert.equal(at(14)?.root, 'D');
  assert.equal(at(18)?.root, 'D');
  assert.equal(at(18)?.quality, 'maj');
  assert.equal(at(18).confidence, 0.4, 'half the weaker neighbour');
  assert.equal(at(22)?.root, 'D');
  // A gap longer than MAX_BRIDGE_BARS (26-38) stays a gap.
  assert.equal(at(26), undefined);
  assert.equal(at(34), undefined);
  // A gap between different chords stays a gap.
  const diff = exportSongJson(fakeResult({ chords: [5, 10, 0, 2, 2, null, 7, 0, 0, 0, 0] }), { ...META, durationS: 21.29 });
  assert.ok(!diff.chords.some((c) => c.start_beat === 18));
});
