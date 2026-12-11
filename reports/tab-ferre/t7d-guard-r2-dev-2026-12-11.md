# T7d 守卫 r2：修掉误杀（origin-only referrer）

- 任务：`task_3f8f543c92a3` / 分支 `fix/t7d-guard2` / 工作区 `/Users/lvhao/orca/workspaces/tab-ferre/fix-t7d-guard2`
- 基线：`fix/t7d-guard` head `674a996`（r1 实现），其上 `1b40376`
- 日期：2026-12-11
- 对应 QA：`reports/tab-ferre/t7d-qa-2026-12-11.md`（B1 阻塞）

## 结论

r1 的「referrer 的 origin 命中 agent tab 就 cancel」确实会误杀人工跨源下载：跨源跳转时浏览器只发 origin-only referrer，任何 agent tab 恰好在该源上就会被命中。r2 把**判据从 origin 换成证据链**，并保留一条仅供脚本下载使用的精确匹配通道；无法判定时一律放行 + `download_unattributed`。

## 判定规则（实现后的实际行为）

按顺序：

1. **href 证据（主判据）**
   - 每个 agent tab 维护 `downloadRefs`：snapshot 返回的 `href`（需 `include:['href']`）与 agent 点击的 `<a href>` 的 `origin+path`。上限 512 条，超出丢最旧。
   - 证据在**导航时清空**：顶层 `Page.frameNavigated`、顶层 `Page.navigatedWithinDocument`、以及 `chrome.tabs.onUpdated` 里 URL 实际变化（后者覆盖「导航事件抢在下一命令之前」的竞态；测试 fixture 不发 `frameNavigated`，这条也是测试能测到的路径）。
   - 命中的 tab 还必须满足 `#referrerFits`：referrer 的 `origin+path` 与该 tab 当前 URL 精确相等；或者 referrer 是 **origin-only**（path 为 `/`、无 query/hash）且与该 tab 同源。
   - **恰好一个** tab 命中且没有人工 tab 共享同一 referrer（`#humanSharesReferrer`）→ 拦，reason `href`；多于一个命中 → 放过 + `ambiguous_tab`。
2. **精确 referrer（脚本下载）**
   - 仅当 referrer 带路径（不是 origin-only）时，找当前 URL 的 `origin+path` 与之相等的 tab；恰好一个且是 agent tab → 拦，reason `referrer`；多个 → 放过 + `ambiguous_tab`。
   - origin-only 的 referrer **永不**单独用来判归属——这正是 r1 的误杀来源。
3. **其余**：放过，写 `download_unattributed`，reason 为 `unmatched_path` 或 `ambiguous_tab`（`origin` 取 referrer 的 origin，其次下载 URL 的 origin）。

与 r1 相比的取舍：**宁可放过，不可误杀**。漏拦的代价是人工下载目录里多一个文件；误杀的代价是人工操作被静默取消 + tab 被交回人工（r1 的实际后果）。

## 五条反例 → 测试

| 反例 | 测试 | 结果 |
| --- | --- | --- |
| 1. 人工 tab 从 `site-a` 跨源跳到 `downloads-b` 下载（referrer=origin-only） | `download guard: a person downloading cross-origin keeps the file` | 文件保留，无 cancel/removeFile/erase，无 blocked 事件 |
| 2. 人工 tab 与 agent tab 同源不同 path | `download guard: a person on another page of the same site keeps the file`（referrer `/other`，下载 `/files/report.pdf`） | 保留；另由 `...exact page referrer` 测试断言无 human 共享时同源深 path 仍可拦 |
| 3. agent tab 点同源 attachment | `download guard: an agent click on a same-origin attachment is blocked` | `cancel`/`removeFile`/`erase` 全调用，blocked 事件 reason `href`，mode 回 `human` |
| 4. agent tab 导航后旧 href 不残留 | `download guard: snapshot hrefs are evidence and navigation clears them` | 旧链接下载放行（reason `unmatched_path`），同 tab 新页面上的链接仍被拦（reason `href`） |
| 5. iframe/异源文档触发 | `download guard: a request from another origin is never blamed on the agent tab`（href 已有证据，referrer 来自 `downloads-b`） | 放行，无 blocked 事件 |

另外保留/更新的守卫测试：同页人工 tab 共享 → `ambiguous_tab` 放行；origin-only referrer 的 agent 下载 → 放行 + `unmatched_path`；incognito 不匹配；两个 agent tab 并发下载各自清理。

## 验证

- `npm ci`（首次，node_modules 缺失）
- `npm test` → **713 tests / 713 pass / 0 fail**（23.8s）；基线 708，新增 5 条守卫用例
- `npm run check-package` → `Package contents OK (73 files)`
- `git diff --check` → 干净
- 红测试自证：把 `extension/managed-tabs.js` 还原成 `HEAD`（674a996）跑同一套用例 → 恰好 3 条新用例变红（跨源人工下载、click 拦截 reason `href`、snapshot 证据 + 导航清空），修复后全绿。

## 改动位置

- `extension/managed-tabs.js`
  - `originOnlyReferrer`、`#recordDownloadRefs`、`downloadRefLimit`
  - `#attributeDownload` 重写；新增 `#referrerFits`、`#humanSharesReferrer`、`#auditDownload`
  - 入口 `downloadRefs` 初始化；`Page.frameNavigated` / `Page.navigatedWithinDocument` / `chrome.tabs.onUpdated` 清空
  - snapshot 分支收集 href；click/tap 记录 `<a href>`（失败回滚记录）
- `docs/reference.md`、`docs/reference.zh-CN.md`：守卫判定规则、origin-only 不单独定归属、三种 reason
- `test/managed-tabs.test.js`：`linkedRef` 助手 + 上述 5 条反例

## 遗留风险

- 证据只覆盖 snapshot 与 click 两类来源；页面脚本自动触发、或在 snapshot 之后新渲染的链接，仍可能走到「放过」。这是刻意的误杀防护。
- `downloadRefs` 按 tab 保存、进程内存；扩展重载后为空（表现为放过一次）。
- 真实 Chrome 端到端由 QA 统一重载扩展后验证；本报告只含单测与打包校验。
