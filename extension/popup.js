const $ = (id) => document.getElementById(id);

let currentState = null;
let toastTimer = null;

function showToast(text) {
  const el = $("toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2000);
}

async function sendMsg(msg) {
  return chrome.runtime.sendMessage(msg);
}

function renderState(state) {
  currentState = state;

  $("enabledToggle").checked = Boolean(state.enabled);
  $("skillUrl").textContent = `http://127.0.0.1:${state.port}/skill`;

  const dot = $("statusDot");
  const statusText = $("statusText");
  const banner = $("errorBanner");

  dot.className = "dot";
  if (!state.enabled) {
    dot.classList.add("dot-off");
    statusText.textContent = "总开关已暂停（API 返回 503）";
  } else if (state.connected) {
    dot.classList.add("dot-ok");
    statusText.textContent = "Native Bridge 已连接";
  } else {
    dot.classList.add("dot-warn");
    statusText.textContent = "Native Bridge 未连接";
  }

  if (!state.connected && state.lastError) {
    banner.textContent = `未连上本地桥接：${state.lastError}（复制接入提示词发给 Agent 即可自动配置并排错）`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  const btnRec = $("btnRecord");
  if (state.recording?.active) {
    btnRec.textContent = `停止并保存 (${state.recording.count})`;
    btnRec.classList.add("btn-recording");
  } else {
    btnRec.textContent = "录制当前页接口";
    btnRec.classList.remove("btn-recording");
  }

  if (document.activeElement !== $("customPromptInput")) {
    $("customPromptInput").value = state.customPrompt || "";
  }

  // Render site skills
  const skills = state.siteSkills || {};
  const names = Object.keys(skills);
  $("skillCount").textContent = String(names.length);
  const skillsEl = $("siteSkillsList");
  skillsEl.innerHTML = "";
  if (names.length === 0) {
    skillsEl.innerHTML = '<div class="empty-hint">暂无站点笔记（可点击「录制当前页接口」或由 Agent 自动写入）</div>';
  } else {
    for (const name of names) {
      const row = document.createElement("div");
      row.className = "skill-item";
      const code = document.createElement("code");
      code.textContent = name;
      const del = document.createElement("button");
      del.className = "btn-mini";
      del.textContent = "删除";
      del.addEventListener("click", async () => {
        const res = await sendMsg({ type: "cg:delete_site_skill", name });
        if (res?.ok) {
          showToast(`已删除 ${name}`);
          await refresh();
        }
      });
      row.appendChild(code);
      row.appendChild(del);
      skillsEl.appendChild(row);
    }
  }

  // Render audit logs
  const logsEl = $("logsList");
  logsEl.innerHTML = "";
  const logs = state.auditLogs || [];
  if (logs.length === 0) {
    logsEl.innerHTML = '<div class="empty-hint">暂无调用记录</div>';
  } else {
    for (const item of logs) {
      const row = document.createElement("div");
      row.className = "log-row";
      const left = document.createElement("span");
      left.className = "log-left";
      left.textContent = `${item.method} ${item.path}${item.domain ? ` [${item.domain}]` : ""}`;
      const right = document.createElement("span");
      right.className = item.status < 400 ? "log-ok" : "log-err";
      right.textContent = `${item.status} ${item.ms}ms`;
      row.appendChild(left);
      row.appendChild(right);
      logsEl.appendChild(row);
    }
  }
}

async function refresh() {
  try {
    const state = await sendMsg({ type: "cg:get_state" });
    if (state) renderState(state);
  } catch (err) {
    $("statusDot").className = "dot dot-warn";
    $("statusText").textContent = "Service Worker 未就绪";
    const banner = $("errorBanner");
    banner.textContent = `后台脚本通信失败：${err?.message || String(err)}（请在扩展页点一下刷新）`;
    banner.classList.remove("hidden");
  }
}

$("enabledToggle").addEventListener("change", async (e) => {
  await sendMsg({ type: "cg:set_enabled", enabled: e.target.checked });
  showToast(e.target.checked ? "网关已开启" : "网关已暂停");
  await refresh();
});

$("btnReconnect").addEventListener("click", async () => {
  await sendMsg({ type: "cg:reconnect" });
  await refresh();
  showToast(currentState?.connected ? "重连成功" : "仍未连接，请检查本地桥接");
});

$("btnCopyPrompt").addEventListener("click", async () => {
  const res = await sendMsg({ type: "cg:get_bootstrap_prompt" });
  if (res?.prompt) {
    await navigator.clipboard.writeText(res.prompt);
    showToast("已复制接入提示词");
  }
});

$("btnCopyUrl").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("skillUrl").textContent);
  showToast("已复制 /skill 地址");
});

$("btnCopyId").addEventListener("click", async () => {
  if (currentState?.extensionId) {
    await navigator.clipboard.writeText(currentState.extensionId);
    showToast("已复制插件 ID");
  }
});

$("btnSavePrompt").addEventListener("click", async () => {
  await sendMsg({ type: "cg:save_custom_prompt", customPrompt: $("customPromptInput").value });
  showToast("已保存附加规则");
});

$("btnClearLogs").addEventListener("click", async () => {
  await sendMsg({ type: "cg:clear_logs" });
  await refresh();
});

$("btnRecord").addEventListener("click", async () => {
  if (currentState?.recording?.active) {
    const res = await sendMsg({ type: "cg:stop_recording" });
    if (res?.ok) {
      showToast(res.count > 0 ? `已保存 ${res.domain} (${res.count}条)` : "未捕获到接口，已停止");
    } else {
      showToast(res?.error || "停止失败");
    }
  } else {
    const res = await sendMsg({ type: "cg:start_recording" });
    if (res?.ok) {
      showToast(`开始录制 ${res.domain}`);
    } else {
      showToast(res?.error || "启动录制失败");
    }
  }
  await refresh();
});

refresh();
setInterval(refresh, 2000);
