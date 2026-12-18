// The whole analysis pipeline (midio grid, drift correction, +/-30 ms
// refinement) on all sixteen of midio-pixel's synthetic truth songs, which
// ship in vendor/ and need no fixtures. The spec's benchmark is beats 0.99
// and downbeats 0.99 F-measure at 70 ms; the grid fitting added on top of
// midio's grid must keep that on every song and must not make the grid less
// precise than midio left it. (The re-lock once took swing-Dm-88 to 0.906 and
// acoustic-D-104's F30 from 0.951 to 0.763; nothing tested all the songs.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { installOfflineAudio, NodeAudioBuffer } from '../../vendor/midio-pixel/tools/lib/offline-audio.mjs';
import { TRUTH_SONGS, renderTruthSong } from '../../vendor/midio-pixel/tools/lib/truth-songs.mjs';
import { eventF } from '../../tools/analyze.mjs';

installOfflineAudio();
const { analyzeSongWithReport } = await import('../../src/analysis/analyzeSong.js');

/** Event times (ms) inside the truth's span, so the rendered tail's extra
 *  beats are not counted as false positives. */
const inSpan = (truthMs, sec) => sec.map((t) => t * 1000).filter((t) => t >= truthMs[0] - 100 && t <= truthMs[truthMs.length - 1] + 100);

const results = [];

for (const spec of TRUTH_SONGS) {
  test(`truth song ${spec.id}: beats and downbeats F70 >= 0.99; F30 no worse than midio's own grid`, async () => {
    const { samples, sampleRate, truth } = renderTruthSong(spec, 44100);
    const { song, report } = await analyzeSongWithReport(new NodeAudioBuffer([samples], sampleRate), { fileName: spec.id, hash: 'x', fingerprint: null });
    const ref = truth.beatsMs;
    const contract = inSpan(ref, report.analysedBeats.times);
    const final = inSpan(ref, song.beats.map((b) => b.t));
    const down = inSpan(ref, song.beats.filter((b) => b.downbeat).map((b) => b.t));
    const f70 = eventF(ref, final, 70), f30 = eventF(ref, final, 30), c30 = eventF(ref, contract, 30);
    const d70 = eventF(truth.downbeatsMs, down, 70);
    results.push({ id: spec.id, f70, f30, d70 });
    const msg = `F70 ${f70.toFixed(3)} F30 ${f30.toFixed(3)} (midio ${c30.toFixed(3)}) downbeat F70 ${d70.toFixed(3)}`;
    assert.ok(f70 >= 0.99, msg);
    assert.ok(d70 >= 0.99, msg);
    assert.ok(f30 >= c30 - 0.02, msg);
    // The drift correction moves the grid by a small fraction of a beat on
    // songs whose grid midio already had right.
    assert.ok(report.relock.max_offset_beats < 0.15, `relock max offset ${report.relock.max_offset_beats} beat; ${msg}`);
  });
}

test('truth songs: mean beat F70 >= 0.99 over all sixteen', () => {
  assert.equal(results.length, TRUTH_SONGS.length, 'every truth song was analysed');
  const mean = (k) => results.reduce((s, r) => s + r[k], 0) / results.length;
  const msg = results.map((r) => `${r.id} ${r.f70.toFixed(3)}`).join(', ');
  assert.ok(mean('f70') >= 0.99, `mean F70 ${mean('f70').toFixed(4)}: ${msg}`);
  assert.ok(mean('d70') >= 0.99, `mean downbeat F70 ${mean('d70').toFixed(4)}`);
});
