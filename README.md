<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="320">

# TabFerre

**Let your agent work in the Chrome you already use — and step in only where a human is needed.**

<a href="https://github.com/lvhao/tab-ferre/blob/main/assets/demo.mp4"><img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/demo.gif" width="820" alt="TabFerre demo: background research tabs and a human handoff"></a>

<sub>10-second preview · 42-second full demo · click to view</sub>

<sub>The demo uses fictional sites and contains no real accounts or personal data.</sub>

`macOS / Linux / Windows` · `Chrome 120+` · `Node.js 22+` · `MCP`

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

## Features

- **Still your Chrome, still signed in.** No second browser to install, no signing in again, no cookies to export. It browses the way you already do.
- **It works in the background, your window stays yours.** Each task's tabs sit in one collapsed group while you keep doing your own thing. When the task ends, the tabs close and the group disappears.
- **When it needs you, it stops and waits.** On a CAPTCHA or a sign-in, it pauses and hands the page to you. Finish it, click once, and it carries on from where it was instead of starting over; it also tells you whether the handoff worked.
- **It only uses the page — it never injects its own scripts.** It works through accessibility snapshots and native input; the only thing added to the page is TabFerre's fixed control layer.
- **On strict sites, it slows down to a human pace.** On sites like Taobao, Xiaohongshu or BOSS Zhipin, clicks and typing are closer to a real person than to a machine racing through the page.

## Install

Requires macOS, Linux or Windows, desktop Chrome 120+, Node.js 22+. On Windows, native-host registration is per user under `HKCU` and needs no administrator rights.

### Agent install (recommended)

Send this to your agent — Claude Code, Codex, Cursor, Windsurf or any connected MCP client:

> Read https://github.com/lvhao/tab-ferre/blob/main/INSTALL.md and install TabFerre by following its steps.

The agent checks Node, runs `npx -y tab-ferre@latest setup`, registers the MCP clients it finds and verifies the browser connection. You only confirm Chrome's **Load unpacked** step when the agent hands it to you.

### Manual install

1. **Install the local program**

   ```sh
   npx -y tab-ferre@latest setup
   ```

   From a source checkout, run `npm ci && npm run setup` in the repository root instead.

2. **Load the Chrome extension**

   Open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `~/.tab-ferre/chrome-extension`.

3. **Verify**

   Ask your connected agent:

   > Use TabFerre to open https://example.org and take a snapshot.

   `tab_ferre_*` tools in the list means the connection is ready. If the agent session predates the install, reload the MCP connection or restart the session.

> The Chrome Web Store listing is not published yet, so the extension is loaded unpacked in developer mode.

## Use it

Just ask your agent:

> Use TabFerre to open two coffee research pages, summarize three points from each, and ask me if a login appears.

The agent will:

1. Open both sites in background tabs in the same `✨` group.
2. Snapshot each page and click / read by element references.
3. Hand a tab to you automatically when it hits a CAPTCHA, or when it needs you to sign in.
4. Run `round-end` to close its tabs and remove the group.

## What your agent can do

| Goal | Operations |
| :-- | :-- |
| Open, navigate | `open`, `navigate`, `back`, `forward` |
| Understand a page | `snapshot` (actionable refs; after an action it returns only the delta — `--full` for the whole tree), `read` (text), `find` (locate by text) |
| Act on a page | `click`, `fill`, `type`, `select`, `scroll`, `drag` |
| Wait | `wait` (time / text / URL / load) |
| Keep evidence | `screenshot`, `pdf`, `inspect` (action log) |
| Batch work | `run` (up to 20 steps; `for_each` for lists) |
| Batch tabs and pipelines | `extract`, `open-many` / `read-many` / `close-many`, `workflow` (one bounded cross-tab run) |
| Saved credentials | `auth` (encrypted vault; grant, list, revoke) |
| Sign in | `login` (form refs and challenge), `login_result` (success / failed / challenge / unconfirmed) |

### Credential vault

`tab_ferre_auth` stores a password encrypted under a 32-byte master key held in the operating system keychain (macOS `security`, Linux `secret-tool`). State lives in `$TAB_FERRE_HOME/auth`: directory `0700`, files `0600`, `vault.enc` with AES-256-GCM, `grants.json` with metadata only, and `audit.jsonl` rotated at 30 days or 10000 lines with usernames hashed. A grant is scoped to one exact origin, expires after 900 seconds by default (60-3600), and the same origin plus username replaces the previous grant; one grant per origin and 20 overall. The secret is never returned. Windows is not supported in v1, and an unavailable keychain fails closed instead of storing plaintext. macOS passes the master key to `security` as an argument, so it can briefly appear in `ps` during the single initial write; your password never goes through argv.

Full command reference: [docs/reference.md](docs/reference.md).

## Boundaries

- **Good fit:** research, reading pages, filling forms, collecting information.
- **Not a fit:** headless bulk scraping, bypassing site risk controls, or pure CI.
- **File tools are opt-in:** `tab_ferre_download` and `tab_ferre_upload` stay off until the host runs with `TAB_FERRE_FILES=1`. Uploads read only from `TAB_FERRE_UPLOAD_DIR` (no `..`, absolute paths elsewhere or symlinks out), at most 50MB per file, 10 files and 200MB per call.
- High-risk sites use human-like input by default, but sign-in, CAPTCHAs and sliders still need you; no bypassing site controls.
- Runs in your everyday Chrome; incognito is not supported.
- `~/.tab-ferre/keys.json` is equivalent to the CLI identity — keep it private. Action logs omit fill values, but titles and page text may contain sensitive information.

## Troubleshooting

| Symptom | What to do |
| :-- | :-- |
| Extension not connected | Confirm it is enabled; reload it in `chrome://extensions`; rerun setup if it still fails |
| Install reports `UPDATE_BUSY` | Wait for the current task to finish, then retry |
| Upgrade reports `HOST_MIGRATION_REQUIRED` | Quit Chrome, run setup, then reopen |
| Setup or doctor reports `VERSION_MISMATCH` | Reload the unpacked extension (or update the store one), then rerun `doctor`; the local program and extension must share a protocol |
| Chrome restricts page access | Extension details → Site access → On all sites |
| Service will not start | Check `~/.tab-ferre/host.log`; run `tab-ferre doctor` |

## Docs

[Install / repair / update / uninstall](INSTALL.md) · [Command reference](docs/reference.md) · [简体中文](README.zh-CN.md)

## License

This repository does not include a LICENSE file or license statement yet. Contact the author before redistributing or reusing it.
