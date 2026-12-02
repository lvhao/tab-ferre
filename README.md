<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="320">

# TabFerre

**Your agent browses in your own Chrome — in background tabs.**

No second browser, no stolen focus, no cookie export. Your agent opens, reads, clicks and fills; sign-in and CAPTCHAs come to you with one click.

<a href="https://github.com/lvhao/tab-ferre/blob/main/assets/demo.mp4"><img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/demo.gif" width="820" alt="TabFerre demo: working on X and Xiaohongshu"></a>

<sub>13-second preview · 48-second full demo · click to view</sub>

`macOS / Linux / Windows` · `Chrome 120+` · `Node.js 22+` · `MCP`

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

## Why TabFerre

- **Your Chrome, already signed in.** No profile migration, no cookie copy — the agent uses the identity you already browse with.
- **Never steals focus.** One message = one round; its tabs live in a collapsed `✨` group, and `round-end` closes them and removes the group.
- **A clear human boundary.** Sign-in, CAPTCHA or a risky write → the round group turns orange and expands, and the toolbar icon shows a `✋` badge; **Take over**, then **Hand back to agent** when you are done.
- **No arbitrary scripts.** Actions use semantic snapshots by role / name, not JS evaluation; the host talks over a local socket only.

## Install

Requires macOS, Linux or Windows, desktop Chrome 120+, Node.js 22+. On Windows, native-host registration is per user under `HKCU` and needs no administrator rights.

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

> Use TabFerre to open X and Xiaohongshu, see what people are talking about today, and summarize three posts from each.

The agent will:

1. Open both sites in background tabs in the same `✨` group.
2. Snapshot each page and click / read by element references.
3. Hand a tab to you automatically when it hits a CAPTCHA, or when it needs you to sign in.
4. Run `round-end` to close its tabs and remove the group.

## What your agent can do

| Goal | Operations |
| :-- | :-- |
| Open, navigate | `open`, `navigate`, `back`, `forward` |
| Understand a page | `snapshot` (actionable refs), `read` (text), `find` (locate by text) |
| Act on a page | `click`, `fill`, `type`, `select`, `scroll`, `drag` |
| Wait | `wait` (time / text / URL / load) |
| Keep evidence | `screenshot`, `pdf`, `inspect` (action log) |
| Batch work | `run` (up to 20 steps; `for_each` for lists) |

Full command reference: [docs/reference.md](docs/reference.md).

## Boundaries

- **Good fit:** research, reading pages, filling forms, collecting information.
- **Not a fit:** headless bulk scraping, bypassing site risk controls, or pure CI.
- High-risk sites use human-like input by default, but sign-in, CAPTCHAs and sliders still need you; no bypassing site controls.
- Runs in your everyday Chrome; incognito is not supported.
- `~/.tab-ferre/keys.json` is equivalent to the CLI identity — keep it private. Action logs omit fill values, but titles and page text may contain sensitive information.

## Troubleshooting

| Symptom | What to do |
| :-- | :-- |
| Extension not connected | Confirm it is enabled; reload it in `chrome://extensions`; rerun setup if it still fails |
| Install reports `UPDATE_BUSY` | Wait for the current task to finish, then retry |
| Upgrade reports `HOST_MIGRATION_REQUIRED` | Quit Chrome, run setup, then reopen |
| Chrome restricts page access | Extension details → Site access → On all sites |
| Service will not start | Check `~/.tab-ferre/host.log`; run `tab-ferre doctor` |

## Docs

[Install / repair / update / uninstall](INSTALL.md) · [Command reference](docs/reference.md) · [简体中文](README.zh-CN.md)

## License

This repository does not include a LICENSE file or license statement yet. Contact the author before redistributing or reusing it.
