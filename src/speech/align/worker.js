// Aligner Worker: owns the model session, so downloads, inference and the
// Viterbi never block the UI. Created by client.js as a module worker.
// The message protocol and the one-at-a-time queue live in worker-core.js.
import { fetchModel } from './cache.js';
import { createSession } from './runtime.js';
import { createAlignerHandler } from './worker-core.js';

const handle = createAlignerHandler({
  post: (msg, transfer) => self.postMessage(msg, transfer ?? []),
  fetchModel,
  createSession,
});

self.onmessage = ({ data }) => { handle(data); };
