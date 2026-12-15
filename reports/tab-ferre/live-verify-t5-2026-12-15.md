# 真机补验：T5 下载 19 条矩阵 + PR #42 字节复核（2026-12-15）

## 1. 结论

- **T5 下载矩阵：真机已验通过（19/19）**。N1–N3、F1–F9、C1–C2、K1–K2、G1–G2 均在真实 Chrome + 真实扩展 + 真实 native host 上实跑通过；G3（文档与行为一致）为逐条静态对照通过。
- **PR #42 真机字节复核：阻塞（环境不符）**。宿主 `~/.tab-ferre/runtime` 仍是 12-14 19:24 安装的旧构建 `744e29bab1ac4d0a`，不含 PR #42（`lastAction`/默认增量/`--full`/batch 字段）。非 TTY 紧凑 JSON、TTY pretty 已验证；用显式 `--since` 测增量数值在研发数字 ±5% 内，但默认「动作后增量」无法在当前 runtime 上真机验证。待 RD 更新 runtime 到含 #42/#44 的最新 main 并重启 Chrome 后复验。
- **非阻塞**：显式 Agent 触发 `download` 时，审计日志每次都先多记一条虚假的 `download_unattributed unmatched_path`，之后才记 `download ok`/`download failed`；根因疑似 `extension/managed-tabs.js:607` 的 `onCreated` 与 `:802` `#ownedDownloads` 登记竞态，详见 §5。

## 2. 验证对象与环境

- 工作区：`/Users/lvhao/orca/workspaces/tab-ferre/docs-t5-reverify`（任务区分支 `docs/t5-reverify`，`HEAD 04fba792991565e77c74d90ba77d16a1717cd35e`；测试期间 `git status --short` 为空，未改产品代码）。
- 夹具：`fixtures/t5/server.mjs` 在 `http://127.0.0.1:18270`，`report.bin` 65536B，SHA-256 `4b640d85ab3ba30fd02c9fc9db4a8928f416322ad27022ea58a65aaee68a4df2`。
- Chrome：老板 10:04 重启；host pid 71840（10:04:15 启动）环境含 `TAB_FERRE_FILES=1`、`TAB_FERRE_UPLOAD_DIR=/Users/lvhao/.tab-ferre/upload-inbox`。
- CLI：本地工作树 `./bin/tab-ferre.js`（`/Users/lvhao/.local/share/mise/installs/node/26.3.0/bin/node`），`TAB_FERRE_OWNER=rd-t5120215-qa-verify`（22 字符）。
- 运行时指纹：工作树 build `b6e7964f28bd30a0`；host runtime build `744e29bab1ac4d0a`（`~/.tab-ferre/runtime/runtime.json` `source=/Users/lvhao/orca/workspaces/tab-ferre/test-qa-merge/`，文件指纹 `be350d923d13f7f0`）。**与任务书「runtime 与 main 逐字节一致」不符**，实际运行的是 12-14 19:24 旧构建。
- 说明：`run` 子命令返回 JSON，即使内部 `ok:false`，CLI 进程 rc 仍为 0；CLI 参数/协议错误 rc=1，stderr 为 `tab-ferre: [CODE] message`。

## 3. 测试矩阵逐条结果（附命令与返回原文）

统一前缀：`CLI="./bin/tab-ferre.js"`，`OWNER=rd-t5120215-qa-verify`，`S` 为当前会话 id。

| # | 场景 | 命令（示例） | 返回原文（关键字段） | 结论 |
|---|---|---|---|---|
| N1 | 默认下载/落盘/大小/内容/审计 | `run $S '[{"action":"download","ref":"#d"}]'` | rc=0 `{"ok":true,"completed":1,"results":[{"action":"download","ok":true,"result":{"path":"/Users/lvhao/.tab-ferre/downloads/12d0fe81-0581-4d37-a284-5dfc16986edb/report.bin","name":"report.bin","bytes":65536}}]}`；文件与夹具 SHA-256 一致，文件 0600、目录 0700；日志末尾 `download ok` | **通过（真机）** |
| N2 | 指定文件名 | `run $S '[{"action":"download","ref":"#d","name":"renamed.bin"}]'` | rc=0 `ok:true`，`name:"renamed.bin"`、`bytes:65536`，SHA 一致 | **通过（真机）** |
| N3 | 重名不覆盖 | `run $S '[{"action":"download","ref":"#d"}]'`（`report.bin` 已存在） | rc=0 `ok:true`，`name:"report-1.bin"`、`bytes:65536`，SHA 一致；原 `report.bin` 未变 | **通过（真机）** |
| F1 | 路径 `../evil.bin` | `run $S '[{"action":"download","ref":"#d","name":"../evil.bin"}]'` | rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Invalid file name","code":"PATH_DENIED"}}`；无文件 | **通过（真机）** |
| F2 | 绝对路径 `/tmp/evil.bin` | 同上 `name:"/tmp/evil.bin"` | rc=0 `code:"PATH_DENIED"`, `error:"Invalid file name"`；无文件 | **通过（真机）** |
| F3 | Windows 保留名 `CON.txt` | 同上 `name:"CON.txt"` | rc=0 `code:"PATH_DENIED"`, `error:"Invalid file name"`；无文件 | **通过（真机）** |
| F4 | 点/空格结尾 `trail.`、`' lead'` | 同上分别传两个 name | 两次均 rc=0 `code:"PATH_DENIED"`, `error:"Invalid file name"`；无文件 | **通过（真机）** |
| F5 | 非链接元素 | `run $S '[{"action":"download","ref":"#notlink"}]'`（标题 heading ref） | rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Download requires a link with an href","code":"INVALID_REQUEST"}}` | **通过（真机）** |
| F6 | 跨源链接 | `run $S '[{"action":"download","ref":"#cross"}]'` | rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Download URL leaves the session origin","code":"ORIGIN_MISMATCH"}}` | **通过（真机）** |
| F7 | 超 `TAB_FERRE_DOWNLOAD_BYTES`（默认 209715200） | `run $S '[{"action":"download","ref":"#big","timeout":10000}]'` | 0.282s rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Download exceeds the 209715200-byte limit","code":"FILE_TOO_LARGE"}}`；server 日志 `big.bin closed after 65536 bytes`；无沙箱目录、无残留 | **通过（真机）** |
| F8 | 慢下载超时 | `run $S '[{"action":"download","ref":"#slow","timeout":2000}]'` | 2.068s rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Download did not finish within 2000ms","code":"DOWNLOAD_TIMEOUT"}}`；日志 `download failed`；无残留 | **通过（真机）** |
| F9 | 非法 timeout | `run $S '[{"action":"download","ref":"#d","timeout":500}]'` | rc=1 stderr `tab-ferre: [INVALID_REQUEST] Invalid timeout` | **通过（真机）** |
| C1 | 同会话并发 | 两条 CLI 同时 `run $S` 下载不同文件 | 一条 rc=0 `ok:true` `c1a.bin` 65536 SHA 正确；另一条 rc=0 `{"ok":false,"completed":0,"failed":{"index":1,"action":"download","error":"Session is busy; retry after observing it","code":"TAB_BUSY"}}`；无半成品 | **通过（真机）** |
| C2 | 两会话并发同文件名 | 两独立会话同时 `run ... name:"same.bin"` | 两条均 rc=0 `ok:true`，分别落 `downloads/12d0fe81.../same.bin` 与 `downloads/fa90478e-29f2-43fe-8a5e-4e1a721f5311/same.bin`，均 65536B、SHA 正确，互不覆盖 | **通过（真机）** |
| K1 | 关闭会话清理 | 见下方清理记录 | 空下载目录被自动删除；非空目录保留；`list` 最终 `active:[]` `total:8` | **通过（真机）** |
| K2 | 符号链接不可被覆盖/穿越 | 会话 `18862f2d-f2e7-4c53-ab4a-e5de5c0b36df` 预置 `report.bin -> /tmp/t5-target.bin`（内容 `KEEP-TARGET-CONTENT`），再默认下载 | `ok:true` 生成普通文件 `report-1.bin` 65536B SHA 正确；`report.bin` 仍为 Symbolic Link，target 内容未变 | **通过（真机）** |
| G1 | 页面点击触发下载 → 拦截交人工 | 会话用 `dl-button.html`（blob 下载），`click $S '#go'` | **G1a** `dl.html` 点 `#d`：扩展直接 `tab-ferre: [HUMAN_CONTROL] External navigation or download requires human control (dispatched)` rc=1（native-page.js:299-300），mode 仍 agent，无日志/文件。**G1b** 点 `#go`：`click` rc=1 `[SETTLE_TIMEOUT] Settle timed out after 8000ms (dispatched)`（8.1s）；日志顺序 `control agent` → `download_blocked cause` `{origin:"http://127.0.0.1:18270",url:"blob:http://127.0.0.1:18270/..."}` → `control human` → `click failed`；mode=human；沙箱与 `~/Downloads` 无 `export.csv` | **通过（真机）** |
| G2 | 状态码 0 非 Agent 自发下载 | 单会话（仅一个 agent 同源页面，无其它同源 human）打开 `dl-script.html`，等 8s + `snapshot` | 首次有多 human 同源标签时日志 `download_unattributed ambiguous_tab`，文件保留 `~/Downloads/script-late.bin` 65536B；隔离复测会话 `65985aff-f96a-4970-87a8-9ef589cbfa9a` 日志 `download_unattributed unmatched_path`（url `.../files/report.bin`）并保留 `~/Downloads/script-late.bin` 65536B；无沙箱目录 | **通过（真机）** |
| G3 | 文档与实现一致 | 对照 `docs/reference.zh-CN.md` 环境变量/限值表/download 段落与代码 | 文档所列 path/timeout/UNAVAILABLE/HUMAN_CONTROL/DOWNLOAD_BYTES/TTL/cause/tab/错误码与实跑返回一致，未发现偏离 | **通过（静态）** |

### G3 文档核对点

- 环境变量与限值：`docs/reference.zh-CN.md:198`、`:278-279`（默认 209715200B、上限 1073741824B、TTL 604800000ms）。
- download 语义段落：`docs/reference.zh-CN.md:348`，实跑错误码 `INVALID_REQUEST`、`PATH_DENIED`、`ORIGIN_MISMATCH`、`FILE_TOO_LARGE`、`DOWNLOAD_TIMEOUT`、`TAB_BUSY`、`HUMAN_CONTROL` 均与文档/实现一致。
- 守卫审计：`download_blocked` cause/tab、`download_unattributed` ambiguous_tab/unmatched_path 均按文档出现。

## 4. 五类路径证据汇总

- **正常**：N1–N3（默认名、指定名、自动改名不覆盖；大小/SHA/权限 0600、目录 0700、审计条目齐全）。
- **失败**：F1–F4 路径约束（`PATH_DENIED`）、F5 非链接、F6 跨源、F7 超限（`FILE_TOO_LARGE`）、F8 超时（`DOWNLOAD_TIMEOUT`，2.068s）、F9 参数非法（rc=1 `INVALID_REQUEST`）；失败路径均无残留文件、无沙箱脏目录。
- **并发**：C1 同会话串行忙拒 `TAB_BUSY` 无半成品；C2 两会话同文件名并发各自落盘互不覆盖。
- **清理**：K1 空目录自动删除、非空目录保留、关闭后 `list` 无活跃会话；K2 符号链接不穿越/不被覆盖；失败/超时/超限均无残留（`~/Downloads` 与沙箱）。
- **安全**：路径约束（`../`、绝对路径、Windows 保留名、点/空格结尾、symlink）全部拒绝或安全改名；跨源拒绝；自发下载按 cause/tab/无法归属三档处理（拦截→`download_blocked` 并 mode=human；无法归属→保留文件并记 `download_unattributed`）；未修改任何产品代码。

## 5. 阻塞项

### B-1 PR #42 真机字节复核环境 runtime 过旧（阻塞）

- **现象**：host pid 71840 来自 `~/.tab-ferre/runtime`（build `744e29bab1ac4d0a`，12-14 19:24 安装，`source=test-qa-merge`），未包含 PR #42；工作树 main 为 build `b6e7964f28bd30a0`。
- **证据（真实 CLI）**：
  - `snapshot $S --full` → rc=1 `tab-ferre: [INVALID_REQUEST] Unexpected arguments`（旧 host 不认识 `--full`）。
  - 同一表单 fixture 跑 8 次真实 CLI（Linux 风格管道，非 TTY）：
    - 默认（无 `--since`）：`open 265B`、`snapshot 19463B`、`fill×3 101B×3`、`snapshot 19795B`、`click 115B`、`snapshot 19918B`，合计 **59,859B**；stdout 为单行紧凑 JSON。
    - 研发 PR #42 数字（`reports/tab-ferre/task_a66c7fa65f56-dev-r1-2026-12-14.md`）：81,885B→20,932B（−74.4%）；fill 后 27,129B→659B；click 后 27,302B→452B。
    - 差异原因：旧 runtime 无 `lastAction`，动作后 `snapshot` 仍返回全量（19,795/19,918B）而非 delta；此外后续 main 的 PR #30 在 `fill`/`click` 返回里增加了 `settled`/`document`/`readyState`（各 101/115B，PR #42 时为 26B）。
    - 用显式 `--since <id>` 在当前 runtime 触发 delta 实测：fill 后 **662B**（研发 659B，+0.5%）、click 后 **453B**（研发 452B，+0.2%）、8 次合计 **21,261B**（研发 20,932B，+1.6%，在 ±5% 内）。
  - **TTY pretty 验证通过**：`script -q /tmp/pr42-tty.out ... snapshot $S` 输出 945 行、含缩进 `  "document": ...`；非 TTY 输出 1 行 19,463B。
- **影响**：PR #42 的「默认动作后增量」无法在当前真机上验到；只完成了紧凑 JSON、TTY pretty、以及显式 delta 数值复核。
- **解除条件**：RD 将 `~/.tab-ferre/runtime` 更新到含 PR #42/#44 的最新 main 并重启 Chrome（新 host 继承新 runtime）后，重跑同一 8 次调用序列即可闭环。

## 6. 非阻塞清单

### NB-1 显式 Agent 下载每次先多记一条虚假 `download_unattributed unmatched_path` 审计

- **位置**：`extension/managed-tabs.js:607`（`chrome.downloads.onCreated` 守卫提前判定无归属）与 `extension/managed-tabs.js:802`（`#ownedDownloads` 在 `downloads.download` resolve 后才 `set`）之间的竞态；现有 fixture `test/chrome-fixture.js:57-65` 在 `onCreated` 时假定 `item.byExtensionId` 已填，未覆盖真实时序。
- **期望行为**：Agent 自身触发的 `downloads.download` 不应产生 `download_unattributed` 日志；仅真正无法归属（`ambiguous_tab` / `unmatched_path`）才记。
- **复现**：对任意会话执行 `run $S '[{"action":"download","ref":"#d","name":"audit-check.bin"}]'` 后看 `inspect $S` 的 `logs`：先出现 `download_unattributed unmatched_path`（`details.url` 为被下载 URL），之后才是 `download ok`。
- **影响**：只增加审计噪声和一次短暂告警，不影响下载成功/失败语义与文件内容（N1–N3 文件均正确）。已写入报告，由 RD 记入 item 160。

### NB-2 文档口径冲突（上一轮遗留）

- **位置**：`docs/reference.zh-CN.md:348` 与方案 AC「被守卫下载→明确错误码」表述：文档描述「拦截→`download_blocked`+交回人工；无法判定→放行+`download_unattributed`」，与 AC 的「明确错误码」措辞不完全一致；实跑行为与文档一致（G1 为 `HUMAN_CONTROL` / `SETTLE_TIMEOUT`，G2 为放行+`download_unattributed`）。建议文档/AC 后续统一口径，不阻塞本次验收。

## 7. 清理记录

- 关闭全部验证会话：`12d0fe81-...`、`557b14cb-...`、`fa90478e-...`、`18862f2d-...`、`1fd0cd2f-...`、`aa041c00-...`、`65985aff-...` 均为 closed。
- 空下载目录自动移除；非空测试目录 `~/.tab-ferre/downloads/12d0fe81-...`、`fa90478e-...` 事后手工删除；`~/Downloads/script-late*.bin` 删除。
- 测试产物 `/tmp/t5-*` 清理；未触碰 `~/Downloads/未确认 916500.crdownload` 等无关文件。
- `~/.tab-ferre/downloads/` 已无残留文件；测试结束时 fixture server 停止；`git status --short` 为空。
