const $ = (id) => document.getElementById(id);

const ICON_COPY =
  '<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const ICON_CHECK =
  '<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

const isSidePanel = new URLSearchParams(location.search).get("mode") === "sidepanel";
if (isSidePanel) {
  document.body.classList.add("is-sidepanel");
  $("btnSidePanel")?.classList.add("hidden");
}

// Theme initialization
const savedTheme = localStorage.getItem("cg_theme") || "dark";
document.documentElement.setAttribute("data-theme", savedTheme);

let state = null;
let cachedWindowId = null;
let activeTabName = "overview";
let logFilter = "all";
let captureDomain = "";
let captureQuery = "";
let captureData = { domains: [], requests: [] };
let expandedCaptureKeys = new Set();
let promptDirty = false;
let toastTimer = null;

// Cache current window ID upfront so chrome.sidePanel.open runs synchronously in user gesture
chrome.windows?.getCurrent?.((w) => {
  if (w?.id != null) cachedWindowId = w.id;
});

function showToast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2000);
}

async function copyText(text, triggerBtn = null, toastMsg = "已复制") {
  await navigator.clipboard.writeText(text);
  if (triggerBtn && triggerBtn.classList.contains("icon-btn-sm")) {
    const prev = triggerBtn.innerHTML;
    triggerBtn.innerHTML = ICON_CHECK;
    triggerBtn.classList.add("is-copied");
    setTimeout(() => {
      triggerBtn.innerHTML = prev;
      triggerBtn.classList.remove("is-copied");
    }, 1500);
  } else {
    showToast(toastMsg);
  }
}

async function sendMsg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function methodClass(method) {
  const m = String(method || "GET").toUpperCase();
  if (m === "GET") return "m-get";
  if (m === "POST") return "m-post";
  if (m === "PUT" || m === "PATCH") return "m-put";
  if (m === "DELETE") return "m-delete";
  return "m-other";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ============================================================================
// Tab Switching (Fluid Sliding Indicator)
// ============================================================================
function switchTab(name) {
  activeTabName = name;
  const btns = document.querySelectorAll(".tab-btn");
  let idx = 0;
  btns.forEach((btn) => {
    const match = btn.dataset.tab === name;
    btn.classList.toggle("is-active", match);
    btn.setAttribute("aria-selected", String(match));
    if (match) idx = Number(btn.dataset.idx) || 0;
  });
  $("tabIndicator").style.transform = `translateX(${idx * 100}%)`;

  document.querySelectorAll(".pane").forEach((pane) => {
    pane.classList.toggle("is-active", pane.id === `pane-${name}`);
  });

  if (name === "capture") {
    refreshCapture();
  }
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

document.querySelectorAll("[data-jump]").forEach((el) => {
  if (el.tagName === "BUTTON") {
    el.addEventListener("click", () => switchTab(el.dataset.jump));
  }
});

// ============================================================================
// Reusable Slide-Over Sheet
// ============================================================================
function openSheet({ title, subtitle = "", bodyEl, footerButtons = [] }) {
  $("sheetTitle").textContent = title;
  $("sheetSubtitle").textContent = subtitle;
  const body = $("sheetBody");
  body.innerHTML = "";
  if (typeof bodyEl === "string") {
    body.innerHTML = bodyEl;
  } else if (bodyEl) {
    body.appendChild(bodyEl);
  }
  const foot = $("sheetFoot");
  foot.innerHTML = "";
  for (const cfg of footerButtons) {
    const b = document.createElement("button");
    b.className = `btn btn-sm ${cfg.variant || "btn-outline"}`;
    b.textContent = cfg.label;
    b.addEventListener("click", cfg.onClick);
    foot.appendChild(b);
  }
  $("sheetBackdrop").classList.remove("hidden");
  $("sheetBackdrop").setAttribute("aria-hidden", "false");
}

function closeSheet() {
  $("sheetBackdrop").classList.add("hidden");
  $("sheetBackdrop").setAttribute("aria-hidden", "true");
}

$("btnCloseSheet").addEventListener("click", closeSheet);
$("sheetBackdrop").addEventListener("click", (e) => {
  if (e.target === $("sheetBackdrop")) closeSheet();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSheet();
});

// ============================================================================
// Overview & Global Render
// ============================================================================
function renderOverview(s) {
  $("versionPill").textContent = `v${s.version || "1.1.0"}`;
  $("enabledToggle").checked = Boolean(s.enabled);
  $("skillUrl").textContent = `http://127.0.0.1:${s.port}/skill`;

  const id = s.extensionId || "";
  $("extIdShort").textContent = id.length > 10 ? `${id.slice(0, 5)}…${id.slice(-4)}` : id;

  // Status dot + badges + animated conic beam border
  const dot = $("statusDot");
  const statusText = $("statusText");
  const badge = $("bridgeBadge");
  const gwCard = $("gatewayCard");
  const errCallout = $("errorCallout");

  dot.className = "pulse-dot";
  badge.className = "status-pill";
  gwCard.classList.remove("is-live");

  if (!s.enabled) {
    dot.classList.add("is-off");
    badge.classList.add("is-off");
    badge.textContent = "已暂停";
    statusText.textContent = "总开关已关闭（API 返回 503）";
  } else if (s.connected) {
    dot.classList.add("is-ok");
    badge.classList.add("is-ok");
    badge.textContent = "Connected";
    statusText.textContent = "Native Bridge 已连接";
    gwCard.classList.add("is-live");
  } else {
    dot.classList.add("is-warn");
    badge.classList.add("is-warn");
    badge.textContent = "未连接";
    statusText.textContent = "等待 Native Bridge";
  }

  if (!s.connected && s.lastError) {
    $("errorCalloutText").textContent = `连接异常：${s.lastError}。点击下方「复制首次接入提示词」发给 Agent 即可自动修复。`;
    errCallout.classList.remove("hidden");
  } else {
    errCallout.classList.add("hidden");
  }

  // Active Tab Card
  const siteCard = $("activeSiteCard");
  const tab = s.activeTab;
  const rec = s.recording || {};
  siteCard.classList.toggle("is-recording", Boolean(rec.active));

  const siteBadge = $("activeSiteBadge");
  const pills = $("activeSitePills");

  if (tab) {
    $("activeSiteDomain").textContent = tab.domain;
    $("activeSiteTitle").textContent = tab.title || tab.url;
    $("pillCookies").textContent = String(tab.cookieCount ?? 0);
    $("pillHttpOnly").textContent = String(tab.httpOnlyCount ?? 0);
    $("pillHeaders").textContent = String((tab.capturedHeaderKeys || []).length);
    $("pillXhr").textContent = String(tab.recentRequestsCount ?? 0);
    pills.classList.remove("hidden");
    $("btnInspectAuth").disabled = false;
  } else {
    $("activeSiteDomain").textContent = "当前非普通网页";
    $("activeSiteTitle").textContent = "切换到任意 http/https 网站即可透视鉴权与录制接口";
    pills.classList.add("hidden");
    $("btnInspectAuth").disabled = true;
  }

  const btnRec = $("btnRecord");
  const btnRecLbl = $("btnRecordLabel");
  if (rec.active) {
    siteBadge.className = "status-pill is-rec";
    siteBadge.textContent = `录制中 · ${rec.count} 条`;
    btnRec.className = "btn btn-danger btn-grow";
    btnRecLbl.textContent = `停止并存为笔记 (${rec.count})`;
  } else {
    siteBadge.className = "chip-muted";
    siteBadge.textContent = tab ? `Tab #${tab.tabId}` : "待机";
    btnRec.className = "btn btn-primary btn-grow";
    btnRecLbl.textContent = "录制此页接口";
  }

  // Live telemetry counters
  const stats = s.stats || {};
  $("statTabs").textContent = String(stats.openTabsCount ?? 0);
  $("statSniffed").textContent = String(stats.sniffedDomainsCount ?? 0);
  $("statSkills").textContent = String(stats.siteSkillsCount ?? 0);
  $("statCalls").textContent = String(stats.totalCalls ?? 0);

  // Tab count badges
  updateTabBadge("tabCaptureBadge", stats.sniffedDomainsCount);
  updateTabBadge("tabSkillsBadge", stats.siteSkillsCount);
  updateTabBadge("tabLogsBadge", stats.totalCalls);

  // Custom prompt input (preserve user edits while typing)
  if (!promptDirty && document.activeElement !== $("customPromptInput")) {
    $("customPromptInput").value = s.customPrompt || "";
  }

  renderSkillsList(s.siteSkills || {});
  renderLogsList(s.auditLogs || []);
}

function updateTabBadge(id, count) {
  const el = $(id);
  if (count > 0) {
    el.textContent = count > 99 ? "99+" : String(count);
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
  }
}

// ============================================================================
// Tab 1: Passive Capture View
// ============================================================================
async function refreshCapture() {
  const res = await sendMsg({ type: "cg:get_captured_requests", domain: captureDomain });
  if (!res?.ok) return;
  captureData = res;

  // Populate domain selector while preserving current selection
  const select = $("captureDomainSelect");
  const prevVal = captureDomain;
  select.innerHTML = '<option value="">全部已嗅探站点</option>';
  for (const item of res.domains || []) {
    const opt = document.createElement("option");
    opt.value = item.domain;
    opt.textContent = `${item.domain} (${item.count})`;
    select.appendChild(opt);
  }
  if (prevVal && Array.from(select.options).some((o) => o.value === prevVal)) {
    select.value = prevVal;
  } else if (!prevVal && state?.activeTab?.domain) {
    const match = (res.domains || []).find((d) => d.domain === state.activeTab.domain);
    if (match) {
      captureDomain = match.domain;
      select.value = match.domain;
      const filtered = await sendMsg({ type: "cg:get_captured_requests", domain: captureDomain });
      if (filtered?.ok) captureData = filtered;
    }
  }

  renderCaptureList();
}

function renderCaptureList() {
  const container = $("captureList");
  const q = captureQuery.trim().toLowerCase();
  const list = (captureData.requests || []).filter((r) => {
    if (!q) return true;
    return (
      r.url.toLowerCase().includes(q) ||
      r.method.toLowerCase().includes(q) ||
      (r.domain || "").toLowerCase().includes(q)
    );
  });

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>暂无捕获到的 XHR / Fetch 请求。<br/>正常浏览网页后接口会自动出现在这里，可一键存为站点笔记。</p>
      </div>`;
    return;
  }

  container.innerHTML = "";
  for (const item of list.slice(0, 50)) {
    const key = `${item.ts}|${item.method}|${item.url}`;
    const isExpanded = expandedCaptureKeys.has(key);

    const card = document.createElement("div");
    card.className = "list-item";

    const head = document.createElement("div");
    head.className = "list-item-head";
    head.innerHTML = `
      <div class="list-item-left">
        <span class="method-tag ${methodClass(item.method)}">${escapeHtml(item.method)}</span>
        <span class="mono-path" title="${escapeHtml(item.url)}">${escapeHtml(item.path || item.url)}</span>
      </div>
      <span class="ms-tag">${escapeHtml(item.domain || "")}</span>
    `;

    head.addEventListener("click", () => {
      if (expandedCaptureKeys.has(key)) expandedCaptureKeys.delete(key);
      else expandedCaptureKeys.add(key);
      renderCaptureList();
    });
    card.appendChild(head);

    if (item.authHeaderKeys?.length) {
      const pills = document.createElement("div");
      pills.className = "mini-pills";
      pills.style.marginTop = "5px";
      for (const h of item.authHeaderKeys.slice(0, 4)) {
        const p = document.createElement("span");
        p.className = "mini-pill is-accent";
        p.textContent = h;
        pills.appendChild(p);
      }
      card.appendChild(pills);
    }

    if (isExpanded) {
      const detail = document.createElement("div");
      detail.className = "item-detail";

      const urlBlock = document.createElement("div");
      urlBlock.className = "code-block";
      urlBlock.textContent = item.url;
      detail.appendChild(urlBlock);

      if (item.bodyPreview) {
        const bodyBlock = document.createElement("div");
        bodyBlock.className = "code-block";
        bodyBlock.textContent = item.bodyPreview;
        detail.appendChild(bodyBlock);
      }

      const actions = document.createElement("div");
      actions.className = "btn-row";
      const btnCopyFetch = document.createElement("button");
      btnCopyFetch.className = "btn btn-outline btn-sm";
      btnCopyFetch.textContent = "复制 Mode B fetch JSON";
      btnCopyFetch.addEventListener("click", (e) => {
        e.stopPropagation();
        const snippet = JSON.stringify(
          {
            url: item.url,
            method: item.method,
            ...(item.bodyPreview ? { body: item.bodyPreview } : {}),
            context: "auto",
          },
          null,
          2
        );
        copyText(snippet, null, "已复制 Mode B 请求体");
      });
      actions.appendChild(btnCopyFetch);
      detail.appendChild(actions);
      card.appendChild(detail);
    }

    container.appendChild(card);
  }
}

$("captureDomainSelect").addEventListener("change", (e) => {
  captureDomain = e.target.value;
  refreshCapture();
});

$("captureSearch").addEventListener("input", (e) => {
  captureQuery = e.target.value;
  renderCaptureList();
});

$("btnExportCapture").addEventListener("click", async () => {
  const targetDomain = captureDomain || state?.activeTab?.domain || captureData.domains?.[0]?.domain;
  if (!targetDomain) {
    showToast("暂无可导出的域名抓包");
    return;
  }
  const res = await sendMsg({ type: "cg:export_captured_to_skill", domain: targetDomain });
  if (res?.ok) {
    showToast(`已将 ${res.domain} (${res.count} 个接口) 存为笔记`);
    await refresh();
    switchTab("skills");
  } else {
    showToast(res?.error || "导出失败");
  }
});

// ============================================================================
// Tab 2: Skills & Custom Prompt View
// ============================================================================
function renderSkillsList(skillsMap) {
  const container = $("siteSkillsList");
  const entries = Object.entries(skillsMap || {});
  if (entries.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>还没有站点接口笔记。<br/>可点击「新建笔记」、在概览页录制接口，或在抓包页一键导出。</p>
      </div>`;
    return;
  }

  container.innerHTML = "";
  for (const [name, content] of entries) {
    const summary =
      content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#") && !l.startsWith("```")) || "";

    const item = document.createElement("div");
    item.className = "list-item";

    const head = document.createElement("div");
    head.className = "list-item-head";

    const left = document.createElement("div");
    left.className = "list-item-left";
    left.innerHTML = `<span class="mono-path">${escapeHtml(name)}</span>`;
    left.addEventListener("click", () => openSkillEditorSheet(name, content));

    const tools = document.createElement("div");
    tools.className = "endpoint-tools";

    const btnEdit = document.createElement("button");
    btnEdit.className = "btn btn-ghost btn-sm";
    btnEdit.textContent = "编辑";
    btnEdit.addEventListener("click", () => openSkillEditorSheet(name, content));

    const btnCopyLink = document.createElement("button");
    btnCopyLink.className = "icon-btn-sm";
    btnCopyLink.title = "复制站点笔记 GET 地址";
    btnCopyLink.innerHTML = ICON_COPY;
    btnCopyLink.addEventListener("click", () => {
      const url = `http://127.0.0.1:${state?.port || 18765}/skills/${encodeURIComponent(name)}`;
      copyText(url, btnCopyLink);
    });

    const btnDel = document.createElement("button");
    btnDel.className = "icon-btn-sm";
    btnDel.title = "删除笔记";
    btnDel.innerHTML =
      '<svg class="icon-xs" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>';
    btnDel.addEventListener("click", async () => {
      const res = await sendMsg({ type: "cg:delete_site_skill", name });
      if (res?.ok) {
        showToast(`已删除 ${name}`);
        await refresh();
      }
    });

    tools.appendChild(btnEdit);
    tools.appendChild(btnCopyLink);
    tools.appendChild(btnDel);

    head.appendChild(left);
    head.appendChild(tools);
    item.appendChild(head);

    if (summary) {
      const sub = document.createElement("div");
      sub.className = "meta-sub";
      sub.textContent = summary;
      item.appendChild(sub);
    }

    container.appendChild(item);
  }
}

function openSkillEditorSheet(existingName = "", existingContent = "") {
  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "10px";

  const defaultName = existingName || state?.activeTab?.domain || "";
  const defaultContent =
    existingContent ||
    `# ${defaultName || "example.com"} 接口笔记\n\n## 常用接口\n- \`GET https://${defaultName || "example.com"}/api/...\`\n`;

  wrap.innerHTML = `
    <div class="field-group">
      <label class="field-label" for="editSkillName">站点名称 / 域名</label>
      <input id="editSkillName" class="text-input" type="text" value="${escapeHtml(defaultName)}" placeholder="例如 github.com 或 oa.company.com" />
    </div>
    <div class="field-group">
      <label class="field-label" for="editSkillContent">Markdown 笔记正文（Agent 可通过 GET /skills/&lt;名称&gt; 读取）</label>
      <textarea id="editSkillContent" class="textarea-input" rows="12"></textarea>
    </div>
  `;
  wrap.querySelector("#editSkillContent").value = defaultContent;

  openSheet({
    title: existingName ? `编辑站点笔记` : "新建站点笔记",
    subtitle: "仅存于浏览器 chrome.storage.local，不写本地磁盘",
    bodyEl: wrap,
    footerButtons: [
      { label: "取消", variant: "btn-ghost", onClick: closeSheet },
      {
        label: "保存笔记",
        variant: "btn-primary",
        onClick: async () => {
          const name = wrap.querySelector("#editSkillName").value.trim();
          const content = wrap.querySelector("#editSkillContent").value;
          const res = await sendMsg({
            type: "cg:save_site_skill",
            name,
            content,
            previousName: existingName || null,
          });
          if (res?.ok) {
            closeSheet();
            showToast(`已保存 ${name}`);
            await refresh();
          } else {
            showToast(res?.error || "保存失败");
          }
        },
      },
    ],
  });
}

// ============================================================================
// Tab 3: Live Agent Logs View
// ============================================================================
function renderLogsList(logs) {
  const container = $("logsList");
  const filtered = (logs || []).filter((item) => {
    if (logFilter === "ok") return item.status >= 200 && item.status < 400;
    if (logFilter === "err") return item.status >= 400;
    return true;
  });

  if (filtered.length === 0) {
    const port = state?.port || 18765;
    const cmd = `curl -s http://127.0.0.1:${port}/skill`;
    container.innerHTML = `
      <div class="empty-state">
        <p>暂无匹配的 Agent 调用记录。<br/>在终端运行下面命令测试实时连通：</p>
        <button id="btnCopyTestCmd" class="empty-cmd">${escapeHtml(cmd)}</button>
      </div>`;
    $("btnCopyTestCmd")?.addEventListener("click", () => copyText(cmd, null, "已复制测试命令"));
    return;
  }

  container.innerHTML = "";
  for (const item of filtered) {
    const row = document.createElement("div");
    row.className = "log-row";
    const scClass = item.status < 300 ? "sc-ok" : item.status < 400 ? "sc-warn" : "sc-err";
    const domainTag = item.domain ? ` <span style="color:var(--fg-subtle)">[${escapeHtml(item.domain)}]</span>` : "";

    row.innerHTML = `
      <div class="list-item-left">
        <span class="method-tag ${methodClass(item.method)}">${escapeHtml(item.method)}</span>
        <span class="mono-path">${escapeHtml(item.path)}${domainTag}</span>
      </div>
      <div class="log-right">
        <span class="status-code ${scClass}">${item.status}</span>
        <span class="ms-tag">${item.ms}ms</span>
      </div>
    `;
    container.appendChild(row);
  }
}

document.querySelectorAll("#logFilters .filter-pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    logFilter = btn.dataset.filter;
    document.querySelectorAll("#logFilters .filter-pill").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
    });
    renderLogsList(state?.auditLogs || []);
  });
});

// ============================================================================
// Sheets: Live /skill Preview & Active Tab Auth Inspector
// ============================================================================
async function openLiveSkillPreview() {
  const res = await sendMsg({ type: "cg:get_live_skill_preview" });
  if (!res?.ok) {
    showToast("获取 /skill 预览失败");
    return;
  }
  const pre = document.createElement("pre");
  pre.className = "preview-pre";
  pre.textContent = res.markdown;

  openSheet({
    title: "实时 /skill 文档预览",
    subtitle: `GET http://127.0.0.1:${state?.port || 18765}/skill 返回的完整内容`,
    bodyEl: pre,
    footerButtons: [
      { label: "关闭", variant: "btn-ghost", onClick: closeSheet },
      {
        label: "复制全文",
        variant: "btn-primary",
        onClick: () => copyText(res.markdown, null, "已复制 /skill 全文"),
      },
    ],
  });
}

async function openAuthInspector() {
  const url = state?.activeTab?.url;
  if (!url) {
    showToast("当前标签页不是可检测网页");
    return;
  }
  const res = await sendMsg({ type: "cg:get_tab_auth_summary", url });
  if (!res?.ok) {
    showToast(res?.error || "获取鉴权摘要失败");
    return;
  }

  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "12px";

  const makeGroup = (label, pillsHtml, emptyText) => {
    const sec = document.createElement("div");
    sec.className = "field-group";
    sec.innerHTML = `<div class="field-label">${label}</div>`;
    if (pillsHtml) {
      const box = document.createElement("div");
      box.className = "mini-pills";
      box.innerHTML = pillsHtml;
      sec.appendChild(box);
    } else {
      sec.innerHTML += `<div class="chip-muted">${emptyText}</div>`;
    }
    return sec;
  };

  const cookiePills = (res.cookies || [])
    .map(
      (c) =>
        `<span class="mini-pill ${c.httpOnly ? "is-accent" : ""}" title="${escapeHtml(c.domain)}">${escapeHtml(c.name)}${c.httpOnly ? " · HttpOnly" : ""}</span>`
    )
    .join("");
  const headerPills = (res.capturedHeaderKeys || [])
    .map((k) => `<span class="mini-pill is-accent">${escapeHtml(k)}</span>`)
    .join("");
  const lsPills = (res.localStorageKeys || [])
    .slice(0, 30)
    .map((k) => `<span class="mini-pill">${escapeHtml(k)}</span>`)
    .join("");

  wrap.appendChild(makeGroup(`Cookies (${res.cookieCount}) — 绿标为 HttpOnly`, cookiePills, "无 Cookie"));
  wrap.appendChild(
    makeGroup(`已被动嗅探的认证/自定义头 (${(res.capturedHeaderKeys || []).length})`, headerPills, "暂无（在该页操作刷新一下即可嗅探）")
  );
  wrap.appendChild(makeGroup(`localStorage 键名 (${(res.localStorageKeys || []).length})`, lsPills, "无 localStorage 数据"));

  openSheet({
    title: `鉴权透视 · ${res.domain}`,
    subtitle: "仅展示键名与属性；可按需一键复制 Cookie 头",
    bodyEl: wrap,
    footerButtons: [
      { label: "关闭", variant: "btn-ghost", onClick: closeSheet },
      {
        label: "复制 Cookie 请求头",
        variant: "btn-primary",
        onClick: () => copyText(res.cookieHeader || "", null, "已复制 Cookie 请求头"),
      },
    ],
  });
}

// ============================================================================
// Event Bindings & Polling
// ============================================================================
$("btnTheme").addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("cg_theme", next);
});

$("btnSidePanel").addEventListener("click", () => {
  const winId = cachedWindowId ?? state?.activeTab?.windowId;
  if (chrome.sidePanel?.open && winId != null) {
    chrome.sidePanel
      .open({ windowId: winId })
      .then(() => window.close())
      .catch((err) => showToast(`打开侧边栏失败：${err?.message || err}`));
  } else {
    showToast("当前浏览器版本不支持一键侧边栏");
  }
});

$("enabledToggle").addEventListener("change", async (e) => {
  await sendMsg({ type: "cg:set_enabled", enabled: e.target.checked });
  showToast(e.target.checked ? "ChromeGateway 已开启" : "ChromeGateway 已暂停");
  await refresh();
});

$("btnReconnect").addEventListener("click", async () => {
  await sendMsg({ type: "cg:reconnect" });
  await refresh();
  showToast(state?.connected ? "Native Bridge 重连成功" : "仍未连上，请检查本地桥接");
});

$("btnCopyUrl").addEventListener("click", () => {
  copyText($("skillUrl").textContent, $("btnCopyUrl"));
});

$("btnCopyId").addEventListener("click", () => {
  if (state?.extensionId) copyText(state.extensionId, null, "已复制固定插件 ID");
});

$("btnCopyPrompt").addEventListener("click", async () => {
  const res = await sendMsg({ type: "cg:get_bootstrap_prompt" });
  if (res?.prompt) {
    await copyText(res.prompt, null, "已复制首次接入提示词");
  }
});

$("btnPreviewSkill").addEventListener("click", openLiveSkillPreview);
$("btnOpenSkillPreview2").addEventListener("click", openLiveSkillPreview);
$("btnPreviewSkillInTab").addEventListener("click", openLiveSkillPreview);
$("btnInspectAuth").addEventListener("click", openAuthInspector);
$("btnNewSkill").addEventListener("click", () => openSkillEditorSheet("", ""));

$("customPromptInput").addEventListener("input", () => {
  promptDirty = true;
  $("promptDirtyDot").classList.remove("hidden");
});

$("btnSavePrompt").addEventListener("click", async () => {
  await sendMsg({ type: "cg:save_custom_prompt", customPrompt: $("customPromptInput").value });
  promptDirty = false;
  $("promptDirtyDot").classList.add("hidden");
  showToast("已保存全局附加规则");
});

$("btnClearLogs").addEventListener("click", async () => {
  await sendMsg({ type: "cg:clear_logs" });
  showToast("已清空调用日志");
  await refresh();
});

$("btnRecord").addEventListener("click", async () => {
  if (state?.recording?.active) {
    const res = await sendMsg({ type: "cg:stop_recording" });
    if (res?.ok) {
      showToast(res.count > 0 ? `已保存 ${res.domain} (${res.count} 条接口)` : "未捕获到接口，已停止");
      if (res.count > 0) switchTab("skills");
    } else {
      showToast(res?.error || "停止失败");
    }
  } else {
    const res = await sendMsg({ type: "cg:start_recording" });
    if (res?.ok) {
      showToast(`开始录制 ${res.domain}（在网页中操作后点停止）`);
    } else {
      showToast(res?.error || "启动录制失败");
    }
  }
  await refresh();
});

async function refresh() {
  try {
    const s = await sendMsg({ type: "cg:get_state" });
    if (s) {
      state = s;
      renderOverview(s);
    }
  } catch (err) {
    $("statusDot").className = "pulse-dot is-warn";
    $("statusText").textContent = "Service Worker 未就绪";
    $("errorCalloutText").textContent = `后台脚本通信失败：${err?.message || String(err)}（请在扩展页刷新）`;
    $("errorCallout").classList.remove("hidden");
  }
}

refresh();
setInterval(() => {
  refresh();
  if (activeTabName === "capture") refreshCapture();
}, 2500);
