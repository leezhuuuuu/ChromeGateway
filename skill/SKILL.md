---
name: chrome-gateway
description: Connect to the user's local ChromeGateway browser extension over HTTP to obtain cookies/tokens/headers/storage (Mode A), execute authenticated requests or JS inside logged-in browser tabs (Mode B), inspect open tabs or captured site APIs, and handle end-to-end installation, multi-browser setup, Native Messaging bridge creation, troubleshooting, and upgrades on macOS, Windows, and Linux.
---

# ChromeGateway（连接与部署引导）

本 Skill 只负责**建立客户端连接**与**全流程安装/排错**。所有具体业务 API、参数和站点笔记均由浏览器插件实时提供，**严禁凭旧记忆猜测接口参数**。

---

## 第一步：永远先连接并拉取插件实时文档

每次新会话准备使用浏览器能力时，先请求：

```bash
# macOS / Linux / Git Bash
curl -s http://127.0.0.1:18765/skill

# Windows PowerShell（注意：PowerShell 中 curl 是别名，请用 curl.exe 或 Invoke-RestMethod）
curl.exe -s http://127.0.0.1:18765/skill
```

- **返回 `200 OK`**：直接阅读插件返回的实时 Markdown 手册并严格按其调用接口，无需再看下文。
- **返回 `503`**：桥接已通，但插件 Popup 中的总开关已关闭；提醒用户在浏览器插件面板开启总开关即可。
- **连接失败（`Connection refused`）**：按下方「安装、现场建桥与排错」流程与用户协作解决。

---

## 第二步：下载与安装 ChromeGateway 插件（未安装或需升级时）

- **项目仓库**：`https://github.com/leezhuuuuu/ChromeGateway`
- **固定本地插件目录**：
  - macOS / Linux：`~/.chrome-gateway/extension/`
  - Windows：`%USERPROFILE%\.chrome-gateway\extension\`

### 1. 获取或更新插件文件
检查本地插件目录是否存在 `manifest.json`。若不存在（或用户要求升级插件）：
1. **优先从最新 GitHub Release 下载**：查询 `https://api.github.com/repos/leezhuuuuu/ChromeGateway/releases/latest`，下载资产 `ChromeGateway-extension.zip` 并解压到上述固定插件目录（确保 `manifest.json` 直接位于该目录根部）。
2. **兜底方式（尚无 Release 或 API 限流）**：下载 `https://github.com/leezhuuuuu/ChromeGateway/archive/refs/heads/main.zip` 或 `git clone --depth 1 https://github.com/leezhuuuuu/ChromeGateway.git`，将其中的 `extension/` 内容复制到上述固定插件目录。

> 升级时直接原地覆盖固定插件目录，随后只需提醒用户在浏览器扩展页点一次「刷新」即可保留全部设置与站点笔记。

### 2. 在用户想用的浏览器上加载插件
询问用户想在哪个 Chromium 系浏览器中使用（支持 **Google Chrome、Microsoft Edge、Brave、Arc、Chromium、Chrome Canary/Beta**，可同时给多个浏览器配置）：
1. 可帮用户在系统文件管理器打开固定插件目录（macOS：`open ~/.chrome-gateway/extension`；Windows：`explorer "%USERPROFILE%\.chrome-gateway\extension"`；Linux：`xdg-open ~/.chrome-gateway/extension`），方便用户直接选取。
2. 引导用户在目标浏览器操作：
   - 打开扩展页（`chrome://extensions`、`edge://extensions`、`brave://extensions`、`arc://extensions`）
   - 开启右上角 **开发者模式（Developer mode）**
   - 点击 **加载已解压的扩展程序（Load unpacked）**，选择固定插件目录。

---

## 第三步：跨平台现场自建 Native Messaging 本地桥接

若本机尚未注册 Native Messaging 桥接，请根据当前操作系统和本机已有运行时（优先顺序：`node` > `python3` > `go` > `bun`，**仅用标准库、零第三方依赖**），在 `~/.chrome-gateway/`（Windows：`%USERPROFILE%\.chrome-gateway\`）现场生成轻量无状态 HTTP 转发器并完成注册。

### 1. 固定通信契约（必须严格遵守）
- **Native Messaging Host 名称**：`com.chrome_gateway.bridge`
- **固定扩展 Origin**：`chrome-extension://aokdkmfjdhnnanohjogdjmffnacmohjk/`
- **本地 HTTP 监听**：`http://127.0.0.1:18765`（免 Token）
- **帧格式**：Chrome Native Messaging 标准 —— `[4 字节本机字节序 uint32 长度][UTF-8 JSON 字节]`
- **Host → 插件（HTTP 请求透传）**：
  ```json
  { "id": "req-1", "method": "GET", "url": "/skill", "headers": {}, "body": "", "isBase64": false }
  ```
  *(若 Agent 发来的 HTTP 请求体超过 900KB，直接返回 HTTP `413` 提示改用 Mode A 本地传输；二进制请求体可用 `isBase64: true`。)*
- **插件 → Host（HTTP 响应透传）**：
  ```json
  { "id": "req-1", "status": 200, "headers": { "content-type": "text/markdown; charset=utf-8" }, "body": "...", "isBase64": false }
  ```
  *(若 `isBase64: true`，Host 将 `body` Base64 解码为原始字节后按 `headers` 写回 HTTP 响应；请求超时可设为 65 秒返回 `504`。)*

### 2. 生成启动包装器与 5 条跨平台铁律
1. **`stdout` 绝对纯净 + `stderr` 写日志**：严禁向 `stdout` 打印任何非协议帧日志；所有错误日志打到 `stderr`，并在包装脚本中重定向到 `~/.chrome-gateway/host.log`（Windows：`%USERPROFILE%\.chrome-gateway\host.log`）便于排错。
2. **流式拆包循环**：从 `stdin` 读数据时必须使用字节缓冲区累积，并用 `while` 循环解析所有完整的 `4 + len` 帧（严禁假设单次 `read` 刚好是一整帧）。
3. **写死运行时绝对路径（免疫 macOS `PATH` 丢失与路径空格）**：
   - macOS / Linux 生成 `run-host.sh`（`chmod 755`）：
     ```sh
     #!/bin/sh
     exec '<运行时绝对路径>' '<host脚本绝对路径>' 2>>"$HOME/.chrome-gateway/host.log"
     ```
   - Windows 生成 `run-host.cmd`（首行必写 `@echo off`，路径双引号包裹）：
     ```bat
     @echo off
     "<运行时绝对路径>" "<host脚本绝对路径>" 2>>"%USERPROFILE%\.chrome-gateway\host.log"
     ```
4. **断开即退 + 热重载重试**：监听 `stdin` 的 `EOF`/关闭/错误事件，立刻关闭 HTTP 服务并退出进程释放 `18765`；启动监听遇 `EADDRINUSE` 时每 200ms 重试最多 10 次。
5. **静默防跨站**：仅绑定 `127.0.0.1`、**不返回** `Access-Control-Allow-Origin`；若 HTTP 请求包含外部 `Origin`（非空且不是 `127.0.0.1`/`localhost`）或 `Sec-Fetch-Site: cross-site`，直接返回 `403`。

### 3. 注册到目标浏览器的 NativeMessagingHosts

清单 JSON 内容模板：
```json
{
  "name": "com.chrome_gateway.bridge",
  "description": "ChromeGateway local HTTP to Native Messaging bridge",
  "path": "<run-host.sh 或 run-host.cmd 的绝对路径>",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://aokdkmfjdhnnanohjogdjmffnacmohjk/"]
}
```

按用户选择的浏览器写入对应位置（macOS / Linux 文件名均为 `com.chrome_gateway.bridge.json`；Windows 把 JSON 存于 `%USERPROFILE%\.chrome-gateway\com.chrome_gateway.bridge.json` 并用 `reg add "<键>" /ve /t REG_SZ /d "<JSON绝对路径>" /f` 写入 `HKCU`，无需管理员）：

| 浏览器 | macOS 目录 | Linux 目录 | Windows 注册表键 (`HKCU`) |
| :--- | :--- | :--- | :--- |
| **Google Chrome** | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` | `~/.config/google-chrome/NativeMessagingHosts/` | `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chrome_gateway.bridge` |
| **Chrome Canary / Beta** | `~/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts/`<br>`~/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts/` | `~/.config/google-chrome-beta/NativeMessagingHosts/`<br>`~/.config/google-chrome-unstable/NativeMessagingHosts/` | 共用 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chrome_gateway.bridge` |
| **Microsoft Edge** | `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/` | `~/.config/microsoft-edge/NativeMessagingHosts/` | `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.chrome_gateway.bridge` |
| **Brave** | `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/` | `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` | `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.chrome_gateway.bridge` |
| **Chromium** | `~/Library/Application Support/Chromium/NativeMessagingHosts/` | `~/.config/chromium/NativeMessagingHosts/` | `HKCU\Software\Chromium\NativeMessagingHosts\com.chrome_gateway.bridge` |
| **Arc** | `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/` | — | 共用 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.chrome_gateway.bridge` |

### 4. 自检门禁（通知用户前必做）
写完宿主脚本与包装器后，先在终端用管道启动包装器（保持 `stdin` 短暂打开 1~2 秒或发送一条测试帧），确认：
1. 进程无语法/运行时报错，`host.log` 干净；
2. 本地 `127.0.0.1:18765` 正常进入监听状态，且关闭 `stdin` 后进程立即退出不残留。

自检通过后，通知用户在目标浏览器扩展页点一次「刷新」（或插件 Popup 点「重连」；如仍未连上则重启一次浏览器），随后执行 `GET http://127.0.0.1:18765/skill` 验证连通。

---

## 第四步：全场景部署排错手册

遇到任何连接或部署问题时，按此表直接定位并修复：

| 症状 / 报错 | 排查动作 | 修复方案 |
| :--- | :--- | :--- |
| `Connection refused` (`127.0.0.1:18765`) | 检查目标浏览器是否打开、插件是否加载、对应浏览器的清单是否已写入，并查看 `~/.chrome-gateway/host.log` | 未注册则执行第三步注册；已注册则按 `host.log` 报错修复脚本并让用户点 Popup「重连」 |
| 插件显示 `Specified native messaging host not found` | 核对清单文件所在目录是否与用户实际使用的浏览器匹配（例如用户用的是 Edge/Arc/Brave 却只注册了 Chrome） | 将清单写入用户实际使用浏览器的对应目录/注册表键，然后重连或重启浏览器 |
| 插件显示 `Native host has exited` | 立即读取 `~/.chrome-gateway/host.log` | 常见原因：`stdout` 输出了日志、Windows `.cmd` 漏 `@echo off`、缺 `chmod 755`、macOS 包装器未写死绝对路径；修复后重连 |
| 插件显示 `Access to the specified native messaging host is forbidden` | 让用户从插件 Popup 点「复制插件 ID」或看扩展页显示的实际 ID | 将实际 `chrome-extension://<ID>/` 加入清单的 `allowed_origins` 后重连 |
| HTTP 返回 `503` | 桥接正常，插件总开关关闭 | 提醒用户在 ChromeGateway Popup 右上角打开总开关 |
| `EADDRINUSE`（`18765` 端口被占） | macOS/Linux：`lsof -i :18765`；Windows：`netstat -ano \| findstr 18765` | 清理残留的旧桥接进程后点 Popup「重连」 |
