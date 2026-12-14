# TabFerre 0.3.0 vs agent-browser 0.45.0: re-audit

Re-audit date: **2026-12-14**
Supersedes: [`agent-browser-gap-audit.md`](./agent-browser-gap-audit.md) (2026-11-27, TabFerre 0.1.0).

Baselines:

- TabFerre `0.3.0`, protocol 2, `HEAD = eb80ea89430bb815ab4b71c3823781e21eb90753` (2026-12-14), branch `docs/regap`.
- agent-browser `0.45.0`, published `2026-11-25T20:46:43.289Z`, the latest npm `dist-tags.latest`. **It has not moved since the previous audit**, so every difference below is a TabFerre-side change.

Method: enumerate TabFerre's public surface from code, not from the old audit (`src/actions.js` 43 actions, `src/mcp.js` 58 tools, `extension/managed-tabs.js` handlers), then diff it against the 0.45.0 help text and version-matched skill data. One live corroboration run (owner `rd-regap-20261214-corrob`, 1 read-only tab, `round-end` closed it). No product code changed.

This document is also the architecture deliverable for the item: §6–§8 carry the decisions, AC set and test matrix for the follow-ups, so an implementer never re-derives them.

---

## 1. One-page conclusion

Classified 35 capability rows:

| 分类 | 条数 | 含义 |
| --- | ---: | --- |
| 已补齐 | 18 | 0.1.0 时缺、0.3.0 已有一等能力（或等价更强者） |
| 有意边界 | 7 | 能力缺失是产品/安全决定，不是欠账 |
| 真缺口 | 6 | 非边界、能补、且对四条期望有实际影响 |
| 口径差异 | 4 | 两边都强，模型不同（不是谁缺） |

老审计列了 6 条 highest-impact gap 和 6 条 practical implication；**6 条全部关闭**（waits、keep-live、get/read/is/find、交互词表、截图/PDF/标注、emulation + console/errors），另外补了它没列的 `extract`、`snapshot --since`、按轮分组、并发批量、workflow、凭据保险库、分级挑战与 handoff 令牌。旧审计里标 `Deliberate security boundary` 的 5 项（network/storage/cookies、auth state/vault、files、dialogs、JS/eval）**一项没动**——这不是进度慢，是边界稳定。

按老板四条期望：

| 期望 | 判断 | 证据 |
| --- | --- | --- |
| 1 任务清晰分组 | **强项** | 一轮 = 一个 Chrome 标签组（`title` 为任务名、组色 green/warned orange、`collapsed`）`extension/managed-tabs.js:646-680`；`roundKey = sha256(owner\0roundId)` `src/workspace.js:37-38`；每轮 10 个标签 `src/workspace.js:565-570`、浏览器全局 20 `src/lifecycle.js:62`。agent-browser 只有命名 session + `tab list`（`AB-CMD:332-372`），没有用户可见的轮次分组。 |
| 2 独立注意力 | **强项** | 单 session 严格串行，忙则 `409 TAB_BUSY`（`src/workspace.js:635,1044`）；2 级挑战只暂停**被挑战会话**并保留队列位置，3 级才停 owner 调度并只关同轮 agent 标签，其他 owner 完全不受影响（`docs/reference.zh-CN.md:119-131`，`src/workspace.js:471-560`）；`handoff_restore` 用 10 分钟 HMAC 令牌。agent-browser 没有「挑战只暂停一个会话」这个概念，它的挑战处理是人工/headed 流程。 |
| 3 高效操作 | **持平偏弱** | 强在批量与流水线：`read_many` 10 并发、`open_many` 波次 ramp、`for_each` 20×10、`workflow` 32 步 + digest + async + `runs` 7 天（`src/many.js:6-14`、`src/batch.js:5-13`、`docs/reference.zh-CN.md:133-175`）；`snapshot --since` 直接返回 added/removed/changed（`src/workspace.js:1097-1130`），`core` 档 44/58 工具 + 紧凑 schema + 本地 `help`（`src/mcp.js:143,148,16-71`）。弱在**单页信息密度**：`read` 无任何参数、固定 `innerText` 20k 上限（`src/actions.js:72`、`extension/native-page.js:808-889,2149-2151`），而 agent-browser 的 `read` 有 `--outline`、`--filter`、`--raw`、`--max-output`、`--llms`，且对显式 URL 直接走 `Accept: text/markdown`（`AB-CMD:20-27`）；`find` 只支持唯一匹配，没有 `first|last|nth`（`AB-CMD:81-84` vs `extension/managed-tabs.js:1145-1162`）。 |
| 4 高敏站尽量不触发风控 | **强项** | 真 Chrome 真档案，天然带登录态（`README.md:23`）；60+ 高危站默认拟人输入（曲线指针、25% 过冲、55–150ms 按住、对数正态键间隔、IME 分段、可播种）`docs/reference.zh-CN.md:190`；读操作不耗 pacing，只有 `open/navigate/reload/click new_tab/open_many` 计入 `docs/reference.zh-CN.md:110-131`；三级挑战策略 + 人机交接；`secret_fill` 一次性 30 秒令牌且不回显（`docs/reference.zh-CN.md:221-233`）。agent-browser 需要自己选 profile / `--state` / `--auto-connect` 才有登录态（`AB-HELP:238-255`），并且没有 pacing 治理与挑战分级。 |

**一句回应架构师：**「差距还比较多」在命令计数上成立（agent-browser 有 100+ 子命令、8 档 MCP profile、多引擎/云/CDP/eval/HAR），但按老板这四条加权，TabFerre 在分组、独立注意力、高敏站三条上领先，只有「单页读取密度」和「文件上传」是实质差距——把 agent-browser 作为一个自建浏览器运行时该做的事（launch flags、引擎、云、HAR、eval）算进差距，等于要求 TabFerre 变成另一个产品。

---

## 2. Capability matrix

Classification is exactly one of: **已补齐 / 有意边界 / 真缺口 / 口径差异**. Every row cites the current code or doc; "无该 action" is backed by the full 43-action enumeration at `src/actions.js:59-102`.

| # | Capability | agent-browser 0.45.0 | TabFerre 0.3.0 | 分类 | 证据 / 影响 |
| ---: | --- | --- | --- | --- | --- |
| 1 | 导航与历史 | `open/goto/navigate`, `back`, `forward`, `reload`, http(s)/file/about/data, CDP attach | `open`/`navigate`/`back`/`forward`/`reload` + iframe 作用域；跨 origin 拒绝 | 已补齐 | `AB-CMD:11-40`；`src/actions.js:59-102`；`extension/managed-tabs.js:968-990`；跨源 `400 ORIGIN_MISMATCH` `src/workspace.js:1020`、new-tab 链接 `409` `src/workspace.js:1072` |
| 2 | SPA 路由跳转 | `pushstate`，自动识别 next router（`AB-CMD:164-168`） | 无 `pushstate`；不伪造历史，靠真实点击/输入触发路由 | 口径差异 | `src/actions.js:59-102` 无该 action；`docs/reference.zh-CN.md:31`。需要直达某个 SPA 路由时，现方案是点击站内入口或 `navigate`（后者是同源整页加载，不是客户端路由） |
| 3 | AX 快照 | `-i/-c/-d/-s`，变更靠单独 `diff snapshot`（`AB-CMD:110-122,155-159`） | 同四项 + `include href\|src` + `since` 直接返回 `added/removed/changed` + `frames` | 已补齐 | `src/actions.js:61-70`；`extension/native-page.js:1874-1979`；`src/workspace.js:1097-1130`。真机：`snapshot --since <id>` → `{delta:true,added:[...]}` |
| 4 | 页面读取 | `read [url]`，`--outline/--filter/--raw/--max-output/--llms`，显式 URL 走 markdown 抓取（`AB-CMD:20-27`） | `read` 无参数：`innerText` 折叠空白，默认/固定 20k 截断，硬上限 100k 但不可达 | 真缺口 | `src/actions.js:72`（`read: {}`）；`extension/native-page.js:808-889,2149-2151`。超过 20k 的正文 `truncated:true` 且无法翻页，只能写 `extract` CSS 字段 |
| 5 | 结构化抽取 | 无等价命令（`read --filter` 只是标题分节） | `extract`：CSS root，≤10 字段、≤100 行、10k 字符/字段，href/src 页面内解析、去 userinfo、凭据 query 脱敏 | 已补齐 | `src/actions.js:72-76`；`docs/reference.zh-CN.md:65-89`。这是 TabFerre 领先项 |
| 6 | 元素读取/状态 | `get` 10 种（含 `cdp-url`）+ `is visible/enabled/checked`（`AB-CMD:70-79`） | `get` 9 种（无 `cdp-url`）+ `is` 3 种 | 已补齐 | `src/actions.js:77-83`。`cdp-url` 缺失属 CDP 边界 |
| 7 | 语义定位 | `find role/text/label/placeholder/alt/title/testid` + `first\|last\|nth`（`AB-CMD:81-84`） | 同 7 轴 + `exact`/`name` + 直接动作，但要求**唯一匹配**，否则 `LOCATOR_NOT_UNIQUE` | 真缺口 | `src/actions.js:84-91`；`extension/managed-tabs.js:1145-1162`。列表页 30 个同名按钮只能改用 `for_each` |
| 8 | 交互词表 | click/dblclick/tap/fill/type/press/keydown/keyup/keyboard/hover/focus/check/uncheck/select/drag/mouse/upload（`AB-CMD:81-134`） | 43 actions 含 click（button/modifiers/new_tab/humanize）、tap、dblclick、fill、type、press、keyboard、hover、focus、check、uncheck、select、drag、mouse(move/down/up/wheel)、scroll、scrollintoview | 已补齐 | `src/actions.js:59-102`；`extension/managed-tabs.js:1196-1225`。缺 `keydown/keyup` 分离与 `clipboard`（后者属秘密边界） |
| 9 | 文件上传 | `upload <sel> <files...>`，错误码 `file_not_found`/`not_file_input`（`AB-CMD:109,122`） | 无 upload action；但限额已定义：默认 50MB、上限 200MB | 真缺口 | `src/actions.js:59-102` 全表无 upload；`src/lifecycle.js:4-5,44-45` 定义了 `uploadBytes` 却无消费者。属文件边界，需拍板 |
| 10 | 等待 | ref 状态、ms、text、url glob、download、`domcontentloaded/load/networkidle`、`--fn`（`AB-CMD:195-212`） | `time/ref/text/url/load`；`networkidle` = complete + inflight 0 + 500ms 静默 | 已补齐 | `src/actions.js:93-97`；`extension/managed-tabs.js:984-1041`。download 用 `download_status` 轮询；`--fn` 属 eval 边界 |
| 11 | 截图/PDF | 当前/全页、change-aware、annotated、JPEG/PNG 质量、PDF（`AB-CMD:155-176`） | `full/annotated/format=jpeg\|png/quality/pdf`，不覆盖已有文件 | 已补齐 | `src/actions.js:59-102`；`extension/managed-tabs.js:1299-1324` |
| 12 | 截图基线比对 | `diff screenshot --baseline`、`diff url`、`diff snapshot`（`AB-CMD:104-106,122`） | 无 diff；变更靠 `snapshot --since` 而不是像素 | 真缺口 | `src/actions.js:59-102` 无 diff。像素比对是 QA 向能力，P2 |
| 13 | 视频录制 | `record start/stop/restart`，fps/cursor/contact-sheet（`AB-CMD:177-193`） | 明示不录制，只有动作日志 + 显式截图 | 有意边界 | `docs/reference.zh-CN.md:184`；旧审计后主动移除 Viewer 与 JPEG 回放 |
| 14 | 标签/会话模型 | 命名 session、`tab new/list/close/<n>`、windows、`close --all`（`AB-CMD:332-372`） | 一轮一组（用户可见标签组）、`roundKey`、每轮 10、全局 20；无 tab 切换/窗口 API | 口径差异 | `extension/managed-tabs.js:646-680`；`src/workspace.js:37-38,565-570`；`src/lifecycle.js:62`。分组是 TabFerre 强项，tab 切换不是它的模型 |
| 15 | 接管用户已有标签 | `--auto-connect`、`--pin-tab`（`AB-HELP:238-249`） | 只操作轮次组内自己新建的标签；绝不接管用户标签 | 有意边界 | `extension/managed-tabs.js:646-680`；`docs/reference.zh-CN.md:192-199` |
| 16 | 后台调度 | `tab keep live\|throttled\|frozen`，live 保证 `visibilityState==="visible"`、`hasFocus()===true`（`AB-CMD:343-371`） | `keep_live on\|off` = `Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState('active')`，文档写明 best-effort | 已补齐 | `extension/managed-tabs.js:823-831`；`docs/reference.zh-CN.md:25`。结构性残余：真实 Chrome 不能加 `--disable-renderer-backgrounding`（`README.md:23`），隐藏 >5 分钟的 intensive throttling 无法从扩展侧关闭——agent-browser 自己也承认 CDP 附加模式下 100ms 定时器只跑到 6–8 次/秒（`AB-CMD:371`） |
| 17 | 串行/并发/隔离 | 隔离 session 可并行；命令作用于隐式当前标签（`AB-CMD:332-371`） | 单 session 409 串行；owner 是租户；每 owner 并发 session ≤10，批量 all-or-nothing 配额预检 | 已补齐 | `src/workspace.js:635,1033,1044`；`src/many.js:6-8`；`docs/reference.zh-CN.md:119,564` |
| 18 | 网络拦截/HAR | `network route/unroute/requests`、`network har start/stop`（`AB-CMD:85-97,289-308`） | 无公开工具；扩展内部只保留 inflight 计数与 `lastNetworkAt`，不存 URL | 有意边界 | `extension/managed-tabs.js:262-280`；`src/actions.js:59-102` 无 network |
| 19 | Cookie / 存储 | `cookies get/set/clear`、`storage local\|session`（`AB-CMD:95-98`） | 无公开工具；扩展仅自用 `chrome.storage.session` 存 bindings | 有意边界 | `extension/managed-tabs.js:373-397`；`src/actions.js:59-102` 无 cookies/storage |
| 20 | 凭据保险库 | `auth save/login/list/show/delete` + plugin 凭据（`AB-HELP:180-188`） | `auth status/grant/list/revoke`；AES-256-GCM + 系统钥匙串；origin 精确、TTL 60–3600、单 origin 1 条/全局 20；secret 从不返回 | 已补齐 | `src/mcp.js:70`；`docs/reference.zh-CN.md:200-219`。语义差异：TabFerre 只发一次性 `fillToken`，agent-browser 可按名字重复登录 |
| 21 | 登录/表单识别 | `auth login <name>` 等表单出现（`AB-HELP:175-181`） | `login` 返回 `{snapshotId,forms,challenge}`，`LOGIN_FORM_AMBIGUOUS 409` / `LOGIN_FORM_NOT_FOUND 404`；`login_result` 判定 success/failed/challenge/unconfirmed，仅 URL 变化不算成功 | 已补齐 | `docs/reference.zh-CN.md:235-254`；`src/actions.js:59-102` |
| 22 | 登录态导出/导入 | `state save/load`、`--restore` 校验（`AB-CMD:479-481`、`AB-HELP:238-255`） | 无导出；vault 只管 grant，`grants.json` 仅元数据 | 有意边界 | `docs/reference.zh-CN.md:200-219`；`README.md:98-104` |
| 23 | 真实档案登录态 | 需选 `--profile` / `--state` / `--auto-connect` | 默认就在用户日常 Chrome 里，无需配置 | 已补齐 | `README.md:23` |
| 24 | 下载 | `download <sel> <path>`、`--download-path`、`wait --download`（`AB-CMD:109,195-212`） | `download`/`download_status`/`download_cancel`，环境门控默认关；click 因果归因、多标签 referrer 归因、1GB 上限、7 天 TTL | 已补齐 | `src/actions.js:59-102`；`src/workspace.js:634-659`；`src/lifecycle.js:2-6,57`；`extension/managed-tabs.js:433-470`。默认关是边界，不是缺口 |
| 25 | 对话框 | 自动 `alert`/`beforeunload`；`dialog accept/dismiss/status`；dialog 属 `tabs`/`debug` 档，**但可通过 `--tools core,tabs` 组合**（`AB-CMD:539-587`） | 同样自动 `alert`/`beforeunload`；`dialog status/accept/dismiss`；`dialog` 不在 core 档，且档位只能整档切换 | 真缺口 | `extension/managed-tabs.js:278-282,1327-1336`；`src/mcp.js:143`（core 38 个显式名里无 `dialog`）；`src/mcp.js:247`（`TAB_FERRE_MCP_PROFILE` 只接受单值）。缺口在配置粒度：AB 能加一个域，TF 只能切 full。core 客户端遇 `confirm`/`prompt` 无法关闭，后续动作持续失败 |
| 26 | 视口/设备/媒体 | `set viewport/device/geo/offline/headers/credentials/media` + UA/proxy/WebGPU/iOS/provider（`AB-CMD:251-267`、`AB-HELP:265-320`） | 同样 6 类 `set`（viewport/device/geo/offline/media/headers/credentials） | 已补齐 | `src/actions.js:59-102`；`extension/managed-tabs.js:1228-1290`；UA/proxy/WebGPU/iOS 属启动参数边界 |
| 27 | JS / init script / WebMCP | `eval`、`--init-script`、`--enable react-devtools`、`webmcp list/invoke/result/cancel`（`AB-CMD:419-440,126-134`） | 页面脚本全部由扩展固定提供，CLI/MCP 不开放任意 JS 或 CDP | 有意边界 | `docs/reference.zh-CN.md:188`；`extension/native-page.js:1390` 只有内部派生流 |
| 28 | 观察与留证 | `flow steps/save/run/list`、`stream enable`、dashboard、`record`（`AB-CMD:135-142,483-537`） | `inspect --sections logs,ax,console,errors`；`runs list/show/clear`（7 天）；workflow `digest`/artifact | 已补齐 | `docs/reference.zh-CN.md:15,354-396`；`src/workflow.js:23-40`。无 dashboard/stream/video 属产品边界 |
| 29 | 控制台/错误/DevTools | `console`、`errors`、`highlight`、`inspect`（DevTools）（`AB-CMD:635-655`） | `console`/`errors`（有界缓冲）+ `inspect`；无 highlight/DevTools | 已补齐 | `extension/managed-tabs.js:190-280`；`docs/reference.zh-CN.md:15`。DevTools 属边界 |
| 30 | Trace/Profiler/Vitals/React/a11y | `trace`、`profiler`、`vitals`、`react tree/renders/suspense`、`a11y` axe（`AB-CMD:310-330,635-689`） | 无 | 真缺口 | `src/actions.js:59-102`。QA/性能向，与四条期望弱相关 → P2 不追 |
| 31 | 引擎/Electron/CDP/云 | engines chrome/lightpanda/obscura/firefox；CDP attach；Electron/AgentCore/Browserbase/Kernel… | 仅桌面 Chrome 扩展 | 有意边界 | `README.md:98-104`；`AB-HELP:261-326` |
| 32 | 技能 | 10 个内置 skill（`core`/`electron`/`slack`/`vercel`/`agentcore`/`webmcp-gen`…）含可执行代码 | `skills/tab-ferre.yaml` + `run_skill`，只有固定动作 | 口径差异 | `src/skills.js`；`AB-SKILL-LIST`。agent-browser 的 skill 是环境教程，不是浏览器能力 |
| 33 | MCP 面 | 默认 `core` + `network/state/debug/tabs/react/mobile/all` 分档，可逗号组合，typed args，分页发现（`AB-CMD:539-587`） | `core` 44 / `full` 58；**默认 full**；紧凑 schema（`TAB_FERRE_MCP_FULL_SCHEMA=1` 还原）+ 本地 `help`；档位不可组合 | 已补齐 | `src/mcp.js:61,70,143,148,16-41,63-71,247`；`docs/reference.zh-CN.md:268,350`。能力面不输，两个口径差异：TF 默认 full（上下文更大）、TF 只能二选一（AB 可 `core,tabs`） |
| 34 | 批量与跨标签编排 | `batch`（默认 continue-all，`--bail` 停）、`flow run --allow-write` 重放（`AB-CMD:52,172-176,135-142`） | `run` 20 步 fail-fast、`for_each` 20×10、`read_many` 10 并发、`open_many` ramp、`workflow` 32 步 + async + digest | 已补齐 | `src/batch.js:5-13`；`src/many.js:6-14`；`docs/reference.zh-CN.md:133-175`。TF 强在跨标签流水线，AB 强在多命令续跑 |
| 35 | 挑战/接管 | 无分级暂停语义；只有 headed/confirm/deny 策略（`AB-HELP:196-201`） | tier1 15 分钟冷却、tier2 只暂停被挑战会话、tier3 停 owner；`handoff`/`handoff_restore` 10 分钟令牌；`stop-all` 只属轮次/owner | 口径差异 | `docs/reference.zh-CN.md:119-131,176-191`；`src/workspace.js:471-560`。这是 E2 的立论根据 |

Counts: 已补齐 18（1,3,5,6,8,10,11,16,17,20,21,23,24,26,28,29,33,34）/ 有意边界 7（13,15,18,19,22,27,31）/ 真缺口 6（4,7,9,12,25,30）/ 口径差异 4（2,14,32,35）= 35.

---

## 3. 真缺口排序

Ranked by 价值（对四条期望的影响）× 改动面. "改动面" is the implementation and test surface, not the conceptual difficulty.

| P | 缺口 | 影响哪条期望 | 改动面 | 结论 |
| --- | --- | --- | --- | --- |
| P0 | `dialog` 不进 core 档（#25） | E4（高敏站 `confirm`/`prompt` 会让 core 客户端彻底卡住）、E2（同一会话后续动作全废） | ~1 行：`src/mcp.js:143` 加一个名字 + core 档工具数断言 | **修**。agent-browser 的 core 也不含 dialog，但它能 `--tools core,tabs` 组合；TF 只能整档切 full，所以 core 客户端在 TF 上确实无解。这是当前版本唯一「行为可复现坏掉」的缺口 |
| P1 | `read` 无格式化/分页（#4） | E3（每次 read 的 token 与可读性；>20k 页只能手写 extract） | ~250 行：`pageInfo` 输出层 + `read.properties{format,offset,maxChars}` + 文档 + 测试；不新增依赖 | **修**（建议 `format=text\|markdown`，默认 text 保兼容） |
| P1 | `find` 无 `first\|last\|nth`（#7） | E3（列表页必须退回 `for_each` 或被迫写唯一 name） | ~120 行：`actions.js` 两个属性 + `#find` 索引选择 + 越界错误码 + 测试 | **修** |
| P1 | `upload`（#9） | 真实工作流（简历、发票、素材上传）；E4 场景里常见 | ~400 行：文件白名单/大小/目录约束 + `DOM.setFileInputFiles` + 与 `hidden`/多文件语义 + 测试 | **待拍板**，默认不做（见 §7） |
| P2 | 截图基线比对（#12） | E3 的回归验证成本 | ~300 行：baseline 存储 + 像素比对阈值 + `runs` 挂载 | 可做，不做也行 |
| P2 | trace/profiler/vitals/react/a11y（#30） | 与四条期望弱相关（QA 向） | 大：需要新的 CDP 域与产物格式 | **不追**；建议写进 README 边界，避免再被当缺口 |

### 明确不追（边界）

视频录制、HAR、网络拦截/mock、cookie/存储读写、`eval`/init script、登录态导出、接管用户标签、多引擎/CDP/Electron/云 provider、dashboard/stream/chat、plugins、`pushstate`、tab 切换/窗口 API。12 项的理由：HAR、网络拦截/mock、cookie/存储读写、`eval`/init、登录态导出、接管用户标签共 6 项是安全边界；视频录制、多引擎/CDP/Electron/云、dashboard/stream/chat、plugins 共 4 项是产品边界；`pushstate`、tab 切换/窗口 API 2 项是模型差异。每条都已在矩阵里给了位置，不再重复讨论。

---

## 4. 歧义裁决表

| 歧义点 | 选项 A | 选项 B | 选择 | 为什么 | 选错的后果 |
| --- | --- | --- | --- | --- | --- |
| agent-browser「命令更多」算不算差距 | 算，按命令计数 | 按老板四条期望加权 | **B** | 命令多来自它自建运行时（launch flags/引擎/云/HAR/eval），这些正是 TF 的安全/产品边界 | 按 A 会得出「要把 TF 做成另一个产品」的结论，方向性错误 |
| `read` 默认输出 | 直接改 markdown（对齐 AB） | `format=text\|markdown`，默认 text | **B** | 现有调用方（含 skills、测试、真实用户）依赖纯文本；默认变更属于破坏性 | 选 A 会让 500 条测试里的 read 断言大面积重写，且 token 不一定更少 |
| `read` 的 markdown 实现 | 引 turndown 等库 | 用现有 TreeWalker 自实现 headings/links/lists/code | **B** | 页面脚本是「扩展固定提供」的信任链，新增第三方依赖会扩大审计面；150 行足够 | 选 A 引入体积与供应链风险，违反 README 的边界叙事 |
| `find nth` 下标 | 0-based（数组习惯） | 1-based（CSS/人类习惯） | **B** | 「第 2 个按钮」是自然语言；与 `:nth-child` 一致 | 选 A 会让用户和模型各按一种理解写，产生 off-by-one 争议 |
| `find` 越界 | 返回空 | `404 LOCATOR_NOT_FOUND` | **B** | 与现有 `LOCATOR_NOT_UNIQUE`/`NOT_FOUND` 错误码体系一致，模型能自纠 | 选 A 会让模型把「没找到」当成「元素为空」，继续错下去 |
| `dialog` 自动处理范围 | 自动接受 `confirm`/`prompt` | 只自动 `alert`/`beforeunload`（现状） | **B** | `confirm` 常是删除/支付确认，自动接受等于代用户签字 | 选 A 会制造不可逆误操作，且违反高敏站「读多写少」 |
| `keep_live` 的保证级别 | 承诺「全速后台」 | 明确 best-effort，并写清 intensive throttling 不可关闭 | **B** | 真实 Chrome 不能加启动参数（`README.md:23`）；agent-browser 在 CDP 附加下也一样受限（`AB-CMD:371`） | 选 A 会写出无法兑现的文档，被真机测试打回 |
| `upload` 是否属「有意边界」 | 是，永久不做 | 不是边界，是未实现的 P1，需拍板 | **B** | 下载已经做了（默认关 + 限额），上传没有同等的安全理由；但确实触及文件系统 | 选 A 会永久关闭一条真实工作流；选 B 不拍板则研发无法动手 |
| AB `state save/load` 是否算「登录态能力」 | 算 | 不算（TF 的真档案已覆盖登录态） | **B** | 能力目标是「已登录可操作」，TF 默认满足；导出是手段不是目标 | 选 A 会把「拒绝导出秘密」误判成功能缺失 |
| 「旧审计过时」的含义 | AB 变了 | TF 变了 | **B** | AB 0.45.0 自 2026-11-25 未发版；变化全部来自 TF 0.1.0 → 0.3.0 | 选 A 会去追一个不存在的版本差异 |

---

## 5. 默认值决策

只列会被实现和测试验的默认值。没写的都不新增参数。

| 参数 | 默认 | 上限 | 依据 / 超限行为 |
| --- | --- | --- | --- |
| `read.format` | `text`（与 0.3.0 逐字节一致） | 枚举 `text\|markdown` | 兼容现有调用方；未知值 `400 INVALID_REQUEST` |
| `read.maxChars` | `20000`（现状） | `100000`（`pageInfo` 已存在的硬上限） | 与 `extension/native-page.js:808-889` 的 `min(100000, ...)` 对齐；超过上限夹到 100000 并置 `truncated:true` |
| `read.offset` | `0` | `< text.length` | 分页读长文；offset 越界返回空 `text` + `truncated:false`，不报错（页面可能变短） |
| markdown 链接 | 只输出页面内可见链接的绝对 URL，去 userinfo、凭据 query 脱敏，单条 ≤2048 | 每条 ≤2048、最多 200 条 | 与 `extract` 的 URL 出口规则一致（`docs/reference.zh-CN.md:65-89`）；超限截断并计数 |
| `find.match` | `any`（现行为：要求唯一） | 枚举 `any\|first\|last\|nth` | `any` 保持唯一匹配语义，避免存量脚本行为漂移 |
| `find.index` | `1` | `1..count` | 仅 `match=nth` 时生效；越界 `404 LOCATOR_NOT_FOUND` |
| `dialog` 自动策略 | 只 `alert`/`beforeunload` | — | `confirm`/`prompt` 必须显式 `dialog`；core 档补 `dialog` 后不再有「无法关闭」的路径 |
| `upload`（若立项） | 关闭（`TAB_FERRE_FILES=1` 才开） | 单文件 50MB、单次 10 个文件、总 200MB | 复用 `src/lifecycle.js:4-5,44-45` 已定义的 `uploadBytes`；超限 `413 FILE_TOO_LARGE`，路径不在 `TAB_FERRE_UPLOAD_DIR` 下 `403 FILE_PATH_DENIED` |
| 截图 diff（若立项） | 阈值 `0.1%` 像素差 | `0–100%` | 低于阈值视为相同；baseline 存 `runs/`，随 7 天保留清理（`src/workflow.js:23-40`） |
| MCP core 工具数 | `44 → 45`（加 `dialog`） | — | 现有测试按 44 断言，必须同步改；full 保持 58 |

---

## 6. 任务拆分与契约

每个任务单一验收行为、可独立合并。共享文件只有一个：`src/actions.js` 的 `inputs` 对象（MCP schema 由它自动派生 `src/mcp.js:61`，所以**不需要手改 mcp.js 的工具定义**，只改 core 名单）。

| 任务 | 内容 | 依赖 | 顺序 | 估算 |
| --- | --- | --- | --- | --- |
| T1 `dialog` 进 core | `src/mcp.js:143` 加 `dialog`；core 档数量断言 44→45；`docs/reference.zh-CN.md:268,350` 记一句 | 无 | 1（可立即合） | ~20 行含测试 |
| T2 `read` 格式化+分页 | `pageInfo` 增加 markdown 渲染与 offset/maxChars；`inputs.read` 加 3 个属性；文档 + 真机验证 | 无 | 2 | ~250 行 |
| T3 `find` 索引选择 | `inputs.find` 加 `match`/`index`；`#find` 选第 1/最后/第 n 个；越界错误码 | 与 T2 同文件不同块 | 2（与 T2 可并行，机械冲突） | ~120 行 |
| T4 `upload` | 仅在拍板「做」后启动；见 §5 默认值 | T1–T3 不依赖 | 3 | ~400 行 |
| T5 截图 diff | 仅在拍板「做」后启动 | 无 | 3 | ~300 行 |

**跨任务契约（确定后即冻结）：**

- `read` 参数：`{format?: 'text'|'markdown', offset?: integer(0..), maxChars?: integer(1..100000)}`；返回体在现有 `{title,url,text,truncated,readyState,...}` 基础上**只增不改**，新增 `format` 与 `nextOffset`（仍有剩余时）。
- `find` 参数：`{match?: 'any'|'first'|'last'|'nth', index?: integer(1..)}`；`match!=nth` 时忽略 `index` 且不报错（保持宽松），返回体不变。
- 错误码（沿用现有 code 表）：`LOCATOR_NOT_FOUND`（404）、`LOCATOR_NOT_UNIQUE`（409，仅 `match=any`）、`INVALID_REQUEST`（400）。
- 文件归属：`src/actions.js` 由 T2/T3 按不同键块编辑（`read:` 与 `find:`），合并顺序 T2 → T3；`extension/native-page.js` 只归 T2；`extension/managed-tabs.js` 的 `#find` 只归 T3；`src/mcp.js` 只归 T1。
- 文档归属：`docs/reference.zh-CN.md` 与 `docs/reference.md` 同一 PR 内改，不跨 PR 拆分。

---

## 7. 验收标准（AC）

AC-1…AC-6 验这份审计本身；AC-7…AC-13 是 T1–T3 若立项时的验收（编号固定，后续报告沿用）。

**本审计**

- **AC-1** 一页结论的四类计数为 18/7/6/4，且与矩阵分类列逐行计数一致（35 行）。
- **AC-2** 矩阵每一行的 TabFerre 侧都有可定位证据：`file:line` 或「无该 action」的 43 项全表枚举。
- **AC-3** 矩阵每一行的 agent-browser 侧引用都来自 0.45.0 的真实产物（`help`/`commands.md`），版本号与 `npm view agent-browser dist-tags.latest` 一致。
- **AC-4** 6 条真缺口每条都有 P 级、影响的期望、改动面、追/不追结论；「不追」有理由。
- **AC-5** 旧审计头部有「已被本文件取代」的指向与日期。
- **AC-6** `git status` 只显示 `notes/` 下两个文件，无产品代码/配置改动。

**T1（dialog 进 core）**

- **AC-7** `toolList('core')` 包含 `dialog`，数量 45；`toolList('full')` 数量仍 58 且内容不变。
- **AC-8** 在 core 档 MCP 连接下，页面弹出 `window.confirm` 后，`dialog status` 能看到它、`dialog accept` 能关闭，后续动作恢复成功。

**T2（read 格式化+分页）**

- **AC-9** 不传参数时 `read` 返回体与 0.3.0 逐字段一致（golden 对比），`text` 逐字节相同。
- **AC-10** `format=markdown` 时，同一页面的标题、链接、列表在输出中可被解析；链接均绝对化且无 userinfo/凭据 query。
- **AC-11** 正文 >20000 字符的页面：`maxChars=20000` 时 `truncated:true` 且带 `nextOffset`；用 `offset=nextOffset` 续读能拿到后文，拼起来覆盖全文（允许空白折叠差异）。

**T3（find 索引选择）**

- **AC-12** 页面上有 3 个同名按钮时：`match=first` 点第 1 个、`match=last` 点第 3 个、`match=nth,index=2` 点第 2 个；`match=any` 仍返回 `LOCATOR_NOT_UNIQUE`。
- **AC-13** `match=nth,index=4`（越界）返回 `404 LOCATOR_NOT_FOUND`，且不产生任何点击。

---

## 8. 测试矩阵

五类路径定义按 `memory/workflow.md` §6；这里只填条目。

| AC | 正常 | 失败 | 并发 | 资源 | 安全 |
| --- | --- | --- | --- | --- | --- |
| AC-1..AC-5 | 人工/脚本按 §1–§4 逐行核对 | 反例：改一行分类 → 计数脚本必须报不一致 | n/a（文档） | n/a | 只引用路径与行号，不含任何凭据/页面内容 |
| AC-6 | `git status --short` | 出现 `src/`/`extension/` 变更即失败 | n/a | n/a | 不触碰 `keys.json`、其他 owner 会话 |
| AC-7 | `toolList('core')` 含 `dialog`，长度 45；`full` 长度 58 | 少/多一个名字即失败 | 两个并发 MCP 连接各自 list，结果一致 | 列表调用不联网、无 CDP | 名单里不混入 auth/secret 相关变更 |
| AC-8 | 造一个 `confirm` 页面 → status/accept → 后续 click 成功 | 不处理时后续动作必须失败（证明缺口存在），处理后必须恢复 | 同一 owner 另一 session 不受影响（兄弟会话） | 单 tab，无新增权限 | 不对高敏站做测试，用本地 `data:`/测试页 |
| AC-9 | 同页 0.3.0 vs 新版本 read 输出 golden 对比 | 任一字段差异即失败 | n/a（纯函数路径） | 20k 页与 2k 页各一次 | 输出仍不含 userinfo/凭据 query |
| AC-10 | 含 h1/h2/链接/ul/code 的测试页 | 空页/纯文本页返回合法 markdown（不崩） | 两个 session 同时读不同页，互不串内容 | 链接 ≤200 条、每条 ≤2048 | 页面内 `javascript:` 链接不进入输出 |
| AC-11 | 25k 字符页分两次读完 | `offset` 越界 → 空 text、`truncated:false`、不报错 | 两次 read 之间页面未变（正常）/已变（允许内容漂移，不崩） | 100k 上限夹取 | 不因分页重复输出同一段（去重断言） |
| AC-12 | 3 个同名按钮的测试页 | `match=any` 仍 `LOCATOR_NOT_UNIQUE`；`index` 缺省按 1 | 同一页两个 session 各自 find，互不影响 | 列表 30 项时仍只返回目标 | 不对真实站点做多点测试 |
| AC-13 | 越界返回 404 | 错误码与 details 含 `count` | 并发越界不产生点击（副作用断言） | n/a（无预算/配额变化） | 不触发任何站点写操作，错误体不含页面内容 |

---

## 9. 风险（可复现事实）

- **`read` 的 20k 硬截断**：正文 25k 的页面 `read` 返回 `truncated:true` 且无参数可续读（`src/actions.js:72` 的 `read: {}`；`extension/native-page.js:808-889` 默认 20000）。当前唯一出路是 `extract` 手写 CSS。
- **`find` 的唯一性门槛**：3 个同名按钮即 `LOCATOR_NOT_UNIQUE`（`extension/managed-tabs.js:1145-1162`），列表页只能 `for_each`。
- **`confirm`/`prompt` 在 core 档无解**：自动处理白名单只有 `alert`/`beforeunload`（`extension/managed-tabs.js:278-282`），`dialog` 不在 `coreNames`（`src/mcp.js:143`）；页面对话框不会被 bridge 超时关掉（`src/native-bridge.js:9` 的超时只结束等待，不 dismiss），后续动作继续失败，直到人工关闭或切 full 档。
- **`keep_live` 无法承诺全速**：真实 Chrome 不能加 `--disable-renderer-backgrounding`（`README.md:23`），隐藏 >5 分钟的 intensive throttling 属于浏览器策略；`Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState('active')` 只覆盖 focus/可见性（`extension/managed-tabs.js:823-831`）。agent-browser 在 CDP 附加模式下同样受限：100ms 定时器实测 6–8 次/秒（`AB-CMD:371`）。
- **`upload` 已有半套约束**：`src/lifecycle.js:4-5,44-45` 定义了 50MB/200MB 与 `TAB_FERRE_UPLOAD_BYTES`，但 43 个 action 里没有消费者（`src/actions.js:59-102`）——实现是从限额出发，不是从零设计。
- **markdown 化的 token 反直觉风险**：链接绝对化和结构标记可能让短页文本变长。用 25k 页与 2k 页各测一次，若 markdown 版本超过 text 的 1.5 倍，默认必须留在 `text`（`AC-9` 已固定默认不变）。
- **真机验证的边界**：本次只用 1 个只读标签（owner `rd-regap-20261214-corrob`），未触碰其他 owner 的活跃会话，未进高敏站，`round-end` 已关闭。

---

## 10. 待拍板项

| 问题 | 选项 | 建议 |
| --- | --- | --- |
| `dialog` 进 core 是否现在修 | A 立刻修（P0，~20 行）；B 攒到下个功能版本 | **A**：这是唯一「core 客户端会卡死」的行为缺口，改动面极小 |
| `read` 是否加 `format=markdown` 与分页 | A 加（默认 text）；B 只加分页不加 markdown；C 不动，长文一律 `extract` | **A**：默认不变，增量能力；B 解决不了「页面有结构但没 schema」的场景 |
| `find` 是否加 `first\|last\|nth` | A 加；B 维持唯一匹配，让调用方写 `for_each` | **A**：列表页是最常见的 Agent 场景，改动面 120 行 |
| `upload` 做不做 | A 做（默认关，沿用 50MB/200MB 限额与目录白名单）；B 不做，写进 README 边界；C 只支持同源 `input[type=file]` 且单文件 | **B**，除非接下来有明确的上传类接单场景；若做，选 A 而不是 C（C 的收益不足以覆盖实现成本） |
| trace/profiler/vitals/react/a11y 是否写进边界 | A 写进 README「Not a fit」；B 留在矩阵里当缺口 | **A**：不写清就会在每次对标里被重新算成差距 |
| MCP 档位是否改成可组合 | A 支持 `TAB_FERRE_MCP_PROFILE=core,debug`（按面组合）；B 把默认改成 `core`；C 维持现状 | **A**：B 会默认拿掉 `keep_live`/`set`/`pdf`/`safety`，是破坏性变更；组合既保留默认又能按需加域 |
| 本文件是否提交并开 PR | A 只留在工作区，由 RD 决定；B 提交到 `docs/regap` 并开 PR | **A**（按「不主动提交/推送」的约定）；需要推送时一句话即可 |

---

## 11. Source basis

`<ab>` = the extraction dir of `npm pack agent-browser@0.45.0` + `npm pack @agent-browser/cli-darwin-arm64@0.45.0` (this run: `/tmp/regap`). `<repo>` = `/Users/lvhao/workspace/tab-ferre`.

| Alias | Concrete path |
| --- | --- |
| `AB-HELP` | `<ab>/help-0.45.0.txt`（提取出的 0.45.0 native binary `--help`） |
| `AB-CMD` | `<ab>/package/skill-data/core/references/commands.md` |
| `AB-SKILL-LIST` | `<ab>/skills-list.txt` |
| `AB-AUTH` | `<ab>/package/skill-data/core/references/authentication.md` |
| `T-ACTIONS` | `<repo>/src/actions.js` |
| `T-MCP` | `<repo>/src/mcp.js` |
| `T-WORKSPACE` | `<repo>/src/workspace.js` |
| `T-LIFECYCLE` | `<repo>/src/lifecycle.js` |
| `T-MANY` | `<repo>/src/many.js` |
| `T-BATCH` | `<repo>/src/batch.js` |
| `T-MANAGED` | `<repo>/extension/managed-tabs.js` |
| `T-NATIVE` | `<repo>/extension/native-page.js` |
| `T-REF` | `<repo>/docs/reference.zh-CN.md` |
| `T-README` | `<repo>/README.md` |

Reproduce:

```text
npm view agent-browser version dist-tags
npm pack agent-browser@0.45.0
npm pack @agent-browser/cli-darwin-arm64@0.45.0
<ab>/native/package/bin/agent-browser --help > <ab>/help-0.45.0.txt
AGENT_BROWSER_SKILLS_DIR=<ab>/package/skill-data <ab>/native/package/bin/agent-browser skills list
awk '/^export const inputs = \{/{f=1;next} f&&/^\};/{exit} f&&/^  [a-z_]+:/{gsub(/:.*/,"");gsub(/  /,"");print}' src/actions.js
rg -n "coreNames" src/mcp.js
node bin/tab-ferre.js status
TAB_FERRE_OWNER=rd-regap-20261214-corrob node bin/tab-ferre.js open https://example.com --new-round --title "regap corroboration"
```
