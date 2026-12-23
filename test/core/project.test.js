import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_VERSION, PITCH_MODES, LENGTH_MODES, defaultSettings, createProject, normalizeEvent, normalizeEvents,
  findEvent, putEvent, removeEvent, eventsInVoice, voicesInUse, clipIdOf, effectiveSettings, validateProject,
  serializeProject, parseProject, normalizeMix, holdEnd, remapEvent,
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
  assert.deepEqual(p.defaults, { pitch_mode: 'chord', length_mode: 'natural', fill: 1, formant_preserve: true, step: 1, semitones: 0, cents: 0, snap: 1 / 64, unit: 'word' });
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
  assert.deepEqual([...LENGTH_MODES], ['natural', 'stretch', 'overlap']);
});

test('normalizeEvent canonicalizes and copies', () => {
  const o = { length_mode: 'overlap' };
  const e = normalizeEvent({ type: 'place', voice: '2', pos: 1 / 3 + 1 / 3 + 1 / 3, syllable: 'c1s3', override: o, junk: 1 });
  assert.deepEqual(e, { type: 'place', voice: 2, pos: 1, syllable: 'c1s3', override: { length_mode: 'overlap' } });
  assert.notEqual(e.override, o);
  assert.deepEqual(normalizeEvent({ type: 'place', voice: 1, pos: 0, syllable: 'x', override: {} }), { type: 'place', voice: 1, pos: 0, syllable: 'x' });
  assert.deepEqual(normalizeEvent({ type: 'rest', voice: 3, pos: 2 }), { type: 'rest', voice: 3, pos: 2, hard: false });
  assert.equal(normalizeEvent({ type: 'rest', voice: 0, pos: 2 }), null, 'a voice below 1 is invalid, not coerced');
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
    pitch_mode: 'chord', length_mode: 'natural', fill: 1, formant_preserve: true, semitones: 0, cents: 0,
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

test('a version 1 Stretch default becomes Natural once; a later choice of Stretch stays', () => {
  const p = parseProject({ version: 1, defaults: { length_mode: 'stretch' }, events: [] });
  assert.deepEqual([p.version, p.defaults.length_mode], [2, 'natural']);
  assert.equal(parseProject({ version: 1, defaults: { length_mode: 'overlap' }, events: [] }).defaults.length_mode, 'overlap');
  p.defaults.length_mode = 'stretch';
  assert.equal(parseProject(serializeProject(p)).defaults.length_mode, 'stretch');
});

test('validateProject reports errors and warnings without blocking', () => {
  const bad = validateProject({
    version: 3,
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
  assert.ok(bad.warnings.some((w) => w.includes('version 3')));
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
  assert.ok(text.includes('\n  "version": 2,'));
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

test('validateProject survives a malformed events field', () => {
  for (const events of [{}, 'x', 7, [null], [42]]) {
    const r = validateProject({ version: 1, events });
    assert.equal(r.ok, false, JSON.stringify(events));
  }
});


const BUG_NEAR_DUPLICATE = 'project.js validateProject keys duplicates on canonicalPos (1e-9), so two events of one voice '
  + 'within POS_EPSILON (1e-6) of each other, which findEvent/putEvent treat as one position, pass without a warning';

test('validateProject warns about events within POS_EPSILON of each other', () => {
  const r = validateProject({ version: 1, events: [place(1, 1), place(1, 1.0000004)] });
  assert.ok(r.warnings.some((w) => w.includes('duplicate')));
});

test('normalizeEvent does not invent a syllable for a place without one', () => {
  assert.equal(normalizeEvent({ type: 'place', voice: 1, pos: 0 }), null);
  assert.throws(() => putEvent(createProject(), { type: 'place', voice: 1, pos: 0 }));
});

const BUG_NAN_POS = 'project.js normalizeEvent turns a non-numeric pos into NaN and putEvent/normalizeEvents accept it; '
  + 'a NaN breaks the sort comparator and the binary searches, so later inserts land out of order and findEvent misses '
  + 'events that exist. parseProject reaches this from a hand-edited project.json ("pos": "x") and never validates. '
  + '(loop.js drops such events itself: PlacementLoop.repairs, applyEdit.)';

test('putEvent refuses a non-finite position', () => {
  const p = createProject();
  putEvent(p, place(1, 2));
  assert.throws(() => putEvent(p, place(1, NaN)));
  putEvent(p, place(1, 1));
  assert.deepEqual(p.events.map((e) => e.pos), [1, 2]);
  assert.equal(findEvent(p, 1, 1).pos, 1);
});

test('parseProject drops or reports an event without a numeric position', () => {
  const p = parseProject({ version: 1, events: [place(1, 'x'), place(1, 1)] });
  assert.ok(p.events.every((e) => Number.isFinite(e.pos)));
});


const BUG_VOICE_COERCE = 'project.js normalizeEvent coerces voice 0, -2 or a non-number to voice 1 (Math.max(1, …)), where '
  + 'it can collide with and replace a real voice-1 event, instead of rejecting it';

test('normalizeEvents rejects voices below 1 instead of moving them to voice 1', () => {
  const out = normalizeEvents([place(1, 0, 'real'), place(0, 0, 'bad')]);
  assert.deepEqual(out.map((e) => e.syllable), ['real']);
});


const BUG_PARSE_SHAPE = 'project.js parseProject throws a TypeError when events is not an array '
  + '(`(events || []).map` is not a function) instead of treating it as [] with a warning';

test('parseProject survives a non-array events field', () => {
  for (const events of [{}, 'x', 7]) assert.deepEqual(parseProject({ version: 1, events }).events, []);
});


test('normalizeEvents is O(n log n) (20 000 events in well under 50 ms)', () => {
  const big = [];
  for (let i = 0; i < 20000; i++) big.push(place(1 + (i % 4), (i * 7919) % 15000 / 4));
  const t = performance.now();
  normalizeEvents(big);
  assert.ok(performance.now() - t < 50);
});

// ---- acceptance M7: hand-edited mix levels -------------------------------

test('parseProject: a null or string mix level falls back to its default, with a warning', () => {
  const p = createProject({ clipIds: ['c1'] });
  p.mix.duck_db = null;
  p.mix.song_gain_db = '-6';
  p.mix.vocal_gain_db = 2;
  p.mix.bed_files = ['stem.wav'];
  const warnings = [];
  const back = parseProject(JSON.stringify(p), { warnings });
  assert.equal(back.mix.duck_db, 3);
  assert.equal(back.mix.song_gain_db, 0);
  assert.equal(back.mix.vocal_gain_db, 2, 'a real number is kept');
  assert.deepEqual(back.mix.bed_files, ['stem.wav'], 'other mix fields are kept');
  assert.equal(warnings.length, 2);
  assert.match(warnings.join('\n'), /mix\.duck_db null is not a number of dB: using the default 3 dB/);
  assert.match(warnings.join('\n'), /mix\.song_gain_db "-6" is not a number of dB: using the default 0 dB/);
  // validateProject reports them too; parsing is idempotent and quiet the second time.
  assert.equal(validateProject(JSON.parse(JSON.stringify(p))).warnings.filter((w) => /^mix\./.test(w)).length, 2);
  const again = [];
  assert.deepEqual(parseProject(back, { warnings: again }).mix, back.mix);
  assert.deepEqual(again, []);
  // Without the option nothing throws; a non-object mix is replaced whole.
  assert.equal(parseProject({ ...p, mix: 'loud' }).mix.duck_db, 3);
  assert.equal(normalizeMix({ duck_db: Infinity }).duck_db, 3);
  assert.equal(normalizeMix({ duck_db: true }).duck_db, 3);
});

// ---- Hold wins: the hold field ----------------------------------------------

test('hold: normalizeEvent keeps a positive hold on a place event and drops a bad one (not the event)', () => {
  assert.deepEqual(normalizeEvent({ type: 'place', voice: 1, pos: 2, syllable: 'c1s1', hold: 3 }), { type: 'place', voice: 1, pos: 2, syllable: 'c1s1', hold: 3 });
  assert.equal(normalizeEvent({ type: 'place', voice: 1, pos: 2, syllable: 'c1s1', hold: '1.5' }).hold, 1.5);
  for (const bad of [0, -1, null, 'x', NaN, Infinity]) {
    const e = normalizeEvent({ type: 'place', voice: 1, pos: 2, syllable: 'c1s1', hold: bad });
    assert.ok(e && !('hold' in e), String(bad));
  }
  assert.ok(!('hold' in normalizeEvent({ type: 'rest', voice: 1, pos: 2, hold: 2 })));
  const p = createProject({ clipIds: ['c1'] });
  putEvent(p, { type: 'place', voice: 1, pos: 0, syllable: 'c1s1', hold: 2 });
  assert.equal(parseProject(serializeProject(p)).events[0].hold, 2, 'round trip');
  const v = validateProject({ ...p, events: [{ type: 'place', voice: 1, pos: 0, syllable: 'c1s1', hold: -2 }] });
  assert.ok(v.ok);
  assert.match(v.warnings.join('\n'), /hold -2 ignored/);
  assert.equal(holdEnd({ pos: 4, hold: 2 }), 6);
  assert.equal(holdEnd({ pos: 4 }), null);
  assert.deepEqual(remapEvent({ type: 'place', voice: 1, pos: 4, syllable: 'c1s1', hold: 2 }, (x) => x * 2), { type: 'place', voice: 1, pos: 8, syllable: 'c1s1', hold: 4 });
});

// ---- Manual default offset (defaults.semitones / cents) ---------------------

test('effectiveSettings: a Manual default offset reaches the render settings; an override wins', () => {
  const p = parseProject({ defaults: { pitch_mode: 'manual', semitones: 5, cents: -20 }, events: [] });
  const ev = { type: 'place', voice: 1, pos: 0, syllable: 'c1s1' };
  assert.deepEqual([effectiveSettings(p, ev).semitones, effectiveSettings(p, ev).cents], [5, -20]);
  const o = effectiveSettings(p, { ...ev, override: { semitones: 2 } });
  assert.deepEqual([o.semitones, o.cents], [2, -20], 'override semitones wins, default cents stays');
  assert.equal(effectiveSettings(p, { ...ev, override: { semitones: 0 } }).semitones, 0, 'an explicit 0 override wins over the default');
  assert.equal(effectiveSettings({}, ev).semitones, 0, 'no defaults: 0');
});

test('parseProject/validateProject: a non-numeric default offset falls back to 0 with a warning', () => {
  const warnings = [];
  const p = parseProject({ defaults: { semitones: 'x', cents: null }, events: [] }, { warnings });
  assert.deepEqual([p.defaults.semitones, p.defaults.cents], [0, 0]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /defaults\.semitones "x" is not a number/);
  assert.match(validateProject({ version: PROJECT_VERSION, events: [], defaults: { cents: 'a' } }).warnings.join('\n'), /defaults\.cents/);
  assert.deepEqual(parseProject({ events: [] }).defaults.semitones, 0);
});
