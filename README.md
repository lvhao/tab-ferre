<p align="center">
  <img src="assets/logo.png" alt="TabFerre" width="460">
</p>

# TabFerre

**让 Agent 在你日常的 Chrome 里使用后台标签，而不是另起一个浏览器。**

TabFerre 是一个 MCP 插件与 Agent skill：Chrome 扩展在你日常的 Chrome 中创建后台标签并分组，本地 native host 负责路由、日志与控制权，CLI 与 stdio MCP 共用同一个 host。不含模型，不导出 Cookie，也不接管已有标签。

## 优势

- **用你已登录的 Chrome**：复用现有配置文件、插件和登录态，不用另起一个干净的 Chromium。
- **后台并行**：一个轮次最多 10 个后台标签，不抢窗口焦点，也不接管你已有的标签。
- **轮次即分组**：一条用户消息对应一个 `✨️` 标签组，结束时关闭 Agent 标签并移除分组。
- **人机接力**：登录、验证码或确认交给用户，点「交还 Agent」后继续，不必重跑任务。
- **多 Agent 隔离**：MCP 进程各有租户，CLI 可用 `TAB_FERRE_OWNER` 分开，会话与标签互不可见。
- **本地闭环**：host 只走本机 socket，没有监听端口；页面内容与截图只发给已接入的 Agent 客户端。

TabFerre 不是独立沙箱浏览器、远程浏览器服务或带模型的浏览 Agent，也不用于批量抓取、绕过风控或无人值守的账号操作。

## 安装

要求 macOS / Linux、桌面 Chrome 120+、Node.js 22+；Windows native host 尚未支持。

**交给 Agent**：把 [INSTALL.md](INSTALL.md) 发给它，或直接说「帮我安装 TabFerre，需要 Chrome 授权时交给我」。

**手动安装**：

```sh
npx -y tab-ferre@latest setup
```

setup 会安装本地运行时、native host 和 skill，并自动注册检测到的 Codex、Claude Code、Claude Desktop、Cursor、Windsurf、VS Code、Gemini CLI、Qwen Code、Trae、Qoder、CodeBuddy 等 20 余个客户端；完整列表与手动配置见 [docs/reference.md](docs/reference.md)。

Chrome 扩展商店尚未上线，setup 会返回本地扩展目录（默认 `~/.tab-ferre/chrome-extension`）：在 `chrome://extensions` 开启「开发者模式」并加载该目录。加 `--open-extension-page` 时（需 Chrome 已退出），setup 会自动开启开发者模式、打开扩展页并把目录复制到剪贴板，你只需点「加载已解压的扩展程序」并选中目录。私有 Node、客户端注册失败与 `UPDATE_BUSY` 等处理见 [INSTALL.md](INSTALL.md)；更新用 `tab-ferre update --json`。

## 使用

`tab-ferre` 指已安装的 CLI，源码目录用 `node bin/tab-ferre.js`；`SESSION` 是 `open` 返回的会话 ID。

```sh
tab-ferre open https://example.org "查资料" --new-round
tab-ferre snapshot SESSION
tab-ferre click SESSION REF
tab-ferre round-end
```

- `open`：首次传 `name` 和 `--new-round` 创建 `✨️ name` 分组；同一轮的后续 `open` 自动并入。
- `snapshot`：发布页面语义结构与元素引用；导航或文档变化后引用失效，需重新快照。
- `handoff`：把标签交给用户，也可以由用户从页面边缘接管；交还后 Agent 重新快照。
- `round-end`：关闭本轮 Agent 标签并移除分组；人工接管的标签只解除分组、不关闭。

装好后直接对 Agent 说「用 TabFerre 打开 …」即可。

## 安全

- 只操作 TabFerre 创建的标签，不接受任意 tab ID、CDP 指令、任意 JavaScript 或 Cookie 读取。
- 密码、OTP、支付字段不导出；状态、日志和截图只留在本机 `~/.tab-ferre`。
- 验证码、登录和文件选择交给人处理，不承诺绕过站点风控。

## 文档

- [INSTALL.md](INSTALL.md)：安装、修复与升级
- [docs/reference.md](docs/reference.md)：完整命令、MCP 约定、生命周期、权限、错误码与常见问题
- [CONTEXT.md](CONTEXT.md)：租户、轮次、会话、控制权、快照
- [skill/GUIDE.md](skill/GUIDE.md)：Agent 操作手册
- [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md)：Chrome 商店发布准备

## 开发

```sh
npm start   # 安装或刷新本地运行时
npm test    # 单元与集成测试，不连接真实 Chrome
```
