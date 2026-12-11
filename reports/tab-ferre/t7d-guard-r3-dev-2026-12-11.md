# T7d 守卫 r3：按「我方动作因果」归属，消除 iframe 误杀

- 任务：`task_29de81bcc76f` / 分支 `fix/t7d-guard3` / 工作区 `/Users/lvhao/orca/workspaces/tab-ferre/fix-t7d-guard3`
- 基线：`fix/t7d-guard2` head `e92ba7f`
- 实现提交：`e8ee8b1b07006345762a3549e252ba23e2f0e1c9`（本报告随后单独提交，分支 head 以 `git rev-parse fix/t7d-guard3` 为准）
- 日期：2026-12-11
- 对应 QA：`reports/tab-ferre/t7d-qa-r2-2026-12-11.md`（人工页面内嵌 agent 源 iframe 被误杀）

## 结论

r2 用「agent tab 见过的 href 集合」做全局认领，人工页面内嵌 agent 源 iframe 时 referrer 和链接都能对上，导致误杀。r3 删掉静态链接证据，改为**因果归属**：只有 agent 在该 tab 里刚点过/按过 Enter，且下载仍在时间窗内、referrer 仍指向动作页面或动作目标、目标与 tab 同源（或 blob:/data:）时才取消；其余一律放行并审计。无 `tabId` 时不再用任何全局 URL 集合认领。

## 判定规则（实现后的实际行为）

1. `click` / `tap` / `dblclick` / `press`（按键为 Enter）在 agent tab 执行前记一条 cause：`{at, url:标签当时URL, href:动作目标的同源href或null}`；动作失败（如 `STALE_REF`）立即丢弃该 cause。
2. cause 窗口默认 2000ms，`TAB_FERRE_DOWNLOAD_CAUSE_MS` 覆盖，上限 60000ms；每个 tab 最多保留 16 条，按时间惰性清理（无定时器）。
3. `onCreated` 无 `tabId` 时：referrer（去 query）等于 tab 当前 URL，或等于任一有效 cause 的 `url`/`href`，且下载目标与 tab 同源或为 `blob:`/`data:` → `cancel` + `removeFile` + `erase` + `download_blocked`（reason `cause`）+ 交接人工。
4. 其余放行：能对上某个 agent 源但无法证明是我方动作 → `download_unattributed`（`ambiguous_tab` 或 `unmatched_path`），不取消、不交接。
5. 旧 `tabId` 快路径保留（reason `tab`），仅作未来兼容；真实 Chrome `DownloadItem` 无 `tabId`。
6. `TAB_FERRE_FILES` 未设时守卫照常生效；`tab_ferre_download` 自身创建的下载经 `#ownedDownloads` 豁免，行为未改。

## AC → 测试映射

| AC | 测试 | 结果 |
| --- | --- | --- |
| AC-1 agent tab 2s 内点同源附件 → cancel | `download guard: an agent click on a same-origin attachment is blocked` | pass |
| AC-1 变体：按钮点击解释脚本下载 | `download guard: a click on a button explains a script-driven download` | pass |
| AC-1 变体：Enter 按键也是 cause | `download guard: an Enter press on the page is a cause` | pass |
| AC-1 变体：blob: 无同源可比值仍归属 | `download guard: a click explains a blob download with no comparable origin` | pass |
| AC-2 人类同源不同 tab → 放行 | `download guard: a person on another page of the same site keeps the file` / `...a human tab showing the same page keeps the download and is audited` | pass |
| AC-3 人工页面内嵌 agent 源 iframe → 放行 | `download guard: a person clicking inside an agent-origin iframe keeps the file` | pass |
| AC-4 origin-only 跨源人工下载 → 放行 | `download guard: a person downloading cross-origin keeps the file` | pass |
| AC-5 点击 3s 后落盘 → 放行 + 审计 | `download guard: a download after the cause window is passed and audited`（窗口缩到 25ms，等 40ms） | pass |
| AC-5 变体：动作失败不留 cause | `download guard: a failed click leaves no cause behind` | pass |
| AC-6 `tab_ferre_download` 不受影响 | 既有 download 工具用例（所有权、PATH_DENIED、HUMAN_CONTROL 等） | pass |
| AC-7 默认关时守卫仍生效 | 全部守卫用例都未设 `TAB_FERRE_FILES` | pass |
| AC-8 真实 `DownloadItem` 形状（无 tabId） | fixture `host.downloads.create` 不注入 tabId；agent click 用例断言 `'tabId' in item === false` | pass |
| 并发：两个 agent tab 同时下载都清理 | `download guard: two agent tabs downloading at once are both cleaned up` | pass |
| 无主下载不误杀：incognito / 跨源点击 | `download guard: incognito downloads are never matched to a managed tab` / `an agent click cannot claim a file from another site` | pass |

## 验证证据

- `npm test` → **717 passed / 0 failed**（24.8s；基线 713 passed）
- `npm run check-package` → **Package contents OK (73 files)**
- `git diff --check` → 干净
- 负向对照：临时让 `#liveCauses` 返回空，5 个依赖 cause 的用例（agent click、button、Enter、双 tab、blob）全部变红，9 个放行类用例仍绿 —— 证明新用例真的在测因果归属，而不是只断言「不抛错」。
- 文档：`docs/reference.md`、`docs/reference.zh-CN.md` 的下载段同步改为因果规则、新审计原因与窗口配置。

## 权衡与已知限制

- **JS 延迟下载会漏拦**：点击后超过窗口才创建的下载（定时器、异步生成）判为无主放行。这是设计取舍：窗口拉长会把「人点完 agent 后自己下载」重新算成 agent 的。当前默认 2s 覆盖同源直链和同步脚本下载，实测 `DownloadItem` 在点击后通常 <500ms 创建。
- **同源并发仍可能误杀**：agent 在 tab T 刚点过，同一 2s 内人工页面里 iframe 恰好从同源发起下载且 referrer 对得上，仍会被认领。要彻底消除需要 Chrome 提供发起 tab（`DownloadItem.tabId` 目前不存在）；用窗口把概率压到很低。
- **跨源点击后由目标站跳转触发的下载**：若最终 referrer 变成目标站、`item.url` 也在目标站，则不满足同源条件，会放行（偏安全）。
- 审计事件只带 `action/origin/url/reason`，不含 query（`downloadKey` 去 query），不泄漏 token。

## 遗留

无。分支已 push，未开 PR（按约定等 QA/老板批准）。
