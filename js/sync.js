// Two-way sync between IndexedDB and a remote store (Dropbox, or a simulated one for testing).
// Pull: apply what changed remotely since the last cursor. Push: upload dirty records with the
// revision they were based on, so a change made on another device is never silently overwritten.

import { db } from './db.js';
import * as V from './vault.js';

const listeners = new Set();
export const Sync = { remote: null, status: 'local', lastSync: 0, error: null, progress: null };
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
      await push();
      await V.reconcile();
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
  for (;;) {
    let res;
    try {
      res = cursor ? await R.listContinue(cursor) : await R.listAll();
    } catch (e) {
      if (e.reset && cursor) { cursor = null; continue; }
      throw e;
    }
    const entries = res.entries.filter(e => V.parsePath(e.path)).sort((a, b) => ORDER(a.path) - ORDER(b.path));
    Sync.progress = { done: 0, total: entries.length }; emit();
    // Locks and notebooks first so notes can be placed and opened as they arrive.
    for (const group of [0, 1, 2, 3]) {
      await pool(entries.filter(e => ORDER(e.path) === group), 6, async e => {
        await applyEntry(e);
        Sync.progress.done++;
        if (Sync.progress.done % 10 === 0) emit();
      });
    }
    if (!cursor) await dropMissing(new Set(res.entries.map(e => e.path)), res.hasMore);
    cursor = res.cursor;
    await db.put('meta', cursor, 'cursor');
    if (!res.hasMore) break;
  }
}

// After a full listing, anything we had uploaded before that is no longer in Dropbox was deleted there.
let fullSeen = null;
async function dropMissing(seen, more) {
  fullSeen = fullSeen ? new Set([...fullSeen, ...seen]) : seen;
  if (more) return;
  const all = fullSeen; fullSeen = null;
  for (const st of ['items', 'files']) {
    for (const r of await db.all(st)) {
      if (r.rev && !r.dirty && !all.has(r.path)) {
        await db.del(st, r.path);
        const pp = V.parsePath(r.path);
        if (st === 'items' && pp) await V.applyRemote(pp.kind, pp.id, null);
      }
    }
  }
}

async function applyEntry(e) {
  const R = Sync.remote;
  const pp = V.parsePath(e.path);
  const isFile = pp.kind === 'file';
  const store = isFile ? 'files' : 'items';
  const cur = await db.get(store, e.path);

  if (e.deleted) {
    if (!cur) return;
    if (cur.dirty && !cur.deleted) { await db.update(store, e.path, c => (c ? { ...c, rev: null } : undefined)); return; }
    await db.del(store, e.path);
    if (!isFile) await V.applyRemote(pp.kind, pp.id, null);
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
    if (c && c.dirty) { local = c; return undefined; }
    return { path: e.path, data, rev, dirty: false, deleted: false, v: c ? c.v || 0 : 0 };
  });
  if (local) await resolveConflict(pp, local, data, rev);
  else await V.applyRemote(pp.kind, pp.id, data);
}

const contentKey = d => JSON.stringify([d.title, d.html, d.tags, d.atts, d.enc, d.lid, d.ownLid]);

async function resolveConflict(pp, local, remoteData, remoteRev) {
  const p = local.path;
  const takeRemote = async () => {
    await db.update('items', p, c => ({ path: p, data: remoteData, rev: remoteRev, dirty: false, deleted: false, v: c ? c.v || 0 : 0 }));
    await V.applyRemote(pp.kind, pp.id, remoteData);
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
  if (contentKey(local.data) === contentKey(remoteData)) {
    // Same content; only outer fields differ. Keep the newer whole record.
    if ((local.data.updated || 0) > (remoteData.updated || 0)) {
      await db.update('items', p, c => ({ ...c, rev: remoteRev, dirty: true }));
      return;
    }
    return takeRemote();
  }
  const mine = local.data;
  await takeRemote();
  await V.conflictCopy(mine);
}

async function push() {
  const R = Sync.remote;
  for (const f of (await db.all('files')).filter(x => x.dirty)) {
    if (f.deleted) {
      if (f.rev) await R.remove(f.path);
      await db.update('files', f.path, c => (c && c.deleted ? null : undefined));
      continue;
    }
    if (!f.blob) continue;
    let rev;
    try { rev = (await R.upload(f.path, f.blob, null)).rev; } catch (e) {
      if (!e.conflict) throw e;
      rev = (await R.meta(f.path)).rev; // already there from an earlier, interrupted upload
    }
    await db.update('files', f.path, c => (c && !c.deleted ? { ...c, rev, dirty: false } : undefined));
  }

  const items = (await db.all('items')).filter(x => x.dirty).sort((a, b) => ORDER(a.path) - ORDER(b.path));
  for (const it of items) {
    if (it.deleted) {
      if (it.rev) await R.remove(it.path);
      await db.update('items', it.path, c => (c && c.deleted && c.v === it.v ? null : undefined));
      continue;
    }
    try {
      const { rev } = await R.upload(it.path, new Blob([JSON.stringify(it.data)], { type: 'application/json' }), it.rev);
      await db.update('items', it.path, c => (!c ? undefined : c.v === it.v ? { ...c, rev, dirty: false } : { ...c, rev }));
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
}

// Disconnect: forget the cursor and every revision, so a later connection starts cleanly.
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
