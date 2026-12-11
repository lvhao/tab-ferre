# tab-ferre T7b 研发报告：扩展下载（download/status/cancel/release + 守卫 + manifest 权限）

- 分支：`feat/t7b-downloads`
- 工作区：`/Users/lvhao/orca/workspaces/tab-ferre/feat-t7b-downloads`
- 基线：`origin/main` = `9651b8a`（T7a 已合并，`src/files.js` 原语冻结）
- 事实源：`reports/tab-ferre/files-sandbox-arch-2026-12-11.md` §2.1 步骤 3–6、§6 T7b、AC-F4…F8

## 1. 提交

| 顺序 | SHA | 说明 |
| --- | --- | --- |
| A | `0911f164c90082d4433d131973e2fb16a5f63b0e` | `feat(extension): request the downloads permission`——仅 `manifest.json` 加 `downloads` + `CHROMEWEBSTORE.md` 权限表一行，无行为变化，可单独合并发布 |
| B | `c3a3826816d4027c5dec9572235cbe4c797097c3` | `feat(extension): download, status, cancel and release actions`——四个协议分支、`#ownedDownloads`、`onCreated` 守卫、fixture 与测试 |

功能代码的 head 为提交 B。本报告作为独立 docs 提交落在其后，最终分支 head 以 `worker_done` 回报为准（与 `git rev-parse HEAD` 一致）。

## 2. 改动摘要

- `extension/manifest.json`：`permissions` 增加 `"downloads"`（提交 A）。
- `extension/managed-tabs.js`
  - `#ownedDownloads` 记录 `downloadId → {session,item}`；`#forget` 关闭 session 时按 session 清理（`cancel`/`removeFile`/`erase`）。
  - `download`：先查 `#downloads`（缺 API → `UNAVAILABLE`），从 ref 读 `href`，校验 http(s)、≤2048、同 origin，`#dispatch` 后 `chrome.downloads.download({conflictAction:'uniquify',saveAs:false})` 并登记所有权。
  - `download_status`：`search({id})`，超 `maxBytes`（`totalBytes` 或 `bytesReceived`）即 `cancel`+`removeFile`+`erase` 并回报 `state:'interrupted'`、`error:'USER_CANCELED'`；记录被外部清掉时只有本扩展取消过的才继续回报最后一次观察，否则 `ACTION_FAILED`。
  - `download_cancel`：清理三步 + 释放所有权；`download_release`：可选 `removeFile`，先 `cancel` 防止写一半被擦除，再 `erase`。
  - 三个控制分支放在 `entry.mode` 检查之前（handoff 后仍可收尾），`download` 仍在 agent 检查之后。
  - `chrome.downloads.onCreated` 守卫：只处理「非本扩展发起、不在 owned、属于 agent 模式 session 标签页」的下载，立即 `cancel`+`removeFile`+`erase`；human/未托管标签页不动。
  - 清理三步各自 best-effort，因为 Chrome 对已完成/已擦除记录会拒绝 `cancel`/`removeFile`。
- `extension/errors.js`：新增 `UNAVAILABLE`；`codeFor` 把 `File inputs require human control`、`External navigation or download requires human control` 映射为 `HUMAN_CONTROL`（AC-F8 回归要求；此前落到 `ACTION_FAILED`）。
- `test/chrome-fixture.js`：假 `chrome.downloads`（`download/search/cancel/removeFile/erase/onCreated`），API 发起 item 带 `byExtensionId`，页面发起 item 不带；可配置 `downloads:false` 模拟无权限。
- `test/managed-tabs.test.js`：新增 10 个用例（详见映射表）。

## 3. AC → 测试映射

| AC | 测试（`test/managed-tabs.test.js`） | 结果 |
| --- | --- | --- |
| AC-F4（超限即 cancel+removeFile+erase） | `download_status: exceeding maxBytes cancels and erases for total or received bytes`（`totalBytes` 与 `bytesReceived` 两条断言） | pass |
| AC-F5（超时/中断时清理，扩展侧） | 扩展侧由 `download_cancel` 覆盖：`download_release: optionally removes the source file, erases the record and drops ownership`、超限用例；轮询预算与 `DOWNLOAD_TIMEOUT` 属 host（T7c） | pass（扩展侧） |
| AC-F6（interrupted 原样回报，可清理） | `download_status: an interrupted download reports the Chrome error and cancel cleans the record` | pass |
| AC-F7（onCreated 守卫；human 不拦；显式下载不被拦） | `download guard: cancels page-started downloads in agent tabs, not human or unmanaged tabs`、`download guard: two agent tabs downloading at once are both cleaned up`、`download: an explicit link starts one owned download and status reports progress` | pass |
| AC-F8（缺权限 `UNAVAILABLE`；click/file input 仍 `HUMAN_CONTROL`） | `download: an extension without the downloads permission reports UNAVAILABLE before dispatch`（断言 `dispatched === false`）、`download: download links and file inputs still require human control` | pass |
| 范围外守护：跨 session 不能读/取消 | `download_status: another session cannot read or cancel an owned id` | pass |
| 入口校验 | `download: rejects missing, non-http and cross-origin hrefs` | pass |

## 4. 验证证据

- 基线（改动前，`origin/main` = `9651b8a`）：`npm test` → 613 passed / 0 failed。
- 改动后：`npm test` → **623 passed / 0 failed**，约 22.1s（+10 新用例）。
- 定向：`node --test test/managed-tabs.test.js` → 62 pass / 0 fail。
- `git diff --check` 干净。
- 反向验证（临时改坏后还原）：注释掉 `#guardDownloads()` → 两个守卫用例变红；删掉 `codeFor` 的 HUMAN_CONTROL 映射 → `download links and file inputs` 变红。确认新测试真实覆盖，不是只断言不抛错。
- 真实 Chrome：未启动。解码入口、所有权、守卫与清理都能在 fixture 层证明；真实权限行为留待 T7c 端到端验证（见 §6）。

## 5. 已知限制与留待 T7c/T8

- `process.env.TAB_FERRE_FILES`（host 侧，默认 `0`=off）与 `UNAVAILABLE`/`FILE_TOO_LARGE`/`DOWNLOAD_TIMEOUT`/`DOWNLOAD_FAILED` 的对外映射在 `src/workspace.js`、`src/actions.js`、`src/mcp.js`、`src/errors.js`，按方案归 T7c，本组未改。
- `download_status` 的 `maxBytes` 只做扩展侧兜底取消；`FILE_TOO_LARGE` 状态码由 host 生成。
- `download_release` 假定 host 已把文件移出 Chrome 下载目录再 `removeFile:true`；若 host 漏移，`removeFile` 会删掉 Chrome 目录里的成品文件（方案要求 host 负责移动，扩展不碰任意绝对路径）。
- PDF 预览等真实 Chrome 的 `danger` 提示无法在 fixture 复现；`saveAs:false` 下若 Chrome 仍弹窗，扩展不会自动确认，属需要在真机确认的行为。
- `onCreated` 守卫依赖 `chrome.downloads` 权限，只有发布权限版（提交 A）并重载扩展后才生效；未重载时旧扩展没有 `downloads` API，`download` 报 `UNAVAILABLE`，守卫自然不存在。
- 发布策略：先单独发提交 A（权限），观察后再随 T7c 翻转 `TAB_FERRE_FILES`；本组不默认打开。

## 6. 交接状态

- 分支已 push 到 `origin/feat/t7b-downloads`（见 `worker_done`）。
- 工作树干净，无未提交改动；未开 PR（等老板批准）。
- 供 QA 复验：head 完整 SHA、分支名、工作区路径、`git status --porcelain` 为空。
