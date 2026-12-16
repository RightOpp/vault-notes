// Two-way sync between IndexedDB and a remote store (Dropbox, or a simulated one for testing).
// Pull: apply what changed remotely since the last cursor. Push: upload dirty records with the
// revision they were based on, so a change made on another device is never silently overwritten.

import { db } from './db.js';
import * as V from './vault.js';

const listeners = new Set();
export const Sync = { remote: null, status: 'local', lastSync: 0, error: null, progress: null, held: 0 };
export function onSync(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { for (const f of listeners) { try { f(Sync); } catch (e) { console.error(e); } } }

let running = null, again = false, timer = null;

export function setRemote(r) {
  Sync.remote = r;
  Sync.status = r ? 'idle' : 'local';
  Sync.error = null;
  emit();
  if (r) schedule(100);
}

export function schedule(ms = 2000) {
  if (!Sync.remote) return;
  clearTimeout(timer);
  timer = setTimeout(run, ms);
}

export async function fetchFile(p) {
  if (!Sync.remote) throw new Error('This attachment is not on this device yet. Connect to Dropbox to fetch it.');
  const { blob, rev } = await Sync.remote.download(p);
  await db.update('files', p, c => ({ path: p, dirty: false, deleted: false, size: blob.size, ...(c || {}), blob, rev: (c && c.rev) || rev }));
  return blob;
}

export function run() {
  if (!Sync.remote) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    Sync.status = 'syncing'; Sync.error = null; emit();
    try {
      await pull();
      // Encrypt anything that has to be encrypted (a notebook locked elsewhere) before uploading.
      await V.reconcile();
      await push();
      Sync.lastSync = Date.now();
      Sync.status = (await pendingCount()) ? 'pending' : 'ok';
    } catch (e) {
      console.error('Sync failed', e);
      Sync.error = e;
      Sync.status = navigator.onLine === false ? 'offline' : (e.auth ? 'auth' : 'error');
    } finally {
      Sync.progress = null;
      running = null;
      emit();
      if (again) { again = false; schedule(300); }
    }
  })();
  return running;
}

// Resolves when no sync is running (used before disconnecting).
export async function idle() {
  clearTimeout(timer);
  while (running) { again = false; await running.catch(() => {}); }
}

export async function pendingCount() {
  const a = (await db.all('items')).filter(x => x.dirty).length;
  const b = (await db.all('files')).filter(x => x.dirty).length;
  return a + b;
}

const ORDER = p => (p.startsWith('locks/') ? 0 : p.startsWith('notebooks/') ? 1 : p.startsWith('notes/') ? 2 : 3);

async function pool(list, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const x = list[i++]; await fn(x); }
  });
  await Promise.all(workers);
}

async function pull() {
  const R = Sync.remote;
  let cursor = await db.get('meta', 'cursor');
  // A full listing (first sync, or after Dropbox reset the cursor) may come in several pages.
  // Only when the last page is in can we tell what was deleted in Dropbox meanwhile.
  let full = !cursor, seen = new Set();
  for (;;) {
    let res;
    try {
      res = cursor ? await R.listContinue(cursor) : await R.listAll();
    } catch (e) {
      if (e.reset && cursor && !full) { cursor = null; full = true; seen = new Set(); continue; }
      throw e;
    }
    const entries = res.entries.filter(e => V.parsePath(e.path)).sort((a, b) => ORDER(a.path) - ORDER(b.path));
    if (full) for (const e of res.entries) if (!e.deleted) seen.add(e.path);
    Sync.progress = { done: 0, total: entries.length }; emit();
    // Locks and notebooks first so notes can be placed and opened as they arrive.
    for (const group of [0, 1, 2, 3]) {
      await pool(entries.filter(e => ORDER(e.path) === group), 6, async e => {
        await applyEntry(e);
        Sync.progress.done++;
        if (Sync.progress.done % 10 === 0) emit();
      });
    }
    cursor = res.cursor;
    if (!res.hasMore) {
      if (full) await dropMissing(seen);
      await db.put('meta', cursor, 'cursor');
      break;
    }
    if (!full) await db.put('meta', cursor, 'cursor');
  }
}

// After a full listing: anything uploaded before that is no longer in Dropbox was deleted there.
async function dropMissing(seen) {
  for (const r of await db.all('items')) {
    if (!r.rev || seen.has(r.path)) continue;
    if (r.dirty && !r.deleted) { await db.update('items', r.path, c => (c ? { ...c, rev: null } : undefined)); continue; }
    const pp = V.parsePath(r.path);
    if (pp && !r.deleted) V.incoming(pp.kind, pp.id);
    await db.del('items', r.path);
    if (pp && !r.deleted) await V.applyRemote(pp.kind, pp.id, null);
  }
  for (const r of await db.all('files')) {
    if (!r.rev || seen.has(r.path)) continue;
    await remoteFileGone(r);
  }
}

// A file was deleted in Dropbox. If a note here still uses it, upload it again; otherwise forget it.
async function remoteFileGone(cur) {
  const pp = V.parsePath(cur.path);
  if (!cur.deleted && cur.blob && pp && V.isFileReferenced(pp.id)) {
    await db.update('files', cur.path, c => (c ? { ...c, rev: null, dirty: true, deleted: false } : undefined));
  } else {
    await db.del('files', cur.path);
  }
}

// Fetch one record from Dropbox and apply it, replacing whatever is here.
async function takeFromRemote(p) {
  const pp = V.parsePath(p);
  let got;
  try { got = await Sync.remote.download(p); } catch (e) {
    if (!e.notFound) throw e;
    await db.del('items', p);
    await V.applyRemote(pp.kind, pp.id, null);
    return;
  }
  let data = null;
  try { data = JSON.parse(await got.blob.text()); } catch { /* unreadable */ }
  if (!data || !V.validRecord(pp.kind, pp.id, data)) { await db.del('items', p); return; }
  await db.update('items', p, c => { V.incoming(pp.kind, pp.id); return { path: p, data, rev: got.rev, dirty: false, deleted: false, v: c ? c.v || 0 : 0 }; });
  await V.applyRemote(pp.kind, pp.id, data);
}

async function applyEntry(e) {
  const R = Sync.remote;
  const pp = V.parsePath(e.path);
  const isFile = pp.kind === 'file';
  const store = isFile ? 'files' : 'items';
  const cur = await db.get(store, e.path);

  if (e.deleted) {
    if (!cur) return;
    if (isFile) { await remoteFileGone(cur); return; }
    if (cur.dirty && !cur.deleted) { await db.update(store, e.path, c => (c ? { ...c, rev: null } : undefined)); return; }
    V.incoming(pp.kind, pp.id);
    await db.del(store, e.path);
    await V.applyRemote(pp.kind, pp.id, null);
    return;
  }
  if (cur && cur.rev === e.rev) return;

  if (isFile) {
    // Files never change once written, so a matching path means the same bytes.
    await db.update('files', e.path, c => {
      if (c && c.deleted) return undefined;
      if (c) return { ...c, rev: e.rev, dirty: false };
      return { path: e.path, blob: null, rev: e.rev, dirty: false, deleted: false, size: e.size };
    });
    return;
  }

  const { blob, rev } = await R.download(e.path);
  let data;
  try { data = JSON.parse(await blob.text()); } catch { return; }
  if (!V.validRecord(pp.kind, pp.id, data)) return;
  let local = null;
  await db.update('items', e.path, c => {
    if (c && c.dirty) { local = c; return undefined; } // resolveConflict marks it if it takes Dropbox's
    V.incoming(pp.kind, pp.id);
    return { path: e.path, data, rev, dirty: false, deleted: false, v: c ? c.v || 0 : 0 };
  });
  if (local) await resolveConflict(pp, local, data, rev);
  else await V.applyRemote(pp.kind, pp.id, data);
}

const contentKey = d => JSON.stringify([d.title, d.html, d.tags, d.atts, d.enc, d.lid, d.ownLid]);

async function resolveConflict(pp, local, remoteData, remoteRev, depth = 0) {
  const p = local.path;
  const takeRemote = async () => {
    // If something was saved here since this conflict was looked at, look again with that save.
    let newer = null;
    await db.update('items', p, c => {
      if (c && c.dirty && c.v !== local.v && depth < 3) { newer = c; return undefined; }
      V.incoming(pp.kind, pp.id);
      return { path: p, data: remoteData, rev: remoteRev, dirty: false, deleted: false, v: c ? c.v || 0 : 0 };
    });
    if (newer) { await resolveConflict(pp, newer, remoteData, remoteRev, depth + 1); return false; }
    await V.applyRemote(pp.kind, pp.id, remoteData);
    return true;
  };
  if (pp.kind === 'lock') return takeRemote();
  if (pp.kind === 'notebook') {
    if (local.deleted) return takeRemote();
    const merged = V.mergeNotebook(local.data, remoteData);
    await db.update('items', p, c => ({ path: p, data: merged, rev: remoteRev, dirty: true, deleted: false, v: (c ? c.v || 0 : 0) + 1 }));
    await V.applyRemote('notebook', pp.id, merged);
    return;
  }
  // notes
  if (local.deleted) return takeRemote();
  if (local.cdirty === false) {
    // Only pinning, trash, notebook or own lock changed here: take Dropbox's version and redo those.
    if (!(await takeRemote())) return;
    if (local.changes && Object.keys(local.changes).length) await V.applyOuter(pp.id, local.changes, !!local.changesAllow);
    return;
  }
  if (contentKey(local.data) === contentKey(remoteData)) {
    // Same content; only outer fields differ. Keep the newer whole record.
    if ((local.data.updated || 0) > (remoteData.updated || 0)) {
      await db.update('items', p, c => ({ ...c, rev: remoteRev, dirty: true }));
      return;
    }
    return takeRemote();
  }
  const mine = local.data;
  if (!(await takeRemote())) return;
  await V.conflictCopy(mine);
}

async function push() {
  const R = Sync.remote;
  // 1. New attachment files, so every note uploaded next can find its files. Files of notes that
  // wait for encryption (see below) wait with them: they are not encrypted yet either.
  const heldF = V.heldFiles();
  let heldFiles = 0;
  for (const f of (await db.all('files')).filter(x => x.dirty && !x.deleted)) {
    if (!f.blob) continue;
    const pp = V.parsePath(f.path);
    if (pp && heldF.has(pp.id)) { heldFiles++; continue; }
    let rev;
    try { rev = (await R.upload(f.path, f.blob, null)).rev; } catch (e) {
      if (!e.conflict) throw e;
      rev = (await R.meta(f.path)).rev; // already there from an earlier, interrupted upload
    }
    await db.update('files', f.path, c => (c && !c.deleted ? { ...c, rev, dirty: false } : undefined));
  }

  // 2. Records.
  let held = 0;
  const items = (await db.all('items')).filter(x => x.dirty).sort((a, b) => ORDER(a.path) - ORDER(b.path));
  for (const it of items) {
    if (it.deleted) {
      if (it.rev) {
        try { await R.remove(it.path, it.rev); } catch (e) {
          if (!e.conflict) throw e;
          // Changed on another device after we deleted it here: the change wins.
          await takeFromRemote(it.path);
          again = true;
          continue;
        }
      }
      await db.update('items', it.path, c => (c && c.deleted && c.v === it.v ? null : undefined));
      continue;
    }
    // Plain text whose notebook is now locked waits until it can be encrypted.
    if (V.needsEncryption(it.data)) { held++; continue; }
    try {
      const { rev } = await R.upload(it.path, new Blob([JSON.stringify(it.data)], { type: 'application/json' }), it.rev);
      await db.update('items', it.path, c => (!c ? undefined : c.v === it.v ? { ...c, rev, dirty: false, cdirty: false, changes: null } : { ...c, rev }));
    } catch (e) {
      if (!e.conflict) throw e;
      const pp = V.parsePath(it.path);
      let remote;
      try { remote = await R.download(it.path); } catch (e2) {
        if (e2.notFound) { await db.update('items', it.path, c => (c ? { ...c, rev: null } : undefined)); again = true; continue; }
        throw e2;
      }
      let data = null;
      try { data = JSON.parse(await remote.blob.text()); } catch { /* unreadable remote: keep ours */ }
      if (!data || !V.validRecord(pp.kind, pp.id, data)) {
        await db.update('items', it.path, c => (c ? { ...c, rev: remote.rev } : undefined));
        again = true;
        continue;
      }
      const local = await db.get('items', it.path);
      await resolveConflict(pp, local, data, remote.rev);
      again = true;
    }
  }
  Sync.held = held;
  Sync.heldFiles = heldFiles;

  // 3. Attachment deletions, last, and only if no note here uses the file any more.
  for (const f of (await db.all('files')).filter(x => x.dirty && x.deleted)) {
    const pp = V.parsePath(f.path);
    if (pp && V.isFileReferenced(pp.id)) {
      await db.update('files', f.path, c => (c ? { ...c, deleted: false, dirty: !c.rev } : undefined));
      continue;
    }
    if (f.rev) {
      try { await R.remove(f.path, null); } catch (e) { if (!e.conflict) throw e; }
    }
    await db.update('files', f.path, c => (c && c.deleted ? null : undefined));
  }
}

// Disconnect: forget the cursor, so a later connection lists everything again (revisions are kept).
export async function forget() {
  await db.del('meta', 'cursor');
  Sync.lastSync = 0;
}

// Free space on a phone: drop downloaded attachment bytes that are safely in Dropbox.
export async function evictFiles() {
  let n = 0, bytes = 0;
  for (const f of await db.all('files')) {
    if (f.blob && f.rev && !f.dirty) { bytes += f.blob.size; n++; await db.update('files', f.path, c => (c ? { ...c, blob: null } : undefined)); }
  }
  return { n, bytes };
}
