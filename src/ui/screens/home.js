// Home: the stored projects (open, export, delete), new project, import zip.
import { h, clear, Disposer, toast, loadCss, confirmDialog, downloadBlob, fileDrop, fmtBytes, fmtAgo } from '../dom.js';
import { safeFileName } from '../../store/projectStore.js';

loadCss(new URL('./home.css', import.meta.url));

export default function create(state, app) {
  const d = new Disposer();
  const listEl = h('div.project-list', { role: 'list' });
  const countEl = h('span.muted.num');
  const importZone = h('div.import-zone', { title: 'Import a project zip' }, h('span', null, 'Import zip'), h('span.muted.small', null, 'drop or pick'));
  let importer = null;
  let highlight = null;
  let projects = [];

  const el = h('section.screen.home-screen', null,
    h('div.page.home-page', null,
      h('header.home-head', null,
        h('div', null, h('h1', null, 'Projects'), countEl),
        h('span.spacer'),
        importZone,
        h('button.btn.primary.new-project', { onclick: () => app.show('new', { fresh: true }) }, '+ New project'),
      ),
      listEl,
      h('p.muted.small.home-note', null, 'Projects live in this browser’s storage. Export a zip to keep a copy or move it to another machine.'),
    ),
  );

  async function refresh() {
    const store = state.services.store;
    if (!store) {
      clear(listEl).append(h('div.empty', null, h('h2', null, 'Browser storage is unavailable'), h('p.muted', null, 'Projects cannot be saved in this browser session.')));
      return;
    }
    try {
      projects = await store.list();
    } catch (e) {
      clear(listEl).append(h('div.empty', null, h('h2', null, 'Could not read the projects'), h('p.muted', null, e.message)));
      return;
    }
    countEl.textContent = projects.length ? `${projects.length} project${projects.length === 1 ? '' : 's'}` : '';
    clear(listEl);
    if (!projects.length) {
      listEl.append(h('div.empty', null,
        h('h2', null, 'No projects yet'),
        h('p.muted', null, 'Start one from a song and a speech clip, or import a project zip.'),
        h('button.btn.primary', { onclick: () => app.show('new', { fresh: true }) }, 'New project')));
      return;
    }
    const now = Date.now();
    for (const p of projects) listEl.append(row(p, now));
    if (highlight) {
      listEl.querySelector(`[data-id="${CSS.escape(highlight)}"]`)?.classList.add('fresh');
      highlight = null;
    }
  }

  function row(p, now) {
    const isOpen = state.folder?.id === p.id && state.isOpen;
    const song = [p.songTitle, p.songArtist].filter(Boolean).join(' · ') || p.songFile || 'No song';
    const open = () => app.openProject(p.id);
    return h('div.project-row', { role: 'listitem', dataset: { id: p.id }, class: `project-row${isOpen ? ' is-open' : ''}` },
      h('button.project-main', { onclick: open, title: `Open ${p.name}` },
        h('span.project-title', null, p.name, isOpen ? h('span.chip.good', null, 'open') : null),
        h('span.project-song', null, song),
      ),
      h('span.project-stat.num', { title: `${p.clipCount} clip${p.clipCount === 1 ? '' : 's'}, ${p.eventCount} event${p.eventCount === 1 ? '' : 's'}` },
        `${p.clipCount} clip${p.clipCount === 1 ? '' : 's'}`, h('span.muted', null, ` · ${p.eventCount} placed`)),
      h('span.project-stat.num.muted', { title: new Date(p.updatedAt).toLocaleString() }, fmtAgo(p.updatedAt, now)),
      h('span.project-stat.num.muted', null, fmtBytes(p.bytes)),
      h('span.project-actions', null,
        h('button.btn.small', { onclick: open }, 'Open'),
        h('button.btn.small', { onclick: () => exportProject(p), title: 'Download the project as a zip of JSON and audio' }, 'Export zip'),
        h('button.btn.small.danger', { onclick: () => removeProject(p), title: 'Delete from this browser' }, 'Delete'),
      ),
    );
  }

  async function exportProject(p) {
    const store = state.services.store;
    try {
      // The zip must hold the latest edits of the open project.
      if (state.folder?.id === p.id && state.dirty) await state.saveNow();
      const blob = await store.exportZip(p.id);
      downloadBlob(blob, `${safeFileName(p.name).replace(/\.zip$/i, '')}.zip`);
      toast(`Exported ${p.name} (${fmtBytes(blob.size)})`);
    } catch (e) {
      toast(`Export failed: ${e.message}`, 'error', 6000);
    }
  }

  async function removeProject(p) {
    const ok = await confirmDialog({
      title: `Delete “${p.name}”?`,
      message: `This removes the project and its ${fmtBytes(p.bytes)} of audio from this browser. It cannot be undone. Export a zip first to keep a copy.`,
      okLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      if (state.folder?.id === p.id) {
        // Cancel autosave and wait out a save in flight, or it would write the project back.
        state.close();
        // The project's screens go; this one stays mounted (its importer,
        // drop handler and subscriptions live in mount()).
        app.resetScreens?.({ keep: 'home' });
      }
      await state._saveChain;
      await state.services.store.remove(p.id);
      state.dropJournal?.(p.id);
      toast(`Deleted ${p.name}`);
    } catch (e) {
      toast(`Delete failed: ${e.message}`, 'error', 6000);
    }
    refresh();
  }

  async function importFiles(files) {
    const store = state.services.store;
    if (!store) return;
    for (const file of files) {
      try {
        const meta = await store.importZip(file, { name: file.name.replace(/\.zip$/i, '') });
        highlight = meta.id;
        toast(`Imported “${meta.name}”`);
        for (const w of meta.warnings) toast(w, 'warn', 6000);
      } catch (e) {
        toast(`${file.name}: ${e.message}`, 'error', 8000);
      }
    }
    refresh();
  }

  return {
    el,
    title: 'Projects',
    mount() {
      importer = fileDrop(importZone, { accept: '.zip,application/zip', multiple: true, onFiles: importFiles, id: 'import-zip-input' });
      // A zip dropped anywhere on the list imports too.
      d.on(el, 'dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
      d.on(el, 'drop', (e) => {
        if (importZone.contains(e.target)) return;
        e.preventDefault();
        const zips = [...(e.dataTransfer?.files || [])].filter((f) => /\.zip$/i.test(f.name));
        if (zips.length) importFiles(zips);
      });
      d.add(state.subscribe(['saved', 'loaded', 'closed', 'renamed'], () => refresh()));
      refresh();
    },
    unmount() {
      importer?.dispose();
      importer?.input.remove();
      importer = null;
      d.dispose();
    },
    /** For tests and the shell: re-read the list. */
    refresh,
  };
}
