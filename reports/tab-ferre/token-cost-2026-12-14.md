# TabFerre 每动作 token 成本实测（先量后改）

- 日期：2026-12-14
- 分支：`perf/token-cost`（基线 `eb80ea8`）
- 环境：TabFerre host 在线，扩展 0.3.0 / protocol 2，CLI `bin/tab-ferre.js`，owner `rd-token-cost-20261214`
- 产物：本报告 + `scripts/token-cost-fixtures.mjs`（fixture 服务）+ `scripts/token-cost-measure.mjs`（测量脚本）

## 结论

1. **贵的不是动作，是 snapshot**。fill 100B、click 114B、open 264B、close 17B；标准任务 A 有 **99.0%** 的字节花在 3 次 snapshot 上。
2. **一次全量 snapshot 的量级**：101 节点表单 19.5KB（≈4.9K token）、573 节点列表 112KB（≈28K token）、600 节点截断页 111KB（≈28K token）。
3. **动作后重拍全量是最大浪费**：点击后全量 112KB，`--since` 只要 **549B**，省 **99.5%**。标准任务 A 的流程本身因此浪费了 66%。
4. **CLI 的 pretty JSON 纯浪费**：同一结果比 MCP 紧凑 JSON 多 **30–37%** 字节（`bin/tab-ferre.js:543`）。
5. **snapshot 字节去向**：`ref` + `frame` 占 **65–67%**，`name`/`disabled`/`role`/`depth` 再占约 30%；`disabled:false` 每个节点都写。
6. **现有裁剪参数的真实效果**（同一 600 节点页面，紧凑字节）：`--compact` −5.9%（只删 text 节点）、`--depth 8` **0%**（AX 树只有 4 层，空操作）、`--depth 3` −11.2%、`--depth 2` −69.9%（丢 cell，表格读不了）、`--interactive` −84.4%、`--selector` −79.5%、`--since` −99.5%。
7. **`run` 不是省 token 的手段**：5 个动作批量比逐个多 0.9% 字节，省的是往返次数（5→1）和约 12% 时间。

不改协议、只改输出与调用习惯，标准任务 A 可省 **66%**；再改序列化格式可再省 **15–30%**。

## 方法

### Fixture（本地静态页，端口 18290）

`scripts/token-cost-fixtures.mjs` 起三个页面，不依赖外网：

| 页面 | 内容 | AX 节点数 |
| --- | --- | --- |
| `/form` | 入职表单：10+ 输入框（文本/邮箱/电话/身份证/日期/下拉/单选/复选）、保存草稿/提交按钮 | 101 |
| `/list` | 订单列表：50 行 × 7 列（勾选/订单号/客户/城市/金额/状态/操作），行内「标记已处理」按钮 | 573 |
| `/complex` | 经营看板：多层嵌套 DOM（最深 35 层）、3 张表（240 cell）、卡片/按钮/链接 | 600（截断） |

```sh
node scripts/token-cost-fixtures.mjs 18290 &
```

### 测量

`scripts/token-cost-measure.mjs` 直接调 CLI，逐次记录 `stdout` 字节、紧凑 JSON 字节（`JSON.stringify` 无空格）、wall clock（含 host 往返），每组跑 3 次取中位。安全 profile 限 6 次导航/分钟，脚本识别 `RATE_LIMITED` 的 `retry in N ms` 后等待重试，等待时间不计入耗时。

```sh
TAB_FERRE_OWNER=rd-token-cost-20261214 \
  node scripts/token-cost-measure.mjs --reps 3 --out /tmp/tc-final
```

口径说明：
- **pretty B**：CLI 实际打印的 2 空格缩进 JSON，agent 走 shell 时付的就是这个量。
- **紧凑 B**：MCP 实际返回的 `JSON.stringify` 结果，也是 token 估算基准。
- **token ≈ 紧凑字节 / 4**。快照 JSON 的非 ASCII 只占 1–2%，偏差小；`read` 文本 36% 是非 ASCII，实际 token 约为 `字符数/4` 的 1.5 倍。

## 每动作成本（3 次中位）

| 任务 | 动作 | pretty B | 紧凑 B | ≈token | ms |
| --- | --- | ---: | ---: | ---: | ---: |
| A 表单 | open | 306 | 264 | 66 | 65 |
| A | snapshot（首次） | 26,650 | 19,462 | 4,866 | 214 |
| A | fill ×3（每次） | 118 | 100 | 25 | 404–463 |
| A | snapshot（填完后） | 27,132 | 19,794 | 4,949 | 95 |
| A | click 保存 | 136 | 114 | 29 | 401 |
| A | snapshot（点击后） | 27,305 | 19,917 | 4,979 | 89 |
| A | close | 23 | 17 | 4 | 66 |
| Abatch | run（3 fill + click + snapshot） | 34,165 | 20,561 | 5,140 | 1,572 |
| B 列表 | open | 306 | 264 | 66 | 88 |
| B | snapshot | 146,073 | 112,274 | 28,069 | 250 |
| B | read 整页 | 3,302 | 3,280 | 820* | 62 |
| B | click 标记 | 136 | 114 | 29 | 466 |
| B | snapshot --since | 1,506 | 1,188 | 297 | 106 |
| B | close | 23 | 17 | 4 | 57 |
| Bfull | snapshot（点击后全量） | 146,235 | 112,386 | 28,097 | 121 |
| C 复杂 | snapshot（默认） | 146,141 | 110,944 | 27,736 | 247 |
| C | snapshot --compact | 136,841 | 104,420 | 26,105 | 96 |
| C | snapshot --depth 8 | 146,141 | 110,944 | 27,736 | 78 |
| C | snapshot --depth 3 | 130,065 | 98,508 | 24,627 | 76 |
| C | snapshot --depth 2 | 44,526 | 33,361 | 8,340 | 74 |
| C | snapshot --depth 1 | 13,011 | 9,554 | 2,389 | 74 |
| C | snapshot --interactive | 22,410 | 17,319 | 4,330 | 75 |
| C | snapshot --selector section#sec-0 | 29,767 | 22,690 | 5,673 | 95 |
| C | snapshot --since（点击刷新后） | 693 | 549 | 137 | 123 |
| C | inspect --sections logs,console,errors | 1,485 | 1,012 | 253 | 35 |
| — | safety status（基线） | 496 | 354 | 89 | 35 |

\* `read` 文本 36% 非 ASCII，实际 token 约 1,200，不是 820。

### 任务总成本

| 任务 | 调用数 | pretty B | 紧凑 B | ≈token | ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| A 表单（open→snap→fill×3→snap→click→snap→close） | 9 | 81,906 | 59,868 | 14,967 | 2,223 |
| Abatch（open→run→close） | 3 | 34,506 | 20,854 | 5,213 | 1,747 |
| B 列表（open→snap→read→click→snap --since→close） | 6 | 151,346 | 117,137 | 29,284 | 1,029 |
| Bfull（动作后重拍全量） | 5 | 292,783 | 225,065 | 56,266 | 1,007 |
| C 复杂（10 种快照变体 + inspect） | 14 | 817,840 | 620,794 | 155,198 | 1,666 |

C 行是变体总和，不是真实任务成本；真实使用时只会选其中一种。

### 字节去向

| 字段 | 表单 19,462B | 列表 112,274B | 复杂 110,944B |
| --- | ---: | ---: | ---: |
| `ref` | 32.7% | 44.2% | 42.3% |
| `frame` | 22.8% | 22.5% | 23.8% |
| `name` | 10.6% | 11.4% | 10.0% |
| `disabled` | 9.3% | 9.2% | 9.7% |
| `role` | 9.1% | 8.0% | 8.9% |
| `depth` | 5.7% | 5.6% | 5.9% |
| `options` | 5.9% | — | — |
| 其余（状态字段、`truncated` 等） | ~4% | ~1% | ~0.6% |

字段切片含 JSON 分隔符，合计略超 100%。`ref` + `frame` 稳定在 65–67%。

### 对比实验

**全量 vs `--since`（动作后）**

| 场景 | 紧凑 B | 相对全量 |
| --- | ---: | ---: |
| B 点击后全量 | 112,386 | 100% |
| B 点击后 `--since` | 1,188 | −98.9% |
| C 点击刷新后全量 | 111,092 | 100% |
| C 点击刷新后 `--since` | 549 | −99.5% |

`--since` 的 delta 结构：新增节点 + 删除节点 + 变化节点 + 元信息。C 的 549B 里 meta 约 295B，新增 1 个节点约 120B。

**裁剪参数（C 页面，紧凑字节 / 节点数）**

| 方式 | 紧凑 B | 节点 | 相对默认 | 可用性 |
| --- | ---: | ---: | ---: | --- |
| 默认 | 110,944 | 600（截断） | 100% | 完整 |
| `--compact` | 104,420 | 544 | −5.9% | 丢 text 节点 |
| `--depth 8` | 110,944 | 600 | 0% | 空操作 |
| `--depth 3` | 98,508 | 544 | −11.2% | 保留 240 cell，可读表格 |
| `--depth 2` | 33,361 | 188 | −69.9% | **cell 全丢，表格读不了** |
| `--depth 1` | 9,554 | 62 | −91.4% | 只剩标题/列表项 |
| `--interactive` | 17,319 | 87 | −84.4% | 只有可交互元素 |
| `--selector section#sec-0` | 22,690 | 120 | −79.5% | 只覆盖一个区块 |
| `read`（整页文本） | 3,280 | — | −97.0% | 无 ref，不能操作 |

**`run` 批量 vs 逐个**

| 方式 | 紧凑 B | ms | 往返 |
| --- | ---: | ---: | ---: |
| 逐个（3 fill + click + snapshot） | 20,331 | 1,783 | 5 |
| `run`（同一组动作） | 20,561 | 1,572 | 1 |

`run` 多 1.1% 字节（1% 级别，可忽略），省 11.8% 时间。批量里的 snapshot 比单独 snapshot 多 4 个 text 节点（填入的值 + 状态文字），不是包装开销。

**CLI pretty vs MCP 紧凑**

| 页面 | pretty B | 紧凑 B | 多付 |
| --- | ---: | ---: | ---: |
| 表单 | 26,650 | 19,462 | +37.0% |
| 列表 | 146,073 | 112,274 | +30.1% |
| 复杂 | 146,141 | 110,944 | +31.7% |

**动作后是否必须重拍全量**：不必。ref 在 role + 语义 name 不变时跨快照稳定（`extension/native-page.js:1994`），B 和 Bfull 都用旧 ref 完成了点击；动作后用 `--since` 就能确认变化。只有页面结构大改、或需要新元素 ref 时才需要重拍全量。

## 优化建议（按 省量 / 风险 / 改动面 排序）

| # | 建议 | 预期省 | 风险 | 改动面 |
| --- | --- | ---: | --- | --- |
| 1 | CLI 在 stdout 非 TTY 时输出紧凑 JSON | 全量输出 −30~37%（列表页每次约 −8.6K token） | 低：只影响管道输出，人看终端时仍 pretty | `bin/tab-ferre.js:543`，约 5 行 |
| 2 | 单 frame 时省略 `frame` 字段；`disabled` 只在 true 时写；`depth` 改为按需 | −30% 左右（frame 22.5% + disabled 9.2% + depth 5.6%） | 中低：消费方需把缺失当默认值，涉及协议兼容 | `extension/native-page.js:1979-1982`；`src/workspace.js:131` 的 delta 比较；MCP/文档同步 |
| 3 | 动作后默认 `--since`（保留 `--full` 逃生口），或在 MCP 描述/CLI 提示里强制引导 | 动作后那一次快照 −99%（112KB → 1KB） | 中：语义从「全量」变「增量」，需 `--full` 与文档 | `src/workspace.js:1100-1106`；`bin/tab-ferre.js` snapshot 选项；`src/mcp.js` 工具描述 |
| 4 | 文档引导：纯读文本用 `read`；大页面先 `--interactive` 或 `--selector`，表格用 `--depth 3` | 大页面 −80~97% | 无代码风险，靠 agent 遵守 | `docs/reference.zh-CN.md`、`README.md`、`src/mcp.js` 工具描述 |
| 5 | ref 改短编码（`document:prefix:sequence` → 每快照短 id 表） | ref 占 42–44%，缩短一半约 −20% | 中高：ref 跨快照稳定性是 click/fill 的根基，需协议版本 | `extension/native-page.js:1994-1996`；`src/workspace.js` delta；`src/client.js` 目标解析 |

补充：#1 和 #3 是「不改协议就能拿到」的两块，合计能让标准任务 A 从 59.9KB 降到约 20KB（−66%）。#2 的 frame 省略对 iframe 多的真实站点收益比本 fixture 更大（本 fixture 只有一个 frame）。

不建议把 `--compact` 当主要杠杆：它只删 text 节点，省 5.9%，还会丢掉页面可见文字。

## 顺带发现（不构成本次测量结论）

1. `list` 保留已关闭会话，随任务推进变大：任务开始时 354B，17 个已关闭会话后 1,752B（+395%）。长时间任务里 `list` 会越来越贵。
2. 安全 profile 限 6 次导航/分钟，连续开页会 `RATE_LIMITED`（错误里带 `retry in N ms`）。自动化脚本需要按这个值退避，否则会把限流等待算进耗时。
3. `--depth` 是 AX 树深度，不是 DOM 深度：fixture 的 DOM 嵌套 35 层，AX 树只有 4 层，所以 `--depth 8` 与默认完全一致（字节级相同）。`--depth 2` 会丢 cell，表格读不了；`--depth 3` 是表格页可用的最小值。
4. `--compact` 在 600 节点页只省 5.9%，且只删 `role=text`；`--interactive`（−84%）和 `--selector`（−80%）才是大页面上的有效裁剪。
5. `run` 的收益在往返和延迟，不在字节：+1.1% 字节、−11.8% 时间、5→1 次往返。
6. 未复现 type/fill 的 `DEBUGGER_DETACHED`：3 轮 × 3 次 fill，未触发会话翻 human。
7. 本工作区没有 `node_modules`，`npm test` 因 `Cannot find package 'jsonc-parser'` 无法运行（`test/agent-clients.test.js`）。本次只新增独立脚本，未改产品代码；测试基线需在装好依赖的工作区补跑。

## 局限

- token 用字节/4 近似。快照 JSON 非 ASCII 仅 1–2%，偏差小；`read` 文本 36% 非 ASCII，实际 token 更高。
- 只测 Chromium + 本地静态页，单 frame。真实站点 DOM 更大、iframe 更多，`frame` 字段和截断上限的影响会更大。
- 单机单 owner，3 次取中位；同一页面的字节数完全确定（3 次一致），耗时受 host 调度影响有 ±15% 波动。
- 未测 `keep-live`、`screenshot`、`extract`、`pdf` 的产物成本；本次范围是 snapshot/fill/click/read/run。

## 复现

```sh
# 1. fixture
node scripts/token-cost-fixtures.mjs 18290 &

# 2. 全量测量（A / Abatch / B / Bfull / C 五组，各 3 次）
TAB_FERRE_OWNER=rd-token-cost-20261214 \
  node scripts/token-cost-measure.mjs --reps 3 --out /tmp/tc-final

# 3. 单点复核：复杂页快照变体
S=$(node bin/tab-ferre.js open http://127.0.0.1:18290/complex "probe" --new-round | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
node bin/tab-ferre.js snapshot $S --compact
node bin/tab-ferre.js snapshot $S --depth 3
node bin/tab-ferre.js snapshot $S --interactive
node bin/tab-ferre.js snapshot $S --selector 'section#sec-0'
node bin/tab-ferre.js close $S
```

原始逐次记录（115 次调用，含每次的 `stdoutBytes`/`minifiedBytes`/`elapsedMs`）保存在测量机的 `/tmp/tc-final/records.json`，未提交进仓库（约 2MB）。
