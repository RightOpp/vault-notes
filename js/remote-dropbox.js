// Dropbox as the sync store, called straight from the browser (no server).
// Sign-in uses OAuth 2 with PKCE, so only the public app key is needed, never an app secret.
// The Dropbox app should use "App folder" access: it can then see only /Apps/<app name>/.

import { b64url, sleep } from './util.js';

const API = 'https://api.dropboxapi.com/2/';
const CONTENT = 'https://content.dropboxapi.com/2/';
const TOKEN = 'https://api.dropboxapi.com/oauth2/token';
const LS = 'vn.dropbox';

// Dropbox-API-Arg must be ASCII.
const argHeader = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

export function redirectUri() { return location.origin + location.pathname; }
export function loadAuth() { try { return JSON.parse(localStorage.getItem(LS) || 'null'); } catch { return null; } }
function saveAuth(a) { localStorage.setItem(LS, JSON.stringify(a)); }
export function clearAuth() { localStorage.removeItem(LS); }

export async function beginAuth(appKey) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('vn.pkce', JSON.stringify({ verifier, state, appKey }));
  const u = new URL('https://www.dropbox.com/oauth2/authorize');
  u.search = new URLSearchParams({
    client_id: appKey, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
    redirect_uri: redirectUri(), token_access_type: 'offline', state,
  }).toString();
  location.assign(u.href);
}

// Returns true if this page load was the return from Dropbox sign-in.
export async function finishAuth() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return false;
  const pk = JSON.parse(sessionStorage.getItem('vn.pkce') || 'null');
  sessionStorage.removeItem('vn.pkce');
  const keep = new URLSearchParams(location.search);
  for (const k of ['code', 'state', 'error', 'error_description']) keep.delete(k);
  history.replaceState(null, '', location.pathname + (keep.toString() ? '?' + keep : ''));
  if (q.has('error')) throw new Error('Dropbox sign-in was cancelled.');
  if (!pk || pk.state !== q.get('state')) throw new Error('Dropbox sign-in could not be verified. Please try again.');
  const res = await fetch(TOKEN, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code: q.get('code'), code_verifier: pk.verifier, client_id: pk.appKey, redirect_uri: redirectUri() }),
  });
  if (!res.ok) throw new Error('Dropbox sign-in failed (' + res.status + ').');
  const j = await res.json();
  saveAuth({ appKey: pk.appKey, refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (j.expires_in || 14400) * 1000, account: j.account_id });
  return true;
}

async function apiError(res) {
  let summary = '';
  try {
    const t = await res.text();
    try { const j = JSON.parse(t); summary = j.error_summary || j.error_description || JSON.stringify(j.error || j); } catch { summary = t.slice(0, 300); }
  } catch { /* no body */ }
  const e = new Error(`Dropbox: ${summary || res.status}`);
  e.status = res.status;
  e.summary = summary;
  e.conflict = res.status === 409 && /conflict/.test(summary);
  e.notFound = res.status === 409 && /not_found/.test(summary);
  e.reset = res.status === 409 && /reset/.test(summary);
  e.auth = res.status === 401;
  return e;
}

export class DropboxRemote {
  constructor(auth) { this.auth = auth; this.label = 'Dropbox'; }

  async token() {
    if (this.auth.access && Date.now() < this.auth.exp - 60000) return this.auth.access;
    const res = await fetch(TOKEN, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.auth.refresh, client_id: this.auth.appKey }) });
    if (!res.ok) {
      const e = await apiError(res);
      // Only a refused refresh token means signing in again; a server or network hiccup is retried later.
      if (res.status === 400 || res.status === 401) { e.auth = true; e.message = 'Dropbox sign-in has expired. Connect again in Settings.'; }
      throw e;
    }
    const j = await res.json();
    this.auth = { ...this.auth, access: j.access_token, exp: Date.now() + (j.expires_in || 14400) * 1000 };
    saveAuth(this.auth);
    return this.auth.access;
  }

  async call(url, opts, attempt = 0) {
    const headers = { ...(opts.headers || {}), Authorization: 'Bearer ' + await this.token() };
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401 && attempt < 1) { this.auth.exp = 0; return this.call(url, opts, attempt + 1); }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const wait = Number(res.headers.get('Retry-After')) || 2 ** attempt;
      await sleep(Math.min(wait, 30) * 1000);
      return this.call(url, opts, attempt + 1);
    }
    return res;
  }

  async rpc(ep, body) {
    const res = await this.call(API + ep, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw await apiError(res);
    return res.json();
  }

  wrap(r) {
    return {
      entries: r.entries.filter(e => e['.tag'] !== 'folder').map(e => ({
        path: e.path_lower.replace(/^\//, ''), rev: e.rev || null, size: e.size || 0, deleted: e['.tag'] === 'deleted',
      })),
      cursor: r.cursor, hasMore: r.has_more,
    };
  }

  async listAll() { return this.wrap(await this.rpc('files/list_folder', { path: '', recursive: true, include_deleted: false, limit: 2000 })); }
  async listContinue(cursor) { return this.wrap(await this.rpc('files/list_folder/continue', { cursor })); }

  async download(p) {
    const res = await this.call(CONTENT + 'files/download', { method: 'POST', headers: { 'Dropbox-API-Arg': argHeader({ path: '/' + p }) } });
    if (!res.ok) throw await apiError(res);
    const meta = JSON.parse(res.headers.get('Dropbox-API-Result') || '{}');
    return { blob: await res.blob(), rev: meta.rev };
  }

  async upload(p, blob, rev) {
    const mode = rev ? { '.tag': 'update', update: rev } : { '.tag': 'add' };
    const res = await this.call(CONTENT + 'files/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': argHeader({ path: '/' + p, mode, autorename: false, mute: true, strict_conflict: true }) },
      body: blob,
    });
    if (!res.ok) throw await apiError(res);
    const j = await res.json();
    return { rev: j.rev };
  }

  // rev: delete only if the file is still that version; otherwise report a conflict.
  async remove(p, rev) {
    try { await this.rpc('files/delete_v2', rev ? { path: '/' + p, parent_rev: rev } : { path: '/' + p }); } catch (e) {
      if (e.notFound) return;
      // Only call it a conflict if the file really is a different version now.
      if (rev && e.status === 409) {
        try { const m = await this.meta(p); if (m.rev !== rev) e.conflict = true; } catch (e2) { if (e2.notFound) return; }
      }
      throw e;
    }
  }

  // Withdraw this device's Dropbox access. Returns false if that failed (for example offline): the
  // sign-in is then only forgotten here, and access can be removed in Dropbox's connected apps.
  async revoke() {
    try { const res = await this.call(API + 'auth/token/revoke', { method: 'POST' }); return res.ok; } catch { return false; }
  }

  async meta(p) { const j = await this.rpc('files/get_metadata', { path: '/' + p }); return { rev: j.rev }; }

  async account() {
    const j = await this.rpc('users/get_current_account', null);
    return { name: j.name && j.name.display_name, email: j.email };
  }
}
