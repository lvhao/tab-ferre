# 顺序批量采集验收报告

日期：2026-12-02。**结论：历史 fixture 50 条达到 ≤60s；修复后的真实 3 条冒烟通过正文/评论和 6 个核心实际响应核对，但三次真实 50 条准备均未进入 batch，最后一次在 reload 检查收到 `DOCUMENT_LOADING` 后按一次尝试规则停止。真实 50 条性能与每篇请求清单仍为 N/A，保持 Draft；host 已恢复发布版 0.2.0 / `0a5f86a3d5287e60`，扩展仍加载预览 0.1.1，需要第二次 reload。**

## 验收状态

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| fixture 50 条，一次 MCP 调用 ≤60s | 通过 | Network 模式 **51.118s**；含打开/快照/keep-live 准备共 **51.388s** |
| selector 降级 ≤75s | 通过 | **46.406s**；含准备共 **46.728s**，正文与评论分别等待就绪 |
| 单 tab、严格顺序、trusted 点击 | 通过 | 两组各 `trustedClicks=50`、`untrustedClicks=0`、`maxOpenDetails=1` |
| fixture 请求数量 | 通过 | 两组各 **100 个页面自身 XHR**，每项 detail/comments 各 1，均为 200 |
| 模拟 461 / 验证码 ≤1s 熔断 | 通过 | 真实 Chrome 中从风险响应到 MCP 返回分别 **12ms / 11ms**，保留 2 / 1 条并自动进入 `mode=human` |
| 现有工具回归 | 通过 | 真实 Chrome 的 open/snapshot/click/read/run/back/close/round_end 全通过；本轮 rebase 后 222 项自动化测试通过 |
| 修复后的真实 3 条冒烟 | 通过正文/评论与核心响应核对 | CLI 一次 batch，2097.9ms；3/3 native、详情 POST/评论 GET 各 3 个且均 200，评论非“加载中”；一条无独立标题保留为空 |
| 真实 50 条 / 每条阶段分布 | **三次准备均未进入 batch，未验收** | 前两次为端点观察/驱动门失败；最终 b41e600 在 reload 检查收到 `DOCUMENT_LOADING`，`batchCalls=0`、笔记点击=0，不能提供真实 50 条 p50/p90、请求清单或声称 ≤60s |
| 发布版恢复 | host 已恢复，扩展待第二次 reload | host **0.2.0 / `0a5f86a3d5287e60`**、active/busy/pending 均 0；扩展仍加载预览 **0.1.1** |

历史 fixture 的完整数据见 [batch-acceptance-data.json](batch-acceptance-data.json)；本轮真实 3 条的逐项阶段耗时、每条核心端点清单、附带请求计数、50 条准备失败和恢复证据见 [pr5-preview-acceptance.json](pr5-preview-acceptance.json) 与最终一次的 [pr5-final50-acceptance.json](pr5-final50-acceptance.json)。这些数据不提交真实标题、正文、评论、笔记 ID 或 URL 查询参数。

## 测量条件

- 使用用户已运行的 Chrome **158.0.8127.89**、Node **26.3.0**，真实扩展/native host/stdio MCP 链路；未启动独立浏览器、headless 或其他驱动。
- `keep_live=true`；每组只有一个采集 tab，每条都完整 back 后才处理下一条。
- 历史 fixture 实测 runtime build：`fc6f3d5fe93d6375`（本地 0.2.0 运行基线）。该数据对应首次 feature-only rebase 到 `6490ab1`（0.1.1）的交付，不包含未发布的 Windows 提交 `da2e43c`；未把后续修复后的安装包冒称重新实测。本轮分支基线已更新到 `af95825`，进展见下方预览验收部分。
- 首轮 feature-only rebase 后为 **210 测试通过、64 个包文件检查通过**；之前 0.2.0 基线为 221 测试、66 文件。该次差额是未随 PR 引入的 11 项 Windows 基线测试和两个 Windows bootstrap 文件，没有删减本任务测试；本轮最新验证为 **222 测试、64 文件通过**。
- fixture 点击处理器拒绝 `isTrusted=false`，每次被接受的点击只启动两个自身 XHR；无分析埋点、第三方资源或接口重放。
- 两个 XHR 独立确定性延迟 **300–500ms**，有时评论先到、有时正文先到。
- 使用默认 100–300ms 项间抖动、每 10 项 1500–2500ms 暂停；50 项期间共暂停 4 次，最后一项后不暂停。
- `mcpWallMs` 是客户端从发出唯一 batch 工具调用到收到结果的墙钟；准备时间单列。阶段分布是扩展内实测，不含模型生成时间。

## 50 条阶段耗时

单位 ms，样本数每组 50。extract 是 capture/get 的合计；wait 包括该项的全部就绪条件。

| 阶段 | Network p50 | Network p90 | Network 合计 | selector p50 | selector p90 | selector 合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| click | 25.3 | 33.6 | 1299.4 | 27.6 | 36.2 | 1403.1 |
| wait | 581.1 | 615.2 | 29025.8 | 453.6 | 564.9 | 23453.4 |
| extract | 2.4 | 2.9 | 122.4 | 2.3 | 3.4 | 139.6 |
| back | 1.5 | 2.1 | 82.0 | 1.5 | 2.3 | 81.5 |
| 项间抖动（每项分布，含末项 0） | 275.0 | 363.3 | 13063.6 | 294.2 | 346.1 | 13350.5 |
| 每项总耗时（含分摊到该项的暂停） | 892.0 | 1041.3 | 51103.9 | 796.6 | 989.0 | 46399.4 |

实际 4 次周期暂停：Network 合计 **7081.5ms**（事件 p50=1650.7、p90=2097.0）；selector 合计 **7498.7ms**（p50=1704.3、p90=2127.5）。实际定时器耗时含调度延迟，可能超过配置的抖动上界；没有把配置值冒充实测值。其余差值为安全探测、编排与序列化。

每条 get 文本长度 p50=**179** 字符、p90=**195** 字符；所有条目的标题、正文和评论内容断言均通过。Network 模式还读取了匹配到的响应 JSON；selector 模式不采集响应 body。

### 降级测试发现并修正的问题

第一次 selector 测试虽在 44.624s 返回 50 条，但第 4 条内容断言失败：仅等评论区就绪时，正文响应可能尚未到，读到的只有评论。因此该次不计为通过。先用 4 条真实 Chrome fixture 重现，再用共享模板的确定性协议回归测试复现相同缺正文输出；修正为分别等待正文和评论，回归转绿，重跑 50 条得到上述 46.406s 的通过数据。

## 请求清单

fixture Network 组每项的两个 URL（`id=1…50`）：

```text
http://127.0.0.1:49735/api/detail?count=50&delayMin=300&delayMax=500&id=N
http://127.0.0.1:49735/api/comments?count=50&delayMin=300&delayMax=500&id=N
```

selector 组相同路径与参数，端口为 `51123`。完整展开后的 **200 条 URL**、各项延迟与状态码在数据文件的 `samples[].requests` 中。页面初始 HTML/JS 加载在 batch 前；batch 内只有每项的两个 XHR，Network.getResponseBody 是读取浏览器已有响应，不是新增站点请求。

**首次真实站点冒烟没有笔记请求清单**：当时未打开任何笔记，未启动笔记详情/评论捕获。不能把“无笔记清单”解释为站点首页没有发请求。下方新授权再验收只列无查询参数的端点；真实页面还有预检和统计请求，不能宣称“每项总共恰好两个 API 请求”。

## 熔断与回归

| 用例 | 已完成 | 首个失败项 | 风险响应→返回 | 结果 |
| --- | ---: | ---: | ---: | --- |
| HTTP 461 | 2 | 3 | 12ms | `CHALLENGE / HTTP_461`、`mode=human`，没有点击第 4 项 |
| DOM 验证码 | 1 | 2 | 11ms | `CHALLENGE / CAPTCHA`、`mode=human`，没有点击第 3 项 |

两项均通过真实 Chrome / TabFerre MCP 执行，并保留已采部分。模拟 slider、访问频繁、输入挂起时的 461 取消、batch deadline、用户接管、旧请求晚到、缓冲上限与 Network 不可用降级另有自动化覆盖。取消后旧执行不得再发 mousePressed 或合成 click。

独立真实 Chrome 工具回归：open 34.97ms、首次 snapshot 203.49ms、scoped snapshot 20.91ms、click 33.17ms、read 5.01ms、run 8.89ms、back 4.02ms、close 16.82ms、round_end 0.77ms；一次 fixture note 恰好两个 XHR。完整动作记录在数据文件的 `toolRegression` 中。

验证命令：

```sh
npm test                  # 222 tests passed after latest-main rebase
npm run check-package     # Package contents OK (64 files)
git diff --check
node scripts/benchmark-collection.js --count 50 --output network.json
node scripts/benchmark-collection.js --count 50 --fallback --output selector.json
node scripts/benchmark-collection.js --count 4 --fail-at 3 --failure 461 --output breaker-461.json
node scripts/benchmark-collection.js --count 3 --fail-at 2 --failure captcha --output breaker-captcha.json
```

真实浏览器命令需要已启动 Chrome、已加载匹配的开发扩展与 native runtime；故意触发的 fixture 会保持人工控制，需人关闭其标签，不由 Agent 强行收回。

## 首次真实 3 条冒烟：停止证据（历史）

冷却条件与人工 reload 经负责人确认后，只打开一次 `https://www.xiaohongshu.com/explore`。未点击任何笔记：

```text
snapshot --frames top --interactive --compact
→ COMMAND_TIMEOUT（触发扩展 18s deadline，未另外精确计时）
keep-live on
→ {"keepLive":true}
read --max-chars 800
→ CHALLENGE: Challenge page detected (url, element)
handoff
→ {"mode":"human"}
```

已有 read 检测自动识别挑战，Agent 随即显式调用 handoff；这不是声称真实站点的 batch 自动熔断已验证，因为真实 batch 根本未启动。该次任务此后不再访问或重试真实站点，3 条笔记的 click/wait/extract/back 耗时均为 **N/A**。

## 第二轮真实 3 条冒烟：CORS 预检提前放行（历史失败）

2026-12-02，用户选择先补真实站点验收并确认重新加载扩展。安装的是 PR `49c78e7` 的最终代码；`doctor` 全项通过，扩展为 `0.1.1`，运行构建为 `ddce38dd37c0d9c0`。只通过 TabFerre 在一个后台标签中顺序点击 3 条不同笔记，所有点击均返回 `native:true, humanized:true`；未触发登录或验证码，达到授权上限后停止并关闭标签。未直连或重放接口，Network 只记录元数据，不获取响应 body。

- 样本 1：正文成功加载，但该条没有评论，页面使用 `.comments-el .no-comments` 空状态而不是 `.comments-container`。等待后者超时，单项 batch 返回 `ok:false, completed:0`，未重试点击；仅检查已打开页面、读取空状态并返回列表。详情 POST 和评论 GET 均观察到 200。
- 样本 2–3：修正站点容器为 `.comments-el` 后，一次两项 batch 返回 `ok:true, completed:2`；但两项评论读数都是 **“加载中”**，因此语义验收失败，不能以工具的 `ok` 代替内容断言。
- 两项的捕获结果各包含评论 URL 的 **OPTIONS** 和详情 URL 的 **POST**；原 `ready()` 只按 URL/游标/完成状态计数，把评论预检当成了实际评论 GET。样本 2 的真实评论 GET 在提取之后才完成；样本 3 的实际评论 GET 在 batch 返回时尚未进入已完成记录。
- `.comments-el` 的“加载中”恰好有 3 字符，`minChars:3` 并不表示评论就绪。等待真实数据响应仍需配合最终内容的就绪元素；空评论也必须作为有效状态处理。

仅用于故障定位的后两项阶段耗时如下，不计为通过的性能数据，不能外推到 50 条：

| 样本 | click ms | wait ms | extract ms | back ms | 评论读数 |
| --- | ---: | ---: | ---: | ---: | --- |
| 2 | 434.9 | 176.5 | 4.9 | 1.2 | 加载中（失败） |
| 3 | 415.9 | 188.8 | 3.1 | 1.2 | 加载中（失败） |

两项 batch 墙钟为 **2386.6ms**，含一次 **1075.3ms** 项间等待。首项等待错误 selector 的 batch 墙钟为 **6393.1ms**，也是失败样本。

实际观察到的两个核心端点（省略全部查询参数和请求正文）：

```text
POST https://edith.xiaohongshu.com/api/sns/web/v1/feed
GET  https://edith.xiaohongshu.com/api/sns/web/v2/comment/page
```

真实页面还会自然发出统计请求和 CORS OPTIONS；“两个核心端点”不等于“每条总共只有两个请求”，也不代表三条的评论都已完整读取。

本地修复将 OPTIONS 排除在观察缓冲和就绪计数之外，仍在跟踪筛选之前检查 HTTP 461，不削弱挑战熔断。新增 3 项回归先复现失败再转绿：预检不能占用捕获槽位或满足等待、预检 461 仍熔断，以及真实批处理链路必须读到评论而不是“加载中”。`npm test` **213/213 通过**，`npm run check-package` **64 files OK**，`git diff --check` 通过。该轮结束时修复尚未提交或推送，真实复测仍待新一轮有界授权；后续已纳入本轮分支并复测，结果如下，PR 仍保持 Draft、未合并。

## 本轮分支预览：3 条通过，三次 50 条准备均未进入执行

本轮只预览、不合并。分支 rebase 到 `origin/main` 的 `af95825`，保留已有自动 handoff 与严格 detach/control 确认，batch 的部分结果错误通过同一 `#handoffChallenge` 路径处理。新增回归确认 detach 失败时保留已采条目、阻止后续输入，并报告 automatic handoff could not be confirmed，不冒称接管已确认。

- 保留原有本地 CORS 修复及其 3 项回归，rebase 后 221 项既有测试通过；新增严格 handoff 回归后 **222/222 通过**，包检查 **64 files OK**。
- `af95825` 的实际 package 版本仍为 `0.1.1`；3 条冒烟使用预览代码提交 `9e459fb`、运行 build `0a5069d07e79ae9b`，按指定提交构建，未代改版本或混入未发布的 Windows 提交。
- 最终 50 条预览使用 `b41e600` / build `66c1a422172d9db9`；相比 `9e459fb` 仅把 batch capture 上限从 8 提到 100（默认仍 4，环形缓冲/结果上限不变），用于记录完整逐篇请求清单，未改变产品默认行为。
- 经人工 reload 确认后才打开真实站点，本方始终单 tab 顺序，无点赞、评论或关注操作。仅通过 TabFerre 进行页面交互及 CDP 被动捕获，没有接口直连、重放或页面 fetch/XHR hook。

### 修复后的真实 3 条

一次 CLI batch（同一生产 host/扩展路径）完成 3 条，客户端墙钟 **2097.9ms**、扩展墙钟 **2024.3ms**。每条的评论 GET 都匹配其实际笔记，详情 POST/评论 GET 各 1 个，6 个核心响应均为 **200、ready=true**；三个正文/评论读取结果均不再是“加载中”。3/3 点击返回 `native:true`，没有收到 CHALLENGE。一条内容没有独立标题元素，保留为空值，不捏造标题。

| 条目 | click ms | wait ms | extract ms | back ms | 标题/正文/评论字符数 |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 | 180.5 | 356.9 | 8.6 | 1.1 | 20 / 248 / 628 |
| 2 | 93.3 | 349.7 | 8.4 | 1.5 | 11 / 29 / 618 |
| 3 | 110.4 | 367.5 | 8.8 | 1.4 | 缺独立标题 / 21 / 860 |
| p50 | 110.4 | 356.9 | 8.6 | 1.4 | n=3，不外推 50 条 |
| p90 | 180.5 | 367.5 | 8.8 | 1.5 | n=3，不外推 50 条 |

每条的核心请求均是页面自行发起的 `POST /api/sns/web/v1/feed` 与 `GET /api/sns/web/v2/comment/page`；按条目的去查询参数 URL、状态、请求耗时在本轮数据文件中。

**统计口径限制：** 本轮记录的是 **127 个 API 响应事件**，含上述 6 个核心响应以及统计/组件等附带响应（其中 collect 101 个）。CORS OPTIONS 按设计不进入缓冲；部分附带响应在截取时尚未完成。因此不能写成“总共只有 6 个请求”，也不能宣称获得全部网络请求的完整按篇归属。仅导出请求元数据，没有获取真实响应 body，原始页面文本不随 PR 提交。

### 早期两次 50 条准备尝试：均没有提交 batch

1. 第一次生产 stdio MCP 尝试在原生滚动后按未经确认的 `/homefeed` 等待，5006.75ms 后 `WAIT_TIMEOUT`。这是准备程序的错误假设；`batchCalls=0`，未点击额外笔记，自有标签已关闭。
2. 负责人另外授权最后一次，改为滚动前开启宽范围被动捕获、用 network list 查看实际端点。该次观测有 96 个响应记录，API 包括配置、安全和组件端点，当时没有发现 homefeed/feed 端点；初始有 34 个空名 AX 链接（不等于 34 条笔记），滚动后 DOM 有 28 个 note-item，未准备出 50 个已验证目标。
3. 最后一次程序停在观察决策检查点，**90 秒的测试程序等待上限到期**，返回 `SETUP_STOPPED`；随后写入的 stop 决策距观测约 131 秒，已晚于上限，不是站点 50 条 batch 超时。该次也为 `batchCalls=0`、额外笔记点击=0，清理返回 `closed=1, kept=0`，没有继续重试。

这是一轮准备驱动/观察流程未完成，**不是一次真实 50 条性能测量**。一次列表观测也不足以证明站点没有 homefeed 请求、使用虚拟列表或无法加载 50 条；这些原因均未验证。真实 50 条总墙钟及 click/wait/extract/back p50/p90 仍为 **N/A**，本轮共只点击了冒烟的 3 条笔记。

### 最终 50 条尝试（b41e600 / 66c1a422172d9db9，唯一一次）

人工 reload 后确认扩展 **0.1.1**、host build **66c1a422172d9db9**，先做 1 条本地 loopback 预检（一次 batch、trusted 点击、2 个 fixture XHR，608.95ms）确认 `network`/`batch` 动作已加载，再打开唯一一次真实 50 条。过程严格单 tab、未点赞/评论/关注：

1. 新 tab 打开 explore，`keep_live` 成功后，在滚动前以 `/api/` 宽匹配启动被动捕获。
2. 首次 `wait load` 2184.3ms；`.note-item` selector、`read`、`get count`、`network list` 均返回成功。捕获中没有 feed 端点。
3. 按规则执行一次 `reload`。`wait load` 与 `wait selector` 在新的 document 提交前就返回；随后 `network list` 返回 **`DOCUMENT_LOADING`（Document loading; request a fresh snapshot）**。
4. 按“只这一次、失败不重试”的规则立即停止：`batchCalls=0`、笔记点击=0、已验证目标=0；cleanup 为 `closed=1, kept=0, failed=0`。没有可报告的真实 50 条阶段耗时或每篇请求清单。

该失败是准备驱动在 reload 后没有等待 document 提交/新快照就调用 `network list`，不是 batch 性能超时，也不能据此判断站点无法提供 50 条。该次唯一的 50 条授权已用完，没有重试；后续若再做，需要新的授权并先修正 reload 后的 document 等待。

### 发布版恢复

第一次恢复被共享会话的 `UPDATE_BUSY` 阻塞，没有查看或关闭其他租户标签；后续全局 active/busy/pending 为 0 时用备份恢复过一次并完成过人工 reload（历史）。最终 b41e600 测试退出后，再次用同一份 fingerprint 精确匹配的 `restore-source` 执行 `setup --client none`：host 已回到 **0.2.0 / `0a5f86a3d5287e60`**，active/busy/pending 均为 0；扩展内存仍是预览 **0.1.1**，因此需要主人**第二次 reload** 才能让扩展也回到发布版。最终一次的数据文件也记录了这个状态。

## 与旧流程的对比

| 维度 | 旧流程 | 本实现 |
| --- | --- | --- |
| Agent/MCP 往返 | 每项 click→wait/read→back，多次调用；50 项通常约 200 次动作调用 | 50 项 **一次 MCP batch**，步骤在扩展内顺序执行 |
| 调度 | 每项可能固定等待、每次返回页面数据 | 网络两响应/多个 selector 就绪即继续，紧凑 get/read |
| tab / 输入 | 曾使用 9–10 个 tab；普通输入可拟人 | 单 tab、无并发；batch 原生 trusted 点击，无合成回退 |
| 时间 | 需求给出的真实站点经验值 3–6 分钟，非本次测得 | 本地 fixture 51.12s（Network）、46.41s（selector），不冒称同站点对照 |
| 风控 | 依赖观察与人工处理 | batch 检查 461/验证码/滑块/频繁提示，停止、保留结果并 handoff |

## 最小用法

以下针对本仓库 fixture；真实页面需使用其自身容器 selector 和观察到的 URL 正则，不可直连或重放接口：

```json
{
  "session":"SESSION",
  "items":["REF_1","REF_2"],
  "steps":[
    {"action":"click"},
    {"action":"wait","args":{"condition":"network","expect":[{"match":"/api/detail","count":1},{"match":"/api/comments","count":1}]}},
    {"action":"capture","args":{"match":["/api/detail","/api/comments"],"max":2}},
    {"action":"read","args":{"selector":"#detail","maxChars":1600}},
    {"action":"back"}
  ],
  "options":{"jitterMs":[100,300],"pauseEvery":10,"pauseMs":[1500,2500]}
}
```

通过 `tab_ferre_batch` 调用；CLI 保存为 JSON 文件（移除 session 字段）后运行 `tab-ferre batch SESSION FILE`。情绪判断由拿到正文/评论的 Agent 完成，扩展不内置模型、不额外调用外部 AI 服务。
