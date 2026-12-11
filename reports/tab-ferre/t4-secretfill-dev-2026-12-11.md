# T4 受控敏感字段填充（secret_fill）· 研发报告

- 分支：`feat/t4-secretfill`
- 基线：`origin/main` = 5b7dd5a（T7c 已合并）
- 日期：2026-12-11
- 角色：RD
- QA 轮次：第 1 轮返工完成

## 改动摘要

新增 `tab_ferre_secret_fill {session, ref, grantId, submit?}`：宿主校验 grant 与标签页 origin、签发一次性 `fillToken`，扩展只对顶层 `INPUT[type=password]` 走 `secret_guard` + 原生输入；secret 不进入返回值、错误、日志、审计或归档。`secret_fill` 禁止出现在 `run`/`for_each` 步骤；旧 `set setting:"credentials"` 保留但标 deprecated 并审计。

## QA 第 1 轮修复

1. **token 过期重放（`extension/managed-tabs.js:1282-1288`）**：先查 `#fillTokens` 再判 `entry.expiresAt`，过期 token 先删除并抛 `AUTH_TOKEN_EXPIRED`（403），不再落入「未知 token = 新 token」分支；过期清理移到判定之后，只清理其他条目。
2. **readOnly 假成功（`extension/native-page.js:395-417`、`1874-1888`）**：`secret_guard` 与新增的 `secret_clear` 都拒绝 `readOnly`/`disabled`（`SENSITIVE_FIELD_BLOCKED`，400）；填充前用原型 setter 清空，填充后通过 `secret_guard` 只读回 `value.length`，与 secret 长度不一致即抛 `ACTION_FAILED`，不写成功审计。
3. **rebase**：`feat/t4-secretfill` 已 rebase 到 `origin/main` 5b7dd5a；`git diff origin/main` 只含 T4 文件，`download` 工具面未改动。

## 改动文件

| 文件 | 改动 |
| :-- | :-- |
| `src/actions.js` | `secret_fill` schema、描述、`skillExcluded`；压缩工具列表描述以守住字节预算 |
| `src/workspace.js` | `secretFill()` 全链路：resolve → origin 校验 → token → 单次 bridge 调用 → 审计 → 清洗返回；`perform` 禁止重试；`set credentials` 废弃审计 |
| `src/host.js` | 创建并注入 auth store（保留 T7c 的 `home` 参数） |
| `src/errors.js` | `AUTH_ORIGIN_MISMATCH`(403)、`AUTH_FRAME_UNSUPPORTED`(400)、`AUTH_TOKEN_EXPIRED`(403)、`SENSITIVE_FIELD_BLOCKED`(400) |
| `src/redact.js` | `redactSecretFill()` 清除 `value/password/secret=` 赋值 |
| `src/native-bridge.js` | 透传并脱敏 `details` |
| `src/mcp.js` | core 工具集加入 `secret_fill`；精简 run/workflow 列表描述 |
| `src/batch.js` | `run`/`for_each` 拒绝 `secret_fill`（`INVALID_ARGS`） |
| `extension/errors.js` | 同名错误码与 readOnly 消息映射 |
| `extension/connection.js` | 错误回包透传 `details` |
| `extension/managed-tabs.js` | 30s 一次性 token 表（session 绑定、先判过期再清理、重放拒绝），`secret_fill` 走 `#withInput` |
| `extension/native-page.js` | `secret_guard`（密码框、连接性、readOnly/disabled、返回长度）、`secret_clear`、`secretFill()`（顶层帧、origin、原生输入、长度回读、可选 Enter、challenge） |
| `docs/reference.md`、`docs/reference.zh-CN.md` | 新增「Sensitive field fill」/「敏感字段填充」小节；补 readOnly 与长度回读说明 |
| `test/secret-fill.test.js` | 宿主层 10 条 |
| `test/secret-fill-extension.test.js` | 扩展层 8 条（含过期重放、readOnly、长度不匹配） |
| `test/batch.test.js` | `secret_fill` 在 run/for_each 中被拒绝 |
| `test/mcp.test.js`、`test/auth-tool.test.js` | 工具/参数计数更新（55 / core 41 / inputs 40） |

## AC → 测试映射

| AC | 测试 | 结果 |
| :-- | :-- | :-- |
| B1 同源有效 grant 返回 filled，页面拿到 secret，结果/日志无 secret | `a same-origin grant fills the password field once and returns no secret`；`secretFill types into a top-frame password field and reports submitted` | pass |
| B2 跨 origin grant → `AUTH_ORIGIN_MISMATCH`(403)，页面不动 | `a grant for another origin is refused before anything reaches the page` | pass |
| B3 过期 → `AUTH_GRANT_EXPIRED`；不存在 → `AUTH_GRANT_MISSING`；不输入 | `an expired grant is refused and audited`；`an unknown grant id is refused without touching the page` | pass |
| B4 token 一次性，重放 → `AUTH_TOKEN_EXPIRED`，不二次输入 | `a one-time fill token cannot be replayed through the tab interface`；`a fill token replayed after its TTL is refused, not treated as new`；`a fill without a token is refused before the page is touched`；`every fill carries a distinct one-time token` | pass |
| B5 iframe 密码框 → `AUTH_FRAME_UNSUPPORTED`，不注入 | `a password field inside a child frame is handed off instead of filled` | pass |
| B6 失败不自动重试；`STALE_REF`；session 仍可用 | `a failing fill is not retried and the session stays usable`；`secretFill refuses a detached password input with a stale-ref error` | pass |
| B7 返回/错误/details/inspect/审计无明文 | `extra extension fields never widen the public result`；`the redactor masks value, password and secret assignments`；`a same-origin grant ...`（审计断言） | pass |
| 只读字段拒绝、不得假成功 | `secretFill refuses a read-only password field without typing`；`secretFill fails when the field does not keep the typed characters` | pass |
| 并发：同 session 串行 | `two concurrent fills on one session are serialized by the busy gate` | pass |
| 非密码框拒绝 | `secretFill refuses a non-password element even when the ref is live` | pass |
| run/for_each 禁用 | `secret_fill cannot be hidden inside run or for_each steps` | pass |
| challenge 透出 | `a token bucket reply surfaces the challenge tier without the secret` | pass |

## 验证

- `npm test` → **696 passed / 0 failed**（`origin/main` 基线 678，本分支 +18）
- `npm run check-package` → `Package contents OK (73 files)`
- `git diff --check` → 无输出
- 工具列表字节：full 21340 / limit 21500，core 16642 / limit 17500
- `git diff --stat origin/main` → 20 个文件，仅 T4 相关；无 `download` 文件改动

泄露面扫描（结果/错误/details/审计）：

```sh
node --test test/secret-fill.test.js test/secret-fill-extension.test.js
node -e '
  const fs=require("fs");
  const lines=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean);
  console.log(lines.every(l=>!l.includes(process.env.SECRET_WATCH)), lines.length);
' "$TAB_FERRE_HOME/auth/audit.jsonl"
```

测试内已用 `JSON.stringify(result)`、`JSON.stringify(auditLines)` 和错误消息断言 secret 不出现；审计行只含 `op/origin/grantId/usernameHash/result/reason`。

## 已知限制

- iframe 内密码框不支持，直接 `AUTH_FRAME_UNSUPPORTED`，按老板决定走 `handoff`。
- 旧 `credentials` 路径保留 deprecated（老板决定），仅加审计标记，v1 不做导出/导入。
- 扩展侧 token 表只在单进程内生效；宿主进程被杀后 token 自然失效。
- 读回校验比较的是 `value.length`；页面若在 input 事件里同步改写值（如去空格）会按失败返回，这是有意保守。
- 未新增 `downloads` 相关改动。
- 按老板要求未开 PR，仅 push 分支。
