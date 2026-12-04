# Install TabFerre — instructions for the agent

[English](INSTALL.md) · [简体中文](INSTALL.zh-CN.md)

When the user asks to install, connect, repair, update or uninstall TabFerre,
carry out the commands yourself. Complete the local work before handing a Chrome
confirmation to the user. Resume verification after the user finishes that
confirmation.

## Platform support

TabFerre supports macOS, Linux and Windows with desktop Chrome 120+. On macOS
and Linux the native host is a per-user manifest plus an executable wrapper. On
Windows it is a per-user `HKCU` registry entry pointing to a manifest and a
`.cmd` launcher; registration covers Chrome, Edge, Brave and Chromium and needs
no administrator rights. The npm package declares
`os: ["darwin", "linux", "win32"]`. The extension UI follows Chrome's UI
language; this guide is available in English and Chinese
(`tab-ferre install-guide --zh-CN`).

## Install

1. Check the OS and `node --version`. Native host registration supports macOS,
   Linux and Windows.
2. With Node.js 22+ and npx available, execute:

   ```sh
   npx -y tab-ferre@latest setup --json
   ```

   With Node absent or older, run this distribution's bootstrap: on macOS/Linux
   [`bin/bootstrap.sh`](bin/bootstrap.sh), on Windows
   [`bin/bootstrap.cmd`](bin/bootstrap.cmd) (which runs `bootstrap.ps1` through
   PowerShell). It downloads Node 24 from nodejs.org, verifies its SHA-256
   checksum and installs it privately under `~/.tab-ferre/node`
   (`%USERPROFILE%\.tab-ferre\node` on Windows), then runs the same setup.
   macOS/Linux needs curl, tar and a SHA-256 tool; Windows needs PowerShell 5+
   and .NET's `Expand-Archive`. Use the bootstrap from the same trusted release
   or repository as this document. No sudo, Administrator elevation, global Node
   replacement or shell profile edits are needed.
3. Parse the JSON. `ok: true` means local installation finished; `ready: true`
   means the browser connection and selected client registrations are ready.
   Setup installs the runtime, native host and skill, and registers detected
   agent clients (CLI, desktop and IDE). `--client <id>[,<id>]` or
   `--client none` selects an explicit scope; ids are listed by setup and in
   `src/client-config.js`.
4. Handle each `next` item in order:
   - `actor: agent`: fix or retry the reported local step. For client registration
     failures, inspect `clients` and use its executable/argument array or the
     returned `mcp` configuration. Preserve unrelated client settings.
   - `actor: human`: open the returned Chrome URL with the available approved
     browser path, then hand off for Chrome's installation/permission confirmation.
     Keep the question limited to that confirmation. When Chrome is closed,
     running setup with `--open-extension-page` enables developer mode, opens
     `chrome://extensions` and copies the unpacked directory; the human still
     selects the directory and confirms.
   - The store URL and ID come from the installer. A release without a configured
     store ID returns the unpacked directory and developer-mode handoff instead.
     This is a development build, not a completed store release.
5. Use the returned absolute `mcp.command` as Node and `mcp.args[0]` as the installed
   CLI path for subsequent shell calls. This also works with the private Node.
   Run that CLI with `start`, then `doctor --json`. Doctor must report `ok: true`.
   A client may need its MCP connection reloaded before new tools appear.
6. Verify one actual browser operation with CLI or newly available MCP tools:
   open `https://example.org` in a new round named `verify install`, snapshot it,
   confirm its title, then end the round. Finish only when this succeeds, or report
   the exact remaining handoff/error. Never claim success solely from setup's exit code.

Setup is repeatable. A concurrent installer or unfinished browser task returns
`UPDATE_BUSY`; finish your own tasks, then retry. Leave other agents' and human
tabs alone. `HOST_MIGRATION_REQUIRED` identifies an old host without maintenance
support: let the user finish their work and quit Chrome, run setup while Chrome
is closed, then reopen it and verify. Restarting Chrome before setup would
launch the same old host again.

## Update and repair

Published npm installations enable local automatic updates by default.
Source installs leave them off. `setup --auto-update` or
`setup --auto-update=false` sets the preference explicitly.

While Chrome runs, the host checks for releases at most daily, with an hourly
retry after network failures. Downloads use exact stable versions from npm's
canonical registry, integrity verification and disabled install scripts. Active
tabs defer activation; an idle installation applies a pending update within about
a minute. All managed tabs, including human-controlled tabs, must be finished.
There is no scheduled task when Chrome is closed.

For a manual update, run the installed CLI with `update --json`.
`state: deferred` means the download is ready and activation will wait for idle.
`state: previous_failure` means the automatic updater is retaining the working
version after a failed installation or startup; inspect `~/.tab-ferre/updates.json` and repair
before retrying manually. Re-running `npx -y tab-ferre@latest setup --json` also
repairs integration files and refreshes the skill.

The previous runtime is retained. Activation errors restore it; the stable native
launcher also restores it if a new host exits before initializing its socket.
The extension and local program negotiate a protocol version, so compatible
release numbers can differ. `VERSION_MISMATCH` means the two speak different
protocols: automatic updates never cross a protocol boundary, so upgrade by
running `npx -y tab-ferre@latest setup --json` again. The installer stops the old
host through a one-time protocol-1 reservation, activates the new runtime, then
reports `needs_human` with `RELOAD_UNPACKED_EXTENSION` (unpacked) or
`UPDATE_STORE_EXTENSION` (store) because the running extension is now refused.
Reload or update the extension, then rerun `doctor`. Store extensions update
through Chrome; unpacked development extensions still need a human reload.
Reloading the extension clears its tab bindings, so sessions opened before an
upgrade become `closed` and must be reopened. Retained `runtime.previous` rolls
back only the local program, not an extension already reloaded to the new
protocol.

## Uninstall

When the user asks to remove TabFerre, run the installed CLI with
`uninstall --json` (or `npx -y tab-ferre@latest uninstall --json`). The command
removes the native host manifests, wrapper and Windows registry entries, the
unpacked extension directory, the agent skill and the `tab-ferre` entries from
detected MCP clients. It refuses
to run while managed browser tasks are active (`UPDATE_BUSY`). Add `--keep-state`
to preserve `~/.tab-ferre` logs, sessions and runtime.

After it finishes, tell the user to remove TabFerre in `chrome://extensions` and
restart Chrome; the CLI cannot remove an extension loaded in a running browser.
If the package was installed globally, also run `npm uninstall -g tab-ferre`.
Do not delete unrelated MCP client settings.
