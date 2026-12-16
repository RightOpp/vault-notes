# Vault Notes: settled decisions

BD's own notes app (UpNote-style). Live at https://rightopp.github.io/vault-notes/ from this public repository (`RightOpp/vault-notes`), served by GitHub Pages from `main`. BD uses it daily on two PCs and his phone, so the live app is precious.

## How changes are made (BD, 16 Dec 2026)
- Never push to `main`: it publishes straight to the live app. Work on a branch, have a separate agent audit the change (BD's standing audit rule), fix the findings, then open a pull request for BD to merge.
- Bump `VERSION` in `js/app.js` and `CACHE` in `sw.js` together in every change that touches app files, and keep `sw.js` `CORE` exactly in step with the files (add new ones, remove deleted ones: one missing file blocks every update).
- Run `node tests/core.test.mjs` and `node --check` on every file in `js/` before committing.
- Test in a browser with the simulated Dropbox: serve the folder (`python -m http.server 8765`), open `http://localhost:8765/?mock=1&device=a` and `&device=b` for a second device; `&mockpage=N` lists in pages. Never test against BD's real Dropbox.

## Design that must not be weakened
- Dropbox "App folder" access only; the app key in `js/config.js` is public (PKCE, no secret). Redirect URI is the Pages address.
- Locks: AES-256-GCM, PBKDF2-SHA256 600,000 rounds; each ciphertext is bound to its id ("note:<id>", "file:<id>"). Nothing locked may ever reach Dropbox or a backup unencrypted unless BD unlocked it on that device. Passwords are never stored and cannot be recovered.
- Sync never loses either side of a clash: text clashes become conflict copies; pin, trash, notebook and own-lock changes are re-applied on top of the other device's version.
- Recent searches are not kept while anything is unlocked.
- No build step, no frameworks, no third-party code beyond `vendor/` (Tesseract.js, pdf.js) and no network calls except Dropbox.

## Wording
British English in the interface and docs, except "program".
