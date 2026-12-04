# 安装 TabFerre —— 给 Agent 的说明

[English](INSTALL.md) · [简体中文](INSTALL.zh-CN.md)

当用户要求安装、连接、修复、更新或卸载 TabFerre 时，由你执行这些命令。先完成本地步骤，再把 Chrome 的确认交给用户；用户确认后继续验证。

## 平台支持

TabFerre 支持 macOS、Linux 与 Windows + 桌面 Chrome 120+。macOS 和 Linux 上的 native host 是每用户 manifest 加可执行 wrapper；Windows 上是当前用户 `HKCU` 注册表项，指向 manifest 和 `.cmd` launcher，注册覆盖 Chrome、Edge、Brave 和 Chromium，不需要管理员权限。npm 包声明了 `os: ["darwin", "linux", "win32"]`。扩展界面跟随 Chrome 的界面语言；本文档提供中英两版（`tab-ferre install-guide --zh-CN`）。

## 安装

1. 检查操作系统和 `node --version`。native host 注册支持 macOS、Linux 与 Windows。
2. Node.js 22+ 且 npx 可用时，执行：

   ```sh
   npx -y tab-ferre@latest setup --json
   ```

   Node 缺失或过旧时，运行本发行版的 bootstrap：macOS/Linux 用 [`bin/bootstrap.sh`](bin/bootstrap.sh)，Windows 用 [`bin/bootstrap.cmd`](bin/bootstrap.cmd)（通过 PowerShell 运行 `bootstrap.ps1`）。它会从 nodejs.org 下载 Node 24、校验 SHA-256，并私有安装到 `~/.tab-ferre/node`（Windows 为 `%USERPROFILE%\.tab-ferre\node`），然后运行同样的 setup。macOS/Linux 需要 curl、tar 和 SHA-256 工具；Windows 需要 PowerShell 5+ 和 .NET 的 `Expand-Archive`。请使用与本文档相同可信发行版或仓库中的 bootstrap。不需要 sudo、管理员提权、替换全局 Node 或修改 shell profile。
3. 解析 JSON。`ok: true` 表示本地安装完成；`ready: true` 表示浏览器连接和所选客户端注册都已就绪。setup 会安装运行时、native host 和 skill，并注册检测到的 Agent 客户端（CLI、桌面和 IDE）。`--client <id>[,<id>]` 或 `--client none` 指定范围；id 列表见 setup 输出和 `src/client-config.js`。
4. 按顺序处理每个 `next` 项：
   - `actor: agent`：修复或重试报告的本地步骤。客户端注册失败时，检查 `clients`，使用其中的可执行文件/参数数组或返回的 `mcp` 配置；保留无关的客户端设置。
   - `actor: human`：用可用的已批准浏览器路径打开返回的 Chrome URL，然后交给用户完成 Chrome 的安装/权限确认。问题只限定在这个确认上。Chrome 未运行时，带 `--open-extension-page` 的 setup 会尝试开启开发者模式、打开 `chrome://extensions` 并复制解压目录；用户仍需选择目录并确认。
   - store URL 和 ID 来自安装器。没有配置 store ID 的发行版会返回解压目录和开发者模式交接；这是开发构建，不是已完成的商店发行。
5. 后续 shell 调用使用返回的绝对 `mcp.command` 作为 Node、`mcp.args[0]` 作为已安装 CLI 路径。私有 Node 也适用。运行该 CLI 的 `start`，再运行 `doctor --json`；doctor 必须返回 `ok: true`。客户端可能需要重载 MCP 连接后才会出现新工具。
6. 用 CLI 或新出现的 MCP 工具验证一次真实浏览器操作：打开 `https://example.org`，新建名为 `验证安装` 的轮次，快照并确认标题，然后结束轮次。只有成功时才结束；否则报告确切的剩余交接/错误。不要仅凭 setup 的退出码声称成功。

setup 可重复运行。并发安装或未完成的浏览器任务会返回 `UPDATE_BUSY`；完成自己的任务后重试，不要动其他 Agent 或用户接管的标签。`HOST_MIGRATION_REQUIRED` 表示旧 host 不支持维护流程：让用户完成工作并退出 Chrome，在 Chrome 关闭时运行 setup，再打开 Chrome 验证。提前重启 Chrome 只会再次启动旧 host。

## 更新与修复

已发布的 npm 安装默认开启本地自动更新；源码安装默认关闭。`setup --auto-update` 或 `setup --auto-update=false` 可显式设置。

Chrome 运行时，host 每天最多检查一次发行版；网络失败后每小时重试。下载使用 npm 官方 registry 的精确稳定版本，并校验完整性、禁用安装脚本。有活动标签时推迟激活；空闲安装会在一分钟左右应用待定更新。所有受管标签（包括人工接管的标签）都必须结束。Chrome 关闭时没有计划任务。

手动更新时，运行已安装 CLI 的 `update --json`。`state: deferred` 表示下载已就绪，激活会等待空闲；`state: previous_failure` 表示上次安装或启动失败后自动更新器保留了可用版本，检查 `~/.tab-ferre/updates.json` 并修复后再手动重试。重跑 `npx -y tab-ferre@latest setup --json` 也会修复集成文件并刷新 skill。

上一版运行时会保留。激活失败会恢复它；新 host 在初始化 socket 前退出时，稳定的 native launcher 也会恢复它。扩展与本地程序会协商协议版本，因此兼容的发行版本号可以不同。`VERSION_MISMATCH` 表示双方协议不一致：自动更新不会跨协议，升级方式是重跑 `npx -y tab-ferre@latest setup --json`。安装器通过一次性的 protocol-1 预留停掉旧 host、激活新运行时，然后返回 `needs_human` 与 `RELOAD_UNPACKED_EXTENSION`（开发版）或 `UPDATE_STORE_EXTENSION`（商店版），因为仍在运行的扩展已被拒绝。重载或更新扩展后重跑 `doctor`。商店扩展通过 Chrome 更新；解压的开发版仍需人工重载。重载扩展会清空标签绑定，升级前打开的会话会变 `closed`，需要重新 `open`。保留的 `runtime.previous` 只回滚本地程序，不回滚已重载到新协议的扩展。

## 卸载

用户要求移除 TabFerre 时，运行已安装 CLI 的 `uninstall --json`（或 `npx -y tab-ferre@latest uninstall --json`）。该命令会移除 native host manifest、wrapper 和 Windows 注册表项、解压扩展目录、Agent skill，以及检测到的 MCP 客户端中的 `tab-ferre` 条目。有受管浏览器任务进行中时会拒绝执行（`UPDATE_BUSY`）。加 `--keep-state` 可保留 `~/.tab-ferre` 下的日志、会话和运行时。

完成后告诉用户在 `chrome://extensions` 移除 TabFerre 并重启 Chrome；CLI 无法移除运行中浏览器里的扩展。如果是全局安装，再运行 `npm uninstall -g tab-ferre`。不要删除无关的 MCP 客户端设置。
