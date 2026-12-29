let recordingState = {
  active: false,
  tabId: null,
  domain: null,
  startedAt: null,
  entries: [],
};

export function getRecordingStatus() {
  return {
    active: recordingState.active,
    tabId: recordingState.tabId,
    domain: recordingState.domain,
    count: recordingState.entries.length,
  };
}

export function appendRecordedEntry(entry) {
  if (!recordingState.active || !entry) return;
  if (recordingState.entries.length >= 100) return;
  recordingState.entries.push(entry);
}

function formatRecordedMarkdown(domain, entries) {
  const lines = [
    `# ${domain} 录制接口笔记`,
    "",
    `> 录制时间：${new Date().toISOString()}，共捕获 ${entries.length} 条 API 请求（建议优先使用 \`POST /api/fetch\` 复用当前登录态调用）。`,
    "",
  ];

  // Deduplicate by method + pathname (keep the most recent sample with a body)
  const seen = new Map();
  for (const e of entries) {
    let key = `${e.method} ${e.url}`;
    try {
      const u = new URL(e.url);
      key = `${e.method} ${u.origin}${u.pathname}`;
    } catch {
      // keep raw key
    }
    seen.set(key, e);
  }

  let idx = 1;
  for (const e of seen.values()) {
    lines.push(`## ${idx}. \`${e.method}\` \`${e.url}\``);
    lines.push(`- **Status**: \`${e.status ?? "unknown"}\` (${e.resContentType || "unknown"})`);
    if (e.reqHeaders && Object.keys(e.reqHeaders).length > 0) {
      lines.push(`- **Headers**: \`${JSON.stringify(e.reqHeaders)}\``);
    }
    if (e.reqBody) {
      lines.push("- **Request Body Sample**:");
      lines.push("```");
      lines.push(e.reqBody);
      lines.push("```");
    }
    if (e.resBody) {
      lines.push("- **Response Preview**:");
      lines.push("```");
      lines.push(e.resBody);
      lines.push("```");
    }
    lines.push("");
    idx++;
  }

  return lines.join("\n");
}

export async function startRecordingTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    return { ok: false, error: "当前标签页不是普通网页（http/https），无法录制。" };
  }

  const domain = new URL(tab.url).hostname;
  recordingState = {
    active: true,
    tabId: tab.id,
    domain,
    startedAt: new Date().toISOString(),
    entries: [],
  };

  // 1. Inject isolated-world bridge to relay postMessage -> background
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: () => {
      if (window.__CG_REC_BRIDGE__) {
        window.removeEventListener("message", window.__CG_REC_BRIDGE__);
      }
      const onMsg = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.__cg_rec !== true) return;
        chrome.runtime.sendMessage({ type: "cg:recorded_call", entry: ev.data.entry }).catch(() => {});
      };
      window.__CG_REC_BRIDGE__ = onMsg;
      window.addEventListener("message", onMsg);
    },
  });

  // 2. Inject MAIN-world fetch & XHR hook (zero Chrome debugger yellow banner!)
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: () => {
      if (window.__CG_REC_ACTIVE__) return;
      window.__CG_REC_ACTIVE__ = true;

      const origFetch = window.fetch;
      const origXhrOpen = XMLHttpRequest.prototype.open;
      const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
      const origXhrSend = XMLHttpRequest.prototype.send;

      window.__CG_REC_RESTORE__ = () => {
        window.__CG_REC_ACTIVE__ = false;
        window.fetch = origFetch;
        XMLHttpRequest.prototype.open = origXhrOpen;
        XMLHttpRequest.prototype.setRequestHeader = origXhrSetHeader;
        XMLHttpRequest.prototype.send = origXhrSend;
      };

      const STATIC_RE = /\.(js|css|png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|map)(\?|$)/i;
      const clip = (val, max) => {
        if (val == null) return null;
        const s = typeof val === "string" ? val : String(val);
        return s.length > max ? `${s.slice(0, max)}...` : s;
      };
      const filterHeaders = (raw) => {
        const out = {};
        if (!raw) return out;
        const entries = raw instanceof Headers ? Array.from(raw.entries()) : Object.entries(raw);
        for (const [k, v] of entries) {
          const lower = k.toLowerCase();
          if (lower === "cookie") continue;
          if (lower === "authorization" || lower.includes("token") || lower.includes("csrf")) {
            out[k] = "<auto_captured>";
          } else {
            out[k] = clip(v, 120);
          }
        }
        return out;
      };
      const emit = (entry) => {
        if (!entry.url || STATIC_RE.test(entry.url)) return;
        window.postMessage({ __cg_rec: true, entry }, "*");
      };

      window.fetch = async function (...args) {
        const [input, init = {}] = args;
        const url = typeof input === "string" ? new URL(input, location.href).href : input?.url || "";
        const method = String(init.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
        const reqHeaders = filterHeaders(init.headers || (typeof input === "object" ? input?.headers : null));
        const reqBody = typeof init.body === "string" ? clip(init.body, 800) : init.body ? "[non-string body]" : null;

        const res = await origFetch.apply(this, args);
        try {
          const ct = res.headers.get("content-type") || "";
          let resBody = null;
          if (/json|text|xml|graphql/i.test(ct)) {
            resBody = clip(await res.clone().text(), 1200);
          }
          emit({ ts: Date.now(), method, url, reqHeaders, reqBody, status: res.status, resContentType: ct, resBody });
        } catch {
          // Never interfere with page fetch
        }
        return res;
      };

      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__cg_meta = {
          method: String(method || "GET").toUpperCase(),
          url: url ? new URL(String(url), location.href).href : "",
          reqHeaders: {},
        };
        return origXhrOpen.call(this, method, url, ...rest);
      };

      XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (this.__cg_meta) {
          const lower = String(name).toLowerCase();
          if (lower !== "cookie") {
            this.__cg_meta.reqHeaders[name] =
              lower === "authorization" || lower.includes("token") || lower.includes("csrf")
                ? "<auto_captured>"
                : clip(value, 120);
          }
        }
        return origXhrSetHeader.call(this, name, value);
      };

      XMLHttpRequest.prototype.send = function (body) {
        if (this.__cg_meta) {
          const meta = this.__cg_meta;
          meta.reqBody = typeof body === "string" ? clip(body, 800) : body ? "[non-string body]" : null;
          this.addEventListener("loadend", () => {
            try {
              const ct = this.getResponseHeader("content-type") || "";
              let resBody = null;
              if ((!this.responseType || this.responseType === "text") && /json|text|xml|graphql/i.test(ct)) {
                resBody = clip(this.responseText, 1200);
              }
              emit({
                ts: Date.now(),
                method: meta.method,
                url: meta.url,
                reqHeaders: meta.reqHeaders,
                reqBody: meta.reqBody,
                status: this.status,
                resContentType: ct,
                resBody,
              });
            } catch {
              // Ignore
            }
          });
        }
        return origXhrSend.call(this, body);
      };
    },
  });

  return { ok: true, tabId: tab.id, domain };
}

export async function stopRecordingTab() {
  const { active, tabId, domain, entries } = recordingState;
  recordingState = { active: false, tabId: null, domain: null, startedAt: null, entries: [] };

  if (!active) {
    return { ok: false, error: "当前没有进行中的录制。" };
  }

  if (tabId) {
    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => {
          if (typeof window.__CG_REC_RESTORE__ === "function") {
            window.__CG_REC_RESTORE__();
            delete window.__CG_REC_RESTORE__;
          }
        },
      })
      .catch(() => {});

    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: () => {
          if (window.__CG_REC_BRIDGE__) {
            window.removeEventListener("message", window.__CG_REC_BRIDGE__);
            delete window.__CG_REC_BRIDGE__;
          }
        },
      })
      .catch(() => {});
  }

  if (entries.length === 0) {
    return { ok: true, domain, count: 0, markdown: null };
  }

  const markdown = formatRecordedMarkdown(domain, entries);
  return { ok: true, domain, count: entries.length, markdown };
}
