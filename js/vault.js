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
};

export const hooks = { fetchFile: null, changed: () => {} };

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

export function validRecord(kind, id, d) {
  if (!d || typeof d !== 'object' || d.id !== id || d.type !== kind) return false;
  if (kind === 'note') return typeof d.notebookId === 'string' && Array.isArray(d.files) && (!d.lid || typeof d.enc === 'string');
  if (kind === 'notebook') return typeof d.name === 'string';
  if (kind === 'lock') return typeof d.salt === 'string' && typeof d.check === 'string' && Number.isInteger(d.iter);
  return false;
}

const str = v => (typeof v === 'string' ? v : '');
const arr = v => (Array.isArray(v) ? v : []);
function plainOf(d) {
  return {
    title: str(d.title), html: str(d.html),
    tags: arr(d.tags).filter(t => typeof t === 'string'),
    atts: arr(d.atts).filter(a => a && typeof a.id === 'string').map(a => ({ ...a })),
  };
}

// ---------- persistence ----------

async function writeItem(p, data) {
  await db.update('items', p, c => ({ path: p, data, rev: c ? c.rev : null, dirty: true, deleted: false, v: (c ? c.v || 0 : 0) + 1 }));
  hooks.changed();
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
async function deleteFileIfUnused(fid) {
  for (const r of S.notes.values()) if (r.files.some(f => f.id === fid)) return;
  const u = S.urls.get(fid);
  if (u) { URL.revokeObjectURL(u); S.urls.delete(fid); }
  await db.update('files', path.file(fid), c => (!c ? undefined : c.rev ? { ...c, blob: null, deleted: true, dirty: true } : null));
  hooks.changed();
}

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
export async function applyRemote(kind, id, d) {
  if (!d) {
    if (kind === 'note') { S.notes.delete(id); S.plain.delete(id); }
    else if (kind === 'notebook') S.notebooks.delete(id);
    else if (kind === 'lock') S.locks.delete(id);
    emit({ type: 'removed', kind, id });
    return;
  }
  ingest(kind, d);
  if (kind === 'note' && d.lid && S.keys.has(d.lid)) await decryptNote(d).catch(e => console.warn('decrypt', e));
  emit({ type: 'remote', kind, id });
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

async function persistNote(id) {
  const rec = S.notes.get(id), p = S.plain.get(id);
  if (!rec || !p) throw new LockedError(rec && rec.lid);
  const target = targetLid(rec);
  const key = target ? S.keys.get(target) : null;
  if (target && !key) throw new LockedError(target, 'Unlock the destination first.');
  const files = [], drop = [];
  for (const a of p.atts) {
    const f = rec.files.find(x => x.id === a.id) || { id: a.id, lid: null };
    if ((f.lid || null) === target) { files.push({ id: f.id, lid: target }); continue; }
    try {
      const bytes = new Uint8Array(await readFileBytes(f.id, f.lid));
      const nid = uid();
      await putFile(nid, target ? await C.encBytes(key, bytes, 'file:' + nid) : bytes);
      const u = S.urls.get(a.id);
      if (u) { S.urls.delete(a.id); S.urls.set(nid, u); }
      p.html = p.html.split(`data-file="${a.id}"`).join(`data-file="${nid}"`);
      drop.push(a.id);
      a.id = nid;
      files.push({ id: nid, lid: target });
    } catch (e) {
      console.warn('Attachment re-encryption deferred', e);
      files.push({ id: f.id, lid: f.lid || null });
    }
  }
  const out = {
    id, type: 'note', notebookId: rec.notebookId, created: rec.created, updated: rec.updated,
    pinned: !!rec.pinned, trashed: rec.trashed || 0, ownLid: rec.ownLid || null, files, lid: target,
  };
  if (target) out.enc = await C.encJSON(key, p, 'note:' + id);
  else Object.assign(out, { title: p.title, html: p.html, tags: p.tags, atts: p.atts });
  S.notes.set(id, out);
  await writeItem(path.note(id), out);
  for (const fid of drop) await deleteFileIfUnused(fid);
  return out;
}

// Saves outer fields (pinned, trashed, notebook). Re-encrypts if the note can be read.
async function persistAny(id) {
  if (S.plain.has(id)) {
    const rec = S.notes.get(id), t = targetLid(rec);
    if (!t || S.keys.has(t)) return persistNote(id);
    if (!rec.lid) throw new LockedError(t, 'Unlock the destination first.');
  }
  await writeItem(path.note(id), S.notes.get(id));
}

// Re-encrypt notes whose lock changed (after a move, lock change or unlock). Skips what cannot be done yet.
export async function reconcile() {
  let n = 0;
  for (const r of [...S.notes.values()]) {
    if (!S.plain.has(r.id)) continue;
    const t = targetLid(r);
    if (consistent(r, t) || (t && !S.keys.has(t))) continue;
    try { await persistNote(r.id); n++; emit({ type: 'note', id: r.id, quiet: true }); } catch (e) { console.warn('reconcile', r.id, e); }
  }
  return n;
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
  await persistAny(id);
  emit({ type: 'note', id });
}

export async function moveNote(id, nbId) {
  const rec = S.notes.get(id), old = rec.notebookId;
  if (old === nbId) return;
  rec.notebookId = nbId;
  try { await persistAny(id); } catch (e) { rec.notebookId = old; throw e; }
  emit({ type: 'note', id });
}

export async function trashNote(id) {
  const rec = S.notes.get(id);
  rec.trashed = Date.now();
  await persistAny(id);
  emit({ type: 'note', id });
}

export async function restoreNote(id) {
  const rec = S.notes.get(id);
  rec.trashed = 0;
  if (!S.notebooks.has(rec.notebookId)) rec.notebookId = await ensureInbox();
  for (const nb of nbChain(rec.notebookId)) {
    if (nb.trashed) { nb.trashed = 0; nb.updated = Date.now(); await writeItem(path.notebook(nb.id), nb); }
  }
  await persistAny(id);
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
  await writeItem(path.note(id), c);
  emit({ type: 'note', id });
  return id;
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
  let blob = r && !r.deleted && r.blob;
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
  await persistNote(noteId);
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
  mutate();
  for (const r of S.notes.values()) {
    if (!S.plain.has(r.id)) continue;
    const t = targetLid(r);
    if (!consistent(r, t) && t && !S.keys.has(t)) { revert(); throw new LockedError(t, 'Unlock the destination first.'); }
  }
  await save();
  await reconcile();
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
  for (const r of [...S.notes.values()]) if (ids.has(r.notebookId) && !r.trashed) { r.trashed = t; await persistAny(r.id); }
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
  for (const r of [...S.notes.values()]) if (ids.has(r.notebookId) && r.trashed === t) { r.trashed = 0; await persistAny(r.id); }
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
  try { await persistNote(id); } catch (e) { rec.ownLid = old; throw e; }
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
