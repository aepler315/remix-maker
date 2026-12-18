// The shell: top bar, screen registry, keyboard routing and service wiring.
// Screens are loaded on demand (dynamic import) so the first paint only pays
// for the home screen.

import { h, clear, toast } from './dom.js';
import { AppState } from './state.js';

const SCREENS = {
  home: { load: () => import('./screens/home.js'), tab: null },
  new: { load: () => import('./screens/newProject.js'), tab: null },
  grid: { load: () => import('./screens/grid.js'), tab: 'Song' },
  clips: { load: () => import('./screens/clips.js'), tab: 'Clips' },
  setup: { load: () => import('./screens/setup.js'), tab: 'Setup' },
  editor: { load: () => import('./screens/editor/index.js'), tab: 'Editor' },
  mix: { load: () => import('./screens/mix.js'), tab: 'Mix' },
};

class App {
  constructor(root) {
    this.root = root;
    this.state = new AppState();
    this.topbar = root.querySelector('#topbar');
    this.host = root.querySelector('#screen');
    this.current = null;
    this.currentName = null;
    this.instances = new Map();
    this.state.subscribe(['loaded', 'saved', 'screen'], () => this.renderTopbar());
    this.state.subscribe(['song', 'clips', 'events', 'session', 'project', 'mix', 'bed'], () => this.renderSaveStatus());
    document.addEventListener('keydown', (e) => this.onKey(e), true);
    window.addEventListener('beforeunload', (e) => {
      if (this.state.dirty) { this.state.saveNow(); e.preventDefault(); }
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
    if (store?.ProjectStore) s.store = new store.ProjectStore();
    if (fit?.FitClient) s.fit = new fit.FitClient();
    if (preview?.PreviewEngine) s.preview = new preview.PreviewEngine();
    if (renderer?.Renderer && s.fit) s.renderer = new renderer.Renderer(this.state, s.fit);
    if (transport?.Transport && s.preview) s.transport = new transport.Transport(this.state, s.preview, s.renderer);
  }

  /** Show a screen by name. Screens are created once and kept (their state survives tab switches). */
  async show(name, opts = {}) {
    const def = SCREENS[name];
    if (!def) throw new Error(`Unknown screen ${name}`);
    if (def.tab && !this.state.isOpen) { toast('Open or create a project first', 'warn'); return; }
    if (this.current) { try { this.current.unmount?.(); } catch (e) { console.error(e); } }
    let screen = opts.fresh ? null : this.instances.get(name);
    if (!screen) {
      const mod = await def.load();
      screen = mod.default(this.state, this, opts);
      this.instances.set(name, screen);
    }
    clear(this.host).append(screen.el);
    this.current = screen;
    this.currentName = name;
    this.host.dataset.screen = name;
    screen.mount?.(opts);
    this.state.showScreen(name);
    return screen;
  }

  /** Drop cached screen instances (after opening another project). */
  resetScreens() {
    if (this.current) { try { this.current.unmount?.(); } catch (e) { console.error(e); } }
    for (const s of this.instances.values()) { try { s.destroy?.(); } catch (e) { console.error(e); } }
    this.instances.clear();
    this.current = null;
  }

  onKey(e) {
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      this.state.saveNow().then(() => toast('Saved')).catch((err) => toast(`Save failed: ${err.message}`, 'error'));
      return;
    }
    if (this.current?.onKey?.(e)) { e.preventDefault(); e.stopPropagation(); }
  }

  renderTopbar() {
    const st = this.state;
    const open = st.isOpen;
    const tabs = Object.entries(SCREENS).filter(([, d]) => d.tab).map(([name, d]) => h('button.tab', {
      class: `tab${this.currentName === name ? ' active' : ''}`,
      disabled: !open,
      onclick: () => this.show(name),
      dataset: { screen: name },
    }, d.tab));
    clear(this.topbar).append(
      h('button.brand', { onclick: () => this.show('home'), title: 'Projects' }, h('span.logo'), 'Remix Maker'),
      h('span.project-name', null, open ? st.folder?.name || 'Untitled' : ''),
      h('nav.tabs', null, tabs),
      h('span.save-status#save-status'),
    );
    this.renderSaveStatus();
  }

  renderSaveStatus() {
    const el = document.getElementById('save-status');
    if (!el) return;
    el.textContent = !this.state.isOpen ? '' : this.state.dirty ? 'Unsaved changes' : 'Saved';
    el.classList.toggle('dirty', this.state.dirty);
  }
}

const app = new App(document.getElementById('app'));
window.__app = { state: app.state, app };
app.init().catch((e) => { console.error(e); toast(`Startup failed: ${e.message}`, 'error', 8000); });

export default app;
