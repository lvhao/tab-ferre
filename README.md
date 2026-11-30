<p align="center">
  <img src="assets/logo.png" alt="TabFerre" width="460">
</p>

# TabFerre

**让 Agent 在你日常的 Chrome 里使用后台标签，而不是另起一个浏览器。**

TabFerre 是一个 MCP 插件与 Agent skill：Chrome 扩展在用户日常 Chrome 中创建后台标签并分组，本地 native host 负责路由、日志与控制权，CLI 与 stdio MCP 共用同一个 host。不含模型，不导出 Cookie，也不接管已有标签。

- 一条用户消息 = 一个**轮次** = 一个 Chrome 标签组，最多 10 个后台标签
- 不抢窗口焦点；登录、验证码交还用户，也可从页面边缘随时**人工接管**
- 多个 Agent 各有租户，会话与标签互不可见
- 不适合批量抓取、绕过风控或无人值守的账号操作

> **发布准备中**：npm 与 Chrome 商店尚未上线，当前用源码安装；发布后入口为 `npx -y tab-ferre@latest setup`。

## 安装

要求 macOS / Linux、桌面 Chrome 120+、Node.js 22+；Windows native host 尚未支持。

交给 Agent：把 [INSTALL.md](INSTALL.md) 发给它，或直接说「帮我安装 TabFerre，需要 Chrome 授权时交给我」。

源码安装：

```sh
npm ci
node bin/tab-ferre.js setup
```

然后在 `chrome://extensions` 开启「开发者模式」，加载 `~/.tab-ferre/chrome-extension`。客户端注册、私有 Node 与故障处理见 [INSTALL.md](INSTALL.md)。

## 使用

`tab-ferre` 指已安装的 CLI；源码目录用 `node bin/tab-ferre.js`。

```sh
tab-ferre open https://example.org "查资料" --new-round
tab-ferre snapshot SESSION
tab-ferre click SESSION REF
tab-ferre round-end
```

首次 `open` 传 `name` 和 `--new-round` 创建 `✨️ name` 分组；`snapshot` 发布元素引用，导航或文档变化后需重新快照；`handoff` 或页面边缘入口把标签交给用户；`round-end` 关闭本轮 Agent 标签。

装好后也可以直接对 Agent 说「用 TabFerre 打开 …」。更新用 `tab-ferre update --json`。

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
