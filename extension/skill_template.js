import { DEFAULT_PORT, EXTENSION_ID, EXTENSION_VERSION, HOST_NAME, REPO_URL } from "./constants.js";

function summarizeSkill(markdown) {
  if (!markdown) return "";
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("```"));
  const first = lines[0] || "";
  return first.length > 90 ? `${first.slice(0, 90)}...` : first;
}

export function buildLiveSkillMarkdown({
  port = DEFAULT_PORT,
  tabs = [],
  siteSkills = {},
  customPrompt = "",
}) {
  const base = `http://127.0.0.1:${port}`;
  const openDomains = [];
  const seenDomains = new Set();
  for (const t of tabs) {
    if (!t.domain || seenDomains.has(t.domain)) continue;
    seenDomains.add(t.domain);
    openDomains.push(`- \`${t.domain}\` (tabId: ${t.tabId}) — ${t.title || t.url}`);
  }

  const skillEntries = Object.entries(siteSkills || {});
  const skillList =
    skillEntries.length > 0
      ? skillEntries
          .map(([name, content]) => {
            const summary = summarizeSkill(content);
            return `- \`${name}\` → \`GET ${base}/skills/${encodeURIComponent(name)}\`${summary ? ` — ${summary}` : ""}`;
          })
          .join("\n")
      : "- （暂无已保存的站点笔记；摸清某站接口后可用 `PUT /skills/<domain>` 存进来）";

  const tabsBlock =
    openDomains.length > 0
      ? openDomains.slice(0, 25).join("\n")
      : "- （当前未检测到已打开的 HTTP/HTTPS 标签页）";

  const customBlock = customPrompt?.trim()
    ? `\n## 用户自定义附加规则\n\n${customPrompt.trim()}\n`
    : "";

  return `# ChromeGateway 实时操作手册 (v${EXTENSION_VERSION})

这是用户本地浏览器的实时 API 网关（基址：\`${base}\`，**免 Token**）。你可以直接利用用户当前已登录的浏览器会话完成接口读写、数据获取与页面执行。

> 提示：在 Windows PowerShell 中请用 \`curl.exe\`、\`Invoke-RestMethod\` 或 Python/Node 发起 HTTP 请求（PowerShell 中 \`curl\` 是别名）。

## 模式选择原则（Mode A vs Mode B）

- **优先 Mode B（\`POST /api/fetch\`）**：常规 API 读写、有风控/Cloudflare/TLS 指纹校验、需要同源 \`HttpOnly\` Cookie 或自动补全 SPA 认证头时，直接在浏览器内代发，最稳且自动过风控。
- **使用 Mode B+（\`POST /api/eval\`）**：目标站点需要调用前端 JS 签名函数、读取 \`window.__INITIAL_STATE__\` / \`__NEXT_DATA__\` 或提取页面 DOM 时使用。
- **切换 Mode A（\`GET /api/auth\`）**：需要写本地 Python/Node 脚本高并发批量拉取、下载大文件（>10MB）、走流式接口（SSE/WebSocket）或接入本地第三方 SDK 时，直接提取全量 Cookie/Token/Header 自己发请求。
- **陌生站点探索**：先调 \`GET /api/requests?domain=<域名>\` 查看用户刚浏览时捕获的真实 XHR/Fetch 接口和请求体，再调 \`POST /api/fetch\` 验证；跑通后可顺手 \`PUT /skills/<域名>\` 存为插件内站点笔记。

## HTTP API 速查

### 1. 查看当前打开的标签页
\`\`\`bash
curl -s "${base}/api/tabs"
\`\`\`

### 2. Mode A — 获取任意网站全量凭证（Cookie / 嗅探头 / Storage / UA）
\`\`\`bash
# 如目标站点未打开 Tab 且需要读取 localStorage/sessionStorage，加 &openTab=1
curl -s "${base}/api/auth?url=https://example.com"
\`\`\`
返回：\`cookieHeader\`（可直接塞给 curl/requests）、\`cookies[]\`（含 \`HttpOnly\`）、\`capturedHeaders\`（自动嗅探的 \`Authorization\`/\`X-Csrf-Token\` 等）、\`localStorage\`、\`sessionStorage\`、\`userAgent\`。

### 3. Mode B — 在浏览器上下文内代发任意请求（推荐主力）
\`\`\`bash
curl -s -X POST "${base}/api/fetch" \\
  -H "Content-Type: application/json" \\
  -d '{
    "url": "https://api.example.com/v1/me",
    "method": "GET",
    "headers": {},
    "body": null,
    "context": "auto",
    "autoInjectHeaders": true,
    "openTabIfNeeded": false,
    "rawResponse": false
  }'
\`\`\`
- \`context\`：\`"auto"\`（优先同源 Tab \`MAIN\` World，无 Tab 自动降级后台 SW + DNR 补齐 \`Origin/Referer\`）、\`"tab"\` 或 \`"sw"\`。
- \`autoInjectHeaders\`：默认 \`true\`，自动补全该站近期嗅探到的认证头（显式传入的 \`headers\` 优先级更高）。
- 默认返回 JSON 信封 \`{ ok, status, statusText, url, headers, body, isBase64, contextUsed, tabId }\`；如需直接拿到原始响应流/二进制文件，传 \`"rawResponse": true\`。

### 4. Mode B+ — 在目标 Tab 内执行 JS / 提取页面状态
\`\`\`bash
# 方式 1：执行任意 async JS（需要 return 结果）
curl -s -X POST "${base}/api/eval" \\
  -H "Content-Type: application/json" \\
  -d '{"url": "https://example.com", "code": "return { title: document.title };"}'

# 方式 2：CSP 严格站点免 eval 读取全局变量或 DOM
curl -s -X POST "${base}/api/eval" \\
  -H "Content-Type: application/json" \\
  -d '{"url": "https://example.com", "globalPath": "__NEXT_DATA__"}'
curl -s -X POST "${base}/api/eval" \\
  -H "Content-Type: application/json" \\
  -d '{"url": "https://example.com", "selector": "h1", "all": true}'
\`\`\`

### 5. 被动抓包探索（查看陌生站点近期真实 XHR/Fetch 接口）
\`\`\`bash
curl -s "${base}/api/requests?domain=example.com&limit=30"
\`\`\`

### 6. 插件内站点笔记（存在浏览器 storage，不写本地文件）
- 列目录：\`GET ${base}/skills\`
- 读详情：\`GET ${base}/skills/<name>\`
- 写入/更新：\`PUT ${base}/skills/<name>\`（Body 为纯文本 Markdown）
- 删除：\`DELETE ${base}/skills/<name>\`

## 当前浏览器已打开的站点

${tabsBlock}

## 插件内已保存的站点笔记（按需 GET 读取详情）

${skillList}
${customBlock}`;
}

export function buildBootstrapPrompt(port = DEFAULT_PORT) {
  return `请记住并接入我本机的 ChromeGateway 浏览器网关（仓库：${REPO_URL}）。
1. 日常使用：每次需要访问我浏览器已登录网站、获取 Cookie/Token 或代发请求时，先 GET http://127.0.0.1:${port}/skill 获取插件实时接口说明并严格按其调用。
2. 如当前电脑尚未连通（Connection refused）：请帮我完成 Native Messaging 桥接注册（Host 名称：${HOST_NAME}，固定插件 ID：chrome-extension://${EXTENSION_ID}/，本地监听：127.0.0.1:${port}，标准 4 字节本机字节序长度前缀 + UTF-8 JSON，透传 {id, method, url, headers, body, isBase64} <-> {id, status, headers, body, isBase64}，stdout 严禁杂音日志，stderr 写入 ~/.chrome-gateway/host.log，仅绑定 127.0.0.1 且 403 拒绝跨站 Origin / Sec-Fetch-Site: cross-site）。详细跨平台安装与排错规范见仓库内 skill/SKILL.md。`;
}
