// Encryption for locked notebooks and notes.
// AES-GCM 256 with a key derived from the password by PBKDF2-SHA256 (600,000 iterations, per OWASP 2023).
// Every ciphertext is bound to what it belongs to (additional data such as "note:<id>"),
// so an encrypted note cannot be swapped into another note's file.
// Passwords and keys are never stored; keys live only in memory while unlocked.

import { b64, uid } from './util.js';

const te = new TextEncoder();
const td = new TextDecoder();
export const DEFAULT_ITER = 600000;
const CHECK = 'vault-notes-check-v1';

export async function deriveKey(password, salt, iter) {
  if (!Number.isInteger(iter) || iter < 100000 || iter > 10000000) throw new Error('Unsupported lock settings');
  const base = await crypto.subtle.importKey('raw', te.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encBytes(key, data, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, data));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return out;
}

export async function decBytes(key, data, aad) {
  const u = data instanceof Uint8Array ? data : new Uint8Array(data);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12), additionalData: te.encode(aad) }, key, u.subarray(12));
}

export async function encJSON(key, obj, aad) {
  return b64.enc(await encBytes(key, te.encode(JSON.stringify(obj)), aad));
}

export async function decJSON(key, s, aad) {
  return JSON.parse(td.decode(await decBytes(key, b64.dec(s), aad)));
}

// A lock record is public (it sits in Dropbox); it holds the salt, the iteration count,
// an encrypted check value used to tell a wrong password from a right one, and an optional hint.
export async function createLock(password, hint = '') {
  const id = uid();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(password, salt, DEFAULT_ITER);
  const check = await encJSON(key, CHECK, 'lock:' + id);
  return {
    lock: { id, type: 'lock', v: 1, kdf: 'PBKDF2-SHA256', iter: DEFAULT_ITER, salt: b64.enc(salt), check, hint: String(hint || '').slice(0, 200), created: Date.now() },
    key,
  };
}

// Returns the key, or null when the password is wrong.
export async function openLock(lock, password) {
  const key = await deriveKey(password, b64.dec(lock.salt), lock.iter);
  try {
    if (await decJSON(key, lock.check, 'lock:' + lock.id) === CHECK) return key;
  } catch { /* wrong password */ }
  return null;
}
