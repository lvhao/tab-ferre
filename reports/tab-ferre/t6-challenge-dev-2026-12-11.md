# T6 · 挑战分级 + handoff restoreToken · 研发报告

- 分支：`feat/t6-challenge`（基线 `origin/main` = `e53223a`）
- 工作区：`/Users/lvhao/orca/workspaces/tab-ferre/feat-t6-challenge`
- head：`78df781a5a25db72571129327c64e7d33ae27550`（含全部代码与测试的提交；本报告正文随后单独一个 `docs(reports)` 提交记录该 SHA，故 `git rev-parse HEAD` 会比它多一个仅改本行的提交）
- 状态：`git status --porcelain` 为空；已 push；**未开 PR**（等老板批准）

> 说明：本工作区没有 `reports/tab-ferre/auth-v1-arch-2026-12-11.md`（架构方案未落到这条分支），AC 映射按
> 派工单 T6 范围第 1–7 条作为 AC-D1…D7 的等价清单执行；分级表依据老板定案（T1 冷却 15 分钟不 handoff、
> T2 立即 handoff、T3 handoff + 停止、无法识别按 T2、restoreToken 绑定 session+tab+origin+snapshot、
> 进程重启失效、captcha 不破解）。

## 改动摘要

| 文件 | 改动 |
| --- | --- |
| `extension/policy.js` | 新增纯函数 `classifyChallenge(signals) -> {tier,kinds,confidence}`：slider/captcha/otp/2fa/phone_verify→T2；rate_limit/操作过于频繁/429→T1；account_locked/ip_blocked/legal_block/451→T3；其余 0；`unrecognized`→T2；`repeats>=3` 且无明确种类→T2 |
| `extension/native-page.js` | 新增 `challengeSignals()` 采集 URL/标题/可见文本/可见控件 token/dom 特征/导航 HTTP 状态；`pageChallenge` 删除；`snapshot`、`pageInfo`、`pageStatus`、`secretFill` 统一走分级；隐藏控件与隐藏 challenge 容器一律不计入（T5 可见性口径）；`CHALLENGE` 带 `details {tier,kinds,origin,detectedAt}`；`#stuck` 统计同 URL 同标题同控件的连续挑战观测，第 3 次把 T1 升级为 T2，干净页面立即清零 |
| `extension/managed-tabs.js` | T1 不再自动交接（tab 留给 agent）；T2/T3 自动 handoff 时把 `tabId` 带进 details 供宿主签发 token；新增 `resume` action：要求当前处于人工控制、`chrome.tabs.get` 存活、tab 当前 origin 与会话 origin/`expectOrigin` 一致，再重新 `#scope` + `#setMode(agent)`，返回 `{mode,tabId}` |
| `src/handoff-token.js`（新增） | `mint/verify`：payload 仅 `{v,sessionId,tabId,origin,snapshotId,iat,exp}` 七个字段，HMAC-SHA256、timingSafeEqual、进程随机 key、无落盘、TTL 600s；字段多/少、版本不符、签名不符统一 `session_mismatch`，过期 `expired` |
| `src/workspace.js` | T1：15 分钟窗口 + 每 session 1 次重试 + 二次触发后 `RATE_LIMITED` 锁到窗口结束（close/handoff 仍可用）；T2：24h stop-all + `restoreAvailable:true`；T3：额外 `restoreBlocked` 且不签发 token；`handoff` 返回 `restoreToken/restoreExpiresAt`（重复调用返回同一份）；新增 `handoff_restore` action，失败统一 `HANDOFF_STALE` 409 且 details 只有 `reason`；close/restore 后回收 token |
| `src/safety.js` | stop 白名单放行 `handoff_restore`（与 handoff/close 同级），保证 T2 的 stop-all 之后仍能取回 |
| `src/errors.js` | 新增 `HANDOFF_STALE`（409） |
| `src/actions.js` | 新增 `handoff_restore` input/summary/detail；`bin/tab-ferre.js` 增加 `handoff-restore SESSION TOKEN` |
| `src/mcp.js` | core profile 加入 `tab_ferre_handoff_restore`；instructions 增加 `details.tier` 说明；错误 `details` 继续走 `redactDeep` |
| `docs/reference.md` / `docs/reference.zh-CN.md` | 双语：分级处理表、`challengePolicy` 分级语义、handoff 恢复凭据与 `handoff_restore`、`HANDOFF_STALE` 错误码与 `CHALLENGE` details |

## AC → 测试映射

| AC | 测试 | 结果 |
| --- | --- | --- |
| D1 分级表（slider/captcha/otp/2fa/phone→T2；rate_limit/429→T1；locked/ip/legal/451→T3；普通→T0） | `test/challenge.test.js` › `classifyChallenge maps each signal family to its tier` | pass |
| D1b 未知挑战按 T2、连续 3 次同 URL 升级 T2、明确种类优先于计数器 | 同上 | pass |
| D1c 连续 3 次同 URL 无变化由扩展计数升级（真实调用链） | `test/native-page.test.js` › `the third identical rate-limit page escalates to a handoff` | pass |
| D2 采集信号并在判定前做可见性过滤，隐藏挑战不得误报 | `test/native-page.test.js` › `hidden challenge widgets do not stop the agent` | pass |
| D2b 命中时 `CHALLENGE.details` 含 tier/kinds/origin/detectedAt 且不含页面内容 | `test/native-page.test.js` › `challenge pages stop the agent with CHALLENGE instead of returning data` | pass |
| D3 T1 冷却 15 分钟、不 handoff、允许 1 次重试、再次触发锁定 | `test/challenge.test.js` › `a tier-1 rate limit keeps the tab, allows one retry and then locks the session` | pass |
| D3b T2 自动 handoff + session 进 human + stop-all 下仍可恢复 | `test/challenge.test.js` › `a tier-2 challenge hands off, exposes the restore token on handoff and restores the session`；`the stop-all allowlist lets a tier-2 handoff be taken back` | pass |
| D3c T3 handoff + 停止 + 24h 安全冷却且不可恢复 | `test/challenge.test.js` › `a tier-3 block hands off without a token and the session cannot be restored` | pass |
| D4 restoreToken 结构（两段、7 字段、600s、进程内 key）与 `restoreExpiresAt` | `test/challenge.test.js` › `handoff tokens round-trip and reject tampering, expiry and foreign keys` | pass |
| D4b 旧 CHALLENGE（无 details）仍 409 并 handoff | `test/challenge.test.js` › `a legacy CHALLENGE without details is still a 409 handoff` | pass |
| D5 `handoff_restore` 成功回 agent、snapshotId 不变、要求重新 snapshot、单次使用 | `a tier-2 challenge hands off, exposes the restore token on handoff and restores the session` | pass |
| D5b 失败只回 `reason`：过期/篡改/换 tab/换 origin/tab 关闭/他 session/重启 | `restore failures report only a reason and keep the person in control`；`handoff tokens round-trip…`（foreign key = 重启后 key 不同） | pass |
| D5c 扩展侧 resume 的 tab 存在 + origin 校验 + 人工控制前置 | `test/managed-tabs.test.js` › `resume takes a handed-off tab back only on its origin and while human-controlled` | pass |
| D6 details 通道（bridge redact → mcp redact） | `test/mcp.test.js` › `CHALLENGE and HANDOFF_STALE details cross the MCP boundary redacted, never dropped` | pass |
| D7 文档双语 + coreNames + 错误码表 | `docs/reference.md`、`docs/reference.zh-CN.md`、`src/mcp.js`、`src/errors.js`；`test/mcp.test.js` 工具数与字节预算 | pass |

## 验证证据

- 基线：`origin/main`（`e53223a`）在临时 worktree 跑 `npm test` → **731 passed / 0 failed**。
- 本分支：`npm test` → **743 passed / 0 failed**（新增 12 个用例；T1/T2/T3、token、resume、details 各路径均覆盖）。
- `npm run check-package` → `Package contents OK (74 files)`（新增 `src/handoff-token.js`）。
- `git diff --check` → 干净。
- 变异验证：把 workspace 的 `tier <= 1` 临时改为 `tier <= 0`，`test/challenge.test.js` 恰好红 1 条（tier-1 用例），复原后全绿 —— 说明新测试确实钉住了分级行为。

## 分级误报/漏报分析

- 漏报风险：纯文本/URL/标题/控件类名匹配，若站点把提示画在 canvas 或纯图片里，T2 检测不到；靠 `#stuck` 连续 3 次同 URL 无变化兜底升级为 T2，但需要 agent 先观测 3 次。
- 误报风险：`operation too frequent`、`verify`、`verification code` 等词在正常帮助页/文档页也会出现（如站点自己的 FAQ）。缓解：T1 只冷却不交接且可重试 1 次；T2 交接后 10 分钟内可 restore；T3 的 `legal/blocked` 词表较窄。
- 隐藏元素误报已消除（T5 口径）：`display:none`、`hidden`、`visibility:hidden/collapse`、`opacity:0`、零尺寸均不计入；反例测试覆盖 reCAPTCHA 隐藏 badge、`nc_1_wrapper` 隐藏容器。
- 计数升级只统计“挑战观测”，干净页面立即清零，不会因正常轮询误升级。

## 已知限制

1. `secret_fill` / `login` 返回的 `challenge` 仍是**信息性**字段（`{tier,kinds}`），不触发 handoff/stop；这是 T4/T5 已合并的契约，本轮未改动。挑战出现在填充/登录瞬间时，由后续 `snapshot`/`read` 触发 T2 交接。
2. 扩展侧 `resume` 只在 jsdom fixture 中验证；真实 Chrome 的 debugger 重挂、page dock 交互需 QA 实机验收（未触碰 `~/.tab-ferre`）。
3. T1 的 15 分钟窗口与重试计数保存在 session 内存中，session 结束或宿主重启即清零（与 restoreToken 的失效口径一致）。
4. `HANDOFF_STALE` 只回 `reason`，不区分“签名错”与“token 属于别的 session”（设计如此，避免泄露）。
5. `mcp.js` full profile 工具列表字节预算上限由 22000 调到 22500（新增一个工具 ~230B）；core 仍 17500。
