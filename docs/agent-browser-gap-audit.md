# TabFerre vs agent-browser 0.45.0: functional gap audit

Audit date: **2026-11-27**

This compares TabFerre `0.1.0` at commit `b02db0480efdf283f0fdbd3360da623a3a7e07f8` with the current npm baseline, `agent-browser 0.45.0`. The locally installed `0.27.3` is retained only as a provenance note. It covers command and API surface, not browser-engine quality or unexercised site-specific behavior.

> **Post-audit change:** the Viewer and the automatic JPEG frame replay were
> removed from the product. Action logs, AX snapshots and explicit screenshots
> remain; rows below that mention Viewer or replay are historical.
>
> **Implementation status (2026-11-27):** the core gaps identified in this
> audit are implemented in the current working tree: waits including
> `networkidle`, background keep-live, read/get/is/find, frame-scoped refs,
> keyboard and pointer interaction, managed new-tab sessions, full/annotated
> PNG/JPEG screenshots, PDF, emulation, dialogs, console/errors and the
> corresponding CLI/MCP tools. A later efficiency pass adds batched
> `run` steps, snapshot `since` deltas and a smaller `core` MCP profile.
> The matrix below records the pre-implementation
> baseline. Deliberate boundaries such as arbitrary JS/CDP, cookies/storage,
> network interception/HAR, file transfer and external-origin navigation
> remain unchanged.

Status values:

- **Present**: TabFerre has a first-class equivalent.
- **Partial**: TabFerre supports a useful subset, or exposes the same concept with different semantics.
- **Absent**: No public command/tool exists; this is a functional limitation unless marked otherwise.
- **Deliberate security boundary**: TabFerre intentionally omits the capability to protect managed tabs, origins, secrets, files, or code execution. Product-only exclusions remain `Absent` and are identified in the reason column.

## Highest-impact gaps

1. **No wait primitives.** TabFerre exposes one action at a time and has no wait for an element, text, URL, network idle, DOM readiness, or JavaScript condition. The only timing controls are a 12-second RPC timeout and a 1.5-second observation interval. This is the highest risk for agents acting on asynchronous pages.
2. **Background tabs are left under Chrome throttling.** TabFerre deliberately never focuses Chrome and opens every managed tab with `active: false`, but it has no fixed `keep live` mode or focus/visibility emulation. Chrome slows background timers to roughly once per second and stops animation frames, so visibility-dependent apps, polling, and animations can stall despite the tab remaining "agent controlled." agent-browser exposes `tab keep live|throttled|frozen`, including `visibilityState === "visible"` and `hasFocus() === true` for live background tabs. This directly undermines TabFerre's background-tab product model.
3. **Inspection is accessibility-only and extraction-poor.** TabFerre returns top-level accessibility roles, names, states, and select refs, but no page URL, element HTML/text/value/attribute, bounding box, computed styles, semantic locators, CSS selectors, or agent-readable page extraction equivalent to `agent-browser read`. Its AX restrictions are intentional, but the lack of non-secret extraction and alternate locators is also a functional gap.
4. **The interaction vocabulary is narrow.** TabFerre has `click`, `fill`, `select`, and vertical `scroll`. It lacks double-click, modified/right/middle click, tap, type-without-clearing, keyboard input, hover, focus, checkbox verbs, drag, mouse control, multi-select, and horizontal scrolling.
5. **Capture output is limited.** TabFerre can save a current-viewport JPEG. It cannot produce PNG, full-page, annotated, or change-aware screenshots, or a PDF. Its replay is a sampled JPEG frame sequence, not MP4/WebM video.
6. **No emulation or developer diagnostics.** TabFerre cannot set viewport/device/geolocation/media state, record HAR/traces/profiles, read console/page errors, run accessibility audits, inspect saved flows/WebMCP, or expose DevTools. Some diagnostics are excluded by the security model; device emulation is a product/feature gap.

## Capability matrix

| Capability group | agent-browser 0.45.0 | TabFerre 0.1.0 | Classification | Material difference |
| --- | --- | --- | --- | --- |
| **Navigation** | Open/read, back, forward, reload, SPA `pushstate`, direct CDP/BiDi connection, and HTTP(S)/file/about/data URLs. | Opens a new managed background tab; `navigate` changes only within the session's fixed origin. No back/forward/reload/SPA/read command. | **Partial** | History, reload, and readable page fetch are functional gaps. Cross-origin redirects require human intervention; non-HTTP(S), credentials in URLs, and the Viewer origin are rejected as security boundaries. (`AB-CMD:11-40`; `T-ACTIONS:24-28`; `T-DAEMON:52-58,80-82`; `T-MANAGED:194-216,238-243`) |
| **Inspection/extraction** | Accessibility snapshots with interactive/compact/depth/CSS-scope/delta options; `read`; `get text/html/value/attr/title/url/count/box/styles`; visibility/enabled/checked checks; image/URL diffs; iframe support. | Native top-level AX tree with role, name, state, options, stable document-bound refs, title, and `truncated`; session `inspect` includes logs, last AX tree, and recording index. No generic getters, URL, CSS/semantic locators, deltas, nested iframes, or value export. | **Partial** | The missing extract/get/read surface is an agent-ergonomics gap. Sensitive values, iframe content, closed shadow roots, canvas, and custom controls are deliberately outside the AX security boundary. (`AB-CMD:20-27,65-79,136-159`; `AB-CORE:87-124`; `T-NATIVE:139-189`; `T-DAEMON:72-74`; `T-README:95-97,166`) |
| **Interaction** | Click with button/modifier/new-tab options, double-click, tap, fill/type, key press/combo/down/up, keyboard-only text, hover, focus, check/uncheck, native and custom ARIA select (including multiple/by label), drag, upload, mouse move/down/up/wheel, and semantic locator actions. | Fixed `click`, text-field `fill`, single `select`, and vertical `scroll`, addressed by current AX ref. Actions are serialized and revalidated. | **Partial** | Core safe interactions exist, but many standard interaction verbs and non-ref locators are absent. Password/OTP/card fields, file inputs, cross-origin links/forms, new-window targets, and downloads intentionally require human control. (`AB-CMD:81-134,214-249`; `T-ACTIONS:6-9`; `T-NATIVE:30-88,191-199`; `T-MANAGED:224-258`) |
| **Waits/timing** | Wait for selector/ref state, milliseconds, text, URL glob, download, `domcontentloaded`/`load`/`networkidle`, or JS function; configurable default timeout. | No public wait action or condition. A bridge RPC times out after 12 seconds; background observation runs every 1.5 seconds. | **Absent** | Agents must issue fixed follow-up actions or rely on failure/retry behavior. This is a high-impact core-agent gap, not a security boundary. (`AB-CMD:195-212`; `AB-CORE:152-164`; `T-ACTIONS:6-9`; `T-DAEMON:119-136`; `T-BRIDGE:67-78`) |
| **Screenshots/PDFs** | Current/full-page screenshots, change detection/thresholds, annotation, JPEG/PNG controls, PDF export; WebM/MP4 video with cursor and contact-sheet options. | Current viewport only, fixed JPEG quality 55, written without overwrite; Viewer replay stores sampled JPEG frames. No PDF, full-page, PNG, annotation, or change detection. | **Partial** | Current-state capture and bounded replay exist; document/evidence outputs are narrower. (`AB-CMD:161-193`; `T-MANAGED:250-255`; `T-BIN:46-49`; `T-README:83,93,167`) |
| **Tabs/sessions** | Named browser contexts, stable tabs with new/switch/close, new windows, `close --all`, and parallel isolated sessions. | Each TabFerre session is one extension-created background tab with owner, origin, control mode, and recording. CLI/MCP can open, list, inspect, close, and hand off; Viewer can take/resume/reveal. No user-tab adoption, window creation, or tab switching inside a session. | **Partial** | TabFerre intentionally does not control existing tabs. Its explicit per-session API differs from agent-browser's implicit active tab. Active session cap is 12. (`AB-CMD:332-363`; `AB-CORE:224-245`; `T-MCP:20-26`; `T-DAEMON:51-58,72-95`; `T-MANAGED:194-236`) |
| **Background-tab scheduling** | `tab keep live`, `tab keep throttled`, and `tab keep frozen`. Live mode keeps timers/frames at foreground rate and emulates visibility/focus while the tab remains in the background. | Opens every managed tab with `active: false`; normal actions do not focus Chrome, and only user-requested Viewer takeover/reveal focuses a tab. No keep-live, throttle, freeze, or focus/visibility emulation control. | **Absent** | Chrome throttles hidden timers to roughly once per second and stops animation frames, so polling, animations, and visibility-dependent flows can stall. This is a high-impact functional gap in TabFerre's central background-tab model, not a security boundary. (`AB-CMD:343-371`; `T-MANAGED:188-215`; `T-README:89`) |
| **Network/storage/cookies** | Request tracking/interception/mocking, HAR, cookies get/set/clear/import, local/session storage operations. | No public network, cookie, or storage tool. | **Deliberate security boundary** | TabFerre does not accept CDP commands, read cookies, or expose browser storage. (`AB-CMD:269-331,700-714`; `T-README:164-169`; `T-ACTIONS:6-9`) |
| **Auth reuse in the user's Chrome** | Profile reuse, auto-connect to running Chrome, saved state, auth vault, and direct login flows. | Managed tabs run in the user's normal Chrome, so they inherit the live site session without exporting credentials or cookies. | **Present** | The mechanism differs, but normal authenticated browsing is supported. `agent-browser` exposes more control; TabFerre makes the Chrome session the trust boundary. (`AB-AUTH:23-118`; `T-README:5,164-169`; `T-MANAGED:194-216`) |
| **Auth state/profile/vault APIs** | Cookie/storage state save/load, automatic restore validation, encrypted state, profile selection, auth vault/plugin credentials, and HTTP Basic Auth. | No state export/import, profile selection, vault, or Basic Auth API. Login/2FA is handled by human handoff. | **Deliberate security boundary** | Persisting or exporting authentication secrets is intentionally unavailable. (`AB-AUTH:104-169,251-282,328+`; `T-README:84,89,164-169`) |
| **Files/downloads/uploads** | Upload local files and click-to-download with configurable download path. | No upload/download command. File inputs and download links are rejected as human-control actions. | **Deliberate security boundary** | Deliberate file-system and untrusted-transfer boundary. (`AB-CMD:5,109,195-212`; `T-README:97`; `T-NATIVE:30-41,67-77`) |
| **Dialogs** | Automatic handling for `alert`/`beforeunload`; explicit accept/dismiss/status for dialogs. | No dialog API or automatic policy. README explicitly places site dialogs outside the tab-level isolation guarantee. | **Deliberate security boundary** | Agents can encounter blocking dialogs and must use human handoff/site-specific recovery. (`AB-CMD:409-417`; `T-README:165`) |
| **Viewport/device/media** | Viewport/scale, device emulation, geolocation, offline, headers, Basic credentials, color scheme/reduced motion, custom UA/proxy, WebGPU, input modes, iOS and WebDriver providers. | Uses the real desktop Chrome window and page state. No public viewport, device, geolocation, offline, media, header, UA, proxy, or credential controls. | **Absent** | A functional gap for responsive testing and deterministic automation. The use of regular Chrome is intentional, but lack of emulation APIs is not documented as a security boundary. (`AB-CMD:251-267,593-633`; `T-ACTIONS:6-9`; `T-MANAGED:194-258`) |
| **JS/eval/init scripts** | Arbitrary expression/script evaluation, stdin/base64 execution, init scripts, experimental WebMCP discovery/invocation, and plugin commands. | No caller-supplied JavaScript. Extension-provided isolated-world code receives only fixed actions and validated arguments; internal CDP calls are not exposed. | **Deliberate security boundary** | Deliberate code-execution boundary. (`AB-CMD:419-440,494-507,691-698`; `T-NATIVE:7-9,121-137`; `T-README:97`) |
| **Debugging: session observability/replay** | Action/request flow steps, stream, dashboard, session state, screenshots, and video. | Session logs, last AX snapshot, bounded JPEG frame archive, and Viewer replay. | **Partial** | TabFerre has useful per-session history, but no request steps, stream, dashboard, or high-fidelity recording. (`AB-CMD:310-330,483-537`; `T-DAEMON:74,119-136`; `T-README:93,167`) |
| **Debugging: console/errors/DevTools** | Console/errors, element highlight, and DevTools inspect. | No console/error collection, highlight, or DevTools attachment surface. | **Absent** | Functional diagnostics gap. (`AB-CMD:635-655`; `T-ACTIONS:6-9`) |
| **Tracing/profiling/performance/flows** | Trace/profiler, React/Web Vitals, axe audit, saved flows, and experimental WebMCP. | No tracing, profiler, performance audit, React tooling, saved flow, or WebMCP surface. | **Absent** | Functional testing/performance gap. (`AB-CMD:310-330,635-689`; `T-ACTIONS:6-9`) |
| **HAR/video** | HAR with configurable bodies and MP4/WebM recording. | No HAR or real video; replay is a sampled JPEG frame sequence. | **Partial** | Frame replay is useful evidence, but not HAR or video. HAR is excluded by the network/secret boundary; video export is absent. (`AB-CMD:177-193,289-308`; `T-README:93,167-169`) |
| **Electron/CDP/cloud/alternate environments** | Connects to Electron/running Chromium over CDP; engines include Chrome, Lightpanda, Firefox, and experimental Obscura; providers include iOS, Ladybird, Browserbase, Kernel, BrowserUse, Browserless, AgentCore, and plugins. | Chrome extension on regular desktop Chrome only; no Electron/WebView/CDP target, cloud provider, iOS, alternate engine, or sandbox browser. | **Absent** | Deliberate product boundary rather than a security omission. (`AB-HELP:261-326`; `AB-ELECTRON:7-128`; `AB-AGENTCORE:20-31`; `T-README:9,169`) |
| **Specialized skills** | Bundled skills: `agentcore`, `core`, `derive-client`, `dogfood`, `electron`, `modern-web-guidance`, `slack`, `vercel`, `vercel-sandbox`, and `webmcp-gen`. | Local versioned YAML skills over seven fixed actions. | **Absent** | API/product difference: TabFerre's YAML format cannot carry the code-bearing or environment-specific workflows in agent-browser's skill packs. (`AB-SKILL-LIST:1-10`; `T-README:148-160`; `T-SKILLS:9,35-68`) |
| **MCP tool surface** | Default `core` profile includes navigation, snapshots, interaction, waits, reads, screenshots, JavaScript eval, close, tab basics, and profile discovery; optional profiles expose network, state, debug, tabs, React, mobile, and all tools. | MCP mirrors TabFerre's narrower actions: open/list/inspect, snapshot/click/fill/select/scroll/navigate/screenshot/handoff/close, plus skills/run_skill. | **Partial** | API difference: TabFerre exposes no MCP wait, read, eval, tab-management, network, state, mobile, or debug profiles. (`AB-CMD:539-587`; `T-MCP:20-39`) |

## API differences that are not simply missing features

- `agent-browser --session` names an isolated browser context with its own tabs and storage. A TabFerre session is a managed **tab** with a fixed origin, owner identity, control mode, and action log. (`AB-SESSION:20-52`; `T-DAEMON:51-58`; `T-README:142-144`)
- `agent-browser` commands normally act on an implicit current session/tab. TabFerre requires an explicit session ID for every tab action and filters list/inspect/control by owner. (`AB-CMD:332-371`; `T-MCP:20-26`; `T-DAEMON:43-45,72-84`)
- MCP surfaces follow the same split. agent-browser's default `core` profile includes waits, reads, eval, tab basics, and profile discovery, with optional network/state/debug/tabs/React/mobile/all profiles. TabFerre MCP mirrors only its own narrow action set and has no MCP wait, read, eval, tab-management, state, mobile, or debug profile. (`AB-CMD:539-587`; `T-MCP:20-39`)
- TabFerre adds a first-class human-control protocol: handoff, page-dock takeover, and user return. Agent-browser exposes headed/manual login workflows but does not define the same managed ownership transfer. (`T-MANAGED:55-72,168-192,224-231`; `T-README:84-89`)
- agent-browser's CDP/BiDi connection and MCP server are capabilities. TabFerre uses CDP internally for native AX and fixed element functions, but intentionally does not expose CDP URLs or arbitrary commands. (`AB-CMD:35-40,539-587,593-633`; `T-NATIVE:7-9,109-137`)

## Other agent-browser-only orchestration

The 0.45.0 help also lists batch execution, confirmation/denial policy, clipboard, AI `chat`, dashboard/streaming, init scripts, proxy/header controls, profiles, plugins, saved flows, WebMCP, MCP tools, React tooling, accessibility audits, and performance vitals. These are not all browser primitives, but they widen the gap for QA, debugging, authenticated sessions, and unattended automation. (`AB-HELP`; `AB-CMD:310-330,442-587,593-739`)

## Practical implications

The smallest changes that would most improve TabFerre's core-agent parity without weakening its stated security boundary are:

1. Add condition-based waits (ref, text, URL, load state, and optionally an allowlisted readiness predicate).
2. Add an explicit keep-live mode for background tabs with focus/visibility emulation, or document the hidden-tab timing contract prominently and provide a safe way to wait for visibility-dependent state.
3. Add non-secret inspection getters and alternate locators (visible text, URL, attributes excluding value, role/name locator resolution).
4. Add keyboard/focus/hover/double-click/checkbox interaction verbs and horizontal scrolling.
5. Add full-page/PNG/annotated screenshot and PDF outputs.
6. Add viewport/device/media emulation and console/page-error capture if deterministic testing and debugging are product goals.

Network interception, cookie/storage access, file transfer, dialog automation, arbitrary JS/CDP, Electron, and cloud execution should remain explicit product decisions rather than being treated as accidental omissions.

## Version and source basis

- **Primary agent-browser baseline:** npm `agent-browser@0.45.0`. The extracted package declares the version in `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/package.json:1-18`; the matching native CLI returned `agent-browser 0.45.0`.
- **Publication date:** `npm view agent-browser@0.45.0 version dist.tarball time --json` reports `2026-11-25T20:46:43.289Z`.
- **Current npm tag:** `npm view agent-browser dist-tags.latest` returned `0.45.0`.
- **Package README:** the extracted `README.md` independently lists the same navigation, interaction, wait, capture, state, tab/dialog, debug, session/auth, MCP/WebMCP, streaming, and setup groups. (`AB-README:84-102`)
- **Installed local note:** `agent-browser --version` in the ambient environment still returns `agent-browser 0.27.3` from `/Users/lvhao/.local/share/mise/installs/node/26.3.0/lib/node_modules/agent-browser`. Its registry publication date is `2026-06-12T23:22:02.092Z`; local package mtime is `2026-06-14T01:32:21+08:00`. It is not the comparison baseline.
- **agent-browser source limits:** the 0.45.0 npm tarball contains the launcher, bundled skill data, and optional platform-package metadata; the runnable native CLI is in `@agent-browser/cli-darwin-arm64@0.45.0`. The package does not contain the full Rust implementation. Implementation claims therefore use the extracted binary's exact help output plus version-matched skill data.
- **TabFerre version:** `package.json:1-7` declares `tab-ferre 0.1.0`; `git rev-parse HEAD` returned `b02db0480efdf283f0fdbd3360da623a3a7e07f8`; commit date is `2026-11-27T16:18:58+08:00`.

Relevant additions between installed `0.27.3` and baseline `0.45.0` include `read`, snapshot deltas, richer click modifiers, tap, change-aware screenshots, MP4/contact-sheet recording, selector-state/download waits, saved flows, WebMCP, MCP stdio/tools, axe accessibility audits, plugins, restore validation, tab keep-state, alternate engines, and four additional specialized skills. These additions widen several gaps above; none restores a missing TabFerre capability. (`AB-HELP`; `AB-CMD:11-79,81-134,161-212,310-330,442-507,539-587,635-698`)

Exact command sources:

```text
npm pack agent-browser@0.45.0 --pack-destination /tmp/agent-browser-0.45.0-audit.iy2LrA
npm pack @agent-browser/cli-darwin-arm64@0.45.0 --pack-destination /tmp/agent-browser-0.45.0-audit.iy2LrA/native
/tmp/agent-browser-0.45.0-audit.iy2LrA/native/package/bin/agent-browser --version
/tmp/agent-browser-0.45.0-audit.iy2LrA/native/package/bin/agent-browser --help
AGENT_BROWSER_SKILLS_DIR=/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data /tmp/agent-browser-0.45.0-audit.iy2LrA/native/package/bin/agent-browser skills list
AGENT_BROWSER_SKILLS_DIR=/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data /tmp/agent-browser-0.45.0-audit.iy2LrA/native/package/bin/agent-browser skills get core --full
npm view agent-browser@0.45.0 version dist.tarball time --json
npm view agent-browser dist-tags.latest
agent-browser --version
node bin/tab-ferre.js help
git rev-parse HEAD
git log -1 --format='%H%n%aI%n%s'
```

Primary source aliases used above:

| Alias | Concrete local path |
| --- | --- |
| `AB-HELP` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/help-0.45.0.txt`, produced by the extracted 0.45.0 native binary's `--help` |
| `AB-SKILL-LIST` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/skills-list-with-env.txt`, produced by version-matched `skills list` |
| `AB-README` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/README.md` |
| `AB-CORE` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/core/SKILL.md` |
| `AB-CMD` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/core/references/commands.md` |
| `AB-AUTH` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/core/references/authentication.md` |
| `AB-SESSION` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/core/references/session-management.md` |
| `AB-ELECTRON` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/electron/SKILL.md` |
| `AB-AGENTCORE` | `/tmp/agent-browser-0.45.0-audit.iy2LrA/package/skill-data/agentcore/SKILL.md` |
| `T-BIN` | `/Users/lvhao/orca/workspaces/tab-ferre/main/bin/tab-ferre.js` |
| `T-ACTIONS` | `/Users/lvhao/orca/workspaces/tab-ferre/main/src/actions.js` |
| `T-MCP` | `/Users/lvhao/orca/workspaces/tab-ferre/main/src/mcp.js` |
| `T-DAEMON` | `/Users/lvhao/orca/workspaces/tab-ferre/main/src/daemon.js` |
| `T-BRIDGE` | `/Users/lvhao/orca/workspaces/tab-ferre/main/src/bridge.js` |
| `T-SKILLS` | `/Users/lvhao/orca/workspaces/tab-ferre/main/src/skills.js` |
| `T-MANAGED` | `/Users/lvhao/orca/workspaces/tab-ferre/main/extension/managed-tabs.js` |
| `T-NATIVE` | `/Users/lvhao/orca/workspaces/tab-ferre/main/extension/native-page.js` |
| `T-README` | `/Users/lvhao/orca/workspaces/tab-ferre/main/README.md` |
