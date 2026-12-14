# tab-ferre 认证域 v1（T3–T6）真机验收报告

- 日期：2026-12-14
- 验证者：测试 worker（owner `rd-live-verify-20261214`）
- 验证对象：真实 Chrome（老板已 Reload 扩展）+ TabFerre CLI 实测，非单测
- 代码：host 运行 main `eb80ea8`（build `4df61ba2269c68b2`），未改产品代码，只读验证

## 结论

**不能交付**。T3、T4、T6（tier 0/1/3）真机全过；但 T6 tier2 的 `handoff_restore` 恢复链路在真机断链（阻塞①），且 `type`/`fill` 在干净 fixture 上稳定触发 `DEBUGGER_DETACHED`→静默翻 `human`（阻塞②），后者会随机打断在飞的输入/填表流程。T5 因 host 未启用 `TAB_FERRE_FILES=1` 无法验 happy path（环境卡点，非产品缺陷，见 §T5）。

## 环境快照

```
online:true extension:true extensionVersion:0.3.0 extensionProtocol:2
hostVersion:0.3.0 hostProtocol:2 build:4df61ba2269c68b2 pid:77181
root:/Users/lvhao/.tab-ferre/runtime/  transport:native
CLI: /Users/lvhao/.local/share/mise/installs/node/26.3.0/bin/node /Users/lvhao/workspace/tab-ferre/bin/tab-ferre.js
```

- 扩展目录 `/Users/lvhao/.tab-ferre/chrome-extension/` 与仓库 `extension/` 一致，版本 0.3.0。
- fixture：本地静态服务端口 18180/18181（18080/18081 已被他人残留进程占用，改用 18180/18181）；页面自造，未访问外部站点。server 已于收尾 kill。
- CLI 无 `secret_fill`/`login`/`login_result`/`download`/auth 命令；这些 action 用 `/tmp/tf.mjs` 驱动器（import 仓库 `src/client.js`+`src/service.js` 的 `client(owner)`+`onDemand`，与 CLI 同传输）发起。

## AC 逐条结果

| 域 | AC | 结果 | 证据（命令/返回码摘要） |
|----|----|------|------------------------|
| T3 | `secret_fill` 填用户名+密码成功，返回 `filled:true` | ✅ PASS | `secret_fill(ref,grantId)` → `{filled:true, submitted:false, challenge:{tier:0,kinds:[]}}`；页面 `#echo` 实时显示 `pw-len=19 pw-sum=1819`（与 grant secret 精确一致） |
| T3 | `submit:true` 时 `submitted` 与页面真实提交一致 | ✅ PASS | `{filled:true, submitted:true, submit:{ok:true, method:"requestSubmit"}}`，URL 真变 `/welcome.html`、title 变 Fixture Welcome |
| T3 | secret 不出现在返回值/inspect/审计/归档 | ✅ PASS | 全局 `grep -rl <secret> ~/.tab-ferre/` 零命中（vault 密文、返回值、inspect、logs 均无） |
| T3 | 只读/禁用字段被拒 | ✅ PASS | readonly 密码框 → 错误 `"Sensitive input is read-only or disabled"` code `SENSITIVE_FIELD_BLOCKED`（dispatched:true） |
| T3 | iframe 内密码框返回 `AUTH_FRAME_UNSUPPORTED` | ✅ PASS | 跨域 iframe（18181 子帧）密码框 → `"Password fields inside frames require handoff"` code `AUTH_FRAME_UNSUPPORTED` |
| T4 | `login` 识别自造登录页，给 `usernameRef/passwordRef/submitRef` | ✅ PASS | `{snapshotId, forms:[{formRef:"form-1", usernameRef, passwordRef, submitRef, method:"post", confidence:0.95, iframe:false}]}` |
| T4 | `login_result` 用同一 `snapshotId` 核对 | ✅ PASS | fill 后 `login_result{same snapshotId}` → `{result:"success", signals:["password_field_gone","url_changed","form_gone"], url:.../welcome.html}`；错误 snapshotId → `STALE_REF` |
| T4 | 无密码框页面 → `LOGIN_FORM_NOT_FOUND` | ✅ PASS | login-nopass.html → `"No visible login form was found on this page"` |
| T4 | 两个同权重表单 → `LOGIN_FORM_AMBIGUOUS` | ✅ PASS | login-ambiguous.html → `"Multiple login forms match; refusing to guess which one to fill"` |
| T5 | 真实下载落允许目录、返回路径与大小 | ⚠️ 无法验证 | host 无 `TAB_FERRE_FILES=1` → 显式 `download` 返回 `503 UNAVAILABLE`（"Downloads are disabled; set TAB_FERRE_FILES=1 on the host to enable them"）。happy path 与 `PATH_DENIED` 均被此门挡住（环境卡点，非产品缺陷） |
| T5 | 被守卫的下载 → 明确错误码（不静默成功） | ❌ FAIL（口径不符） | 见 §T5 详述：页面自发/脚本触发下载被**放行+审计**（`download_unattributed/unmatched_path`），符合 docs 明文契约但与 AC「明确错误码」口径冲突 |
| T6 | tier0：grecaptcha 徽标/验证码文案 → 不触发 CHALLENGE | ✅ PASS | t0-badge.html `read` 正常返回全文（含"reCAPTCHA 验证码"），无 CHALLENGE，mode 保持 agent |
| T6 | tier1：限流提示 → 留 Agent、15 分钟 1 次重试后 `RATE_LIMITED` | ✅ PASS | read#1 → `CHALLENGE{tier:1, retriesLeft:1, cooldownUntil:+15min}`；read#2 → `retriesLeft:0`；read#3 → `429 RATE_LIMITED`；全程 mode agent |
| T6 | tier2：滑块/挑战 iframe → `CHALLENGE{tier:2}`、只暂停该会话、不关兄弟、边缘入口琥珀色、`handoff_restore` 立即继续 | ❌ FAIL（部分） | ①`CHALLENGE{tier:2,kinds:["slider"],paused:true,mode:"human",reason:"challenge"}` 正常；兄弟会话未关；琥珀色 dock 出现（需人工视觉确认，Agent 无法对 human 会话截图）；②**`handoff_restore` 不可用**：挑战后 `handoff` 只返回 `{mode:"human"}` 无 token → 阻塞① |
| T6 | tier3：锁定文案 → 停 owner 调度、`handoff_restore` 返回 `HANDOFF_STALE{reason:"blocked"}` | ✅ PASS | read → `CHALLENGE{tier:3,kinds:["account_locked"],stopped:true,closedTabs:3,mode:"human"}`；`safety status` → `stopped:true`；`handoff_restore(任意)` → `HANDOFF_STALE{reason:"blocked"}` |

## 五类路径证据

| 路径 | 实测 | 结果 |
|------|------|------|
| 正常 | T3 fill/submit、T4 login/login_result、T6 tier0 均真机跑通 | ✅ |
| 失败 | readonly/iframe/cancel/无表单/双表单/错误 snapshotId/篡改 token | ✅ 全部按预期报错 |
| 并发/竞态 | tier2 挑战自动 handoff 与 host `stopAfterChallenge` 竞态 → restore token 不铸（阻塞①，3/3 复现） | ❌ |
| 清理 | tier3 停 owner 后清扫 round 内 agent 兄弟（`closedTabs:3` 实测）；fixture server/grant/下载残留已手工清理 | ✅ |
| 安全 | secret 全库 grep 无泄漏；tier3 `HANDOFF_STALE` 只回 `reason:"blocked"` 不回正文 | ✅ |

## 阻塞项

### 阻塞① T6 tier2 挑战自动 handoff 不铸 restore token，`handoff_restore` 真机不可用

- **文件:行**：`extension/managed-tabs.js:322-328`（`#handoffChallenge`）+ `src/workspace.js:487`（`stopAfterChallenge` 的 `['agent','opening'].includes(session.mode)` 门）+ `src/workspace.js:1038-1039`（human 模式 `handoff` 早退）。
- **期望行为**：tier2 挑战后，`handoff` 应返回带 `restoreToken` 的凭据（或 CHALLENGE `details.restoreAvailable:true`），使 Agent 凭 `handoff_restore` 恢复会话——这正是 AC 与 `t6-qa-r2` 报告第 40 行承诺的能力。
- **实际行为**：`#handoffChallenge` 在扩展侧先把会话翻 `human`，其 control 事件先于 host 的 `stopAfterChallenge` 落地 → host 侧 `session.mode` 已 `human`，跳过 bridge handoff 与 `issueRestore`；之后显式 `handoff` 命中早退，返回空 `{mode:"human"}`。**唯一恢复途径是人在页面边缘点「交还 Agent」**。
- **复现**：`open t2-slider.html` → `snapshot` 得 `CHALLENGE{tier:2}`（details 无 `restoreAvailable`）→ `handoff` → 仅 `{mode:"human"}`。两个独立会话 100% 复现。
- **对照**：非挑战路径的 `handoff`（agent 模式直接调用）正常铸 token 且 `handoff_restore`→`{mode:"agent"}` 后 snapshot 立即可用——证明 token 机制本身没问题，缺陷在挑战触发的那条路径。离线 `t6-qa-r2` 用 fake bridge 掩盖了此竞态。

### 阻塞② `type`/`fill` 静默触发 `DEBUGGER_DETACHED`→翻 `human`，随机打断在飞输入

- **文件:行**：`extension/managed-tabs.js:181-188`（`chrome.debugger.onDetach` 监听器：任何 detach 且 `entry.attached` 时无条件 `entry.attached=false; entry.page=undefined; entry.mode='human'; #setMode human`，只解构 `tabId`、不记 reason）。
- **期望行为**：detach 发生时区分「本扩展预期 detach」与「外部 detach」；外部 detach 应记 reason 并可重 attach，而非静默把会话交给人类。
- **实际行为**：干净 fixture（无人工干预、无截图）上，`type` 数次内必断：sid3 第 1 个 type 即 `DEBUGGER_DETACHED`（"Debugger is not attached to the tab with id: 490896835"）；probe SA type#1/#2 ok、type#3 起 HUMAN_CONTROL；probe SB type#2 返回带 `navigationPending:true`（耗时 ~8s）、2ms 后 host log 出现 `control human`，type#3 HUMAN_CONTROL。3/3 会话复现，属稳定现象而非偶发。
- **复现**：`open login.html` → `snapshot --interactive` 取输入框 ref → 连续 `type`，观察第 2~3 次起 `HUMAN_CONTROL` 且 `inspect` 显示 `mode:human`。
- **连带影响**：一旦翻 human，`close`/`close-many --no-keep-human`/`screenshot` 也全被 `HUMAN_CONTROL` 拦（见非阻塞④），Agent 无法自行回收该会话，只能等人类点「交还 Agent」。
- **根因未定位**：detach 的诱因（CDP 输入后 Chrome 自断？外部 DevTools？）待 RD 定位；本报告只确证「静默翻 human」是真机稳定现象。
- 此条与 coordinator 上一轮线索（`onDetach` 无 reason 记录）完全吻合，现已取得真机证据。

## 非阻塞清单

- **非阻塞①** tier1 的 `CHALLENGE` message 文案写 "stopping the agent for human takeover"，但 tier1 实际把标签留 Agent（行为正确，文案误导）。`src/workspace.js`（tier1 分支 message 拼装处）。
- **非阻塞②** `login` 在 submit 被页面 cancel 的场景，`secret_fill` 返回 `submit:{ok:false, code:"SUBMIT_UNCONFIRMED"}` 语义正确；但若用 `click` 触发下载/导航会被 `SETTLE_TIMEOUT` 拦，非专属错误码，诊断性缺口（`extension/native-page.js:300` 附近）。
- **非阻塞③** dl-button.html 上 agent `click` 下载按钮 → 返回 `SETTLE_TIMEOUT` 而非「下载专属」错误码，2s 内才出 `download_blocked` 审计。诊断可读性差，功能无碍。
- **非阻塞④** 文档写 `close`/`handoff` 是 human 模式白名单动作，但代码 `src/workspace.js:1036`（`if (session.mode!=='agent' && action!=='handoff_restore')`）连 `close` 也拦 → 真机 `close`/`close-many --no-keep-human` 对 human 会话都返回 `HUMAN_CONTROL`。文档/代码口径矛盾，且与阻塞②叠加使 Agent 无法自回收。
- **非阻塞⑤** T5 守卫：脚本/页面自发下载被**放行+审计**（`download_unattributed/unmatched_path`），与 docs `reference.zh-CN.md:348` 明文契约一致，但与 AC「被守卫下载→明确错误码」措辞冲突。AC 口径需 RD/架构确认（见 §T5）。

## 需要人工清单（请老板在 Chrome 页面边缘点「交还 Agent」，或直接关标签）

以下 7 个会话当前 `mode:human`，Agent 无法自行关闭（阻塞②+非阻塞④叠加），需人在页面边缘「交还 Agent」后由 RD 关闭，或直接关闭对应标签：

| 会话 | 页面 | 备注 |
|------|------|------|
| `9491ccce-347b-4763-b07f-b38e125c3974` | 127.0.0.1:18180/t2-slider.html | tier2 验证 t2a |
| `beabdd6f-39ff-4de1-93d1-245aafd96cff` | 127.0.0.1:18180/t2-slider.html | tier2 验证 t2b |
| `6f11b41c-daa9-4d22-baea-2e17bab023f6` | 127.0.0.1:18180/t3-locked.html | tier3 验证 |
| `5badbe3f-0088-4a49-a308-8e050927e4c8` | 127.0.0.1:18180/dl-button.html | T5 下载守卫 |
| `67794bf7-01d3-449d-92e4-e9cd040dbf8d` | 127.0.0.1:18180/login-ambiguous.html | T3/T4 主会话 |
| `db401e78-d864-4801-8cd3-903461dda83b` | 127.0.0.1:18180/login.html | type 稳定性 probe |
| `c3407f95-8903-4c48-bffc-e9acd87c1d94` | 127.0.0.1:18180/login.html | type 稳定性 probe |

另需人工视觉确认：tier2 挑战后页面边缘入口是否呈琥珀色（Agent 对 human 会话无法截图，`screenshot` 被 `HUMAN_CONTROL` 拦）。

## 遗留与无法验证项

- **T5 happy path + `PATH_DENIED`**：需 host 以 `TAB_FERRE_FILES=1` 重启（launchd plist 是老板环境，我无权改）。当前 `download` 全部被 `UNAVAILABLE` 门挡住。建议 RD 安排一次带 `TAB_FERRE_FILES=1` 的复验。
- **tier2 琥珀色 dock 视觉**：需人工确认（见上）。
- **阻塞② detach 根因**：待 RD 定位诱因（CDP 输入后自断 / 外部 DevTools / MV3 service worker 重启等）。

## 截图

- `reports/tab-ferre/live-t3-t6-shots/t3-secret-fill-login.png`：T3 `secret_fill` 后登录页（密码框已填、`#echo` 显示 pw-len/pw-sum）。
- tier2 挑战页 / 琥珀色 dock 截图不可得（human 模式 `screenshot` 被 `HUMAN_CONTROL` 拦）。

## 清理记录

- fixture server（PID 91807，18180/18181）已 kill，端口已释放。
- auth grant（origin http://127.0.0.1:18180 的 grant）已 revoke（1→0）。
- 测试残留 `~/Downloads/report.bin`（65536B）已删除。
- 本 owner 的 agent 会话已由 tier3 清扫关闭 3 个；剩余 7 个 human 会话无法 Agent 侧关闭，列入「需要人工」清单（上）。
- 未触碰他人（其他 owner / 旧 round）的任何会话。
