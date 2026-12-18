// New project: the song, an optional instrumental bed (one or more stems,
// summed), and speech clips with typed transcripts. Create analyses the song
// (or takes it from the fingerprint cache), proposes cuts for every clip,
// stores the folder and opens the grid check.
import { h, clear, fill, Disposer, toast, loadCss, fileDrop, fmtBytes, fmtTime } from '../dom.js';
import { syllabify } from '../../speech/syllabify.js';
import { decodeFile, sumBuffers, readAudioTags, sniffAudio, titleFromFileName } from '../../audio/decode.js';
import { safeFileName, uniqueName, newProjectId } from '../../store/projectStore.js';
import { createProject } from '../../core/project.js';
import { monoOf, folderTextFiles } from '../state.js';

loadCss(new URL('./newProject.css', import.meta.url));

const AUDIO_ACCEPT = '.wav,.flac,.mp3,.ogg,.oga,.opus,.m4a,.mp4,.aac,.webm,.aif,.aiff,audio/*';

/**
 * Share of the whole create spent in each step, and seconds of work per
 * second of song, measured on Hyrule Castle (249 s) in Chrome: 5.5 s in all.
 * Steps without progress of their own creep toward their end on that time
 * estimate so the bar never stalls.
 */
const STEPS = [
  { id: 'decode', label: 'Decoding the song', w: 2, sec: 0.002 },
  { id: 'fingerprint', label: 'Fingerprinting', w: 14, sec: 0.003 },
  { id: 'separate', label: 'Splitting frequency bands', w: 25, sec: 0.0056 },
  { id: 'analyze', label: 'Finding beats, bars and chords', w: 2, sec: 0.0004 },
  { id: 'pitch', label: 'Tracking the melody and sections', w: 16, sec: 0.0036 },
  { id: 'tuning', label: 'Measuring the tuning and key', w: 19, sec: 0.0043 },
  { id: 'relock', label: 'Locking the grid to the recording', w: 15, sec: 0.0036 },
  { id: 'refine', label: 'Refining every beat', w: 7, sec: 0.0016 },
  { id: 'clips', label: 'Cutting the speech clips', w: 1, sec: 0.0002 },
  { id: 'save', label: 'Saving the project', w: 1, sec: 0.0002 },
];
const STEP_INDEX = Object.fromEntries(STEPS.map((s, i) => [s.id, i]));

function throwIfCancelled(signal) {
  if (signal.aborted) throw signal.reason ?? new DOMException('Cancelled', 'AbortError');
}

/** One macrotask: input queued behind a long main-thread stretch is dispatched before it resolves. */
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const TOTAL_W = STEPS.reduce((s, x) => s + x.w, 0);

/** Maps analysis phases onto the steps above and keeps the bar monotonic. */
class CreateProgress {
  constructor(onUpdate) {
    this.onUpdate = onUpdate;
    this.step = 0;
    this.sub = 0;
    this.value = 0;
    this.stepStart = performance.now();
    this.expected = 1;
    this.durationS = 240;
    this.times = {};
    this._timer = setInterval(() => this._tick(), 120);
  }

  enter(id, sub = 0) {
    const i = STEP_INDEX[id];
    if (i == null || i < this.step) return;
    const now = performance.now();
    if (i > this.step) {
      this.times[STEPS[this.step].id] = Math.round(now - this.stepStart);
      this.step = i;
      this.stepStart = now;
      this.sub = 0;
    }
    this.sub = Math.max(this.sub, sub);
    this.expected = Math.max(0.15, STEPS[i].sec * this.durationS) * 1000;
    this._emit();
  }

  /** Skip straight to a step (a cache hit jumps over the analysis). */
  jump(id) { this.enter(id, 0); }

  _tick() {
    // Creep inside a step with no progress of its own: 1 - e^(-t/T) of it, at most 90%.
    const t = performance.now() - this.stepStart;
    this.sub = Math.max(this.sub, Math.min(0.9, 1 - Math.exp(-t / this.expected)));
    this._emit();
  }

  _emit() {
    const before = STEPS.slice(0, this.step).reduce((s, x) => s + x.w, 0);
    const v = Math.min(1, (before + STEPS[this.step].w * this.sub) / TOTAL_W);
    this.value = Math.max(this.value, v);
    this.onUpdate(this.value, STEPS[this.step].label);
  }

  finish() {
    this.times[STEPS[this.step].id] = Math.round(performance.now() - this.stepStart);
    clearInterval(this._timer);
    this.value = 1;
    this.onUpdate(1, 'Done');
  }

  stop() { clearInterval(this._timer); }
}

/** analyzeSong phases -> create steps. The inner 'done' of audioToTimeline is not the end. */
const PHASE_STEP = { fingerprint: 'fingerprint', timeline: 'separate', separate: 'separate', analyze: 'analyze', pitch: 'pitch', tuning: 'tuning', key: 'tuning', relock: 'relock', refine: 'refine', export: 'refine' };

let clipKeySeq = 0;

export default function create(state, app) {
  const d = new Disposer();
  /** { file, bytes, tags, info, decodeP, buffer, error, hashP, fpP } */
  let song = null;
  /** [{ file, decodeP, buffer, error }] */
  let stems = [];
  /** [{ key, file, decodeP, buffer, error, transcript, els }] */
  const clips = [];
  let running = null; // { controller, progress, release }

  const nameInput = h('input#project-name', { type: 'text', placeholder: 'Project name', maxLength: 120, spellcheck: false });
  const songZone = h('div.song-zone', null);
  const songBody = h('div.zone-body');
  songZone.append(songBody);
  const bedZone = h('div.bed-zone', null);
  const bedBody = h('div.zone-body');
  bedZone.append(bedBody);
  const clipList = h('div.clip-list');
  const createBtn = h('button.btn.primary.create-btn', { onclick: () => run() }, 'Create project');
  const hint = h('span.create-hint.muted');
  const progressBar = h('div');
  const progressLabel = h('span.progress-label');
  const progressTime = h('span.progress-time.num.muted');
  const cancelBtn = h('button.btn.cancel-btn', { onclick: () => running?.controller.abort() }, 'Cancel');
  const progressPanel = h('div.panel.create-progress.hidden', null,
    h('div.row', null, progressLabel, h('span.spacer'), progressTime, cancelBtn),
    h('div.progress.big-progress', null, progressBar));

  const el = h('section.screen.new-screen', null,
    h('div.page.new-page', null,
      h('header.new-head', null,
        h('button.btn.ghost.back-btn', { onclick: () => app.show('home') }, '← Projects'),
        h('h1', null, 'New project'),
      ),
      h('div.new-grid', null,
        h('div.col.new-left', null,
          h('div.panel.step-panel', null,
            h('h3', null, '1 · Song'),
            songZone),
          h('div.panel.step-panel', null,
            h('h3', null, '2 · Instrumental bed ', h('span.optional', null, 'optional')),
            h('p.muted.small.panel-note', null, 'Play an instrumental (or stems, summed) under the vocal instead of the song itself. Remix Maker removes no vocals.'),
            bedZone),
        ),
        h('div.col.new-right', null,
          h('div.panel.step-panel.clips-panel', null,
            h('div.row', null, h('h3', null, '3 · Speech clips'), h('span.spacer'),
              h('button.btn.small.add-clip', { onclick: () => { addClip(); clipList.lastElementChild?.querySelector('.clip-drop')?.focus(); } }, '+ Add clip')),
            h('p.muted.small.panel-note', null, 'Type what each clip says. Syllables come from spelling; a dot inside a word splits it by hand (moth.er).'),
            clipList),
        ),
      ),
      h('div.panel.create-bar', null,
        h('label.field.name-field', null, 'Project name', nameInput),
        h('div.create-side', null, hint, createBtn)),
      progressPanel,
    ),
  );

  // ---- song ----------------------------------------------------------------

  function renderSong() {
    clear(songBody);
    if (!song) {
      songBody.append(h('div.zone-empty', null, h('strong', null, 'Drop the song here'), h('span.muted', null, 'or click to pick · WAV, FLAC, MP3, OGG, M4A')));
      return;
    }
    const info = song.info;
    const meta = [info.format?.toUpperCase(), info.sampleRate ? `${(info.sampleRate / 1000).toFixed(1)} kHz` : null,
      info.channels ? (info.channels === 1 ? 'mono' : `${info.channels} ch`) : null, fmtBytes(song.file.size),
      song.buffer ? fmtTime(song.buffer.duration) : null].filter(Boolean).join(' · ');
    songBody.append(h('div.file-card', null,
      h('div.file-icon.song'),
      h('div.file-text', null,
        h('div.file-title', null, song.tags.title || titleFromFileName(song.file.name)),
        h('div.muted.small', null, [song.tags.artist, song.file.name].filter(Boolean).join(' · ')),
        h('div.muted.small.num', null, meta),
        song.error ? h('div.error-text', null, song.error) : (!song.buffer ? h('div.muted.small', null, 'Decoding…') : null)),
      h('span.muted.small.replace', null, 'Click or drop to replace')));
  }

  async function setSong(file) {
    song?.abort.abort();
    const entry = { file, bytes: null, tags: {}, info: {}, decodeP: null, buffer: null, error: null, hashP: null, fpP: null, abort: new AbortController() };
    song = entry;
    renderSong();
    try {
      entry.bytes = new Uint8Array(await file.arrayBuffer());
      entry.tags = readAudioTags(entry.bytes);
      entry.info = sniffAudio(entry.bytes);
      nameInput.placeholder = entry.tags.title || titleFromFileName(file.name);
      renderSong();
      entry.decodeP = decodeFile(entry.bytes, { name: file.name });
      const analysis = import('../../analysis/analyzeSong.js');
      entry.hashP = analysis.then((m) => m.sha256Hex(entry.bytes));
      entry.hashP.catch(() => {}); // create retries it and reports the error
      entry.buffer = await entry.decodeP;
      // The cache key, worked out while the user fills in the rest of the
      // form: creating from a song analysed before is then instant. Dropped
      // when the song is replaced or the screen goes away.
      if (!entry.abort.signal.aborted) {
        entry.fpP = analysis.then((m) => m.songFingerprint(entry.buffer, { cooperative: true, signal: entry.abort.signal }));
        entry.fpP.catch(() => {});
      }
    } catch (e) {
      entry.error = e.message;
    }
    if (song === entry) { renderSong(); updateHint(); }
  }

  // ---- bed -------------------------------------------------------------------

  function renderBed() {
    clear(bedBody);
    if (!stems.length) {
      bedBody.append(h('div.zone-empty.small-zone', null, h('strong', null, 'Drop an instrumental or stems'), h('span.muted', null, 'one or more files; several are summed')));
      return;
    }
    bedBody.append(h('div.stem-list', null, stems.map((s, i) => h('div.stem-row', null,
      h('div.file-icon.bed'),
      h('span.grow.stem-name', { title: s.file.name }, s.file.name),
      h('span.muted.small.num', null, s.error ? '' : s.buffer ? fmtTime(s.buffer.duration) : 'decoding…'),
      s.error ? h('span.error-text.small', null, 'cannot decode') : null,
      h('button.btn.small.ghost.remove', { title: 'Remove', onclick: (e) => { e.stopPropagation(); stems.splice(i, 1); renderBed(); updateHint(); } }, '✕')))),
    h('div.muted.small', null, stems.length > 1 ? `${stems.length} stems, summed into one bed · click or drop to add more` : 'Click or drop to add stems'));
  }

  function addStems(files) {
    for (const file of files) {
      const s = { file, decodeP: null, buffer: null, error: null };
      // Decoded at the song's rate later; this early decode only checks the file.
      s.decodeP = decodeFile(file).then((b) => { s.buffer = b; }, (e) => { s.error = e.message; }).finally(() => { renderBed(); updateHint(); });
      stems.push(s);
    }
    renderBed();
  }

  // ---- clips -----------------------------------------------------------------

  function addClip(file = null) {
    const c = { key: ++clipKeySeq, file: null, decodeP: null, buffer: null, error: null, transcript: '', els: null };
    clips.push(c);
    const zone = h('div.clip-drop');
    const zoneBody = h('div.zone-body');
    zone.append(zoneBody);
    const transcript = h('input.transcript', { type: 'text', placeholder: 'Transcript: moth.er fuck.er son of a bitch', spellcheck: false, autocomplete: 'off' });
    const preview = h('div.syl-preview');
    const removeBtn = h('button.btn.small.ghost.remove', { title: 'Remove this clip', onclick: () => removeClip(c) }, '✕');
    const row = h('div.clip-row', { dataset: { key: c.key } },
      h('div.clip-row-head', null, h('span.clip-swatch'), h('strong.clip-label'), h('span.spacer'), removeBtn),
      zone,
      h('label.field', null, 'What is said', transcript),
      preview);
    c.els = { row, zoneBody, transcript, preview };
    const drop = fileDrop(zone, { accept: AUDIO_ACCEPT, multiple: true, onFiles: (files) => {
      setClipFile(c, files[0]);
      // Extra files dropped on one clip become clips of their own.
      for (const f of files.slice(1)) addClip(f);
    } });
    d.add(drop.dispose);
    d.on(transcript, 'input', () => { c.transcript = transcript.value; renderPreview(c); updateHint(); });
    clipList.append(row);
    renderClipFile(c);
    renderPreview(c);
    renumberClips();
    if (file) setClipFile(c, file);
    updateHint();
    return c;
  }

  function removeClip(c) {
    const i = clips.indexOf(c);
    if (i < 0) return;
    clips.splice(i, 1);
    c.els.row.remove();
    if (!clips.length) addClip();
    renumberClips();
    updateHint();
  }

  function renumberClips() {
    clips.forEach((c, i) => {
      c.els.row.querySelector('.clip-label').textContent = `Clip ${i + 1}`;
      c.els.row.style.setProperty('--clip-color', `var(--clip-${(i % 8) + 1})`);
    });
  }

  function renderClipFile(c) {
    clear(c.els.zoneBody);
    if (!c.file) {
      c.els.zoneBody.append(h('div.zone-empty.small-zone', null, h('strong', null, 'Drop a speech clip'), h('span.muted', null, 'or click to pick')));
      return;
    }
    c.els.zoneBody.append(h('div.file-card.compact', null,
      h('div.file-icon.clip'),
      h('div.file-text', null,
        h('div.file-title', null, c.file.name),
        h('div.muted.small.num', null, c.error ? '' : c.buffer ? `${c.buffer.duration.toFixed(2)} s · ${c.buffer.numberOfChannels === 1 ? 'mono' : `${c.buffer.numberOfChannels} ch`} · ${(c.buffer.sampleRate / 1000).toFixed(1)} kHz` : 'decoding…'),
        c.error ? h('div.error-text.small', null, c.error) : null)));
  }

  function setClipFile(c, file) {
    c.file = file;
    c.buffer = null;
    c.error = null;
    renderClipFile(c);
    const p = decodeFile(file).then((b) => { if (c.file === file) c.buffer = b; }, (e) => { if (c.file === file) c.error = e.message; });
    c.decodeP = p;
    p.finally(() => { if (c.file === file) { renderClipFile(c); updateHint(); } });
    updateHint();
  }

  function renderPreview(c) {
    const { words, syllables } = syllabify(c.transcript);
    if (!words.length) { fill(c.els.preview, h('span.muted.small', null, 'Syllables appear here as you type.')); return; }
    const byWord = words.map((w, i) => syllables.filter((s) => s.word === i).map((s) => s.label));
    fill(c.els.preview,
      h('span.syl-count.num', null, `${syllables.length} syllable${syllables.length === 1 ? '' : 's'}`),
      byWord.map((labels) => h('span.syl-word', null, labels.map((l, k) => [k ? h('span.syl-dot', null, '·') : null, h('span.syl', null, l)]))),
    );
  }

  // ---- create ----------------------------------------------------------------

  function problems() {
    const blockers = [], warns = [];
    if (!song) blockers.push('Pick the song');
    else if (song.error) blockers.push('The song cannot be decoded');
    const withFile = clips.filter((c) => c.file);
    if (!withFile.length) warns.push('no speech clip yet');
    for (const c of withFile) {
      if (c.error) warns.push(`${c.file.name} cannot be decoded and will be left out`);
      else if (!syllabify(c.transcript).syllables.length) warns.push(`${c.file.name} has no transcript`);
    }
    for (const s of stems) if (s.error) warns.push(`${s.file.name} cannot be decoded and will be left out`);
    return { blockers, warns };
  }

  function updateHint() {
    const { blockers, warns } = problems();
    createBtn.disabled = !!blockers.length || !!running;
    hint.textContent = blockers.length ? blockers.join(' · ') : warns.length ? `Note: ${warns.join(' · ')}` : 'Analysis takes a few seconds per minute of song; the same song again is instant.';
    hint.classList.toggle('warn-text', !blockers.length && !!warns.length);
  }

  function setBusy(on) {
    el.classList.toggle('is-running', on);
    for (const x of el.querySelectorAll('.new-grid input, .new-grid button, .create-bar input, .back-btn')) x.disabled = on;
    cancelBtn.disabled = false;
    progressPanel.classList.toggle('hidden', !on && !progressPanel.classList.contains('failed'));
    updateHint();
  }

  async function run() {
    if (running) return;
    const { blockers, warns } = problems();
    if (blockers.length) { toast(blockers[0], 'warn'); return; }
    const controller = new AbortController();
    const t0 = performance.now();
    const progress = new CreateProgress((v, label) => {
      progressBar.style.width = `${(v * 100).toFixed(1)}%`;
      progressLabel.textContent = label;
      progressTime.textContent = `${((performance.now() - t0) / 1000).toFixed(1)} s`;
    });
    // Until it finishes or is cancelled, the create owns the app: leaving the
    // form (and with it the Cancel button) is blocked, so the open project
    // cannot be edited underneath it and nothing pulls the user off a screen.
    const release = app.lockNav?.('A project is being created: wait for it or press Cancel') ?? (() => {});
    running = { controller, progress, release };
    progressPanel.classList.remove('failed');
    setBusy(true);
    try {
      const result = await buildProject({ signal: controller.signal, progress });
      progress.enter('save');
      // A Cancel clicked while the analysis held the main thread is queued
      // until the next task; let it land before anything is committed.
      await nextTask();
      throwIfCancelled(controller.signal);
      // Stored before it is opened, so a Cancel that lands during the write
      // still leaves no project behind and the open one untouched.
      const { args } = result;
      const store = state.services.store;
      let stored = false;
      if (store) {
        try {
          await store.save({ id: args.folder.id, name: args.folder.name, files: { ...args.files, ...folderTextFiles(args) } });
          stored = true;
        } catch (e) {
          console.warn('create: first save failed:', e);
        }
      }
      await nextTask();
      if (controller.signal.aborted) {
        if (stored) await store.remove(args.folder.id).catch(() => {});
        throwIfCancelled(controller.signal);
      }
      // Committed: from here a Cancel could not be honoured, so it is not offered.
      cancelBtn.disabled = true;
      release();
      state.load(args);
      // A failed first save leaves the project open and marked "Save failed"
      // in the top bar (warn, never block); the next autosave retries.
      if (store && !stored) await state.saveNow().catch(() => {});
      progress.finish();
      const ms = Math.round(performance.now() - t0);
      app.lastCreate = { ms, cacheHit: result.cacheHit, steps: progress.times, analysis: result.timings, warnings: result.warnings };
      console.info(`project created in ${ms} ms${result.cacheHit ? ' (cached analysis)' : ''}`, result.timings);
      app.resetScreens();
      await app.show('grid');
      toast(result.cacheHit ? `Created ${result.args.folder.name} from the cached analysis` : `Created ${result.args.folder.name} in ${(ms / 1000).toFixed(1)} s`);
      for (const w of [...warns.filter((x) => /cannot be decoded/.test(x)), ...result.warnings]) toast(w, 'warn', 8000);
    } catch (e) {
      progress.stop();
      if (e?.name === 'AbortError') {
        toast('Cancelled', 'info');
        progressPanel.classList.add('hidden');
      } else {
        console.warn('create failed:', e);
        progressLabel.textContent = `Failed: ${e.message}`;
        progressPanel.classList.add('failed');
        toast(`Could not create the project: ${e.message}`, 'error', 8000);
      }
    } finally {
      running = null;
      release();
      setBusy(false);
    }
  }

  /** Everything the project needs, as AppState.load arguments. */
  async function buildProject({ signal, progress }) {
    const [{ songFingerprint, analyzeSongWithReport, sha256Hex }, { getCachedSong, putCachedSong }, { proposeCuts }, { buildClip }] = await Promise.all([
      import('../../analysis/analyzeSong.js'), import('../../analysis/cache.js'), import('../../speech/cuts.js'), import('../../speech/clip.js'),
    ]);
    const check = () => throwIfCancelled(signal);
    progress.enter('decode');
    const songBuffer = song.buffer || await song.decodeP;
    if (!songBuffer) throw new Error(song.error || 'the song could not be decoded');
    progress.durationS = songBuffer.duration;
    check();

    // Folder file names: unique, and clear of the json names.
    const taken = new Set(['song.json', 'project.json']);
    const take = (name) => { const n = uniqueName(safeFileName(name), taken); taken.add(n); return n; };
    const usable = clips.filter((c) => c.file && !c.error);
    const clipIds = usable.map((_, i) => `c${i + 1}`);
    clipIds.forEach((id) => taken.add(`clip_${id}.json`));
    const songName = take(song.file.name);

    progress.enter('fingerprint');
    const hash = await (song.hashP?.catch(() => null) ?? null) || await sha256Hex(song.bytes);
    let fingerprint = song.fpP ? await song.fpP.catch(() => undefined) : undefined;
    if (fingerprint === undefined) fingerprint = await songFingerprint(songBuffer, { cooperative: true, signal });
    check();
    let songJson = fingerprint ? await getCachedSong(fingerprint) : null;
    const cacheHit = !!songJson;
    let timings = null;
    if (songJson) {
      songJson = structuredClone(songJson);
      progress.jump('clips');
    } else {
      const { song: analysed, report } = await analyzeSongWithReport(songBuffer, {
        fileName: songName, hash, fingerprint, signal, cooperative: true,
        onProgress: ({ phase, progress: p }) => { if (PHASE_STEP[phase]) progress.enter(PHASE_STEP[phase], phase === 'separate' ? p : 0); },
      });
      timings = report.timings;
      songJson = analysed;
      // The cache holds the analysis alone; this file's name and title are set below.
      if (fingerprint) putCachedSong(fingerprint, songJson).catch(() => {});
    }
    check();
    songJson.audio = songName;
    songJson.hash = hash ? `sha256:${hash}` : songJson.hash ?? null;
    songJson.title = song.tags.title || titleFromFileName(song.file.name);
    if (song.tags.artist) songJson.artist = song.tags.artist; else delete songJson.artist;

    progress.enter('clips');
    const warnings = [];
    const clipEntries = [];
    for (let i = 0; i < usable.length; i++) {
      const c = usable[i];
      const id = clipIds[i];
      const buffer = c.buffer || await c.decodeP.then(() => c.buffer);
      if (!buffer) continue;
      const mono = monoOf(buffer);
      const labels = syllabify(c.transcript).syllables;
      const prop = proposeCuts(mono, buffer.sampleRate, { expected: labels.length || null });
      const name = take(c.file.name);
      const json = buildClip({ id, audio: name, sampleRate: buffer.sampleRate, transcript: c.transcript.trim(), slices: prop.slices, labels, mono });
      const words = json.syllables.filter((s) => s.kind === 'word').length;
      if (labels.length && words !== labels.length) {
        warnings.push(`Clip ${i + 1} (${c.file.name}): ${words} slices proposed for ${labels.length} syllables. Fix the cuts in the Clips tab.`);
      } else if (!labels.length) {
        warnings.push(`Clip ${i + 1} (${c.file.name}) has no transcript, so its ${words} slices have no labels.`);
      }
      clipEntries.push({ json, buffer, file: c.file, name });
      check();
    }

    // The bed: every stem decoded at the song's rate, then summed.
    const bedStems = [];
    for (const s of stems) {
      try {
        const buffer = await decodeFile(s.file, { sampleRate: songBuffer.sampleRate });
        bedStems.push({ buffer, file: s.file, fileName: take(s.file.name) });
      } catch { /* reported by the form already */ }
    }
    const bedBuffer = sumBuffers(bedStems.map((s) => s.buffer));
    check();

    const project = createProject({ songFile: 'song.json', clipFiles: clipEntries.map((c) => `clip_${c.json.id}.json`), clipIds: clipEntries.map((c) => c.json.id) });
    if (bedBuffer) {
      project.mix.bed = 'file';
      project.mix.bed_file = bedStems[0].fileName;
      project.mix.bed_files = bedStems.map((s) => s.fileName);
    }
    const files = { [songName]: song.file };
    for (const c of clipEntries) files[c.name] = c.file;
    for (const s of bedStems) files[s.fileName] = s.file;
    const name = nameInput.value.trim() || nameInput.placeholder || songJson.title || 'Untitled';
    return {
      cacheHit,
      timings,
      warnings,
      args: {
        folder: { id: newProjectId(), name },
        files,
        song: songJson,
        clips: clipEntries.map((c) => ({ json: c.json, buffer: c.buffer })),
        project,
        songBuffer,
        bedBuffer,
      },
    };
  }

  // ---- wiring ------------------------------------------------------------------

  d.add(fileDrop(songZone, { accept: AUDIO_ACCEPT, onFiles: (f) => setSong(f[0]), id: 'song-input' }).dispose);
  d.add(fileDrop(bedZone, { accept: AUDIO_ACCEPT, multiple: true, onFiles: addStems, id: 'bed-input' }).dispose);
  renderSong();
  renderBed();
  addClip();

  return {
    el,
    title: 'New project',
    mount() { updateHint(); nameInput.focus(); },
    unmount() {},
    destroy() { running?.controller.abort(); running?.release(); song?.abort.abort(); d.dispose(); },
    /** The create in flight, for tests: { controller, progress } or null. */
    get running() { return running; },
  };
}
