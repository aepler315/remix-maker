// The shell: top bar, screen registry, keyboard routing and service wiring.
// Screens are loaded on demand (dynamic import) so the first paint only pays
// for the home screen.

import { h, clear, toast, cssReady } from './dom.js';
import { AppState, applyJournal } from './state.js';
import { parseProject } from '../core/project.js';
import { decodeFile, sumBuffers } from '../audio/decode.js';

const SCREENS = {
  home: { load: () => import('./screens/home.js'), tab: null },
  new: { load: () => import('./screens/newProject.js'), tab: null },
  // The path in order, then the two screens most projects never need.
  clips: { load: () => import('./screens/clips.js'), tab: 'Map voice' },
  editor: { load: () => import('./screens/editor/index.js'), tab: 'Place' },
  mix: { load: () => import('./screens/mix.js'), tab: 'Mix' },
  grid: { load: () => import('./screens/grid.js'), tab: 'Song' },
  setup: { load: () => import('./screens/setup.js'), tab: 'Setup' },
};

/** Screens a project reopens on (the tabbed ones). */
export const PROJECT_SCREENS = Object.keys(SCREENS).filter((k) => SCREENS[k].tab);

const SAVE_EVENTS = ['song', 'clips', 'events', 'session', 'project', 'mix', 'bed', 'saving', 'saved', 'savefailed'];

class App {
  constructor(root) {
    this.root = root;
    this.state = new AppState();
    this.topbar = root.querySelector('#topbar');
    this.host = root.querySelector('#screen');
    this.current = null;
    this.currentName = null;
    this.instances = new Map();
    this._showSeq = 0;
    /** { reason } while navigation away from the current screen is blocked (a create in flight). */
    this._navLock = null;
    this.state.subscribe(['loaded', 'screen', 'closed', 'renamed'], () => this.renderTopbar());
    this.state.subscribe(SAVE_EVENTS, () => this.renderSaveStatus());
    this.state.subscribe('savefailed', ({ error, id, name }) => {
      // One toast per distinct failure, not one per autosave attempt.
      const msg = error?.message || String(error);
      // The flush of a project that was just replaced fails after the new one opened.
      if (id && id !== this.state.folder?.id) { toast(`Could not save “${name}”: ${msg}`, 'error', 8000); return; }
      if (msg !== this._lastSaveError) toast(`Save failed: ${msg}`, 'error', 6000);
      this._lastSaveError = msg;
    });
    this.state.subscribe('saved', () => { this._lastSaveError = null; });
    document.addEventListener('keydown', (e) => this.onKey(e), true);
    // Leaving the tab is the moment a pending autosave matters: flush it then.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden' || !this.state.dirty) return;
      // A hidden tab may be discarded without an unload event.
      this.state.writeJournal();
      this.state.saveNow().catch(() => {});
    });
    // An IndexedDB save started during unload often never commits, so the
    // unsaved text files go to a synchronous localStorage journal first; the
    // next open replays it. Only when that write fails is the user asked to
    // stay. pagehide covers unloads that skip beforeunload.
    window.addEventListener('beforeunload', (e) => {
      // A create in flight lives only in this page.
      if (this._navLock) { e.preventDefault(); return; }
      if (!this.state.dirty) return;
      const journaled = this.state.writeJournal();
      this.state.saveNow().catch(() => {});
      if (!journaled) e.preventDefault();
    });
    window.addEventListener('pagehide', () => {
      if (this.state.dirty) this.state.writeJournal();
    });
    // Chrome opens a file dropped outside every drop zone in place of the
    // app, which would throw away a filled-in form. Zones (and home's
    // drop-anywhere) cancel their own events first; anything left is refused.
    // Only file drags: dragging text into an input must keep working.
    const strayFileDrag = (e) => !e.defaultPrevented && !!e.dataTransfer?.types?.includes('Files');
    document.addEventListener('dragover', (e) => {
      if (!strayFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    });
    document.addEventListener('drop', (e) => { if (strayFileDrag(e)) e.preventDefault(); });
    window.addEventListener('unhandledrejection', (e) => {
      const msg = e.reason?.message || String(e.reason);
      if (e.reason?.name !== 'AbortError') toast(msg, 'error', 6000);
    });
  }

  async init() {
    await this.wireServices();
    this.renderTopbar();
    await this.show('home');
  }

  /** Creates the services that exist; a missing module only disables its feature. */
  async wireServices() {
    const s = this.state.services;
    const tryImport = async (path) => { try { return await import(path); } catch (e) { console.warn(`service ${path} unavailable:`, e.message); return null; } };
    const [store, fit, preview, renderer, transport] = await Promise.all([
      tryImport('../store/projectStore.js'), tryImport('../engine/fitClient.js'), tryImport('../audio/preview.js'),
      tryImport('../audio/renderer.js'), tryImport('../audio/transport.js'),
    ]);
    const make = (name, fn) => { try { return fn(); } catch (e) { console.warn(`service ${name} failed to start:`, e.message); return undefined; } };
    if (store?.ProjectStore) s.store = make('store', () => new store.ProjectStore());
    if (fit?.FitClient) s.fit = make('fit', () => new fit.FitClient());
    if (preview?.PreviewEngine) s.preview = make('preview', () => new preview.PreviewEngine());
    if (renderer?.Renderer && s.fit) s.renderer = make('renderer', () => new renderer.Renderer(this.state, s.fit));
    if (transport?.Transport && s.preview) s.transport = make('transport', () => new transport.Transport(this.state, s.preview, s.renderer));
  }

  /** Show a screen by name. Screens are created once and kept (their state survives tab switches). */
  async show(name, opts = {}) {
    const def = SCREENS[name];
    if (!def) throw new Error(`Unknown screen ${name}`);
    if (this._navLock && name !== this.currentName) { toast(this._navLock.reason, 'warn'); return null; }
    if (def.tab && !this.state.isOpen) { toast('Open or create a project first', 'warn'); return null; }
    // A fresh instance would destroy the locked screen and abort its work.
    if (this._navLock && opts.fresh) { toast(this._navLock.reason, 'warn'); return null; }
    // A slow first import must not land on top of a screen shown after it.
    const seq = ++this._showSeq;
    let screen = opts.fresh ? null : this.instances.get(name);
    if (!screen) {
      const mod = await def.load();
      await cssReady();
      if (seq !== this._showSeq) return null;
      // A replaced instance must stop its work (a background fingerprint,
      // listeners, decoded audio) instead of running on unreachable.
      const old = this.instances.get(name);
      if (old) {
        if (this.current === old) {
          try { old.unmount?.(); } catch (e) { console.error(e); }
          this.current = null;
        }
        try { old.destroy?.(); } catch (e) { console.error(e); }
        this.instances.delete(name);
      }
      screen = mod.default(this.state, this, opts);
      this.instances.set(name, screen);
    }
    if (this.current) { try { this.current.unmount?.(); } catch (e) { console.error(e); } }
    clear(this.host).append(screen.el);
    this.current = screen;
    this.currentName = name;
    this.host.dataset.screen = name;
    screen.mount?.(opts);
    this.state.showScreen(name);
    if (def.tab && this.state.folder) {
      this.state.services.store?.setMeta(this.state.folder.id, { lastScreen: name }).catch(() => {});
    }
    return screen;
  }

  /** Show a tab. Place opens in tap in while nothing is placed yet. */
  showStep(name) {
    return this.show(name, name === 'editor' && !this.state.project?.events.length ? { tap: true } : {});
  }

  /**
   * Drop cached screen instances (after opening another project).
   * keep: the name of one instance to leave alone, mounted if it is the
   * current screen (home, after deleting the open project from it).
   */
  resetScreens({ keep = null } = {}) {
    const kept = keep ? this.instances.get(keep) || null : null;
    const keepCurrent = !!kept && this.current === kept;
    if (this.current && !keepCurrent) { try { this.current.unmount?.(); } catch (e) { console.error(e); } }
    for (const s of this.instances.values()) { if (s !== kept) { try { s.destroy?.(); } catch (e) { console.error(e); } } }
    this.instances.clear();
    if (kept) this.instances.set(keep, kept);
    if (!keepCurrent) {
      this.current = null;
      this.currentName = null;
    }
  }

  /**
   * Block navigation away from the current screen (the top bar, show(),
   * openProject, closeProject) until the returned release() is called.
   * The new-project screen holds it while a create runs, so the create has
   * one outcome: it finishes or it is cancelled on that screen.
   */
  lockNav(reason) {
    const lock = { reason };
    this._navLock = lock;
    this.renderTopbar();
    return () => {
      if (this._navLock !== lock) return;
      this._navLock = null;
      this.renderTopbar();
    };
  }

  get navLocked() { return !!this._navLock; }

  /**
   * Open a stored project: read the folder, decode its audio at the rates the
   * json records, install it in the state, and show the screen it was last on
   * (Place once a clip has words, else Map voice).
   * @returns {Promise<boolean>} false when it could not be opened (a toast says why)
   */
  async openProject(id, { screen = null } = {}) {
    const store = this.state.services.store;
    if (!store) { toast('Browser storage is unavailable', 'error'); return false; }
    if (this._navLock) { toast(this._navLock.reason, 'warn'); return false; }
    const busy = this.busy('Opening project…');
    try {
      if (this.state.dirty && this.state.folder) await this.state.saveNow().catch(() => {});
      const t0 = performance.now();
      const folder = await store.load(id);
      const journal = this.state.readJournal(id);
      const replayed = applyJournal(folder, journal);
      // Older than the store's last save: nothing to replay, ever.
      if (journal && !replayed) this.state.dropJournal(id);
      const { args, warnings } = await assembleFolder(folder, (msg) => busy.update(msg));
      this.state.load(args);
      // The store is behind the journal: write it now (the save clears the journal).
      if (replayed) this.state.markDirty();
      this.resetScreens();
      const last = folder.meta.lastScreen;
      const target = screen || (PROJECT_SCREENS.includes(last) ? last : (args.clips.some((c) => c.json.syllables?.length) ? 'editor' : 'clips'));
      await this.showStep(target);
      this.lastOpenMs = Math.round(performance.now() - t0);
      for (const w of [...warnings, ...folder.missing.map((n) => `${n} is missing from storage`)]) toast(w, 'warn', 6000);
      return true;
    } catch (e) {
      console.warn('open failed:', e);
      toast(`Could not open the project: ${e.message}`, 'error', 8000);
      return false;
    } finally {
      busy.done();
    }
  }

  /** Close the open project (saving it first) and go home. */
  async closeProject() {
    if (this._navLock) { toast(this._navLock.reason, 'warn'); return; }
    if (this.state.dirty) await this.state.saveNow().catch(() => {});
    this.state.close();
    this.resetScreens();
    await this.show('home');
  }

  /** A blocking overlay with a message; returns { update(msg), done() }. */
  busy(message) {
    const text = h('div.busy-text', null, message);
    const el = h('div.busy-overlay', { role: 'status' }, h('div.busy-box', null, h('div.spinner'), text));
    // Short operations should not flash an overlay.
    const timer = setTimeout(() => document.body.append(el), 150);
    return {
      update(msg) { text.textContent = msg; },
      done() { clearTimeout(timer); el.remove(); },
    };
  }

  onKey(e) {
    const t = e.target;
    // Before the focus and dialog checks: from a text field Chrome would
    // otherwise open its own "Save page as" dialog.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!this.state.folder) return;
      this.state.saveNow().then(() => toast('Saved')).catch(() => {});
      return;
    }
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if (document.querySelector('.modal-backdrop')) return; // a dialog owns the keyboard
    if (this.current?.onKey?.(e)) {
      e.preventDefault();
      e.stopPropagation();
      // A focused button activates on Space/Enter keyup; the screen already
      // used the key (Enter places a syllable), so the click must not follow.
      if (t?.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) {
        const swallow = (u) => { if (u.key === e.key) { u.preventDefault(); } window.removeEventListener('keyup', swallow, true); };
        window.addEventListener('keyup', swallow, true);
      }
    }
  }

  renderTopbar() {
    const st = this.state;
    const open = st.isOpen;
    const locked = this._navLock?.reason || null;
    const tabs = Object.entries(SCREENS).filter(([, d]) => d.tab).map(([name, d]) => h('button.tab', {
      class: `tab${this.currentName === name ? ' active' : ''}`,
      disabled: !open || !!locked,
      onclick: () => { if (name !== this.currentName) this.showStep(name); },
      dataset: { screen: name },
      title: locked || (open ? d.tab : 'Open or create a project first'),
    }, d.tab));
    clear(this.topbar).append(
      h('button.brand', { onclick: () => this.show('home'), title: locked || 'All projects', disabled: !!locked }, h('span.logo'), 'Remix Maker'),
      h('button.home-btn', { onclick: () => this.show('home'), title: locked || 'All projects', disabled: !!locked, class: `home-btn${this.currentName === 'home' ? ' active' : ''}` }, 'Projects'),
      h('span.project-name', { title: open ? st.folder?.name || '' : '' }, open ? st.folder?.name || 'Untitled' : ''),
      h('nav.tabs', null, tabs),
      h('span.save-status#save-status'),
    );
    this.renderSaveStatus();
  }

  renderSaveStatus() {
    const el = document.getElementById('save-status');
    if (!el) return;
    const st = this.state;
    let text = '', kind = '';
    if (st.isOpen) {
      if (!st.folder || !st.services.store) { text = st.dirty ? 'Not saved' : ''; kind = st.dirty ? 'dirty' : ''; } else if (st.saving) { text = 'Saving…'; kind = 'saving'; } else if (st.saveError) { text = 'Save failed'; kind = 'bad'; } else if (st.dirty) { text = 'Unsaved changes'; kind = 'dirty'; } else { text = 'Saved'; kind = 'ok'; }
    }
    el.textContent = text;
    el.className = `save-status ${kind}`;
    el.title = st.saveError ? String(st.saveError.message || st.saveError) : '';
  }
}

/**
 * A stored folder -> AppState.load arguments. Audio decodes at the rates the
 * json files record, all in parallel. A missing clip or bed file opens with
 * silence and a warning (warn, never block); a missing song cannot open.
 * @param {{ id, name, files }} folder
 * @param {(msg: string) => void} [onStep]
 */
export async function assembleFolder(folder, onStep = () => {}) {
  const { files } = folder;
  const warnings = [];
  const text = (name) => {
    const v = files[name];
    if (typeof v !== 'string') throw new Error(`${name} is missing`);
    return v;
  };
  const project = parseProject(text('project.json'), { warnings });
  let song;
  try { song = JSON.parse(text(project.song || 'song.json')); } catch (e) { throw new Error(`song.json: ${e.message}`); }
  const audio = {};
  for (const [name, v] of Object.entries(files)) if (typeof v !== 'string') audio[name] = v;
  if (!audio[song.audio]) throw new Error(`the song audio ${song.audio} is missing`);

  onStep('Decoding audio…');
  const silent = (sec, rate) => new AudioBuffer({ numberOfChannels: 1, length: Math.max(1, Math.round(sec * rate)), sampleRate: rate });
  const clipJsons = project.clips.map((name) => {
    try { return JSON.parse(text(name)); } catch (e) { warnings.push(`${name}: ${e.message}`); return null; }
  }).filter(Boolean);
  const bedNames = project.mix?.bed_files?.length ? project.mix.bed_files : (project.mix?.bed_file ? [project.mix.bed_file] : []);
  const songP = decodeFile(audio[song.audio], { sampleRate: song.sample_rate || null, name: song.audio });
  const clipP = clipJsons.map(async (json) => {
    const blob = audio[json.audio];
    const rate = json.sample_rate || 44100;
    if (!blob) { warnings.push(`clip ${json.id}: its audio ${json.audio} is missing, so it is silent`); return { json, buffer: silent(json.duration_s || 1, rate) }; }
    try {
      return { json, buffer: await decodeFile(blob, { sampleRate: rate, name: json.audio }) };
    } catch (e) {
      warnings.push(e.message);
      return { json, buffer: silent(json.duration_s || 1, rate) };
    }
  });
  const songBuffer = await songP;
  const bedP = Promise.all(bedNames.map(async (n) => {
    if (!audio[n]) { warnings.push(`bed file ${n} is missing`); return null; }
    try { return await decodeFile(audio[n], { sampleRate: songBuffer.sampleRate, name: n }); } catch (e) { warnings.push(e.message); return null; }
  }));
  let midi = null;
  const midiName = project.melody?.file;
  if (midiName && audio[midiName]) {
    try {
      const { parseMidi } = await import('../analysis/midi.js');
      midi = { name: midiName, file: audio[midiName], parsed: parseMidi(new Uint8Array(await audio[midiName].arrayBuffer())) };
    } catch (e) { warnings.push(`MIDI ${midiName}: ${e.message}`); }
  }
  const [clips, beds] = await Promise.all([Promise.all(clipP), bedP]);
  const bedBuffer = sumBuffers(beds.filter(Boolean));
  return {
    args: { folder: { id: folder.id, name: folder.name }, files: audio, song, clips, project, songBuffer, bedBuffer, midi },
    warnings,
  };
}

const app = new App(document.getElementById('app'));
window.__app = { state: app.state, app };
app.init().catch((e) => { console.error(e); toast(`Startup failed: ${e.message}`, 'error', 8000); });

export default app;
