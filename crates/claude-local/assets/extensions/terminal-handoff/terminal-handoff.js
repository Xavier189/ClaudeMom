// Terminal Handoff — Claude Desktop Code 会话无缝交接至终端 CLI
//
// 能力：
// 1. 在 Claude Desktop 的 Code 会话页右下角提供轻量「>_ 终端继续」胶囊，点击自动释放空闲 Desktop 子进程并在本机终端以 claude --resume 续接；
// 2. 支持 Alt+Shift+T（或点击列表图标）呼出命令面板式会话交接弹窗（原生 <dialog closedby="any">），支持实时检索、键盘 ↑↓/↵ 导航、一键终端接管、复制命令与手动增量同步；
// 3. 严格保留两边独立的 API 地址与模型配置，自动适应浅/深色主题与 React hydration 自愈。
(() => {
  if (window.__claudeMomTerminalHandoffLoaded) return;
  window.__claudeMomTerminalHandoffLoaded = true;

  const API_BASE = "/__codex_plus/session-handoff";
  const STYLESHEET_HREF = "/__codex_plus/ext/terminal-handoff/terminal-handoff.css";
  const SESSION_PATH_RE = /^\/(?:epitaxy|code)\/((?:local_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

  const ICONS = {
    terminal: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 6.5 4 3.5-4 3.5"/><path d="M10.5 14h5"/></svg>`,
    list: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5.5h9.5M7 10h9.5M7 14.5h9.5M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01"/></svg>`,
    search: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8.75" cy="8.75" r="5.25"/><path d="m16.5 16.5-3.6-3.6"/></svg>`,
    sync: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.25 10a6.25 6.25 0 0 1-10.7 4.4M3.75 10a6.25 6.25 0 0 1 10.7-4.4"/><path d="M14.5 3.25v2.6h-2.6M5.5 16.75v-2.6h2.6"/></svg>`,
    close: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9"/></svg>`,
    copy: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7.25" y="7.25" width="8.75" height="9.25" rx="1.75"/><path d="M4.5 12.75h-.75a1.5 1.5 0 0 1-1.5-1.5V4.5a1.5 1.5 0 0 1 1.5-1.5h6.75a1.5 1.5 0 0 1 1.5 1.5v.75"/></svg>`,
    check: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 10.5 3.6 3.5 7.4-7.8"/></svg>`,
    folder: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.25A1.75 1.75 0 0 1 4.75 4.5h3.1l1.7 1.75h5.7A1.75 1.75 0 0 1 17 8v6.25A1.75 1.75 0 0 1 15.25 16H4.75A1.75 1.75 0 0 1 3 14.25V6.25Z"/></svg>`,
  };

  let fabEl = null;
  let resumeBtnEl = null;
  let dialogEl = null;
  let toastHost = null;
  let lastFabPath = "";
  let sessions = [];
  let visibleSessions = [];
  let searchQuery = "";
  let selectedIndex = 0;
  let loadingSessions = false;
  let busyResume = false;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "iconSvg") node.innerHTML = v;
      else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, "");
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function showToast(message) {
    const supportsPopover = Object.hasOwn(HTMLElement.prototype, "popover");
    if (!toastHost || !toastHost.isConnected) {
      toastHost = el("div", {
        className: "cm-th-toast-host",
        role: "status",
        "aria-live": "polite",
        popover: supportsPopover ? "manual" : undefined,
      });
      document.body?.append(toastHost);
    }
    if (supportsPopover && typeof toastHost.showPopover === "function") {
      try {
        if (toastHost.matches(":popover-open")) toastHost.hidePopover();
        toastHost.showPopover();
      } catch {}
    }
    const item = el("div", { className: "cm-th-toast", text: message });
    toastHost.append(item);
    setTimeout(() => {
      item.remove();
      if (supportsPopover && toastHost && toastHost.childElementCount === 0 && typeof toastHost.hidePopover === "function") {
        try {
          if (toastHost.matches(":popover-open")) toastHost.hidePopover();
        } catch {}
      }
    }, 3400);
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

  function isCurrentSession(session, currentSid) {
    if (!currentSid) return false;
    const norm = currentSid.toLowerCase();
    const raw = norm.startsWith("local_") ? norm.slice(6) : norm;
    const sId = (session.sessionId || "").toLowerCase();
    const cliId = (session.cliSessionId || "").toLowerCase();
    return sId === norm || sId === `local_${raw}` || cliId === raw || cliId === norm;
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
    loadingSessions = true;
    if (!sessions.length) renderDialogList();
    try {
      const res = await fetch(`${API_BASE}/api/sessions`, { cache: "no-store" });
      const data = await res.json();
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
    } catch {
      sessions = [];
    } finally {
      loadingSessions = false;
    }
    renderDialogList();
  }

  async function triggerSyncNow(btn) {
    if (btn) {
      btn.disabled = true;
      btn.classList.add("cm-th-btn-icon-spin");
    }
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
      if (btn) {
        btn.disabled = false;
        btn.classList.remove("cm-th-btn-icon-spin");
      }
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

  function updateSelectedRowUi({ scroll = false } = {}) {
    if (!dialogEl) return;
    const rows = dialogEl.querySelectorAll(".cm-th-row");
    if (!rows.length) return;
    selectedIndex = Math.max(0, Math.min(selectedIndex, rows.length - 1));
    rows.forEach((row, idx) => {
      const active = idx === selectedIndex;
      row.dataset.selected = active ? "true" : "false";
      if (active && scroll) {
        row.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function buildStatusBadges(s, isCurrent) {
    const badges = [];
    if (isCurrent) {
      badges.push(el("span", { className: "cm-th-badge cm-th-badge-current" }, [
        el("span", { className: "cm-th-badge-dot", "aria-hidden": "true" }),
        "当前会话",
      ]));
    }
    if (s.liveProcess?.entrypoint === "claude-desktop") {
      const isIdle = s.liveProcess.status === "idle";
      badges.push(el("span", {
        className: `cm-th-badge ${isIdle ? "cm-th-badge-idle" : "cm-th-badge-busy"}`,
        title: isIdle
          ? "Desktop 子进程当前空闲，点击终端继续会自动安全释放并续接"
          : "Desktop 子进程正在回复中，请等空闲后再释放（可先复制命令）",
      }, [
        el("span", { className: "cm-th-badge-dot", "aria-hidden": "true" }),
        isIdle ? "App 空闲" : "App 运行中",
      ]));
    } else if (s.source === "cli") {
      badges.push(el("span", { className: "cm-th-badge", text: "CLI" }));
    }
    return badges;
  }

  function renderDialogList() {
    if (!dialogEl) return;
    const listEl = dialogEl.querySelector(".cm-th-list");
    const countEl = dialogEl.querySelector(".cm-th-search-count");
    const clearBtn = dialogEl.querySelector(".cm-th-search-clear");
    if (!listEl) return;

    const q = searchQuery.trim().toLowerCase();
    if (clearBtn) clearBtn.hidden = !q;

    const currentSid = activeCodeSessionId();
    const activeTotal = sessions.filter((s) => !s.isArchived).length;
    const filtered = sessions.filter((s) => {
      if (s.isArchived && !q) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        s.cliSessionId.toLowerCase().includes(q)
      );
    });

    if (!q && currentSid) {
      const idx = filtered.findIndex((s) => isCurrentSession(s, currentSid));
      if (idx > 0) {
        const [hit] = filtered.splice(idx, 1);
        filtered.unshift(hit);
      }
    }

    visibleSessions = filtered.slice(0, 60);
    if (selectedIndex >= visibleSessions.length) {
      selectedIndex = 0;
    }

    if (countEl) {
      if (loadingSessions && !sessions.length) {
        countEl.textContent = "加载中…";
      } else if (q) {
        countEl.textContent = `${visibleSessions.length} / ${sessions.length}`;
      } else {
        countEl.textContent = activeTotal ? `${activeTotal} 个会话` : "";
      }
    }

    if (loadingSessions && !sessions.length) {
      listEl.replaceChildren(el("li", { className: "cm-th-empty" }, [
        el("span", { className: "cm-th-empty-icon", iconSvg: ICONS.terminal }),
        el("span", { text: "正在读取本机 Claude Code 会话…" }),
      ]));
      return;
    }

    if (!visibleSessions.length) {
      listEl.replaceChildren(el("li", { className: "cm-th-empty" }, [
        el("span", { className: "cm-th-empty-icon", iconSvg: q ? ICONS.search : ICONS.terminal }),
        el("span", { text: q ? "没有找到匹配的会话" : "暂无可交接的 Claude Code 会话" }),
        q ? el("button", {
          type: "button",
          className: "cm-th-btn",
          text: "清空搜索",
          onClick: () => {
            searchQuery = "";
            const input = dialogEl.querySelector(".cm-th-search");
            if (input) {
              input.value = "";
              input.focus();
            }
            selectedIndex = 0;
            renderDialogList();
          },
        }) : null,
      ]));
      return;
    }

    const rows = visibleSessions.map((s, idx) => {
      const current = isCurrentSession(s, currentSid);
      const isBusyDesktop = s.liveProcess?.entrypoint === "claude-desktop" && s.liveProcess.status !== "idle";
      const copyBtn = el("button", {
        type: "button",
        className: "cm-th-btn cm-th-btn-icon",
        title: `复制命令：${s.command}`,
        "aria-label": `复制「${s.title}」的终端续接命令`,
        onClick: async (e) => {
          e.stopPropagation();
          const ok = await copyText(s.command);
          if (ok) {
            copyBtn.dataset.copied = "true";
            copyBtn.innerHTML = ICONS.check;
            showToast("已复制终端续接命令");
            setTimeout(() => {
              if (!copyBtn.isConnected) return;
              delete copyBtn.dataset.copied;
              copyBtn.innerHTML = ICONS.copy;
            }, 1600);
          }
        },
      });
      copyBtn.innerHTML = ICONS.copy;

      const resumeRowBtn = el("button", {
        type: "button",
        className: `cm-th-btn cm-th-resume-btn${isBusyDesktop ? " cm-th-resume-busy" : ""}`,
        title: isBusyDesktop
          ? "当前会话正在回复中，等空闲后可一键释放并交接"
          : `在终端继续 (${s.cliSessionId.slice(0, 8)})`,
        onClick: (e) => {
          e.stopPropagation();
          resumeSession({ sessionId: s.sessionId, cliSessionId: s.cliSessionId, cwd: s.cwd });
        },
      }, [
        el("span", { iconSvg: ICONS.terminal }),
        isBusyDesktop ? "运行中" : "终端继续",
      ]);

      return el("li", {
        className: "cm-th-row",
        dataset: {
          selected: idx === selectedIndex ? "true" : "false",
          current: current ? "true" : "false",
        },
        "aria-current": current ? "true" : undefined,
        onClick: () => {
          selectedIndex = idx;
          updateSelectedRowUi();
        },
        onDblclick: () => {
          resumeSession({ sessionId: s.sessionId, cliSessionId: s.cliSessionId, cwd: s.cwd });
        },
      }, [
        el("div", { className: "cm-th-row-main" }, [
          el("div", { className: "cm-th-row-title-line" }, [
            el("span", { className: "cm-th-row-title", text: s.title, title: s.title }),
            ...buildStatusBadges(s, current),
          ]),
          el("div", { className: "cm-th-row-meta", title: s.cwd }, [
            el("span", { className: "cm-th-meta-project" }, [
              el("span", { iconSvg: ICONS.folder }),
              s.projectName,
            ]),
            el("span", { className: "cm-th-meta-sep", text: "·", "aria-hidden": "true" }),
            el("span", { className: "cm-th-meta-time", text: formatRelTime(s.lastActivityAt) }),
            el("span", { className: "cm-th-meta-sep", text: "·", "aria-hidden": "true" }),
            el("code", { className: "cm-th-meta-id", text: s.cliSessionId.slice(0, 8) }),
          ]),
        ]),
        el("div", { className: "cm-th-row-btns" }, [copyBtn, resumeRowBtn]),
      ]);
    });
    listEl.replaceChildren(...rows);
  }

  function ensureDialog() {
    if (dialogEl && dialogEl.isConnected) return dialogEl;
    const syncBtn = el("button", {
      type: "button",
      className: "cm-th-btn cm-th-btn-ghost",
      title: "增量同步 App 与 CLI 会话列表及历史",
      onClick: () => triggerSyncNow(syncBtn),
    }, [el("span", { iconSvg: ICONS.sync }), "同步"]);

    const closeBtn = el("button", {
      type: "button",
      className: "cm-th-icon-close",
      "aria-label": "关闭",
      title: "关闭 (Esc)",
      onClick: () => dialogEl.close(),
    });
    closeBtn.innerHTML = ICONS.close;

    const clearBtn = el("button", {
      type: "button",
      className: "cm-th-search-clear",
      hidden: true,
      "aria-label": "清空搜索",
      title: "清空搜索",
      onClick: () => {
        searchQuery = "";
        searchInput.value = "";
        selectedIndex = 0;
        renderDialogList();
        searchInput.focus();
      },
    });
    clearBtn.innerHTML = ICONS.close;

    const searchInput = el("input", {
      type: "text",
      inputmode: "search",
      autocomplete: "off",
      spellcheck: "false",
      className: "cm-th-search",
      autofocus: true,
      placeholder: "搜索会话标题、项目名、目录或 UUID…",
      "aria-label": "搜索 Claude Code 会话",
      onInput: (e) => {
        searchQuery = e.target.value;
        selectedIndex = 0;
        renderDialogList();
      },
    });

    dialogEl = el("dialog", {
      className: "cm-th-dialog",
      closedby: "any",
      "aria-labelledby": "cm-th-dialog-title",
    }, [
      el("div", { className: "cm-th-dialog-top" }, [
        el("div", { className: "cm-th-dialog-head" }, [
          el("div", { className: "cm-th-head-left" }, [
            el("span", { className: "cm-th-head-icon", iconSvg: ICONS.terminal }),
            el("div", { className: "cm-th-head-titles" }, [
              el("div", { className: "cm-th-title-row" }, [
                el("h1", { id: "cm-th-dialog-title", className: "cm-th-dialog-title", text: "交接到终端继续" }),
                el("code", { className: "cm-th-cmd-pill", text: "claude --resume" }),
              ]),
              el("p", {
                className: "cm-th-head-sub",
                text: "App 与终端 CLI 会话双向同步 · 两边 API 与模型配置各自独立",
              }),
            ]),
          ]),
          el("div", { className: "cm-th-dialog-actions" }, [syncBtn, closeBtn]),
        ]),
        el("div", { className: "cm-th-search-box" }, [
          el("span", { className: "cm-th-search-icon", iconSvg: ICONS.search }),
          searchInput,
          clearBtn,
          el("span", { className: "cm-th-search-count", "aria-live": "polite" }),
        ]),
      ]),
      el("ul", { className: "cm-th-list", role: "list", "aria-label": "可交接的会话列表" }),
      el("div", { className: "cm-th-dialog-foot" }, [
        el("div", { className: "cm-th-foot-group" }, [
          el("span", { className: "cm-th-foot-hint" }, [
            el("kbd", { className: "cm-th-kbd", text: "↑" }),
            el("kbd", { className: "cm-th-kbd", text: "↓" }),
            "选择",
          ]),
          el("span", { className: "cm-th-foot-hint" }, [
            el("kbd", { className: "cm-th-kbd", text: "↵" }),
            "终端继续",
          ]),
          el("span", { className: "cm-th-foot-hint" }, [
            el("kbd", { className: "cm-th-kbd", text: "Esc" }),
            "关闭",
          ]),
        ]),
        el("div", { className: "cm-th-foot-group" }, [
          el("span", { className: "cm-th-foot-hint" }, [
            "终端运行",
            el("code", { className: "cm-th-foot-code", text: "ccr" }),
          ]),
          el("span", { className: "cm-th-foot-hint" }, [
            el("kbd", { className: "cm-th-kbd", text: "Alt" }),
            el("kbd", { className: "cm-th-kbd", text: "Shift" }),
            el("kbd", { className: "cm-th-kbd", text: "T" }),
          ]),
        ]),
      ]),
    ]);

    dialogEl.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!visibleSessions.length) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        selectedIndex = (selectedIndex + 1) % visibleSessions.length;
        updateSelectedRowUi({ scroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        selectedIndex = (selectedIndex - 1 + visibleSessions.length) % visibleSessions.length;
        updateSelectedRowUi({ scroll: true });
      } else if (event.key === "Enter") {
        const tag = event.target?.tagName;
        if (tag === "BUTTON") return;
        const chosen = visibleSessions[selectedIndex];
        if (chosen) {
          event.preventDefault();
          resumeSession({ sessionId: chosen.sessionId, cliSessionId: chosen.cliSessionId, cwd: chosen.cwd });
        }
      }
    });

    attachClosedByFallback(dialogEl);
    dialogEl.addEventListener("close", () => {
      dialogEl.returnValue = "";
    });
    document.body.append(dialogEl);
    return dialogEl;
  }

  function openHandoffDialog() {
    const dlg = ensureDialog();
    selectedIndex = 0;
    const input = dlg.querySelector(".cm-th-search");
    if (input) input.value = searchQuery;
    if (!dlg.open) dlg.showModal();
    loadSessions();
  }

  function updateFabVisibility() {
    if (!fabEl) return;
    lastFabPath = location.pathname;
    const sid = activeCodeSessionId();
    const show = isCodeSection();
    fabEl.hidden = !show;
    if (resumeBtnEl) {
      resumeBtnEl.hidden = !sid;
    }
  }

  function ensureMounted() {
    if (fabEl?.isConnected && document.querySelector(`link[href="${STYLESHEET_HREF}"]`)) {
      if (location.pathname !== lastFabPath) updateFabVisibility();
      return;
    }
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
    setInterval(ensureMounted, 3000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
