// The whole analysis pipeline (midio grid, drift correction, +/-30 ms
// refinement) on midio-pixel's synthetic truth songs, which ship in vendor/
// and need no fixtures. The spec's benchmark is beats 0.99 and downbeats
// 0.99 F-measure at 70 ms; the grid fitting added on top of midio's grid must
// keep that and must not make the grid less precise than midio left it.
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

// swing-Dm-88 (louder swung off-beats, faded outro), alt-Gm-132 (where the
// old re-lock hit its cap), acoustic-D-104 (drumless strums), pop-C-120, and
// drift-A-110 (a tempo drift the grid must follow).
const IDS = ['swing-Dm-88', 'alt-Gm-132', 'acoustic-D-104', 'pop-C-120', 'drift-A-110'];

for (const id of IDS) {
  test(`truth song ${id}: beats and downbeats F70 >= 0.99; F30 no worse than midio's own grid`, async () => {
    const spec = TRUTH_SONGS.find((s) => s.id === id);
    assert.ok(spec, `${id} is in the vendored truth set`);
    const { samples, sampleRate, truth } = renderTruthSong(spec, 44100);
    const { song, report } = await analyzeSongWithReport(new NodeAudioBuffer([samples], sampleRate), { fileName: id, hash: 'x', fingerprint: null });
    const ref = truth.beatsMs;
    const contract = inSpan(ref, report.analysedBeats.times);
    const final = inSpan(ref, song.beats.map((b) => b.t));
    const down = inSpan(ref, song.beats.filter((b) => b.downbeat).map((b) => b.t));
    const f70 = eventF(ref, final, 70), f30 = eventF(ref, final, 30), c30 = eventF(ref, contract, 30);
    const d70 = eventF(truth.downbeatsMs, down, 70);
    const msg = `F70 ${f70.toFixed(3)} F30 ${f30.toFixed(3)} (midio ${c30.toFixed(3)}) downbeat F70 ${d70.toFixed(3)}`;
    assert.ok(f70 >= 0.99, msg);
    assert.ok(d70 >= 0.99, msg);
    assert.ok(f30 >= c30 - 0.02, msg);
    // The drift correction moves the grid by a small fraction of a beat on
    // songs whose grid midio already had right.
    assert.ok(report.relock.max_offset_beats < 0.15, `relock max offset ${report.relock.max_offset_beats} beat; ${msg}`);
  });
}
