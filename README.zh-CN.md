<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="320">

# TabFerre

**让 Agent 用你平时的 Chrome 干活；需要人做的事，它停下来交给你。**

<a href="https://github.com/lvhao/tab-ferre/blob/main/assets/demo.mp4"><img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/demo.gif" width="820" alt="TabFerre 演示：后台查资料与人工接管"></a>

<sub>10 秒预览 · 完整演示 42 秒，点击查看</sub>

<sub>演示使用虚构站点，不含真实账号或个人信息。</sub>

`macOS / Linux / Windows` · `Chrome 120+` · `Node.js 22+` · `MCP`

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

## 特性

- **还是你那个 Chrome，登录状态都在** —— 不用再装一个浏览器，不用重新登录，也不用导 Cookie。你平时怎么用，它就怎么用。
- **它在后台忙，你的窗口不受打扰** —— 每次任务的标签收在一个折叠起来的分组里，你可以继续做自己的事。任务结束，标签自动关掉，分组自动消失。
- **需要你的时候，它会停下来等** —— 碰到验证码或要登录，它先停手，把页面交给你。你处理完点一下，它就接着往下做，不用从头再来；交接成没成功，它也会告诉你。
- **它只是「用」网页，不往页面里塞自己的代码** —— 基于无障碍快照和原生输入，页面内只有固定的控制层。
- **风控严的站，它会放慢到人的节奏** —— 淘宝、小红书、BOSS 直聘这类站点，它点击和输入都更接近真人，而不是机械地飞速操作。

## 安装

需要 macOS、Linux 或 Windows、桌面 Chrome 120+、Node.js 22+。Windows 上的 native host 注册在当前用户 `HKCU` 下，不需要管理员权限。

### Agent 安装（推荐）

把下面这句话发给你正在用的 Agent（Claude Code、Codex、Cursor、Windsurf 等 MCP 客户端都可以）：

> 阅读 https://github.com/lvhao/tab-ferre/blob/main/INSTALL.md，按里面的步骤帮我安装 TabFerre。

Agent 会检查 Node、执行 `npx -y tab-ferre@latest setup`、注册它检测到的 MCP 客户端，并验证浏览器连接。你只需要在它把 Chrome 的「加载已解压的扩展程序」步骤交给你时确认一下。

### 人工安装

1. **安装本地程序**

   ```sh
   npx -y tab-ferre@latest setup
   ```

   源码安装则在仓库根目录运行 `npm ci && npm run setup`。

2. **加载 Chrome 扩展**

   打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `~/.tab-ferre/chrome-extension`。

3. **验证**

   对已连接的 Agent 说：

   > 用 TabFerre 打开 https://example.org 并快照，验证安装。

   工具列表出现 `tab_ferre_*` 即接入成功。若 Agent 会话早于安装，重载 MCP 连接或重开会话。

> Chrome Web Store 尚未发布，扩展目前以开发者模式加载。

## 用它

直接对 Agent 说人话：

> 用 TabFerre 打开两篇咖啡资料，各总结三条；遇到登录就叫我。

Agent 会：

1. 在后台标签打开两个站点，收进同一个 `✨ 查咖啡资料` 分组；
2. 快照页面，按元素引用点击和读取；
3. 遇到验证码自动把标签交给你，需要登录时也会交给你；
4. 结束后 `round-end` 关闭标签、移除分组。

## 常用能力

| 想做什么 | 对应操作 |
| :-- | :-- |
| 打开、跳转 | `open`、`navigate`、`back`、`forward` |
| 看懂页面 | `snapshot`（可操作引用）、`read`（正文）、`find`（按文字找元素） |
| 操作页面 | `click`、`fill`、`type`、`select`、`scroll`、`drag` |
| 等状态 | `wait`（时间 / 文字 / URL / 加载） |
| 留证据 | `screenshot`、`pdf`、`inspect`（动作日志） |
| 批量处理 | `run`（一次最多 20 步，支持 `for_each` 列表） |
| 批量标签与流水线 | `extract`、`open-many` / `read-many` / `close-many`、`workflow`（一次有界跨标签运行） |
| 保存凭据 | `auth`（加密保险库；grant、list、revoke） |
| 登录 | `login`（表单 ref 与风控识别）、`login_result`（成功 / 失败 / 挑战 / 未确认） |

### 凭据保险库

`tab_ferre_auth` 把密码用 32 字节主密钥加密后保存，主密钥放在系统钥匙串里（macOS `security`、Linux `secret-tool`）。状态在 `$TAB_FERRE_HOME/auth`：目录 `0700`、文件 `0600`；`vault.enc` 用 AES-256-GCM，`grants.json` 只存元数据，`audit.jsonl` 按 30 天或 10000 行轮转且用户名只存哈希。每条 grant 绑定一个精确 origin，默认 900 秒过期（60-3600）；同一 origin + 用户名会替换旧 grant；单 origin 1 条、全局 20 条。任何操作都不返回 secret。Windows v1 不支持；钥匙串不可用时 fail closed，不会回退明文。macOS 首次写入时主密钥会作为 `security` 的命令行参数短暂出现在 `ps` 里，密码本身永远不走 argv。

完整命令见 [命令参考](docs/reference.zh-CN.md)。

## 边界

- **适合**：查资料、读页面、填表单、整理信息。
- **不适合**：无头批量抓取、绕过站点风控、纯 CI。
- **文件工具需显式开启**：`tab_ferre_download` 与 `tab_ferre_upload` 默认关闭，host 以 `TAB_FERRE_FILES=1` 运行时才启用。上传只读取 `TAB_FERRE_UPLOAD_DIR`（`..`、指向别处的绝对路径和指出去的符号链接都会被拒），单次最多 10 个文件、每个 50MB、合计 200MB。
- 高风险站点默认启用拟人输入，但登录、验证码和滑块仍需你接管；不承诺绕过风控。
- 只在你的日常 Chrome 里运行；不支持隐身模式。
- `~/.tab-ferre/keys.json` 等同 CLI 身份，不要外传；动作日志不含填入值，但标题和页面文本可能敏感。

## 出问题

| 现象 | 处理 |
| :-- | :-- |
| 扩展未连接 | 确认已启用；在 `chrome://extensions` 重载；仍失败重跑 setup |
| 安装提示 `UPDATE_BUSY` | 等当前任务结束再试 |
| 升级提示 `HOST_MIGRATION_REQUIRED` | 退出 Chrome 后运行 setup，再打开 |
| setup 或 doctor 提示 `VERSION_MISMATCH` | 重载开发版扩展（或更新商店版），再跑 `doctor`；本地程序与扩展必须协议一致 |
| Chrome 限制网页访问 | 扩展详情 → 网站访问权限 → 在所有网站上 |
| 服务起不来 | 看 `~/.tab-ferre/host.log`；运行 `tab-ferre doctor` |

## 文档

[安装 / 修复 / 更新 / 卸载](INSTALL.zh-CN.md) · [命令参考](docs/reference.zh-CN.md) · [English](README.md)

## License

本仓库暂未包含 LICENSE 文件或许可声明；分发或引用前请与作者确认。
