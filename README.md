<p align="center">
  <img src="assets/logo.png" alt="TabFerre" width="460">
</p>

# TabFerre

**让 Agent 在你日常的 Chrome 里使用后台标签，而不是另起一个浏览器。**

TabFerre 是一个 MCP 插件与 Agent skill：Chrome 扩展负责新建、分组和操作标签，Chrome 拉起的本地 native host 负责路由、日志与控制权，CLI 与 stdio MCP 通过本机 socket 使用同一个 host。它不含模型，不导出 Cookie，也不会接管你已有的标签。

常见的浏览器自动化会另起一个干净的 Chromium，登录态、插件和设置都要重来。TabFerre 直接使用你的日常 Chrome：Agent 在新建的后台标签里工作，你随时可以接管。

> **发布准备中**：npm 包与 Chrome 商店尚未上线。当前用源码安装（`npm ci` + `node bin/tab-ferre.js setup`）；发布后入口为 `npx -y tab-ferre@latest setup`。发布项见 [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md)。

## 定位

| 维度 | 说明 |
| --- | --- |
| 适合 | 让 Agent 在已登录的日常浏览器里查资料、读页面、填表、截图 |
| 不适合 | 批量抓取、绕过站点风控、无人值守的账号操作 |
| 隔离 | 一条用户消息 = 一个**轮次** = 一个 Chrome 标签组，最多 10 个后台标签；多个 Agent 各有租户，互不可见 |
| 人的位置 | 登录、验证码或确认交给用户；页面边缘可随时「人工接管」/「交还 Agent」 |
| 不是 | 独立沙箱浏览器、远程浏览器服务、带模型的浏览 Agent |

## 快速开始

要求：macOS / Linux、桌面 Chrome 120+、Node.js 22+。Windows native host 尚未支持。

**交给 Agent**：把 [INSTALL.md](INSTALL.md) 发给它，或说：

> 帮我安装 TabFerre，自动完成本地安装和 Agent 接入，需要 Chrome 授权时交给我，之后继续验证。

**自己装**（npm 发布前用源码）：

```sh
npm ci
node bin/tab-ferre.js setup
```

在 `chrome://extensions` 开启「开发者模式」，加载 `~/.tab-ferre/chrome-extension`。随后验证：

```sh
node "$HOME/.tab-ferre/runtime/bin/tab-ferre.js" doctor
node "$HOME/.tab-ferre/runtime/bin/tab-ferre.js" open https://example.org "验证安装" --new-round
node "$HOME/.tab-ferre/runtime/bin/tab-ferre.js" snapshot SESSION
node "$HOME/.tab-ferre/runtime/bin/tab-ferre.js" round-end
```

客户端注册、私有 Node、`UPDATE_BUSY` / `HOST_MIGRATION_REQUIRED` 等处理见 [INSTALL.md](INSTALL.md)。

## 用法

装好后直接对 Agent 说「用 TabFerre 打开 …」。CLI 执行同一条工作流：

```sh
tab-ferre open https://example.org "查资料" --new-round
tab-ferre snapshot SESSION
tab-ferre click SESSION REF
tab-ferre round-end
```

- **轮次**：一条用户消息对应一个轮次；首次 `open` 传 `name` 和 `--new-round`，创建 `✨️ name` 标签组（默认折叠），后续标签自动并入。
- **快照**：`snapshot` 发布页面语义结构与元素引用；导航或文档变化后引用失效，重新快照再操作。
- **接管**：`handoff` 或页面边缘入口把标签交给用户；交还后 Agent 需重新快照。
- **结束**：`round-end` 关闭本轮 Agent 标签；人工接管的标签只解除分组、不关闭。

完整命令、MCP 工具、错误码与环境变量见 [docs/reference.md](docs/reference.md)；Agent 操作手册见 [skill/GUIDE.md](skill/GUIDE.md)。

## 能做什么

| 类别 | 能力 |
| --- | --- |
| 标签与轮次 | 后台打开、命名分组、子标签继承、轮次回收 |
| 观察 | AX 快照与 `--since` 增量、`read`、`get`、`find`、`wait` |
| 交互 | 点击、输入、按键、悬停、拖拽、滚动、选择、勾选 |
| 批量 | `run` 一次最多 20 个顺序动作，首个失败即停 |
| 采集 | 截图（视口/整页/标注）、PDF |
| 模拟 | 视口、设备、地理位置、离线、媒体、请求头、凭据 |
| 诊断 | `inspect`（logs/AX/console/errors）、`doctor` |

## 安全边界

- host 只通过 `~/.tab-ferre/host.sock`（`0600`）接受本机请求，没有监听端口；扩展经 Chrome native messaging 连接，绑定本机扩展 ID。
- 只操作 TabFerre 创建的标签，不接受任意 tab ID、CDP 指令、任意 JavaScript 或 Cookie 读取。
- 页面由 Chrome 原生无障碍树描述；密码、OTP、支付字段不导出 `value`。验证码、文件选择和登录交给人。
- 动作日志不保存填入参数；状态、日志和截图留在本机 `~/.tab-ferre`，不上传到 TabFerre 服务。
- 高危站点默认使用拟人输入节奏；它只让输入分布更接近真人，不承诺绕过风控。
- 仅支持日常 Chrome 配置与普通窗口；不支持隐身模式，Arc/Brave 未经认证。

## 更新

```sh
tab-ferre update --json
```

npm 安装默认开启自动更新：Chrome 运行时每天最多检查一次，有受管标签时延后切换，保留上一版可回滚；源码安装默认关闭。详见 [INSTALL.md](INSTALL.md)。

## 开发

```sh
npm start   # 安装或刷新本地运行时
npm test    # 单元与集成测试，不连接真实 Chrome
```

领域词汇见 [CONTEXT.md](CONTEXT.md)；架构、动作清单与人工验收见 [docs/reference.md](docs/reference.md)。
