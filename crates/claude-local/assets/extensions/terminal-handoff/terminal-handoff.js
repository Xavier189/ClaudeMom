// Terminal Handoff — Claude Desktop Code 会话无缝交接至终端 CLI
//
// 能力：
// 1. 在 Claude Desktop 的 Code 会话页右下角提供轻量「>_ 终端继续」胶囊，点击自动释放空闲 Desktop 子进程并在本机终端以 claude --resume 续接；
// 2. 支持 Alt+Shift+T（或点击列表图标）呼出全量会话交接面板（原生 <dialog closedby="any">），跨目录检索 App + CLI 全部会话、一键终端接管、复制命令与手动触发增量同步；
// 3. 严格保留两边独立的 API 地址与模型配置，自动适应浅/深色主题与 React hydration 自愈。
(() => {
  if (window.__claudeMomTerminalHandoffLoaded) return;
  window.__claudeMomTerminalHandoffLoaded = true;

  const API_BASE = "/__codex_plus/session-handoff";
  const STYLESHEET_HREF = "/__codex_plus/ext/terminal-handoff/terminal-handoff.css";
  const SESSION_PATH_RE = /^\/(?:epitaxy|code)\/((?:local_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

  const ICONS = {
    terminal: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 6.5 4 3.5-4 3.5"/><path d="M10.5 14h5"/></svg>`,
    list: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5.5h9.5M7 10h9.5M7 14.5h9.5M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01"/></svg>`,
  };

  let fabEl = null;
  let resumeBtnEl = null;
  let dialogEl = null;
  let toastHost = null;
  let sessions = [];
  let searchQuery = "";
  let busyResume = false;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "iconSvg") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function showToast(message) {
    if (!toastHost || !toastHost.isConnected) {
      toastHost = el("div", { className: "cm-th-toast-host", role: "status", "aria-live": "polite" });
      document.body?.append(toastHost);
    }
    const item = el("div", { className: "cm-th-toast", text: message });
    toastHost.append(item);
    setTimeout(() => item.remove(), 3400);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const tmp = el("textarea", { style: "position:fixed;opacity:0" });
      tmp.value = text;
      document.body.append(tmp);
      tmp.select();
      try {
        return document.execCommand("copy");
      } catch {
        return false;
      } finally {
        tmp.remove();
      }
    }
  }

  function formatRelTime(ts) {
    if (!ts) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "刚刚";
    const m = Math.floor(diffSec / 60);
    if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时前`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} 天前`;
    return new Date(ts).toLocaleDateString("zh-CN");
  }

  function activeCodeSessionId() {
    const match = location.pathname.match(SESSION_PATH_RE);
    return match ? match[1] : null;
  }

  function isCodeSection() {
    return location.pathname === "/epitaxy" ||
      location.pathname.startsWith("/epitaxy/") ||
      location.pathname === "/code" ||
      location.pathname.startsWith("/code/");
  }

  async function resumeSession(payload) {
    if (busyResume) return;
    busyResume = true;
    if (resumeBtnEl) resumeBtnEl.disabled = true;
    try {
      const res = await fetch(`${API_BASE}/api/resume-in-terminal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.command) await copyText(data.command);
      if (res.status === 409 && data.busy) {
        showToast(`${data.error}（续接命令已复制）`);
        return;
      }
      if (!res.ok || !data.ok) {
        showToast(data.error || `交接失败 (${res.status})`);
        return;
      }
      const released = data.releasedPid ? "已释放空闲占用并" : "";
      if (data.terminalLaunched) {
        showToast(`${released}在 ${data.terminalApp || "终端"} 打开续接（命令已复制）`);
      } else {
        showToast(`${released}已复制续接命令，直接粘贴到终端即可`);
      }
      if (dialogEl?.open) {
        dialogEl.close();
      }
    } catch (err) {
      showToast(`无法访问本地交接服务：${err.message}`);
    } finally {
      busyResume = false;
      if (resumeBtnEl) resumeBtnEl.disabled = false;
    }
  }

  async function loadSessions() {
    try {
      const res = await fetch(`${API_BASE}/api/sessions`, { cache: "no-store" });
      const data = await res.json();
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
    } catch {
      sessions = [];
    }
    renderDialogList();
  }

  async function triggerSyncNow(btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await fetch(`${API_BASE}/api/sync-now`, { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        showToast(`同步完成：导入 ${data.cliImported} 条、更新 ${data.desktopUpdated} 条、历史 +${data.historyAdded}`);
        await loadSessions();
      } else {
        showToast(data.error || "同步失败");
      }
    } catch (err) {
      showToast(`同步失败：${err.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function attachClosedByFallback(dialog) {
    if ("closedBy" in HTMLDialogElement.prototype) return;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let downOut = false;
    dialog.addEventListener("pointerdown", (e) => { downOut = isOutside(e); });
    dialog.addEventListener("pointerup", (e) => {
      if (downOut && isOutside(e)) dialog.close();
      downOut = false;
    });
  }

  function renderDialogList() {
    if (!dialogEl) return;
    const listEl = dialogEl.querySelector(".cm-th-list");
    if (!listEl) return;
    const q = searchQuery.trim().toLowerCase();
    const filtered = sessions.filter((s) => {
      if (s.isArchived && !q) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.cliSessionId.toLowerCase().includes(q)
      );
    }).slice(0, 60);

    if (!filtered.length) {
      listEl.replaceChildren(el("li", { className: "cm-th-empty", text: q ? "没有匹配的会话" : "暂无可交接的 Claude Code 会话" }));
      return;
    }

    const rows = filtered.map((s) => {
      let badge = null;
      if (s.liveProcess?.entrypoint === "claude-desktop") {
        const isIdle = s.liveProcess.status === "idle";
        badge = el("span", {
          className: `cm-th-badge ${isIdle ? "cm-th-badge-idle" : "cm-th-badge-busy"}`,
          text: isIdle ? "App 空闲占用" : `App ${s.liveProcess.status}`,
        });
      } else if (s.source === "cli") {
        badge = el("span", { className: "cm-th-badge", text: "CLI" });
      }
      return el("li", { className: "cm-th-row" }, [
        el("div", { className: "cm-th-row-main" }, [
          el("div", { className: "cm-th-row-title-line" }, [
            el("span", { className: "cm-th-row-title", text: s.title, title: s.title }),
            badge,
          ]),
          el("span", {
            className: "cm-th-row-sub",
            text: `${s.projectName} · ${formatRelTime(s.lastActivityAt)} · ${s.cliSessionId.slice(0, 8)}`,
            title: s.cwd,
          }),
        ]),
        el("div", { className: "cm-th-row-btns" }, [
          el("button", {
            type: "button",
            className: "cm-th-btn",
            text: "复制命令",
            onClick: async () => {
              await copyText(s.command);
              showToast("已复制终端续接命令");
            },
          }),
          el("button", {
            type: "button",
            className: "cm-th-btn cm-th-btn-primary",
            text: "终端继续",
            onClick: () => resumeSession({ sessionId: s.sessionId, cliSessionId: s.cliSessionId, cwd: s.cwd }),
          }),
        ]),
      ]);
    });
    listEl.replaceChildren(...rows);
  }

  function ensureDialog() {
    if (dialogEl && dialogEl.isConnected) return dialogEl;
    const syncBtn = el("button", {
      type: "button",
      className: "cm-th-btn",
      text: "立即同步",
      onClick: () => triggerSyncNow(syncBtn),
    });
    const closeBtn = el("button", {
      type: "button",
      className: "cm-th-btn",
      autofocus: true,
      text: "关闭",
      onClick: () => dialogEl.close(),
    });
    const searchInput = el("input", {
      type: "search",
      className: "cm-th-search",
      placeholder: "搜索会话标题、项目名、目录或 UUID…",
      "aria-label": "搜索 Claude Code 会话",
      onInput: (e) => {
        searchQuery = e.target.value;
        renderDialogList();
      },
    });
    dialogEl = el("dialog", {
      className: "cm-th-dialog",
      closedby: "any",
      "aria-labelledby": "cm-th-dialog-title",
    }, [
      el("div", { className: "cm-th-dialog-head" }, [
        el("h1", { id: "cm-th-dialog-title", className: "cm-th-dialog-title", text: "交接到终端继续（claude --resume）" }),
        el("div", { className: "cm-th-dialog-actions" }, [syncBtn, closeBtn]),
      ]),
      el("div", { className: "cm-th-search-bar" }, [searchInput]),
      el("ul", { className: "cm-th-list", role: "list" }),
      el("div", { className: "cm-th-dialog-foot" }, [
        el("span", { text: "终端随时运行 ccr 也可跨目录列出并续接全部会话（API 与模型配置各自独立）" }),
        el("span", { text: "快捷键 Alt+Shift+T" }),
      ]),
    ]);
    attachClosedByFallback(dialogEl);
    dialogEl.addEventListener("close", () => {
      dialogEl.returnValue = "";
    });
    document.body.append(dialogEl);
    return dialogEl;
  }

  function openHandoffDialog() {
    const dlg = ensureDialog();
    const input = dlg.querySelector(".cm-th-search");
    if (input) input.value = searchQuery;
    if (!dlg.open) dlg.showModal();
    loadSessions();
  }

  function updateFabVisibility() {
    if (!fabEl) return;
    const sid = activeCodeSessionId();
    const show = isCodeSection();
    fabEl.hidden = !show;
    if (resumeBtnEl) {
      resumeBtnEl.hidden = !sid;
    }
  }

  function ensureMounted() {
    if (document.head && !document.querySelector(`link[href="${STYLESHEET_HREF}"]`)) {
      const nonce = document.querySelector("script[nonce], link[nonce]")?.nonce ||
        document.querySelector("script[nonce], link[nonce]")?.getAttribute("nonce") ||
        undefined;
      document.head.append(el("link", { rel: "stylesheet", href: STYLESHEET_HREF, nonce }));
    }
    if (!fabEl) {
      resumeBtnEl = el("button", {
        type: "button",
        className: "cm-th-fab-btn",
        title: "释放当前空闲占用并在终端继续 (Alt+Shift+T)",
        onClick: () => {
          const sid = activeCodeSessionId();
          if (sid) resumeSession({ sessionId: sid });
          else openHandoffDialog();
        },
      }, [el("span", { iconSvg: ICONS.terminal }), "终端继续"]);
      const listBtn = el("button", {
        type: "button",
        className: "cm-th-fab-btn cm-th-fab-icon-btn",
        title: "查看全部 App + CLI 会话 (Alt+Shift+T)",
        "aria-label": "打开会话交接列表",
        onClick: openHandoffDialog,
      }, [el("span", { iconSvg: ICONS.list })]);
      fabEl = el("div", { className: "cm-th-fab", hidden: true }, [resumeBtnEl, listBtn]);
    }
    if (!fabEl.isConnected && document.body) {
      document.body.append(fabEl);
    }
    updateFabVisibility();
  }

  const origPush = history.pushState.bind(history);
  const origReplace = history.replaceState.bind(history);
  history.pushState = function (...args) {
    const out = origPush(...args);
    queueMicrotask(updateFabVisibility);
    return out;
  };
  history.replaceState = function (...args) {
    const out = origReplace(...args);
    queueMicrotask(updateFabVisibility);
    return out;
  };
  window.addEventListener("popstate", updateFabVisibility);

  window.addEventListener("keydown", (event) => {
    if (event.altKey && event.shiftKey && event.code === "KeyT") {
      event.preventDefault();
      openHandoffDialog();
    }
  });

  function boot() {
    ensureMounted();
    setInterval(ensureMounted, 2000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
