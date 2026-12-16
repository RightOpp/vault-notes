// The data model: notebooks, notes, attachments and locks, saved to IndexedDB and synced by sync.js.
//
// Stored layout (mirrored to the Dropbox app folder):
//   locks/<lid>.json       public lock record (salt, iterations, check value, hint). Never deleted.
//   notebooks/<id>.json    {name, parentId, lid (lock), trashed...}
//   notes/<id>.json        outer fields in clear (notebook, dates, pinned, trashed, file list);
//                          title, text, tags and attachment details either in clear (lid null)
//                          or encrypted as 'enc' with the key of lock 'lid'.
//   files/<id>             attachment bytes, encrypted with the same key as the note.
//
// A note's lock is its own lock if it has one, otherwise the nearest locked notebook above it.
// Files are written once and never changed: re-encrypting a file writes a new file id.

import { db } from './db.js';
import { uid } from './util.js';
import * as C from './crypto.js';

export const INBOX = 'inbox';
export const MAX_FILE = 100 * 1024 * 1024;

export const S = {
  notebooks: new Map(),
  notes: new Map(),     // id -> stored record
  locks: new Map(),     // lid -> lock record
  plain: new Map(),     // id -> {title, html, tags, atts} for every note that can be read now
  keys: new Map(),      // lid -> CryptoKey, only while unlocked
  urls: new Map(),      // file id -> object URL of the decrypted bytes
  renamed: new Map(),   // note id -> Map(old file id -> new file id), after attachments were re-encrypted
  failed: new Map(),    // file id -> time re-encrypting it last failed (not on this device, offline)
  rgen: new Map(),      // note id -> count of changes that arrived from Dropbox
  applied: new Map(),   // note id -> value of rgen once that change was fully loaded here
};

// beforeRemote(id, data) runs before a note from Dropbox replaces the local one, so the editor can
// keep unsaved typing as a copy instead of losing it.
export const hooks = { fetchFile: null, changed: () => {}, beforeRemote: null };

const listeners = new Set();
export function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function emit(ev) { for (const f of [...listeners]) { try { f(ev); } catch (e) { console.error(e); } } }

export class LockedError extends Error {
  constructor(lid, msg) { super(msg || 'This is locked. Unlock it first.'); this.lid = lid; this.locked = true; }
}

export const path = {
  note: id => `notes/${id}.json`, notebook: id => `notebooks/${id}.json`, lock: id => `locks/${id}.json`, file: id => `files/${id}`,
};

export function parsePath(p) {
  let m = /^(notes|notebooks|locks)\/([a-z0-9_-]{1,64})\.json$/.exec(p);
  if (m) return { kind: { notes: 'note', notebooks: 'notebook', locks: 'lock' }[m[1]], id: m[2] };
  m = /^files\/([a-z0-9_-]{1,64})$/.exec(p);
  return m ? { kind: 'file', id: m[1] } : null;
}

const ID = /^[a-z0-9_-]{1,64}$/;
const optId = v => v == null || (typeof v === 'string' && ID.test(v));
export function validRecord(kind, id, d) {
  if (!d || typeof d !== 'object' || d.id !== id || d.type !== kind) return false;
  if (kind === 'note') {
    return typeof d.notebookId === 'string' && optId(d.lid) && optId(d.ownLid) && (!d.lid || typeof d.enc === 'string') &&
      Array.isArray(d.files) && d.files.every(f => f && typeof f === 'object' && typeof f.id === 'string' && ID.test(f.id) && optId(f.lid));
  }
  if (kind === 'notebook') return typeof d.name === 'string' && optId(d.lid) && optId(d.parentId);
  if (kind === 'lock') return typeof d.salt === 'string' && typeof d.check === 'string' && Number.isInteger(d.iter);
  return false;
}

const str = v => (typeof v === 'string' ? v : '');
const arr = v => (Array.isArray(v) ? v : []);
function plainOf(d) {
  return {
    title: str(d.title), html: str(d.html),
    tags: arr(d.tags).filter(t => typeof t === 'string'),
    atts: arr(d.atts).filter(a => a && typeof a.id === 'string' && ID.test(a.id)).map(a => ({
      ...a, name: str(a.name) || 'file', type: str(a.type), size: Number(a.size) || 0, ocr: str(a.ocr), ocrStatus: str(a.ocrStatus) || 'none',
    })),
  };
}

// ---------- persistence ----------

// check (optional) runs inside the database write: if it returns false nothing is written (used to
// notice, at the last moment, that Dropbox's version of a note has just been stored here).
// meta (notes): {content, change} records what the unsent save holds: cdirty says the title, text,
// tags or attachments changed; changes lists outer fields changed (pinned, trash...). If Dropbox's
// version wins a conflict and only outer fields changed here, sync re-applies just those.
async function writeItem(p, data, check = null, meta = null) {
  let ok = true;
  await db.update('items', p, c => {
    if (check && !check()) { ok = false; return undefined; }
    const row = { path: p, data, rev: c ? c.rev : null, dirty: true, deleted: false, v: (c ? c.v || 0 : 0) + 1 };
    if (meta) {
      const base = c && c.dirty ? c : null;
      row.cdirty = (base ? base.cdirty !== false : false) || !!meta.content;
      const ch = { ...((base && base.changes) || {}) };
      const cond = { ...(ch.$if || {}) };
      const mc = meta.change || {};
      let allowNow = !!(base && base.changesAllow);
      for (const [k, v] of Object.entries(mc)) {
        if (k === '$if') continue;
        ch[k] = v;
        // A condition belongs to the field it guards, and only to the save that set it.
        if (mc.$if && k in mc.$if) cond[k] = mc.$if[k]; else delete cond[k];
        if (k === 'notebookId' || k === 'ownLid') allowNow = !!meta.allow;
      }
      if (Object.keys(cond).length) ch.$if = cond; else delete ch.$if;
      row.changes = ch;
      row.changesAllow = allowNow;
    }
    return row;
  });
  if (ok) hooks.changed();
  return ok;
}
async function deleteItem(p) {
  await db.update('items', p, c => (!c ? undefined : c.rev ? { ...c, data: null, dirty: true, deleted: true, v: (c.v || 0) + 1 } : null));
  hooks.changed();
}
async function putFile(id, bytes) {
  const p = path.file(id);
  await db.put('files', { path: p, blob: new Blob([bytes]), rev: null, dirty: true, deleted: false, size: bytes.byteLength });
  hooks.changed();
}
export function isFileReferenced(fid) {
  for (const r of S.notes.values()) if (r.files.some(f => f.id === fid)) return true;
  return false;
}
// A file already in Dropbox is only marked for deletion; sync checks again that no note uses it
// (including notes that arrive from other devices first) before deleting it there.
async function deleteFileIfUnused(fid) {
  if (isFileReferenced(fid)) return;
  const u = S.urls.get(fid);
  if (u) { URL.revokeObjectURL(u); S.urls.delete(fid); }
  await db.update('files', path.file(fid), c => (!c ? undefined : c.rev ? { ...c, deleted: true, dirty: true } : null));
  hooks.changed();
}

// An encrypted record never carries readable fields.
function stripPlain(d) { const x = { ...d }; for (const k of ['title', 'html', 'tags', 'atts']) delete x[k]; return x; }

function ingest(kind, d) {
  if (kind === 'lock') S.locks.set(d.id, d);
  else if (kind === 'notebook') S.notebooks.set(d.id, d);
  else if (kind === 'note') {
    S.notes.set(d.id, d);
    if (!d.lid) S.plain.set(d.id, plainOf(d)); else S.plain.delete(d.id);
  }
}

async function decryptNote(rec) {
  const key = S.keys.get(rec.lid);
  if (!key) return false;
  const p = await C.decJSON(key, rec.enc, 'note:' + (rec.aadId || rec.id));
  S.plain.set(rec.id, plainOf(p));
  return true;
}

export async function load() {
  for (const m of [S.notebooks, S.notes, S.locks, S.plain]) m.clear();
  for (const it of await db.all('items')) {
    if (it.deleted || !it.data) continue;
    const pp = parsePath(it.path);
    if (pp && validRecord(pp.kind, pp.id, it.data)) ingest(pp.kind, it.data);
  }
  for (const [lid] of S.keys) for (const r of S.notes.values()) if (r.lid === lid) await decryptNote(r).catch(() => {});
  emit({ type: 'reset' });
}

// Called by sync when a record arrives from (or is deleted in) Dropbox.
// Sync calls this before it writes Dropbox's version of a note locally, so a save already under
// way on this device knows to keep its own version as a copy.
export function incoming(kind, id) {
  if (kind === 'note') S.rgen.set(id, (S.rgen.get(id) || 0) + 1);
}

// Resolves true once Dropbox's version of a note has been loaded here (false after ms).
const waiting = new Map();
function arrival(id, ms) {
  return new Promise(res => {
    const t = setTimeout(() => { done(false); }, ms);
    const done = v => { clearTimeout(t); const a = waiting.get(id); if (a) { a.delete(done); if (!a.size) waiting.delete(id); } res(v); };
    if (!waiting.has(id)) waiting.set(id, new Set());
    waiting.get(id).add(done);
  });
}
function arrived(id) { for (const f of [...(waiting.get(id) || [])]) f(true); }

export async function applyRemote(kind, id, d) {
  if (kind === 'note') {
    incoming(kind, id);
    if (hooks.beforeRemote) { try { await hooks.beforeRemote(id, d); } catch (e) { console.error('beforeRemote', e); } }
    incoming(kind, id);
  }
  if (!d) {
    if (kind === 'note') { S.notes.delete(id); S.plain.delete(id); }
    else if (kind === 'notebook') S.notebooks.delete(id);
    else if (kind === 'lock') S.locks.delete(id);
    emit({ type: 'removed', kind, id });
    if (kind === 'note') { S.applied.set(id, S.rgen.get(id) || 0); arrived(id); }
    return;
  }
  ingest(kind, d);
  if (kind === 'note' && d.lid && S.keys.has(d.lid)) await decryptNote(d).catch(e => console.warn('decrypt', e));
  if (kind === 'note') S.applied.set(id, S.rgen.get(id) || 0);
  emit({ type: 'remote', kind, id });
  if (kind === 'note') arrived(id);
}

// ---------- structure helpers ----------

export function nbChain(nbId) {
  const out = [];
  const seen = new Set();
  let id = nbId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const nb = S.notebooks.get(id);
    if (!nb) break;
    out.push(nb);
    id = nb.parentId;
  }
  return out;
}
export function targetLid(rec) {
  if (rec.ownLid) return rec.ownLid;
  for (const nb of nbChain(rec.notebookId)) if (nb.lid) return nb.lid;
  return null;
}
export function descendants(nbId) {
  const out = new Set([nbId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const nb of S.notebooks.values()) if (nb.parentId && out.has(nb.parentId) && !out.has(nb.id)) { out.add(nb.id); grew = true; }
  }
  return out;
}
const consistent = (r, t) => (r.lid || null) === t && r.files.every(f => (f.lid || null) === t);

// The lock a note should be saved under now. Automatic saves never take a note out of encryption
// (a notebook record changed or removed in Dropbox could otherwise unlock it silently): only a
// change the person makes on this device (allow) can do that.
function effTarget(rec, allow) {
  const t = targetLid(rec);
  if (!t && rec.lid && !allow) return rec.lid;
  return t;
}

// Bring attachment ids in note HTML up to date after re-encryption gave files new ids.
function applyRenames(id, html) {
  const R = S.renamed.get(id);
  if (!R || !html.includes('data-file')) return html;
  return html.replace(/data-file="([a-z0-9_-]+)"/g, (m, f) => {
    let x = f;
    for (let i = 0; i < 20 && R.has(x); i++) x = R.get(x);
    return `data-file="${x}"`;
  });
}

export function isReadable(id) { return S.plain.has(id); }
export function isUnlocked(lid) { return S.keys.has(lid); }
export function noteTitle(id) {
  const p = S.plain.get(id);
  return p ? (p.title.trim() || 'Untitled') : 'Locked note';
}
// What protects this note now: {lid, by:'note'|'notebook', name} or null
export function protection(rec) {
  if (rec.ownLid) return { lid: rec.ownLid, by: 'note', name: noteTitle(rec.id) };
  for (const nb of nbChain(rec.notebookId)) if (nb.lid) return { lid: nb.lid, by: 'notebook', name: nb.name, id: nb.id };
  return null;
}
// The lock needed to read a note now (its encryption may lag behind a recent move).
export function readLock(rec) { return rec.lid || null; }

// ---------- notes ----------

// mode: 'content' (the person changed title, text, tags or attachments), 'outer' (pinned, trash,
// notebook or own lock changed; change holds exactly what changed), 'background' (text read from a
// picture) or 'quiet' (re-encryption only, from reconcile).
async function persistNote(id, allow = false, mode = 'content', change = null, tries = 0) {
  const rec = S.notes.get(id), p = S.plain.get(id);
  if (!rec || !p) throw new LockedError(rec && rec.lid);
  const gen = S.rgen.get(id) || 0;
  const target = effTarget(rec, allow);
  const key = target ? S.keys.get(target) : null;
  if (target && !key) throw new LockedError(target, 'Unlock the destination first.');
  const files = [], drop = [], map = {};
  let deferred = 0;
  for (const a of p.atts) {
    const f = rec.files.find(x => x.id === a.id) || { id: a.id, lid: null };
    if ((f.lid || null) === target) { files.push({ id: f.id, lid: target }); continue; }
    try {
      const bytes = new Uint8Array(await readFileBytes(f.id, f.lid));
      const nid = uid();
      await putFile(nid, target ? await C.encBytes(key, bytes, 'file:' + nid) : bytes);
      const u = S.urls.get(a.id);
      if (u) { S.urls.delete(a.id); S.urls.set(nid, u); }
      map[a.id] = nid;
      if (!S.renamed.has(id)) S.renamed.set(id, new Map());
      S.renamed.get(id).set(a.id, nid);
      S.failed.delete(f.id);
      drop.push(a.id);
      a.id = nid;
      files.push({ id: nid, lid: target });
    } catch (e) {
      // Not on this device and Dropbox not reachable: keep the old copy and try again at the next sync.
      console.warn('Attachment re-encryption deferred', e);
      if (!S.failed.has(f.id)) deferred++; // warn once per file
      S.failed.set(f.id, Date.now());
      files.push({ id: f.id, lid: f.lid || null });
    }
  }
  for (const [o, n] of Object.entries(map)) p.html = p.html.split(`data-file="${o}"`).join(`data-file="${n}"`);
  const out = {
    id, type: 'note', notebookId: rec.notebookId, created: rec.created, updated: rec.updated,
    pinned: !!rec.pinned, trashed: rec.trashed || 0, ownLid: rec.ownLid || null, files, lid: target,
  };
  // Re-encryption that changed nothing (every attachment still out of reach): do not re-save.
  if (mode === 'quiet' && !drop.length && (rec.lid || null) === target) return rec;
  if (target) out.enc = await C.encJSON(key, p, 'note:' + id);
  else Object.assign(out, { title: p.title, html: p.html, tags: p.tags, atts: p.atts });
  const same = () => (S.rgen.get(id) || 0) === gen;
  S.notes.set(id, out);
  let wrote = false;
  try { wrote = same() && await writeItem(path.note(id), out, same, { content: mode === 'content', change: mode === 'outer' ? change : null, allow }); }
  catch (e) { if (S.notes.get(id) === out) S.notes.set(id, rec); throw e; }
  if (wrote) {
    if (Object.keys(map).length) emit({ type: 'ids', id, map });
    if (deferred && target) emit({ type: 'deferred', id, n: deferred });
    for (const fid of drop) await deleteFileIfUnused(fid);
    return out;
  }
  // Dropbox's version arrived while this one was being prepared.
  if (S.notes.get(id) === out) S.notes.set(id, rec);
  {
    if (mode === 'content') {
      // Keep both: this version becomes a conflict copy at once, so a later save cannot overwrite it.
      const copy = await conflictCopy(out);
      emit({ type: 'clash', id, copy });
    } else if (mode === 'outer' && change && S.notes.has(id)) {
      await retryOuter(id, rec, allow, change, tries);
    } // 'background' and 'quiet': Dropbox's version wins; OCR and reconcile run again on it
    for (const fid of drop) await deleteFileIfUnused(fid);
    return out;
  }
}

// Saves outer fields (pinned, trashed, notebook). Re-encrypts if the note can be read.
// Only pinning, trash, notebook or own lock changed here, and Dropbox's version arrived meanwhile:
// make just that change to Dropbox's version once it is loaded (never re-save the old record over it).
async function retryOuter(id, rec, allow, change, tries) {
  const busy = new Error('This note is being changed on another device right now. Try again in a moment.');
  if (tries >= 2) throw busy;
  // Wait until Dropbox's version is fully loaded here (stored, decrypted, in memory).
  const loaded = () => (S.applied.get(id) || 0) >= (S.rgen.get(id) || 0);
  const until = Date.now() + 15000;
  while (!loaded()) { if (Date.now() > until || !(await arrival(id, until - Date.now()))) throw busy; }
  const cur = S.notes.get(id);
  if (!cur) return; // deleted on the other device
  // A change made only if the note is still as expected (for example restoring a notebook only
  // brings back notes trashed with it, not ones trashed separately elsewhere).
  const ch = applicable(change, cur);
  if (!Object.keys(ch).filter(k => k !== '$if').length) return;
  const prev = {};
  for (const [k, v] of Object.entries(ch)) if (k !== '$if') { prev[k] = cur[k]; cur[k] = v; }
  try { await persistAny(id, allow, ch, tries + 1); } catch (e) { Object.assign(cur, prev); throw e; }
}

// The fields of a change that still apply to cur: a field with a condition ($if) is dropped when
// the note no longer meets it (for example it was trashed separately on another device).
function applicable(change, cur) {
  const out = {};
  for (const [k, v] of Object.entries(change)) {
    if (k === '$if') continue;
    if (change.$if && k in change.$if && cur[k] !== change.$if[k]) continue;
    out[k] = v;
  }
  // Keep each kept field's condition, so a later conflict still respects it.
  const cond = {};
  for (const k of Object.keys(out)) if (change.$if && k in change.$if) cond[k] = change.$if[k];
  if (Object.keys(cond).length) out.$if = cond;
  return out;
}

// Sync: Dropbox's version replaced ours, but ours only changed these outer fields: apply them again.
export async function applyOuter(id, change, allow = false) {
  const cur = S.notes.get(id);
  if (!cur || !change) return;
  const ch = applicable(change, cur);
  if (!Object.keys(ch).filter(k => k !== '$if').length) return;
  const prev = {};
  for (const [k, v] of Object.entries(ch)) if (k !== '$if') { prev[k] = cur[k]; cur[k] = v; }
  try { await persistAny(id, allow, ch); emit({ type: 'note', id }); }
  catch (e) {
    Object.assign(cur, prev);
    console.warn('Could not re-apply', id, e);
    emit({ type: 'error', message: e.locked ? `A change to “${noteTitle(id)}” was not kept: ${e.message}`
      : `A change to “${noteTitle(id)}” could not be kept, because the note was changed on another device at the same time. Please make it again.` });
  }
}

async function persistAny(id, allow = false, change = null, tries = 0) {
  const rec = S.notes.get(id);
  if (S.plain.has(id)) {
    const t = effTarget(rec, allow);
    if (!t || S.keys.has(t)) return persistNote(id, allow, 'outer', change, tries);
    if (!rec.lid) throw new LockedError(t, 'Unlock the destination first.');
  } else if (allow && rec.lid && !targetLid(rec)) {
    throw new LockedError(rec.lid, 'Unlock this note first.');
  }
  // A note that cannot be read here is saved as it is, unless Dropbox's version arrived meanwhile.
  const gen = S.rgen.get(id) || 0;
  if (await writeItem(path.note(id), rec, () => (S.rgen.get(id) || 0) === gen, { content: false, change, allow })) return;
  if (change) await retryOuter(id, rec, allow, change, tries);
}

// Re-encrypt notes whose lock changed (after a move, lock change or unlock). Skips what cannot be done yet.
// allow: ids of notes the person has just moved out of a lock on this device (see effTarget).
export async function reconcile(allow = null) {
  let n = 0;
  for (const r of [...S.notes.values()]) {
    if (!S.plain.has(r.id)) continue;
    const ok = !!(allow && allow.has(r.id));
    const t = effTarget(r, ok);
    if (consistent(r, t) || (t && !S.keys.has(t))) continue;
    // Only attachments that recently could not be fetched are out of step: try again in 10 minutes,
    // rather than re-saving (and re-uploading) the note at every sync.
    const now = Date.now();
    if ((r.lid || null) === t && r.files.every(f => (f.lid || null) === t || now - (S.failed.get(f.id) || 0) < 10 * 60 * 1000)) continue;
    try { await persistNote(r.id, ok, 'quiet'); n++; emit({ type: 'note', id: r.id, quiet: true }); } catch (e) { console.warn('reconcile', r.id, e); }
  }
  return n;
}

// Notes still in plain text whose notebook has since been locked (for example on another device):
// sync holds these back until they can be encrypted.
export function needsEncryption(d) {
  return !!(d && d.type === 'note' && !d.lid && targetLid(d));
}
// Attachment files of those notes: they wait too.
export function heldFiles() {
  const out = new Set();
  for (const r of S.notes.values()) if (needsEncryption(r)) for (const f of r.files) if (!f.lid) out.add(f.id);
  return out;
}

// What a record from Dropbox would show, if it can be read here (used to tell a real edit from a
// change to pinning, OCR text and so on).
export async function peek(d) {
  if (!d) return null;
  if (!d.lid) return plainOf(d);
  const key = S.keys.get(d.lid);
  if (!key) return null;
  try { return plainOf(await C.decJSON(key, d.enc, 'note:' + (d.aadId || d.id))); } catch { return null; }
}

export async function ensureInbox() {
  const nb = S.notebooks.get(INBOX);
  if (!nb) await createNotebook('Inbox', null, INBOX);
  else if (nb.trashed) { nb.trashed = 0; nb.updated = Date.now(); await writeItem(path.notebook(INBOX), nb); }
  return INBOX;
}

export async function createNote(notebookId, init = {}) {
  if (!notebookId || !S.notebooks.get(notebookId) || S.notebooks.get(notebookId).trashed) notebookId = await ensureInbox();
  const t = Date.now();
  const rec = { id: uid(), type: 'note', notebookId, created: t, updated: t, pinned: false, trashed: 0, ownLid: null, lid: null, files: [] };
  const target = targetLid(rec);
  if (target && !S.keys.has(target)) throw new LockedError(target);
  S.notes.set(rec.id, rec);
  S.plain.set(rec.id, { title: init.title || '', html: init.html || '', tags: init.tags || [], atts: [] });
  await persistNote(rec.id);
  emit({ type: 'note', id: rec.id, created: true });
  return rec.id;
}

export async function saveNote(id, { title, html, tags }) {
  const rec = S.notes.get(id), p = S.plain.get(id);
  if (!rec || !p) throw new LockedError(rec && rec.lid);
  let changed = false;
  if (title !== undefined && title !== p.title) { p.title = title; changed = true; }
  if (html !== undefined) html = applyRenames(id, html);
  if (html !== undefined && html !== p.html) { p.html = html; changed = true; }
  if (tags !== undefined && JSON.stringify(tags) !== JSON.stringify(p.tags)) { p.tags = tags; changed = true; }
  // Attachments removed from the text are kept for 10 minutes (so undo works), then deleted.
  const refd = new Set([...p.html.matchAll(/data-file="([a-z0-9_-]+)"/g)].map(m => m[1]));
  const t = Date.now(), purge = [];
  for (const a of p.atts) {
    if (refd.has(a.id)) { if (a.detached) { delete a.detached; changed = true; } }
    else if (!a.detached) { a.detached = t; changed = true; }
    else if (t - a.detached > 10 * 60 * 1000) purge.push(a.id);
  }
  if (purge.length) { p.atts = p.atts.filter(a => !purge.includes(a.id)); changed = true; }
  if (!changed) return false;
  rec.updated = t;
  await persistNote(id);
  for (const fid of purge) await deleteFileIfUnused(fid);
  emit({ type: 'note', id });
  return true;
}

export async function setPinned(id, pinned) {
  const rec = S.notes.get(id);
  rec.pinned = !!pinned;
  await persistAny(id, false, { pinned: rec.pinned });
  emit({ type: 'note', id });
}

export async function moveNote(id, nbId) {
  const rec = S.notes.get(id), old = rec.notebookId;
  if (old === nbId) return;
  rec.notebookId = nbId;
  try { await persistAny(id, true, { notebookId: nbId }); } catch (e) { rec.notebookId = old; throw e; }
  emit({ type: 'note', id });
}

export async function trashNote(id) {
  const rec = S.notes.get(id);
  rec.trashed = Date.now();
  await persistAny(id, false, { trashed: rec.trashed });
  emit({ type: 'note', id });
}

export async function restoreNote(id) {
  const rec = S.notes.get(id);
  rec.trashed = 0;
  const change = { trashed: 0 };
  if (!S.notebooks.has(rec.notebookId)) change.notebookId = rec.notebookId = await ensureInbox();
  for (const nb of nbChain(rec.notebookId)) {
    if (nb.trashed) { nb.trashed = 0; nb.updated = Date.now(); await writeItem(path.notebook(nb.id), nb); }
  }
  await persistAny(id, false, change);
  emit({ type: 'note', id });
  emit({ type: 'notebook' });
}

export async function deleteNoteForever(id) {
  const rec = S.notes.get(id);
  if (!rec) return;
  S.notes.delete(id); S.plain.delete(id);
  await deleteItem(path.note(id));
  for (const f of rec.files) await deleteFileIfUnused(f.id);
  emit({ type: 'removed', kind: 'note', id });
}

export async function emptyTrash() {
  for (const r of [...S.notes.values()]) if (r.trashed) await deleteNoteForever(r.id);
  let again = true;
  while (again) {
    again = false;
    for (const nb of [...S.notebooks.values()]) {
      if (!nb.trashed) continue;
      const used = [...S.notes.values()].some(r => r.notebookId === nb.id) || [...S.notebooks.values()].some(c => c.parentId === nb.id);
      if (used) continue;
      S.notebooks.delete(nb.id);
      await deleteItem(path.notebook(nb.id));
      again = true;
    }
  }
  emit({ type: 'notebook' });
}

// Conflict: the same note was changed on two devices. Dropbox's version stays; ours becomes a copy.
export async function conflictCopy(d) {
  const id = uid();
  const c = { ...d, id, updated: Date.now(), aadId: d.aadId || d.id, files: d.files.map(f => ({ ...f })) };
  if (!c.lid) { delete c.aadId; c.title = (c.title || 'Untitled') + ' (conflict copy)'; }
  ingest('note', c);
  if (c.lid && S.keys.has(c.lid)) await decryptNote(c).catch(() => {});
  const p = S.plain.get(id), t = targetLid(c);
  if (p && c.lid) p.title = (p.title || 'Untitled') + ' (conflict copy)';
  // Re-encrypt when we can: an encrypted copy gets its own id inside the encryption, and a plain
  // copy whose notebook is now locked must not go to Dropbox in plain text.
  let done = false;
  if (p && (c.lid || (t && S.keys.has(t)))) {
    try { await persistNote(id); done = true; } catch (e) { if (!e.locked) throw e; }
  }
  // Otherwise store it as it is (still encrypted under its old lock, or plain text that sync holds back).
  if (!done) await writeItem(path.note(id), c.lid ? stripPlain(c) : c);
  emit({ type: 'note', id });
  return id;
}

// Keep unsaved typing from the editor as a new note next to the original.
export async function forkNote(id, { title, html, tags }) {
  const rec = S.notes.get(id), cur = S.plain.get(id);
  if (!rec || !cur) throw new LockedError(rec && rec.lid);
  html = applyRenames(id, html || '');
  const refd = new Set([...html.matchAll(/data-file="([a-z0-9_-]+)"/g)].map(m => m[1]));
  const t = Date.now(), nid = uid();
  const atts = cur.atts.filter(a => refd.has(a.id) && rec.files.some(f => f.id === a.id)).map(a => ({ ...a }));
  const c = { id: nid, type: 'note', notebookId: rec.notebookId, created: t, updated: t, pinned: false, trashed: 0,
    ownLid: rec.ownLid || null, lid: rec.lid || null, files: atts.map(a => ({ ...rec.files.find(f => f.id === a.id) })) };
  S.notes.set(nid, c);
  S.plain.set(nid, { title: (title || 'Untitled') + ' (conflict copy)', html, tags: tags || [], atts });
  try { await persistNote(nid); }
  catch (e) {
    if (!e.locked) { S.notes.delete(nid); S.plain.delete(nid); throw e; }
    // Its notebook is locked with a password not entered here: keep it under the note's own lock.
    c.ownLid = rec.lid || null;
    try {
      if (c.ownLid) await persistNote(nid);
      else { const p = S.plain.get(nid); await writeItem(path.note(nid), { ...c, title: p.title, html: p.html, tags: p.tags, atts: p.atts }); }
    } catch (e2) { S.notes.delete(nid); S.plain.delete(nid); throw e2; }
  }
  emit({ type: 'note', id: nid, created: true });
  return nid;
}

// Find an attachment by file id in any note that can be read (used when pasting between notes).
export function findAttachment(fid) {
  for (const [nid, p] of S.plain) {
    const a = p.atts.find(x => x.id === fid);
    const f = a && S.notes.get(nid) && S.notes.get(nid).files.find(x => x.id === fid);
    if (a && f) return { noteId: nid, att: a, file: f };
  }
  return null;
}

export function mergeNotebook(l, r) {
  const m = { ...((l.updated || 0) > (r.updated || 0) ? l : r) };
  const src = (l.lockChanged || 0) > (r.lockChanged || 0) ? l : r;
  m.lid = src.lid || null;
  m.lockChanged = src.lockChanged || 0;
  m.updated = Math.max(l.updated || 0, r.updated || 0);
  return m;
}

// ---------- attachments ----------

const OCR_TYPES = /^(image\/(png|jpe?g|gif|webp|bmp)|application\/pdf|text\/)/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|log|xml|html?)$/i;
export function ocrEligible(type, name) { return OCR_TYPES.test(type || '') || TEXT_EXT.test(name || ''); }

export async function readFileBytes(fid, lid) {
  const r = await db.get('files', path.file(fid));
  let blob = r && r.blob;
  if (!blob) {
    if (!hooks.fetchFile) throw new Error('This attachment is not on this device yet. Connect to Dropbox to fetch it.');
    blob = await hooks.fetchFile(path.file(fid));
  }
  const buf = await blob.arrayBuffer();
  if (!lid) return buf;
  const key = S.keys.get(lid);
  if (!key) throw new LockedError(lid);
  return C.decBytes(key, buf, 'file:' + fid);
}

// The bytes of a file exactly as stored in Dropbox (still encrypted if it is locked).
export async function readRawFile(fid) {
  const r = await db.get('files', path.file(fid));
  if (r && r.blob) return r.blob.arrayBuffer();
  if (!hooks.fetchFile) throw new Error('This attachment is not on this device yet. Connect to Dropbox to fetch it.');
  return (await hooks.fetchFile(path.file(fid))).arrayBuffer();
}

export function attachment(noteId, attId) {
  const p = S.plain.get(noteId), rec = S.notes.get(noteId);
  const a = p && p.atts.find(x => x.id === attId);
  const f = rec && rec.files.find(x => x.id === attId);
  return a && f ? { att: a, file: f } : null;
}

export async function readAttachment(noteId, attId) {
  const x = attachment(noteId, attId);
  if (!x) throw new Error('Attachment not found');
  return readFileBytes(attId, x.file.lid);
}

// Types that are safe to show from a blob URL in this origin. Everything else downloads as a file,
// so an HTML or SVG attachment can never run script inside the app.
const VIEWABLE = /^(image\/(png|jpe?g|gif|webp|bmp|avif)|application\/pdf|text\/plain)$/;
export function viewableType(t) { return VIEWABLE.test(t || '') ? t : 'application/octet-stream'; }

export async function attachmentURL(noteId, attId) {
  if (S.urls.has(attId)) return S.urls.get(attId);
  const x = attachment(noteId, attId);
  if (!x) throw new Error('Attachment not found');
  const buf = await readFileBytes(attId, x.file.lid);
  if (S.urls.has(attId)) return S.urls.get(attId);
  const url = URL.createObjectURL(new Blob([buf], { type: viewableType(x.att.type) }));
  S.urls.set(attId, url);
  return url;
}

export async function addAttachment(noteId, file) {
  const rec = S.notes.get(noteId), p = S.plain.get(noteId);
  if (!rec || !p) throw new LockedError(rec && rec.lid);
  if (file.size > MAX_FILE) throw new Error(`${file.name} is larger than 100 MB.`);
  const target = targetLid(rec);
  const key = target ? S.keys.get(target) : null;
  if (target && !key) throw new LockedError(target);
  const id = uid();
  const bytes = new Uint8Array(await file.arrayBuffer());
  await putFile(id, target ? await C.encBytes(key, bytes, 'file:' + id) : bytes);
  const name = (file.name || 'pasted-image.png').slice(0, 200);
  const type = file.type || '';
  const att = { id, name, type, size: bytes.byteLength, added: Date.now(), ocr: '', ocrStatus: ocrEligible(type, name) ? 'pending' : 'none' };
  p.atts.push(att);
  rec.files.push({ id, lid: target });
  S.urls.set(id, URL.createObjectURL(new Blob([bytes], { type: viewableType(type) })));
  rec.updated = Date.now();
  await persistNote(noteId);
  return att;
}

export async function setAttachmentText(noteId, attId, text, status) {
  const p = S.plain.get(noteId);
  const a = p && p.atts.find(x => x.id === attId);
  if (!a) return false;
  a.ocr = String(text || '').slice(0, 100000);
  a.ocrStatus = status;
  await persistNote(noteId, false, 'background');
  emit({ type: 'note', id: noteId, quiet: true });
  return true;
}

// ---------- notebooks ----------

export async function createNotebook(name, parentId = null, id = uid()) {
  const t = Date.now();
  const nb = { id, type: 'notebook', name: String(name || '').trim().slice(0, 120) || 'Untitled notebook', parentId: parentId || null, lid: null, lockChanged: 0, created: t, updated: t, trashed: 0 };
  S.notebooks.set(id, nb);
  await writeItem(path.notebook(id), nb);
  emit({ type: 'notebook', id });
  return nb;
}

export async function renameNotebook(id, name) {
  const nb = S.notebooks.get(id);
  nb.name = String(name || '').trim().slice(0, 120) || nb.name;
  nb.updated = Date.now();
  await writeItem(path.notebook(id), nb);
  emit({ type: 'notebook', id });
}

// Apply a change to the notebook tree, then re-encrypt every readable note whose lock changed.
// If a note would need a lock that is not unlocked, undo the change and report it.
async function restructure(mutate, revert, save) {
  const before = new Map([...S.notes.values()].map(r => [r.id, targetLid(r)]));
  mutate();
  const changed = new Set();
  for (const r of S.notes.values()) {
    const t = targetLid(r);
    if (t !== before.get(r.id)) changed.add(r.id);
    if (!S.plain.has(r.id)) {
      if (changed.has(r.id) && r.lid && !t) { revert(); throw new LockedError(r.lid, `${lockLabel(r.lid)} has locked notes in it. Unlock them first.`); }
      continue;
    }
    if (changed.has(r.id) && !consistent(r, effTarget(r, true)) && t && !S.keys.has(t)) { revert(); throw new LockedError(t, 'Unlock the destination first.'); }
  }
  await save();
  await reconcile(changed);
}

export async function moveNotebook(id, parentId) {
  const nb = S.notebooks.get(id);
  if (parentId && descendants(id).has(parentId)) throw new Error('A notebook cannot go inside itself.');
  const old = nb.parentId;
  await restructure(() => { nb.parentId = parentId || null; nb.updated = Date.now(); }, () => { nb.parentId = old; },
    () => writeItem(path.notebook(id), nb));
  emit({ type: 'notebook', id });
}

export async function trashNotebook(id) {
  const t = Date.now();
  const ids = descendants(id);
  for (const nid of ids) { const nb = S.notebooks.get(nid); nb.trashed = t; nb.updated = t; await writeItem(path.notebook(nid), nb); }
  for (const r of [...S.notes.values()]) if (ids.has(r.notebookId) && !r.trashed) { r.trashed = t; await persistAny(r.id, false, { trashed: t }); }
  emit({ type: 'notebook', id });
}

export async function restoreNotebook(id) {
  const nb = S.notebooks.get(id);
  const t = nb.trashed;
  for (const x of nbChain(nb.parentId)) if (x.trashed) { x.trashed = 0; await writeItem(path.notebook(x.id), x); }
  for (const nid of descendants(id)) {
    const n = S.notebooks.get(nid);
    if (n.trashed === t) { n.trashed = 0; n.updated = Date.now(); await writeItem(path.notebook(nid), n); }
  }
  const ids = descendants(id);
  for (const r of [...S.notes.values()]) if (ids.has(r.notebookId) && r.trashed === t) { r.trashed = 0; await persistAny(r.id, false, { trashed: 0, $if: { trashed: t } }); }
  emit({ type: 'notebook', id });
}

// ---------- locks ----------

async function newLock(password, hint) {
  const { lock, key } = await C.createLock(password, hint);
  S.locks.set(lock.id, lock);
  S.keys.set(lock.id, key);
  await writeItem(path.lock(lock.id), lock);
  return lock.id;
}

// password null removes the lock. Changing or removing needs the current lock open.
export async function setNotebookLock(id, password, hint) {
  const nb = S.notebooks.get(id);
  if (nb.lid && !S.keys.has(nb.lid)) throw new LockedError(nb.lid);
  const lid = password ? await newLock(password, hint) : null;
  const old = nb.lid, oldC = nb.lockChanged;
  await restructure(() => { nb.lid = lid; nb.lockChanged = Date.now(); nb.updated = Date.now(); },
    () => { nb.lid = old; nb.lockChanged = oldC; }, () => writeItem(path.notebook(id), nb));
  emit({ type: 'notebook', id });
}

export async function setNoteLock(id, password, hint) {
  const rec = S.notes.get(id);
  if (!S.plain.has(id)) throw new LockedError(rec.lid);
  const lid = password ? await newLock(password, hint) : null;
  const old = rec.ownLid;
  rec.ownLid = lid;
  try { await persistNote(id, true, 'outer', { ownLid: lid }); } catch (e) { rec.ownLid = old; throw e; }
  emit({ type: 'note', id });
}

export async function unlock(lid, password) {
  const lock = S.locks.get(lid);
  if (!lock) throw new Error('The password record for this lock has not arrived from Dropbox yet. Sync, then try again.');
  const key = await C.openLock(lock, password);
  if (!key) return false;
  S.keys.set(lid, key);
  for (const r of S.notes.values()) if (r.lid === lid) await decryptNote(r).catch(e => console.warn('decrypt', r.id, e));
  await reconcile();
  emit({ type: 'unlocked', lid });
  return true;
}

export function lock(lid) {
  if (!S.keys.delete(lid)) return;
  for (const r of S.notes.values()) {
    if (r.lid === lid) S.plain.delete(r.id);
    for (const f of r.files) if (f.lid === lid && S.urls.has(f.id)) { URL.revokeObjectURL(S.urls.get(f.id)); S.urls.delete(f.id); }
  }
  emit({ type: 'locked', lid });
}

export function lockAll() { for (const lid of [...S.keys.keys()]) lock(lid); }

// Where a lock is used, for messages such as "Notebook 'Health' is locked".
export function lockLabel(lid) {
  for (const nb of S.notebooks.values()) if (nb.lid === lid) return `Notebook “${nb.name}”`;
  for (const r of S.notes.values()) if (r.ownLid === lid) return 'This note';
  return 'This item';
}
