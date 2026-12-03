# TabFerre 能力层方案：让 agent 高效编排多标签页

- 日期：2026-12-03
- 状态：方案阶段；本 PR 只改文档，不改 0.2.0 运行时
- 基线：`tab-ferre` 0.2.0，运行时 `0a5f86a3`
- 范围：TabFerre 底层能力（MCP / CLI / extension / host），不是小红书专用外部脚本
- 验收场景：小红书首页 50 条（G 全文详情 / R1 卡片级 / R2 精选深读）
- 应用附录：`notes/2026-12-02-xhs-home-50-speed-plan.md`（保留原始方案、时间轴、A–J 与 R1–R6）

## 0. 结论（TL;DR）

**现有 `run` / `for_each` 是“单会话省往返工具”，不是多标签页工作流引擎，无法在一次调用里跑完“feed 抓取 → 分批开 9 个详情 tab → 并行 read → 关闭”。**

1. **`run` 一次最多 20 步，只能操作一个 session，严格顺序执行，遇到第一个失败就停。** `open` 不在 `run` 的可执行 action 列表里；`click new_tab` 虽然能返回子 tab，但后续步骤不能切换 session，也不能引用这个子 tab。它适合“同一个页面里的 fill/click/wait 短序列”，不适合 50 个详情页。
2. **`for_each` 一次最多 20 个 item、每个 item 10 步、总共 100 个内层动作，只 snapshot 一次，且严格顺序执行。** item ref 只会注入 `selectorActions`（click/fill/type 等），`get` 不在其中，所以不能逐 item 取 href/文本；它也不能打开子 tab 再读子 tab。它适合“同一页面列表 + 共享详情面板”，不适合小红书这种“每张卡打开新详情页”的场景。
3. **真正的缺口是五项底层能力：** 结构化提取（`extract`）、多会话批量读写关（`read_many` / `close_many` / `open_many`）、有界工作流（`workflow`）、速率治理与全局熔断（pacing / cooldown / stop-all）、可观测 digest。`snapshot` 返回 href 是低成本的辅助项，不是核心。
4. **新增能力后，小红书基准的模型-工具往返可以从 150+ 降到 2–3 次：** G 全文 1 次 workflow + 1 次总结；R1 卡片级 1 次 workflow + 1 次总结；R2 卡片级 1 次 + 模型选 5 条 + 详情 workflow 1 次 + 总结。浏览器时间仍受 9-tab 并行和 pacing 约束：G 约 36–57s，R1 约 16–24s，R2 约 22–36s。
5. **能力层不会自动降低站点风控风险。** 它把风险从“agent 随手并发”变成“不可绕过的 pacing profile”：默认 `safe`，G 基准必须显式用 `balanced`/`fast` 并接受风险评审。小红书场景的低风险答案仍是附录里的 R1/R2；能力层只是让 G 也能一次调用跑完。
6. **版本建议 0.3.0，协议 2。** 现有 44 个 MCP tool 和 `run`/`for_each` 语义保持不变；新工具全部增量。0.2.0 / `0a5f86a3` 在当前 PR 和实现完成前保持不动。

## 1. 现有能力盘点（基于 0.2.0 代码）

> 行号基于当前分支 `lvhao/xhs-arch`（运行时 `0a5f86a3`）。实现时以代码为准，行号只用于定位。

### 1.1 对外表面

- MCP 暴露 **44 个 tool**：37 个单 action（`snapshot/read/get/click/...`）+ `open`、`round_end`、`list`、`inspect`、`run`、`skills`、`run_skill`。
- CLI 镜像同一套 action，另有 `run SESSION FILE|-`、`open URL [NAME]`、`round-end`、`list`、`inspect` 等命令。
- MCP 和 CLI 共用 `runSteps` 与同一个 host；差别只在调用形态，不在能力边界。

### 1.2 `tab_ferre_run`

| 维度 | 现状 | 代码位置 |
| --- | --- | --- |
| 步数 | 最多 **20 步** | `src/batch.js:4` |
| 会话 | **一个 session**，所有步骤都打在同一个 tab 上 | `src/batch.js:128` |
| 并发 | **无并行**，`for` 循环逐步 `await` | `src/batch.js:131-161` |
| 失败 | 遇到第一个失败立即停，返回 `{ok:false, completed, results, failed}` | `src/batch.js:154-160` |
| 可执行 action | 只允许 `inputs` 里的 action；`open` 不在其中，`screenshot/pdf` 被排除 | `src/batch.js:45-55` |
| 子 tab | `click new_tab` 的结果里有 `newTab`，但后续步骤不能切到它 | `src/workspace.js:330-340` |
| 总时限 | **没有 run 级 deadline**；每步单独受 host action timeout 约束 | `extension/managed-tabs.js:32`、`src/client.js:24` |

**每步超时：** normal 10s、heavy（open/snapshot/screenshot/pdf）18s、wait 14s、input 2.5s；client socket 单次 host 调用 26s（`commandMs 20s + 6s`）。`run` 本身不受 26s 限制，因为每一步是独立 host 调用；但外层 agent/MCP 客户端可能另有 tool timeout，设计时不能依赖“run 可以跑几分钟”。

**结论：** `run` 能省“同一 tab 内短序列”的**模型-工具往返**，把 9 分钟压到单 tab 顺序的 90–110s 量级；但每个 step 仍是一次 host 调用，150 次浏览器动作没有变少，也不能跨 tab 并行。它不是 G。

> 实测 `normalizeSteps` 对 `{"action":"open",...}` 直接报 `Unsupported step 1: open`；`open` 只能作为 MCP tool/CLI 命令单独调用，不能塞进 `run`。

### 1.3 `for_each`

| 维度 | 现状 | 代码位置 |
| --- | --- | --- |
| 数量 | 最多 **20 个 item** | `src/batch.js:10` |
| 每 item 步数 | 最多 **10 步** | `src/batch.js:11` |
| 内层动作 | 最多 **100 个**（`limit × steps`） | `src/batch.js:12,62` |
| snapshot | 每个 `for_each` 只 snapshot **一次**，不支持 `since` delta | `src/batch.js:91-99` |
| 执行 | 严格顺序，一个 item 完成再下一个 | `src/batch.js:101-119` |
| ref 注入 | 只注入 `selectorActions`：`click/dblclick/type/fill/hover/focus/check/uncheck/select/scrollintoview` | `src/actions.js:173-175` |
| `get` | **不在 selectorActions**，不会拿到 item ref；不能逐 item 取 href/text | `src/actions.js:173-175` |
| 子 tab | 不能切到 `click new_tab` 创建的子 tab | `src/batch.js:128` |

**结论：** `for_each` 适合“同一页面列表 + 共享详情面板”（例如点一条职位、右侧详情面板异步刷新、再 `get` 固定 selector）。小红书卡片点击后是新的详情文档/子 tab，旧 ref 会失效，且没有子 session 句柄，所以 `for_each` 不能完成“开 50 个详情并读”。

`for_each` 没有自己的总时限；其 snapshot 受 12s frame budget，内层每个动作仍受 10/18s（normal/heavy）约束。

> 实测规范化阶段：`for_each` 内写 `{"action":"get","args":{"kind":"attr","attribute":"href"}}` 会直接报 `get attr requires ref or selector`；它不是“运行时拿不到 ref”，而是**先在参数校验就失败**。

> 一个更小的 stopgap 是把 `get` 也加入 `selectorActions`，让 `for_each` 能读当前 item 的 href/text；但它只能读被匹配的那个节点（通常是标题链接），读不到同卡的作者/点赞/评论等兄弟字段，仍需要 `extract` 做卡片级结构化。这个 stopgap 可做，但不足以替代 `extract`。

### 1.4 Tab / round 配额

- 每个 round 最多 **10 个 active tab**；第 11 个报 `QUOTA_EXCEEDED`（`src/workspace.js:190-192`）。
- 浏览器全局上限是 `max(12, maxTabsPerRound × 2)`，默认 **20**（两个 round）；`TAB_FERRE_MAX_TABS_PER_ROUND` 可调（`src/lifecycle.js:1-33`）。
- 同一 round 的 `click new_tab` 子 tab 继承 round 和 `keepLive`（`src/workspace.js:330-340`）。
- `round_end` 关闭该 round 的所有 agent tab；human 接管的 tab 只 ungroup，不关闭。

**能力层要额外加一个“workflow 级并发上限 ≤10”**，不能只依赖 round 配额；否则两个 round 可能同时把浏览器推到 20 个 tab。

### 1.5 观察与提取

| 能力 | 返回 | 限制 |
| --- | --- | --- |
| `snapshot` | `document/title/url/frame/selectedFrame/nodes/truncated`；node 有 `depth/role/name/ref/frame/disabled` 及部分状态 | **没有 href/src**；最多 600 nodes、12000 visited；frame 预算 12s、单 frame 4s（`extension/native-page.js:1079`） |
| `snapshot since` | `added/removed/changed` delta | 只在上一次 snapshot 仍是当前 document 时有效；`sinceStale` 回退全量 |
| `read` | `title/url/text/truncated/readyState` | 默认 20k chars；整页 text，无结构化字段（`extension/native-page.js:510-525`） |
| `get` | `text/html/value/attr/title/url/count/box/styles` | 一次一个元素；`get attr=href` 才拿链接，50 条卡就要 50 次 |

**结论：** 没有“一次返回 50 条卡的 title/author/likes/comments/href”的能力；`extract` 是最大缺口之一。

### 1.6 打开 / 关闭 / click

- `open` 只接受 `url/name/new_round`；`workspace.open` 的公开参数不包含 `referrer/keep_live`（`src/workspace.js:223`）。
- 内部 `openTab` 支持 `referrer/keepLive`（`src/workspace.js:190-206`），但只被 `click new_tab` 使用；普通 `open` 不能带同源 referrer。
- `click new_tab` 会计算当前页 URL 作为 referrer，返回 `newTab` summary；这是一次真实导航，但无法在同一个 `run` 里继续操作子 tab。
- `close` 一次一个 session；`round_end` 关闭整个 round，不能“只关这一批 9 个”。
- 单 tab `navigate` 可以顺序打开详情，但会离开 feed；back 后 refs/DOM 是否可复用取决于 SPA/bfcache，不能作为稳定流水线；即使稳定，也是 90–110s 的顺序路径。

### 1.7 风控与节流

- 小红书在 `highRiskHosts` 里（`extension/policy.js:17`）；默认人化指针、滚轮、键盘输入。
- 挑战检测覆盖 URL/title/element/text；`CHALLENGE` 会触发**当前 tab**的自动 handoff（`extension/managed-tabs.js:178-180`）。
- **没有全局熔断：** 一个 tab 被挑战，其他 tab 的 `run`/批量操作不会自动停；`runSteps` 顺序执行时会停，但并行批次需要显式 stop-all。
- **没有 rate governor：** 文档建议高风险站点 300–800ms 间隔、不要并行，但代码不强制；`humanize:false` 仍然存在（虽然高风险站点不应使用）。
- **没有持久 cooldown：** 挑战后没有“24h 内禁止再开”的 host 级状态。

### 1.8 可观测性

- `archive.log` 只记录 `{at, action, outcome}`，每个 session 最近 300 条（`src/archive.js:46-49`）。
- `run` 返回每一步的 action result，但没有每步耗时、并发数、峰值 tab、导航次数。
- `inspect --sections logs` 能看动作流水，不能直接回答“这轮到底哪一段慢、峰值并发多少、是否逼近 54s”。

### 1.9 直接回答：现在的 `run` 能否一次跑完 50 条链路？

| 阶段 | 现有能力 | 缺口 |
| --- | --- | --- |
| 打开 explore、滚动、snapshot | 可以在一个 session 内用 `run` 完成 | 无 |
| 抓 50 条卡片 href | 部分可以：`run` 最多 20 步，50 条需要 3 次；`for_each` 不能给 `get` 注入 ref；`snapshot` 没有 href | 需要 `extract` 或 snapshot href |
| 分批开 9 个详情 tab | 不能：`open` 不是 run step；`click new_tab` 只返回子 tab，后续步骤不能切 session | 需要 `open_many` / workflow |
| 并行 read 9 个 tab | 不能：`read` 只接受一个 session；`run` 固定一个 session | 需要 `read_many` |
| 关闭 9 个 tab | 不能：`close` 一次一个；`round_end` 会关整轮 | 需要 `close_many` |
| 计时 / digest / 自适应 | 不能：只有 action 结果和粗粒度日志 | 需要 workflow digest |

**所以这不是“只写文档让 agent 正确使用”的问题。** `run`/`for_each` 的文档可以解决“同一页面列表不要一条一条调”的问题，但解决不了跨 tab 编排；后者必须加原语。

### 1.10 MCP vs CLI

| 路径 | 往返形态 | 优点 | 限制 |
| --- | --- | --- | --- |
| MCP | 一次 tool call 直接进模型上下文 | 最省 agent 往返；结果结构化；session 状态由 MCP 进程持有 | 受 MCP 客户端 tool timeout/结果大小约束 |
| CLI | 一次 shell 进程 + JSON 文件/stdin | 适合 benchmark、脚本、离线复现；输出可直接落盘 | 多一层进程/JSON 解析；仍受同一 host 和单 session 限制 |

**结论：** agent 日常走 MCP 更省往返；CLI 用于基准和自动化。两者目前都无法把 50 详情链路降到个位数，因为底层缺多 session 原语。新增能力应同时暴露给 MCP 和 CLI。

另一个容易误判的点：`run` 把 N 个 step 收进一次 tool call，省的是模型生成/结果回填；host 仍然按 step 逐次调用 extension。即使假设 `run` 能在同一 tab 顺序完成 50 次 click→read→back（小红书 SPA 下 refs 未必稳定），150 次 host 往返还在，墙钟下限也是 90–110s；跨 tab 则根本不支持。只有 `read_many`/`open_many`/`workflow` 把 host 侧也批量化，才会同时减少模型往返和 host 往返，进入 ≤54s 区间。

## 2. 设计原则

1. **增量、向后兼容。** 不改现有 44 个 tool 的语义；`run`/`for_each` 原样保留。新能力用新 tool/新 action。
2. **不做站点专用代码。** 不内置小红书选择器、不写死笔记结构；`extract` 接受调用方给的 CSS selector/字段表。
3. **不碰红线。** 不直连/不逆向内部 API，不做网络捕获，不注入任意 JS，不提供 `humanize:false` 的批量捷径。
4. **有界。** 每个批量/工作流都有步数、item 数、tab 数、导航速率、总预算上限；超限返回 partial，不无限跑。
5. **默认安全。** pacing 默认 `safe`；高风险站点人化输入不可关；挑战 stop-all + 24h cooldown；fast profile 需显式批准。
6. **返回 digest，不返回 50 份全文。** 默认每篇只回 snippet；完整正文落本地 artifact，避免模型上下文爆炸。
7. **可观测。** 每个阶段返回耗时、计数、并发、峰值 tab、导航次数和错误；agent 能据此调参。

## 3. 新增原语（按优先级）

### 3.0 优先级总表

| 优先级 | 原语 | 作用 | 运行时边界 | 是否 v1 |
| --- | --- | --- | --- | --- |
| P0 | `extract` | 一次提取列表的多个字段（title/href/author/likes/comments） | extension + host + MCP/CLI | 是 |
| P0 | `read_many` / `close_many` | 一次读/关最多 10 个 session，内部并行、逐项错误 | host + MCP/CLI（不改 extension） | 是 |
| P0 | `open_many` | 一次开最多 10 个 tab，带 referrer/ramp/quota | host + MCP/CLI（不改 extension） | 是 |
| P0 | `workflow` | 声明式步骤一次跑完整条流水线，返回 digest | host + MCP/CLI | 是 |
| P0 | pacing / stop-all / cooldown | 速率上限、并发硬上限、挑战全局熔断、24h 冷却 | host + MCP/CLI | 是 |
| P1 | `snapshot` href/src | link/img 节点直接带 sanitized href/src | extension + host + MCP/CLI | 是 |
| P1 | observability | workflow 分阶段耗时/计数/并发/峰值 tab | host + MCP/CLI | 是 |
| P1 | `workflow_status` | 宿主 tool timeout <60s 时，用 runId 异步取 digest | host + MCP/CLI | 可选 |
| P2 | `click_many` | 批量点击，**只允许顺序人化**，不允许并行 | host + MCP/CLI | 可选 |
| 不做 | 任意 JS / 内部 API / 网络捕获 / 站点专用选择器 | — | — | 否 |

### 3.1 P0：`extract` 结构化提取

**目标：** 一次调用从当前页面提取最多 100 行 × 10 个字段，替代“每条链接一次 `get href` + 每张卡四次 `get text`”。

**参数：**

```json
{
  "session": "uuid",
  "root": "section.note-item",
  "limit": 50,
  "frames": "top",
  "fields": {
    "title":    { "selector": "a.title", "kind": "text", "maxChars": 300 },
    "href":     { "selector": "a.title", "kind": "attr", "attribute": "href" },
    "author":   { "selector": ".author", "kind": "text" },
    "likes":    { "selector": ".like-wrapper", "kind": "text" },
    "comments": { "selector": ".comment-wrapper", "kind": "text" }
  },
  "required": ["title", "href"]
}
```

> 上面的 `selector` 只是接口示例，不代表已在小红书真实站验证；实现期用 fixture 和一次受控冒烟确定选择器，仓库不内置站点常量。

**语义：**

- 对 `root` 的每个匹配元素，按 `fields` 逐个在该元素**自身 + 子树**内查 selector（root 本身就是链接时也能取 href）；文本取 `innerText/textContent`，折叠空白，按 `maxChars` 截断；attr 取属性值。
- `href` 只返回绝对 `http/https` URL，去掉 username/password；`javascript:`/`data:` 返回 null；长度上限 2048。
- 缺字段不整行失败：该字段为 null，`missing` 数组记录字段名；`required` 只用于标记 `row.valid=false`，是否跳过由调用方决定。
- `limit` 1–100；`fields` 1–10；`root/selector` 最长 2048；默认 `frames:"top"`。
- 返回 `{ok, count, truncated, rows, elapsedMs}`；每行 `{index, ...fields, missing, valid}`。
- **不做任意 JS**：extension 内是固定函数，selector 只传给 `querySelector/querySelectorAll`；非法 selector 返回 `INVALID_SELECTOR`，不执行页面脚本。
- **敏感字段不提取**：`password/OTP/payment/file` 输入一律返回 null；`attr` 只允许 `href/src/alt/title/aria-label`，不允许 `value/on*/style`，避免把密码、token、内联事件带出来。

**为什么是 P0：** 小红书 50 条卡片需要 title/author/likes/comments/href 五类字段；现状要 200+ 次 `get`。`extract` 一次页面内循环完成，且不产生新请求。

**运行时：** extension 新增 `extract` action + host action catalog + MCP/CLI 暴露；protocol 2。

### 3.2 P0：`read_many` / `close_many`

**目标：** 一次调用并行读/关最多 10 个 session，替代“每个 tab 一次 read/close”。

**`read_many` 参数：**

```json
{
  "sessions": ["uuid1", "uuid2"],
  "concurrency": 9,
  "maxChars": 2000,
  "includeText": true,
  "failFast": false
}
```

- `sessions` 1–10；`concurrency` 1–10，默认 `min(9, sessions.length)`；`maxChars` 1–100000，默认 2000；`includeText` 默认 true。
- 单次总输出 ≤100k chars；超过时按输入顺序截断并置 `truncated:true`，避免一次 batch 把模型上下文打爆。
- 返回的 `url` 默认 redact query 中的 token/认证参数；需要原始 URL 时由调用方从自己的输入里保留，不靠 read 结果回传。
- 每项独立 `read`；一个失败不影响其他项（`failFast=false` 默认）。返回按输入顺序排列：

```json
{
  "ok": true,
  "count": 2,
  "concurrency": 2,
  "elapsedMs": 1840,
  "results": [
    { "index": 0, "session": "uuid1", "ok": true, "title": "...", "url": "...", "text": "...", "truncated": false, "elapsedMs": 820 },
    { "index": 1, "session": "uuid2", "ok": false, "error": "Challenge page detected", "code": "CHALLENGE", "elapsedMs": 430 }
  ],
  "errors": 1
}
```

- **挑战处理：** 任一项返回 `CHALLENGE` 时，立即设置本次 run 的 `stopAll`；不再发起新的 read/open；返回 `challenge:true`，由 workflow/host 走 stop-all + cooldown。
- **并发安全：** 每个 session 仍走自己的 queue；`read_many` 只是跨 session 并行，不改变单 session 的串行语义。
- **加载重试：** 对 `DOCUMENT_LOADING` 只做 bounded wait/retry（200–300ms，最多 3s），不 reload；其他错误按单条失败处理。
- **结果大小：** 10 × 2000 chars ≈ 20k chars；默认 snippet，不是 10 篇全文。
- `ok` 是 batch 级：`true` 表示 batch 完成（允许单条失败）；`false` 只表示全局失败（CHALLENGE/QUOTA/INVALID_REQUEST）。

**`close_many` 参数：** `{sessions, concurrency?, keepHuman?}`。

- 1–10 个 session；默认 `keepHuman:true`；human 控制的 tab 返回 `{ok:false, skipped:"human"}`，不强行关闭。
- 关闭失败的 session 保留记录并返回错误；`ok:true` 表示没有硬错误（human skip 不算硬错误），`closed/skipped/failed` 分别计数。

**运行时：** host 的 `workspace` 增加批量方法；MCP/CLI 增加工具/命令。**不需要 extension 改动**，因为底层仍是现有的单 session `read`/`close`，只是 host 并行调度。

### 3.3 P0：`open_many`

**目标：** 一次调用按 ramp 打开最多 10 个 tab，带 referrer、keep-live 和 quota 检查。

**参数：**

```json
{
  "urls": ["https://www.xiaohongshu.com/explore/...?...xsec_token=..."],
  "name": "首页50条",
  "newRound": true,
  "referrer": "https://www.xiaohongshu.com/explore",
  "keepLive": false,
  "concurrency": 9,
  "ramp": [3, 6, 9],
  "batchPauseMs": 1200,
  "safety": { "profile": "fast", "allowFast": true }
}
```

> 上面的 `fast` 是 G 示例；默认调用应使用 `safe`，R1 不需要 `open_many`。

- `urls` 1–10；`concurrency` 1–10；`ramp` 是前几批的 batch size，后续用 `concurrency`；`batchPauseMs` 为批间停顿。
- `safety.profile` 与 workflow 相同，默认 `safe`；`fast` 需 `allowFast:true`。`open_many` 也受 token bucket 和 §3.5 的硬上限约束。
- `referrer` 必须是和首个目标同源的 http(s) URL；不合法则清空。
- **所有 `urls` 必须同源**；混源直接 `INVALID_REQUEST`，避免一个 batch 跨站点共享 quota/round。
- **高风险站点（含小红书）强制要求 referrer**：没有 referrer 时 `open_many` 直接返回 `INVALID_REQUEST`，不提供 `allowDirect` 绕过。理由：批量直开深链比“从 feed 点开”更像脚本。非高风险站点才允许无 referrer。
- **quota 原子检查：** 先检查目标 round 的 active tabs + urls.length ≤ `maxTabsPerRound`，且全局 active + urls.length ≤ `globalTabs`；不足时在打开前返回 `QUOTA_EXCEEDED`，不先开一半。
- **部分失败：** 打开失败时默认 `cleanup:"close_opened"`，关闭本批已开的 tab，返回已开/失败列表；workflow 内部固定使用这个策略。
- 返回 `{ok, sessions:[{index,id,url,ok,error?}], opened, failed, elapsedMs}`；`url` 默认 redact token/认证参数。

**运行时：** host + MCP/CLI；extension 已有 `open` 的 `referrer/keepLive` 支持（`src/workspace.js:204-206`），不需要新 extension action。

### 3.4 P0：`workflow` 有界声明式流水线

**目标：** 一次调用完成“打开 feed → 滚动 → 提取 → 分批开详情 → 并行读 → 关闭 → 返回 digest”，模型只做 1 次工具调用 + 1 次总结。

**参数骨架：**

> 下面是伪代码：`fields` 展开为 §3.1 的字段表，`...` 表示省略；不是可直接执行的 JSON 示例。

```json
{
  "name": "xhs-home-50",
  "budgetMs": 45000,
  "safety": { "profile": "fast", "allowFast": true },
  "steps": [
    { "type": "open", "url": "https://www.xiaohongshu.com/explore", "as": "feed", "name": "首页50条" },
    { "type": "wait", "session": "$feed", "condition": "load", "timeoutMs": 5000 },
    { "type": "extract", "session": "$feed", "root": "section.note-item", "limit": 30, "fields": { "...": "..." }, "as": "cards" },
    { "type": "scroll", "session": "$feed", "dy": 1500, "waitMs": 900 },
    { "type": "extract", "session": "$feed", "root": "section.note-item", "limit": 30, "fields": { "...": "..." }, "append": true, "dedupeBy": "href", "as": "cards" },
    { "type": "scroll", "session": "$feed", "dy": 2400, "waitMs": 900 },
    { "type": "extract", "session": "$feed", "root": "section.note-item", "limit": 30, "fields": { "...": "..." }, "append": true, "dedupeBy": "href", "as": "cards" },
    { "type": "openReadClose", "from": "$cards", "field": "href", "batchSize": 9, "ramp": [3, 6], "referrer": "https://www.xiaohongshu.com/explore", "read": { "maxChars": 1200 }, "pauseMs": 1200, "as": "reads" }
  ]
}
```

> 这个骨架是 G 基准，显式使用 `fast` + `allowFast:true`；普通/默认调用应是 `safe`，R1 用 `safe` 即可。

**步骤类型（固定，不支持任意表达式）：**

| type | 作用 | 关键限制 |
| --- | --- | --- |
| `open` | 打开单 tab，返回 `$name` = session id | 1 个 |
| `wait` | 等 load/time/text/url/ref | 单步 ≤10s |
| `scroll` | 人化滚动 + 等待 | 单步 ≤4000px |
| `extract` | 调 `extract`，支持 `append/dedupeBy` | ≤100 行、≤10 字段 |
| `openReadClose` | 对 `from.field` 分批 open→read→close，返回 reads | 每批 ≤10、总 ≤50；内部 ramp/pause |
| `openBatch` / `readBatch` / `closeBatch` | 低层批量步骤，供特殊流程 | 每批 ≤10 |
| `pause` | 显式等待 | ≤10s |

**变量规则：** 只支持 `$name` 引用前一步 `as` 的结果；`from` 只能是 `$name`；`field` 只能是简单字段名（如 `href`、`sessions`）。不做算术、条件、循环、任意 JS。这样既能覆盖 G/R1/R2，又不会被 agent 写成不可审计的脚本。

**Round：** `workflow` 总是创建自己的 dedicated round（`name` 作为组名），不加入用户当前 round。这样 stop-all/成功清理可以安全地只关本 workflow 的 tab，不会误关用户正在用的页面。

**同源：** 一个 workflow 的 `open`/`openReadClose` 目标必须同源；混源直接拒绝，避免跨站点共享 session/round。

**限制：**

- 最多 **32 步**；`extract` 总行数 ≤100；`openReadClose`/批量 ≤10/批、总 ≤50；`budgetMs` 1–120s，默认 45s。
- `budgetMs` 在每步前和每次 open 前检查；超时停止开新 tab，关闭本轮已开 agent tab，返回 `BUDGET_EXCEEDED` + partial。
- **挑战：** 任一步 `CHALLENGE` → `stopAll`：先停调度，不再开新 tab；在飞 open/read 最多等 2s 结束或超时；关闭本 workflow 已开 agent tab（被挑战的 tab 留给 human）；持久化 24h cooldown；返回 `code:"CHALLENGE"`、`partial:true`、`cooldownUntil`。不重试。
- **成功清理：** `openReadClose` 内部读完即关；workflow 结束调用 `round_end` 关闭本 workflow round 的剩余 agent tab。
- **单条失败：** `readBatch`/`read_many` 中单条非 CHALLENGE read 错误不停止其他条，返回 `failed`/`partial`。C5 `open_batch` 的一次 `open_many` 调用为一组：组内任一 open 失败会停止本组尚未发起的打开，并按 `close_opened` 关闭本组已开 tab（**组内 all-or-nothing**），失败项按 session/error 计入 digest；**后续 batch 继续执行**，quota/cooldown/stop/cancel/budget 才中止全局。read 阶段的 stop/cancel/challenge 关闭整组，单条 read 失败不关闭成功 tab。连续 3 条失败阈值不适用于 `open_batch`；需要更细粒度时由上层拆成更小的 batch。
- **宿主超时：** 同步 workflow 要求宿主 MCP tool timeout ≥60s；如果宿主在 30s 处强制 yield，使用 `async:true` 立即拿 `runId`，再 `workflow_status(runId)` 取 digest（P1，多 1–2 次往返，仍是个位数）。

**返回 digest：**

```json
{
  "ok": true,
  "runId": "uuid",
  "elapsedMs": 38240,
  "budgetMs": 45000,
  "phases": [
    { "name": "feed", "type": "extract", "durationMs": 4200, "count": 30, "peakTabs": 1 },
    { "name": "reads", "type": "openReadClose", "durationMs": 28400, "count": 50, "peakTabs": 10, "navigations": 50 }
  ],
  "counts": { "cards": 50, "details": 50, "read": 50, "closed": 50, "failed": 0 },
  "peakTabs": 10,
  "navigations": 51,
  "detailNavigations": 50,
  "navigationsPerMinute": 80,
  "challenge": false,
  "cooldownUntil": null,
  "partial": false,
  "artifact": "/Users/.../.tab-ferre/runs/<id>.json"
}
```

- `phases` 每段有 `durationMs/count/concurrency/peakTabs/navigations/errors`；`errors` 只保留前 3 条，完整错误在 artifact。
- `cards` 只回 title/href（sanitized）/author/likes/comments 摘要；`reads` 只回 title/url（去 token）/snippet，不回 50 篇全文。
- artifact 落 `~/.tab-ferre/runs/`，默认 7 天保留；完整正文/评论可在 artifact 里，但 URL/query token 必须 redact。

> `openReadClose` 需要原始 href（含 `xsec_token`）才能打开详情；原始 href 只在本 workflow 内存里流转，最终 digest/artifact 一律用 redact 后的 URL。不要在日志或 `cards` 的最终输出里保留 token。

**运行时：** host `src/workflow.js` + `src/workspace.js` 扩展 + MCP/CLI tool。依赖 P0 的 `extract/open_many/read_many/close_many`；不新增 extension action（除 `extract`）。

### 3.5 P0：pacing、stop-all、cooldown

**目标：** 把“高风险站点要慢、要停、要冷却”从文档建议变成不可绕过的 host 约束。

**Profile：**

| profile | 详情 tab | 总 tab（含 feed） | 导航/分钟 | 批间停顿 | 50 详情预计 | 风险 | 默认 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `safe` | 3 | 4 | 6 | 2–3s | ≈500s | ≈基线 | **是** |
| `balanced` | 6 | 7 | 30 | 1.5–2.5s | 100–130s | 中 | 否 |
| `fast` | 9 | 10 | 84 | 0.8–1.5s | 35–55s | 中–高 | 否，需显式 `allowFast:true` |

> 50 详情的时间按“仅详情导航”估算，不含 feed/模型；G 的 36–57s 使用 `fast`：按脚本 38s 约 80 导航/分钟，仍在 84 上限内；脚本更快的乐观端会被 token bucket 限到 84/min。`safe` 按基线约 6/min，50 详情约 8–9 分钟，不追求 54s。

**硬规则（不可绕过）：**

- 单 workflow / 单 batch 的 active tab ≤ **10**；profile 可以更低，不能更高。
- `navigationsPerMinute` ≤ **120** 硬上限；profile 选 84 或更低；超过直接 `INVALID_REQUEST`。
- 速率按 token bucket：burst 容量 = profile 的总 tab 数（safe 4 / balanced 7 / fast 10），持续补充速率 = 导航/分钟；`navigationsPerMinute` 用 60s 滑动窗口统计。`open_many` 在每次 open 前检查，必要时等待，不是“跑完再算平均”。
- 高风险站点 **禁止 `humanize:false`**；批量 click 只允许顺序执行（`concurrency:1`）。
- `challengePolicy` 固定 `stop-all`；不提供“继续跑其他 tab”的选项。
- 挑战后写 `~/.tab-ferre/safety.json`：`cooldownUntil = now + 24h`；所有 `open_many`/`workflow`/高风险 `open` 在冷却期内返回 `COOLDOWN`。
- 冷却只能由人工显式清除（`tab-ferre safety clear --confirm`），agent 不能自动清。
- 环境变量只能调低上限，不能高于硬上限；`TAB_FERRE_MAX_TABS_PER_ROUND` 的 per-round 值仍受 10 的 workflow 上限约束。

**运行时：** host `src/safety.js` + `workspace` 检查；MCP/CLI 暴露 `safety status/clear`；extension 已有挑战信号，不需要新 action。

### 3.6 P1：`snapshot` 返回 href/src

**目标：** 不写 `extract` 的通用场景，也能一次拿到 link 的 href，避免每条一次 `get attr=href`。

**参数：** `snapshot { include: ["href", "src"] }`。

- 只对 `role:"link"` 加 `href`，对 `role:"image"`/img 加 `src`；绝对 `http/https`，去 credentials，长度 ≤2048；`javascript:`/`data:` 丢弃。
- `since` delta 的 added/changed 也带 href/src；removed 不带。
- 输出大小上限：单 snapshot href/src 总量 ≤64KB；超过时丢弃后面的并置 `linksTruncated:true`。
- 不产生任何网络请求；只是把已经在 DOM 里的属性带到 AX 结果。

**运行时：** extension + host + MCP/CLI；protocol 2。

### 3.7 P1：可观测性

**目标：** agent 能根据 digest 自适应，而不是猜。

**返回字段：**

- 每个 phase：`type/name/startedAt/durationMs/count/concurrency/peakTabs/navigations/errors`。
- 总体：`elapsedMs/budgetMs/peakTabs/navigations/navigationsPerMinute/challenge/cooldownUntil/partial/artifact`。
- 批量工具（read_many/close_many/open_many）也返回 `elapsedMs/concurrency/每个 item 的 elapsedMs`。
- `navigations` 计所有 `open/click new_tab/navigate/reload`（含 feed 打开）；`detailNavigations` 只计详情页导航。

**落盘：** `~/.tab-ferre/runs/<runId>.json`，默认 7 天；`runId` 只含随机 UUID，不含站点/账号。`tab-ferre runs list/show` 可选，不阻塞 v1。

**运行时：** host + MCP/CLI；不需要 extension 改动（host 可在 bridge 调用前后计时）。

### 3.8 P2 / 明确不做

- **`click_many` 并行：不做。** 高风险站点的并行点击会制造不自然的指针并发；如果以后需要，只能 `concurrency:1`、顺序人化、每篇 1.35s，和单条 click 没有本质区别。小红书的详情打开用 `open_many` + referrer 即可，不需要批量点击。
- **任意 JS / 任意表达式：不做。** 固定 action + CSS selector + 简单变量，保证可审计。
- **内部 API / 网络捕获 / HAR：不做。** 和能力层无关，且违反红线。
- **站点专用选择器：不做。** `extract` 的选择器由调用方传入；仓库不内置小红书 DOM 常量。
- **自动重试挑战：不做。** 挑战即停、handoff、24h cooldown。

## 4. 小红书基准：能力怎么用

### 4.1 G：50 条全文详情

**workflow 步骤：** 打开 explore → wait load → extract 首屏 → scroll 1500 + extract append → scroll 2400 + extract append → `openReadClose`（batchSize 9，ramp [3,6]，referrer=explore，read maxChars 1200）→ digest。

**能力需求：**

| 能力 | 用途 |
| --- | --- |
| `extract` | 50 条卡片的 title/href/author/likes/comments |
| `open_many` | 按 3→6→9 开详情，带 referrer |
| `read_many` | 每批 9 个并行 read |
| `close_many` | 每批读完关闭 |
| `workflow` | 把上述串成一次调用 |
| pacing / stop-all / cooldown | 默认安全档、挑战全局停 |
| digest | 各段耗时、峰值 tab、导航次数 |

**预估：**

- 浏览器/脚本：29–47s（沿用 2026-12-02 的分段预算）。
- 模型：1 次 workflow 调用 + 1 次总结，7–10s。
- 端到端观察区间：36–57s，base 46s；`fast` profile 才能覆盖。验收要求脚本 ≤42s、模型 7–10s，端到端 ≤54s；29–47s 的悲观端用于观察，不要求跑满。
- 模型-工具往返：**2 次**（workflow + 总结），不是 150+。
- 前提：宿主允许单次 MCP tool call ≥60s；否则用 `async + workflow_status`，往返 3–4 次，仍是个位数。

> 若把 `budgetMs` 设为 45s，悲观 47s 的脚本会在预算处截为 partial；验收以 base 38s 为准，悲观值用于观察分布，不作为“必须跑满 47s”的承诺。

### 4.2 R1：50 条卡片级

**workflow 步骤：** 打开 explore → wait load → extract 首屏 → scroll 1500 + extract append → scroll 2400 + extract append → digest。

**能力需求：** `extract` + `workflow`；不需要 `open_many/read_many/close_many`。

**预估：**

- 浏览器/脚本：9–14s（含 50 卡逐字段提取）。
- 模型：1 次 workflow + 1 次总结，7–10s。
- 端到端：16–24s；50/50 卡片；0 次详情导航；峰值 1 tab；风险低于基线。
- 模型-工具往返：**2 次**。

### 4.3 R2：卡片级 + 精选 5 条深读

**workflow 步骤：** R1 workflow 返回 50 卡 → 模型选 5 条（或 workflow 用评论数启发式选）→ 第二次 workflow `openReadClose`（batchSize 5，不 ramp，referrer=explore）→ digest。

**能力需求：** `extract` + `open_many` + `read_many` + `close_many` + `workflow`。

**口径：** 这里的 22–36s 是按 `openReadClose` + `open_many`、`balanced` profile 估算（与 G 同打开语义，只是 5 条；burst 6 足够容纳 5 条人化点击）；如果按附录 R2 要求“5 次真实人化 click”，则用现有单条 `click` 逐条（或 P2 的顺序 `clickBatch`），浏览器时间多约 7s，仍在这个量级，但风险按附录 R2 评估，不要把它当成 `open_many` 的低风险。R2 不用 `safe`（6/min 会把 5 条拖到约 50s）。

**预估：**

- 浏览器/脚本：15–26s（卡片 9–14s + 5 篇详情约 6–12s）。
- 模型：卡片 workflow + 选择 + 详情 workflow + 总结 = **3 次往返**，7–10s。
- 端到端：22–36s；5 次详情导航；峰值 2 tab；风险低于 G。

### 4.4 往返对比

| 原语 | G 全文 | R1 卡片级 | R2 精选 5 条 |
| --- | --- | --- | --- |
| `extract` | 必需 | 必需 | 必需 |
| `open_many` | 必需 | — | 必需 |
| `read_many` | 必需 | — | 必需 |
| `close_many` | 必需 | — | 必需 |
| `workflow` | 必需 | 必需 | 必需 |
| pacing / stop-all | `fast` | `safe` | `balanced` |
| 模型-工具往返 | 2 | 2 | 3 |

| 方案 | 需要的原语 | 模型-工具往返 | 浏览器/脚本 | 端到端 | 峰值 tab |
| --- | --- | ---: | ---: | ---: | ---: |
| 现状逐步 | 现有 44 tool | 150–180 | 30–40s（并行后） | ~540s | 10 |
| 只用 `run`/`for_each` | 现有 | 单 tab 顺序约 10 次；跨 tab 并行不成立 | 90–110s（顺序） | >90s | 1（顺序） |
| 新能力 G | extract + batch + workflow | **2** | 29–47s | 36–57s | 10 |
| 新能力 R1 | extract + workflow | **2** | 9–14s | 16–24s | 1 |
| 新能力 R2 | extract + batch + workflow | **3** | 15–26s | 22–36s | 2 |

> “模型-工具往返”按“模型生成 → tool 调用 → 结果回模型”计数；workflow 之后仍需一次总结，所以 G/R1 是 2 次，R2 多一次选择是 3 次。都还是个位数。

> “只用 run/for_each 约 10 次”是假设单 tab 顺序 click→read→back 能稳定复用 refs 的乐观值；小红书是 SPA + 虚拟列表，back 后 refs/DOM 可能已变，实际更常失败。它即使跑通也是 90–110s 的顺序方案，不是 9-tab 并行的 G。

### 4.5 验收

**Fixture（每个 PR）：**

- 本地 50 卡：30 首屏 + 4 + 21 虚拟列表；详情页 300–500ms 后出正文/评论。
- G：50/50 详情；脚本 `elapsedMs` p50 ≤38s、max ≤42s；加模型 7–10s 后 e2e ≤54s；`peakTabs` ≤10；详情导航 50（加 feed 打开共 51）；无挑战。
- R1：50/50 卡；0 详情导航；脚本 p50 ≤14s；e2e ≤24s。
- R2：50 卡 + 5 详情；e2e ≤36s；峰值 ≤2 tab。
- 失败 fixture：第 3 个详情返回 CHALLENGE → stop-all、关闭其余 agent tab、返回 partial、写 cooldown；不重试。
- 预算 fixture：`budgetMs=2000` → 停止开新 tab、关闭已开、返回 `BUDGET_EXCEEDED`。

**真实站点监督验收（一次，不重试）：**

- 老板人工确认 explore 正常、距上次挑战 ≥24h、Chrome 已登录、`list` 无 human tab。
- 先跑 R1（低风险），再决定是否跑 G；G 用 `fast` 必须老板当场批准。
- 50 个唯一 note id；G 50/50 read；R1 50/50 卡；R2 5/5 详情。
- 无 `CHALLENGE`/验证码/滑块/频繁提示；峰值 ≤10；无 `humanize:false`；无内部 API/网络捕获。
- 挑战后 ≤2s 停新 tab、handoff、partial 落盘、24h 冷却；不自动重试。

**红线：** 真实 Chrome、人化滚动/点击、后台 tab ≤10、不直连/不逆向内部接口、挑战即停。新原语必须把这些做成默认，不是文档建议。

## 5. 版本、改动范围与发布

### 5.1 版本

- **0.3.0**，minor；新增能力，不改现有 tool 语义。
- **protocol 2**：extension 新增 `extract` action，snapshot 新字段，host/MCP/CLI 新 capability；0.2.0 extension 与 0.3.0 host 必须通过 `VERSION_MISMATCH` 拒绝混用。
- extension manifest `0.3.0`；package `0.3.0`；`tabFerre.protocol: 2`。

### 5.2 改动范围

| 层 | 文件/模块 | 改动 | 是否必须 |
| --- | --- | --- | --- |
| extension | `extension/native-page.js`、`managed-tabs.js`、`command.js` | `extract` action、snapshot href/src、挑战错误透传 | 是 |
| host | `src/workspace.js`、`src/rpc.js`、新增 `src/workflow.js`、`src/safety.js` | open_many/read_many/close_many、workflow、pacing/cooldown、digest | 是 |
| MCP | `src/mcp.js` | 新 tool：`extract/read_many/close_many/open_many/workflow/workflow_status/safety`；`core` profile 加入前五个 | 是 |
| CLI | `bin/tab-ferre.js` | 新命令：`extract/read-many/close-many/open-many/workflow/workflow-status/safety` | 是 |
| 文档/技能 | `docs/reference.md`、`skill/GUIDE.md`、`skills/tab-ferre.yaml` | 新原语用法、何时用 run/for_each/workflow | 是 |
| 测试 | `test/*` | 单测 + fixture + 协议 + stop-all/cooldown | 是 |
| 运行时版本 | `package.json`、`extension/manifest.json` | 0.3.0 / protocol 2 | 是 |

**测试矩阵：** action/schema 一致性；`extract` fixture（50 卡、缺字段、href 清洗、敏感字段）；`read_many/close_many/open_many` 10-tab + 单错隔离；workflow G/R1/R2；challenge stop-all + cooldown + budget partial；protocol 2 握手；MCP/CLI 同语义；现有 203 项回归。

### 5.3 向后兼容

- 现有 44 个 MCP tool 和 `run/for_each` 语义不变；旧 skill 继续可用。
- 新 tool 全部增量；不删除、不改参数。
- 0.2.0 extension + 0.3.0 host：`VERSION_MISMATCH`，提示同时更新 extension 和本地程序；0.3.0 内部通过 `setup/update` 一起升级。
- 旧 client 不会看到新 tool；不会误调用。

### 5.4 发布策略

1. 先合 C1–C8（可分 PR），全部测试绿；0.2.0 运行时保持不变。
2. 打 `0.3.0-rc.1`（可选）给一个 agent 做 fixture + 真实站 R1 验收。
3. 老板批准后发 `0.3.0`；`latest` 指向 0.3.0；0.2.0 安装保留可回滚。
4. 真实站 G 验收只在 R1 通过、账号状态正常、老板在场时做一次；失败不重试。
5. 回滚：现有 updater 保留上一版；`VERSION_MISMATCH` 会阻止混用，不会静默降级。

### 5.5 不改运行时 / 需改运行时边界

| 类别 | 内容 |
| --- | --- |
| **不碰运行时** | 本文档、skill 文档、benchmark harness、应用附录、使用建议 |
| **需运行时改动** | `extract`、snapshot href、read_many/close_many/open_many、workflow、pacing/cooldown、digest、协议 2 |
| **可选** | click_many（仅顺序）、runs UI、更多 profile、artifact 管理 |

**当前 PR 只做第一类。** 0.2.0 / `0a5f86a3` 在当前分支和安装里保持不动；实现完成后才发 0.3.0。

## 6. 风险与安全

### 6.1 新原语本身不增加站点请求

- `extract`/snapshot href：只读 DOM/AX，不发新请求。
- `read_many`/`close_many`：只是并行调度已有 read/close；没有新导航。
- `open_many`：打开的是本来就要打开的详情页；不增加总量，只改变节奏。
- `workflow`：组合上述动作；不会隐式多点、多刷。

**风险来自 pacing profile，不来自“批量”这个动作本身。** 但批量会让错误/突发更集中，所以必须有 §3.5 的硬约束。

### 6.2 Profile 与风险

| profile | 详情导航速率 | 相对基线（50/9min≈5.5/min） | 风险判断 | 适用 |
| --- | ---: | ---: | --- | --- |
| `safe` | 6/min | ≈1.1× | ≈基线 | 默认；R1 无详情不受影响 |
| `balanced` | 30/min | 5.5× | 中 | 可接受 100–130s 的全文场景 |
| `fast` | 84/min | 15× | 中–高 | G 54s 基准；需老板批准 |

> 这些是“导航次数/分钟”，不是页面内 read/snapshot；基线 9 分钟是平均，实际开批时也有 9 个 tab 的突发。能力层不能证明 84/min 安全；它只保证不超这个上限，并在挑战时停。

### 6.3 禁止绕过

- 不允许 `humanize:false` 用于高风险站点；`open_many`/workflow 校验目标 host，直接拒绝。
- 不允许 >10 active tab；profile 和请求参数都不能突破。
- 不允许 >120 navigations/min；超过直接拒绝，不做“先跑再报警”。
- 不允许 challenge 后 reload/retry/换 profile；stop-all + 24h cooldown。
- 不允许内部 API/网络捕获/任意 JS/HAR；这些不在 action catalog 里。
- 不允许 agent 自动清 cooldown；只能人工 `safety clear --confirm`。

### 6.4 挑战信号与处理

- 共享信号：URL `/captcha|challenge|_sec_check|punish|verify-slider`、标题/文本“安全验证/滑块/访问过于频繁”、HTTP 461、登录墙/扫码。
- 任一 tab 命中：`CHALLENGE` → `stopAll`；不再开新 tab；关闭本 workflow 的其他 agent tab；被挑战 tab handoff；写 cooldown；返回 partial。
- 连续 3 条 404/token 过期、连续 2 次滚动无新增、连续 3 页评论空：标记 `softLimit`，停止继续开详情，返回 partial；不重试。

### 6.5 隐私与数据

- `extract` 返回页面可见字段；不读密码/支付/文件输入。
- artifact 不存 `xsec_token`/session cookie/Authorization；URL query 中的 token 参数统一 redact；只存 note id/标题/正文/评论。
- 默认 7 天保留；`tab-ferre runs clear` 可删；不进 git。
- 日志只记录 action/耗时/count，不记录正文；错误信息截断 500 字。

### 6.6 模型上下文

- `read_many` 默认 2000 chars/篇；workflow digest 再截到 snippet（建议 500–1200 chars）。
- 50 篇全文不进模型上下文；需要精读时按 session/ID 取单篇，或读 artifact。
- `extract` 50 行 × 5 字段约 5–10k chars；这是可接受的 digest。

## 7. 实施拆分

| ID | 任务 | 依赖 | 可并行 | 合并内容 | 完成标准 |
| --- | --- | --- | --- | --- | --- |
| C1 | `extract` + fixture | 无 | 与 C2/C3 并行 | extension `extract`、host action、MCP/CLI、单测 | 50 卡 5 字段一次提取；缺字段/null；href 清洗；100 行/10 字段上限 |
| C2 | `read_many` / `close_many` | 无 | 与 C1/C3 并行 | host workspace、MCP/CLI、单测 | 10 session 并行；单错不影响其他；human 跳过；峰值 ≤10 |
| C3 | `open_many` | C2 的 quota 接口 | 与 C1 并行 | host workspace、MCP/CLI、单测 | referrer/ramp；quota 原子检查；部分失败清理；≤10 |
| C4 | pacing / stop-all / cooldown | 无 | 与 C2/C3 并行 | `src/safety.js`、workspace、MCP/CLI safety | profile 上限；挑战停全部；24h 冷却；不可绕过 |
| C5 | `workflow` | C1–C4 | 否 | `src/workflow.js`、RPC、MCP/CLI | G/R1/R2 fixture；budget；digest；stop-all；无泄漏 tab |
| C6 | snapshot href/src | 无 | 与 C1/C2 并行 | extension snapshot、host/MCP/CLI | link href 清洗；delta；64KB 上限；无新请求 |
| C7 | observability / run artifact | C5 | 与 C6 并行 | digest、runs、redaction | 分阶段耗时/峰值/导航；7 天清理；无 token |
| C8 | docs/skill/benchmark harness | C1–C7 | 否 | `docs/reference.md`、`skill/GUIDE.md`、bench | 文档与 tool 一致；G/R1/R2 可复现 |
| C9 | 协议 2 / 版本 0.3.0 | C1–C8 | 否 | manifest/package/protocol/tests | 0.2.0 混用被拒；升级路径通过 |
| C10 | 真实站点监督验收 | C9 + 老板批准 | 否 | 验收报告 | R1 通过；G 一次；无挑战；≤54s 或按失败停 |

**并行建议：** C1/C2/C3/C4 四条可并行；C5 等四个接口稳定；C6/C7 可与 C5 后半并行；C8 最后统一文档；C9 版本门；C10 真实站。

**每个任务独立可合并：** 新 tool 是增量的，C1–C4 可以先合但不发布 0.3.0；C5 完成后统一发版。C10 不合并代码，只交报告。

## 8. 待老板拍板

1. **是否接受“能力层”作为 0.3.0 的方向**：新增 `extract`、batch、workflow、pacing/cooldown，而不是继续做小红书专用外部脚本。
2. **是否接受 0.3.0 的运行时改动和协议 2**：需要同时升级 extension + 本地程序；0.2.0 在当前 PR 不动。
3. **G 基准是否允许 `fast` profile**：84 nav/min、9 tab、人化输入，风险中–高；需要老板在场的一次验收。
4. **`workflow` 的边界**：固定步骤 + 简单变量，不做任意 JS/表达式；是否同意这个“有界 DSL”。
5. **`click_many` 是否要**：建议不做并行，最多顺序人化；小红书不需要。
6. **artifact 保留与隐私**：7 天、默认 redact token、仅本地；是否需要更短/可配置。
7. **验收顺序**：先 R1（低风险）再 G（fast），还是一次只做 R1；G 失败是否接受 24h 冷却后重来（不自动重试）。

## 附录 A：应用场景与基准数据

完整的 2026-12-02 原始方案、分阶段时间轴、A–J 风险阶梯、R1–R6 低风险路线、任务拆分都保留在：

`notes/2026-12-02-xhs-home-50-speed-plan.md`

该文档已标记为本文的「应用场景与基准数据」附录。对应关系：

| 内容 | 附录位置 |
| --- | --- |
| 基线 9 分钟 / 150+ 次模型往返 | 附录 §1、§1.4 |
| G 全文方案 36–57s 时间轴 | 附录 §5、§5.5 |
| A–J 风险阶梯 | 附录 §6.6–6.7 |
| R1–R6 低风险路线 | 附录 §6.8 |
| 小红书任务拆分 T0–T11 | 附录 §9 |
| 2026-12-02 原始外部脚本方案 | 附录全文 |

**能力层与附录的关系：**

- 附录回答“小红书场景该选哪条应用路线、风险多少”；本文回答“TabFerre 底层该加什么，让 agent 能高效编排”。
- 本文不推翻附录的风险结论：R1/R2 仍是低风险应用选择；G 仍需要 fast/approval，能力层不会让 G 自动变安全。
- 附录里的 G 36–57s 时间轴、A–J、R1–R6 均保留，不删除；本文的 C1–C9 是把这些场景落到底层能力的实现路径。
