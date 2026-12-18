// Setup screen song edits (defects: key, key regions and section labels not
// editable; a 0%-confidence headline key that hides the tie; no Fill or
// Manual offset defaults). The pure helpers Setup writes through
// state.setSongField / state.setDefaults, plus AppState round trips.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keyHeadline, editedKey, editedRegions, relabelSection, moveSectionStart,
  parseFillPct, parseOffsetField, tonicOptions, TONIC_NAMES,
  defaultOffsetHonoured, showDefaultOffset, GRID_SPAN_FIELDS,
} from '../../src/ui/screens/setup.js';
import { AppState } from '../../src/ui/state.js';
import { createProject, effectiveSettings } from '../../src/core/project.js';
import { PitchContext } from '../../src/core/pitchTarget.js';

const HYRULE_KEY = { tonic: 'D', scale: 'major', confidence: 0, mode_confidence: 0 };
const HYRULE_REGIONS = [
  { start_beat: 0, end_beat: 103, tonic: 'D', scale: 'minor', confidence: 0.977, mode_confidence: 0.983 },
  { start_beat: 103, end_beat: 323, tonic: 'D', scale: 'major', confidence: 0, mode_confidence: 0 },
];

test('a 0%-confidence key reads as a tie with the parallel mode and points to the key regions', () => {
  const k = keyHeadline(HYRULE_KEY, HYRULE_REGIONS, 322);
  assert.equal(k.value, 'D major');
  assert.equal(k.tie, true);
  assert.equal(k.chip, '0%: a tie with D minor');
  assert.equal(k.chipClass, '.warn');
  assert.equal(k.regionsCover, true);
  assert.match(k.note, /key regions/i);
});

test('a confident key shows its confidence; partial regions say where the song key applies', () => {
  const k = keyHeadline({ tonic: 'A', scale: 'minor', confidence: 0.8, mode_confidence: 0.9 }, [{ start_beat: 10, end_beat: 40, tonic: 'C', scale: 'major' }], 100);
  assert.equal(k.tie, false);
  assert.equal(k.chip, '80% confidence');
  assert.equal(k.regionsCover, false);
  assert.match(k.note, /elsewhere/);
  const none = keyHeadline({ tonic: 'A', scale: 'minor' }, [], 100);
  assert.equal(none.chip, null);
  assert.equal(none.note, 'confidence unknown');
});

test('a 0% key with a confident mode is tied with another key, not the parallel mode', () => {
  const k = keyHeadline({ tonic: 'G', scale: 'major', confidence: 0, mode_confidence: 0.9 }, [], 100);
  assert.equal(k.tie, true);
  assert.equal(k.chip, '0%: tied with another key');
});

test('editing the key marks it edited, keeps the analysis reading once, and the tie chip goes', () => {
  assert.equal(editedKey(HYRULE_KEY, 'D', 'major'), null, 'unchanged key is no edit');
  const k1 = editedKey(HYRULE_KEY, 'D', 'minor');
  assert.deepEqual(k1, { tonic: 'D', scale: 'minor', edited: true, analysed: { tonic: 'D', scale: 'major', confidence: 0, mode_confidence: 0 } });
  const k2 = editedKey(k1, 'F', 'major');
  assert.deepEqual(k2.analysed, k1.analysed, 'second edit keeps the first analysis reading');
  const head = keyHeadline(k1, HYRULE_REGIONS, 322);
  assert.equal(head.tie, false);
  assert.equal(head.chip, 'set by you');
  assert.equal(head.value, 'D minor');
});

test('editing one key region returns a new array with only that region re-keyed', () => {
  const next = editedRegions(HYRULE_REGIONS, 1, 'D', 'minor');
  assert.notEqual(next, HYRULE_REGIONS);
  assert.equal(next[0], HYRULE_REGIONS[0]);
  assert.deepEqual({ ...next[1], analysed: undefined }, { start_beat: 103, end_beat: 323, tonic: 'D', scale: 'minor', edited: true, analysed: undefined });
  assert.equal(HYRULE_REGIONS[1].scale, 'major', 'input untouched');
  assert.equal(editedRegions(HYRULE_REGIONS, 1, 'D', 'major'), null);
  assert.equal(editedRegions(HYRULE_REGIONS, 5, 'D', 'minor'), null);
  assert.equal(editedRegions(HYRULE_REGIONS, 0, 'H', 'minor'), null);
  assert.equal(editedRegions(HYRULE_REGIONS, 0, 'D', 'lydian'), null);
});

test('a region edit reaches Key-snap: PitchContext.keyAt reads the edited region', () => {
  const song = { beats: [], key: HYRULE_KEY, key_regions: editedRegions(HYRULE_REGIONS, 1, 'F', 'minor'), chords: [], tuning_cents: 0 };
  const ctx = new PitchContext({ song, project: createProject() });
  assert.deepEqual(ctx.keyAt(200), { tonicPc: 5, scale: 'minor' });
  assert.deepEqual(ctx.keyAt(10), { tonicPc: 2, scale: 'minor' });
});

test('section labels: trimmed, never empty, new array of new objects', () => {
  const secs = [{ label: 'A', start_beat: 0, end_beat: 16 }, { label: 'B', start_beat: 16, end_beat: 32, repeat_of: null }];
  const next = relabelSection(secs, 1, '  Chorus ');
  assert.deepEqual(next[1], { label: 'Chorus', start_beat: 16, end_beat: 32, repeat_of: null });
  assert.notEqual(next[1], secs[1]);
  assert.equal(next[0], secs[0]);
  assert.equal(relabelSection(secs, 1, '   '), null);
  assert.equal(relabelSection(secs, 1, 'B'), null);
  assert.equal(relabelSection(secs, 3, 'X'), null);
});

test('moving a section start moves the previous end with it and keeps both at least a beat long', () => {
  const secs = [{ label: 'A', start_beat: 0, end_beat: 16 }, { label: 'B', start_beat: 16, end_beat: 32 }];
  assert.deepEqual(moveSectionStart(secs, 1, 12), [{ label: 'A', start_beat: 0, end_beat: 12 }, { label: 'B', start_beat: 12, end_beat: 32 }]);
  assert.equal(moveSectionStart(secs, 0, 4), null, 'the first section starts with the song');
  assert.equal(moveSectionStart(secs, 1, 0), null);
  assert.equal(moveSectionStart(secs, 1, 32), null);
  assert.equal(moveSectionStart(secs, 1, 16), null);
});

test('fill and offset field parsing', () => {
  assert.equal(parseFillPct('50'), 0.5);
  assert.equal(parseFillPct('100 %'), 1);
  assert.equal(parseFillPct('4'), null);
  assert.equal(parseFillPct('401'), null);
  assert.equal(parseFillPct(''), null);
  assert.equal(parseOffsetField('5', -48, 48), 5);
  assert.equal(parseOffsetField('-60', -48, 48), -48);
  assert.equal(parseOffsetField('12.6', -100, 100), 13);
  assert.equal(parseOffsetField('', -100, 100), null);
  assert.equal(parseOffsetField('x', -100, 100), null);
});

test('tonic options keep the song spelling in its pitch class', () => {
  assert.deepEqual(tonicOptions('D'), TONIC_NAMES);
  assert.equal(tonicOptions('Db')[1], 'Db');
  assert.equal(tonicOptions('C#')[1], 'C#');
  assert.equal(tonicOptions('')[1], 'C#');
});

function open() {
  const beats = Array.from({ length: 65 }, (_, i) => ({ t: i * 0.5, downbeat: i % 4 === 0 }));
  const song = {
    title: 'Mini', audio: 'mini.wav', sample_rate: 44100, duration_s: 32.5, bpm: 120, beats,
    sections: [{ label: 'A', start_beat: 0, end_beat: 32 }, { label: 'B', start_beat: 32, end_beat: 64 }],
    chords: [], melody: [], key: { ...HYRULE_KEY }, key_regions: HYRULE_REGIONS.map((r) => ({ ...r })), grid_verified: false,
  };
  const buf = { numberOfChannels: 1, length: 16, sampleRate: 44100, duration: 16 / 44100, getChannelData: () => new Float32Array(16) };
  const state = new AppState();
  state.journalStorage = null;
  state.load({ folder: { id: 'p', name: 'P' }, files: {}, song, clips: [], project: createProject(), songBuffer: buf });
  return state;
}

test('Setup song edits go through setSongField: song event, dirty, loop sees new sections', () => {
  const state = open();
  const seen = [];
  state.subscribe('song', (d) => seen.push(d.reason));
  state.setSongField('key', editedKey(state.song.key, 'D', 'minor'));
  state.setSongField('sections', relabelSection(state.song.sections, 1, 'Chorus'));
  assert.deepEqual(seen, ['key', 'sections']);
  assert.equal(state.song.key.scale, 'minor');
  assert.equal(state.song.sections[1].label, 'Chorus');
  assert.equal(state.dirty, true);
  assert.equal(state.loop.sections?.[1]?.label ?? state.song.sections[1].label, 'Chorus');
  clearTimeout(state._saveTimer);
});

test('project defaults from Setup reach effectiveSettings: fill and formant_preserve', () => {
  const state = open();
  state.setDefaults({ fill: 0.5, formant_preserve: false });
  const s = effectiveSettings(state.project, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  assert.equal(s.fill, 0.5);
  assert.equal(s.formant_preserve, false);
  clearTimeout(state._saveTimer);
});

test('a Manual default offset is stored on project.defaults', () => {
  const state = open();
  state.setDefaults({ pitch_mode: 'manual', semitones: 5, cents: -20 });
  assert.deepEqual([state.project.defaults.semitones, state.project.defaults.cents], [5, -20]);
  clearTimeout(state._saveTimer);
});

// Needs src/core/project.js effectiveSettings to read defaults.semitones/cents
// (contract issue raised by the setup track). Skipped until that lands, so it
// documents the expected behaviour without failing this track's run.
test('a Manual default offset reaches effectiveSettings (core change pending)', { skip: effectiveSettings({ defaults: { semitones: 1 } }, {}).semitones !== 1 && 'needs project.js effectiveSettings to read defaults.semitones/cents' }, () => {
  const s = effectiveSettings({ defaults: { pitch_mode: 'manual', semitones: 5, cents: -20 } }, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' });
  assert.deepEqual([s.semitones, s.cents], [5, -20]);
  const o = effectiveSettings({ defaults: { semitones: 5 } }, { override: { semitones: 2 } });
  assert.equal(o.semitones, 2, 'a placement override wins');
});

// Review finding: Setup offered a default Manual offset that renders ignored
// (effectiveSettings read only placement overrides). The field is now shown
// only when renders actually honour defaults.semitones/cents.
const ignoresDefaults = (project, event) => ({ semitones: event?.override?.semitones ?? 0, cents: event?.override?.cents ?? 0 });
const readsDefaults = (project, event) => ({ semitones: event?.override?.semitones ?? project.defaults?.semitones ?? 0, cents: event?.override?.cents ?? project.defaults?.cents ?? 0 });

test('the default offset field is hidden while renders ignore defaults.semitones/cents', () => {
  assert.equal(defaultOffsetHonoured(ignoresDefaults), false);
  assert.equal(showDefaultOffset({ pitch_mode: 'manual' }, ignoresDefaults), false);
  assert.equal(defaultOffsetHonoured(() => { throw new Error('boom'); }), false);
});

test('the default offset field shows for Manual once renders read the defaults', () => {
  assert.equal(defaultOffsetHonoured(readsDefaults), true);
  assert.equal(showDefaultOffset({ pitch_mode: 'manual' }, readsDefaults), true);
  assert.equal(showDefaultOffset({ pitch_mode: 'chord' }, readsDefaults), false);
});

test('with the real core, the field shows exactly when a Manual default offset reaches the render settings', () => {
  const ev = { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' };
  const s = effectiveSettings({ defaults: { pitch_mode: 'manual', semitones: 5, cents: -20 } }, ev);
  const reaches = s.semitones === 5 && s.cents === -20;
  assert.equal(showDefaultOffset({ pitch_mode: 'manual' }), reaches);
});

test('Setup invalidates the grid undo for every field the grid undo restores', () => {
  // grid.js undo entries snapshot sections, chords and key_regions (spansBefore).
  assert.deepEqual([...GRID_SPAN_FIELDS].sort(), ['chords', 'key_regions', 'sections']);
});
