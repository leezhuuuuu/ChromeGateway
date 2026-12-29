# ChromeGateway

**把你已登录的浏览器，直接变成 AI Agent 可调用的本地 HTTP API 与动态 Skill 网关。**

无需写脆弱的 DOM 点击脚本、无需配置 MCP、无需手动管理 Token。只要浏览器开着，你的 Agent 就能通过 `http://127.0.0.1:18765` 复用你当前所有已登录网站的会话，并靠一次 `GET /skill` 自动学会插件的全部最新能力。

---

## 核心特性

- **Mode B（浏览器内代发，默认主力）**：在同源标签页 `MAIN` World（或无标签页时的后台 Service Worker + DNR）直接发起请求，天然复用 Chrome 真实 TLS 指纹、`HttpOnly` Cookie、`Origin/Referer` 与自动补全的可复用认证头；另支持在页面上下文执行 JS / 提取 DOM。
- **Mode A（全量凭证提取）**：一键获取任意站点的全量 Cookie（含 `HttpOnly` / 分片 Cookie）、被动嗅探缓存的认证头（`Authorization`、`X-Csrf-Token` 等）、`localStorage`/`sessionStorage` 与真实 UA，方便 Agent 自己写脚本并发拉取或下载大文件。
- **纯插件动态 `/skill`**：不依赖 MCP、不在本地磁盘维护业务文档。所有接口演进、录制笔记与自定义规则全部在浏览器插件内热更新，Agent 每次先 `GET /skill` 即可自动同步。
- **跨平台零预设运行时（macOS / Windows / Linux）**：基于 Chrome Native Messaging（开浏览器自动在线、关浏览器自动退出），由 Agent 根据新电脑已有环境（Node / Python / Go 等）现场生成轻量转发器并完成多浏览器注册，支持 **Chrome / Edge / Brave / Arc / Chromium**。
- **Popup + 原生侧边栏双形态**：内置暗色/亮色双主题、当前页鉴权透视、被动抓包浏览与一键转站点笔记、Markdown 编辑器和实时调用日志。

---

## 新电脑一键部署（直接发给你的 Agent）

在任何一台新的 macOS / Windows / Linux 电脑上，把下面这句提示词发给你的 AI Agent（如 Antigravity、Claude Code、Codex、OpenClaw 等），即可全自动完成下载、安装引导、建桥与连通验证：

```text
请帮我部署并安装 https://github.com/leezhuuuuu/ChromeGateway ，顺便把它的 skill 装到你自己的 skills 目录里，全部搞定并验证 http://127.0.0.1:18765/skill 连通。
```

---

## 🤖 给 AI Agent 的自动部署指令

> **如果你是正在帮用户部署本项目的 AI Agent，请立即读取完整安装与协议规范：**  
> `https://raw.githubusercontent.com/leezhuuuuu/ChromeGateway/main/skill/SKILL.md`（或本地仓库内 [`skill/SKILL.md`](skill/SKILL.md)）
>
> 请严格按 `skill/SKILL.md` 顺序一次完成以下 5 步，无需向用户重复询问已有规范：
> 1. **安装本地 Skill**：将 `skill/SKILL.md` 保存为你自己的 `chrome-gateway` 本地 Skill，确保后续所有新会话都能自动触发。
> 2. **下载插件包**：优先从 [Latest Release](https://api.github.com/repos/leezhuuuuu/ChromeGateway/releases/latest) 下载 `ChromeGateway-extension.zip`（兜底从 `main` 分支提取 `extension/`）解压到固定目录 `~/.chrome-gateway/extension/`（Windows：`%USERPROFILE%\.chrome-gateway\extension\`）。
> 3. **多浏览器加载引导**：确认用户想用的 Chromium 浏览器（Chrome / Edge / Brave / Arc / Chromium），为其打开插件目录并引导开启开发者模式加载已解压扩展（插件固定 ID：`aokdkmfjdhnnanohjogdjmffnacmohjk`）。
> 4. **现场自建 Native Messaging 桥接**：探测本机操作系统与可用运行时（优先 `node` > `python3` > `go` > `bun`，零第三方依赖），在 `~/.chrome-gateway/` 生成通用 HTTP↔Native Messaging 转发器与启动包装器、跑通自检，并注册到目标浏览器的 `NativeMessagingHosts`（macOS/Linux 写 JSON，Windows 写 `HKCU` 用户级注册表，免管理员）。
> 5. **验收连通**：提示用户刷新插件/重启浏览器一次后，请求 `GET http://127.0.0.1:18765/skill` 确认返回 `200 OK`；若遇任何异常直接按 `skill/SKILL.md` 第四节排错表自动定位修复。

---

## HTTP API 速览

详细参数与实时示例始终以 `GET http://127.0.0.1:18765/skill` 为准：

| 接口 | 模式 | 说明 |
| :--- | :---: | :--- |
| `GET /skill` | 动态自举 | 返回实时 Markdown 使用手册、当前打开的站点与已存站点笔记目录 |
| `GET /api/tabs` | 感知 | 列出浏览器当前打开的 HTTP/HTTPS 标签页 |
| `GET /api/auth?url=...` | **Mode A** | 获取目标站点全量 Cookie（含 `HttpOnly`）、嗅探认证头、Storage 与 UA |
| `POST /api/fetch` | **Mode B** | 在浏览器上下文（同源 Tab 或 SW+DNR）代发任意请求，支持原始二进制透传 |
| `POST /api/eval` | **Mode B+** | 在目标 Tab 执行 `async` JS，或免 `eval` 读取全局变量 / DOM 选择器 |
| `GET /api/requests?domain=...` | 探索 | 查看后台被动嗅探到的该域名近期 XHR/Fetch 接口轨迹 |
| `GET/PUT/DELETE /skills/:name` | 站点笔记 | 读写保存在插件 `chrome.storage.local` 里的站点接口笔记 |

---

## 仓库结构

```text
ChromeGateway/
├── extension/                       # Chrome MV3 插件源码（原生 ESM，零构建）
├── skill/SKILL.md                   # 跨平台冻结引导 Skill（含下载、建桥、排错全规范）
└── .github/workflows/release.yml    # 推送 v* tag 自动打包发布 ChromeGateway-extension.zip
```

## 安全说明

本项目定位为**个人本机自用工具**，插件拥有全站访问权限以便无摩擦调用任意已登录站点：
- 本地桥接严格仅监听 `127.0.0.1:18765`、不返回 CORS 头，且直接 `403` 拒绝携带外部网页 `Origin` 或 `Sec-Fetch-Site: cross-site` 的跨站请求；
- 插件 Popup 与侧边栏顶部均提供**一键全局总开关**（关闭后所有业务接口立即返回 `503`）及实时调用审计日志。
