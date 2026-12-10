# tab-ferre 性能优化方案（snapshot 热路径 / 元素动作 / MCP 工具面）

- 仓库：`/Users/lvhao/workspace/tab-ferre`，基线 `origin/main = 1eecf4c`，工作区 `perf/snapshot-hot-path`
- 版本：0.3.0 / protocol 2；基线 `npm test` **521 passed / 0 fail**
- 作者：架构（方案作者）；本文只出方案与验收标准，不含实现
- 核实方式：逐行读 `extension/native-page.js`、`extension/managed-tabs.js`、`src/workspace.js`、`src/mcp.js`、`src/actions.js`，并用 node 直接序列化 `toolList()` 实测字节数（未改仓库）

---

## 0. 结论先行

| 提案 | 裁决 | 范围 |
|---|---|---|
| 1a 帧树缓存 | **做，但去掉 1s TTL，改为事件驱动 + 失败置脏** | 帧发现从每次 snapshot 一次降为「document 变化 / 帧事件 / 帧 AX 失败」时才做 |
| 1b delta 下移扩展 | **不做**（理由见 §2.5 / §3 表 #5） | 只保留 host 端 delta，另加一条 pin 现状的 AC |
| 1c selector Map 索引 | **做，但只建 selector 作用域索引**，不预索引全树 | `scopeTree(nodes, startId)` 纯函数 + 20k 节点基准 |
| 2 远端对象缓存 | **做，缓存放 NativePage（不放 ManagedTabs）+ objectGroup + 重解析一次** | 首次动作 3 次 CDP（entry+resolve+call），稳态命中 2 次 |
| 3 MCP 工具面 | **做描述拆分 + wire schema 精简；预算改为 full ≤21.5KB / core ≤17.5KB** | 12KB/9KB 在算术上不可达（见 §2.4 / §3 表 #10），`help` 工具新增，52 个工具 |

基线实测（`JSON.stringify(toolList(profile)).length`）：

| profile | 工具数 | 总字节 | 其中描述 | 其中 schema |
|---|---|---|---|---|
| full | 51 | 28,594 | 8,200 | 17,258 |
| core | 38 | 23,302 | 7,086 | 13,857 |

本次方案落地后的目标：full ≈ **21.1KB（−26%）**、core ≈ **16.9KB（−28%）**；不是 12/9KB。

---

## 1. 能力盘点（从代码实际面枚举）

### 1.1 snapshot 调用链（逐跳，带行号）

`ManagedTabs` 动作分发 → `NativePage.snapshot(identity, publish = true, options)`（`extension/native-page.js:1249`）。

1. `const { publish: shouldPublish, options } = normalizeSnapshotArgs(publish, options)`（:1222；`normalizeSnapshotArgs` 在 :185，把 `find()` 的 `snapshot(identity, {includeAll:true})` 当成 publish=true）。
2. `await this.#prepare(identity, true)`（:1223）——**`refreshFrames = true`，所以每次 snapshot 都强制重新发现帧**。
3. `#prepare`（:989-999）：
   ```js
   const changed = this.#document !== identity.document;
   if (!changed && !refreshFrames) return;
   if (changed) { this.#refs.clear(); this.#document = undefined; this.#selectedFrame = undefined; }
   await this.#discoverFrames(identity);
   this.#document = identity.document;
   ```
4. `#discoverFrames`（:936-988）每次固定成本：
   - `Page.getFrameTree` ×1（:937）
   - `Accessibility.enable` ×1（:955）
   - 每个子帧 `DOM.getFrameOwner` ×1（:961）；子帧上下文失效时 `Page.createIsolatedWorld` ×1（:969）
   - 末尾 `#verify(identity)` ×1（:981），即一次 `Runtime.evaluate`（文档身份校验）
5. `#guardChallenge`（:1240 附近）：`Runtime.evaluate` + `Runtime.callFunctionOn` + `Runtime.releaseObject` = 3 次。
6. 每帧一次 `Accessibility.getFullAXTree`（:1255 附近循环），一个 `frames=top` 的普通页面因此至少 **7 次 CDP**（getFrameTree 1 + enable 1 + verify 1 + guard 3 + getFullAXTree 1）；缓存命中后为 **5 次**（去掉前两者）。
7. `#discoverFrames` 同时缓存 `#topUrl`（:986）与每帧 `{context, url, origin, ownerBackend, loaderId}`；`#topUrl` 被 snapshot 输出的 `url`（:1443）和 `frame_main` 的 `saved()`（:1666）使用。
8. 节点裁剪在扩展内完成（:1300-1381）；`--since` 的 delta **不在扩展**：`src/workspace.js:691-697` 只生成 `snapshotId` 并把全量 `nodes` 交给 `snapshotDelta`（`src/workspace.js:125-157`）。
9. selector 分支在 `#prepare` 之后对**全量** `nodes` 做 `topTree.find(item => item.nodeId === root)`，while 循环逐层向上（:1294-1321），每层一次线性扫描 → 12,000 节点链（深度≈12,000）约 1.4×10⁸ 次比较。

### 1.2 元素动作调用链

`#entry(session, ref, scope)`（:88-111）每次动作都重新发 `Accessibility.getPartialAXTree`，并用 `role/name` 与已发布 ref 校验（防 stale 引用）。

`#callElement(entry, action, args)`（:1000-1020）**每次**：
`DOM.resolveNode` → `Runtime.callFunctionOn` → `Runtime.releaseObject` = 3 次 CDP；失败时 throw `'Unable to perform the action'`。

各公开动作的 CDP 次数（一次成功调用，未命中任何缓存）：

| 动作 | entry | 解析/调用/释放 | 指针 | 合计 |
|---|---|---|---|---|
| fill（默认 `humanize:false`）/ select | 1 | 1/1/1 | — | **4** |
| type（默认 humanize） | 1 | `#typeText`：guard + focus + inspect，各 1/1/1 | 每字符 `Input.dispatchKeyEvent` ×2 | **不固定**（≈9 + 2C） |
| click / dblclick | 1 | 2 组（`safe` + `#framePoint`，各 1/1/1） | `Input.dispatchMouseEvent` ×3 | **10** |
| drag | 2（source/target） | `#callDrag` 内 2 resolve / 1 call / 2 release | ×3 | **10** |

`for_each` 10 项 × fill ≈ 40 次；× click ≈ 100 次。提案里「4 次/动作」只对 **fill/select** 成立：`type` 默认走 `#typeText`（`extension/native-page.js:1740-1762`）的 guard/focus/inspect + 逐键事件，click 是 10 次。

### 1.3 MCP 工具面

- `tool(name, description, properties)`（`src/mcp.js:18-20`）→ `schema()`（`src/actions.js:212-219`）同步生成 wire schema 与本地校验 schema，**两者是同一个对象**。
- `actionTools = Object.entries(inputs).map(...)`（38 个，:41），加上 13 个手写工具（`open`/`round_end`/`list`/`inspect`/`safety`/`run`/`read_many`/`close_many`/`open_many`/`workflow`/`workflow_status`/`skills`/`run_skill`）= 51。
- `toolList(profile)`（:75-77）只做过滤；`core` 38 个（`coreNames` :68-74）。
- 请求处理：`validateSchema(target.inputSchema, args)`（:124）→ `validateAction`（对 action 再校验一次）→ `invoke`。
- `descriptions`（`src/actions.js:160+`）只有 38 个 action 有；手写工具的长描述在 `src/mcp.js`：`open` 671、`run` 861、`workflow` 1145、`open_many` 546、`extract` 438（actions）、`snapshot` 334（actions）。
- `instructions` 1,387 字符（:78-79），与 `open`/`run`/`snapshot` 描述存在重复表述。
- 描述总量 8,200 字节，仅占 28.6KB 的 29%；**schema 17,258 字节才是大头**。

### 1.4 测试与 bench 基础设施能支撑什么

| 设施 | 事实 | 能支撑的断言 |
|---|---|---|
| `test/cdp-fixture.js` | `state.calls` 记录每个 `{method, args}`；`Runtime.releaseObject` 自动应答（:134）；`DOM.getFrameOwner`（:164）、`DOM.resolveNode`（:168）；`getFullAXTree`/`getPartialAXTree` 由 fixture 的 live document 实时生成；`Runtime.callFunctionOn` 支持函数源码解析 | **CDP 调用计数与序列断言**（帧缓存、对象缓存的全部核心 AC） |
| `test/chrome-fixture.js` | `onEvent.fire(tabId, method, params)` 可注入任意调试事件 | 帧事件置脏、事件不串 tab |
| `test/native-page.test.js` | 已覆盖 ref 稳定（:49）、document 变化/元素移除（:78）、snapshot 混合文档（:94）、click 遮挡与 release（:160）、fill 隔离世界（:236） | 回归矩阵主力 |
| `test/snapshot-links.test.js` | :264「plain snapshot 六次调用」断言在**同一 fixture 的第二次 snapshot** 上（:288 `assert.equal(f.cdp.calls.length, 6)`） | 帧缓存落地后此数必然变 4，**T1 必须同步改**，否则 T1 自己红 |
| `scripts/bench.js` | 走 **fake bridge** 发 JSON 行，不产生 CDP | 只能测 host 端开销（delta、序列化），**无法验证 CDP 降幅**；提案里「bench 证明往返下降」只能用 fixture 计数替代 |
| `test/workspace.test.js` | 可注入 extension client（`push`/`take`），能模拟 `snapshotId` 序列 | delta 载荷字节数、`--since` 命中率 |

结论：**能验证的东西都在 fixture 计数里，不在 bench 里**。方案里的 AC 全部按「CDP 方法计数 + 输出结构」写，不写时延阈值（CI 机器无 Chrome，时延不可复现）。

### 1.5 与交接方提案不符 / 提案漏掉的地方

| # | 提案说法 | 代码事实 | 影响 |
|---|---|---|---|
| 1 | 帧缓存后「第二次 snapshot 不再出现 getFrameTree」 | 成立的前提是 document 未变且没有帧事件；**帧事件当前根本到不了 `NativePage`**——`managed-tabs.js:112-135` 的 `onEvent` 只转发 `Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Page.javascriptDialogOpening` / `Network.requestWillBeSent` | 必须补事件接线，否则缓存永远不会失效 |
| 2 | 「+1s TTL」 | TTL 与验收「同 document 第二次不再 getFrameTree」冲突：间隔 >1s 的第二次 snapshot 会重新发现 | 改成事件驱动 + 失败置脏，不设 TTL（§2.1） |
| 3 | 「每动作 4 次 CDP」 | fill/select 4；type 默认 humanize（guard/focus/inspect + 逐键事件）；click/dblclick 10；drag 11（§1.2） | 收益按 click 加权更大；提案的 120 往返只对 fill 成立 |
| 4 | 预算 full ≤12KB / core ≤9KB | 把 8,200 字节描述**全部置空**后仍有 20,334 字节（schema 17,258 + 名称/JSON 结构）；只删描述只能省 1.2KB | 12/9KB 不可达，预算必须重定（§2.4），否则 AC 天生不可能通过 |
| 5 | 「整棵树仍要 stringify → native → parse」 | 正确，但漏了另一层：`session.ax` 必须保留全量，因为 `inspect` 的 `sections:['ax']` 直接返回 `redactUrlField(session.ax)`（`src/workspace.js:547-556`） | delta 下移扩展并不能省掉全量传输（§2.5） |
| 6 | 未提 SPA URL | `#topUrl` 只在 `#discoverFrames` 里刷新；`pushState` 不触发 `Page.frameNavigated` | 帧缓存会让 snapshot 的 `url` 字段长期陈旧 → 必须接 `Page.navigatedWithinDocument` |
| 7 | 「bench cards 阶段降 25%」 | bench 是 fake bridge，没有 CDP | 该验收改为 fixture 计数（AC-3.x） |
| 8 | `#prepare(identity, true)` | 正确（:1223）；但 `#verify` 是在 `#discoverFrames` 内部调用的（:981），缓存命中路径必须自己补一次 | 见 §2.1 伪代码 |
| 9 | `Accessibility.enable` 在每次发现里 | 正确（:955） | 缓存命中后自然消失，无需单独处理 |

---

## 2. 方案

### 2.1 第 1a 项：帧树缓存（事件驱动，无 TTL）

**改动**
- `NativePage` 新增：
  - `#framesDirty = true`（构造时）；
  - `invalidateFrames()`：`this.#framesDirty = true`；
  - `syncDocumentUrl(frameId, url)`：仅当 `frameId === this.#topFrame` 时 `this.#topUrl = safeUrl(url)`。
- `#prepare(identity)`（参数表不变，去掉 `refreshFrames` 的语义）：
  ```js
  const changed = this.#document !== identity.document;
  if (changed) { this.#refs.clear(); await this.#releaseObjects(); this.#document = undefined; this.#selectedFrame = undefined; }
  else if (!this.#framesDirty) { await this.#verify(identity); return; }   // 快路径：只验文档身份
  await this.#discoverFrames(identity);   // 成功末尾置 #framesDirty = false
  this.#document = identity.document;
  ```
  `snapshot()` 改为 `#prepare(identity)`；`act()`/`find()` 本来就是 `#prepare(identity)`。**没有 `ensureFrames` 参数**：只要 `#document` 已设置，`#frames` 必然存在（`#discoverFrames` 成功才写 `#document`）。
- `#discoverFrames` 末尾 `this.#framesDirty = false`；`getFullAXTree` 对某帧抛错时保留该帧的 `error` 并把 `#framesDirty = true`（下一次重试一次发现，仍失败则继续 `frameUnavailable`，不阻塞其它帧）。
- `ManagedTabs.onEvent`（`extension/managed-tabs.js:112-135`）在现有 4 类事件旁新增：
  ```js
  case 'Page.frameAttached':
  case 'Page.frameDetached':
  case 'Page.frameNavigated': entry.page?.invalidateFrames(); break;
  case 'Page.navigatedWithinDocument': entry.page?.syncDocumentUrl(params.frameId, params.url); break;
  ```
  只在 `const entry = sessions.get(params.tabId)` 命中时调用（与现有事件一致）。
- `navigate` / `reload` / `back` / `forward` 在 `act()` 完成后调用 `entry.page?.invalidateFrames()`（`back/forward/reload` 也会触发 `frameNavigated`，这里是冗余保险，成本 0）。

**为什么不做 TTL**
- 1s TTL 与 AC-1.1 直接冲突（人/agent 的两次 snapshot 间隔普遍 >1s）。
- TTL 也救不了「事件漏报但 1s 内又 snapshot」的情况；它带来的只是「有时刷新、有时不刷新」的不可预测语义。
- 事件权威性有保证：每个 tab 只允许一个 debugger 客户端（Chrome 限制），`chrome.debugger.onEvent` 在 attach 期间投递全部 Page 事件；attach 丢失时 `entry.page` 本身被重建，缓存随之消失。

**失败模式（可复现事实，不是「存在风险」）**
- 漏 `frameAttached`：新 iframe 的节点在 snapshot 中缺失，父文档里的 iframe AX 节点仍在；下一次导航/事件自愈。**不会误点**：新帧没有 ref。
- 漏 `frameNavigated`：旧帧的 `executionContextId` 已销毁 → 动作在 `DOM.resolveNode` 阶段抛 `Cannot find context with specified id`，是**失败**不是错点。
- 漏 `frameDetached`：节点残留 + 动作失败（同上）；下一次 `#discoverFrames` 会丢弃该帧。
- 结论：漏报的后果是「缺节点/动作失败」，不是「点错元素」，因此可以不加 TTL。

**被否备选**
- A. 不做（现状）：iframe 页面每次 snapshot 多 2+2N 次 CDP；`for_each` 里每次动作都走 `#entry`，没有 snapshot 时不受影响，所以收益集中在「连续 snapshot/inspect」。
- B. 只加 TTL：见上。
- C. 把帧发现下移到 content script：拿不到 `ownerBackendId` 与隔离世界，`#framePoint` 的坐标换算会失效。

### 2.2 第 1c 项：selector 作用域索引

- 新增导出纯函数 `scopeTree(nodes, startId)`（`extension/native-page.js` 内 module-level，测试可直接 import）：
  1. 先建 `Map<nodeId, index>` 一次；
  2. 从 `startId` 沿 `parentId` 回走得到祖先链；
  3. 再扫一遍把「祖先在链上」的节点按原顺序收集，`depth` 按链上偏移重算；
  4. 输出结构与现在的 `selected` 完全一致（`nodeId/frame/role/name/value/depth/ref` 等保持不变）。
- `snapshot()` 只有 `options.selector` 才调用它；不预索引、不改变 `includeAll` 路径。
- 为什么不是「snapshot 时顺手建全树索引」：普通 snapshot 不需要，建索引是 O(n) 额外分配；selector 是少数路径，按需 O(n) 更好。

### 2.3 第 2 项：远端对象缓存

**为什么缓存放 `NativePage` 而不是 `ManagedTabs`**
`ManagedTabs` 的 `NativePage` 只在 `open`/`attach` 时创建，tab 关闭即销毁；放这里生命周期天然跟着 tab。放 `ManagedTabs` 则需要额外的 tab→object 清理表。

**结构**
```js
#objects = new Map();          // ref -> { objectId, context, document }
#objectGroup = `tab-ferre-${this.#prefix}`;   // #prefix 已是 randomUUID（:918）
static MAX_OBJECTS = 1024;
```

**`#callElement(entry, action, args)`**
1. `let cached = entry.ref ? this.#objects.get(entry.ref) : undefined`；
   `cached` 仅当 `cached.context === entry.context && cached.document === this.#document` 时有效。
2. 无有效缓存 → `DOM.resolveNode({ backendNodeId, executionContextId, objectGroup })`；`object.objectId` 为空 → 抛 `'Stale or disabled ref; take a fresh snapshot'`；有值则写入 Map。
3. `Runtime.callFunctionOn`；捕获到 `Could not find object` 时：删除该 ref、**重解析一次**、重试一次；再失败原样抛出（不循环）。
4. **不再**在 `finally` 里 `Runtime.releaseObject`（这是稳态 4→2 的关键；首次动作 3 次：entry+resolve+call）。
5. `entry.ref` 为空（`#framePoint` 里的 frame owner 合成 entry，:1055-1057）→ 不走缓存。

**释放**
- `#releaseObjects()`：`try { await send('Runtime.releaseObjectGroup', { objectGroup }) } catch {}`；`#objects.clear()`。
- 触发点：**只有两个**——document 变化（`#prepare` 的 `changed` 分支）与 `#objects.size > MAX_OBJECTS`（先 `releaseObjectGroup` 再 clear）。**不做 publish 时按 ref 清理**：逐个 `Runtime.releaseObject` 会在动态页面上每次 publish 产生几百次 CDP，把收益抵消掉；group 释放已经能回收全部对象，Map 只当「ref→objectId」缓存。
- `#callDrag` **不改**：它自己 `DOM.resolveNode` source/target（不经过 `#callElement`），本来就有 `finally` 双释放；不接入 `#objects`，所以缓存/释放语义不交叉。
- 为什么是 1024：`snapshot()` 的节点上限是 600（现有 `limit` 逻辑），典型页面 ref 数 <1024；超限一次性清空只多一次 `resolveNode`/动作，不改变语义。

**为什么重试一次**
`Could not find object` 的唯一常见原因是「元素被框架重渲染但 ref 语义仍有效（同一 role/name/位置）」；解析一次即可恢复。重试两次以上只会把真实失败拖成双倍 CDP，且 `#entry` 的 role/name 校验已经把「元素被换成另一个」挡在外面。

**被否备选**
- A. 每次动作都解析（现状）：4 次/动作。
- B. 缓存挂在 `#refs` 条目上：`publish` 会整体替换 `#refs`，缓存随之丢，且 `#entry` 是每次新建。
- C. 用 `DOM.getDocument` + `Runtime.evaluate` 按选择器重找：多一次全量 DOM 序列化，且对 Shadow DOM/ifrAME 不稳。
- D. 不释放、不设上限：CDP remote object 泄漏，DevTools 会持续持有。

### 2.4 第 3 项：MCP 工具面

**描述拆分**
- `src/actions.js`：`descriptions[name]` 只保留**摘要**（≤300 字符；`open/run/workflow/extract/snapshot` 五个例外 ≤800）；新增 `details[name]`（完整说明，含选项、示例、边界）。
- `src/mcp.js` 的 `open/run/workflow/...` 手写描述同规则拆分：列表只发摘要，`details` 进 help。
- `instructions` 从 1,387 压到 ≤1,000 字符：删掉与 `open`/`run` 描述逐字重复的 round 命名规则，只留「顺序：open(new_round) → 工作 → round_end」和风险站点一句。

**wire schema 精简（真正的省字节处）**
- `tool()` 产出两个 schema：
  - `inputSchema`（完整，仅用于 `validateSchema`）；
  - `listSchema = wireSchema(inputSchema)`：保留 `type/enum/items/properties/required`，丢弃 `minLength/maxLength/minimum/maximum/minItems/maxItems/additionalProperties`。
- `toolList()` 返回 `{ name, description, inputSchema: listSchema }`；请求处理用 `allTools.find(...).inputSchema` 做完整校验。
- 为什么安全：`validateSchema` 仍在本地用完整 schema 跑，越界/未知参数照旧报 `Invalid quality` / `Unexpected arguments`（AC-4.4 专门验）；客户端拿到的 schema 只影响模型怎么生成参数，不影响最终裁决。
- 回滚开关：`TAB_FERRE_MCP_FULL_SCHEMA=1` 时 `toolList()` 返回完整 schema（字节数回到 ~24KB，工具集合不变）。

**`tab_ferre_help`**
- 新工具（第 52 个），**放在列表第一位**（某些客户端会截断工具列表，help 必须在被截断前可见）。
- 入参：`{ tool?: string }`（可选，无 session）。
- 行为：
  - 无参 → `{ tools: [{name, summary}] }`（含 help 自身；不返回 instructions，避免重复）；
  - `{tool}` → `{ name, summary, details, inputSchema }`（**完整** schema，一次拿到参数说明）；
  - 未知工具 → `isError: true`，`{ code: 'unknown_tool', message }`。
- **不经过 `invoke`**：不触发 `ensureLease`/heartbeat，不需要 host 在线（在 handler 里 `if (action === 'help') return ...`，位置在 `invoke` 之前）。
- 兼容性：MCP 协议本身没有工具数量上限；OpenAI 函数调用上限 128，当前 52 远低于；Anthropic 无上限。风险只在「客户端自己截断」，用「help 排第一」缓解（§9 待拍板项）。

**预算（实测推导，见 §0）**
- 目标：full ≤ **21,500** 字节，core ≤ **17,500** 字节；实测预计 21.1K / 16.9K（含 help）。
- 为什么不是 12/9KB：schema 下限 20.4KB（删光描述），要再降到 12KB 只能砍工具数或换成「通用 dispatcher」，两者都会伤成功率（§2.4 / §3 表 #10）。
- 为什么还要留 ~400 字节余量：预算测试的意义是「加工具前必须有人重新算账」，不是「永不增长」。新增一个普通工具约 250–450 字节，会立刻触发讨论。

### 2.5 明确不做：delta 下移扩展

提案 1b 的具体理由（每条都能在代码里指出位置）：

1. **全量仍然要传**：`session.ax` 被 `inspect` 的 `sections:['ax']` 直接使用（`src/workspace.js:547-556`），所以每次 snapshot 的整棵树都必须进 host 内存的 session。`ax` 只是不落盘（`src/archive.js:12-18` 的 `volatile` 列表），省的是磁盘写入，不是 extension→native→host 的传输。delta 下移只能省「host→MCP 客户端」那一段，而 MCP 层现在就是 `JSON.stringify(result)`，已经拿到的是 delta。
2. **扩展要新增常驻状态**：扩展内算 delta 必须记住上一次发布的 `{document, snapshotId, nodes}`，而 `#refs` 在 publish 时被整体替换（:1231-1240）；新增一份与上次发布等大的 nodes 数组，等于把 tab 常驻内存翻倍。
3. **parity 负担**：host 的 `snapshotDelta`（`src/workspace.js:125-157`）已有按 `ref`/`~frame|depth|role|name` 的键、`added/removed/changed` 三集合与 `compactNode` 语义；搬进扩展就要维护「扩展版」和「host 版」两份实现，还有跨帧红标（`test/snapshot-links.test.js:71`）要两边一致。
4. **收益不确定**：目前 MCP 的 snapshot 回包就是 host 的 `--since` 结果；真正传给模型的是 MCP 的 `JSON.stringify(result)`，delta 已经生效。提案里「字节数 < 全量 20%」这条现状就满足（无变化时 `nodes` 为空），所以 1b 没有可验证的增量收益。

结论：本轮只加 **AC-1.9** 把现状钉住（无变化时 delta 不含 `nodes`、字节 < 全量 20%），不下移。

---

## 3. 歧义裁决表

| # | 歧义 | 选项 A | 选项 B | 裁决 | 理由 | 被否选项的后果 |
|---|---|---|---|---|---|---|
| 1 | 帧缓存失效：TTL 还是事件 | 1s TTL | 事件 + 失败置脏 | **B** | TTL 与「第二次 snapshot 不再发现」互斥；事件在 attach 期间可靠 | 用 A：间隔 >1s 的连续 snapshot 仍然全量发现，AC-1.1 无法通过 |
| 2 | `snapshot()` 是否继续传 `refreshFrames=true` | 保持 true（强制刷新） | 改为按需 | **B** | `true` 会让缓存永远失效 | 用 A：本项优化等于没做 |
| 3 | `#topUrl` 在 SPA 下陈旧 | 接受（等下次导航） | 接 `Page.navigatedWithinDocument` | **B** | snapshot 的 `url` 是 agent 判断「当前在哪」的依据，陈旧会误导后续动作 | 用 A：pushState 后 snapshot 一直返回旧 URL，直到整页导航 |
| 4 | 帧 AX 失败是否置脏 | 否（保持 frameUnavailable） | 是（下次重试一次） | **B** | 一次性加载失败会在下一次 snapshot 自愈；持续失败仍是 frameUnavailable | 用 A：慢帧永远缺失，直到导航 |
| 5 | `--since` 的 delta 放哪 | 扩展算 delta | host 算（现状） | **host** | 扩展算需要跨 snapshot 记住上次发布的树（+几百 KB 常驻），而 host 的 `snapshotDelta` 已在（:125-157），且「扩展快照只产出事实」是现有边界；整棵树仍要过 native messaging 因为 `session.ax` 被 `inspect` 使用（:547-556） | 用扩展：省不掉全量传输（inspect 仍要全量），却新增一份跨进程状态与 parity 负担 |
| 6 | 对象缓存挂哪 | `ManagedTabs` 的 entry | `NativePage` | **B** | 生命周期天然跟 tab；`#document`/`#prefix` 都在这里 | 用 A：需要维护 tab→object 清理表，close/detach 容易漏 |
| 7 | `#callElement` 失败是否重试 | 直接抛 | `Could not find object` 时重解析一次 | **B** | 常见于框架重渲染，重解析一次即可；role/name 校验保证不是换元素 | 用 A：偶发失败要 agent 重拍快照，`for_each` 中途断 |
| 8 | 释放策略 | 每动作 release | group + 上限 + 文档变更 | **B** | 每个 release 就是被优化掉的那 1 次 CDP | 用 A：4→3，不是 4→2 |
| 9 | selector 索引范围 | 全树预索引 | 仅 selector 作用域按需 | **B** | 普通 snapshot 不该付索引成本 | 用 A：每次 snapshot 多 O(n) 分配，收益只给少数调用 |
| 10 | 预算目标 | 12KB/9KB | 21.5KB/17.5KB | **B** | 12KB 在算术上不可达（§0/§2.4） | 用 A：AC 永远红，或被迫砍工具面 |
| 11 | 描述拆分的粒度 | 机械按句号切 | 人工重写摘要 + details | **B** | 机械切会把「参数语义」切到 details 里，模型看不到 | 用 A：模型不知道 `snapshot` 支持 `selector/since`，成功率下降 |
| 12 | `help` 是否在 core | 否（只 full） | 是 | **B** | core 用户也需要按需细节 | 用 A：core 变成「只有摘要、没有细节」的二等公民 |
| 13 | `help` 是否触发 lease | 是（走 invoke） | 否 | **B** | help 是纯本地元数据，不该要求 host 在线，也不该续 heartbeat | 用 A：离线/无 host 时 help 不可用，且心跳被无意义延长 |
| 14 | 工具数量预算 | 硬上限 51 | 允许 +1（52） | **B** | 客户端无协议上限；help 排第一缓解截断 | 用 A：无法提供按需细节 |
| 15 | drag 是否接入对象缓存 | 否（保持现状 2 次解析） | 是（复用缓存） | **A** | `#callDrag` 自己 `DOM.resolveNode` source/target，并在 `finally` 双释放；不走 `#callElement`，接入要重写释放时序，只省 1 次 resolve | 用 B：`for_each`/drag 的失败路径要重新验证，收益 <1% |

---

## 4. 默认值决策

| 值 | 取值 | 依据 | 上限/超限后果 |
|---|---|---|---|
| `MAX_OBJECTS` | 1024 | snapshot 节点上限 600；典型页面 ref <1024；一次 group 释放可控 | 超过 → 清空 + `releaseObjectGroup`，下一个动作重解析（多 2 次 CDP），语义不变 |
| 对象重试次数 | 1 | 只覆盖「框架重渲染」这一种可恢复原因 | 第 2 次失败即抛原始错误；不进入循环 |
| 帧发现 TTL | 无（0） | 事件在 attach 期间权威；TTL 与 AC 冲突 | 漏事件时退化为「缺节点/动作失败」，见 §2.1 |
| 帧 AX 重试 | 下一次 snapshot 一次 | 一次性加载失败可自愈；持续失败保持 `frameUnavailable` | 连续失败不重试，避免拖慢整轮 |
| full 预算 | 21,500 字节 | 实测落地 21.1K + ~400 余量 | 超 → `test/mcp.test.js` 红，必须重算或裁工具 |
| core 预算 | 17,500 字节 | 实测 16.9K + ~600 余量 | 同上 |
| 普通描述上限 | 300 字符 | 当前只有 `extract/snapshot` 超过 300；300 足够说清「做什么 + 关键参数」 | 超 → 预算测试红 |
| 例外描述上限 | 800 字符（open/run/workflow/extract/snapshot） | 这五个的选项语义不可能压进 300 | 超 → 预算测试红 |
| `instructions` | ≤1,000 字符 | 现 1,387；去重后保留顺序与风险提示 | 超 → 预算测试红 |
| `help` 位置 | 列表第一 | 客户端可能截断工具列表 | — |
| wire schema 开关 | `TAB_FERRE_MCP_FULL_SCHEMA=1` 回滚 | 出现客户端不认精简 schema 时立即回退 | 开启后字节数回到 ~24KB，功能不变 |

---

## 5. 任务拆分与合并顺序

单个工作区串行进场；每个任务独立绿、独立合并。所有行数为「含测试」的预估。

| 顺序 | 任务 | 范围 | 文件 | 预估行 | 依赖 |
|---|---|---|---|---|---|
| 1 | **T4 MCP 工具面** | 描述拆分 + wire schema + help + 预算测试 + instructions 去重 | `src/actions.js`、`src/mcp.js`、`test/actions.test.js`、`test/mcp.test.js` | ~280 | 无（与 T1–T3 零文件重叠，先合可缩短整体时间） |
| 2 | **T1 帧树缓存 + 事件接线** | `#framesDirty`/快路径/`invalidateFrames`/`syncDocumentUrl`/`navigatedWithinDocument`/AX 失败置脏；改 `snapshot-links.test.js` 的 6→4 | `extension/native-page.js`、`extension/managed-tabs.js`、`test/native-page.test.js`、`test/snapshot-cache.test.js`(新)、`test/snapshot-links.test.js` | ~170 | 无 |
| 3 | **T2 selector 作用域索引** | `scopeTree(nodes,startId)` 导出 + snapshot 改用 + 20k 基准 | `extension/native-page.js`、`test/snapshot-selector.test.js`(新) | ~90 | T1（同文件，串行） |
| 4 | **T3 远端对象缓存** | `#objects`/group/`#callElement`/上限清理；fixture 补 `releaseObjectGroup` 与「对象丢失」模拟 | `extension/native-page.js`、`test/cdp-fixture.js`、`test/native-page.test.js`、`test/snapshot-cache.test.js` | ~190 | T1（`#prepare`/`#document` 契约）、T2（同文件，串行） |

合并顺序 = 表中顺序：**T4 → T1 → T2 → T3**。理由：
- T4 只动 `src/` 与测试，零扩展风险，先合可以把「工具面变小」的收益立刻拿到；
- T1/T2/T3 都改 `extension/native-page.js`，必须串行；T1 定下 `#framesDirty`/`#releaseObjects` 的骨架，T3 复用；
- 若未来允许并行：T4 与 T1 可并行（不同文件），T2/T3 必须排队。

每个任务 ≤400 行、单一验收行为；T3 的 fixture 改动单独列出，避免「测试夹具」混进业务 diff。

---

## 6. 跨任务契约（写死后不得擅改，变更需修订本文）

### C1. NativePage 公开面（T1 定，T3 用）

```js
invalidateFrames(): void
syncDocumentUrl(frameId: string, url: string): void   // 仅 top frame 生效
```
- `ManagedTabs.onEvent` 映射：
  - `Page.frameAttached` / `Page.frameDetached` / `Page.frameNavigated` → `entry.page?.invalidateFrames()`
  - `Page.navigatedWithinDocument` → `entry.page?.syncDocumentUrl(params.frameId, text(params.url))`
- 事件只在 `sessions.get(tabId)` 命中时转发；不得跨 tab。

### C2. 缓存结构（T1 建、T3 复用）

```js
#framesDirty: boolean            // 构造 true；#discoverFrames 成功后 false
#objects: Map<string, { objectId: string, context: number, document: string }>
#objectGroup: string             // `tab-ferre-${#prefix}`
MAX_OBJECTS = 1024
#releaseObjects(): Promise<void> // releaseObjectGroup + clear（document 变化 / 超上限）
```

### C3. MCP 工具面（T4）

- `allTools: Array<{name, description, inputSchema /*full*/, listSchema}>`
- `toolList(profile)` 返回 `{name, description, inputSchema: listSchema}`；`TAB_FERRE_MCP_FULL_SCHEMA=1` 时返回 `inputSchema`。
- 请求处理：`const full = allTools.find(i => i.name === name)`；`validateSchema(full.inputSchema, args)`；**不得**用 listSchema 做校验。
- `help` 分支必须在 `ensureLease` 之前返回；`help` 的 `{tool}` 返回 `inputSchema` 用**完整**版。
- `descriptions` 与 `details` 的 key 集合都必须等于 `inputs` 的 key 集合；`details[name]` 必填。

### C4. 不变量

- `snapshot()` 输出结构（`document/snapshotId/url/nodes/...`）不变；`--since` 语义不变（host 端）。
- 所有 ref 仍是「发布后稳定，document 变化即失效」；T3 不改变 ref 生成。
- `for_each` 的 `skip/limit`、`run` 的 `snapshot` 选项不变。

---

## 7. 验收标准（AC）

> 固定编号，研发的映射表与测试报告都按这套编号；不得事后重排。

### 全局

- **AC-0.1** 基线：`npm ci && npm test` 在 `1eecf4c` 上 521 passed / 0 fail（开工前记录）。
- **AC-0.2** 全部任务合并后：`npm test` 0 fail；`npm run bench -- r1` 仍 `ok=true`、`cards=50`、`peakTabs=1`。**不写时延阈值**（CI 无 Chrome，时延不可复现）；host 侧 JSON 字节只由 AC-1.9 的 `workspace.test.js` 断言。

### T1 帧树缓存

- **AC-1.1** 同一 document（**单帧页面**）、第二次 `snapshot()`：CDP 序列中 `Page.getFrameTree`=0、`DOM.getFrameOwner`=0、`Accessibility.enable`=0、`Accessibility.getFullAXTree`=1；与第一次的 `nodes` 逐节点相等（ref 不变）。
- **AC-1.2** 双 iframe（同源 + 跨源）：第一次 `Page.createIsolatedWorld`=2、`DOM.getFrameOwner`=2；第二次两者均为 0；两次 `nodes` 的 `frame`/`ref` 一致。
- **AC-1.3** `Page.frameAttached` / `frameDetached` / `frameNavigated` 任一注入后，下一次 `snapshot()` 恰好 1 次 `Page.getFrameTree`，且输出反映新增/移除的 frame；`frames=top` 语义不变。
- **AC-1.4** 另一个 tab 的帧事件不置脏：当前 tab 第二次 snapshot 仍 0 次 `Page.getFrameTree`。
- **AC-1.5** `reload`/`back`/`forward`/document 变化后：下一次 snapshot 重新发现帧（`Page.getFrameTree`≥1），旧 ref 动作抛 `Stale or disabled ref; take a fresh snapshot`。
- **AC-1.6** `pushState`（`Page.navigatedWithinDocument`）后：下一次 snapshot 的 `url` 为新 URL，且 `Page.getFrameTree`=0。
- **AC-1.7** 子帧 `getFullAXTree` 抛错：该帧 `frameUnavailable`，其它帧节点完整，且下一次 snapshot 重试该帧一次（`getFrameTree`≥1）。
- **AC-1.8** `frames=top`：不请求子帧 AX（`getFullAXTree` 只对 top），缓存命中与否都不改变该语义。
- **AC-1.9** delta 现状被钉住：同一 document、600 节点、无变化时，第二次 `snapshot(..., {since:snapshotId})` 的回包含 `added:[]/removed:[]/changed:[]`、**不含 `nodes`**，JSON 字节数 < 全量回包的 20%（host 端 `snapshotDelta` 行为不变）。

### T2 selector 索引

- **AC-2.1** 固定 fixture + `selector`：输出节点集合、顺序、`depth`、`selectedFrame` 与基线（当前 main）逐字节一致。
- **AC-2.2** 纯函数 `scopeTree(nodes, startId)`：在 20,000 节点链上结果与朴素实现相等；耗时 < 朴素实现的 1/5（比值断言，绝对阈值不进 CI）。
- **AC-2.3** selector 未命中 / 选中节点不在 AX 树：错误文案与现状一致（`No element matches selector` / `Selected element is not exposed in the accessibility tree`）。

### T3 对象缓存

- **AC-3.1** 同一 ref 连续两次 `fill`（fixture 非高风险站点，`fill` 默认 `humanize:false`）：第二次 `DOM.resolveNode`=0、`Runtime.releaseObject`=0、`Runtime.callFunctionOn`=1、`Accessibility.getPartialAXTree`=1（首次 3 → 命中 2）。
- **AC-3.2** 首次动作：`DOM.resolveNode`=1；document 变化后首个动作前恰好 1 次 `Runtime.releaseObjectGroup`，且 Map 清空（用第二次动作的 `resolveNode`=1 证明）。
- **AC-3.3** 元素被移除后动作：`getPartialAXTree` 为空 → `Stale or disabled ref; take a fresh snapshot`，`callFunctionOn`=0。
- **AC-3.4** 模拟对象丢失（fixture 对首个 `callFunctionOn` 返回 `Could not find object with given id`）：恰好重解析 1 次并成功；连续两次丢失时抛原始错误，总 `callFunctionOn`=2。
- **AC-3.5** `for_each` 10 项 `fill`：`DOM.resolveNode`=1、`callFunctionOn`=10、`releaseObject`=0。
- **AC-3.6** `click` 命中缓存：`resolveNode`=1、`callFunctionOn`=2、`releaseObject`=0、`Input.dispatchMouseEvent`=3，且 `#verify` 通过（与现状相同的成功路径）。
- **AC-3.7** `drag` 不受影响：`resolveNode`=2、`callFunctionOn`=1、`releaseObject`=2，`releaseObjectGroup` 不额外触发（证明缓存只作用于 `#callElement`）。
- **AC-3.8** 缓存上限：注入 `MAX_OBJECTS=256` + 300 个 ref：第 257 个动作前恰好 1 次 `releaseObjectGroup`，随后动作成功且 `resolveNode`=1。

### T4 MCP 工具面

- **AC-4.1** 预算：`JSON.stringify(toolList('full')).length ≤ 21_500`，`toolList('core') ≤ 17_500`（断言消息打印实际值）。
- **AC-4.2** 描述：非例外工具 `description.length ≤ 300`；例外仅 `open/extract/snapshot/run/workflow` 且 ≤800；`details` 覆盖全部工具且 `details[name].length ≥ description.length`。
- **AC-4.3** `help`：无参返回 52 个 `{name, summary}`（含 help 自身）；`{tool:'tab_ferre_snapshot'}` 返回 `details` + **完整** `inputSchema`（含 `maxLength` 等被 wire 精简掉的字段）；未知工具 `isError:true` + `code:'unknown_tool'`；调用 help 期间 0 次 `invoke`/heartbeat（stub client 计数）。
- **AC-4.4** schema 精简不放松本地校验：`screenshot quality=0` → `/Invalid quality/`；`wait condition='invalid'` → `/Invalid condition/`；`wait {condition:'time',value:'10',extra:true}` → `/Unexpected arguments/`；缺 `session` → 报错。
- **AC-4.5** 每个工具可调用：对 51 个 host/action 工具逐个用最小合法参数（stub client）调用，全部到达 `invoke` 且 action 名正确，无 schema/解析错误；`help` 单独断言「不经过 invoke」；未知工具返回 `Unknown tool`。
- **AC-4.6** 目录同步：`descriptions`/`details`/`inputs` 三者 key 集合相等；`test/actions.test.js` 的现有断言改为读 `details`。
- **AC-4.7** `instructions.length ≤ 1_000`，且 `open` 描述里的 round 命名长句在 instructions 中不再逐字出现（`indexOf` 断言）。
- **AC-4.8** 回滚开关：`TAB_FERRE_MCP_FULL_SCHEMA=1` 时 `toolList('full')` 字节数 > 默认值，工具名集合与默认完全一致。

---

## 8. 测试矩阵（五类路径）

> 所有断言用 `node --test`；fixture 计数断言都基于 `f.cdp.calls`。没有 Chrome 的 CI 只跑这些；真实 Chrome 手测另列。

| 类别 | 条目 | AC | 验证方式（文件 / 断言） |
|---|---|---|---|
| 正常 | 同 document 连续两次 snapshot 命中缓存 | AC-1.1 | `test/snapshot-cache.test.js`：`calls.filter(m=>m==='Page.getFrameTree').length===1`，两次 `nodes` deepEqual |
| 正常 | 双 iframe 第二次零发现 | AC-1.2 | 同上，`createIsolatedWorld`/`getFrameOwner` 计数 |
| 正常 | selector 结果不变 | AC-2.1 | `test/snapshot-selector.test.js`：与固定 golden 数组 deepEqual |
| 正常 | 连续 fill 命中对象缓存 | AC-3.1 | `test/native-page.test.js`：`resolveNode`/`callFunctionOn`/`releaseObject` 计数 |
| 正常 | help 无参/带参 | AC-4.3 | `test/mcp.test.js`：直接调 handler，断言 JSON 结构与 `invoke` 计数 |
| 边界 | 20,000 节点链的 selector 定位 | AC-2.2 | `test/snapshot-selector.test.js`：同结果 + 时间比 <1/5（用 `performance.now()` 相对比） |
| 边界 | 300 ref > `MAX_OBJECTS=256` | AC-3.8 | `test/snapshot-cache.test.js`：注入上限，断言 1 次 `releaseObjectGroup` |
| 边界 | 空 selector 命中 / 选中节点不在树 | AC-2.3 | `test/snapshot-selector.test.js`：`assert.throws(/No element matches selector/)` |
| 边界 | 预算刚好卡线 | AC-4.1 | `test/mcp.test.js`：打印实际字节数并 `assert.ok(<= budget)` |
| 失败异常 | 子帧 AX 抛错 | AC-1.7 | `test/snapshot-cache.test.js`：fixture 对指定 frame 的 `getFullAXTree` 抛错；断言 `frameUnavailable` + 其它帧完整 + 下次重试 |
| 失败异常 | 元素被移除 | AC-3.3 | `test/native-page.test.js`：先 snapshot 再 remove 元素，动作抛 stale；`callFunctionOn===0` |
| 失败异常 | 远端对象丢失 | AC-3.4 | `test/cdp-fixture.js` 新增「首个 callFunctionOn 返回 `Could not find object with given id`」开关；断言重试一次 |
| 失败异常 | 未知工具 / 非法参数 | AC-4.4/4.5 | `test/mcp.test.js`：`isError` + 文案 |
| 并发时序 | 两个 tab 的帧事件互不串扰 | AC-1.4 | `test/chrome-fixture.js` `onEvent.fire(otherTab,...)`；当前 tab 计数不变 |
| 并发时序 | document 变化与动作交错 | AC-1.5 | `test/native-page.test.js`：旧 ref 动作 → stale；新 document 后 `getFrameTree`≥1 |
| 并发时序 | 动作中途 document 变化（`#verify` 失败） | AC-1.5/AC-3.2 | 现有 `navigation during a snapshot rejects the mixed document`（:94）保留并加 `releaseObjectGroup` 断言 |
| 并发时序 | for_each 内 10 项连续动作 | AC-3.5 | `test/native-page.test.js`：`resolveNode===1`、`callFunctionOn===10` |
| 回归 | 521 基线全绿 | AC-0.1 | `npm test` |
| 回归 | snapshot-links 的 6 次调用改 4 次 | AC-1.1 | `test/snapshot-links.test.js:288` 由 6 改 4（T1 内改，改因写进 commit body） |
| 回归 | ref 稳定 / 混合文档 / 遮挡 / fill 隔离世界 | AC-1.5 | 现有 `test/native-page.test.js` 49/78/94/160/236 全保留 |
| 回归 | delta 语义不变（含跨帧红标） | AC-1.x | 现有 `test/snapshot-links.test.js:71` + `test/workspace.test.js` delta 用例 |
| 回归 | R1 bench 不退化 | AC-0.2 | `npm run bench -- r1`，对比 `cards=50` 与 JSON 字节数 |
| 回归 | 工具面缩小后模型仍能调用 | AC-4.5/4.3 | stub client 逐工具调用；真实 Chrome 手测 6 项见 §9.3 |

---

## 9. 风险、回滚与待拍板

### 9.1 风险与回滚边界（失败即停）

| 风险 | 可复现事实 | 停/回滚边界 |
|---|---|---|
| 帧事件漏报 | 漏 `frameAttached` → 新 iframe 节点缺失；漏 `frameDetached` → 残留节点 + 动作 `Cannot find context`；**不会错点**（context 已销毁） | 若 QA 复现「残留节点上的动作**成功**作用到另一个元素」→ 整项 T1 回滚（单 revert，不做部分保留） |
| `#topUrl` 陈旧 | pushState 不触发 `frameNavigated` | AC-1.6 红 → T1 回滚，或降级为「每次 snapshot 额外 `Runtime.evaluate('location.href')`」（+1 CDP，仍比 getFrameTree 便宜） |
| 对象缓存 stale 语义 | 元素被框架重渲染 → `Could not find object`；已移除 → `getPartialAXTree` 空 | AC-3.3/3.4 红 → T3 回滚；不允许「关掉 role/name 校验换命中率」 |
| group 释放误伤 | 两次动作并发（同一 tab 不可能并发，`act()` 串行） | 若出现「另一个 ref 的 objectId 被释放」→ 去掉 `#releaseObjects` 的 document-change 触发，改为只靠 `MAX_OBJECTS`；再红则 T3 回滚 |
| 预算把功能挤掉 | 21.5KB 上限会拒绝新工具 | 超限时**不**自动放宽；在 PR 里说明新增工具的字节来源（砍哪个描述/合并哪个工具） |
| MCP 客户端不认 help / 截断列表 | 协议无上限；客户端行为未知 | help 放第一；若某客户端在 `tools/list` 后缓存且不刷新 → 不影响（help 本来就在初始列表）。若客户端拒绝 52 个工具（未观测到）→ 用 `TAB_FERRE_MCP_PROFILE=core` 降级，help 仍在 core |
| 精简 schema 导致模型漏参数 | 只删长度/范围约束，`enum`/`required` 保留 | 若手测发现模型漏传 `session` 或枚举值非法率上升 → `TAB_FERRE_MCP_FULL_SCHEMA=1` 回滚，不改代码 |

### 9.2 明确不做

- 不做 delta 下移扩展（§2.5 / §3 表 #5）。
- 不做「通用 dispatcher 工具」替代 51 个工具：模型失去参数 schema，成功率不可控。
- 不改 `#entry` 的 role/name 校验（它是 stale ref 的唯一防线）。
- 不动 `bench` 脚本去伪造 CDP 计数。

### 9.3 第 3 项 eval 降级（必须写清）

**降级理由**：仓库没有任务级 eval 基础设施（无 `eval/`、无真实 Chrome CI、bench 是 fake bridge）；「20 个真实任务成功率」在本仓库不可自动化、不可复现，写进 AC 只会变成人工口头验收。

**降级后的验收**（AC-4.x 已覆盖前三条）：
1. 预算断言 + 现有 521 测试 + 新增 `mcp.test.js` 结构断言（自动）；
2. `stub client` 逐工具调用，证明 52 个工具都能到达 `invoke`（自动）；
3. **抽样手测 6 项**（一次，记录在本任务的验证报告里，不进 CI）：
   - 打开 example.com → snapshot → click 链接；
   - 表单 fill + type + select；
   - `extract` 列表 10 条；
   - `run` + `for_each` 一页结果；
   - 双 iframe 页面 snapshot + frame 动作；
   - `help` 查 `snapshot` 后用 `selector/since` 参数。
   每项记录「成功/失败 + 失败时模型是否因摘要信息不足而漏参数」。

### 9.4 待拍板（问题 / 选项 / 建议）

| 问题 | 选项 | 建议 |
|---|---|---|
| 工具面只做「描述+schema 精简」（−26%）还是同时把默认 profile 换成 24 工具精简面（−55%）？ | A. 保留 51 工具，只省字节；B. 默认 24 工具，full 用 env 开启 | **A**：B 会砍掉 workflow/batch，`for_each` 之外的批量场景要用户改配置，收益不抵风险 |
| 帧缓存是否保留 1s TTL 作为漏事件兜底？ | A. 保留；B. 不要，靠事件 + 失败置脏 | **B**：TTL 与 AC-1.1 冲突；漏事件的后果是缺节点/动作失败，不是错点 |
| `--since` 的 delta 是否本轮下移扩展？ | A. 下移；B. 保持 host | **B**：省不掉全量（inspect 需要 `session.ax`），却新增跨进程状态与 parity 负担；本轮先拿帧缓存与对象缓存的确定性收益 |
| `tab_ferre_help` 是否接受「第 52 个工具」？ | A. 接受；B. 不加，改为把 details 塞进 README | **A**：README 不在模型上下文里；help 是唯一按需取细节的通道，且不触发 lease |

---

## 10. 工作量与收益预估

| 任务 | 行数 | 确定性收益 | 可验证性 |
|---|---|---|---|
| T4 | ~280 | full −26%、core −28%（字节） | 预算测试，100% 可自动验证 |
| T1 | ~170 | iframe 页面每次 snapshot −(2+2N) 次 CDP；普通页 −2 次 | fixture 计数，100% |
| T2 | ~90 | selector 定位从 O(n²) 降到 O(n)（20k 链从 ~4×10⁸ 次比较降到 2 次线性扫描 ≈4×10⁴） | 纯函数基准，100% |
| T3 | ~190 | fill 4→2、click 10→7（命中后）；type 每字段省 2 次 resolve + 3 次 release；drag 不变（10） | fixture 计数，100% |

合计 ~730 行（含测试），四个可独立合并的 PR。

---

## 附：本文引用的代码位置

- `extension/native-page.js:88-111`（`#entry`）、`:185`（`normalizeSnapshotArgs`）、`:936-988`（`#discoverFrames`）、`:989-999`（`#prepare`）、`:1000-1020`（`#callElement`）、`:1021-1047`（`#callDrag`）、`:1049-1062`（`#framePoint`）、`:1200-1247`（`snapshot`，`:1223` 调 `#prepare(identity,true)`）、`:1294-1321`（selector while）、`:1443`（`url`）、`:1666`（`frame_main`）、`:1712`（`act`）。
- `extension/managed-tabs.js:112-135`（`onEvent` 只转发 4 类事件）。
- `src/workspace.js:48`（`compactNode`）、`:125-157`（`snapshotDelta`）、`:547-556`（`inspect` 的 `ax`）、`:691-697`（snapshotId + host delta）。
- `src/mcp.js:6`（import `descriptions`）、`:18-20`（`tool`）、`:41`（`actionTools`）、`:68-74`（`coreNames`）、`:75-77`（`toolList`）、`:78-79`（`instructions` 1,387 字符）、`:124`（`validateSchema(target.inputSchema)`）。
- `src/actions.js:160+`（`descriptions`）、`:212-219`（`schema`）。
- `test/snapshot-links.test.js:264-290`（第二次 snapshot 的 6 次调用断言在 `:288`）。
- `test/native-page.test.js:49/78/94/160/236`（ref 稳定、document 变化、混合文档、click 释放、fill 隔离世界）。
- `test/cdp-fixture.js:134`（`releaseObject` 自动应答）、`:164`（`getFrameOwner`）、`:168`（`resolveNode`）、`state.calls`。
