# Sancho

[中文](README.md) | **English**

> Your dependable local AI desktop squire — named after Sancho Panza from *Don Quixote*.

A Windows desktop AI client (Electron). **Bring your own API key (BYOK), all data stays on your machine, and every outbound network request is logged and inspectable.**
Speaks three protocols — **OpenAI-compatible / Anthropic / Gemini** — so DashScope (Qwen), DeepSeek, Moonshot, Ollama, Claude, Gemini and more all plug right in.

![Sancho main window: one prompt to write code, check syntax and run verification](assets/screenshots/chat.png)

*One prompt, done: write file → check syntax → run verification. Tool-round summary, run output and key notes — all on one screen. (UI is currently Chinese-only.)*

## Features

- 💬 **Chat**: streaming output, reasoning/thinking display, Markdown & code highlighting, multi-session history with in-session search, "continue generation" from where it stopped, stop anytime and keep what was generated
- ⚡ **Parallel sessions**: each session can run its own stream — switching away doesn't interrupt it, switching back resumes the view; tool confirmations are per-session and never queue behind each other
- 🖼 **Images**: paste / drag & drop / attach (png / jpg / webp / gif, ≤8MB each, requires a vision-capable model), full-size viewer, copy message with images
- 🛠 **Local tools**: the model can read files, search content, write files and run commands — every mutating action **pops a confirmation bar**, and file operations are locked inside the configured "workspace" (path-prefix + realpath double validation; symlinks blocked too)
- 🔒 **Privacy engineering**:
  - API keys encrypted at rest via the OS keychain (Windows DPAPI, bound to the current user)
  - **Egress ledger**: every network request is accounted for (shape only, never content), inspectable anytime
  - **Credential masking**: suspected keys in tool output / chat content are automatically redacted — never written to disk, never sent out
  - Temporary sessions leave no trace; sensitive paths hard-denied; local-data overview with one-click cleanup
- 📊 **Usage dashboard**: per-day / per-session token counts and estimated cost; editable price table with official-price sync
- 🎨 Dark / light themes, greeting pool, IME-friendly Enter-to-send (Shift+Enter for newline)

### Every mutating action needs your nod

![Confirmation bar: full content and target path shown before a file write, executed only after approval](assets/screenshots/confirm.png)

*The model wants to write a file? The confirmation bar lays out the target path and full content first — approve to proceed, deny to abort.*

### Light & dark themes

| Light | Dark |
|---|---|
| ![Welcome screen in light theme](assets/screenshots/main-light.png) | ![Welcome screen in dark theme](assets/screenshots/main-dark.png) |

## Install

Download from [Releases](https://github.com/ecqse/sancho/releases):

- **Portable** `Sancho-x.y.z-portable.exe`: single file, no installation, double-click to run
- **Installer** `Sancho-x.y.z-setup.exe`: choose install directory, per-user install, includes uninstaller

> ⚠ **SmartScreen will warn on first run** ("Windows protected your PC"): this project has no code-signing certificate, so both artifacts trigger it.
> Click "More info → Run anyway". If that bothers you, build from source yourself.

## Quick start

1. After launch, click **⚙ Settings** (bottom left) and fill in three fields:

   | Field | Description | Example |
   |---|---|---|
   | Base URL | Service endpoint, usually ends with `/v1` | `https://api.deepseek.com/v1` |
   | API Key | Your provider's key | `sk-...` |
   | Model | Model ID; click "Fetch list" to pull available models | `deepseek-chat` |

   ![Settings panel: three protocols to choose from, keys encrypted and stored locally](assets/screenshots/settings.png)

   *Endpoint setup: pick OpenAI-compatible / Anthropic / Gemini; your key is encrypted by the OS and stays on your machine. (UI is currently Chinese-only.)*

2. To let the model touch local files, also set a **workspace** (the security boundary for tools).
3. Back in the chat area, just start talking. Enter sends, Shift+Enter adds a newline; while generating, "Send" becomes "Stop".

## Run from source

Requires Node.js 18+ (Windows):

```powershell
git clone https://github.com/ecqse/sancho.git
cd sancho
npm install
npm start
```

```powershell
npm test          # full unit suite (pure node + electron entries, one command)
npm run e2e       # end-to-end (fresh profile, mock server, report)
npm run dist      # build portable + NSIS installer → dist\
```

> **Build note (proxy / self-signed-cert environments)**: if downloading the Electron binary fails with
> `unable to verify the first certificate`, let Node trust the OS root store — the flag **must go on the
> node command line** (npm's .cmd shim and NODE_OPTIONS won't carry it through):
>
> ```powershell
> node --use-system-ca node_modules\electron-builder\cli.js --win portable
> ```
>
> If the build gets interrupted after `dist\win-unpacked` is complete, append
> `--prepackaged dist\win-unpacked` to finish just the outer shell in seconds. Verify with
> `node tools/dist-check.js` — only DIST-OK (byte-identical src/) counts as shipped.

## Pre-upload audit (maintainers)

Before pushing anything to this repository, run the private-file audit — it returns an exit code instead of
relying on "I remember to look":

```powershell
node tools/upload-audit.js            # before push: every tracked file that would leave this machine
node tools/upload-audit.js --release  # before a release: this version's artifacts in dist\ + the release notes
```

- **Red = blocked**: a file `.gitignore` says to ignore but git still tracks (`git add -f` / renamed around it),
  credential-shaped strings outside test fixtures, your real local username, files named like personal
  documents, phone numbers.
- A fifth axis covers **history**: paths that appeared in the commits this push would carry but are no longer
  in the tree get the same two checks — so "commit by mistake, then delete and commit again" is **not** a fix
  (that commit still leaves the machine; you have to rewrite that part of history).
- **Yellow = take a look**: sentinel strings under `test/`, placeholder user segments in `X:\Users\<seg>`,
  non-reserved-domain emails, and **binaries that cannot be content-scanned**.
- The push-time gate is wired as a git hook: `git config core.hooksPath .githooks` (once per clone).
- No exception lists: the file axis asks git (`.gitignore` is the single policy source), and the credential
  axis reuses the one pattern table in `src/main/secrets.js`.
- What the audit **cannot see** is documented in the tool's header too: binaries cannot be content-scanned —
  if a screenshot shows a real session title or a local path, only clearing it before the shot helps.
- Escape hatch: `git push --no-verify`; say what you bypassed when you use it.

## Data & privacy

- Sessions and settings live in `%APPDATA%\sancho\` (dev and packaged builds share one store; the legacy `mini-chat` directory is atomically renamed on first launch — if that fails, the old directory is used for this run and migration retries next time)
- **No server, no accounts, no telemetry**: chats go directly to the model provider you configured; nothing else leaves your machine
- Images are stored externally by content hash (deduplicated), not stuffed into the session store
- Keys are encrypted with the OS secure storage; if unavailable, you get an explicit warning — never a silent plaintext fallback

## License

**Source-available with commercial restrictions** (Sancho Source-Available License v1.0, full text in [LICENSE](LICENSE)):

- ✅ **Free for personal use**: use, study, modify the source, and share non-commercially (keep the license, mark your changes)
- ❌ **Commercial / organizational use requires a license**: internal deployment in an organization, integration into a product or service offered to others, or charging based on it — obtain a commercial license first (open an issue in this repository to talk)
- ⚠ This is **not** an OSI-approved "open source" license (it contains commercial-use restrictions)

## How this project is built

All code in this project is written by AI; the project owner only sets requirements, picks the direction, and decides what to change and what to strengthen.

## Known limitations

- Windows only (no macOS / Linux plans for now)
- **UI is currently Chinese-only** (an English UI is under consideration)
- Only one generating request at a time
- No code signing (see the SmartScreen note above)
