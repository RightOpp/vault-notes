// A simulated Dropbox kept in a separate IndexedDB database, for testing sync without an account.
// Open the app with ?mock=1&device=a in one tab and ?mock=1&device=b in another to act as two devices.

import { sleep } from './util.js';

const NAME = 'vault-notes-mock-remote';
let dbp = null;
function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('entries', { keyPath: 'path' }); r.result.createObjectStore('meta'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(fn) {
  return open().then(d => new Promise((res, rej) => {
    const t = d.transaction(['entries', 'meta'], 'readwrite');
    let out, err = null;
    fn(t.objectStore('entries'), t.objectStore('meta'), v => { out = v; }, e => { err = e; t.abort(); });
    t.oncomplete = () => res(out);
    t.onabort = () => rej(err || t.error);
    t.onerror = () => rej(err || t.error);
  }));
}
const fail = (msg, extra) => Object.assign(new Error(msg), extra);

export class MockRemote {
  // page: entries per page of a full listing (small values test multi-page listings).
  constructor(page = 2000) { this.label = 'Simulated Dropbox'; this.page = page; }

  async listAll(after = '', seqAt = null) {
    await sleep(30);
    return tx((E, M, done) => {
      const g = E.getAll(), s = M.get('seq');
      g.onsuccess = () => {
        s.onsuccess = () => {
          const seq = seqAt == null ? s.result || 0 : seqAt;
          // Page by path, so entries added or deleted between pages do not shift the pages.
          const all = g.result.filter(e => !e.deleted && e.path > after).sort((a, b) => (a.path < b.path ? -1 : 1));
          const part = all.slice(0, this.page);
          const more = all.length > this.page;
          const last = part.length ? part[part.length - 1].path : after;
          done({ entries: part.map(e => ({ path: e.path, rev: e.rev, size: e.size, deleted: false })), cursor: more ? `L${encodeURIComponent(last)}|${seq}` : String(seq), hasMore: more });
        };
      };
    });
  }

  async listContinue(cursor) {
    const m = /^L(.*)\|(\d+)$/.exec(cursor);
    if (m) return this.listAll(decodeURIComponent(m[1]), Number(m[2]));
    await sleep(30);
    const c = Number(cursor) || 0;
    return tx((E, M, done) => {
      const g = E.getAll(), s = M.get('seq');
      g.onsuccess = () => {
        s.onsuccess = () => done({
          entries: g.result.filter(e => e.seq > c).sort((a, b) => a.seq - b.seq).map(e => ({ path: e.path, rev: e.rev, size: e.size, deleted: !!e.deleted })),
          cursor: String(s.result || 0), hasMore: false,
        });
      };
    });
  }

  async download(path) {
    await sleep(20);
    const e = await tx((E, M, done) => { const g = E.get(path); g.onsuccess = () => done(g.result); });
    if (!e || e.deleted) throw fail('not_found', { notFound: true, status: 409 });
    return { blob: e.blob, rev: e.rev };
  }

  async upload(path, blob, rev) {
    await sleep(20);
    return tx((E, M, done, abort) => {
      const g = E.get(path);
      g.onsuccess = () => {
        const e = g.result;
        const exists = e && !e.deleted;
        if (rev ? (!exists || e.rev !== rev) : exists) { abort(fail('path/conflict', { conflict: true, status: 409 })); return; }
        const s = M.get('seq');
        s.onsuccess = () => {
          const seq = (s.result || 0) + 1;
          M.put(seq, 'seq');
          const nrev = 'r' + seq.toString(16).padStart(9, '0');
          E.put({ path, blob, rev: nrev, seq, size: blob.size, deleted: false });
          done({ rev: nrev });
        };
      };
    });
  }

  async remove(path, rev) {
    await sleep(20);
    return tx((E, M, done, abort) => {
      const g = E.get(path);
      g.onsuccess = () => {
        if (!g.result || g.result.deleted) { done(); return; }
        if (rev && g.result.rev !== rev) { abort(fail('path_write/conflict', { conflict: true, status: 409 })); return; }
        const s = M.get('seq');
        s.onsuccess = () => { const seq = (s.result || 0) + 1; M.put(seq, 'seq'); E.put({ path, deleted: true, seq, rev: null, size: 0 }); done(); };
      };
    });
  }

  async meta(path) {
    const e = await tx((E, M, done) => { const g = E.get(path); g.onsuccess = () => done(g.result); });
    if (!e || e.deleted) throw fail('not_found', { notFound: true });
    return { rev: e.rev };
  }

  async account() { return { name: 'Simulated Dropbox (testing)', email: '' }; }
}
