# 顺序批量采集验收报告

日期：2026-12-02。**结论：历史本地真实 Chrome 的 50 条单次 MCP batch 达到 ≤60s；此前真实 3 条冒烟发现 CORS 预检导致提前读取评论，验收未通过。修复已纳入分支，并在 rebase 到最新 main 的自动 handoff 后通过 222 项自动化测试；本轮真实复测等待人工 reload，保持 Draft，不宣称小红书 50 条已达标。**

## 验收状态

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| fixture 50 条，一次 MCP 调用 ≤60s | 通过 | Network 模式 **51.118s**；含打开/快照/keep-live 准备共 **51.388s** |
| selector 降级 ≤75s | 通过 | **46.406s**；含准备共 **46.728s**，正文与评论分别等待就绪 |
| 单 tab、严格顺序、trusted 点击 | 通过 | 两组各 `trustedClicks=50`、`untrustedClicks=0`、`maxOpenDetails=1` |
| fixture 请求数量 | 通过 | 两组各 **100 个页面自身 XHR**，每项 detail/comments 各 1，均为 200 |
| 模拟 461 / 验证码 ≤1s 熔断 | 通过 | 真实 Chrome 中从风险响应到 MCP 返回分别 **12ms / 11ms**，保留 2 / 1 条并自动进入 `mode=human` |
| 现有工具回归 | 通过 | 真实 Chrome 的 open/snapshot/click/read/run/back/close/round_end 全通过；本轮 rebase 后 222 项自动化测试通过 |
| 小红书真实 3 条及详情/评论请求 | **未通过：评论就绪误判** | 新授权冒烟到达 3 条上限；后 2 条虽返回 `ok:true`，评论均为“加载中”。预检提前满足 network wait，见下方再验收证据 |

历史 fixture 的机器可读数据、100 项逐条阶段耗时、两组各 100 条完整 fixture 请求 URL 见 [batch-acceptance-data.json](batch-acceptance-data.json)。该 JSON 不包含本次真实站点再验收；本次只记录下方去标识化摘要，不提交真实正文、评论、笔记 ID 或 URL 查询参数。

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

## 新授权真实 3 条冒烟：CORS 预检提前放行（未通过）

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

本地修复将 OPTIONS 排除在观察缓冲和就绪计数之外，仍在跟踪筛选之前检查 HTTP 461，不削弱挑战熔断。新增 3 项回归先复现失败再转绿：预检不能占用捕获槽位或满足等待、预检 461 仍熔断，以及真实批处理链路必须读到评论而不是“加载中”。`npm test` **213/213 通过**，`npm run check-package` **64 files OK**，`git diff --check` 通过。修复尚未提交或推送，修复后的真实站点冒烟仍需重新加载扩展及新一轮有界授权；PR 继续保持 Draft，未合并。

## 本轮分支预览：修复后复测准备

本轮经授权只预览 PR 分支、不合并，分支已 rebase 到 `origin/main` 的 `af95825`。保留该基线已有的自动 handoff 与严格 detach/control 确认，batch 的部分结果错误通过同一 `#handoffChallenge` 路径处理，不再绕过它直接切 mode。新增回归确认 detach 失败时仍保留已采条目、阻止后续输入，并明确报告 automatic handoff could not be confirmed，不冒称接管已确认。

- 原有本地 CORS 修复、3 项回归及去标识化冒烟记录均已保留并纳入分支。
- rebase 后 221 项既有测试通过；加上 batch 复用严格 handoff 的回归后 **222/222 通过**，包检查 **64 files OK**，`git diff --check` 通过。
- `af95825` 的实际 package 版本仍是 `0.1.1`；按指定提交构建，不代改版本或混入未发布的 Windows 提交。
- 接下来先等待人工 reload，再只做 3 条真实冒烟；只有正文和评论的内容断言通过且没有挑战，才进行获准的 50 条基准。出现 CHALLENGE 即停止，不重试。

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
