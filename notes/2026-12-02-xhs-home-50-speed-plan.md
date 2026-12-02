# 小红书首页 50 条采集 10x 提速方案

- 日期：2026-12-02
- 阶段：方案阶段（本文只做设计，不写业务代码、不做真实站点风控探测）
- 基线：`tab-ferre` 发布版 0.2.0，运行时 `0a5f86a3` 不动
- 目标：打开 `https://www.xiaohongshu.com/explore` → 抓 50 条带 `xsec_token` 的笔记链接 → 读正文 + 热门评论，端到端 ≤54 秒，不触发挑战/验证码

## 0. 结论（TL;DR）

**能做到 ≤54 秒，但有三个必须说清的前提。**

1. **详情页不能逐篇走 1.35 秒的人化鼠标点击。** 50 × 1.35s = 67.5s，已经超过 54s；再加 feed、读取和模型时间，目标数学上不成立。方案改用 TabFerre 已发布的 `click --new-tab` 语义：读取卡片链接的 `href`，由 host 以同源 referrer 在后台打开子 tab，再 9 个一批并行 `read`。这不是 `humanize:false` 的合成点击，也不会向页面派发鼠标事件；它是“后台打开同源链接”，服务端看到的是一次带 referrer 的正常详情页导航。若老板要求“每篇必须有一次真实人化点击”，54s 目标不可达，应把目标放宽到 ≥75s。
2. **50 次详情页加载压到 ~40 秒，速率风险不可消除。** 基线 9 分钟里 50 次加载约 0.09 次/秒；本方案约 1.1–1.4 次/秒。脚本用 3→6→9 爬坡、批间 1–2 秒停顿、开 tab 抖动把请求摊开，但不能证明平台一定不触发风控。必须保留人工 preflight、24 小时冷却、一次监督验收和挑战即停。
3. **串行开 50 个后台 tab 是最大的工程不确定项。** 单 tab 若为 250ms，open 总计约 12.5s，端到端逼近 54s；若 350ms，大概率超标。T3 必须先实测这个数；超过 12s 就启用 `open` 并行化（需运行时改动/拍板）或如实放宽目标，不靠取消批间停顿硬挤。

**方案一句话：** 不再让模型逐条调用工具，而是用一个确定性 Node 脚本在单次 shell 调用里完成 feed 抓取、9-tab 分批、并行 read、解析和清理；模型只做 1 次工具调用 + 1 次总结，往返从 150+ 次降到 2 次。

**预算：**

| 阶段 | 预估 |
| --- | ---: |
| 打开 explore + 首屏 snapshot + 风控检查 | 3–5s |
| feed 两次滚动 + delta snapshot + 补 href（穿插在详情批次之间） | 4–6s |
| 7 批详情（3/6/9 爬坡、并行 read、关闭、批间停顿） | 24–34s |
| 清理 + 写 JSON | 0.5s |
| **脚本合计** | **29–47s** |
| 模型首轮决策 + 末轮总结 | 7–10s |
| **端到端** | **36–57s**，目标中位数 45–50s |

结论是“有条件可行”，不是“保证不触发风控”。如果第一次监督验收出现挑战，按红线停止，不做参数微调式重试。

## 1. 基线 9 分钟到底花在哪

### 1.1 现有流程

1. 打开 explore，滚动抓前 50 张卡片的 `href`（必须带 `xsec_token`）。
2. 每批 ≤9 个后台 tab 并行打开详情页。
3. 每个 tab `read` 正文 + 前几条热门评论。
4. 关闭 tab，跑下一批。

### 1.2 调用次数账

按红薯君当前逐步调用方式，一篇笔记至少三次模型-工具往返：

- `click --new-tab` / `open`：1 次
- `read`：1 次
- `close`：1 次

50 篇 = 150 次工具调用。再加 feed 的 snapshot/scroll/get、批次切换、异常处理和模型在每次结果后的判断，整场约 160–180 次模型-工具往返。

按每次 2.5–3.5 秒（模型生成 + 工具执行 + 结果回填）估算：

- 150 次 × 2.5–3.5s = **375–525s（6.3–8.8 分钟）**
- feed 抓取和批次编排再占 30–90s
- 浏览器真正干活约 30–40s（9 tab 并行时）

这与“9 分钟”吻合。**瓶颈不是浏览器，是 150+ 次一来一回。**

### 1.3 浏览器侧的两个数

- 已实测：整页 interactive snapshot ≈1s，`read` ≈0.45s，humanized click ≈1.35s。
- 50 篇顺序人化点击的浏览器下限：50 × 1.35s ≈ 67.5s，加读取/关闭约 90–110s。这是“顺序人化”的硬下限。
- 本方案不跟这个下限硬碰：feed 滚动保持人化；详情页用 `click --new-tab` 的链接打开语义，9 个 tab 并行读，浏览器侧压到 ~30–40s。

## 2. 目标、口径与硬约束

### 2.1 “54 秒”怎么定义

从模型收到用户请求开始，到模型给出最终汇总为止：

- 脚本 `elapsedMs`（进程启动到结果落盘）≤ 42s；
- 模型首轮 + 末轮 ≤ 12s；
- 两者相加 ≤54s。

脚本自己记录 `startedAt` / `finishedAt` / 分阶段耗时；验收时另用外部秒表记录整场。

### 2.2 风控红线（写进脚本，不可配置绕过）

- 只走 TabFerre 连接的真实 Chrome；不启动 headless、不换浏览器、不换 profile、不导 cookie。
- 不直连、不逆向、不重放小红书内部接口；不抓包、不注入 `fetch`/`XHR`、不做 HAR。
- 不使用 `humanize:false`；feed 滚动必须走 TabFerre 的默认人化滚动。
- 后台 tab 并发 ≤10；本方案固定 feed 1 个 + 详情 9 个 = 10。
- 遇到验证码/挑战页/滑块/频繁提示：立即停止，交给人工；不刷新、不重试、不换设备登录。
- 不反复刷新登录二维码；登录态失效就停，交人工。
- 单次运行最多 50 条；不做“再多抓一点”的隐式扩量。

### 2.3 运行时约束

- 当前运行时保持发布版 0.2.0 / `0a5f86a3` 不动。
- 本方案 v1 **不改** `extension/`、`src/`、`bin/`，只新增 `scripts/` 下的编排脚本、`test/` 下的测试和文档。
- 不复活 PR #5 的 batch/network capture 代码，不新增扩展端批处理动作。
- 若后续认为必须改运行时，单独列为待老板拍板项，不和 v1 混在一起。

## 3. 方案总览

### 3.1 架构

```text
用户一句话
  └─ 模型：一次 shell 调用
       └─ node scripts/xhs-home-collect.mjs --count 50 --json
            ├─ preflight：status / list / round_end / 冷却检查
            ├─ feed：open explore → wait load → keep_live
            │        → snapshot + get href → 过滤 xsec_token → 去重
            │        → scroll 1500/2400 → snapshot delta → 补队列
            ├─ detail：从队列取 3/6/9 个 ref
            │        → click --new-tab（同源 referrer 开子 tab）
            │        → 并行 read（DOCUMENT_LOADING 重试，CHALLENGE 立即停）
            │        → 解析正文/评论 → 并行 close
            │        → 批间停顿 → 下一批
            ├─ 熔断：CHALLENGE / 频繁 / 登录墙 → 停手 + handoff + 冷却
            └─ 输出：完整 JSON 落盘 + 小 digest 到 stdout
  └─ 模型：读 digest，写结论
```

### 3.2 为什么是“外部脚本”，不是 `magpie run_code` / 扩展 batch

| 方案 | 问题 |
| --- | --- |
| 模型逐条调 MCP | 150+ 次往返，正是 9 分钟的来源 |
| `magpie run_code` 单次驱动 | 上限 100 次工具调用 / 50 秒；50 篇至少需要 50 open + 50 read + 50 close + 50 get href ≈200 次，超限；50s 也没有给模型留时间；无 `setTimeout`，清理和超时控制差 |
| 扩展端新增 batch（PR #5 路线） | 已按老板要求整体丢弃；且 PR #5 是单 tab 顺序 + 被动网络捕获，和本需求的多 tab 并行是两回事，不应复活 |
| 本方案：外部 Node 脚本 | 无 100 次调用上限；本地 socket 调用每次几毫秒；可测试、可超时、可清理；不改运行时；模型只调用一次 |

脚本放在 `scripts/`，不进入 npm 包（`package.json` 的 `files` 不含 `scripts/`），定位是“站点 recipe / 编排器”，不是 TabFerre 产品 API。

### 3.3 关键动作：`click --new-tab` 到底做了什么

当前 0.2.0 的真实实现：

1. `click` 带 `new_tab:true` 时，不派发鼠标事件；它用 `get attr href` 读当前 ref 的链接，检查同源、检查 download。
2. 返回 `newTabUrl` 和 `referrer`（当前 feed URL）。
3. host 创建新后台 tab，用 `Page.navigate` 带上 referrer 打开详情页，加入同一轮次/同一 Chrome group。

所以服务端看到的是一次**带 `Referer: https://www.xiaohongshu.com/explore` 的同源详情页导航**，和用户 Cmd+click 打开新 tab 的 HTTP 层行为一致；区别是页面 JS 不会收到一次 DOM click 事件。它既不是 `humanize:false`，也不是本文要避免的“每篇 1.35s 的人化鼠标点击”。

**口径风险：** 如果老板的红线是“每篇详情页必须由一次真实鼠标点击产生”，那本方案不满足；应直接承认 54s 不可达。本文建议把红线解释为“不允许合成/非人化输入事件；打开链接必须走真实 Chrome + 同源 referrer”，这样 `click --new-tab` 可用。

## 4. 详细设计

### 4.1 入口与参数

```bash
node scripts/xhs-home-collect.mjs \
  --count 50 \
  --batch 9 \
  --deadline-ms 42000 \
  --out "$HOME/.tab-ferre/artifacts/xhs-home-$(date +%Y%m%d-%H%M%S).json" \
  --json
```

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--count` | 50 | 最多 50；超过直接拒绝 |
| `--batch` | 9 | 详情并发；最大 9（feed 占 1 个，总 10） |
| `--deadline-ms` | 42000 | 脚本硬截止；到点停止开新批，保留已读结果 |
| `--out` | `~/.tab-ferre/artifacts/xhs-home-<ts>.json` | 完整正文/评论落盘，不写仓库 |
| `--base-url` | `https://www.xiaohongshu.com/explore` | 仅测试 fixture 用 |
| `--confirm-risk` | 无 | 冷却期内必须显式传入，表示人工已检查 |
| `--dry-run` | 无 | 只做 preflight + feed 前 10 条，不读详情 |
| `--json` | 无 | stdout 只输出 digest JSON，日志走 stderr |

退出码：

- `0`：50/50 完整，无挑战
- `2`：有失败项（token 过期/单页超时），但未触发风控
- `3`：挑战/频繁/登录墙，已停手并 handoff
- `4`：前置条件不满足（离线、冷却、已有 human tab、配额）
- `5`：超时，部分结果

### 4.2 Preflight（不做真实风控探测，只做状态检查）

1. `status`：扩展必须在线；Chrome 必须已在运行。离线直接退出 4，不在计时运行里跑 `setup`、不自动启动 Chrome。
2. `list`：如果当前 owner 还有 `human` 控制的 tab，退出 4，提示先人工处理。
3. `round_end`：清掉当前 owner 的残留 agent tab；如果清理失败，退出 4。
4. 冷却文件 `~/.tab-ferre/xhs/state.json`：`lastChallengeAt` 在 24h 内且没有 `--confirm-risk`，退出 4。
5. 单飞锁 `~/.tab-ferre/xhs/collect.lock`：防止两个采集同时跑；目录以 700 权限创建。

这里不打开任何小红书页面，不做“试探请求”。

### 4.3 Feed 抓取（边滚边抓，不假设 DOM 永久存在）

1. `open` explore，`new_round:true`，name `首页50条`。
2. `wait load`，timeout 5s。
3. `keep_live true`（feed 需要 snapshot/scroll；详情 tab 会继承，开关顺序见 4.4）。
4. `read` feed 一次，检查标题/正文里的挑战、登录墙、频繁提示；同时 `snapshot interactive:true, frames:top`。
5. 对 snapshot 里 `role === "link"` 的节点逐个 `get kind:"attr", attribute:"href"`：
   - 解析 URL；
   - 只保留 `https://www.xiaohongshu.com/explore/<24位hex>` 且 `searchParams.has("xsec_token")` 的链接；
   - 按 note id 去重，保留 feed 顺序；
   - 没有 token 的链接直接丢弃（已知无 token 的 `/explore/<id>` 会 404，不构造）。
6. 队列不够下一批时，`scroll` 1500px → 等 700–1000ms → `snapshot since:<上一版>`，只处理 `added` / `changed` 节点；如果 `sinceStale`，退回整页 snapshot。一次 refill 后仍不足一批，就按现有数量开批，不连续滚两次。
7. 队列再次不够时，`scroll` 2400px 补一次；若 50 条还不够，最多再滚 2 次 1200px，然后按实际数量返回 partial。
8. 全程不点击卡片本体，不改变 feed 当前 tab；`click --new-tab` 只读 href，不滚动页面。

**关键顺序：不能先把 50 个 href 抓满再开详情。** 虚拟列表滚动后，首屏约 30 张卡会移出 DOM，它们的 ref 随即失效，无法再被 `click --new-tab` 使用。正确顺序是：

1. 首屏 snapshot 拿到约 30 个 `{ref, href}`，在第一次滚动前先开详情（按 3 → 6 → 9 → 9 的爬坡，约 27 个）；
2. 剩余 ref 不足下一批时，滚 1500px，delta snapshot 通常补 4 个，凑成第 5 批（约 7 个）；
3. 再滚 2400px，delta snapshot 补约 21 个，开第 6、7 批；
4. 因此典型批次是 `3, 6, 9, 9, 7, 9, 7 = 50`；首屏数量或 token 过滤有出入时，批次按实际队列动态调整，但**必须在 ref 失效前消费**。

**ref 有效性的维护：** 初始整页 snapshot 建立 `validRefs`；每次 delta 用 `removed[].ref` 删除、`added[]` / `changed[].ref` 加入。开批前先 `queue = queue.filter(item => validRefs.has(item.ref))`，再从新节点补队列。`sinceStale` 时响应退回整页 snapshot，直接用 `nodes` 重建 `validRefs`。这样不会对一个已滚出 DOM 的 ref 发 `click`。

**为什么先 `get href` 再 `click --new-tab`：** `click --new-tab` 需要 ref，且 ref 会随虚拟列表滚出 DOM 失效；所以队列里存的是当前 snapshot 的 ref + 已验证 href。每批只消费当前 snapshot 里仍有效的 ref；滚走前用完，滚走后重新 snapshot。

### 4.4 详情批处理

**批大小与节奏：**

- 第 1 批 3 个，第 2 批 6 个，之后 9 个；这是冷启动爬坡。
- 每个 tab 打开之间加 50–120ms 抖动；一批 9 个约 0.8–1.3s 开完。
- 批间 1000–1800ms 随机停顿；如果脚本已落后预算，降到 600ms，不为赶时间取消停顿到 0。
- 典型 7 批：`3, 6, 9, 9, 7, 9, 7 = 50`；批次由首屏数量和两次 feed refill 卡出来（见 4.3），实际按队列动态取。

**每批：**

1. 从队列取 N 个 `{ref, id, href}`。
2. 依次 `click`，参数 `{ref, new_tab:true}`；拿到 `newTab.id`。
   - 如果 ref 失效（`DOCUMENT_CHANGED`/stale），重新 snapshot，重新入队；
   - 如果 `CHALLENGE`，立即停；
   - 如果 `QUOTA_EXCEEDED`，说明有 tab 没关干净，先 close 再重试一次，仍失败则退出 4。
3. 对 N 个详情 tab **并行** `read`：
   - `DOCUMENT_LOADING`：200–300ms 后重试，单页最多 3s；
   - `TAB_BUSY`：200ms 后重试一次；
   - `CHALLENGE`：记录并让整场进入停止流程；
   - 其他错误：标记该条失败，继续其他条。
4. 解析正文/评论（见 4.5）。
5. 对 N 个 tab **并行** `close`；失败的记录一次，不阻塞下一批超过 300ms。
6. 批间停顿。

**keep_live 的处理：**

- feed 在 snapshot/scroll 时必须 `keep_live true`；否则后台节流会让 snapshot/scroll/press/find 报 “tab may be unresponsive”（`read` 仍可用）。
- `click --new-tab` 的子 tab 会继承 feed 当前的 `keepLive`。为了让 9 个详情 tab 以普通后台页运行，在每批 `click` 前把 feed `keep_live false`，子 tab 继承 false；**本批子 tab 全部创建完后，立刻把 feed `keep_live true` 恢复**，供下一次 scroll/snapshot 使用。恢复只改 feed 自身，不会改已创建子 tab 的 `keepLive`。
- `read` 走 CDP 的 `Runtime.evaluate` + `innerText`，不依赖前台渲染；实现阶段先在 fixture 和一次 3 条真实冒烟上验证“无 keep_live 也能读到评论”。如果读不到评论，才考虑对详情 tab 开 keep_live，并把它记为风险变更，不默认开启。

### 4.5 解析与输出

`read` 返回 `{title,url,text,truncated}`。解析策略：

- `id`：从 URL path 提取 24 位 hex；与预期 id 不一致则标记 `redirected`。
- `title`：`read.title` 去掉 `" - 小红书"` 后缀；缺失时用 feed 卡片名或正文前 40 字。
- `body`：从 `text` 中取详情正文段；保留 `rawText`（最多 20k）供人工复核。
- `commentsText`：从 `text` 中截取评论段；保留原文，不强行结构化点赞数。
- `commentsEmpty`：出现 `"这是一片荒地"` / `"0 条评论"` / 空评论区时置 true。
- `mediaOnly`：正文为空但页面有视频/图片容器时置 true。
- `tokenExpired`：跳转到 404/扫码查看页时置 true，不重试无 token URL。
- `metrics`：点赞/收藏/评论数用正则尽力提取，提取不到就留空，不编造。

**输出两层：**

- 完整 artifact：`~/.tab-ferre/artifacts/xhs-home-<ts>.json`，含 50 条 `rawText`、URL、标题、失败原因。只在本地，不打印到 stdout。
- digest：stdout JSON，含数量、阶段耗时、批次、失败摘要、每条标题 + 正文 160 字 + 评论 160 字。模型只读 digest，避免 1MB 正文进入上下文。

### 4.6 风控熔断与清理

| 信号 | 判定 | 动作 |
| --- | --- | --- |
| TabFerre `code=CHALLENGE` | 验证码/滑块/挑战页 | 立即停止；不关闭被 handoff 的 tab；`round_end` 关闭其余 agent tab；写冷却；退出 3 |
| 文本含 `访问过于频繁/请求过于频繁/请稍后再试/461` | 频率限制 | 同 CHALLENGE，冷却 24h |
| 文本含 `登录/扫码/请打开小红书App` | 登录态失效 | `handoff` feed 或对应 tab；停止；退出 3；不尝试重新登录 |
| 单页 404/扫码查看 | token 过期 | 标记该条失败；连续 3 条则停止，防止批量坏 token |
| `QUOTA_EXCEEDED` | tab 没关干净/别的轮次占满 | 先 close 残留；仍失败退出 4 |
| 超过 `deadline-ms` | 预算耗尽 | 停止开新批，保留已完成；退出 5 |

**冷却文件：**

```json
{
  "lastChallengeAt": 1764...,
  "lastRunAt": 1764...,
  "lastSuccessAt": 1764...,
  "lastCount": 50
}
```

挑战后 24h 内默认拒绝运行；人工确认账号可以在浏览器里正常刷 explore 后，才允许 `--confirm-risk`。

### 4.7 计时与日志

每个阶段打点：

- `preflightMs`
- `feedOpenMs`
- `feedSnapshotMs`
- `feedHrefMs`
- `detailBatchMs[]`（open/read/close/pause 分开）
- `cleanupMs`
- `totalMs`

日志写 stderr；stdout 只输出 digest。失败时也写 artifact + digest，便于复盘，不把半成品丢掉。

### 4.8 并发规则

- 同一个 session 的调用必须串行（workspace 有 `busy` 锁）；feed 的 snapshot/get/scroll 不能 `Promise.all`。
- 不同 session 的 `read`/`close` 可以并行；9 个详情 tab 同时 read。
- 打开详情 tab 的 `click` 都在 feed session 上，必须串行；这是每批 0.8–1.3s 开销的来源，可接受。
- 总 active tab 严格 ≤10：feed 1 + 详情 9。

## 5. 54 秒怎么算出来

### 5.1 预算表（基准情形）

| 阶段 | 工作 | 停顿/抖动 | 小计 |
| --- | ---: | ---: | ---: |
| 打开 explore + wait load + keep_live + 首屏 read/snapshot | 3.5–4.5s | 0.3s | 3.8–4.8s |
| 首屏 href 提取（约 30 个 link get） | 0.4–0.9s | 0 | 0.4–0.9s |
| 两次滚动 + delta snapshot + 新增 href 提取（穿插在详情批次之间） | 2.6–3.5s | 1.2–2.0s | 3.8–5.5s |
| 7 批详情 open（3/6/9 爬坡 + 抖动） | 5–8s | 0.5–1s | 5.5–9s |
| 7 批 read 等待（9 并发，单页 0.8–2.0s） | 8–14s | 0 | 8–14s |
| 7 批 close | 0.7–1.4s | 0 | 0.7–1.4s |
| 批间停顿 6 次 | 0 | 6–10.8s | 6–10.8s |
| 清理 + 写 JSON | 0.3–0.5s | 0 | 0.3–0.5s |
| **脚本合计** | | | **29–47s** |
| 模型首轮 + 末轮 | | | 7–10s |
| **端到端** | | | **36–57s** |

基准取中位数：脚本 ~38s，模型 ~8s，合计 ~46s，留 8s 余量。

### 5.2 三种情形

| 情形 | 脚本 | 模型 | 端到端 | 判断 |
| --- | ---: | ---: | ---: | --- |
| 乐观（详情 0.8s 就绪、批间 1.0s） | 30s | 7s | 37s | 通过 |
| 基准（详情 1.4s、批间 1.4s） | 38s | 8s | 46s | 通过 |
| 悲观（详情 2.2s、批间 1.8s） | 47s | 9s | 56s | 超 2s；启用降级 |

**降级顺序（只在计时不足时用，不默认开）：**

1. 把批间停顿从 1.8s 降到 0.8s（省 4–6s），仍保留非零停顿。
2. 把详情并发从 9 提到 10，并关闭 feed tab（5 批而不是 7 批）；这需要 `open` 带 referrer 的可选运行时改动，且总 tab 仍为 10。风险是详情请求更集中，只在老板同意时用。
3. 用 9 个固定 worker 的滚动窗口（一个 tab 读完立刻补下一条），去掉批屏障；速度最快，但请求速率更平稳且更高，列为 Phase 2 实验，不作为 v1。
4. 如果以上仍超 54s，不硬凑；按 partial 返回并报告，不通过验收。

### 5.3 模型往返

- 第 1 次模型生成：用户请求 → 一条 shell 命令。
- 脚本内部：0 次模型调用。
- 第 2 次模型生成：digest → 最终汇总。
- 合计 **2 次模型生成、1 次工具调用**，满足“个位数”。如果 Orca 对 shell 命令有逐条审批，需要把该命令加入允许列表，否则审批本身会增加往返。
- 如果宿主的 shell 工具单次调用会在 30s 处强制 yield（Codex/Orca 的 `exec_command` 就可能这样），模型会多一次 `write_stdin` 轮询，增加 2–4s；仍是个位数往返，按 3 次生成留 10–12s，端到端约 48–50s。不要为了躲轮询把脚本拆成多次工具调用。

### 5.4 最大不确定项：串行 `click --new-tab` 的单 tab 成本

预算表里的“7 批详情 open 5–8s”假设每个 tab 100–160ms。实际成本是：

`get href` + `get url` + `chrome.tabs.create` + `tabs.group` + `tabGroups.update` + session 落盘 + debugger attach + `Page.navigate(referrer)` + 脚本抖动 50–120ms。

按单 tab 成本敏感性：

| 单 tab 成本 | 50 个 tab 的 open 总计 | 对 54s 的影响 |
| ---: | ---: | --- |
| 150ms | 7.5s | 与基准一致，余量充足 |
| 250ms | 12.5s | 脚本 ~43s，加模型 8–12s 为 51–55s，逼近上限 |
| 350ms | 17.5s | 脚本 ~48s，大概率超 54s |

因此 T3 的 fixture 必须先量这个数，再谈“能否达标”。如果超过 12s，按顺序处理：

1. 启用 T8 的 `open` 并行化（host 层 `open` 没有 session busy 锁，9 个详情 `open` 可以 `Promise.all`，但需要给 `open` 增加同源 referrer 参数，属运行时改动，需拍板）；
2. 或把详情并发从 9 提到 10 并先用完 feed（仍需运行时改动）；
3. 或如实放宽目标，不用取消批间停顿去硬挤。

## 6. 风控评估

### 6.1 2026-12-02 挑战页的时间线

已发生的事实：

- 2026-12-02 红薯君用 `magpie run_code` 驱动 TabFerre 打开 explore，在首个 snapshot 前命中 `Challenge page detected`，停手交人工。
- 在此之前，PR #5 的批量实验在同一天做过多次真实站点准备、reload、被动网络观察和 3 条冒烟；PR #5 最终被整体丢弃。
- 更早的正常 9-tab 盘点流程可以跑完 50 条（耗时长，但没有记录到挑战）。

因此不能把那次挑战简单归因于 `run_code` 或“打开 explore”本身。更可能的解释是：**账号/会话在连续实验、reload、批量准备之后已经处于敏感状态，第一次新导航就撞上了挑战。** 这是一条相关性证据，不是因果证明；方案按“账号可能已被标记”来设计。

### 6.2 候选做法逐一评估

| 候选做法 | 能省什么 | 触发挑战可能性 | 依据 | 结论 |
| --- | --- | --- | --- | --- |
| 一个外部脚本，替代 150+ 次模型往返 | 6–7 分钟 | 不增加（浏览器请求不变） | 9 分钟主要是模型往返；脚本只改编排 | **走** |
| 9 个详情 tab 并行 read | 详情读取从分钟级到 ~10s | 低–中 | 基线已用 9 tab；第 11 个报 `QUOTA_EXCEEDED`；老板明确要求多开 | **走，固定 9，不再加** |
| `click --new-tab`（读 href + referrer 开子 tab） | 省 50×1.35s≈67s | 中 | 0.2.0 已发布语义；服务端是同源带 referrer 导航；不派发鼠标事件 | **走，需老板确认口径** |
| 直接用 `open` 打开详情 URL（无 referrer） | 与上一条相近 | 中（由速率决定） | 2026-12-02 基线正是逐篇 `open` 详情并跑完 50 条、未记录挑战；但当时约 0.09 次/秒，且缺 referrer，提速后风险随速率上升 | **可作 fallback；必须同样节流，不能因为基线用过就放开速率** |
| 在 feed 上 `focus` + `press Enter` 逐篇打开 | 省去 href/ref 预取 | 中–高 | 仍是 CDP 合成键盘事件，不是真实鼠标；约 0.9s/篇 × 50 ≈ 45s，加 feed/read/模型仍压不进 54s，且会改变 feed 当前页 | **不走；只在目标放宽时考虑** |
| 复用 9 个 tab，用 `navigate` 连续翻 6 篇 | 省 open/close | 中–高 | 每 tab 连续 6 次无 referrer 导航，节奏比人多开 tab 更机械 | **不推荐；Phase 2 再评估** |
| 每篇 1.35s 人化鼠标点击 | 最保守 | 低 | 真实点击，但 50×1.35=67.5s，目标不可达 | **只在目标放宽到 ≥75s 时用** |
| 把 humanized click 调快到 0.5s | 省 ~42s | 中 | 改人化参数会改变指纹；没有真实数据证明 0.5s 仍安全 | **仅做 spike，不进 v1** |
| `humanize:false` | 最快 | 高 | 合成事件、无指针轨迹；红线明确禁止 | **禁止** |
| 直连/重放内部 API（feed/comment 端点） | 最快 | 极高 | 红线；PR #5 已整体丢弃；签名/风控风险 | **禁止** |
| 被动网络捕获 / HAR | 不省时间，增加风险 | 高 | PR #5 路线；会碰响应体和隐私边界 | **禁止** |
| 并发 >10 tab | 少几批 | 高 | 第 11 个直接 `QUOTA_EXCEEDED`；突发更明显 | **禁止** |
| 遇到挑战后 reload/重试 | 可能“恢复” | 极高 | 已知教训：反复刷新/换设备会触发风控 | **禁止；一次挑战即停** |
| 9 个详情 tab 全部 `keep_live` | 读取更快 | 中 | 9 个后台 tab 都声称 active/visible，不像正常后台页 | **默认不开；只在读不到评论时诊断** |
| snapshot 增加 link `href` | 省 ~50 次 get | 无 | 纯观察，不发请求 | **可选优化，不阻塞 v1** |
| `open` 增加 referrer 参数 | 省批次数 | 无（与 click --new-tab 同语义） | 只是把已有内部能力暴露到 API | **可选，需单独 PR/拍板** |
| feed 与详情流水线重叠 | 省 3–5s | 低–中 | 请求总数不变，顺序变化；速率更平稳但更持续 | **Phase 2 可选** |
| 3→6→9 爬坡 + 批间停顿 | 不省时间，降低突发 | 降低 | 冷启动不一次打 9 个；给人感节奏 | **默认开** |

### 6.3 不能走的路（写死）

1. **不走内部 API。** 不请求 `edith.xiaohongshu.com/api/sns/web/v1/feed` 或 comment 端点，不重放、不伪造签名。即使 PR #5 的真实冒烟里看到过这些端点，也不能用。
2. **不做网络捕获。** 不注入 `fetch`/`XHR`，不开 CDP Network 响应体缓冲，不做 HAR。PR #5 的 `network` 能力不复活。
3. **不用 `humanize:false`。** 不派发合成点击/滚动来换速度。
4. **不超过 10 个 tab。** 不靠 11+ 并发压时间。
5. **不在挑战后重试。** 不 reload、不换 tab、不换设备、不刷新二维码。
6. **不换浏览器/profile/headless。** 不启动第二个 Chrome，不导 cookie。
7. **不把 50 条扩成 100 条。** 单次上限 50，避免“顺手多抓”。

### 6.4 可走的路的节流参数

| 参数 | 值 | 目的 |
| --- | --- | --- |
| feed 滚动 | 1500px，再 2400px | 复现已实测的加载节奏，不一次拉到底 |
| 滚动后等待 | 700–1000ms | 让虚拟列表完成插入 |
| 首批详情 | 3 个 | 冷启动不一次 9 个 |
| 第二批 | 6 个 | 逐步爬坡 |
| 后续每批 | 9 个 | 不超过基线 |
| 开 tab 抖动 | 50–120ms | 一批 9 个摊到 ~1s，不是同一毫秒 |
| 批间停顿 | 1000–1800ms | 给前一批请求收尾，降低连续突发 |
| 单页 read 重试 | 200–300ms，最多 3s | 只等文档加载，不 reload |
| 单次运行 | ≤50 条 | 控制总请求量 |
| 挑战冷却 | 24h | 防止连续撞墙 |

### 6.5 残余风险

- **50 次详情加载 / ~40s 的速率仍是最大风险。** 任何“10x 提速”都必然提高速率；脚本只能把它摊开，不能消除。
- **账号可能已被标记。** 上次挑战可能是前序实验的累积结果；第一次验收前必须人工确认 explore 能正常刷。
- **平台策略变化。** 今天能过的节奏，明天可能不行；所以脚本要能随时停，且验收只做一次。
- **结论：** 54s 是“工程上可达”，不是“风控上保证”。如果老板要求零风险，唯一安全的做法是降低条数或放宽时间。

## 7. 改动范围

### 7.1 v1 新增（不改运行时）

```text
scripts/xhs-home-collect.mjs          # CLI 入口、preflight、批处理、输出
scripts/bench-xhs.mjs                 # 本地 fixture 计时 harness（T1）
scripts/lib/xhs-feed.mjs              # feed snapshot/href 提取/去重/滚动
scripts/lib/xhs-detail.mjs            # 详情批处理、read 重试、close
scripts/lib/xhs-parse.mjs             # 正文/评论/元数据解析
scripts/lib/ferry.mjs                 # client(owner)+onDemand 封装、并发/重试/计时
test/xhs-feed.test.js                 # href 过滤、去重、虚拟列表 delta
test/xhs-parse.test.js                # 正文/评论/空评论/媒体帖解析
test/xhs-collect.test.js              # 编排单测（fake call）
test/fixtures/xhs-site.mjs            # 本地 50 条 fixture（可选 integration）
docs/recipes/xhs-home-50.md           # 使用说明、红线、验收命令
```

`scripts/` 不在 npm 发布文件列表里；这是 recipe，不是产品 API。

### 7.2 明确不改

- `extension/`、`src/`、`bin/` 不改；发布版 0.2.0 运行时不动。
- 不新增 MCP tool、不新增扩展权限、不改 manifest。
- 不引入新依赖；Node 22+ 标准库 + 仓库已有模块即可。
- 不提交任何真实笔记正文/评论/带 token 的 URL 到仓库；artifact 默认写 `~/.tab-ferre/artifacts/`。

### 7.3 可选后续（单独 PR/拍板，不进 v1）

| 改动 | 收益 | 风险/成本 | 何时需要 |
| --- | --- | --- | --- |
| `snapshot` 的 link 节点带 `href` | 省 ~50 次 `get`，~0.5–1.5s | 快照体积略增；纯观察 | 如果 feed href 提取成为瓶颈 |
| `open` 支持同源 `referrer` | 可并行开详情、6 批而不是 7 批 | 新 API 面；与 `click --new-tab` 同语义 | 如果悲观情形超过 54s |
| `click --new-tab` 支持真正的 trusted Meta+click 并接管子 tab | 保留 DOM click 事件 | 需要扩展改子 tab 发现；人化点击 1.35s 仍太慢，需另做快速人化 profile | 如果老板要求“必须有真实点击” |
| 9-worker 滚动窗口 | 详情阶段 ~15s | 请求更持续；实现复杂 | Phase 2 性能实验 |

## 8. 验收标准

### 8.1 Fixture（每个 PR 都跑）

- 本地 50 条 fixture（30 首屏 + 4 + 21 虚拟列表），详情页 300–500ms 后出正文/评论。
- 50/50 唯一 id，全部带 `xsec_token`。
- `elapsedMs` p50 ≤35s（3 次），无挑战。
- `maxConcurrentTabs` ≤10。
- 挑战 fixture：标题/正文命中挑战 → 退出 3，保留 partial，`round_end` 后无残留 agent tab。
- 配额 fixture：第 11 个 tab 报 `QUOTA_EXCEEDED`，脚本能清理并退出 4。
- 单测覆盖：无 token 链接丢弃、重复 id 去重、`sinceStale` 回退、空评论/媒体帖、登录墙文本。

### 8.2 真实站点（一次监督验收）

- 验收前：老板人工打开 explore 并滚动确认无挑战；距离上次挑战 ≥24h；`list` 无 human tab；Chrome 已登录。
- 一次运行，不重试。
- 50 个唯一 note id；50/50 都打开并 read；正文为空但媒体帖标记 `mediaOnly`；评论区为空的标记 `commentsEmpty`。
- 无 `CHALLENGE`/验证码/滑块/频繁提示。
- 端到端 ≤54s（脚本 `elapsedMs` + 模型时间）；脚本 `elapsedMs` ≤42s。
- 最大并发 tab ≤10；全程只用 TabFerre；无 `humanize:false`；无 API/网络捕获。
- 失败时：挑战后 ≤2s 停止开新 tab；被挑战 tab 交人工；其余 agent tab 关闭；partial JSON 落盘；不自动重试。

### 8.3 数据质量

- 每条有 `id`、`url`、`title`、`body` 或 `mediaOnly`、`commentsText` 或 `commentsEmpty`、`readAt`。
- 正文/评论保留原文，不做摘要替换；摘要只用于 digest。
- 不编造点赞数、评论数、发布时间；解析不到就留空。

## 9. 任务拆分

每个任务独立可合并；标注依赖和可并行性。

| ID | 任务 | 依赖 | 可并行 | 合并内容 | 完成标准 |
| --- | --- | --- | --- | --- | --- |
| T0 | 本方案文档 | 无 | — | `notes/2026-12-02-xhs-home-50-speed-plan.md` | 评审通过 |
| T1 | fixture + 计时 harness | 无 | 与 T2/T3 并行 | `test/fixtures/xhs-site.mjs`、`scripts/bench-xhs.mjs` | 本地 50 条可重复跑，输出阶段耗时 |
| T2 | feed 模块 | T1 的 fixture 接口 | 与 T3/T4 并行 | `scripts/lib/xhs-feed.mjs` + 单测 | 50 个带 token href、去重、虚拟列表 delta、无 token 丢弃 |
| T3 | 详情批处理模块 | T1 的 fixture 接口 | 与 T2/T4 并行 | `scripts/lib/xhs-detail.mjs` + 单测 | 9 tab 并行 read/close、DOCUMENT_LOADING 重试、CHALLENGE 立即停 |
| T4 | 解析/归一化 | T1 的样例文本 | 与 T2/T3 并行 | `scripts/lib/xhs-parse.mjs` + 单测 | 正文/评论/空评论/媒体帖/token 过期分类 |
| T5 | CLI 编排 + preflight + 熔断 | T2/T3/T4 | 否 | `scripts/xhs-home-collect.mjs`、`scripts/lib/ferry.mjs` | 单次命令跑完 50 条；冷却/锁/清理/退出码齐全 |
| T6 | 文档与 bot 接入 | T5 | 否 | `docs/recipes/xhs-home-50.md`；bot 侧调用说明 | 红薯君可用一条命令触发；不逐步调 MCP |
| T7 | 真实站点监督验收 | T5/T6 + 老板批准 | 否 | 验收报告 | 一次 50/50、无挑战、≤54s；或按失败停止并记录 |
| T8 | 可选性能优化 | T5 | 与 T7 后并行 | `snapshot href` / `open referrer` / worker pool 单独 PR | 只在 T7 超时或需要更大余量时做 |

**并行建议：** T1 先合；T2/T3/T4 三个人可并行；T5 等三个模块接口稳定后合；T6 跟 T5；T7 最后。

## 10. 待老板拍板

1. **详情页打开口径。** 是否接受 `click --new-tab`（读 href + 同源 referrer 后台开 tab，不派发鼠标事件）作为“人化”范围内的打开方式？
   - 接受：54s 方案成立。
   - 不接受、要求每篇真实人化点击：50×1.35s=67.5s 起，目标应放宽到 ≥75s，或改成 10 个 feed tab 分片点击（复杂度/风险更高，未验证）。
2. **速率风险。** 是否接受 50 次详情加载压到 ~40s（约 1.1–1.4 次/秒）？如果账号已被标记，方案只能停手，不能保证零挑战。
3. **首次验收窗口。** 是否同意“人工确认 explore 正常 + 距上次挑战 ≥24h + 只跑一次监督验收”？挑战后是否接受 24h 冷却？
4. **脚本落点。** 是否同意放在 tab-ferre 仓库 `scripts/`（recipe，不进 npm 包），而不是产品 MCP 工具？
5. **可选运行时改动。** 如果 T7 超时，是否允许单独评估 `snapshot href` / `open referrer` / 9-worker？这些会改运行时，需另行拍板，不和 v1 混。

## 11. 不做什么 / 历史包袱

- 不复活 PR #5：不复用它的 `batch` 动作、`network` 捕获、`capture`、`wait network`、扩展端顺序采集代码。
- 不把 PR #5 的分支/worktree 找回来；本方案是新的外部编排层。
- 不做真实站点探测实验；本阶段只读代码和既有实测数据。
- 不改 0.2.0 运行时；不发布新版本。
- 不把“9 分钟”归因于浏览器慢；主要矛盾是模型/tool 往返。
- 不承诺“零风控”；只承诺红线、节流、熔断和可回滚。

## 附录 A：调用序列（实现者照此写）

```text
owner = process.env.TAB_FERRE_OWNER || settings().cli
call = onDemand(client(owner))

status = call("status")
if !status.extension: exit 4
sessions = call("list")
if sessions.some(mode == "human"): exit 4
call("round_end")

if cooldown.active && !args.confirmRisk: exit 4
acquireLock()

feed = call("open", null, { url: BASE, name: "首页50条", new_round: true })
call("wait", feed.id, { condition: "load", timeout: 5000 })
call("keep_live", feed.id, { enabled: true })
feedText = call("read", feed.id)
assertNoChallenge(feedText)

snap = call("snapshot", feed.id, { interactive: true, frames: "top" })
queue = extractNoteLinks(call, feed.id, snap.nodes)   // get href per link, filter token, dedupe
validRefs = linkRefs(snap.nodes)                      // 首屏约 30 个 ref
if queue.length < 3: exit 2
opened = 0
refills = 0
scrolls = [1500, 2400, 1200, 1200]                    // 最多 4 次 refill

// 首屏 ref 必须在第一次 scroll 前消费；scroll 会让顶部卡片移出 DOM。
while opened < count:
  target = opened < 3 ? 3 : (opened < 9 ? 6 : 9)      // 冷启动 3 → 6 → 9
  if queue.length < min(target, count - opened):
     if refills >= scrolls.length: break               // 按 partial 收尾
     call("scroll", feed.id, { dy: scrolls[refills++] })
     sleep(700..1000)
     snap = call("snapshot", feed.id, { interactive: true, frames: "top", since: snap.snapshotId })
     if snap.sinceStale: validRefs = linkRefs(snap.nodes)
     else: applyDelta(validRefs, snap)                 // removed 删，added/changed 加
     queue = queue.filter(q => validRefs.has(q.ref))  // 丢掉已滚出 DOM 的 ref
     queue += extractNoteLinks(call, feed.id, snap.delta ? [...snap.added, ...snap.changed] : snap.nodes)
     if queue.length == 0: continue

  batch = queue.splice(0, min(target, count - opened)) // 一次 refill 后仍不足，就开 partial
  call("keep_live", feed.id, { enabled: false })      // 子 tab 继承 false，按普通后台页运行
  tabs = []
  try:
    for item in batch:
       r = call("click", feed.id, { ref: item.ref, new_tab: true })
       tabs.push({ id: r.newTab.id, item })
       sleep(50..120)
  finally:
    call("keep_live", feed.id, { enabled: true })     // 恢复 feed，供下一次 scroll/snapshot

  results = await Promise.allSettled(tabs.map(t => readWithRetry(t.id)))
  if any CHALLENGE: abortChallenge()
  for r in results: parseAndStore(r)
  await Promise.allSettled(tabs.map(t => call("close", t.id)))
  opened += tabs.length
  sleep(paceDelay())

call("round_end")
writeArtifact()
printDigest()
```

关键点：

- `extractNoteLinks` 对每个 link 调 `get(kind:"attr", attribute:"href")`，按 URL 过滤；不要用无 token 的 URL。
- `readWithRetry` 只对 `DOCUMENT_LOADING`/`TAB_BUSY` 重试；`CHALLENGE` 直接抛到最外层。
- `abortChallenge` 不关闭被 handoff 的 tab；`round_end` 会保留它。
- `paceDelay` 根据已用时间在 600–1800ms 之间取；不为了快而取消全部停顿。

## 附录 B：输出 schema

```json
{
  "ok": true,
  "count": 50,
  "unique": 50,
  "elapsedMs": 38420,
  "startedAt": "2026-12-02T...",
  "finishedAt": "2026-12-02T...",
  "phases": {
    "preflightMs": 120,
    "feedMs": 9200,
    "detailMs": 28500,
    "cleanupMs": 300
  },
  "batches": [
    { "size": 3, "openMs": 420, "readMs": 1600, "closeMs": 80, "pauseMs": 1400 }
  ],
  "maxConcurrentTabs": 10,
  "challenge": false,
  "cooldownUntil": null,
  "failures": [],
  "notes": [
    {
      "id": "24hex",
      "title": "标题",
      "author": "作者",
      "publishedAt": "2026-12-01",
      "bodySnippet": "正文前 160 字",
      "commentSnippet": "热门评论前 160 字",
      "commentsEmpty": false,
      "mediaOnly": false,
      "tokenExpired": false,
      "readMs": 430
    }
  ],
  "artifact": "/Users/.../.tab-ferre/artifacts/xhs-home-....json"
}
```

完整 artifact 额外包含每条 `url`、`rawText`（最多 20k）、`feedTitle`、`error`。

## 附录 C：DOM/文本假设与实现期要验证的点

**已有实测：**

- feed 首屏 `section.note-item` 约 30 个；滚动 1500px 补 4 卡、再 2400px 补 21 卡；滚动后顶部卡片移出 DOM。
- 笔记链接是 `/explore/<24hex>?xsec_token=...`；无 token 的 `/explore/<id>` 会 404。
- 详情页 `read` 直接返回正文 + 前几条热门评论；`#detail-desc`、`.note-content` 可作为兜底 selector。
- `read` 返回的 `text` 已把空白折叠成单空格，评论的逐条边界可能丢失；v1 保留 `commentsText` 原文，不强行拆每条。如果后续需要逐条结构化，再加 scoped `get html`（不要为此加网络捕获）。

**实现期在 fixture + 一次 3 条真实冒烟中验证：**

1. 详情 tab 不开 `keep_live` 时，`read` 是否能稳定拿到评论；拿不到再评估是否对详情开 keep_live。
2. `click --new-tab` 的子 tab 是否稳定继承 feed 的 `keepLive=false`（开批后可用 `inspect` 看 `keepLive`）；如继承异常，检查 `click` 前是否漏掉 `keep_live false`，不要靠开批后再改子 tab。
3. `snapshot` 的 link 节点是否都能通过 `get href` 拿到绝对 URL；拿不到时退回 `get kind:"html"` 解析卡片锚点。
4. 评论为空时页面文本是“这是一片荒地”还是“0 条评论”；两种都标记 `commentsEmpty`。
5. 详情页 404/扫码查看的实际文本；用于 `tokenExpired` 分类，不用无 token URL 重试。

**明确不在本方案里解决：**

- 逐条评论的点赞数/作者结构化（先保留原文；后续如需要，另做 scoped HTML 解析）。
- 长正文“展开”按钮（如果 `read` 只拿到折叠文本，先标记 `bodyTruncated`；不默认点击展开，因为每篇多一次人化点击会吃掉时间预算）。
- 风控挑战的自动绕过（永远交人工）。
