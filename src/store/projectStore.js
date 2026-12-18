// Project folders in IndexedDB, with zip export and import (ARCHITECTURE
// "store/*").
//
// A folder is { id, name, files: { 'song.json': text, 'project.json': text,
// 'clip_c1.json': text, 'hyrule_castle.flac': Blob, ... } }. IndexedDB
// database 'remix-maker':
//   meta   one record per project (keyPath id): name, times, song title,
//          clip count, file list, size, last screen. list() reads only this,
//          so the project list never touches audio.
//   files  one record per file, key [id, name]: the text or the Blob.
//
// Autosave calls save() with the whole folder after every edit, and the
// folder carries the song (20+ MB). save() therefore writes only what changed
// since this store last saved or loaded it: a Blob is skipped when it is the
// very same Blob object, a text when it is the same string. A cursor move
// costs one project.json write.
import { writeZip, readZip } from './zip.js';
import { titleFromFileName } from '../audio/decode.js';

export const STORE_DB = 'remix-maker';
const DB_VERSION = 1;
const META = 'meta';
const FILES = 'files';

// ---- pure helpers (Node-tested) -------------------------------------------

const TEXT_EXT = /\.(json|txt|md|csv)$/i;
const MIME = {
  json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  wav: 'audio/wav', flac: 'audio/flac', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm', aif: 'audio/aiff', aiff: 'audio/aiff',
  mid: 'audio/midi', midi: 'audio/midi', zip: 'application/zip',
};

/** Whether a folder file is stored as text (JSON and friends) or as a Blob. */
export function isTextFile(name) { return TEXT_EXT.test(String(name)); }

/** MIME type from a file name ('' when unknown). */
export function mimeOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name));
  return (m && MIME[m[1].toLowerCase()]) || '';
}

/**
 * `name`, or "base (2).ext", "base (3).ext", ... until it is not in `taken`.
 * With { ext: false } the whole string is the base (display names, where
 * "Mix v1.2" has no extension).
 * @param {string} name
 * @param {Iterable<string>} taken
 */
export function uniqueName(name, taken, { ext = true } = {}) {
  const set = taken instanceof Set ? taken : new Set(taken);
  const lower = new Set([...set].map((s) => String(s).toLowerCase()));
  if (!lower.has(String(name).toLowerCase())) return name;
  const m = ext ? /^(.*?)(\.[a-z0-9]{1,5})$/i.exec(name) : null;
  const base = m ? m[1] : name, suffix = m ? m[2] : '';
  for (let k = 2; ; k++) {
    const cand = `${base} (${k})${suffix}`;
    if (!lower.has(cand.toLowerCase())) return cand;
  }
}

/** A file name safe to store and to put in a zip: no path, no reserved characters. */
export function safeFileName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '').replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  return base && base !== '.' && base !== '..' ? base : 'file';
}

/** A fresh project id. */
export function newProjectId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** The list() fields that come from a song.json text. */
export function songSummary(songText) {
  const song = parseJson(songText);
  if (!song) return { songTitle: null, songFile: null, songArtist: null };
  return {
    songTitle: song.title || (song.audio ? titleFromFileName(song.audio) : null),
    songArtist: song.artist || null,
    songFile: song.audio || null,
  };
}

/** The list() fields that come from a project.json text. */
export function projectSummary(projectText) {
  const p = parseJson(projectText);
  if (!p) return { clipCount: 0, eventCount: 0 };
  return {
    clipCount: Array.isArray(p.clips) ? p.clips.length : 0,
    eventCount: Array.isArray(p.events) ? p.events.length : 0,
  };
}

/** Bytes of one folder value (UTF-16 strings are counted as their UTF-8 size, roughly). */
function sizeOf(v) {
  if (typeof v === 'string') return v.length;
  if (v && typeof v.size === 'number') return v.size;
  if (v && typeof v.byteLength === 'number') return v.byteLength;
  return 0;
}

/** Folder file value -> what IndexedDB stores: text stays text, bytes become a typed Blob. */
function storable(name, v) {
  if (typeof v === 'string') return v;
  if (typeof Blob !== 'undefined' && v instanceof Blob) return v;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return new Blob([v], { type: mimeOf(name) });
  if (v && typeof v === 'object') return `${JSON.stringify(v, null, 1)}\n`; // a parsed JSON object
  throw new TypeError(`File ${name}: unsupported value`);
}

/** Zip order: the three JSON kinds first (readable at a glance), then audio. */
function zipOrder(a, b) {
  const rank = (n) => (n === 'project.json' ? 0 : n === 'song.json' ? 1 : /^clip_.*\.json$/.test(n) ? 2 : isTextFile(n) ? 3 : 4);
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Folder files -> zip entries for writeZip.
 * @param {Record<string, string|Blob|Uint8Array>} files
 * @returns {Promise<Array<{name: string, data: string|Uint8Array}>>}
 */
export async function zipEntriesFromFiles(files) {
  const names = Object.keys(files).sort(zipOrder);
  return Promise.all(names.map(async (name) => {
    const v = files[name];
    if (typeof v === 'string') return { name, data: v };
    if (v instanceof Uint8Array) return { name, data: v };
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return { name, data: new Uint8Array(v.buffer ?? v, v.byteOffset ?? 0, v.byteLength) };
    if (v && typeof v.arrayBuffer === 'function') return { name, data: new Uint8Array(await v.arrayBuffer()) };
    return { name, data: `${JSON.stringify(v, null, 1)}\n` };
  }));
}

const utf8 = new TextDecoder('utf-8');
const JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;

/**
 * Zip entries -> folder files. A single top-level directory that holds every
 * entry is stripped (zips made by "compress folder"), system junk is skipped,
 * text files are decoded as UTF-8 and the rest become typed Blobs.
 * @param {Array<{name: string, data: Uint8Array}>} entries
 * @returns {{ files: Record<string, string|Blob>, skipped: string[] }}
 */
export function filesFromZipEntries(entries) {
  const skipped = [];
  const real = entries.filter((e) => {
    if (e.name.endsWith('/')) return false;
    if (JUNK.test(e.name)) { skipped.push(e.name); return false; }
    return true;
  });
  let prefix = '';
  const first = real[0]?.name ?? '';
  const slash = first.indexOf('/');
  if (slash > 0) {
    const cand = first.slice(0, slash + 1);
    if (real.every((e) => e.name.startsWith(cand))) prefix = cand;
  }
  const files = {};
  for (const e of real) {
    const name = e.name.slice(prefix.length);
    if (name.includes('/')) { skipped.push(e.name); continue; } // folders hold flat files only
    files[name] = isTextFile(name) ? utf8.decode(e.data) : new Blob([e.data], { type: mimeOf(name) });
  }
  return { files, skipped };
}

/**
 * Problems that would stop a folder from opening (errors) or lose part of it
 * (warnings): the files project.json and song.json name must be there.
 * @param {Record<string, string|Blob>} files
 */
export function checkFolderFiles(files) {
  const errors = [], warnings = [];
  const project = parseJson(files['project.json']);
  const songName = project?.song || 'song.json';
  if (typeof files['project.json'] !== 'string') errors.push('project.json is missing');
  else if (!project) errors.push('project.json is not valid JSON');
  const song = parseJson(files[songName]);
  if (typeof files[songName] !== 'string') errors.push(`${songName} is missing`);
  else if (!song) errors.push(`${songName} is not valid JSON`);
  else if (song.audio && !(song.audio in files)) errors.push(`the song audio ${song.audio} is missing`);
  for (const c of project?.clips || []) {
    const clip = parseJson(files[c]);
    if (!clip) { warnings.push(`${c} is missing or not valid JSON`); continue; }
    if (clip.audio && !(clip.audio in files)) warnings.push(`clip audio ${clip.audio} is missing`);
  }
  const bed = project?.mix;
  for (const f of [...(bed?.bed_files || []), bed?.bed_file].filter(Boolean)) {
    if (!(f in files)) warnings.push(`bed file ${f} is missing`);
  }
  if (project?.melody?.file && !(project.melody.file in files)) warnings.push(`MIDI file ${project.melody.file} is missing`);
  return { errors, warnings };
}

// ---- IndexedDB --------------------------------------------------------------

function promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

const fileKey = (id, name) => `${id}\u0000${name}`;

/**
 * @typedef {Object} ProjectMeta
 * @property {string} id
 * @property {string} name
 * @property {number} createdAt
 * @property {number} updatedAt last save (ms since epoch)
 * @property {string|null} songTitle
 * @property {string|null} songArtist
 * @property {string|null} songFile
 * @property {number} clipCount
 * @property {number} eventCount
 * @property {string[]} files
 * @property {number} bytes
 * @property {string|null} lastScreen the screen to reopen on
 */

export class ProjectStore {
  /** @param {{ indexedDB?: IDBFactory, dbName?: string }} [opts] tests pass a stand-in */
  constructor({ indexedDB = globalThis.indexedDB, dbName = STORE_DB } = {}) {
    this.idb = indexedDB;
    this.dbName = dbName;
    this._open = null;
    /** fileKey -> the string or Blob this store last wrote or read for it */
    this._persisted = new Map();
  }

  /** The database connection, opened on first use. Never cached as a failure. */
  _db() {
    if (this._open) return this._open;
    const p = new Promise((resolve, reject) => {
      if (!this.idb) { reject(new Error('Browser storage (IndexedDB) is unavailable, so projects cannot be saved')); return; }
      let req;
      try { req = this.idb.open(this.dbName, DB_VERSION); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { try { db.close(); } catch { /* closed */ } if (this._open === p) this._open = null; };
        db.onclose = () => { if (this._open === p) this._open = null; };
        resolve(db);
      };
      req.onerror = () => reject(req.error || new Error('Could not open browser storage'));
      req.onblocked = () => reject(new Error('Browser storage is blocked by another tab: close other Remix Maker tabs and retry'));
    });
    this._open = p;
    p.catch(() => { if (this._open === p) this._open = null; });
    return p;
  }

  /**
   * Every project, newest edit first. Reads only the meta records.
   * @returns {Promise<ProjectMeta[]>}
   */
  async list() {
    const db = await this._db();
    const all = await promisify(db.transaction(META, 'readonly').objectStore(META).getAll());
    return all.map(publicMeta).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** One project's meta record, or null. */
  async meta(id) {
    const db = await this._db();
    const m = await promisify(db.transaction(META, 'readonly').objectStore(META).get(id));
    return m ? publicMeta(m) : null;
  }

  /**
   * Write a folder. Files no longer in it are deleted; unchanged files are not
   * rewritten. Concurrent saves land in call order (each opens its
   * transaction synchronously once the connection exists).
   * @param {{ id: string, name?: string, files: Record<string, string|Blob|Uint8Array>, snapshotAt?: number }} folder
   *   snapshotAt: when the caller took this snapshot of its state (default: now).
   *   Recorded as meta.snapshotAt, so an unload journal can tell whether it is
   *   newer than what the store holds (a save commits after its snapshot).
   * @param {{ touch?: boolean }} [opts] touch: false keeps updatedAt (not an edit)
   * @returns {Promise<ProjectMeta>}
   */
  async save(folder, { touch = true } = {}) {
    if (!folder?.id) throw new Error('save: the folder has no id');
    const db = await this._db();
    const id = String(folder.id);
    const files = {};
    for (const [name, v] of Object.entries(folder.files || {})) files[name] = storable(name, v);
    const names = Object.keys(files);
    const writes = names.filter((n) => this._persisted.get(fileKey(id, n)) !== files[n]);
    // Parsing the 150 KB song.json on every autosave would be waste: only a
    // changed one can change the title.
    const patch = { ...projectSummary(files['project.json']) };
    if (writes.includes('song.json') || !this._persisted.has(fileKey(id, 'song.json'))) Object.assign(patch, songSummary(files['song.json']));
    const bytes = names.reduce((s, n) => s + sizeOf(files[n]), 0);

    const tx = db.transaction([META, FILES], 'readwrite');
    const done = txDone(tx);
    const ms = tx.objectStore(META), fs = tx.objectStore(FILES);
    let meta = null;
    const get = ms.get(id);
    get.onsuccess = () => {
      const prev = get.result || null;
      const now = Date.now();
      meta = {
        lastScreen: null, songTitle: null, songArtist: null, songFile: null, ...prev, ...patch,
        id, name: folder.name || prev?.name || 'Untitled', files: names, bytes,
        createdAt: prev?.createdAt ?? now, updatedAt: touch || !prev ? now : prev.updatedAt,
        snapshotAt: Number.isFinite(folder.snapshotAt) ? folder.snapshotAt : now,
      };
      ms.put(meta);
      for (const old of prev?.files || []) if (!(old in files)) fs.delete([id, old]);
    };
    for (const n of writes) fs.put(files[n], [id, n]);
    // Recorded before the commit, so a save that overlaps this one (autosave
    // racing Ctrl+S) does not queue the same 20 MB song again; undone on failure.
    const before = writes.map((n) => [fileKey(id, n), this._persisted.get(fileKey(id, n))]);
    for (const n of writes) this._persisted.set(fileKey(id, n), files[n]);
    try {
      await done;
    } catch (e) {
      for (const [k, v] of before) { if (v === undefined) this._persisted.delete(k); else this._persisted.set(k, v); }
      throw e;
    }
    for (const old of [...this._persisted.keys()]) {
      if (old.startsWith(`${id}\u0000`) && !(old.slice(id.length + 1) in files)) this._persisted.delete(old);
    }
    return publicMeta(meta);
  }

  /**
   * Read a folder back. A file named in the meta but missing from storage is
   * left out (and listed in `missing`).
   * @returns {Promise<{ id: string, name: string, files: Record<string, string|Blob>, meta: ProjectMeta, missing: string[] }>}
   */
  async load(id) {
    const db = await this._db();
    const tx = db.transaction([META, FILES], 'readonly');
    const meta = await promisify(tx.objectStore(META).get(id));
    if (!meta) throw new Error(`No project ${id} in browser storage`);
    const fs = tx.objectStore(FILES);
    const values = await Promise.all(meta.files.map((n) => promisify(fs.get([id, n]))));
    const files = {}, missing = [];
    meta.files.forEach((n, i) => {
      const v = values[i];
      if (v == null) { missing.push(n); return; }
      files[n] = v;
      this._persisted.set(fileKey(id, n), v);
    });
    return { id, name: meta.name, files, meta: publicMeta(meta), missing };
  }

  /** Delete a project and every file in it. Resolves false when there was none. */
  async remove(id) {
    const db = await this._db();
    const tx = db.transaction([META, FILES], 'readwrite');
    const done = txDone(tx);
    const ms = tx.objectStore(META), fs = tx.objectStore(FILES);
    let existed = false;
    const get = ms.get(id);
    get.onsuccess = () => {
      const m = get.result;
      if (!m) return;
      existed = true;
      for (const n of m.files || []) fs.delete([id, n]);
      ms.delete(id);
    };
    await done;
    for (const k of [...this._persisted.keys()]) if (k.startsWith(`${id}\u0000`)) this._persisted.delete(k);
    return existed;
  }

  /**
   * Change meta fields without touching files or the edit time (rename, the
   * screen to reopen on). Resolves the new meta, or null for an unknown id.
   * @param {string} id
   * @param {{ name?: string, lastScreen?: string|null }} patch
   */
  async setMeta(id, patch) {
    const db = await this._db();
    const tx = db.transaction(META, 'readwrite');
    const done = txDone(tx);
    const ms = tx.objectStore(META);
    let out = null;
    const get = ms.get(id);
    get.onsuccess = () => {
      if (!get.result) return;
      const allowed = {};
      if (typeof patch?.name === 'string' && patch.name.trim()) allowed.name = patch.name.trim();
      if (patch && 'lastScreen' in patch) allowed.lastScreen = patch.lastScreen ?? null;
      out = { ...get.result, ...allowed };
      ms.put(out);
    };
    await done;
    return out && publicMeta(out);
  }

  /**
   * The folder as a zip: the three JSON kinds and every audio and MIDI file,
   * flat, store method (audio does not deflate).
   * @param {{ files: Record<string, string|Blob> }|string} folder a folder, or a stored id
   * @returns {Promise<Blob>} application/zip
   */
  async exportZip(folder) {
    const f = typeof folder === 'string' ? await this.load(folder) : folder;
    const bytes = writeZip(await zipEntriesFromFiles(f.files));
    return new Blob([bytes], { type: 'application/zip' });
  }

  /**
   * Store a project zip as a new project (always a new id, so importing twice
   * gives two projects).
   * @param {Blob|ArrayBuffer|Uint8Array} bytes
   * @param {{ name?: string }} [opts] display name (default: the song title);
   *   made unique among the stored projects
   * @returns {Promise<ProjectMeta & { warnings: string[] }>}
   * @throws when the zip is not a Remix Maker project (no project.json or
   *   song.json, or no song audio)
   */
  async importZip(bytes, { name = null } = {}) {
    let u8;
    if (bytes && typeof bytes.arrayBuffer === 'function' && !(bytes instanceof Uint8Array)) u8 = new Uint8Array(await bytes.arrayBuffer());
    else if (bytes instanceof ArrayBuffer) u8 = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    else throw new TypeError('importZip: expected zip bytes or a Blob');
    let entries;
    try { entries = await readZip(u8); } catch (e) { throw new Error(`Not a readable zip file: ${e.message}`); }
    const { files, skipped } = filesFromZipEntries(entries);
    const { errors, warnings } = checkFolderFiles(files);
    if (errors.length) throw new Error(`Not a Remix Maker project: ${errors.join('; ')}`);
    if (skipped.length) warnings.push(`skipped ${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'} in subfolders or system files`);
    const existing = (await this.list()).map((m) => m.name);
    const base = (name && String(name).trim()) || songSummary(files['song.json']).songTitle || 'Imported project';
    const meta = await this.save({ id: newProjectId(), name: uniqueName(base, existing, { ext: false }), files });
    return { ...meta, warnings };
  }
}

function publicMeta(m) {
  return {
    id: m.id,
    name: m.name,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    snapshotAt: m.snapshotAt ?? m.updatedAt,
    songTitle: m.songTitle ?? null,
    songArtist: m.songArtist ?? null,
    songFile: m.songFile ?? null,
    clipCount: m.clipCount ?? 0,
    eventCount: m.eventCount ?? 0,
    files: [...(m.files || [])],
    bytes: m.bytes ?? 0,
    lastScreen: m.lastScreen ?? null,
  };
}
