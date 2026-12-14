# dialog 进 core 档 · 研发报告

- 任务：`task_c957dd6bef79`（regap 审计唯一 P0：MCP `core` 档不含 `dialog`）
- 分支：`fix/dialog-core`（base `main`）
- 工作区：`/Users/lvhao/orca/workspaces/tab-ferre/fix-dialog-core`
- 代码提交 head：`740c75c4e8eb519c76035a7c5b9127496074bf2b`（本报告另起一个 `docs(reports)` 提交，故最终 `git rev-parse HEAD` 会比它多一个只改本文件的提交）
- PR：https://github.com/lvhao/tab-ferre/pull/38
- 状态：已 push；`git status --porcelain` 为空；**不合并**，合并由测试验证后执行

## 改动摘要

| 文件 | 改动 |
| --- | --- |
| `src/mcp.js` | `coreNames` 加入 `dialog`；core 44 → 45 个工具，17,500 → 17,796 bytes；`full` 仍 58 个、21,992 bytes 不变；注释更新为「dialog 是 core 的逃生口」 |
| `test/mcp.test.js` | core 数量断言 44 → 45；断言 core 含 `tab_ferre_dialog`；新增 core 档 accept/dismiss 用例；core 字节预算 17,500 → 18,000（新增 ~250 bytes，注释说明） |
| `docs/reference.md` | core 工具清单补 `tab_ferre_dialog` |
| `docs/reference.zh-CN.md` | 同上（中文） |
| `skill/GUIDE.md` | core 工具清单补 `tab_ferre_dialog` |

未做：`core,tabs` 组合档位（任务标注可选，超出本 PR 范围）；未改 `full` 档、协议、动作语义。

## AC → 测试映射

| AC | 验收点 | 测试 / 证据 | 结果 |
| --- | --- | --- | --- |
| AC-1 | core 工具列表包含 `dialog` | `test/mcp.test.js` › `the core profile keeps help and is a strict subset of full`（长度 45 + `tab_ferre_dialog`） | pass |
| AC-2 | core 档下 dialog accept/dismiss 可达 host | `test/mcp.test.js` › `the core profile can accept and dismiss a dialog without the full profile`（断言 `calls` 精确为 `{action:'dialog', session:id, args:{action}}`） | pass |
| AC-3 | core 数量/字节断言同步 | `test/mcp.test.js` › `AC-4.1 the tool list meets the full and core byte budgets`（core ≤ 18,000，实际 17,796） | pass |
| AC-4 | 文档 core 清单同步（双语） | `docs/reference.md`、`docs/reference.zh-CN.md`、`skill/GUIDE.md` 均列出 `tab_ferre_dialog` | pass |
| AC-5 | Node 24 / 26 `npm test` 全绿 + `check-package` | 见验证证据 | pass |
| AC-6（可选） | 真机 core MCP 会话遇到 confirm 不卡死 | 本地 fixture，accept/dismiss 均读回页面状态 | pass |

新增用例做过「撤掉修复看它变红」检查：临时从 `coreNames` 移除 `dialog`，AC-1/AC-2 两个用例失败（9 pass / 2 fail）；恢复后 11 pass。

## 验证证据

基线（改动前；本工作区初始无 `node_modules`，先 `npm ci`）：
- Node 24.23.0：`npm test` → **766 pass / 0 fail**，31,033 ms
- Node 26.3.0：`npm test` → **766 pass / 0 fail**，30,887 ms
- `npm run check-package` → `Package contents OK (74 files)`

改动后：
- Node 24.23.0：`npm test` → **767 pass / 0 fail**，30,798 ms
- Node 26.3.0：`npm test` → **767 pass / 0 fail**，30,869 ms
- `npm run check-package` → `Package contents OK (74 files)`
- `git diff --check` → 干净

真机（TabFerre 0.3.0 在线；owner `rd-dialog-core-20261214`，只用本地 HTTP fixture，未碰其他 owner/高敏感站）：

```
core tools: 45, dialog listed
ask: dialog accepted -> accepted
ask2: dialog dismissed -> dismissed
e2e ok
```

`click` 先返回 `SETTLE_TIMEOUT`（dialog 阻塞 settle、`dispatched:true`），故 fixture 用 `settle:false` 点击后再 `dialog status/accept|dismiss`，与 core 客户端的真实恢复路径一致；结束后 `close`，owner 下无残留标签。

## 风险与回滚

- 风险：core 工具列表增加 ~296 bytes（17,796 / 18,000）；核心客户端上下文略增。`full` 档与其余工具行为不变。
- 回滚：`git revert` 本 PR；或单独把 `dialog` 从 `coreNames` 移除并把预算与文档恢复。无数据迁移、无协议变更。
- 发布：本 PR 不触发发布；`prepublishOnly` 仍会跑 `npm test && npm run check-package`。
