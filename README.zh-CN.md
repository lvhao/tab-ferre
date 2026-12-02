<div align="center">

<img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/logo.png" alt="TabFerre" width="320">

# TabFerre

**让 Agent 用你日常的 Chrome，在后台标签里干活。**

不开第二个浏览器，不抢焦点，不导出 Cookie。Agent 打开、读取、点击、填表；登录和验证码一键交给你。

<a href="https://github.com/lvhao/tab-ferre/blob/main/assets/demo.mp4"><img src="https://raw.githubusercontent.com/lvhao/tab-ferre/main/assets/demo.gif" width="820" alt="TabFerre 演示：在 X 和小红书上工作"></a>

<sub>13 秒预览 · 完整演示 48 秒，点击查看</sub>

`macOS / Linux / Windows` · `Chrome 120+` · `Node.js 22+` · `MCP`

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

## 为什么用它

- **用你已登录的 Chrome。** 不迁移账号、不复制 Cookie，Agent 就是你日常浏览的那个身份。
- **不抢你的窗口。** 一条消息一个轮次，标签收进折叠的 `✨` 分组；`round-end` 自动关闭并移除分组。
- **人机边界清楚。** 遇到登录、验证码或高危操作，本轮分组会变橙、自动展开，工具栏图标出现 `✋` 角标；点「人工接管」，处理完点「交还 Agent」继续。
- **不开放任意脚本。** 基于语义快照的角色 / 名称操作，不执行任意 JS；host 只走本地 socket。

## 安装

需要 macOS、Linux 或 Windows、桌面 Chrome 120+、Node.js 22+。Windows 上的 native host 注册在当前用户 `HKCU` 下，不需要管理员权限。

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

> 用 TabFerre 打开 X 和小红书，看看今天大家在聊什么，各总结三条。

Agent 会：

1. 在后台标签打开两个站点，收进同一个 `✨ 看看今天在聊什么` 分组；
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

完整命令见 [命令参考](docs/reference.zh-CN.md)。

## 边界

- **适合**：查资料、读页面、填表单、整理信息。
- **不适合**：无头批量抓取、绕过站点风控、纯 CI。
- 高风险站点默认启用拟人输入，但登录、验证码和滑块仍需你接管；不承诺绕过风控。
- 只在你的日常 Chrome 里运行；不支持隐身模式。
- `~/.tab-ferre/keys.json` 等同 CLI 身份，不要外传；动作日志不含填入值，但标题和页面文本可能敏感。

## 出问题

| 现象 | 处理 |
| :-- | :-- |
| 扩展未连接 | 确认已启用；在 `chrome://extensions` 重载；仍失败重跑 setup |
| 安装提示 `UPDATE_BUSY` | 等当前任务结束再试 |
| 升级提示 `HOST_MIGRATION_REQUIRED` | 退出 Chrome 后运行 setup，再打开 |
| Chrome 限制网页访问 | 扩展详情 → 网站访问权限 → 在所有网站上 |
| 服务起不来 | 看 `~/.tab-ferre/host.log`；运行 `tab-ferre doctor` |

## 文档

[安装 / 修复 / 更新 / 卸载](INSTALL.zh-CN.md) · [命令参考](docs/reference.zh-CN.md) · [English](README.md)

## License

本仓库暂未包含 LICENSE 文件或许可声明；分发或引用前请与作者确认。
