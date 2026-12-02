# Chrome Web Store Listing — TabFerre

> Last updated: 2026-12-02. Not submitted. Store publishing is deferred for now;
> the extension is distributed as an unpacked build produced by `npx tab-ferre setup`.

## Store listing

**Extension name:** TabFerre

**Short description:** Let your AI agent browse in separate Chrome tabs, with manual takeover whenever you need it.

**Detailed description:**

TabFerre lets your AI agent read and interact with websites in separate background tabs in your everyday Chrome browser.

Keep related research in named tab groups. Let your agent read pages, follow links, fill supported fields and take screenshots. Collect an explicitly selected set of detail pages sequentially in one tab, with compact results. Detected verification challenges stop the agent and start a handoff to you; incomplete handoffs are reported clearly. Take over any managed tab to handle sign-in or verification, then return control to your agent. Existing personal tabs remain outside the agent's managed workspace.

Ask your agent to follow the TabFerre installation instructions. It installs the local companion and connects supported clients. Add this extension to Chrome, confirm its permissions, and let the agent finish verifying the connection. The local companion currently supports macOS and Linux; Windows is not supported yet.

TabFerre has no built-in AI model. Requested page content and screenshots are returned to the agent client you connect. That client may send the content to its model provider under its own settings. TabFerre does not export browser cookies or upload activity logs to a TabFerre service. The local companion contacts npm for software updates.

**Category:** Developer Tools (confirm the available dashboard category before submission).

**Single purpose:** Allow a connected AI agent to read and interact with its own managed browser tabs while the user can take control.

**Primary language:** English; installation documentation is currently Chinese/English.

## Graphics and assets

| Asset | Dimensions | Status | File |
| --- | --- | --- | --- |
| Store icon | 128×128 PNG | Present; verify in dashboard | `extension/icon-128.png` |
| Screenshot 1 | 1280×800 or 640×400 | Required before submission | Managed research group and manual takeover |
| Screenshot 2 | 1280×800 or 640×400 | Recommended | Connected extension and agent installation verification |
| Small promo tile | 440×280 | Pending | Not created |

## Permissions justification

| Permission | Reason |
| --- | --- |
| `debugger` | Read accessibility information, deliver trusted input, take screenshots, generate PDFs and optionally observe selected responses already requested by the page in agent-created tabs. This supports compact sequential collection without creating or replaying site requests; no general debugging interface is exposed. |
| `scripting` | Add the manual takeover controls and execute fixed interactions in managed tabs. |
| `storage` | Remember managed tab bindings and user control state across extension worker restarts. |
| `tabGroups` | Group each user request's managed tabs and remove those groups when the request finishes. |
| `tabs` | Create, navigate, inspect and close the agent's managed tabs; observe tab closure and document changes. |
| `alarms` | Retry the local companion connection when it is temporarily unavailable. |
| `nativeMessaging` | Exchange agent requests and browser observations with the locally installed companion. |
| `http://*/*` | Allow user-directed browsing and interactions on arbitrary HTTP websites in managed tabs. |
| `https://*/*` | Allow user-directed browsing and interactions on arbitrary HTTPS websites in managed tabs. Website scope cannot be known at installation time. |

## Privacy and data use

The extension processes website content, URLs, titles, accessibility information,
screenshots, requested interactions and optionally selected JSON responses already
requested by a managed page. Response observation is opt-in (or scoped to an explicitly
requested collection batch), bounded in memory and discarded on detach/restart;
response bodies are not written to action archives. Request bodies, authentication
headers and cookies are not exported. Selected response bodies can still contain
personal or sensitive website content. These go through the local companion to
the user-selected agent client. The agent provider may receive this content.
Do not declare that page information can never leave the device.

The local companion retains bounded action logs, session metadata and explicitly
requested screenshots/PDFs. Action logs omit fill parameters, but page titles and
accessible names can contain personal information. Browser bindings and control
state are stored in Chrome local/session storage. No cookies API, analytics,
remote extension code or TabFerre-operated collection endpoint is used.

Automatic updates contact `registry.npmjs.org` to check package metadata and
download software. The Node bootstrap downloads runtime archives and checksums
from `nodejs.org`. These requests disclose normal network metadata such as IP
address; page content is not included.

The publisher must review the dashboard's disclosure categories against these
flows, including website content, browsing activity and any personal data in
requested content. Confirm the three limited-use/data-sale certifications before
submission.

**Privacy policy URL:** Pending — publish a policy matching the above behavior,
including retention, deletion, the connected client's role and publisher contact.

## Distribution and developer info

**Visibility:** Start with an unlisted beta; make public after installation acceptance.

**Regions:** Publisher to select.

**Publisher name / contact / support / homepage:** Pending publisher details.

## Release preparation

1. Publish a reachable agent installation document and bootstrap script.
2. Publish the npm package after its tests and package-content checks pass.
3. Upload only `extension/` contents as the store ZIP, with `manifest.json` at
   the root. Exclude npm code, tests and development state.
4. Obtain the store-assigned extension ID, add it to
   `package.json` → `tabFerre.extensionId`, bump the npm version and publish the matching build.
   Verify native `allowed_origins` uses that exact ID.
5. Finish screenshots, publisher details, privacy policy and disclosures.
6. Verify a clean macOS/Linux installation: agent bootstrap, human Chrome
   confirmation, agent doctor/open/snapshot/round-end; verify update and rollback.
7. Submit and track review. No store approval or publication is implied by this file.

## Version history

| Version | Date | Changes | Status |
| --- | --- | --- | --- |
| Unreleased | 2026-12-02 | Bounded one-tab sequential collection, compact reads, passive selected-response observation and challenge circuit breaker; no new permissions | Development |
| Unreleased | 2026-12-02 | Stop agent actions on detected verification challenges, start human handoff and report incomplete handoffs clearly | Draft |
| 0.1.1 | 2026-12-01 | Bilingual documentation and extension UI, uninstall command, package-content hygiene, dependency fix and explicit Windows-unsupported messaging | Draft |
| 0.1.0 | 2026-11-30 | Agent-driven installation, store-ID support, local automatic updates and protocol compatibility | Draft |

## Review notes

The extension requires broad site access and debugger access for its single
browser-assistance purpose. Provide reviewers a working local companion and
step-by-step verification instructions. Store extensions update through Chrome;
local program updates do not replace extension code. Existing unpacked development
builds retain their locally generated ID and require manual extension reloads.
