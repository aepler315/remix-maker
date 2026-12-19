// Lets `node --test test/speech/` work: given a directory, node resolves it
// as a module (this file) instead of searching it for tests. `npm test`
// globs test/**/*.test.js and never loads this file.
import './syllabify.test.js';
import './measure.test.js';
import './cuts.test.js';
import './clip.test.js';
import './fixtures.test.js';
import './clip-words.test.js';
import './words.test.js';
import './words-worker.test.js';
import './words-min-slice.test.js';
