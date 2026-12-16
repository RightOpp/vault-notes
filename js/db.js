// IndexedDB wrapper. One database per device profile.
// Stores:
//   items  {path, data, rev, dirty, deleted, v}   notes, notebooks and lock records (JSON)
//   files  {path, blob, rev, dirty, deleted, size} attachment bytes (encrypted when locked)
//   meta   key -> value                            sync cursor and similar

export const DEVICE = (new URLSearchParams(location.search).get('device') || '').replace(/[^a-z0-9]/gi, '').slice(0, 12);
export const DB_NAME = 'vault-notes' + (DEVICE ? '-' + DEVICE : '');

let dbp = null;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'path' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'path' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

function run(store, mode, fn) {
  return open().then(d => new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Transaction aborted'));
  }));
}

export const db = {
  get: (st, k) => run(st, 'readonly', s => s.get(k)),
  put: (st, v, k) => run(st, 'readwrite', s => (k === undefined ? s.put(v) : s.put(v, k))),
  del: (st, k) => run(st, 'readwrite', s => s.delete(k)),
  all: st => run(st, 'readonly', s => s.getAll()),
  // Atomic read-modify-write. fn(current) returns the new value, null to delete, or undefined to leave alone.
  update: (st, k, fn) => open().then(d => new Promise((res, rej) => {
    const t = d.transaction(st, 'readwrite');
    const s = t.objectStore(st);
    let out;
    const g = s.get(k);
    g.onsuccess = () => {
      const r = fn(g.result);
      if (r === undefined) { out = g.result; return; }
      if (r === null) { s.delete(k); out = null; } else { s.put(r); out = r; }
    };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Transaction aborted'));
  })),
  async destroy() {
    if (dbp) { (await dbp).close(); dbp = null; }
    await new Promise((res, rej) => {
      const r = indexedDB.deleteDatabase(DB_NAME);
      r.onsuccess = res; r.onerror = () => rej(r.error); r.onblocked = res;
    });
  },
};
