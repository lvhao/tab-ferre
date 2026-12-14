# 修复真机验收两处阻塞（tier2 restore token / detach 翻 human）

- 任务：`task_9ed49039f03c`，dispatch `ctx_8e7178cef5bc`
- 仓库：`/Users/lvhao/orca/workspaces/tab-ferre/fix-live-blockers`（fork `lvhao/tab-ferre`，base `main` = `eb80ea8`）
- 日期：2026-12-14
- 结论：两处阻塞都已修复并各自独立成 PR；单测 Node 24/26 双绿、`check-package` 绿、红测试可复现、真机 after 证据齐。未合并（合并由测试执行）。

## 交付物

| 阻塞 | 分支 | PR | 代码 head SHA（不含本报告提交） |
| --- | --- | --- | --- |
| ① tier2 挑战不铸 restore token | `fix/tier2-restore-token` | https://github.com/lvhao/tab-ferre/pull/39 | `ecabb0a0102a61f39f2e90bb598773299fb84bfd` |
| ② detach 静默翻 human（+ human 模式允许 close） | `fix/detach-human-flip` | https://github.com/lvhao/tab-ferre/pull/40 | `b8caada48a1e0a27802f11bedbbc678406488f72` |

两个分支都已 push；本报告提交在 `fix/tier2-restore-token` 之上，该分支最终 head 以 `git rev-parse HEAD` 为准（PR #39 会显示）。工作区 `git status --porcelain` 为空。

## 阻塞①：tier2 挑战自动 handoff 不铸 restore token

**根因**：`extension/managed-tabs.js:322-328` 的 `#handoffChallenge` 先在扩展侧把会话翻 human，再返回 `CHALLENGE`；这条 control 事件先于 host 的 `stopAfterChallenge`（`src/workspace.js:487`）落地，host 看到 mode 已是 `human` 就跳过 bridge handoff 与 `issueRestore`，token 从未铸造。随后显式 `handoff` 命中 human 早退，只回 `{mode:'human'}`。

**修法（时序）**：选「host 事后补铸」——停机门从 `['agent','opening']` 放宽到 `['agent','opening','human']`，bridge handoff 对已在 human 的标签幂等并返回 token 要绑定的 tab id。不动扩展侧时序，因此扩展与 host 的先后顺序两种都不影响结果，也不需要新协议。备选「扩展等 host 铸好再翻」要引入跨端确认，未采用。

**AC 对照**（全部 pass，测试名见 PR #39 描述）：

1. `restoreAvailable:true` + `handoff` 返回 token/600 秒/绑 session-tab-origin-snapshot → `a tier-2 challenge mints the restore token when the extension hands off first`
2. `handoff_restore` 成功、mode 回 agent → 同上
3. tier2 只暂停、不 stop-all、不关兄弟、不写冷却 → `a tier-2 challenge pauses only the challenged session and closes no sibling tab` + 新用例断言 `safety.stopped(owner) === false`
4. 非挑战 handoff/restore 不变、tier3 仍 `HANDOFF_STALE{reason:'blocked'}` → 原有 tier-1/tier-3/普通 handoff 用例；真机非挑战 handoff 仍返回带 token 的 human
5. 单测覆盖「扩展先翻 human」竞态 → fake bridge 新增 `beforeCall` 钩子，在 `snapshot` 调用前注入 `mode:'human'` 事件

**真机 before/after**（Chrome + 真扩展，owner `rd-fix-verify-20261214`，fixture `/tmp/rd-fix-fixtures/a/t2-slider-auto.html`，10 秒后自动清除挑战标记以模拟人工解除）：

- before（测试报告 `reports/tab-ferre/live-verify-t3-t6-2026-12-14.md`，head `26e42a7`）：`CHALLENGE{details.tier:2}` 无 `restoreAvailable`；`handoff` 只回 `{mode:'human'}`；`handoff_restore` 不可用。
- after：
  - `snapshot` → `{"code":"CHALLENGE","details":{"tier":2,"kinds":["slider"],"tabId":490896998,"mode":"human","restoreAvailable":true,"reason":"challenge","paused":true}}`
  - `handoff` → `{"mode":"human","restoreToken":"…","restoreExpiresAt":"2026-12-14T08:25:49.272Z"}`（detectedAt 08:15:49 → 正好 +600 s）
  - 标记消失后 `handoff-restore` → `{"mode":"agent","tabId":490896998,"requiresSnapshot":true}`；随后 `navigate` 0.399 s、`snapshot` 0.065 s 成功
  - 双标签轮次中挑战一个：兄弟标签 `read` 仍 `readyState complete`，`safety status` = `{"ok":true}`

## 阻塞②：type/fill 触发 DEBUGGER_DETACHED 后静默翻 human

**根因**：`extension/managed-tabs.js:181-188` 的 `onDetach` 对任何 detach 且 `entry.attached` 为真时无条件 `attached=false; page=undefined; mode='human'`，丢掉 `reason`。

**实测 detach reason：`target_closed`**（`inspect` 日志 `{"action":"debugger_detached","outcome":"target_closed"}`，与 `type` `failed` 同毫秒）。排除：不是另一调试客户端（会 `replaced_with_devtools`）、不是人工接管（会 `canceled_by_user`）、不是 service worker 重启（连接未断、无 `reconnected`）；标签未关、文档未重建（detach 前后 page.js 的 `document` epoch 相同，标签仍可 `read`）。

**诱因**（同服务同 owner，每次新会话，看第一次输入后的 `inspect`）：

| fixture | 输入框 | 第一次 type |
| --- | --- | --- |
| `a/plain.html` | `<input id="t" type="text" placeholder="plain input">` + contenteditable | 不 detach |
| `a/plain-inputonly.html` | 同上，去掉 contenteditable | 不 detach |
| `a/plain-user.html` | 同上，加 `name="username" autocomplete="username"` | `target_closed` |
| `a/probe-autocomplete-username.html` | 只有 `autocomplete="username"` | `target_closed` |
| `a/probe-autocomplete-off.html` | `name="username" autocomplete="off"` | `target_closed` |
| `a/login.html` | 邮箱 + 密码表单 | `target_closed` |

结论：Chrome 在「首次向它认定为凭据字段（`name`/`autocomplete` 为 username/password）的输入框输入」时换掉 debuggee 目标并报 `target_closed`，页面与脚本存活；普通文本框、contenteditable 从不触发；每个 attachment 只发生一次，重新 attach 后同一字段连续输入 10 次不再 detach。

**修法**：`onDetach` 只记 `attached=false`、`page=undefined`、`detached={reason,at}` 并 notify host 记日志，mode 不变；下一次动作自动 re-attach 并清掉 `detached`；动作恰在 detach 中失败时包成 `DEBUGGER_DETACHED` 并挂 `details.reason`（保留 `dispatched`）；host 的 `bridgeEvent` 先处理 `event.debugger.detached` 记日志再 return，不改 mode。旧 ref 随 `NativePage` 重建失效，重新快照即恢复（与既有 ref 生命周期一致，文档已写明）。附带：host 与扩展两层都放开 human 模式下的 `close`。

**AC 对照**（全部 pass，测试名见 PR #40 描述）：AC-1 `an external debugger detach keeps the session with the agent`；AC-2 `an action that loses the debugger mid-flight reports the reason and keeps the session` + `a debugger detach is recorded without handing the session to the person`；AC-3 真机 10/10；附带 close → `a human-held tab can still be closed` / `a human-held session can still be closed for cleanup` / `close_many can close a human-held tab when keep-human is off`。

**真机 before/after**：

- before（测试报告 head `26e42a7`）：第 2~3 次 type/fill 起 `DEBUGGER_DETACHED`，随后静默变 human，`close` 被 `HUMAN_CONTROL` 拦。
- after（`http://127.0.0.1:18280/a/login.html`）：
  - 首次 type → `[DEBUGGER_DETACHED] Debugger is not attached to the tab with id: 490897048.` + `{"code":"DEBUGGER_DETACHED","details":{"reason":"target_closed"}}`，`inspect` → `mode=agent`（不翻 human）
  - 随后 10 次连续输入（5 `type` + 5 `fill`）全部 `ok`，每次 `inspect` 均 `mode=agent`，结束仍 `agent`
  - 功能确认：`get value` → `user10@example.com`

## 验证数字

| 分支 | 命令 | 结果 |
| --- | --- | --- |
| fix/tier2-restore-token | `npm test`（Node 24.23.0） | 767 tests / 767 pass / 0 fail |
| fix/tier2-restore-token | `npm test`（Node 26.3.0） | 767 tests / 767 pass / 0 fail |
| fix/tier2-restore-token | `npm run check-package` | Package contents OK (74 files) |
| fix/detach-human-flip | `npm test`（Node 24.23.0） | 770 tests / 770 pass / 0 fail |
| fix/detach-human-flip | `npm test`（Node 26.3.0） | 770 tests / 770 pass / 0 fail |
| fix/detach-human-flip | `npm run check-package` | Package contents OK (74 files) |

红测试证明：

- ① `src/workspace.js` 退回 `origin/main` → `node --test test/challenge.test.js` = pass 9 / fail 1（红的正是新用例）。
- ② `extension/managed-tabs.js` 退回 `origin/main` → `node --test test/managed-tabs.test.js` = 3 个用例红（detach 两条 + human close）。

## 文档

- ①：无行为文档改动（`docs/reference.md` / `docs/reference.zh-CN.md` 里 tier2 的 `restoreAvailable`/`handoff_restore` 早已写明，是实现没跟上）。
- ②：两语种各改两处——「断线与恢复」段（分离不算接管、返回 `DEBUGGER_DETACHED{details.reason}`、旧 ref 失效）与「结束」行（`close SESSION` 包括人工接管的标签）。

## 遗留风险 / 未做

- detach 后旧 ref 失效、需重新快照：这是 ref 生命周期的既有语义，但以前被「翻 human」掩盖，现在会显式暴露；已写入文档。
- 首个凭据字段输入必然 detach 一次（Chrome 行为，非本扩展可控）：第一次 type 会返回 `DEBUGGER_DETACHED{reason:'target_closed'}`，重试即成功；未加自动重试（type/fill 非幂等，自动重放有重复输入风险）。
- 真机 tier3 的 `HANDOFF_STALE{reason:'blocked'}` 未重跑（现有 fixture `t3-locked.html` 只有文案、没有挑战标记，检测不触发）；该语义由既有单测覆盖，T6 真机结论仍有效。
- 非阻塞①（tier1 文案误导）未改，留给 RD 记 backlog。
- 未合并任何 PR。

## 复现材料

- fixture 根：`/tmp/rd-fix-fixtures`（静态服务 `python3 -m http.server 18280`，pid 4608，页面在 `a/` 下）
- 新增 fixture：`a/t2-slider-auto.html`、`a/plain-user.html`、`a/plain-inputonly.html`、`a/probe-autocomplete-off.html`、`a/probe-autocomplete-username.html`
- 脚本：`/tmp/loop10.mjs`（10 次 snapshot→type 循环）、`/tmp/ac3.mjs`（warm-up + 5 type + 5 fill）、`/tmp/probe-seq.mjs`（read/scroll/type 顺序探测）
- 证据 JSON：`/tmp/evidence-detach.json`
- 部署态（仅用于真机验证，未提交）：`/Users/lvhao/.tab-ferre/chrome-extension/managed-tabs.js`（②分支）、`/Users/lvhao/.tab-ferre/runtime/src/workspace.js`（①分支 + ②的 host 侧改动），原始副本在 `/tmp/workspace.js.orig`
