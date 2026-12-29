import {
  AUTH_HEADER_ALLOWLIST,
  DEFAULT_PORT,
  EXTENSION_ID,
  EXTENSION_VERSION,
  HOST_NAME,
  IGNORED_CUSTOM_HEADERS,
  MAX_AUDIT_LOGS,
  MAX_REQUESTS_PER_DOMAIN,
  MAX_SNIFF_DOMAINS,
  STORAGE_KEYS,
} from "./constants.js";
import { getSiteAuth } from "./auth.js";
import { browserFetch, evalInTab } from "./proxy.js";
import { buildBootstrapPrompt, buildLiveSkillMarkdown } from "./skill_template.js";
import { startRecordingTab, stopRecordingTab, getRecordingStatus, appendRecordedEntry } from "./recorder.js";

// ============================================================================
// Runtime State (in-memory, fast & ephemeral)
// ============================================================================
let nativePort = null;
let connectionState = {
  connected: false,
  lastError: null,
  connectedAt: null,
};

let enabled = true;
let customPrompt = "";
let siteSkills = {};
let auditLogs = [];

// domain -> { headerName: value }
const capturedHeadersMap = new Map();
// domain -> Array<{ ts, method, url, headerNames, authHeaderKeys, bodyPreview }>
const recentRequestsMap = new Map();
// requestId -> { ts, method, url, bodyPreview } (short-lived correlation between onBeforeRequest & onBeforeSendHeaders)
const pendingReqBodies = new Map();

const STATIC_EXT_RE = /\.(js|mjs|css|png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|eot|map|mp4|webm|mp3)(\?|$)/i;

// ============================================================================
// Storage Initialization
// ============================================================================
let settingsReady = null;

async function loadSettings() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.ENABLED,
    STORAGE_KEYS.CUSTOM_PROMPT,
    STORAGE_KEYS.SITE_SKILLS,
  ]);
  enabled = data[STORAGE_KEYS.ENABLED] !== false;
  customPrompt = typeof data[STORAGE_KEYS.CUSTOM_PROMPT] === "string" ? data[STORAGE_KEYS.CUSTOM_PROMPT] : "";
  siteSkills = data[STORAGE_KEYS.SITE_SKILLS] && typeof data[STORAGE_KEYS.SITE_SKILLS] === "object"
    ? data[STORAGE_KEYS.SITE_SKILLS]
    : {};
  updateBadge();
}

function ensureSettingsLoaded() {
  if (!settingsReady) {
    settingsReady = loadSettings();
  }
  return settingsReady;
}

function updateBadge() {
  if (!enabled) {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  } else if (connectionState.connected) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
  } else {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  }
}

function pushAuditLog(entry) {
  auditLogs.unshift(entry);
  if (auditLogs.length > MAX_AUDIT_LOGS) {
    auditLogs = auditLogs.slice(0, MAX_AUDIT_LOGS);
  }
}

// ============================================================================
// Passive Network Sniffer (Auth Headers + Recent XHR/Fetch APIs)
// ============================================================================
function trimMapSize(map, maxSize) {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function decodeRequestBodyPreview(requestBody) {
  if (!requestBody) return null;
  if (requestBody.formData) {
    try {
      return JSON.stringify(requestBody.formData).slice(0, 600);
    } catch {
      return "[formData]";
    }
  }
  if (requestBody.raw && requestBody.raw.length > 0) {
    try {
      const decoder = new TextDecoder("utf-8");
      let text = "";
      for (const part of requestBody.raw) {
        if (part.bytes) {
          text += decoder.decode(part.bytes, { stream: true });
          if (text.length > 600) break;
        }
      }
      return text.slice(0, 600);
    } catch {
      return "[binary]";
    }
  }
  return null;
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!details.url || details.url.startsWith("chrome-extension://")) return;
    if (details.url.startsWith(`http://127.0.0.1:${DEFAULT_PORT}`)) return;
    if (details.type !== "xmlhttprequest") return;
    if (STATIC_EXT_RE.test(details.url)) return;

    const preview = decodeRequestBodyPreview(details.requestBody);
    if (preview) {
      pendingReqBodies.set(details.requestId, preview);
      if (pendingReqBodies.size > 300) {
        const first = pendingReqBodies.keys().next().value;
        pendingReqBodies.delete(first);
      }
    }
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest"] },
  ["requestBody"]
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (!details.url || details.url.startsWith("chrome-extension://")) return;
    if (details.url.startsWith(`http://127.0.0.1:${DEFAULT_PORT}`)) return;

    let parsed;
    try {
      parsed = new URL(details.url);
    } catch {
      return;
    }
    const domain = parsed.hostname;
    const reqHeaders = details.requestHeaders || [];

    // 1. Cache auth / custom headers per domain
    let domainHeaders = capturedHeadersMap.get(domain);
    const authKeysSeen = [];
    for (const h of reqHeaders) {
      if (!h.name || h.value == null) continue;
      const lower = h.name.toLowerCase();
      const isAuthHeader =
        AUTH_HEADER_ALLOWLIST.has(lower) ||
        (lower.startsWith("x-") && !IGNORED_CUSTOM_HEADERS.has(lower));

      if (isAuthHeader) {
        if (!domainHeaders) {
          domainHeaders = {};
          capturedHeadersMap.set(domain, domainHeaders);
          trimMapSize(capturedHeadersMap, MAX_SNIFF_DOMAINS);
        }
        domainHeaders[h.name] = h.value;
        authKeysSeen.push(h.name);
      }
    }

    // 2. Record recent XHR/Fetch API requests for discovery (Chrome classifies both as xmlhttprequest)
    if (details.type === "xmlhttprequest" && !STATIC_EXT_RE.test(details.url)) {
      let list = recentRequestsMap.get(domain);
      if (!list) {
        list = [];
        recentRequestsMap.set(domain, list);
        trimMapSize(recentRequestsMap, MAX_SNIFF_DOMAINS);
      }
      const bodyPreview = pendingReqBodies.get(details.requestId) || null;
      pendingReqBodies.delete(details.requestId);

      list.unshift({
        ts: new Date().toISOString(),
        method: details.method,
        url: details.url,
        path: parsed.pathname + parsed.search,
        headerNames: reqHeaders
          .map((h) => h.name)
          .filter((n) => n && n.toLowerCase() !== "cookie"),
        authHeaderKeys: authKeysSeen,
        bodyPreview,
      });
      if (list.length > MAX_REQUESTS_PER_DOMAIN) {
        list.length = MAX_REQUESTS_PER_DOMAIN;
      }
    }
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "main_frame", "sub_frame"] },
  ["requestHeaders", "extraHeaders"]
);

// ============================================================================
// HTTP Request Router (Over Native Messaging Tunnel)
// ============================================================================
function jsonResponse(status, obj) {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(obj),
    isBase64: false,
  };
}

function textResponse(status, text, contentType = "text/plain; charset=utf-8") {
  return {
    status,
    headers: { "content-type": contentType },
    body: text,
    isBase64: false,
  };
}

function decodeIncomingBody(msg) {
  if (!msg.body) return "";
  if (msg.isBase64) {
    const bin = atob(msg.body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }
  return String(msg.body);
}

async function listOpenTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((t) => t.id && t.url && /^https?:\/\//i.test(t.url))
    .map((t) => {
      let domain = "";
      try {
        domain = new URL(t.url).hostname;
      } catch {
        domain = "";
      }
      return {
        tabId: t.id,
        windowId: t.windowId,
        active: Boolean(t.active),
        title: t.title || "",
        url: t.url,
        domain,
      };
    });
}

async function handleHttpRequest(msg) {
  await ensureSettingsLoaded();
  const startedAt = Date.now();
  const method = String(msg.method || "GET").toUpperCase();
  const rawPath = String(msg.url || "/");
  const parsedUrl = new URL(rawPath.startsWith("http") ? rawPath : `http://127.0.0.1${rawPath}`);
  const pathname = parsedUrl.pathname;
  const query = parsedUrl.searchParams;

  let response;
  let logDomain = "";

  try {
    // Health endpoint always responds even when master switch is off
    if (method === "GET" && pathname === "/health") {
      response = jsonResponse(200, {
        ok: true,
        name: "ChromeGateway",
        version: EXTENSION_VERSION,
        extensionId: chrome.runtime.id || EXTENSION_ID,
        enabled,
        connectedAt: connectionState.connectedAt,
      });
    } else if (!enabled) {
      response = jsonResponse(503, {
        error: "ChromeGateway is paused (master switch is OFF in extension Popup).",
      });
    } else if (method === "GET" && (pathname === "/" || pathname === "/skill")) {
      const tabs = await listOpenTabs();
      const md = buildLiveSkillMarkdown({
        port: DEFAULT_PORT,
        tabs,
        siteSkills,
        customPrompt,
      });
      response = textResponse(200, md, "text/markdown; charset=utf-8");
    } else if (method === "GET" && pathname === "/api/tabs") {
      const tabs = await listOpenTabs();
      response = jsonResponse(200, { count: tabs.length, tabs });
    } else if (method === "GET" && pathname === "/api/auth") {
      const targetUrl = query.get("url");
      if (!targetUrl) {
        response = jsonResponse(400, { error: "Missing query parameter: url" });
      } else {
        try {
          logDomain = new URL(/^https?:\/\//i.test(targetUrl) ? targetUrl : `https://${targetUrl}`).hostname;
        } catch {
          logDomain = targetUrl;
        }
        const openTab = query.get("openTab") === "1" || query.get("openTab") === "true";
        const includeStorage = query.get("includeStorage") !== "0" && query.get("includeStorage") !== "false";
        const authData = await getSiteAuth(targetUrl, { openTab, includeStorage }, capturedHeadersMap);
        response = jsonResponse(200, authData);
      }
    } else if (method === "POST" && pathname === "/api/fetch") {
      const bodyStr = decodeIncomingBody(msg);
      let payload;
      try {
        payload = bodyStr ? JSON.parse(bodyStr) : {};
      } catch {
        response = jsonResponse(400, { error: "Request body must be valid JSON" });
      }
      if (!response) {
        try {
          logDomain = new URL(
            /^https?:\/\//i.test(payload.url || "") ? payload.url : `https://${payload.url || ""}`
          ).hostname;
        } catch {
          logDomain = payload.url || "";
        }
        const result = await browserFetch(payload, capturedHeadersMap);
        if (payload.rawResponse) {
          const outHeaders = {};
          if (result.headers["content-type"]) {
            outHeaders["content-type"] = result.headers["content-type"];
          }
          if (result.headers["content-disposition"]) {
            outHeaders["content-disposition"] = result.headers["content-disposition"];
          }
          response = {
            status: result.status,
            headers: outHeaders,
            body: result.body,
            isBase64: result.isBase64,
          };
        } else {
          response = jsonResponse(200, {
            ok: result.status >= 200 && result.status < 400,
            ...result,
          });
        }
      }
    } else if (method === "POST" && pathname === "/api/eval") {
      const bodyStr = decodeIncomingBody(msg);
      let payload;
      try {
        payload = bodyStr ? JSON.parse(bodyStr) : {};
      } catch {
        response = jsonResponse(400, { error: "Request body must be valid JSON" });
      }
      if (!response) {
        if (payload.url) {
          try {
            logDomain = new URL(
              /^https?:\/\//i.test(payload.url) ? payload.url : `https://${payload.url}`
            ).hostname;
          } catch {
            logDomain = payload.url;
          }
        }
        const evalRes = await evalInTab(payload);
        response = jsonResponse(evalRes.ok ? 200 : 422, evalRes);
      }
    } else if (method === "GET" && pathname === "/api/requests") {
      const domain = (query.get("domain") || "").trim().toLowerCase();
      const limit = Math.min(Math.max(Number(query.get("limit")) || 30, 1), MAX_REQUESTS_PER_DOMAIN);
      if (domain) {
        logDomain = domain;
        const matched = [];
        for (const [host, list] of recentRequestsMap.entries()) {
          if (host === domain || host.endsWith(`.${domain}`)) {
            matched.push(...list);
          }
        }
        matched.sort((a, b) => (a.ts < b.ts ? 1 : -1));
        response = jsonResponse(200, {
          domain,
          count: Math.min(matched.length, limit),
          requests: matched.slice(0, limit),
        });
      } else {
        const summary = {};
        for (const [host, list] of recentRequestsMap.entries()) {
          summary[host] = list.length;
        }
        response = jsonResponse(200, {
          domains: summary,
          hint: "Pass ?domain=<hostname> to inspect captured XHR/Fetch endpoints.",
        });
      }
    } else if (pathname === "/skills" && method === "GET") {
      const list = Object.entries(siteSkills).map(([name, content]) => ({
        name,
        length: content.length,
        preview: content.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 100) || "",
      }));
      response = jsonResponse(200, { count: list.length, skills: list });
    } else if (pathname.startsWith("/skills/")) {
      const name = decodeURIComponent(pathname.slice("/skills/".length)).trim();
      if (!name) {
        response = jsonResponse(400, { error: "Missing skill name" });
      } else if (method === "GET") {
        if (!(name in siteSkills)) {
          response = jsonResponse(404, { error: `Site skill not found: ${name}` });
        } else {
          response = textResponse(200, siteSkills[name], "text/markdown; charset=utf-8");
        }
      } else if (method === "PUT" || method === "POST") {
        const content = decodeIncomingBody(msg);
        if (!content.trim()) {
          response = jsonResponse(400, { error: "Skill content cannot be empty" });
        } else {
          siteSkills[name] = content;
          await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
          response = jsonResponse(200, { ok: true, saved: name, length: content.length });
        }
      } else if (method === "DELETE") {
        const existed = name in siteSkills;
        delete siteSkills[name];
        await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
        response = jsonResponse(200, { ok: true, deleted: name, existed });
      } else {
        response = jsonResponse(405, { error: `Method ${method} not allowed on /skills/:name` });
      }
    } else {
      response = jsonResponse(404, {
        error: `Unknown endpoint: ${method} ${pathname}`,
        hint: "GET /skill to read the live API documentation.",
      });
    }
  } catch (err) {
    response = jsonResponse(500, {
      error: err?.message || String(err),
    });
  }

  pushAuditLog({
    ts: new Date().toISOString(),
    method,
    path: pathname,
    domain: logDomain,
    status: response.status,
    ms: Date.now() - startedAt,
  });

  return {
    id: msg.id,
    ...response,
  };
}

// ============================================================================
// Native Messaging Connection Manager
// ============================================================================
function connectNativeHost() {
  if (nativePort) return;
  try {
    const port = chrome.runtime.connectNative(HOST_NAME);
    nativePort = port;
    connectionState = {
      connected: true,
      lastError: null,
      connectedAt: new Date().toISOString(),
    };
    updateBadge();

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        try {
          port.postMessage({ type: "pong", ts: Date.now() });
        } catch {
          // Ignore send failure
        }
        return;
      }
      if (!msg.id) return;
      const reply = await handleHttpRequest(msg);
      try {
        port.postMessage(reply);
      } catch (err) {
        console.error("[ChromeGateway] Failed to send reply:", err);
      }
    });

    port.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
      nativePort = null;
      connectionState = {
        connected: false,
        lastError: errMsg,
        connectedAt: null,
      };
      updateBadge();
    });
  } catch (err) {
    nativePort = null;
    connectionState = {
      connected: false,
      lastError: err?.message || String(err),
      connectedAt: null,
    };
    updateBadge();
  }
}

function reconnectNativeHost() {
  if (nativePort) {
    try {
      nativePort.disconnect();
    } catch {
      // ignore
    }
    nativePort = null;
  }
  connectNativeHost();
}

// Watchdog alarm: auto-reconnect if host was installed or restarted
chrome.alarms.create("cg_reconnect_watchdog", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cg_reconnect_watchdog" && !nativePort) {
    connectNativeHost();
  }
});

// ============================================================================
// Popup / Side Panel Helpers & Internal Message Bridge
// ============================================================================
async function getActiveTabSummary() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      return null;
    }
    const parsed = new URL(tab.url);
    const domain = parsed.hostname;
    const cookieQuery = { url: tab.url };
    if (tab.cookieStoreId) cookieQuery.storeId = tab.cookieStoreId;
    let cookies = [];
    try {
      cookies = await chrome.cookies.getAll(cookieQuery);
    } catch {
      cookies = [];
    }
    const captured = capturedHeadersMap.get(domain) || {};
    let recentCount = 0;
    for (const [host, list] of recentRequestsMap.entries()) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        recentCount += list.length;
      }
    }
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      domain,
      url: tab.url,
      title: tab.title || domain,
      cookieCount: cookies.length,
      httpOnlyCount: cookies.filter((c) => c.httpOnly).length,
      capturedHeaderKeys: Object.keys(captured),
      recentRequestsCount: recentCount,
    };
  } catch {
    return null;
  }
}

function formatSniffedRequestsMarkdown(domain, requests) {
  const lines = [
    `# ${domain} 接口笔记（被动抓包导出）`,
    "",
    `> 导出时间：${new Date().toISOString()}，共整理 ${requests.length} 条去重接口（建议优先通过 \`POST /api/fetch\` 调用）。`,
    "",
  ];
  let idx = 1;
  for (const r of requests) {
    lines.push(`## ${idx}. \`${r.method}\` \`${r.url}\``);
    if (r.authHeaderKeys?.length) {
      lines.push(`- **Auth Headers**: ${r.authHeaderKeys.map((k) => `\`${k}\``).join(", ")}`);
    }
    if (r.bodyPreview) {
      lines.push("- **Request Body Sample**:");
      lines.push("```");
      lines.push(r.bodyPreview);
      lines.push("```");
    }
    lines.push("");
    idx++;
  }
  return lines.join("\n");
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await ensureSettingsLoaded();
    switch (msg?.type) {
      case "cg:get_state": {
        const [tabs, activeTab] = await Promise.all([listOpenTabs(), getActiveTabSummary()]);
        sendResponse({
          connected: connectionState.connected,
          lastError: connectionState.lastError,
          connectedAt: connectionState.connectedAt,
          enabled,
          version: EXTENSION_VERSION,
          port: DEFAULT_PORT,
          extensionId: chrome.runtime.id || EXTENSION_ID,
          hostName: HOST_NAME,
          customPrompt,
          siteSkills,
          auditLogs,
          recording: getRecordingStatus(),
          activeTab,
          stats: {
            openTabsCount: tabs.length,
            sniffedDomainsCount: recentRequestsMap.size,
            siteSkillsCount: Object.keys(siteSkills).length,
            totalCalls: auditLogs.length,
          },
        });
        break;
      }
      case "cg:set_enabled": {
        enabled = Boolean(msg.enabled);
        await chrome.storage.local.set({ [STORAGE_KEYS.ENABLED]: enabled });
        updateBadge();
        sendResponse({ ok: true, enabled });
        break;
      }
      case "cg:reconnect": {
        reconnectNativeHost();
        setTimeout(() => {
          sendResponse({
            connected: connectionState.connected,
            lastError: connectionState.lastError,
          });
        }, 250);
        return;
      }
      case "cg:get_bootstrap_prompt": {
        sendResponse({ prompt: buildBootstrapPrompt(DEFAULT_PORT) });
        break;
      }
      case "cg:get_live_skill_preview": {
        const tabs = await listOpenTabs();
        const markdown = buildLiveSkillMarkdown({
          port: DEFAULT_PORT,
          tabs,
          siteSkills,
          customPrompt,
        });
        sendResponse({ ok: true, markdown });
        break;
      }
      case "cg:get_captured_requests": {
        const domainFilter = (msg.domain || "").trim().toLowerCase();
        const domains = [];
        for (const [host, list] of recentRequestsMap.entries()) {
          domains.push({ domain: host, count: list.length });
        }
        domains.sort((a, b) => b.count - a.count);

        const matched = [];
        for (const [host, list] of recentRequestsMap.entries()) {
          if (!domainFilter || host === domainFilter || host.endsWith(`.${domainFilter}`)) {
            for (const item of list) {
              matched.push({ ...item, domain: host });
            }
          }
        }
        matched.sort((a, b) => (a.ts < b.ts ? 1 : -1));
        sendResponse({ ok: true, domains, requests: matched.slice(0, 80) });
        break;
      }
      case "cg:export_captured_to_skill": {
        const domain = String(msg.domain || "").trim().toLowerCase();
        if (!domain) {
          sendResponse({ ok: false, error: "请选择一个目标域名" });
          break;
        }
        const raw = [];
        for (const [host, list] of recentRequestsMap.entries()) {
          if (host === domain || host.endsWith(`.${domain}`)) {
            raw.push(...list);
          }
        }
        if (raw.length === 0) {
          sendResponse({ ok: false, error: `${domain} 暂无被动捕获记录` });
          break;
        }
        const dedup = new Map();
        for (const r of raw) {
          const key = `${r.method} ${r.url.split("?")[0]}`;
          if (!dedup.has(key)) dedup.set(key, r);
        }
        const markdown = formatSniffedRequestsMarkdown(domain, Array.from(dedup.values()));
        siteSkills[domain] = markdown;
        await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
        sendResponse({ ok: true, domain, count: dedup.size, siteSkills });
        break;
      }
      case "cg:get_tab_auth_summary": {
        const targetUrl = msg.url;
        if (!targetUrl) {
          sendResponse({ ok: false, error: "当前标签页无可检查的网址" });
          break;
        }
        const auth = await getSiteAuth(targetUrl, { openTab: false, includeStorage: true }, capturedHeadersMap);
        sendResponse({
          ok: true,
          domain: auth.domain,
          url: auth.url,
          cookieCount: auth.cookieCount,
          cookieHeader: auth.cookieHeader,
          cookies: auth.cookies.map((c) => ({
            name: c.name,
            domain: c.domain,
            httpOnly: c.httpOnly,
            secure: c.secure,
            sameSite: c.sameSite,
          })),
          capturedHeaderKeys: Object.keys(auth.capturedHeaders || {}),
          localStorageKeys: auth.localStorage ? Object.keys(auth.localStorage) : [],
          sessionStorageKeys: auth.sessionStorage ? Object.keys(auth.sessionStorage) : [],
        });
        break;
      }
      case "cg:save_custom_prompt": {
        customPrompt = String(msg.customPrompt || "");
        await chrome.storage.local.set({ [STORAGE_KEYS.CUSTOM_PROMPT]: customPrompt });
        sendResponse({ ok: true });
        break;
      }
      case "cg:save_site_skill": {
        const name = String(msg.name || "").trim();
        const content = String(msg.content || "");
        if (!name || !content.trim()) {
          sendResponse({ ok: false, error: "站点名称和内容均不能为空" });
          break;
        }
        if (msg.previousName && msg.previousName !== name && msg.previousName in siteSkills) {
          delete siteSkills[msg.previousName];
        }
        siteSkills[name] = content;
        await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
        sendResponse({ ok: true, siteSkills });
        break;
      }
      case "cg:delete_site_skill": {
        if (msg.name && msg.name in siteSkills) {
          delete siteSkills[msg.name];
          await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
        }
        sendResponse({ ok: true, siteSkills });
        break;
      }
      case "cg:clear_logs": {
        auditLogs = [];
        sendResponse({ ok: true });
        break;
      }
      case "cg:start_recording": {
        const res = await startRecordingTab();
        sendResponse(res);
        break;
      }
      case "cg:stop_recording": {
        const res = await stopRecordingTab();
        if (res.ok && res.domain && res.markdown) {
          siteSkills[res.domain] = res.markdown;
          await chrome.storage.local.set({ [STORAGE_KEYS.SITE_SKILLS]: siteSkills });
        }
        sendResponse({ ...res, siteSkills });
        break;
      }
      case "cg:recorded_call": {
        appendRecordedEntry(msg.entry);
        sendResponse({ ok: true });
        break;
      }
      default:
        sendResponse({ ok: false, error: "Unknown internal message" });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });
  return true;
});

// ============================================================================
// Lifecycle Hooks
// ============================================================================
function initSidePanel() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(async () => {
  initSidePanel();
  await loadSettings();
  connectNativeHost();
});

chrome.runtime.onStartup.addListener(async () => {
  initSidePanel();
  await loadSettings();
  connectNativeHost();
});

// Immediate boot when Service Worker wakes up
initSidePanel();
ensureSettingsLoaded().then(() => connectNativeHost());
