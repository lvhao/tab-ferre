# T5 下载真机补验（2026-12-14）

- 状态：**不可交付（环境阻塞）**
- 轮次：第 1/3 轮（首轮完整矩阵；本轮未能执行）
- 验证者：测试 worker（owner `rd-t5-20261214-qa-verify`）
- 验证对象：真机 host build `744e29bab1ac4d0a`（源码 `14a8d14`）+ 扩展 0.3.0/protocol 2；静态对照 `origin/main` `b35b8f4`
- 工作区：`/Users/lvhao/orca/workspaces/tab-ferre/test-t5-verify`（HEAD 验证时 `8d23831`，与真机 build 的 download 代码一致）
- fixture：`fixtures/t5/`，本地静态服务 `http://127.0.0.1:18270/`（本轮未启动）

## 1. 结论

**不可交付（环境阻塞）。** 两处环境阻塞（宿主未拿到 `TAB_FERRE_FILES=1`、扩展→页面通道挂死）在本轮定稿时仍未解除，下载矩阵 **19 条只判定 2 条**：F9 通过、G3 静态对照通过；happy path、路径约束、限额、并发、清理、归属守卫 **全部未验**（未验 ≠ 产品缺陷，但也不计为通过）。

本轮唯一可确证的行为结论是 **F9**：`timeout=500` 在 batch 归一化阶段被 schema 拒绝（`400 INVALID_REQUEST`），早于宿主与 `filesEnabled` 门禁。其余项待 Chrome 重启后按 §6 步骤用同一 fixture 重跑。

## 2. 验证对象与环境快照（21:14 采集）

| 项 | 值 |
| --- | --- |
| host | pid 95769，20:46:01 启动，父进程 95768 = `native-launcher.cjs chrome-extension://niaokkgdnmafippooknlekifgcneoohc/`（Chrome 原生消息宿主） |
| host socket | `/Users/lvhao/.tab-ferre/host.sock` 由 95769 监听（`lsof -U`） |
| host 环境 | `ps eww -p 95769` 无任何 `TAB_FERRE_*` 变量 → `filesEnabled=false` |
| host build | `744e29bab1ac4d0a`；`status` = `{online:true, extension:true, extensionProtocol:2, activeSessions:1}` |
| 扩展 | 0.3.0 / protocol 2 |
| launchd | `launchctl getenv TAB_FERRE_FILES` = `1`；`~/Library/LaunchAgents/com.tab-ferre.daemon.plist`（mtime 20:07:10）`ProgramArguments` = `... tab-ferre.js native-host`，`EnvironmentVariables = { TAB_FERRE_FILES = 1 }` |
| Chrome | pid 35811，2026-12-11 13:02:46 启动（本轮未重启） |
| CLI | `/Users/lvhao/.local/share/mise/installs/node/26.3.0/bin/node /Users/lvhao/workspace/tab-ferre/bin/tab-ferre.js` |

## 3. 代码事实（`origin/main` `b35b8f4` 逐条核对，作为断言依据）

| 事实 | 位置 |
| --- | --- |
| `filesEnabled: env.TAB_FERRE_FILES === '1'` | `src/lifecycle.js:57` |
| 未开启时抛 503 `UNAVAILABLE`「Downloads are disabled; set TAB_FERRE_FILES=1 on the host to enable them」 | `src/workspace.js:660-662` |
| 门禁在 `safeFilename` 之前：路径越界未开启时也只能看到 503 | `src/workspace.js:660` → `:664` |
| `path` 违规（`.`/`..`、目录、绝对路径、保留名、首空格、尾 `.`/空格）→ 403 `PATH_DENIED` | `src/files.js:140-143` |
| `timeout` schema 范围 1000–120000，默认 30000 | `src/actions.js:161`；`src/workspace.js:665` |
| batch 在调宿主前先 `normalizeSteps` → `validateAction` | `src/batch.js:157`、`:58` |
| 下载目录 `~/.tab-ferre/downloads/<session-id>/`（0700） | `src/files.js:159-164` |
| `downloadBytesDefault = 200MiB`，`downloadBytesMax = 1GiB`（50MB 是**上传**默认值） | `src/lifecycle.js:2-5`、`:42-46` |
| 超限 → 取消 + 413 `FILE_TOO_LARGE` | `src/workspace.js:698-700` |
| 超时 → 取消 + 409 `DOWNLOAD_TIMEOUT` | `src/workspace.js:736-738` |
| 10s 拿不到文件名（另存为/危险文件确认）→ 取消 + 409 `HUMAN_CONTROL` | `src/workspace.js:729-735` |
| 页面自发/守卫事件审计 `download_blocked` / `download_unattributed` | `extension/managed-tabs.js:549-561`；宿主落审计 `src/workspace.js:1233-1236` |
| 守卫拦截后 `#setMode(entry,'human')` 交回人工 | `extension/managed-tabs.js:559-561` |
| cause 窗口 2000ms（`TAB_FERRE_DOWNLOAD_CAUSE_MS`，上限 60000） | `extension/managed-tabs.js:79-85` |
| `moveInto`：源非普通文件 400；目标冲突 `-1` 后缀；0600；成功后删源 | `src/files.js:197-239` |
| 关闭会话只删**空**会话下载目录 | `src/workspace.js:744-749` |
| 下载由宿主→扩展 `tabs.sendMessage` / `executeScript` 下发（阻塞 B 的两个挂点） | `extension/managed-tabs.js:731`、`:742` |

## 4. 用例矩阵

fixture：`fixtures/t5/`（`dl.html`：`#d`→`report.bin` 64KiB、`#slow`→1MiB 慢速、`#cross`→example.com、`#notlink`；`dl-big.html` `#big`→300MiB；`dl-button.html` 点击时用 blob 生成 CSV；`dl-script.html` 载入 2s 后脚本自发下载）。`report.bin` sha256 = `4b640d85ab3ba30fd02c9fc9db4a8928f416322ad27022ea58a65aaee68a4df2`。

调用方式：CLI 没有 `download` 子命令，只能 `tab-ferre run SESSION FILE` 下发；FILE 是**裸 JSON 数组**（`[{"action":"download","args":{"ref":"e12","path":"../evil.bin"}}]`），`{steps:[...]}` 包一层会被拒（`src/batch.js:157`，`bin/tab-ferre.js:224-231`）。

### 4.1 正常路径

| ID | 操作 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- | --- |
| N1 | `snapshot` → `download <#d ref>` | `{path,name:"report.bin",bytes:65536}`；文件在 `~/.tab-ferre/downloads/<session>/`；sha256 与 fixture 一致；`inspect --sections logs` 末条 `download ok` | 未执行 | 未验（环境阻塞 A+B） |
| N2 | `download <ref> path=renamed.bin` | 文件名为 `renamed.bin`，字节/sha 同 N1 | 未执行 | 未验（环境阻塞 A+B） |
| N3 | 同一 ref 再 `download` 一次 | 第二个文件 `report-1.bin`（Chrome uniquify + `moveInto` 冲突后缀），两份均 65536 字节 | 未执行 | 未验（环境阻塞 A+B） |

### 4.2 失败路径

| ID | 操作 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- | --- |
| F1 | `download <ref> path=../evil.bin` | 403 `PATH_DENIED` | 未执行（503 门禁先拦） | 无法验证（阻塞 A） |
| F2 | `download <ref> path=/tmp/evil.bin` | 403 `PATH_DENIED` | 同上 | 无法验证（阻塞 A） |
| F3 | `download <ref> path=CON.txt` | 403 `PATH_DENIED`（Windows 保留名） | 同上 | 无法验证（阻塞 A） |
| F4 | `download <ref> path=trail.` 与 `path=' lead'` | 403 `PATH_DENIED` | 同上 | 无法验证（阻塞 A） |
| F5 | `download <ref of #notlink>` | 400 `INVALID_REQUEST`（ref 不是带 href 的链接） | 未执行 | 未验（阻塞 A+B） |
| F6 | `download <ref of #cross>` | 409 `ORIGIN_MISMATCH` | 未执行 | 未验（阻塞 A+B） |
| F7 | `download <#big ref>`（content-length 300MiB） | 413 `FILE_TOO_LARGE`；取消后沙箱与 `~/Downloads` 无残留；日志 `download failed` | 未执行 | 未验（阻塞 A+B） |
| F8 | `download <#slow ref> timeout=2000` | 409 `DOWNLOAD_TIMEOUT`；无残留；日志 `download failed` | 未执行 | 未验（阻塞 A+B） |
| F9 | `download <ref> timeout=500` | 400 `INVALID_ARGS`（schema 1000–120000） | `bash: tab-ferre run no-such-session … → tab-ferre: [INVALID_REQUEST] Invalid timeout`，exit 1；静态对照 `src/batch.js:157` 先归一化、`:58` `validateAction`，早于任何宿主调用 | **通过** |

### 4.3 并发

| ID | 操作 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- | --- |
| C1 | 同一会话两个并发 `download` | 一个成功、另一个 409 `TAB_BUSY`；无半成品文件 | 未执行 | 未验（阻塞 A+B） |
| C2 | 两个会话并发下载同一文件 | 两份都成功、字节正确、互不覆盖 | 未执行 | 未验（阻塞 A+B） |

### 4.4 清理

| ID | 操作 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- | --- |
| K1 | 删除本次产物后 `close` 会话 | 空下载目录被移除；非空时保留（用户数据）；`list` 无残留 agent 会话 | 未执行 | 未验（阻塞 A+B） |
| K2 | 预置同名符号链接再 `download` | 写入落到 `report-1.bin` 常规文件；链接未被写穿、原目标未变 | 未执行 | 未验（阻塞 A+B） |

### 4.5 安全 / 归属守卫

| ID | 操作 | 期望 | 实测 | 结论 |
| --- | --- | --- | --- | --- |
| G1 | Agent 点 `#d` 后 2s 内页面自发下载同一 URL | `download_blocked`，`reason=cause`；会话 mode→`human`；文件被丢弃（沙箱与 `~/Downloads` 均无） | 未执行 | 未验（阻塞 A+B） |
| G2 | `dl-script.html` 无 Agent 动作自发下载 | `download_unattributed`，`reason=unmatched_path`；文件按 Chrome 默认行为保留在 `~/Downloads`（测试后清理） | 未执行 | 未验（阻塞 A+B） |
| G3 | 与 `docs/reference.zh-CN.md` download 段落逐条对照 | 错误码/默认值/目录/守卫口径一致 | 静态逐条核对（见 §5） | **通过（静态）** |

## 5. G3 静态对照结果

对照 `docs/reference.zh-CN.md:198`（环境变量）、`:278-279`（限值表）、`:348`（download 段落）与 `origin/main` 代码：

- `path` 纯文件名，目录/绝对路径/保留名/点与空格结尾 → `PATH_DENIED`：`src/files.js:140-143` ✓
- `timeout` 1000–120000，默认 30000：`src/actions.js:161`、`src/workspace.js:665` ✓
- 未设 `TAB_FERRE_FILES=1` → `UNAVAILABLE`；旧扩展无 downloads 权限同样 `UNAVAILABLE`：`src/workspace.js:654-662` ✓
- 10s 拿不到文件名 → `HUMAN_CONTROL`：`src/workspace.js:729-735` ✓
- `TAB_FERRE_DOWNLOAD_BYTES` 默认 209715200、上限 1073741824；`TAB_FERRE_DOWNLOAD_TTL_MS` 默认 604800000：`src/lifecycle.js:2-6,42-46` ✓
- 守卫：Agent 标签内页面自发下载按因果判定（`click`/`tap`/`dblclick`/`Enter` 后 2s，`TAB_FERRE_DOWNLOAD_CAUSE_MS`）；拦截 → `download_blocked`（`cause`/`tab`）+ 交回人工；无法判定 → `download_unattributed`（`ambiguous_tab`/`unmatched_path`）并保留：`extension/managed-tabs.js:50-88,446-561` ✓
- 下载目录 `downloads/<session>/`、超限 `FILE_TOO_LARGE`、超时 `DOWNLOAD_TIMEOUT`：`src/files.js:159-164`、`src/workspace.js:698-700,736-738` ✓

**结论：文档与实际契约一致，未发现偏离。** 唯一措辞风险是任务书 AC「被守卫的下载 → 明确错误码」——文档明确「无法判定的下载放行并记 `download_unattributed`」，即不存在一条统一的错误码；这是 AC 口径问题，不是实现缺陷（同 §7 非阻塞②）。

## 6. 环境阻塞（未解除，两条）

### 阻塞 A：`TAB_FERRE_FILES` 未到达真机宿主，`download` 一律 503 `UNAVAILABLE`

证据（21:14）：

1. 占用 `/Users/lvhao/.tab-ferre/host.sock` 的是 pid 95769，父进程是 Chrome 的 `native-launcher.cjs`，不是 launchd 守护进程；`ps eww -p 95769` 中没有任何 `TAB_FERRE_*`。
2. `launchctl getenv TAB_FERRE_FILES` = `1`；plist（20:07:10 修正后）`ProgramArguments` = `... tab-ferre.js native-host`，job 环境里有 `TAB_FERRE_FILES => 1`——但这些只对 launchd 自己拉起的进程有效，当前宿主由 Chrome 拉起。
3. Chrome pid 35811 从 **2026-12-11 13:02:46** 起未重启；20:46 新起的宿主仍继承 Chrome 的旧环境，所以 `filesEnabled=false`。
4. 旁证：`daemon.log` 的 190 条 `Invalid command or arguments` 全部停在 20:07:08（plist 修正前），之后无新增。

影响：`download` 一律 503；F1–F4 的路径越界连 `safeFilename` 都走不到（门禁在 `src/workspace.js:660`，早于 `:664`），因此「path 越界被拒」当前**无法验证**。

已做的修正：`launchctl setenv TAB_FERRE_FILES 1` + plist `serve` → `native-host`。**待 Chrome 彻底退出重开生效。**

### 阻塞 B：扩展→页面通道挂死

症状：`snapshot`/`get`/`read` 一律 20s `OUTCOME_UNKNOWN`；`open`/`list`/`close`/`dialog status`/`errors` 正常；`status` 报扩展在线。

已排除：Chrome 无崩溃转储、无窗口遮挡、浏览器主线程空闲、扩展已启用、doctor 绿、runtime 与 main 逐字节一致、CDP 与 renderer 正常（`dialog status`/`errors` 走 `debugger.attach` 均毫秒级）。

定位：只有扩展→页面通道挂死——`chrome.tabs.sendMessage`（`extension/managed-tabs.js:731`）与 `chrome.scripting.executeScript`（`:742`）不回调，直到扩展自身 Command 计时器（~20s）中止。`touch` 扩展文件不会触发重载；必须在 `chrome://extensions` 手动 Reload 或重启 Chrome。

### 解除步骤（下一次验收直接用）

```sh
launchctl getenv TAB_FERRE_FILES          # 必须输出 1
# 彻底退出 Chrome（Cmd+Q，确认无残留进程）后重开
pgrep -f 'Google Chrome$'                 # 重开后应只有新 pid
# 新宿主必须带上变量：
ps eww -p "$(pgrep -f 'tab-ferre.js native-host' | head -1)" | tr ' ' '\n' | grep TAB_FERRE_FILES
# 通道恢复：
tab-ferre status --json                   # online/extension true
tab-ferre open http://127.0.0.1:18270/dl.html
tab-ferre snapshot                        # 不再 OUTCOME_UNKNOWN
# 然后：node fixtures/t5/server.mjs & 用同一 fixture 重跑 §4 矩阵
```

任一步不满足就停手上报，不在环境上继续耗。

## 7. 非阻塞清单

① **owner 长度**：任务模板给 `rd-t5-20261214`（14 字符），host `src/host.js:22` 要求 20–100，直接 403 `FORBIDDEN`「Missing client identity」。本轮改用 `rd-t5-20261214-qa-verify`。期望：模板 owner 示例改 ≥20 字符，或报错文案提示长度约束。复现：`TAB_FERRE_OWNER=rd-t5-20261214 tab-ferre list`。

② **AC 口径与文档冲突**：任务书 AC「被守卫的下载 → 明确错误码」暗示下载动作应返回错误；文档与实现是「拦截 → `download_blocked` 审计 + 交回人工」「无法判定 → 放行 + `download_unattributed`」。期望：AC 改成「被拦截的下载不留文件且会话交回人工；无法判定的下载留审计」，或产品改为返回错误码。位置：`docs/reference.zh-CN.md:348`、`extension/managed-tabs.js:549-561`。复现：G1/G2 真机复验后对照 AC。

## 8. 遗留与无法验证项

- **全部 happy path / 限额 / 并发 / 清理 / 归属守卫（N1–N3、F5–F8、C1–C2、K1–K2、G1–G2）**：只能等 Chrome 重启后真机验。
- **F1–F4 路径越界**：需 `filesEnabled=true` 才能越过 503 门禁。
- **G1/G2 的「文件是否真的不在磁盘」**：需真机跑完再查沙箱与 `~/Downloads`。
- **本轮未启动 fixture server、未创建任何浏览器会话**，无清理残留。

## 9. 清理记录

- 未启动 `fixtures/t5/server.mjs`，端口 18270 未占用。
- 未创建/关闭任何浏览器会话（`activeSessions:1` 是他人会话，未触碰）。
- 临时文件仅 `/tmp/f9-timeout.json`（F9 复现输入）。
