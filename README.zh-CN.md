<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="340">

# TabFerre

### 让 Agent 用你日常的 Chrome，而不是再开一个浏览器

**浏览在新后台标签里完成，按轮次收进一个分组，登录和验证码随时人工接管。**<br>
Agent 打开、读取、点击、填表、截图，都不抢你的窗口焦点；<br>
本机 host 只走本地 socket——不监听端口、不导出 Cookie。

![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=black)
![Chrome](https://img.shields.io/badge/Chrome-120%2B-111111)
![MCP](https://img.shields.io/badge/MCP-stdio-111111)
![npm](https://img.shields.io/badge/npm-0.1.1-CB3837?logo=npm&logoColor=white)

[快速开始](#快速开始) · [核心能力](#核心能力) · [MCP 客户端](#mcp-客户端) · [CLI 参考](#cli-参考) · [更新与维护](#更新与维护) · [故障排查](#故障排查) · [文档](#文档链接)

</div>

[English](README.md) · [简体中文](README.zh-CN.md)

> **发布状态**：npm 已发布 0.1.1；Chrome Web Store 尚未发布，扩展需按第 2 步用开发者模式加载。

## TabFerre 是什么

TabFerre 是一个 MCP 插件：Agent 的浏览命令经 CLI 或 stdio MCP 投递到**你日常 Chrome 的新后台标签**里执行，不另起浏览器实例。

- **不另起浏览器**：不启动独立 Chromium、不聚焦窗口、不动你已打开的标签；所有操作都发生在扩展创建的后台标签里。
- **每个请求一个「轮次」**：同一条用户消息打开的标签自动收进同一个 `✨️` Chrome 标签组（默认折叠，每轮最多 10 个并发标签），处理完 `round-end` 一键关闭并移除分组。
- **语义快照，而不是裸 DOM**：扩展通过 `chrome.debugger` 读取 Chrome 原生无障碍树，快照给出角色、名称和控件状态；点击、填表、等待都基于快照引用并在操作前重新校验，不开放任意 JavaScript。
- **人机边界清晰**：登录、验证码、高危写入，在页面边缘点「人工接管」交给用户，用完点「交还 Agent」，Agent 重新快照继续；接管期间 Agent 不能操作该标签，其他标签不受影响。

**适合你**：常驻的 AI Agent（Claude Code、Codex 等 MCP 客户端）需要查资料、读页面、填表单，而你不想让它另开一个浏览器实例或抢你的前台。
**不适合**：无头批量抓取、绕过站点风控、纯 CI 场景——TabFerre 跑在真人日常 Chrome 里，验证码和登录本来就要交给人。

支持 **macOS 与 Linux + 桌面 Chrome 120+**；**Windows 尚未支持**（native host 注册与可执行 launcher 未实现），需要 **Node.js ≥22**。扩展界面跟随 Chrome 的界面语言，文档提供中英两版。

## 快速开始

**1 · 选择安装方式。**

**自动安装（推荐）**：一条命令从 npm 获取最新版，自动准备依赖并完成本地安装配置：

```sh
npx -y tab-ferre@latest setup
```

**手动从源码安装（开发或修改代码时）**：取得本仓库源码，在含 `package.json` 的目录依次执行：

```sh
npm ci
node bin/tab-ferre.js setup
```

`npm ci` 按 `package-lock.json` 安装项目依赖；`node bin/tab-ferre.js setup` 再用当前源码执行安装配置。

两种方式都会安装运行时、Chrome native host 和 skill，并自动注册/配置检测到的主流 MCP 客户端（Codex、Claude Code、Cursor、Windsurf、Gemini CLI、VS Code、Zed 等）。需要指定客户端时，在 `setup` 后加 `--client auto|none|id[,id]`（例如 `--client codex,claude`，跳过注册用 `--client none`）；Agent 执行安装时加 `--json` 读取结构化结果。

setup 安装完成后退出，按下一步加载并启用扩展即可使用。

**2 · 加载 Chrome 扩展。** 打开 `chrome://extensions`，开启「开发者模式」→「加载已解压的扩展程序」，选择 setup 返回的目录（默认 `~/.tab-ferre/chrome-extension`）。setup 加 `--open-extension-page` 可代劳这一步：它会打开 `chrome://extensions`、尝试开启开发者模式，并尝试把扩展目录复制到剪贴板。

**3 · 验证浏览器操作。** 不用自己敲命令：对已连接 MCP 的 Agent 说一句话即可，例如：

> 用 TabFerre 打开 https://example.org 并快照，验证安装是否正常

Agent 会按轮次完成 `open` → `snapshot` → `round-end`。snapshot 能读到页面标题、round-end 正常收尾，即完成基本验收。

如果 Agent 会话是在安装前开的，先重载 MCP 连接或重开会话，工具列表出现 `tab_ferre_*` 后再试（见 [MCP 客户端](#mcp-客户端)）。

两种安装方式都一样：setup 已把 MCP 入口指向安装好的运行时，直接对 Agent 说上面这句话即可。Chrome 未运行时，`open`/`start` 会自动启动 Chrome 并等待扩展连接（默认 30 秒，`TAB_FERRE_CHROME_WAIT_MS` 可调）；`status`、`list`、`doctor` 不会启动浏览器。

## 核心能力

### 轮次：带分组的后台标签

| 做什么 | 怎么做 |
| :-- | :-- |
| 新开一轮 | `open URL "轮次名" --new-round`，标签组标题为 `✨️ 轮次名`（默认折叠） |
| 并入当前轮 | 继续 `open URL "名字"`；同轮最多 10 个并发标签 |
| 结束一轮 | `round-end`：关闭本轮 Agent 标签并移除分组；人工接管的标签只解除分组、不关闭 |

### 快照与语义操作

Agent 每次操作都基于显式快照，只有 `snapshot` 发布可操作引用；导航、接管或页面变化后重新快照，不会拿旧引用误操作。

### 人工接管

| 场景 | 做法 |
| :-- | :-- |
| 登录、验证码、高危写入 | `handoff SESSION`，或在页面边缘点「人工接管」 |
| 交还 | 用户在页面边缘点「交还 Agent」，Agent 重新 `snapshot` |

页面边缘有一个紧凑浮动入口：蓝色为 Agent 控制，琥珀色为人工接管，可拖动位置并避让文字。接管发生在每个标签的操作边界：已执行的动作不撤销，排队的动作执行前先检查控制权。只有用户点「交还 Agent」才能继续。

### 高危站点拟人输入

对默认名单里的 60 余个国内站点，TabFerre 默认启用拟人输入，让输入节奏落在真人分布内；验证码、滑块和登录仍需人工接管，不承诺绕过站点风控。

### 截图、PDF 与诊断

截图、PDF、动作日志与 AX 树、console / 未捕获错误、设备与网络仿真、对话框，都按会话操作。截图与 PDF 不覆盖已有文件；TabFerre 不自动录屏，需要核对 Agent 做过什么时看 `inspect --sections logs`（不含填入的参数值）。

### 信任边界与数据留存

- 只走本机 socket（`~/.tab-ferre/host.sock`），不监听网络端口；不导出 Cookie，动作日志不上传远程服务。
- 只操作扩展创建的标签：不接受任意 tab ID、CDP 命令、Cookie 读取或 JS 求值；每个会话绑定单一来源。
- `keys.json` 等价于 CLI 身份，可代表客户端操作标签，不要外传；动作日志不保存填入的参数，但**标题与 AX 名称可能含敏感信息**。
- 使用日常普通窗口；不支持隐身模式，Arc / Brave 等 Chromium 分支未经认证。

## MCP 客户端

setup 自动注册/配置检测到的主流 MCP 客户端（范围见[快速开始](#快速开始)），通常无需手动配置。自动注册未覆盖或失败时，用 setup 返回的 `mcp.command`（Node 绝对路径）与 `mcp.args[0]`（CLI 绝对路径）接入，JSON 示例与 Codex / Claude Code 命令见 [docs/reference.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.md) 的「MCP 客户端」一节。配置后重载 MCP 连接（没有该入口就重启客户端），工具列表出现 `tab_ferre_*` 即接入成功；Agent 侧轮次约定见 reference.md 的「MCP 操作约定」一节。

## CLI 参考

完整命令参考见 [docs/reference.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.zh-CN.md)：「命令」一节按用途列出 CLI 与 MCP 入口，「YAML 流程」一节说明内置流程；源码目录用 `node bin/tab-ferre.js` 代替 `npx -y tab-ferre`。

## 更新与维护

- **源码更新**：依赖未变时重跑 `node bin/tab-ferre.js setup`；依赖变了先 `npm ci`；改了扩展代码再在 `chrome://extensions` 重载扩展。
- **npm 安装（0.1.1 已发布）**：运行 `npx -y tab-ferre@latest update` 更新，或重跑 `npx -y tab-ferre@latest setup` 修复安装与重新接入客户端。npm 安装默认开启本地自动更新（Chrome 运行时每天最多检查一次），源码安装默认关闭，可用 `setup --auto-update[=false]` 设置。
- **自检**：`doctor` 做只读自检并给出修复命令，详见 [docs/reference.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.zh-CN.md)。
- **卸载**：先运行 `npx -y tab-ferre uninstall` 移除 native host、扩展目录、skill 和 MCP 客户端配置；然后在 `chrome://extensions` 移除 TabFerre 并重启 Chrome。加 `--keep-state` 可保留 `~/.tab-ferre` 下的日志、会话和运行时。

## 故障排查

| 现象 | 处理 |
| :-- | :-- |
| `doctor` 有未通过项 | 按它给出的命令处理；它检查 Node、state、host、构建、扩展、native host 和 skill |
| 扩展未连接，或提示需要更新连接信息 | 确认正确 Chrome 配置文件里已安装并启用扩展；开发版在 `chrome://extensions` 重载；仍失败时运行 setup 修复 native host。只启用一个 TabFerre 扩展实例 |
| 安装提示 `UPDATE_BUSY` | 等其他安装结束或当前浏览器任务完成后重试；不强制关闭其他 Agent 或人工接管的标签 |
| 升级旧版提示 `HOST_MIGRATION_REQUIRED` | 任务结束后退出 Chrome，在 Chrome 关闭时运行 setup，完成后再打开验证 |
| Chrome 限制了网页访问 | 在 Chrome 的扩展详情里把「网站访问权限」设为「在所有网站上」 |
| 服务无法启动 | 查看 `~/.tab-ferre/host.log`（自定义状态目录时看 `TAB_FERRE_HOME` 下的同名文件） |
| MCP 找不到命令 | 使用 [MCP 客户端](#mcp-客户端)小节里的绝对路径配置 |

## 文档链接

| 文档 | 内容 |
| :-- | :-- |
| [INSTALL.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/INSTALL.zh-CN.md) | 给 Agent 的安装、修复、更新与卸载说明 |
| [docs/reference.zh-CN.md](https://github.com/lvhao/tab-ferre/blob/main/docs/reference.zh-CN.md) | 命令参考：命令分组、MCP 客户端接入、操作约定与常见问题 |
| [README.md](https://github.com/lvhao/tab-ferre/blob/main/README.md) | English README |

## License

本仓库暂未包含 LICENSE 文件或许可声明；分发或引用前请与作者确认。
