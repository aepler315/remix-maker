import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_VERSION, PITCH_MODES, LENGTH_MODES, defaultSettings, createProject, normalizeEvent, normalizeEvents,
  findEvent, putEvent, removeEvent, eventsInVoice, voicesInUse, clipIdOf, effectiveSettings, validateProject,
  serializeProject, parseProject,
} from '../../src/core/project.js';
import { canonicalPos } from '../../src/core/grid.js';

// The spec's project.json example, verbatim.
const SPEC_PROJECT = `{
  "version": 1,
  "defaults": {"pitch_mode": "chord", "length_mode": "stretch", "fill": 1.0,
               "formant_preserve": true, "step": 1.0},
  "melody": {"source": "midi", "file": "hyrule_castle.mid", "track": 2,
             "offset_beats": -2.0, "beat_scale": 0.5, "chord_pick": "highest"},
  "events": [
    {"type": "place", "voice": 1, "pos": 0.0, "syllable": "c1s1"},
    {"type": "place", "voice": 1, "pos": 1.0, "syllable": "c1s2"},
    {"type": "place", "voice": 2, "pos": 1.75, "syllable": "c1s8",
     "override": {"length_mode": "overlap", "pitch_mode": "manual", "semitones": 5}},
    {"type": "rest", "voice": 1, "pos": 4.0, "hard": false}
  ],
  "mix": {"bed": "song", "song_gain_db": 0, "vocal_gain_db": 0, "duck_db": 3}
}`;

const place = (voice, pos, syllable = 'c1s1', extra = {}) => ({ type: 'place', voice, pos, syllable, ...extra });
const rest = (voice, pos, hard = false) => ({ type: 'rest', voice, pos, hard });

test('createProject: spec defaults and a home voice per clip', () => {
  const p = createProject({ clipFiles: ['clip_c1.json', 'clip_c2.json'], clipIds: ['c1', 'c2'] });
  assert.equal(p.version, PROJECT_VERSION);
  assert.equal(p.song, 'song.json');
  assert.deepEqual(p.clips, ['clip_c1.json', 'clip_c2.json']);
  assert.deepEqual(p.defaults, { pitch_mode: 'chord', length_mode: 'stretch', fill: 1, formant_preserve: true, step: 1 });
  assert.deepEqual(p.events, []);
  assert.deepEqual(p.mix, { bed: 'song', bed_file: null, song_gain_db: 0, vocal_gain_db: 0, duck_db: 3 });
  assert.equal(p.melody.confidence_threshold, 0.35);
  assert.deepEqual(p.session, {
    cursor: 0, pointers: { c1: 0, c2: 0 }, active_clip: 'c1', active_voice: 1,
    step: 1, triplet: false, clip_voices: { c1: 1, c2: 2 },
  });
  const empty = createProject();
  assert.equal(empty.session.active_clip, null);
  assert.deepEqual(defaultSettings(), p.defaults);
  assert.notEqual(defaultSettings(), defaultSettings(), 'a fresh object each call');
});

test('mode lists match the architecture', () => {
  assert.deepEqual([...PITCH_MODES], ['chord', 'keysnap', 'melody', 'manual', 'natural']);
  assert.deepEqual([...LENGTH_MODES], ['stretch', 'overlap']);
});

test('normalizeEvent canonicalizes and copies', () => {
  const o = { length_mode: 'overlap' };
  const e = normalizeEvent({ type: 'place', voice: '2', pos: 1 / 3 + 1 / 3 + 1 / 3, syllable: 'c1s3', override: o, junk: 1 });
  assert.deepEqual(e, { type: 'place', voice: 2, pos: 1, syllable: 'c1s3', override: { length_mode: 'overlap' } });
  assert.notEqual(e.override, o);
  assert.deepEqual(normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'x', override: {} }), { type: 'place', voice: 1, pos: 0, syllable: 'x' });
  assert.deepEqual(normalizeEvent({ type: 'rest', voice: 3, pos: 2 }), { type: 'rest', voice: 3, pos: 2, hard: false });
  assert.equal(normalizeEvent({ type: 'rest', voice: 0, pos: 2 }).voice, 1, 'voices are at least 1');
});

test('normalizeEvents sorts by (pos, voice) and keeps the later duplicate', () => {
  const out = normalizeEvents([
    place(2, 1, 'a'), place(1, 1, 'b'), rest(1, 0.5), place(1, 1.0000000001, 'c'), place(1, 0, 'd'),
  ]);
  assert.deepEqual(out.map((e) => `${e.voice}@${e.pos}:${e.syllable ?? 'rest'}`), ['1@0:d', '1@0.5:rest', '1@1:c', '2@1:a']);
  assert.deepEqual(normalizeEvents(null), []);
});

test('putEvent inserts in order and replaces at the same voice and position', () => {
  const p = createProject();
  for (const e of [place(1, 2), place(1, 0), place(2, 1), place(1, 1), rest(2, 0.5)]) {
    assert.equal(putEvent(p, e).replaced, null);
  }
  assert.deepEqual(p.events.map((e) => [e.pos, e.voice]), [[0, 1], [0.5, 2], [1, 1], [1, 2], [2, 1]]);
  const r = putEvent(p, place(1, 1 + 4e-7, 'c1s9'));
  assert.deepEqual(r.replaced, place(1, 1));
  assert.equal(r.event.syllable, 'c1s9');
  assert.equal(r.event.pos, canonicalPos(1 + 4e-7));
  assert.equal(p.events.length, 5);
  assert.equal(findEvent(p, 1, 1).syllable, 'c1s9');
  // A rest replaces a placement too: one event per voice and position.
  assert.equal(putEvent(p, rest(1, 2, true)).replaced.type, 'place');
  assert.ok(validateProject(p).ok);
  assert.deepEqual(validateProject(p).warnings, []);
});

test('findEvent and removeEvent', () => {
  const p = createProject();
  putEvent(p, place(1, 1.75));
  putEvent(p, place(2, 1.75));
  assert.equal(findEvent(p, 2, 1.75).voice, 2);
  assert.equal(findEvent(p, 2, 1.7500005).voice, 2, 'within POS_EPSILON');
  assert.equal(findEvent(p, 3, 1.75), null);
  assert.equal(findEvent(p, 1, 1.76), null);
  assert.deepEqual(removeEvent(p, 1, 1.75), place(1, 1.75));
  assert.equal(removeEvent(p, 1, 1.75), null);
  assert.equal(p.events.length, 1);
});

test('findEvent stays correct on a large event list', () => {
  const p = createProject();
  for (let i = 0; i < 2000; i++) putEvent(p, place(1 + (i % 3), Math.floor(i / 3) * 0.25, `c1s${1 + (i % 8)}`));
  assert.equal(p.events.length, 2000);
  for (let i = 0; i < 2000; i += 37) {
    const e = findEvent(p, 1 + (i % 3), Math.floor(i / 3) * 0.25);
    assert.equal(e.syllable, `c1s${1 + (i % 8)}`);
  }
  assert.deepEqual(validateProject(p).warnings, []);
});

test('eventsInVoice and voicesInUse', () => {
  const p = parseProject(SPEC_PROJECT);
  assert.deepEqual(eventsInVoice(p, 1).map((e) => e.pos), [0, 1, 4]);
  assert.deepEqual(eventsInVoice(p, 2).map((e) => e.pos), [1.75]);
  assert.deepEqual(eventsInVoice(p, 9), []);
  assert.deepEqual(voicesInUse(p), [1, 2]);
  assert.deepEqual(voicesInUse(createProject()), []);
});

test('clipIdOf', () => {
  assert.equal(clipIdOf('c1s8'), 'c1');
  assert.equal(clipIdOf('c12s104'), 'c12');
  assert.equal(clipIdOf('voxs3s2'), 'voxs3');
  assert.equal(clipIdOf('c1'), null);
  assert.equal(clipIdOf(null), null);
});

test('effectiveSettings merges the override over the defaults', () => {
  const p = parseProject(SPEC_PROJECT);
  assert.deepEqual(effectiveSettings(p, p.events[0]), {
    pitch_mode: 'chord', length_mode: 'stretch', fill: 1, formant_preserve: true, semitones: 0, cents: 0,
  });
  assert.deepEqual(effectiveSettings(p, p.events.find((e) => e.voice === 2)), {
    pitch_mode: 'manual', length_mode: 'overlap', fill: 1, formant_preserve: true, semitones: 5, cents: 0,
  });
  assert.deepEqual(effectiveSettings({ defaults: { fill: 0.5 } }, null).fill, 0.5);
  assert.equal(effectiveSettings({}, { override: { formant_preserve: false } }).formant_preserve, false);
});

test('the spec example project validates and migrates missing fields', () => {
  const raw = JSON.parse(SPEC_PROJECT);
  const v = validateProject(raw);
  assert.equal(v.ok, true);
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, []);
  const p = parseProject(SPEC_PROJECT);
  assert.equal(p.song, 'song.json');
  assert.equal(p.mix.bed_file, null);
  assert.equal(p.melody.confidence_threshold, 0.35);
  assert.equal(p.melody.track, 2, 'present fields win');
  assert.equal(p.session.cursor, 0);
  assert.equal(p.session.active_voice, 1);
  assert.equal(p.events.length, 4);
  // In the example, the voice-1 syllable at 1.0 sounds until the rest at 4.0 in its own voice.
  const v1 = eventsInVoice(p, 1);
  assert.deepEqual([v1[1].pos, v1[2].type, v1[2].pos], [1, 'rest', 4]);
});

test('validateProject reports errors and warnings without blocking', () => {
  const bad = validateProject({
    version: 2,
    defaults: { pitch_mode: 'shout', length_mode: 'squash' },
    events: [
      { type: 'note', voice: 1, pos: 0 },
      { type: 'place', voice: 1.5, pos: 'x' },
      { type: 'place', voice: 1, pos: 2, syllable: 'a', override: { pitch_mode: 'nope', length_mode: 'nah' } },
      { type: 'rest', voice: 1, pos: 2 },
      { type: 'rest', voice: 1, pos: 1 },
    ],
  });
  assert.equal(bad.ok, false);
  for (const needle of ['unknown pitch_mode shout', 'unknown length_mode squash', 'unknown type note', 'pos is not a number',
    'voice must be an integer', 'place without syllable', 'unknown pitch_mode nope', 'unknown length_mode nah']) {
    assert.ok(bad.errors.some((e) => e.includes(needle)), needle);
  }
  assert.ok(bad.warnings.some((w) => w.includes('version 2')));
  assert.ok(bad.warnings.some((w) => w.includes('duplicate voice 1 at 2')));
  assert.ok(bad.warnings.some((w) => w.includes('not sorted')));
  assert.deepEqual(validateProject(null), { ok: false, errors: ['not an object'], warnings: [] });
  assert.ok(validateProject({ version: 1 }).errors.includes('events is not an array'));
});

test('serializeProject is 2-space JSON with normalized events, and parseProject reads it back', () => {
  const p = createProject({ clipFiles: ['clip_c1.json'], clipIds: ['c1'] });
  p.events.push(place(2, 1.75, 'c1s8', { override: { length_mode: 'overlap' } }), place(1, 0), rest(1, 1 / 3));
  const text = serializeProject(p);
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "version": 1,'));
  const back = parseProject(text);
  assert.deepEqual(back.events.map((e) => [e.pos, e.voice]), [[0, 1], [0.333333333, 1], [1.75, 2]]);
  assert.deepEqual(back.session, p.session);
  assert.equal(serializeProject(back), text, 'stable round trip');
  assert.deepEqual(p.events.map((e) => e.pos), [1.75, 0, 1 / 3], 'serializing does not reorder the live project');
  assert.deepEqual(parseProject(JSON.parse(text)), back, 'accepts an already-parsed object');
});

// ---- Defects found in project.js (not edited here; reported upstream) ----

const BUG_VALIDATE_SHAPE = 'project.js validateProject throws a TypeError when events is a non-array object or string '
  + '(`(json.events || []).entries` is not a function), and on a null event (`e.type` of null), instead of returning { ok: false }';

test('validateProject survives a malformed events field', { skip: BUG_VALIDATE_SHAPE }, () => {
  for (const events of [{}, 'x', 7, [null], [42]]) {
    const r = validateProject({ version: 1, events });
    assert.equal(r.ok, false, JSON.stringify(events));
  }
});

test('the malformed-events defect is still present (remove the skip above when this fails)', () => {
  assert.throws(() => validateProject({ version: 1, events: {} }), TypeError);
  assert.throws(() => validateProject({ version: 1, events: [null] }), TypeError);
});

const BUG_NEAR_DUPLICATE = 'project.js validateProject keys duplicates on canonicalPos (1e-9), so two events of one voice '
  + 'within POS_EPSILON (1e-6) of each other, which findEvent/putEvent treat as one position, pass without a warning';

test('validateProject warns about events within POS_EPSILON of each other', { skip: BUG_NEAR_DUPLICATE }, () => {
  const r = validateProject({ version: 1, events: [place(1, 1), place(1, 1.0000004)] });
  assert.ok(r.warnings.some((w) => w.includes('duplicate')));
});

test('normalizeEvent does not invent a syllable for a place without one', { todo: 'project.js normalizeEvent: String(undefined) — a place event without a syllable gains syllable "undefined" instead of being flagged' }, () => {
  assert.notEqual(normalizeEvent({ type: 'place', voice: 1, pos: 0 }).syllable, 'undefined');
});

const BUG_NAN_POS = 'project.js normalizeEvent turns a non-numeric pos into NaN and putEvent/normalizeEvents accept it; '
  + 'a NaN breaks the sort comparator and the binary searches, so later inserts land out of order and findEvent misses '
  + 'events that exist. parseProject reaches this from a hand-edited project.json ("pos": "x") and never validates. '
  + '(loop.js drops such events itself: PlacementLoop.repairs, applyEdit.)';

test('putEvent refuses a non-finite position', { skip: BUG_NAN_POS }, () => {
  const p = createProject();
  putEvent(p, place(1, 2));
  assert.throws(() => putEvent(p, place(1, NaN)));
  putEvent(p, place(1, 1));
  assert.deepEqual(p.events.map((e) => e.pos), [1, 2]);
  assert.equal(findEvent(p, 1, 1).pos, 1);
});

test('parseProject drops or reports an event without a numeric position', { skip: BUG_NAN_POS }, () => {
  const p = parseProject({ version: 1, events: [place(1, 'x'), place(1, 1)] });
  assert.ok(p.events.every((e) => Number.isFinite(e.pos)));
});

test('the NaN-position defect is still present (remove the skips above when this fails)', () => {
  const p = createProject();
  putEvent(p, place(1, 2));
  putEvent(p, place(1, NaN));
  putEvent(p, place(1, 1));
  assert.deepEqual(p.events.map((e) => e.pos), [2, NaN, 1], 'out of order after a NaN insert');
  assert.equal(findEvent(p, 1, 1), null, 'an event at pos 1 exists but is not found');
  assert.ok(Number.isNaN(parseProject({ version: 1, events: [place(1, 'x')] }).events[0].pos));
});

const BUG_VOICE_COERCE = 'project.js normalizeEvent coerces voice 0, -2 or a non-number to voice 1 (Math.max(1, …)), where '
  + 'it can collide with and replace a real voice-1 event, instead of rejecting it';

test('normalizeEvents rejects voices below 1 instead of moving them to voice 1', { skip: BUG_VOICE_COERCE }, () => {
  const out = normalizeEvents([place(1, 0, 'real'), place(0, 0, 'bad')]);
  assert.deepEqual(out.map((e) => e.syllable), ['real']);
});

test('the voice-coercion defect is still present (remove the skip above when this fails)', () => {
  assert.deepEqual([0, -2, 'x'].map((v) => normalizeEvent(place(v, 0)).voice), [1, 1, 1]);
  assert.deepEqual(normalizeEvents([place(1, 0, 'real'), place(0, 0, 'bad')]).map((e) => e.syllable), ['bad'],
    'voice 0 replaces the real voice-1 event');
});

const BUG_PARSE_SHAPE = 'project.js parseProject throws a TypeError when events is not an array '
  + '(`(events || []).map` is not a function) instead of treating it as [] with a warning';

test('parseProject survives a non-array events field', { skip: BUG_PARSE_SHAPE }, () => {
  for (const events of [{}, 'x', 7]) assert.deepEqual(parseProject({ version: 1, events }).events, []);
});

test('the parseProject shape defect is still present (remove the skip above when this fails)', () => {
  assert.throws(() => parseProject({ version: 1, events: {} }), TypeError);
});

test('normalizeEvents is O(n log n) (20 000 events in well under 50 ms)', {
  todo: 'project.js normalizeEvents runs findIndex per event (O(n²)): ~3.5 ms at 1000, ~19 ms at 5000, ~215 ms at 20 000 events. '
    + 'serializeProject and parseProject go through it. (loop.js uses its own O(n log n) normalizeEventList.)',
}, () => {
  const big = [];
  for (let i = 0; i < 20000; i++) big.push(place(1 + (i % 4), (i * 7919) % 15000 / 4));
  const t = performance.now();
  normalizeEvents(big);
  assert.ok(performance.now() - t < 50);
});
