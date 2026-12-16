# Vault Notes

A notes app in the spirit of UpNote, for PCs and phones, that syncs through your own Dropbox.

- **Notebooks inside notebooks**, notes, pinning, sorting, Trash with restore.
- **Rich text**: headings, bold/italic/underline/strikethrough, highlight, bulleted, numbered and checklist lists, quotes, code blocks, tables, links, dividers. Typing `# `, `## `, `- `, `1. `, `[] ` or `> ` at the start of a line formats it.
- **Pictures and attachments**: paste a screenshot, drag files in, or use the picture and paper-clip buttons (on a phone the picture button offers the camera). Up to 100 MB a file.
- **Tags**: add them under the title, or type `#tag` anywhere in a note.
- **Passwords**: lock a whole notebook (and everything inside it) or a single note. Locked content is encrypted on the device before it is saved or synced.
- **Search**: finds words in titles, text, tags, file names and the text inside pictures and PDFs (read on the device). It copes with word endings (meeting / meetings), finds words as you type them, and forgives small typos. Results show the matching words highlighted, with tabs for notes, pictures and files.
- **Works offline**; changes sync when the connection returns. Install it on a phone's home screen like an app.

## How search works

Type words to find notes containing all of them. More:

| Type | Finds |
|---|---|
| `"board paper"` | that exact phrase |
| `-draft` | leaves out notes with "draft" |
| `#finance` or `tag:finance` | notes with that tag |
| `in:health` | notes in a notebook whose name contains "health" (and the notebooks inside it) |
| `has:image` `has:file` `has:pdf` `has:checklist` `has:link` | notes with those things |
| `is:pinned` `is:locked` `is:trash` | pinned, password-protected, or deleted notes |
| `after:2026-01-01` `before:31/12/2026` | notes last edited in that range; both days are included |
| `type:docx` | notes with an attachment of that file type |
| `-in:work` `-has:image` `-type:pdf` `-is:pinned` `-#draft` | a minus in front of a filter leaves those notes out |

Searching while the Trash is open searches the Trash.

The **?** button beside the search box lists these and your recent searches (searches made while a locked notebook or note is open are not kept, as they may contain words from it). Locked notes are searched only while unlocked; the list tells you how many were left out.

## How the passwords protect notes

- Locking uses AES-256-GCM encryption with a key made from your password (PBKDF2-SHA256, 600,000 rounds). The password itself is never stored or sent anywhere.
- **A forgotten password cannot be recovered**, by this app, by Dropbox, or by anyone. Use the optional hint, and keep the password somewhere safe.
- Encrypted: the note's title, text, tags, attachment names, the text read from its pictures, and the attachment files themselves.
- Not encrypted (needed to show the lists): notebook names, the password hint, when each note was created and edited, whether it is pinned or in the Trash, and the number and size of its attachments.
- Open notebooks lock again after 5 minutes without use, and when the app has been in the background for more than a minute (both adjustable in Settings). The padlock at the top of the sidebar locks everything at once (Ctrl+Shift+L).
- Locking a notebook encrypts its attachments too, but only ones on that device or downloadable at the time. If you lock offline and an attachment has not been downloaded yet, the app says so, and encrypts it once it can be fetched (it tries again about every 10 minutes while the app is open, online and on screen); until then it stays unencrypted in Dropbox.
- If someone changes the files in your Dropbox app folder (for example to remove a notebook's lock), notes already encrypted stay encrypted: the app only removes encryption when you do it on your device.
- **Lock a notebook before you put sensitive notes in it.** Dropbox keeps earlier versions and deleted files for a while (how long depends on your Dropbox plan). A note written in clear and locked later may still have a clear copy in that history until it expires, or until you permanently delete it from Dropbox's "Deleted files" page.

## Setting it up (once)

### 1. Put the app on a web address

A phone can only install the app from a secure (https) address. Any static hosting works; the app is just these files and has no server code. Options:

- **GitHub Pages**: push this folder to a GitHub repository and turn on Pages (free for public repositories; a paid plan for private ones). The code holds no notes or keys, so a public repository is safe.
- **Netlify** or **Cloudflare Pages**: drag this folder into their dashboard.

Note the final address, for example `https://example.github.io/vault-notes/`.

### 2. Create a Dropbox app (5 minutes)

1. Go to <https://www.dropbox.com/developers/apps> and choose **Create app**.
2. Choose **Scoped access**, then **App folder** (the app can then see only its own folder, `Apps/<app name>`, never the rest of your Dropbox). Give it a unique name.
3. On the **Permissions** tab tick `files.metadata.read`, `files.metadata.write`, `files.content.read` and `files.content.write`, then **Submit**.
4. On the **Settings** tab, under **OAuth 2 › Redirect URIs**, add the exact address from step 1 (with the trailing `/`). Leave **Allow public clients (Implicit Grant & PKCE)** set to *Allow*.
5. Copy the **App key** (it is public, not a secret). Either put it in `js/config.js` before hosting, or paste it into Settings on each device.

### 3. On each device

1. Open the address. On an iPhone use Safari, tap Share › **Add to Home Screen**. On Android, Chrome's menu › **Install app**. On a PC, Chrome or Edge offers **Install** in the address bar.
2. Open **Settings** (gear, bottom left) › **Connect Dropbox**, and sign in.
3. Notes appear on every connected device within a minute; changes sync in the background.

Locked notebooks need their password once on each device (and again after they auto-lock).

## Good to know

- If the same note is changed on two devices before they sync, neither change is lost: the other version appears beside it as "(conflict copy)". This includes a note you are typing in when a change to its text arrives from another device (a change only to pinning or the Trash does not interrupt your typing). In the rare case that the copy cannot be made, a message with a "Copy them" button lets you copy your unsaved text for a minute. If two devices change pinning, the Trash or the notebook of the same note at the same moment, each change is applied in turn. A note deleted on one device but edited on another is kept.
- A note edited offline on one device after its notebook was locked on another waits on that device, with any attachments added to it (none of it is uploaded in plain text), until you unlock the notebook there. The sync button's tooltip says when this is happening.
- Text reading (OCR) is English only and runs on the device. The first time, it loads about 7 MB of reading software, which is then kept for offline use. Turn it off in Settings if you prefer.
- **Settings › Free up space** removes downloaded attachments from a phone; they download again when opened.
- Connecting a device to a different Dropbox account uploads all its notes there; reconnecting to the same account does not. Attachments that were never downloaded to that device cannot be carried to a new account.
- **Settings › Disconnect** signs that device out of Dropbox (if it is offline, it tells you to remove the app under Connected apps in your Dropbox settings instead) and can also wipe all notes from it (for a lost or shared device). Notes stay safe in Dropbox.
- iPhones may clear storage for websites not used for weeks; installing to the home screen avoids this, and Dropbox always holds the full copy.
- Each note can be exported as HTML (with its pictures) or Markdown, or printed, from the ••• menu.

## Backing up

Settings › Backup › **Back up everything…** saves one zip file, named `Vault Notes backup YYYY-MM-DD.zip`, to this device. It needs no app to read:

- Each readable note is a Markdown (`.md`) file in folders named after its notebooks (Trash in a `Trash` folder), starting with its title, tags and dates. Its pictures and attachments are in a folder beside it with the same name ending in ` files`, and the note links to them.
- Notes that are locked on this device are copied as stored on this device, still encrypted, under `Locked notes (encrypted)`. Only Vault Notes can read them, with their passwords. Unlock first if you want them readable in the backup; the app warns you when anything is unlocked, because those notes are then saved without their password.
- Attachments not yet on this device are downloaded from Dropbox for the backup and removed again afterwards. Anything that could not be included is listed in `README.txt` inside the backup.
- Names are shortened so the backup unzips on Windows. Auto-lock waits until the backup finishes; keep the app open meanwhile.
- The app shows the backup's size before it starts. Large backups (hundreds of megabytes) are best made on a computer rather than a phone. The format cannot go over 4 GB.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl+K | Search (inside a note: add a link) |
| Alt+N | New note |
| Ctrl+Shift+L | Lock everything |
| Ctrl+B / I / U | Bold / italic / underline |
| Tab / Shift+Tab | Indent / outdent a list item |

## For developers

- No build step and no external services other than Dropbox. Plain ES modules: `js/vault.js` (data model and locks), `js/sync.js` (two-way sync with conflict handling), `js/crypto.js`, `js/search.js` (index and query language), `js/editor.js`, `js/app.js` (views), `js/ocr.js`.
- Data in Dropbox: `locks/<id>.json` (salt, check value, hint), `notebooks/<id>.json`, `notes/<id>.json`, `files/<id>` (attachment bytes, encrypted when locked).
- Tests: `node tests/core.test.mjs` (search and encryption).
- Try it without Dropbox: serve the folder (`python -m http.server 8765`) and open `http://localhost:8765/?mock=1&device=a`. A second tab with `device=b` acts as a second device sharing the same simulated Dropbox. Add `&mockpage=3` to make the simulated Dropbox list in pages of three, to test long listings.
- Third-party code in `vendor/`: Tesseract.js 5.1.1 and tesseract.js-core (Apache-2.0), English language data (Apache-2.0 data, MIT packaging), pdf.js 4.10.38 (Apache-2.0). Licences are in each folder.
