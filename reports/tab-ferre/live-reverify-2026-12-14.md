# 第二段复验：T3/T4 回归 + tier2 恢复链路 + detach 修复 + 部署一致性

## 1. 结论

**可交付。** PR #39、#40 门禁全绿并已合入 main（`14a8d14`），Node 24/26 测试 772 全过，`check-package` 通过，两处修复都做了「退回旧代码变红」确认。
真机复验（部署 build `744e29bab1ac4d0a`，源码 = `origin/main@14a8d14`）全部通过：tier2 挑战返回 `restoreAvailable:true` → `handoff` 拿 token（+600s）→ `handoff_restore` 回 agent → 离开挑战页后动作恢复正常；真实登录表单（`name=username/password`）首次输入触发 `DEBUGGER_DETACHED / target_closed` 后**不再翻 human**，随后 12 次 type/fill 全过；普通文本框 12 次 type/fill 全过；human 模式下 `close` 可用。
T3/T4 回归与上一轮一致，无新增阻塞项；密钥零泄漏（`~/.tab-ferre` 全文无命中）。

## 2. 轮次与验证对象

- 轮次：第 1 轮（第二段复验；任务书未给 N/3，按首轮处理）
- 验证对象：`origin/main` = `14a8d14ec95c4490404bc864d4f8a4925fe56460`
  - PR #39 `fix/tier2-restore-token` head `148ecdd` → squash `0abda1e`
  - PR #40 `fix/detach-human-flip` head `b8caada` → squash `14a8d14`
- 部署物：`~/.tab-ferre/runtime`（host）+ `~/.tab-ferre/chrome-extension`（unpacked），build `744e29bab1ac4d0a`
- 验证工作区：`/Users/lvhao/orca/workspaces/tab-ferre/test-qa-merge`（HEAD = main，验证期间只读，无改动）

## 3. AC 逐条结果

两份 PR 正文未附架构 `AC-n`，以下按任务书验收项编号（T-1…T-9）。

| 编号 | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| T-1 | PR #39 门禁：Node 24/26 测试 + check-package | 通过 | 767 pass ×2，check-package OK |
| T-2 | PR #39 反向确认：退回旧代码测试变红 | 通过 | `src/workspace.js` 回退后 `challenge.test.js` 9 pass / 1 fail |
| T-3 | PR #40 门禁：Node 24/26 测试 + check-package | 通过 | 770 pass ×2，check-package OK |
| T-4 | PR #40 反向确认：退回旧代码测试变红 | 通过 | `managed-tabs.js` 回退 3 fail；`workspace.js`+`workspace-many.js` 回退 3 fail |
| T-5 | T3 secret_fill 回归 | 通过 | `filled:true`，页面 echo `pw-len=26 pw-sum=1919` 与 grant 值一致；readonly → `SENSITIVE_FIELD_BLOCKED`；跨域 iframe → `AUTH_FRAME_UNSUPPORTED` |
| T-6 | T4 login/login_result 回归 | 通过 | 表单识别 `confidence 0.95`；提交 `requestSubmit`；`login_result` = success，signals `password_field_gone/url_changed/form_gone`；无密码页 `LOGIN_FORM_NOT_FOUND`；双表单 `LOGIN_FORM_AMBIGUOUS`；伪造 snapshot → `STALE_REF` |
| T-7 | tier2 恢复链路 | 通过 | `CHALLENGE` details `{tier:2,kinds:["slider"],restoreAvailable:true,paused:true}`；`handoff` 返回 `restoreToken` + `restoreExpiresAt`（+600s）；`handoff_restore` → `{mode:"agent",requiresSnapshot:true}`；随后 `navigate` 成功、`read` 正常；兄弟会话不受影响 |
| T-8 | 连续 type/fill ≥10 次不翻 human | 通过 | 真实登录表单 12 次全过、mode 恒为 agent；普通文本框 12 次全过、无 detach |
| T-9 | human 模式下 close 可用 | 通过 | `handoff` → mode human → `close` 返回 `{mode:"closed"}`，无 `HUMAN_CONTROL` |
| T-10 | 部署物 = origin/main | 通过 | setup 从 main 工作区执行；runtime 72 个交付文件与 main 逐字节一致；扩展除 manifest 注入 `key` 外一致；doctor 全过 |

## 4. 五类路径证据

### 4.1 正常路径

- 登录：`login` 返回 `snapshotId` + form refs → `secret_fill(submit:true)` → `login_result` success。
- tier2：挑战 → handoff → restore → navigate → read（见 T-7）。
- 普通输入：`plain-inputonly.html` 12 次 type/fill，`t-len` 正确更新。

### 4.2 失败路径

- `login-ro.html`：`login` → `LOGIN_FORM_NOT_FOUND`；直接对 readonly password ref `secret_fill` → `SENSITIVE_FIELD_BLOCKED`。
- `login-nopass.html` → `LOGIN_FORM_NOT_FOUND`；`login-ambiguous.html` → `LOGIN_FORM_AMBIGUOUS`。
- `login_result` 伪造 snapshotId → `STALE_REF`；`handoff_restore` 错 token → `HANDOFF_STALE`（`reason:"session_mismatch"`，token 绑定会话）。
- 过期 grant → `AUTH_GRANT_EXPIRED`；撤销后 → `AUTH_GRANT_MISSING`。
- `login-cancel.html`：页面取消 submit → `secret_fill` `{filled:true, submitted:false, submit:{code:"SUBMIT_UNCONFIRMED", reason:"the page cancelled the submit event"}}`，`login_result` → `unconfirmed`（`timeout`）。

### 4.3 并发 / 兄弟会话

- tier2 会话进入 human 后，同 owner 另一会话 `read` 正常返回（未被连坐）。
- 多会话同 owner 并存无串扰；本轮未构造同 tab 双 owner 竞争（会话按 owner 隔离）。

### 4.4 清理

- 全部测试会话 `close` 成功，`round-end` `{closed:0,kept:0,failed:0}`，`list` 全部 `closed`。
- 临时 grant 已 `revoke`（`revoked:1`）；为 iframe 起的 18181 静态服务已停止；Chrome 中无残留测试 tab。

### 4.5 安全

- 密钥只以长度/校验和形式记录（26 / 1919），报告与日志不含明文。
- `grep -rl` 全量扫描 `~/.tab-ferre`（含 `sessions/`、`host.log`、`daemon.log`、`runs/`）无密钥命中。
- restore token 与会话绑定，错配即拒；token 有效期 600s 由服务端校验。
- detach 修复后错误仍返回 `DEBUGGER_DETACHED` + `details.reason`，但模式保持 agent，不借错误静默翻 human。

## 5. 阻塞项

无。

## 6. 非阻塞清单

1. `src/actions.js` login 扫描（readonly 分支）：`login-ro.html` 返回 `LOGIN_FORM_NOT_FOUND`，而 `secret_fill` 对同页 readonly 字段能给出更准确的 `SENSITIVE_FIELD_BLOCKED`。期望：login 报「找到表单但密码字段不可填」或直接给出 blocked 语义。复现：`open login-ro.html` → `login`。仅诊断措辞，不影响安全拦截。
2. `extension/managed-tabs.js` detach 后 ref 失效：首次凭据输入触发 detach 后立即重试同一 ref 得 `STALE_REF`（需重新 snapshot）。期望：错误文案明确「detach 后需重新快照」，或在 `DEBUGGER_DETACHED` 的 details 里带 `requiresSnapshot:true`。复现：真实登录表单首次 `type` 后再 `type` 同一 ref。
3. `src/workspace.js` tier2：restore 后若页面仍停在挑战页，下一次动作会再次 `CHALLENGE` 并 handoff。这是预期（页面未解除），但文档宜写明「restore 只恢复控制权，不解除页面挑战」。复现：`t2-slider.html` → handoff → restore → 立即 `read`。
4. `src/actions.js` login-cancel：submit 被页面取消时由上一轮的 `SETTLE_TIMEOUT` 变为 `SUBMIT_UNCONFIRMED` + 明确 reason（行为更好，仅记录口径变化）。

## 7. 合并与清理

- #39：`gh pr merge --squash` → `0abda1e`，parent1 = `d1250ab`（fetch 到的 origin/main）；合并前 HEAD = `148ecdd`、`git status` 干净、MERGEABLE/CLEAN、CI 绿、0 review。
- #40：squash → `14a8d14`，parent1 = `0abda1e`；合并前 HEAD = `b8caada`，其余门禁同上。
- 合并后 `test/qa-merge` fast-forward 到 `14a8d14`：Node 24 `npm test` 772 pass、`check-package` OK。
- 远端分支 `fix/tier2-restore-token`、`fix/detach-human-flip` 已删除；本地分支与 RD 的工作区未动，留给 RD 清理。
- 部署：`node bin/tab-ferre.js setup --json` 在 main 工作区执行，`state: ready`、`next: []`、extension connected；host pid 55275；`runtime.json` `source` 指向本工作区。
- 部署一致性：runtime 72 个文件与 `origin/main` 逐字节相同；`chrome-extension` 与 main 相同（仅 `manifest.json` 多注入 `key`，392 字符）；`doctor` 全绿。

## 8. 遗留与无法验证项

- 真实第三方站点（含真实滑块/验证码）需老板在场批准后验证；本轮全部使用本地 fixture。
- 「人在页面 dock 手动交还」与 Chrome 密码管理器弹窗的真实 UI 未覆盖（无 GUI 操作），仅验证了协议层 handoff/restore。
- 未验证真实网络下的 detach 频率（本轮为本地 fixture，Chrome 版本一致）。
- 第二段仅做复验，不代替研发修；非阻塞项 1–3 建议进 backlog。
