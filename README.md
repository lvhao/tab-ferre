<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="340">

# TabFerre

### Let your agent use your everyday Chrome, not another browser

**Browsing happens in new background tabs, grouped by request, with human takeover for sign-in and verification.**<br>
Your agent can open, read, click, fill and capture pages without stealing focus;<br>
the local host uses a local socket only — no listening port and no cookie export.

![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black)
![Chrome](https://img.shields.io/badge/Chrome-120%2B-111111)
![MCP](https://img.shields.io/badge/MCP-stdio-111111)
![npm](https://img.shields.io/badge/npm-0.1.1-CB3837?logo=npm&logoColor=white)

[Quick start](#quick-start) · [Capabilities](#capabilities) · [MCP clients](#mcp-clients) · [CLI reference](#cli-reference) · [Updates](#updates-and-maintenance) · [Troubleshooting](#troubleshooting) · [Docs](#documentation)

</div>

[English](README.md) · [简体中文](README.zh-CN.md)

> **Release status:** npm 0.1.1 is published. The Chrome Web Store listing is not published yet, so the extension is loaded as an unpacked build in developer mode (step 2).

## What is TabFerre?

TabFerre is an MCP plugin: your agent's browser commands travel through the CLI or a stdio MCP server into **new background tabs in your everyday Chrome**, instead of launching a separate browser.

- **No separate browser:** no bundled Chromium, no window focus, no touching your existing tabs. Every action happens in tabs created by the extension.
- **One round per request:** tabs opened for one user message join a single `✨️` Chrome tab group (collapsed by default, at most 10 concurrent tabs). `round-end` closes the agent tabs and removes the group.
- **Semantic snapshots, not raw DOM:** the extension reads Chrome's native accessibility tree through `chrome.debugger`. Snapshots expose roles, names and control states; clicks, fills and waits use snapshot references that are revalidated before each action. Arbitrary JavaScript is not exposed.
- **A clear human boundary:** for sign-in, CAPTCHAs or high-risk writes, hand the tab to the person with the in-page **Take over** control. The agent resumes after **Hand back to agent** and takes a fresh snapshot. A human-controlled tab cannot be operated by the agent; other tabs keep working.

**Good fit:** a resident AI agent (Claude Code, Codex and other MCP clients) that needs to research, read pages or fill forms, without opening another browser or taking over your foreground.
**Not a fit:** headless bulk scraping, bypassing site risk controls, or pure CI use. TabFerre runs in a real person's Chrome, and sign-in/CAPTCHA flows are meant to be handed to that person.

Supported: **macOS and Linux with desktop Chrome 120+**; **Windows is not supported yet** (native host registration and an executable launcher are not implemented). Requires **Node.js ≥22**. The extension UI follows Chrome's UI language, and the documentation is available in English and Chinese.

## Quick start

**1 · Install.**

**Automatic (recommended):** fetch the latest release from npm, prepare dependencies and configure the local installation:

```sh
npx -y tab-ferre@latest setup
```

**From source (development or code changes):** get this repository, then from the directory containing `package.json`:

```sh
npm ci
node bin/tab-ferre.js setup
```

`npm ci` installs dependencies from `package-lock.json`; `node bin/tab-ferre.js setup` then installs from the current source.

Both paths install the runtime, the Chrome native host and the agent skill, and register/configure detected MCP clients (Codex, Claude Code, Cursor, Windsurf, Gemini CLI, VS Code, Zed and others). To choose clients, add `--client auto|none|id[,id]` to `setup` (for example `--client codex,claude`; use `--client none` to skip registration). Agents should add `--json` for a structured result.

Setup exits when the local work is done. Continue with the next step to load and enable the extension.

**2 · Load the Chrome extension.** Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the directory returned by setup (default `~/.tab-ferre/chrome-extension`). `setup --open-extension-page` can open the page, try to enable developer mode, and copy the extension directory to the clipboard.

**3 · Verify a browser action.** Do not type commands by hand; ask the connected agent, for example:

> Use TabFerre to open https://example.org and take a snapshot, to verify the installation.

The agent runs `open` → `snapshot` → `round-end`. A successful snapshot of the page title and a clean `round-end` complete the basic check.

If the agent session existed before installation, reload the MCP connection or restart the session until `tab_ferre_*` tools appear (see [MCP clients](#mcp-clients)).

Both installation paths behave the same: setup points the MCP entry at the installed runtime, so the sentence above works directly. When Chrome is not running, `open`/`start` launches Chrome and waits for the extension (30 seconds by default; `TAB_FERRE_CHROME_WAIT_MS` changes it). `status`, `list` and `doctor` do not launch Chrome.

## Capabilities

### Rounds: grouped background tabs

| Goal | How |
| :-- | :-- |
| Start a round | `open URL "round name" --new-round`; the group title is `✨️ round name` (collapsed by default) |
| Join the current round | Keep calling `open URL "name"`; at most 10 concurrent tabs per round |
| End a round | `round-end`: close this round's agent tabs and remove the group; human-controlled tabs are ungrouped, not closed |

### Snapshots and semantic actions

Every agent action is based on an explicit snapshot. Only `snapshot` publishes actionable references; after navigation, takeover or page changes, take a fresh snapshot instead of reusing stale refs.

### Human takeover

| Situation | How |
| :-- | :-- |
| Sign-in, CAPTCHA, high-risk writes | `handoff SESSION`, or click **Take over** on the page edge |
| Return control | The person clicks **Hand back to agent**; the agent takes a fresh `snapshot` |

A compact floating control sits at the page edge: blue for agent control, amber for human control. It can be dragged and avoids text. Takeover happens at each tab's operation boundary: completed actions are not undone, and queued actions check control before running. Only the person can hand control back.

### Human-like input on high-risk sites

For 60+ high-risk sites in the default list, TabFerre enables human-like input so keystroke and pointer timing falls inside a human distribution. CAPTCHAs, sliders and sign-in still require human takeover; TabFerre does not promise to bypass site risk controls.

### Screenshots, PDFs and diagnostics

Screenshots, PDFs, action logs and the AX tree, console/uncaught errors, device and network emulation, and dialogs are all session-scoped. Screenshots and PDFs never overwrite existing files. TabFerre does not record video; use `inspect --sections logs` to review what the agent did (fill values are not stored).

### Trust boundary and data retention

- Local socket only (`~/.tab-ferre/host.sock`); no network listening port, no cookie export, and action logs are not uploaded to a remote service.
- Only extension-created tabs are operated; arbitrary tab IDs, CDP commands, cookie reads and JS evaluation are not accepted. Each session is bound to one origin.
- `keys.json` is equivalent to the CLI identity and can operate tabs on behalf of the client; do not share it. Action logs omit fill values, but **titles and AX names may contain sensitive information**.
- Use a normal everyday Chrome window. Incognito is not supported, and Chromium variants such as Arc or Brave are not certified.

## MCP clients

Setup registers/configured detected mainstream MCP clients (see [Quick start](#quick-start)). Usually no manual configuration is needed. If automatic registration is unavailable or fails, use the `mcp.command` (absolute Node path) and `mcp.args[0]` (absolute CLI path) returned by setup. JSON examples and Codex / Claude Code commands are in the **MCP clients** section of [docs/reference.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.md). Reload the MCP connection after configuring (restart the client if it has no reload action); `tab_ferre_*` tools appearing in the tool list means the connection is ready. The agent-side round convention is in the **MCP operation conventions** section of the same reference.

## CLI reference

See [docs/reference.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.md): the **Commands** section groups CLI and MCP entry points by task, and **YAML workflows** describes built-in workflows. In a source checkout, replace `npx -y tab-ferre` with `node bin/tab-ferre.js`.

## Updates and maintenance

- **Source updates:** rerun `node bin/tab-ferre.js setup` when dependencies are unchanged; run `npm ci` first if dependencies changed; reload the extension in `chrome://extensions` after extension code changes.
- **npm installation (0.1.1 published):** run `npx -y tab-ferre@latest update` to update, or rerun `npx -y tab-ferre@latest setup` to repair the installation and reconnect clients. npm installations enable local automatic updates by default (at most once a day while Chrome runs); source installations leave them off. Use `setup --auto-update[=false]` to set it explicitly.
- **Self-check:** `doctor` runs a read-only check and prints repair commands. See [docs/reference.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.md).
- **Uninstall:** run `npx -y tab-ferre uninstall` to remove the native host, extension directory, skill and MCP client entries. Then remove TabFerre in `chrome://extensions` and restart Chrome. Add `--keep-state` to preserve logs, sessions and the runtime under `~/.tab-ferre`.

## Troubleshooting

| Symptom | What to do |
| :-- | :-- |
| `doctor` has failing checks | Follow the commands it prints; it checks Node, state, host, build, extension, native host and skill |
| Extension not connected, or asks to update connection info | Confirm the extension is installed and enabled in the correct Chrome profile; reload the development build in `chrome://extensions`; if it still fails, rerun setup to repair the native host. Keep only one TabFerre extension instance enabled |
| Installation reports `UPDATE_BUSY` | Wait for another installation or the current browser task to finish, then retry. Do not force-close other agents or human-controlled tabs |
| Upgrade reports `HOST_MIGRATION_REQUIRED` | Finish your work and quit Chrome; run setup while Chrome is closed, then reopen Chrome and verify |
| Chrome restricts page access | In the extension details, set **Site access** to **On all sites** |
| Service will not start | Check `~/.tab-ferre/host.log` (or the same file under `TAB_FERRE_HOME` if you use a custom state directory) |
| MCP cannot find the command | Use the absolute paths from the [MCP clients](#mcp-clients) section |

## Documentation

| Document | Contents |
| :-- | :-- |
| [INSTALL.md](https://github.com/lvhao/tab-ferre/blob/main/INSTALL.md) | Agent instructions for installation, repair, updates and uninstall |
| [docs/reference.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.md) | Command reference: command groups, MCP client setup, operation conventions and FAQ |
| [README.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/README.zh-CN.md) | 简体中文 README |
| [INSTALL.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/INSTALL.zh-CN.md) | 中文安装说明 |
| [docs/reference.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.zh-CN.md) | 中文命令参考 |

## License

This repository does not include a LICENSE file or license statement yet. Contact the author before redistributing or reusing it.
