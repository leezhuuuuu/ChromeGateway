import { AUTO_INJECT_HEADER_ALLOWLIST, FORBIDDEN_FETCH_HEADERS, MAX_RESPONSE_BYTES } from "./constants.js";
import { getCapturedHeadersForHost } from "./auth.js";

let nextDnrRuleId = 20000;
function allocateDnrRuleId() {
  nextDnrRuleId = nextDnrRuleId >= 59000 ? 20000 : nextDnrRuleId + 1;
  return nextDnrRuleId;
}

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("Missing required field: url");
  }
  const trimmed = rawUrl.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return new URL(withProto);
}

function getBaseDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  return parts.slice(-2).join(".");
}

function isTextContentType(contentType) {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  return (
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("xml") ||
    ct.includes("javascript") ||
    ct.includes("ecmascript") ||
    ct.includes("x-www-form-urlencoded") ||
    ct.includes("graphql") ||
    ct.includes("svg")
  );
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function waitForTabReady(tabId, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

async function findMatchingTab(targetUrl, explicitTabId) {
  if (explicitTabId != null) {
    const tab = await chrome.tabs.get(Number(explicitTabId));
    return { tab, matchType: "explicit" };
  }

  const parsed = new URL(targetUrl);
  const targetOrigin = parsed.origin;
  const targetBase = getBaseDomain(parsed.hostname);
  const tabs = await chrome.tabs.query({});

  const exactMatches = [];
  const sameSiteMatches = [];

  for (const t of tabs) {
    if (!t.id || !t.url || !/^https?:\/\//i.test(t.url)) continue;
    try {
      const tu = new URL(t.url);
      if (tu.origin === targetOrigin) {
        exactMatches.push(t);
      } else if (getBaseDomain(tu.hostname) === targetBase) {
        sameSiteMatches.push(t);
      }
    } catch {
      // Ignore unparseable URLs
    }
  }

  const sortTabs = (arr) =>
    arr.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.lastAccessed || 0) - (a.lastAccessed || 0);
    });

  sortTabs(exactMatches);
  if (exactMatches.length > 0) {
    return { tab: exactMatches[0], matchType: "exact_origin" };
  }
  sortTabs(sameSiteMatches);
  if (sameSiteMatches.length > 0) {
    return { tab: sameSiteMatches[0], matchType: "same_site" };
  }
  return { tab: null, matchType: "none" };
}

function mergeRequestHeaders(explicitHeaders = {}, capturedHeaders = {}, autoInjectHeaders = true) {
  const merged = {};
  const lowerKeys = new Set();

  // Explicit headers always take precedence
  for (const [k, v] of Object.entries(explicitHeaders || {})) {
    if (v === undefined || v === null) continue;
    merged[k] = String(v);
    lowerKeys.add(k.toLowerCase());
  }

  if (autoInjectHeaders && capturedHeaders) {
    for (const [k, v] of Object.entries(capturedHeaders)) {
      const lower = k.toLowerCase();
      if (
        lowerKeys.has(lower) ||
        FORBIDDEN_FETCH_HEADERS.has(lower) ||
        lower.startsWith("sec-") ||
        !AUTO_INJECT_HEADER_ALLOWLIST.has(lower)
      ) {
        continue;
      }
      merged[k] = String(v);
      lowerKeys.add(lower);
    }
  }
  return merged;
}

async function runFetchInTab(tabId, reqOpts) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [reqOpts],
    func: async ({ url, method, headers, body, timeoutMs, maxBytes }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const init = {
          method,
          headers,
          credentials: "include",
          signal: controller.signal,
        };
        if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
          init.body = body;
        }
        const res = await window.fetch(url, init);
        const resHeaders = {};
        res.headers.forEach((value, key) => {
          resHeaders[key] = value;
        });

        const contentType = resHeaders["content-type"] || "";
        const buf = await res.arrayBuffer();
        if (buf.byteLength > maxBytes) {
          return {
            __error: `Response too large (${buf.byteLength} bytes > ${maxBytes} bytes). Use Mode A (GET /api/auth) to download directly.`,
            __code: "RESPONSE_TOO_LARGE",
          };
        }

        const isText =
          !contentType ||
          contentType.toLowerCase().startsWith("text/") ||
          /json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|svg/i.test(contentType);

        if (isText) {
          const text = new TextDecoder("utf-8").decode(buf);
          return {
            status: res.status,
            statusText: res.statusText,
            url: res.url,
            headers: resHeaders,
            body: text,
            isBase64: false,
            byteLength: buf.byteLength,
          };
        }

        const bytes = new Uint8Array(buf);
        const chunkSize = 0x8000;
        let binary = "";
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return {
          status: res.status,
          statusText: res.statusText,
          url: res.url,
          headers: resHeaders,
          body: btoa(binary),
          isBase64: true,
          byteLength: buf.byteLength,
        };
      } catch (err) {
        return {
          __error: err?.name === "AbortError" ? `Request timed out after ${timeoutMs}ms` : String(err),
          __name: err?.name || "Error",
        };
      } finally {
        clearTimeout(timer);
      }
    },
  });

  return results?.[0]?.result;
}

async function runFetchInSW(reqOpts) {
  const { url, method, headers, body, timeoutMs, maxBytes } = reqOpts;
  const parsed = new URL(url);

  const safeHeaders = {};
  const dnrHeaders = [];
  let hasExplicitOrigin = false;
  let hasExplicitReferer = false;

  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (lower === "origin") hasExplicitOrigin = true;
    if (lower === "referer") hasExplicitReferer = true;

    if (FORBIDDEN_FETCH_HEADERS.has(lower) || lower.startsWith("sec-")) {
      if (lower !== "host" && lower !== "content-length" && lower !== "connection") {
        dnrHeaders.push({ header: k, operation: "set", value: String(v) });
      }
    } else {
      safeHeaders[k] = String(v);
    }
  }

  if (!hasExplicitOrigin) {
    dnrHeaders.push({ header: "Origin", operation: "set", value: parsed.origin });
  }
  if (!hasExplicitReferer) {
    dnrHeaders.push({ header: "Referer", operation: "set", value: `${parsed.origin}/` });
  }

  const ruleId = allocateDnrRuleId();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id: ruleId,
          priority: 100,
          action: {
            type: "modifyHeaders",
            requestHeaders: dnrHeaders,
          },
          condition: {
            urlFilter: `|${parsed.origin}${parsed.pathname}`,
            tabIds: [-1],
          },
        },
      ],
    });

    const init = {
      method,
      headers: safeHeaders,
      credentials: "include",
      signal: controller.signal,
    };
    if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
      init.body = body;
    }

    const res = await fetch(url, init);
    const resHeaders = {};
    res.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });

    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `Response too large (${buf.byteLength} bytes > ${maxBytes} bytes). Use Mode A (GET /api/auth) to download directly.`
      );
    }

    const contentType = resHeaders["content-type"] || "";
    const isText = isTextContentType(contentType);

    return {
      status: res.status,
      statusText: res.statusText,
      url: res.url,
      headers: resHeaders,
      body: isText ? new TextDecoder("utf-8").decode(buf) : bytesToBase64(new Uint8Array(buf)),
      isBase64: !isText,
      byteLength: buf.byteLength,
    };
  } finally {
    clearTimeout(timer);
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }
}

export async function browserFetch(payload, capturedHeadersMap = new Map()) {
  const parsed = normalizeUrl(payload.url);
  const url = parsed.href;
  const method = String(payload.method || "GET").toUpperCase();
  const context = payload.context || "auto";
  const autoInjectHeaders = payload.autoInjectHeaders !== false;
  const openTabIfNeeded = Boolean(payload.openTabIfNeeded);
  const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs) || 30000, 1000), 120000);
  const maxBytes = Math.min(Number(payload.maxBytes) || MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);

  const explicitHeaders = { ...(payload.headers || {}) };
  let body = payload.body;
  if (body !== undefined && body !== null && typeof body === "object") {
    body = JSON.stringify(body);
    const hasCT = Object.keys(explicitHeaders).some((k) => k.toLowerCase() === "content-type");
    if (!hasCT) explicitHeaders["Content-Type"] = "application/json";
  }

  const captured = getCapturedHeadersForHost(parsed.hostname, capturedHeadersMap);
  const headers = mergeRequestHeaders(explicitHeaders, captured, autoInjectHeaders);

  const reqOpts = { url, method, headers, body, timeoutMs, maxBytes };

  // Strip forbidden headers only when running inside a Tab (browser sets Origin/Referer/Cookie natively)
  const tabSafeHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!FORBIDDEN_FETCH_HEADERS.has(lower) && !lower.startsWith("sec-")) {
      tabSafeHeaders[k] = v;
    }
  }

  if (context === "sw") {
    const res = await runFetchInSW(reqOpts);
    return { ...res, contextUsed: "sw", tabId: null };
  }

  const { tab, matchType } = await findMatchingTab(url, payload.tabId);

  if (tab?.id) {
    const res = await runFetchInTab(tab.id, { ...reqOpts, headers: tabSafeHeaders });
    if (res && !res.__error) {
      return { ...res, contextUsed: `tab(${matchType})`, tabId: tab.id };
    }
    // If same-site cross-origin tab failed with CORS TypeError in auto mode, transparently fall back to SW + DNR
    if (context === "auto" && matchType === "same_site" && res?.__name === "TypeError") {
      const swRes = await runFetchInSW(reqOpts);
      return { ...swRes, contextUsed: "sw(cors_fallback)", tabId: null };
    }
    throw new Error(res?.__error || "Tab fetch failed");
  }

  if (openTabIfNeeded || context === "tab") {
    let tempTab = null;
    try {
      tempTab = await chrome.tabs.create({ url: parsed.origin, active: false });
      await waitForTabReady(tempTab.id, 10000);
      const res = await runFetchInTab(tempTab.id, { ...reqOpts, headers: tabSafeHeaders });
      if (res?.__error) throw new Error(res.__error);
      return { ...res, contextUsed: "tab(temp)", tabId: tempTab.id };
    } finally {
      if (tempTab?.id) {
        chrome.tabs.remove(tempTab.id).catch(() => {});
      }
    }
  }

  // No open tab & context === "auto" -> use SW + DNR
  const swRes = await runFetchInSW(reqOpts);
  return { ...swRes, contextUsed: "sw", tabId: null };
}

export async function evalInTab(payload) {
  const { code, globalPath, selector, attr, all = false, openTabIfNeeded = false } = payload || {};
  if (!code && !globalPath && !selector) {
    throw new Error("Provide at least one of: code, globalPath, or selector");
  }

  let tab = null;
  let tempTab = null;

  if (payload.tabId != null) {
    tab = await chrome.tabs.get(Number(payload.tabId));
  } else if (payload.url) {
    const parsed = normalizeUrl(payload.url);
    const match = await findMatchingTab(parsed.href, null);
    tab = match.tab;
    if (!tab && openTabIfNeeded) {
      tempTab = await chrome.tabs.create({ url: parsed.href, active: false });
      await waitForTabReady(tempTab.id, 10000);
      tab = tempTab;
    }
  } else {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = activeTab || null;
  }

  if (!tab?.id) {
    throw new Error(
      "No matching open tab found. Open the target site in Chrome, pass a valid tabId, or set openTabIfNeeded: true."
    );
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      args: [{ code, globalPath, selector, attr, all }],
      func: async ({ code, globalPath, selector, attr, all }) => {
        const safeClone = (val) => {
          if (val === undefined) return null;
          try {
            return JSON.parse(
              JSON.stringify(val, (_k, v) => {
                if (typeof v === "bigint") return v.toString();
                if (typeof Element !== "undefined" && v instanceof Element) {
                  return {
                    tag: v.tagName,
                    id: v.id || undefined,
                    className: v.className || undefined,
                    text: (v.textContent || "").trim().slice(0, 500),
                  };
                }
                return v;
              })
            );
          } catch {
            return String(val);
          }
        };

        // CSP-safe global path extraction (e.g. "__NEXT_DATA__.props" or "window.__INITIAL_STATE__")
        if (globalPath) {
          const clean = String(globalPath).replace(/^window\./, "");
          const parts = clean.split(".").filter(Boolean);
          let cur = window;
          for (const p of parts) {
            if (cur == null) break;
            cur = cur[p];
          }
          return { ok: true, mode: "globalPath", result: safeClone(cur) };
        }

        // CSP-safe DOM selector extraction
        if (selector) {
          const extractNode = (el) => {
            if (!el) return null;
            if (attr === "html") return el.innerHTML;
            if (attr === "outerHTML") return el.outerHTML;
            if (attr) return el.getAttribute(attr);
            return (el.innerText || el.textContent || "").trim();
          };
          if (all) {
            const nodes = Array.from(document.querySelectorAll(selector));
            return { ok: true, mode: "selector", count: nodes.length, result: nodes.map(extractNode) };
          }
          const node = document.querySelector(selector);
          return { ok: true, mode: "selector", result: extractNode(node) };
        }

        // Arbitrary async JS execution in page MAIN world
        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction(code);
          const result = await fn();
          return { ok: true, mode: "code", result: safeClone(result) };
        } catch (err) {
          const msg = String(err);
          const isCsp = /unsafe-eval|Content Security Policy/i.test(msg);
          return {
            ok: false,
            error: msg,
            hint: isCsp
              ? "Target site CSP blocks eval/Function. Use CSP-safe fields `globalPath` (e.g. '__NEXT_DATA__') or `selector` instead, or use POST /api/fetch."
              : undefined,
          };
        }
      },
    });

    const res = results?.[0]?.result;
    if (!res) {
      throw new Error("Script execution returned no result (page may restrict scripting)");
    }
    return { ...res, tabId: tab.id, url: tab.url };
  } finally {
    if (tempTab?.id) {
      chrome.tabs.remove(tempTab.id).catch(() => {});
    }
  }
}
