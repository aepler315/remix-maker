// STUB: replaced by its UI track (docs/UI.md). Loads cleanly so the shell has no errors.
import { h } from '../dom.js';

export default function create() {
  return { el: h('section.screen.stub', null, h('h2', null, 'New project'), h('p.muted', null, 'Not built yet.')), title: 'New project' };
}
