# T4 实机缺陷修复（完整登录表单填充失败 / submit 假成功）· 研发报告

- 日期：2026-12-11
- 分支：`fix/t4-live`（基 `origin/main` = `ac6705e`）
- 代码提交：`03da26cd0e425232e8b65a43084cea2578ac12e6`（本报告随后提交，分支 head 以 `git rev-parse HEAD` 为准；未开 PR，等 QA）
- 报告来源：`reports/tab-ferre/live-files-auth-2026-12-11.md` §5 B-2 / B-3

## B-2 含用户名的登录表单 secret_fill 稳定失败

### 根因

`extension/native-page.js` 的 `secretFill` 原文只有一条路径：

```js
try { typed = await this.#inputs.type(value, { natural: true }); }
catch { throw new TabError(codes.ACTION_FAILED, 'The password field did not accept the secret'); }
```

两个缺陷叠在一起：

1. **底层原因被吞掉**。`NativeInput.type()` 用 `Input.dispatchKeyEvent` 逐字符发受信任按键；登录表单里 Chrome 的密码管理器与 autofill 挂在按键与编辑器之间，按键会被卡住（`COMMAND_TIMEOUT`）或落到空处（返回了长度、字段仍为空）。catch 把所有 cause 压成同一句 `ACTION_FAILED`，所以现场只剩「字段不接受密码」，无法判断是调试会话掉了还是渲染进程没应答。
2. **只有一条输入通道**。逐键失败就整体失败，没有第二条通道；回读长度不符时也只报错。因此只有 password 的页面（没有 autofill 介入）成功，username+password 的页面 100% 失败，且与快照/等待无关（非时序）。

间接证据：仅 password 的页面全部成功、含 username 的页面在 `/a.html`–`/d.html` 与 `login-clone.html` 全失败；`~/.tab-ferre`、`/tmp`、`~/Library/Logs` 里没有任何一条记录到底层错误文本，说明失败在扩展内部就被改写成了同一句。

### 修法

- 逐键输入后**读回长度**（只读 `length`，不读值）判断是否真的落进字段；失败（抛错或长度不符）时清空字段、重新聚焦，用一次 `Input.insertText` 作为第二条通道重试，再由回读决定成败。
- 失败保留原始错误码：丢调试会话 → `DEBUGGER_DETACHED`（`extension/errors.js` 新增，匹配 Chrome 的 `Debugger is not attached to the tab …` 拒绝），渲染进程不应答 → `COMMAND_TIMEOUT`；只有字段确实吞掉值时才 `ACTION_FAILED`，并区分 `did not accept`（一条都没进去）与 `did not retain`（进去了一部分）。
- 两条通道都失败时错误信息带底层 message 前缀 `Typing the secret failed: …`，不再是一句无信息量的统一文案。

### 如何不再假绿

- `test/secret-fill-extension.test.js` 换成 QA 实际用的结构：`<input name="user" autocomplete="username">` + `<input type="password" autocomplete="current-password">` + 真实 submit 按钮，同一 `<form>`。
- 新增「逐键事件卡住」与「逐键被静默丢弃」两条用例，断言 `Input.insertText` 被调用一次且字段最终等于 secret；`typingInput()` 假件默认真的把字符写进字段，只有用例显式让它吞字符时才吞，避免「假件太理想」把失败路径测成通过。
- 反证：只回退 `extension/native-page.js` 与 `extension/errors.js`（`git stash push` 这两个文件）时，新增用例 6 条全红，其余 8 条仍绿；恢复后转绿。

## B-3 `submit:true` 假成功

### 根因

```js
try { await this.#inputs.press('Enter', { natural: true }); }
catch { throw new TabError(codes.ACTION_FAILED, 'The password was filled but Enter could not be pressed'); }
submitted = true;
```

`submitted` 只表示「Enter 没抛错」。`Input.dispatchKeyEvent` 的 Enter 不产生隐式提交（与 `tab_ferre_press Enter` 同样的现象，见 `extension/page.js:391-397` 的受信任按键路径），所以页面没提交也报 `submitted:true`。

### 修法

`submitted` 改为「页面确实收到了提交」，按顺序取证：

1. 页面内 `form.requestSubmit(submitter)`（浏览器自己的提交管线，不伪造事件）；submitter 必须是该表单的启用的 submit 按钮，否则 `requestSubmit()` 无参调用。
2. `requestSubmit` 不可用或没有产生提交时，用真实 CDP 鼠标（`mouseMoved`/`mousePressed`/`mouseReleased`）点击 submit 按钮，再读一次页面记录的提交事件。
3. 两种情况都读页面收到的 `submit` 事件：事件发生且 `defaultPrevented === false` 才算提交；页面取消事件（前端 fetch 登录）算「未提交」。
4. 跨域 form action 沿用既有 `safeNavigation()` 策略，不擅自离开 origin：返回 `submitted:false` + 对应 code（`HUMAN_CONTROL`），但保留 `filled:true`，因为密码确实已填好。
5. 仍然无法确认 → `submitted:false` + `submit.code = SUBMIT_UNCONFIRMED`（新增错误码，宿主 409）+ 可读 reason（`the page cancelled the submit event` / `no submit event after pressing the submit button` / `the field is not inside a submittable form`）。提交导致导航、执行上下文被销毁时算成功（`navigated: true`）。

返回值新增 `submit`：`{ok:true, method:'requestSubmit'|'click'}` 或 `{ok:false, code, reason?}`；`src/workspace.js` 原样透出，`src/actions.js` 工具描述与 `docs/reference.md` / `docs/reference.zh-CN.md` 同步。

### 如何不再假绿

- `submits` 计数器直接监听本地表单的 `submit` 事件：事件收到一次才允许 `submitted:true`；用例断言 `requestSubmit` 路径 `submits===1`、`input.pressed===0`（不再走 Enter）。
- 页面取消 submit（`preventDefault`）→ `submitted:false`、`SUBMIT_UNCONFIRMED`、仅一次 submit 事件。
- 密码框不在表单里 → `submitted:false`，reason 指明原因。
- `requestSubmit` 不可用 → 断言发的是三帧真实鼠标事件；假件不移动焦点时按钮不会触发，于是结果必须诚实地说「未确认」。
- 只有按钮点击才能提交的场景 → 断言 `method:'click'` 且 `submits===1`，确认判定用的是点击之后的新事件，而不是之前那次。

## AC → 测试映射

| 需求 | 测试 | 结果 |
| --- | --- | --- |
| B-2a 含 username+password 的真实结构可填充 | `secretFill submits a username+password form once, without pressing Enter` | pass |
| B-2b 逐键被卡住时用一次 `Input.insertText` 恢复 | `secretFill recovers a login form whose per-key events stall` | pass |
| B-2c 逐键被静默丢弃时同样恢复 | `secretFill recovers a login form whose keystrokes are dropped` | pass |
| B-2d 失败保留底层错误码（丢会话） | `secretFill reports the detach code instead of a generic failure` + `test/errors.test.js` | pass |
| B-2e 两条通道都失败 → `ACTION_FAILED`，区分 accept/retain | `secretFill fails when the field does not keep the typed characters` | pass |
| B-2f 只读 / 非密码框 / 帧内 / 过期 token 行为不变 | `refuses a read-only …` / `refuses a non-password …` / `inside a child frame` / token 三条 | pass |
| B-3a 真实提交才 `submitted:true` | `secretFill reports submitted only when the form actually submits` | pass |
| B-3b 页面取消 submit → 非成功 | `secretFill submits a username+password form once, without pressing Enter` | pass |
| B-3c 不在表单内 → `SUBMIT_UNCONFIRMED` | `secretFill does not report submitted when the field is not inside a form` | pass |
| B-3d 无 `requestSubmit` → 真实指针点击 | `secretFill falls back to a real pointer press when requestSubmit is unavailable` | pass |
| B-3e 只有按钮点击能提交时也能确认 | `secretFill confirms a submission that only the button press triggers` | pass |
| 新错误码状态映射 | `test/errors.test.js`（`DEBUGGER_DETACHED`/`SUBMIT_UNCONFIRMED` → 409） | pass |

## 验证证据

- 基线（改动前，`ac6705e`，Node v26.3.0）：`npm test` → 696 tests / 696 pass / 0 fail；`npm run check-package` → 73 files OK。
- 修复后：`npm test` → **703 tests / 703 pass / 0 fail**；`npm run check-package` → 73 files OK；`git diff --check` 干净。
- 反证：`git stash push` 只回退 `extension/native-page.js`、`extension/errors.js` → 该测试文件 8 pass / 6 fail（6 条新增全红）。

## 风险与回滚

- `Input.insertText` 只在逐键失败后作为兜底，正常路径仍走受信任按键；若某站点要求逐键行为（如按键计时反爬），行为与之前一致，只是失败时多一次重试。
- 提交路径会真的触发表单提交；`requestSubmit` 会跑浏览器校验，因此 `required` 未填时不会提交，结果是 `SUBMIT_UNCONFIRMED`（此前是假成功）。
- 页面新增的全局 `__tabFerreSubmit` 只存表单引用与最多 8 个 submit 事件对象，不含 secret。
- 回滚：`git revert 03da26c` 即可整体回到 Enter 判定 + 单一输入通道；无数据/配置迁移。

## 遗留（不在本次范围）

- `tab_ferre_press Enter` 仍不会产生隐式提交（`extension/page.js:391-397` 受信任按键路径）。B-3 已绕开它，但单独调用 `press` 的语义问题应另开任务。
- 真实 Chrome 复验由 QA 在统一重载后执行；本次未触碰 `~/.tab-ferre`。
