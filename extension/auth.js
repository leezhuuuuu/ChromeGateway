function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("Missing required parameter: url");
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

export function getCapturedHeadersForHost(hostname, capturedHeadersMap) {
  const result = {};
  const baseDomain = getBaseDomain(hostname);

  // Merge parent/base domain first so exact hostname takes precedence
  if (baseDomain !== hostname && capturedHeadersMap.has(baseDomain)) {
    Object.assign(result, capturedHeadersMap.get(baseDomain));
  }
  if (capturedHeadersMap.has(hostname)) {
    Object.assign(result, capturedHeadersMap.get(hostname));
  }
  return result;
}

async function readStorageFromTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const readStore = (store) => {
        const out = {};
        try {
          for (let i = 0; i < store.length; i++) {
            const key = store.key(i);
            if (key !== null) {
              const val = store.getItem(key);
              out[key] =
                val && val.length > 20000
                  ? `${val.slice(0, 20000)}...[truncated:${val.length}]`
                  : val;
            }
          }
        } catch (err) {
          return { __error: String(err) };
        }
        return out;
      };
      return {
        localStorage: readStore(window.localStorage),
        sessionStorage: readStore(window.sessionStorage),
        userAgent: navigator.userAgent,
      };
    },
  });
  return results?.[0]?.result || null;
}

async function waitForTabReady(tabId, timeoutMs = 8000) {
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

async function findOriginTab(origin) {
  const tabs = await chrome.tabs.query({});
  const matches = tabs.filter((t) => {
    if (!t.url || !t.id) return false;
    try {
      return new URL(t.url).origin === origin;
    } catch {
      return false;
    }
  });
  matches.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
  return matches[0] || null;
}

export async function getSiteAuth(rawUrl, options = {}, capturedHeadersMap = new Map()) {
  const parsed = normalizeUrl(rawUrl);
  const url = parsed.href;
  const origin = parsed.origin;
  const domain = parsed.hostname;
  const openTab = Boolean(options.openTab);
  const includeStorage = options.includeStorage !== false;

  const existingTab = await findOriginTab(origin);

  // Collect all cookies matching URL (includes HttpOnly, Secure, SameSite)
  const cookieQuery = { url };
  if (existingTab?.cookieStoreId) {
    cookieQuery.storeId = existingTab.cookieStoreId;
  }
  const cookies = await chrome.cookies.getAll(cookieQuery);

  // Also grab partitioned cookies if supported in this Chrome version
  let allCookies = cookies;
  try {
    const partitioned = await chrome.cookies.getAll({
      ...cookieQuery,
      partitionKey: { topLevelSite: origin },
    });
    if (partitioned?.length) {
      const seen = new Set(cookies.map((c) => `${c.domain}|${c.path}|${c.name}`));
      for (const c of partitioned) {
        const k = `${c.domain}|${c.path}|${c.name}`;
        if (!seen.has(k)) {
          allCookies.push(c);
          seen.add(k);
        }
      }
    }
  } catch {
    // Older Chromium versions may not support partitionKey filter
  }

  const cookieHeader = allCookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const capturedHeaders = getCapturedHeadersForHost(domain, capturedHeadersMap);

  let localStorage = null;
  let sessionStorage = null;
  let userAgent = navigator.userAgent;
  let tabId = existingTab?.id ?? null;
  let storageSource = "none";

  if (includeStorage) {
    if (existingTab?.id) {
      try {
        const data = await readStorageFromTab(existingTab.id);
        if (data) {
          localStorage = data.localStorage;
          sessionStorage = data.sessionStorage;
          if (data.userAgent) userAgent = data.userAgent;
          storageSource = "existing_tab";
        }
      } catch (err) {
        storageSource = `tab_error: ${err.message}`;
      }
    } else if (openTab) {
      let tempTab = null;
      try {
        tempTab = await chrome.tabs.create({ url, active: false });
        await waitForTabReady(tempTab.id, 8000);
        const data = await readStorageFromTab(tempTab.id);
        if (data) {
          localStorage = data.localStorage;
          sessionStorage = data.sessionStorage;
          if (data.userAgent) userAgent = data.userAgent;
          storageSource = "temp_tab";
        }
      } catch (err) {
        storageSource = `temp_tab_error: ${err.message}`;
      } finally {
        if (tempTab?.id) {
          chrome.tabs.remove(tempTab.id).catch(() => {});
        }
      }
    } else {
      storageSource = "no_open_tab (pass openTab=1 to fetch storage silently)";
    }
  }

  return {
    url,
    origin,
    domain,
    tabFound: Boolean(existingTab),
    tabId,
    storageSource,
    cookieCount: allCookies.length,
    cookieHeader,
    cookies: allCookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      expirationDate: c.expirationDate ?? null,
    })),
    capturedHeaders,
    localStorage,
    sessionStorage,
    userAgent,
  };
}
