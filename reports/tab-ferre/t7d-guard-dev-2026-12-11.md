# T7d 下载守卫：真实下载无 tabId 的归属修复

- 任务：`task_10551ff404dd` / 分支 `fix/t7d-guard`
- 基线：`ac6705e` 起手，完成后 rebase 到本地 `main` = `1b40376`（含 T5 与 3 个修复提交）
- 日期：2026-12-11

## 结论

真实 Chrome 的 `chrome.downloads.onCreated` 对点击触发的下载**不提供 `tabId`**，旧守卫在 `tabId` 缺失时直接返回，导致 `Content-Disposition: attachment` 文件落进下载目录；测试 fixture 手工塞了 `tabId`，所以旧测试是假绿。

现在守卫不再依赖 `tabId`：用下载的 `referrer`（其次 `url`、`finalUrl`）的 **origin + path** 去匹配当前 agent 会话的 tab URL。命中 agent 来源 → `cancel` + `removeFile` + `erase`，写一条 `download_blocked` 日志并把标签交回人工；能判定是人工标签 → 不拦；无法判定 → 放行并写 `download_unattributed`，不误杀。守卫不受 `TAB_FERRE_FILES` 影响。

## 真实 Chrome 实测（不是假设）

两台机器上都无法用 `--load-extension` 给正式版 Chrome 158 装临时扩展（Chrome 137+ 移除该开关；本次 `--disable-features=DisableLoadExtensionCommandLineSwitch` 也无效），改用 Chrome 158 自带的 CDP 命令装载未打包扩展：

```
Chrome 158.0.8127.109（--headless=new）
--remote-debugging-port=9333 --enable-unsafe-extension-debugging
CDP Extensions.loadUnpacked { path: "/tmp/t7d-probe/ext" }  → id ahcjpcfkkdafmiljmikbjnlecocggbgp
页面：http://127.0.0.1:18777/page 自动点击 <a href="/file">，
/file 返回 Content-Disposition: attachment; filename="probe.bin"
```

扩展把 `onCreated` 的原始 item POST 回来，实测字段（逐字）：

```json
{"bytesReceived":0,"canResume":false,"danger":"safe","exists":true,"fileSize":14,
 "filename":"","finalUrl":"http://127.0.0.1:18777/file","id":1,"incognito":false,
 "mime":"application/octet-stream","paused":false,
 "referrer":"http://127.0.0.1:18777/page","startTime":"2026-12-11T06:56:26.582Z",
 "state":"in_progress","totalBytes":14,"url":"http://127.0.0.1:18777/file"}
```

要点：

- **没有 `tabId`**，也没有 `byExtensionId` / `byExtensionName`（只有扩展自己发起的下载才有；页面下载这两个键整个不存在）。
- `referrer` 是**完整页面 URL**（同源点击保留 path；实测 HTTP `Referer` 头也是 `http://127.0.0.1:18777/page`）。
- `url` 是重定向前 URL，`finalUrl` 是重定向后 URL；`filename` 在 `onCreated` 时为空字符串，`state` 为 `in_progress`。
- 同一事件里 `chrome.tabs.query({})`（扩展带 `tabs` 权限）能拿到 `[{id,url:"about:blank"},{id,url:"http://127.0.0.1:18777/page"}]`，匹配所需的 URL 可见。
- 在 `onCreated` 里立即 `cancel` + `removeFile`：两步都成功；小文件可能已经写完（`search` 显示 `state:"complete"`），但 `removeFile` 后 `exists:false`，文件不留在磁盘上。`erase` 的正确调用形状是 `erase({id})`（传数字会报 `No matching signature`）。

限制说明：实测环境是 Chrome 158 headless + CDP 装载扩展，不是老板的日常 profile；扩展重载后的端到端验收仍由 QA 做。

## 归属规则与误杀分析

按证据强度排序，**第一个匹配到任何标签的来源决定结果**，避免弱字段把人工下载误判成 agent：

1. `referrer` 的 `origin+pathname` 与某个 tab 的 `origin+pathname` 相同：
   - 全是 agent tab → 拦截（`reason:"referrer"`）。
   - 只有人工/未托管 tab → 放行，不再看 `url`。
   - 同一页面既有 agent 又有非 agent tab → 放行 + `ambiguous_tab` 审计。
2. 没有来源匹配到 tab 时，看 `referrer`（或 `url`）的 origin 是否等于某个 agent 会话的 origin：是则放行 + `unmatched_path` 审计，否则不记录。
3. `item.tabId` 若存在（防御未来版本）仍走原来的精确匹配；`incognito:true` 一律跳过（扩展无法托管 incognito tab，按 URL 匹配会误杀隐私窗口）。

不误杀的取舍：

| 场景 | 结果 | 理由 |
| --- | --- | --- |
| 人工 tab 点同站下载 | 放行 | 没命中 agent tab，或命中人工 tab |
| 人工 tab 与 agent tab 同页 | 放行 + `ambiguous_tab` | 无法证明来源，宁可放过 |
| `Referrer-Policy: no-referrer` / 跨源只剩 origin | 放行 + `unmatched_path` | 不猜；这是已知盲区 |
| 下载 URL 恰好等于 agent tab 地址 | 拦截 | 属于 agent tab 内的导航下载 |
| 扩展自己的 `tab_ferre_download` | 跳过 | `byExtensionId` + `#ownedDownloads` 双保险 |
| incognito 下载 | 跳过 | 不可能是托管 tab |

拦截后把标签 `#setMode('human')` 交回：标题变成 `✋ Needs you · …`，后续 agent 动作得到 `HUMAN_CONTROL`，而不是继续操作一个刚触发下载的页面。

## 代码改动

- `extension/managed-tabs.js`
  - 新增 `downloadKey()`（origin+path，忽略 query/hash，避免把 token 带进比较）和 `downloadOrigin()`。
  - `#guardedDownload` 不再要求 `tabId`；`incognito` 跳过；保留 `tabId` 快速路径。
  - 新增 `#attributeDownload`（按上面规则）与 `#blockDownload`（discard → 审计事件 → 交回人工）。
  - `#notify(entry, extra)` 支持附带的 `download` 字段。
- `src/archive.js`：`log(session, action, outcome, details?)` 可选写入 `details`。
- `src/workspace.js`：`bridgeEvent` 把 `download_blocked` / `download_unattributed` 写进日志，`origin`/`url` 先过 `redactUrl`（页面可控，可能带 token）。
- `test/chrome-fixture.js`：`downloadItem` **默认不再生成 `tabId`**（真实形状）；补 `referrer`/`finalUrl`/`incognito` 透传和 `chrome.tabs.query`。
- `test/managed-tabs.test.js`：旧守卫用例改成无 `tabId` 的真实形状；新增人工同页歧义、origin-only 审计、incognito、双 agent tab 用例。
- `test/workspace.test.js`：`download_blocked` 落盘带原因、URL 脱敏、`download_unattributed` 记账。
- `docs/reference.md` / `docs/reference.zh-CN.md`：补充守卫语义（默认关闭也生效、归属方式、审计名）。

## 验证

基线（`ac6705e`，`npm ci` 后）：`npm test` → 696 pass / 0 fail；`npm run check-package` → `Package contents OK (73 files)`。rebase 后基线为 `main` = `1b40376`。

改动后：

```
npm test            → 708 tests, 708 pass, 0 fail (22.9s, rebase 到 main 1b40376 后)
npm run check-package → Package contents OK (73 files)
git diff --check    → clean
```

新增的 4 条守卫用例做过变异验证：临时把 `#attributeDownload` 改成直接 `return`（恢复旧的 tabId-only 行为），以下 4 条全部变红，说明测试不再假绿：

- `download guard: a click-started download has no tabId and is attributed by its referrer`（并断言 `'tabId' in item === false`）
- `download guard: two agent tabs downloading at once are both cleaned up`
- `download guard: a human tab showing the same page keeps the download and is audited`
- `download guard: an origin-only referrer from an agent page is passed but audited`

## AC → 测试

| AC | 测试 | 结果 |
| --- | --- | --- |
| 无 tabId 的页面下载在 agent tab 被拦下 | `download guard: a click-started download has no tabId …` | pass |
| 拦截有可读审计（reason/url） | 同上 + `download guard events are archived …` | pass |
| 人工 tab 下载不受影响 | 同上（humanItem） | pass |
| 人工与 agent 同页不误杀 | `download guard: a human tab showing the same page …` | pass |
| 无法判定时放行并审计 | `download guard: an origin-only referrer …` | pass |
| 多个 agent tab 并发都清理 | `download guard: two agent tabs …` | pass |
| 扩展自身下载与隐私窗口豁免 | `download guard: incognito …` + 既有 download 用例 | pass |
| 审计 URL 脱敏 | `download guard events are archived with the reason and a redacted url` | pass |

## 遗留风险

- `Referrer-Policy: no-referrer`、或跨源下载只剩 origin 时无法归属：放行 + `download_unattributed`（`unmatched_path`）。这是已知盲区，需要更强的信号（CDP `Page.downloadWillBegin` 或浏览器侧 deny）才能覆盖，本次不扩范围。
- 小文件可能在守卫异步执行前就写完；`removeFile` 会删掉，但磁盘上短暂存在。大文件在 `in_progress` 阶段被 `cancel`。
- 本次真实 Chrome 验证是 headless + CDP 装载；扩展重载后的真人点击验收由 QA 执行。
- 未开 PR。`git push` 被环境阻断（`github.com:443` TLS 失败，无代理，重试 3 次均失败），提交只在本地；该工作区与 QA 工作区共用 `/Users/lvhao/workspace/tab-ferre/.git` 对象库，QA 可直接在同一仓库里 `git log fix/t7d-guard` / checkout。另生成了本地 bundle（路径见 worker_done），联网后仍需正常推送。

## 交接

- 分支：`fix/t7d-guard`，工作区：`/Users/lvhao/orca/workspaces/tab-ferre/fix-t7d-guard`
- head：以 worker_done 里的 `git rev-parse HEAD` 实际值为准（本报告随同一提交入库，写死 SHA 会自指失效）。
- 推送状态：失败（网络）。GitHub 的 TLS 连接始终失败，本地提交与 bundle 已备好。
- `git status --porcelain` 为空。
