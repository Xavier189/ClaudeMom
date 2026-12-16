// Magpie Artifacts — Claude Desktop 页面扩展
//
// 能力：
// 1. 接入 Claude Desktop 左侧栏与 `/artifacts` 路由，以官方画廊与工作室质感展示本机 Magpie Artifacts；
// 2. 支持实时缩略卡片预览（IntersectionObserver 懒加载）、搜索、筛选（全部 / 已分享 / 仅本机）、排序与网格/列表切换；
// 3. 点击卡片在 Claude App 内全屏实时预览，支持历史版本切换（@v1/@v2...）、响应视口切换（桌面/平板/手机）、
//    一键团队分享到 usemagpie.ai（含撤回分享与复制链接）、系统浏览器打开与删除确认；
// 4. 在 Chat / Code 会话中自动识别 Magpie Artifact 链接，提供「✦ 在 Claude 内预览」右侧滑出抽屉；
// 5. 快捷键 Alt+Shift+A 随时切换进入/退出 Artifacts 画廊。
(() => {
  if (window.__claudeMomMagpieArtifactsLoaded) return;
  window.__claudeMomMagpieArtifactsLoaded = true;

  const API_BASE = "/__codex_plus/magpie-artifacts";
  const A_PREFIX = `${API_BASE}/a/`;
  const STYLESHEET_HREF = "/__codex_plus/ext/magpie-artifacts/magpie-artifacts.css";
  const VIEW_KEY = "claude-mom-ext:magpie-artifacts:view";
  const SORT_KEY = "claude-mom-ext:magpie-artifacts:sort";
  const AUTO_PREVIEW_KEY = "claude-mom-ext:magpie-artifacts:auto-preview";
  const IFRAME_ALLOW = "autoplay; clipboard-write; fullscreen; microphone";
  const ROUTE_SETTLE_MS = 1800;
  const LOCAL_ARTIFACT_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/a\/([a-z0-9]{8,64})(?:@([1-9]\d*))?\/?(\?[^\s"'<>#)]*)?(#[^\s"'<>)]*)?/i;
  const LOCAL_ARTIFACT_EXACT_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/a\/([a-z0-9]{8,64})(?:@([1-9]\d*))?\/?(\?[^\s"'<>#)]*)?(#[^\s"'<>)]*)?$/i;
  const SHARE_ARTIFACT_URL_RE = /https:\/\/usemagpie\.ai\/a\/[A-Za-z0-9_-]+/i;

  const state = {
    active: false,
    loading: false,
    magpieInstalled: true,
    magpieRunning: true,
    origin: "http://127.0.0.1:3425",
    error: null,
    artifacts: [],
    filter: "all", // all | shared | local
    query: "",
    view: localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid",
    sort: localStorage.getItem(SORT_KEY) || "updated", // updated | versions | title
    autoPreview: localStorage.getItem(AUTO_PREVIEW_KEY) !== "0",
    selectedId: null,
    selectedVersion: null,
    viewport: "desktop", // desktop | tablet | mobile
    drawer: null, // { id, version, search, hash, title }
    sidebarWidth: 0,
    rightPaneWidth: 0,
    lastNonArtifactsPath: "/new",
  };

  let rootEl = null;
  let drawerEl = null;
  let drawerTitleEl = null;
  let toastHost = null;
  let deleteDialog = null;
  let shareDialog = null;
  let thumbObserver = null;
  const thumbResizeObservers = new Set();
  let sidebarResizeObserver = null;
  let observedSidebar = null;
  let observedMain = null;
  let observedRightPane = null;
  let navInjected = null;
  let boundNativeNav = null;
  let galleryBodySlot = null;
  let searchDebounceTimer = null;
  let searchComposing = false;
  let lastTopOffset = -1;
  let lastAppliedSidebar = -1;
  let lastAppliedRightPane = -1;
  let pendingDeleteArtifact = null;
  let pendingShareArtifact = null;
  let chatScanTimer = null;
  let lastRouteChangeAt = Date.now();
  const MAX_SOURCE_CACHE = 40;
  const sourceCache = new Map();
  const seenArtifactRefs = new Set();
  const dismissedAutoRefs = new Set();

  // ── SVG 图标 ─────────────────────────────────────────────────

  const ICONS = {
    artifacts: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="6.5" height="6.5" rx="1.6"/><rect x="10.5" y="10.5" width="6.5" height="6.5" rx="1.6"/><path d="M13.75 3.25v5.5M11 6h5.5M3.25 13.75h5.5"/></svg>`,
    search: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="m13.5 13.5 3.5 3.5"/></svg>`,
    refresh: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 10a6.5 6.5 0 1 1-1.65-4.35"/><path d="M16.5 3.5v3.5H13"/></svg>`,
    grid: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="5.5" height="5.5" rx="1.2"/><rect x="11.5" y="3" width="5.5" height="5.5" rx="1.2"/><rect x="3" y="11.5" width="5.5" height="5.5" rx="1.2"/><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1.2"/></svg>`,
    list: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 5.5h10M7 10h10M7 14.5h10M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01"/></svg>`,
    share: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="14.5" cy="4.5" r="2"/><circle cx="5.5" cy="10" r="2"/><circle cx="14.5" cy="15.5" r="2"/><path d="m7.2 11 5.6 3.5M12.8 5.5 7.2 9"/></svg>`,
    external: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 3.5h5.5V9M16.5 3.5 9.5 10.5M14.5 11.5v4a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 3.5 15.5v-8A1.5 1.5 0 0 1 5 6h4"/></svg>`,
    trash: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 5.5h13M8 3.5h4M5.5 5.5l.8 10.2a1.5 1.5 0 0 0 1.5 1.3h4.4a1.5 1.5 0 0 0 1.5-1.3l.8-10.2"/></svg>`,
    back: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 4.5 7 10l5.5 5.5"/></svg>`,
    copy: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="1.6"/><path d="M4.5 13H4a1.5 1.5 0 0 1-1.5-1.5V4A1.5 1.5 0 0 1 4 2.5h7.5A1.5 1.5 0 0 1 13 4v.5"/></svg>`,
    desktop: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="10.5" rx="1.5"/><path d="M7 16.5h6M10 14v2.5"/></svg>`,
    tablet: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2.5" width="12" height="15" rx="1.6"/><path d="M9.5 14.5h1"/></svg>`,
    mobile: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="2.5" width="9" height="15" rx="1.8"/><path d="M9.5 14.5h1"/></svg>`,
    close: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>`,
    expand: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 3.5h4v4M7.5 16.5h-4v-4M16.5 3.5l-5 5M3.5 16.5l5-5"/></svg>`,
    eye: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 10s2.8-5 7.5-5 7.5 5 7.5 5-2.8 5-7.5 5-7.5-5-7.5-5Z"/><circle cx="10" cy="10" r="2.2"/></svg>`,
    code: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6.5 6.5-3.5 3.5 3.5 3.5M13.5 6.5 17 10l-3.5 3.5M11.5 4.5l-3 11"/></svg>`,
    download: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5v9M6.5 9.5 10 13l3.5-3.5M4 15.5h12"/></svg>`,
    sparkle: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2.5 11.7 7.8 17 9.5l-5.3 1.7L10 16.5l-1.7-5.3L3 9.5l5.3-1.7L10 2.5Z"/></svg>`,
  };

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "iconSvg") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, String(v));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return "刚刚";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 30) return `${diffDay} 天前`;
    return new Date(ts).toLocaleDateString("zh-CN", { year: "numeric", month: "short", day: "numeric" });
  }

  function showToast(message) {
    if (!toastHost) {
      toastHost = el("div", { className: "cm-ma-toast-host", role: "status", "aria-live": "polite" });
      document.body.append(toastHost);
    }
    const item = el("div", { className: "cm-ma-toast", text: message });
    toastHost.append(item);
    setTimeout(() => { item.remove(); }, 2800);
  }

  async function copyText(text, successMsg = "已复制到剪贴板") {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg);
      return true;
    } catch {
      const tmp = el("textarea", { style: "position:fixed;opacity:0" });
      tmp.value = text;
      document.body.append(tmp);
      tmp.select();
      try {
        document.execCommand("copy");
        showToast(successMsg);
        return true;
      } catch {
        showToast("复制失败，请手动复制");
        return false;
      } finally {
        tmp.remove();
      }
    }
  }

  // ── API 通信 ──────────────────────────────────────────────────

  async function fetchArtifacts({ silent = false, force = false } = {}) {
    if (!silent) {
      state.loading = true;
      render();
    }
    try {
      const suffix = force ? "?refresh=1" : "";
      const res = await fetch(`${API_BASE}/api/list${suffix}`, { cache: "no-store" });
      const data = await res.json();
      state.magpieInstalled = data.magpieInstalled !== false;
      state.magpieRunning = Boolean(data.magpieRunning);
      state.origin = data.origin || state.origin;
      state.error = data.ok ? null : (data.error || "获取 Magpie Artifacts 失败");
      state.artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
    } catch (err) {
      state.error = `无法访问本地桥接服务：${err.message}`;
    } finally {
      state.loading = false;
      if (state.drawer && drawerTitleEl?.isConnected) {
        const matched = state.artifacts.find((a) => a.id === state.drawer.id);
        if (matched?.title) {
          drawerTitleEl.textContent = matched.title;
        }
      }
      render();
    }
  }

  function artifactRefKey(id, version = null) {
    return version ? `${id}@${version}` : id;
  }

  function buildShellSrc(id, version = null, search = "", hash = "", bust = false) {
    const base = `${A_PREFIX}${artifactRefKey(id, version)}/`;
    const params = new URLSearchParams(typeof search === "string" && search.startsWith("?") ? search.slice(1) : "");
    params.set("__cm_shell", "1");
    if (bust) params.set("_r", String(Date.now()));
    const safeHash = typeof hash === "string" && hash.startsWith("#") ? hash : "";
    return `${base}?${params.toString()}${safeHash}`;
  }

  function buildRawSrc(id, version = null) {
    return `${A_PREFIX}${artifactRefKey(id, version)}/?__cm_raw=1`;
  }

  function stripMagpieRuntime(html) {
    if (typeof html !== "string") return "";
    return html
      .replace(/<script>\s*\/\/ The page runtime[\s\S]*?Object\.defineProperty\(window,\s*"claude"[\s\S]*?<\/script>/, "")
      .trim();
  }

  function formatByteSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function loadArtifactSource(id, version = null, { force = false } = {}) {
    const key = artifactRefKey(id, version);
    if (!force && sourceCache.has(key)) {
      const hit = sourceCache.get(key);
      sourceCache.delete(key);
      sourceCache.set(key, hit);
      return hit;
    }
    const res = await fetch(buildRawSrc(id, version), { cache: "no-store" });
    if (!res.ok) throw new Error(`读取源码失败 (${res.status})`);
    const raw = await res.text();
    const html = stripMagpieRuntime(raw);
    const entry = {
      html,
      lines: html ? html.split(/\r?\n/).length : 0,
      bytes: new TextEncoder().encode(html).length,
    };
    sourceCache.delete(key);
    while (sourceCache.size >= MAX_SOURCE_CACHE) {
      const oldest = sourceCache.keys().next().value;
      if (oldest === undefined) break;
      sourceCache.delete(oldest);
    }
    sourceCache.set(key, entry);
    return entry;
  }

  function sanitizeDownloadName(title, id, version = null) {
    const base = String(title || id || "artifact")
      .replace(/^https?:\/\/\S+$/i, id || "artifact")
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 72) || id || "artifact";
    return `${base}${version ? `-v${version}` : ""}.html`;
  }

  async function downloadArtifactHtml(id, version = null, title = null) {
    try {
      const { html } = await loadArtifactSource(id, version);
      const filename = sanitizeDownloadName(title, id, version);
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const href = URL.createObjectURL(blob);
      const a = el("a", { href, download: filename });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1500);
      showToast(`已下载「${filename}」`);
    } catch (err) {
      showToast(`下载失败：${err.message}`);
    }
  }

  function createSourcePanel(id, version = null, title = null) {
    const metaEl = el("span", { className: "cm-ma-code-meta", text: "点击切换到源码时按需加载…" });
    const codeEl = el("code", { className: "cm-ma-code-text" });
    let currentHtml = "";
    let loaded = false;
    let loading = false;

    const copyBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm",
      disabled: true,
      onClick: () => currentHtml && copyText(currentHtml, "已复制页面 HTML 源码"),
    }, [el("span", { iconSvg: ICONS.copy }), "复制源码"]);

    const dlBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm",
      onClick: () => downloadArtifactHtml(id, version, title),
    }, [el("span", { iconSvg: ICONS.download }), "下载 .html"]);

    const panel = el("div", { className: "cm-ma-code-panel", hidden: true }, [
      el("div", { className: "cm-ma-code-bar" }, [
        metaEl,
        el("div", { className: "cm-ma-code-actions" }, [copyBtn, dlBtn]),
      ]),
      el("pre", { className: "cm-ma-code-pre" }, [codeEl]),
    ]);

    const load = async ({ force = false } = {}) => {
      if (loading || (loaded && !force)) return;
      loading = true;
      metaEl.textContent = "正在读取干净源码…";
      copyBtn.disabled = true;
      try {
        const data = await loadArtifactSource(id, version, { force });
        currentHtml = data.html;
        codeEl.textContent = data.html;
        metaEl.textContent = `${sanitizeDownloadName(title, id, version)} · ${data.lines} 行 · ${formatByteSize(data.bytes)}`;
        copyBtn.disabled = !currentHtml;
        loaded = true;
      } catch (err) {
        metaEl.textContent = `加载源码失败：${err.message}`;
        codeEl.textContent = "";
      } finally {
        loading = false;
      }
    };

    return { panel, load };
  }

  function toggleAutoPreview() {
    state.autoPreview = !state.autoPreview;
    localStorage.setItem(AUTO_PREVIEW_KEY, state.autoPreview ? "1" : "0");
    showToast(state.autoPreview ? "已开启新发布自动预览" : "已关闭新发布自动预览");
    return state.autoPreview;
  }

  async function postAction(action, payload) {
    const res = await fetch(`${API_BASE}/api/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `操作失败 (${res.status})`);
    }
    return data;
  }

  async function openInBrowser(id, version = null) {
    try {
      await postAction("open", version ? { id, version } : { id });
      showToast("已在系统浏览器打开");
    } catch (err) {
      showToast(`打开失败：${err.message}`);
    }
  }

  // ── 原生 <dialog>（遵循 modern-web-guidance: dialog & light-dismiss-a-dialog） ──

  function attachClosedByFallback(dialog) {
    if ("closedBy" in HTMLDialogElement.prototype) return;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => { pressedOutside = isOutside(e); });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && isOutside(e)) dialog.close();
      pressedOutside = false;
    });
  }

  function ensureDeleteDialog() {
    if (deleteDialog) return deleteDialog;
    const titleEl = el("h1", { id: "cm-ma-del-title", className: "cm-ma-dialog-title", text: "删除 Artifact" });
    const descEl = el("p", { className: "cm-ma-dialog-text" });
    const cancelBtn = el("button", { type: "submit", value: "cancel", className: "cm-ma-btn", autofocus: true, text: "取消" });
    const confirmBtn = el("button", { type: "submit", value: "delete", className: "cm-ma-btn cm-ma-btn-danger-solid", text: "永久删除" });
    const form = el("form", { method: "dialog" }, [
      el("div", { className: "cm-ma-dialog-body" }, [titleEl, descEl]),
      el("div", { className: "cm-ma-dialog-footer" }, [cancelBtn, confirmBtn]),
    ]);
    deleteDialog = el("dialog", {
      className: "cm-ma-dialog",
      closedby: "any",
      "aria-labelledby": "cm-ma-del-title",
    }, [form]);
    attachClosedByFallback(deleteDialog);
    deleteDialog.addEventListener("close", async () => {
      const choice = deleteDialog.returnValue;
      deleteDialog.returnValue = "";
      const target = pendingDeleteArtifact;
      pendingDeleteArtifact = null;
      if (choice !== "delete" || !target) return;
      try {
        await postAction("delete", { id: target.id });
        showToast(`已删除「${target.title}」`);
        if (state.selectedId === target.id) {
          navigateArtifacts(null);
        }
        if (state.drawer?.id === target.id) closeDrawer();
        await fetchArtifacts({ silent: true });
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    });
    deleteDialog._setTarget = (artifact) => {
      descEl.textContent = `确定要永久删除「${artifact.title}」及其全部 ${artifact.versionCount} 个版本吗？如果已分享到 usemagpie.ai，外链也会一并下线且无法恢复。`;
    };
    document.body.append(deleteDialog);
    return deleteDialog;
  }

  function openDeleteDialog(artifact) {
    pendingDeleteArtifact = artifact;
    const dlg = ensureDeleteDialog();
    dlg._setTarget(artifact);
    dlg.showModal();
  }

  function ensureShareDialog() {
    if (shareDialog) return shareDialog;
    const titleEl = el("h1", { id: "cm-ma-share-title", className: "cm-ma-dialog-title", text: "分享到团队" });
    const descEl = el("p", { className: "cm-ma-dialog-text" });
    const urlInput = el("input", { className: "cm-ma-share-url", type: "text", readonly: true, "aria-label": "分享链接" });
    const copyBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-primary",
      onClick: () => urlInput.value && copyText(urlInput.value, "已复制团队分享链接"),
    }, [el("span", { iconSvg: ICONS.copy }), "复制链接"]);
    const shareBox = el("div", { className: "cm-ma-share-box" }, [urlInput, copyBtn]);
    const unshareBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-danger",
      text: "停止分享",
      onClick: async () => {
        if (!pendingShareArtifact) return;
        unshareBtn.disabled = true;
        try {
          await postAction("unshare", { id: pendingShareArtifact.id });
          showToast("已取消团队分享");
          shareDialog.close();
          await fetchArtifacts({ silent: true });
        } catch (err) {
          showToast(`取消分享失败：${err.message}`);
        } finally {
          unshareBtn.disabled = false;
        }
      },
    });
    const shareNowBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-primary",
      text: "生成团队分享链接",
      onClick: async () => {
        if (!pendingShareArtifact) return;
        shareNowBtn.disabled = true;
        shareNowBtn.textContent = "正在发布到 usemagpie.ai…";
        try {
          const res = await postAction("share", { id: pendingShareArtifact.id });
          await fetchArtifacts({ silent: true });
          const refreshed = state.artifacts.find((a) => a.id === pendingShareArtifact.id) || pendingShareArtifact;
          const link = res.shareUrl || refreshed.shareUrl || "";
          pendingShareArtifact = { ...refreshed, shared: true, shareUrl: link || refreshed.shareUrl };
          shareDialog._render(pendingShareArtifact);
          if (link) {
            await copyText(link, "已生成并复制分享链接");
          } else {
            showToast("已开启团队分享");
          }
        } catch (err) {
          showToast(`分享失败：${err.message}`);
        } finally {
          shareNowBtn.disabled = false;
          shareNowBtn.textContent = "生成团队分享链接";
        }
      },
    });
    const closeBtn = el("button", { type: "submit", value: "close", className: "cm-ma-btn", autofocus: true, text: "关闭" });
    const footer = el("div", { className: "cm-ma-dialog-footer" }, [unshareBtn, el("span", { className: "cm-ma-spacer" }), shareNowBtn, closeBtn]);
    const form = el("form", { method: "dialog" }, [
      el("div", { className: "cm-ma-dialog-body" }, [titleEl, descEl, shareBox]),
      footer,
    ]);
    shareDialog = el("dialog", {
      className: "cm-ma-dialog",
      closedby: "any",
      "aria-labelledby": "cm-ma-share-title",
    }, [form]);
    attachClosedByFallback(shareDialog);
    shareDialog.addEventListener("close", () => {
      shareDialog.returnValue = "";
      pendingShareArtifact = null;
    });
    shareDialog._render = (artifact) => {
      titleEl.textContent = artifact.shared ? `已分享 · ${artifact.title}` : `分享「${artifact.title}」`;
      if (artifact.shared) {
        descEl.textContent = "持有以下链接的团队成员均可在浏览器中打开；此后 Agent 继续用同一 ID 发布新版本时，分享页会自动同步更新。";
        shareBox.hidden = !artifact.shareUrl;
        urlInput.value = artifact.shareUrl || "";
        unshareBtn.hidden = false;
        shareNowBtn.hidden = true;
      } else {
        descEl.textContent = "目前该页面仅保存在你本机（私有）。点击下方按钮后，Magpie 会将其发布到 usemagpie.ai 生成团队访问外链。";
        shareBox.hidden = true;
        urlInput.value = "";
        unshareBtn.hidden = true;
        shareNowBtn.hidden = false;
      }
    };
    document.body.append(shareDialog);
    return shareDialog;
  }

  function openShareDialog(artifact) {
    pendingShareArtifact = artifact;
    const dlg = ensureShareDialog();
    dlg._render(artifact);
    dlg.showModal();
  }

  // ── 缩略图实时 iframe 懒加载（按视口回收，限制并发存活 iframe 上限避免画廊拖慢渲染进程）──
  const MAX_LIVE_THUMB_IFRAMES = 8;
  const liveThumbFrames = new Map(); // wrap -> { iframe, ro }

  function unmountThumbFrame(wrap) {
    const entry = liveThumbFrames.get(wrap);
    if (!entry) return;
    liveThumbFrames.delete(wrap);
    try { entry.ro.disconnect(); } catch {}
    thumbResizeObservers.delete(entry.ro);
    try { entry.iframe.src = "about:blank"; } catch {}
    try { entry.iframe.remove(); } catch {}
    if (!wrap.querySelector(".cm-ma-thumb-placeholder")) {
      wrap.prepend(el("div", { className: "cm-ma-thumb-placeholder", text: "滚动预览…" }));
    }
  }

  function clearThumbObservers() {
    for (const wrap of [...liveThumbFrames.keys()]) {
      unmountThumbFrame(wrap);
    }
    for (const ro of thumbResizeObservers) {
      try { ro.disconnect(); } catch {}
    }
    thumbResizeObservers.clear();
    if (thumbObserver) {
      try { thumbObserver.disconnect(); } catch {}
      thumbObserver = null;
    }
  }

  function ensureThumbObserver() {
    if (thumbObserver) return thumbObserver;
    thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const wrap = entry.target;
        if (!entry.isIntersecting) {
          if (liveThumbFrames.size > MAX_LIVE_THUMB_IFRAMES && liveThumbFrames.has(wrap)) {
            unmountThumbFrame(wrap);
          }
          continue;
        }
        const src = wrap.dataset.thumbSrc;
        if (!src) continue;
        if (liveThumbFrames.has(wrap)) {
          // 刷新 LRU 顺序
          const existing = liveThumbFrames.get(wrap);
          liveThumbFrames.delete(wrap);
          liveThumbFrames.set(wrap, existing);
          continue;
        }
        while (liveThumbFrames.size >= MAX_LIVE_THUMB_IFRAMES) {
          const oldestWrap = liveThumbFrames.keys().next().value;
          if (!oldestWrap) break;
          unmountThumbFrame(oldestWrap);
        }
        const iframe = el("iframe", {
          className: "cm-ma-thumb-frame",
          src,
          title: wrap.dataset.thumbTitle || "Artifact preview",
          sandbox: "allow-scripts",
          loading: "lazy",
          tabindex: "-1",
        });
        const scaleFrame = () => {
          const w = wrap.clientWidth;
          if (w > 0) iframe.style.transform = `scale(${w / 1280})`;
        };
        scaleFrame();
        const ro = new ResizeObserver(scaleFrame);
        ro.observe(wrap);
        thumbResizeObservers.add(ro);
        liveThumbFrames.set(wrap, { iframe, ro });
        iframe.addEventListener("load", () => {
          wrap.querySelector(".cm-ma-thumb-placeholder")?.remove();
        }, { once: true });
        wrap.prepend(iframe);
      }
    }, { rootMargin: "120px" });
    return thumbObserver;
  }

  // ── 筛选与排序 ────────────────────────────────────────────────

  function filteredArtifacts() {
    const q = state.query.trim().toLowerCase();
    const list = state.artifacts.filter((item) => {
      if (state.filter === "shared" && !item.shared) return false;
      if (state.filter === "local" && item.shared) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.agent.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      if (state.sort === "title") return a.title.localeCompare(b.title, "zh-Hans");
      if (state.sort === "versions") return (b.versionCount - a.versionCount) || String(b.updated || "").localeCompare(String(a.updated || ""));
      return String(b.updated || "").localeCompare(String(a.updated || ""));
    });
  }

  // ── 视图渲染：画廊 ────────────────────────────────────────────

  function buildCard(item) {
    const openDetail = () => navigateArtifacts(item.id);
    const thumb = el("div", {
      className: "cm-ma-thumb",
      dataset: { thumbSrc: item.proxyUrl, thumbTitle: item.title },
      onClick: openDetail,
    }, [
      el("div", { className: "cm-ma-thumb-placeholder", text: state.magpieRunning ? "正在渲染预览…" : "Magpie 本地服务未运行" }),
      el("div", { className: "cm-ma-thumb-badges" }, [
        el("span", { className: "cm-ma-badge", text: `v${item.latestVersion}` }),
        item.shared ? el("span", { className: "cm-ma-badge cm-ma-badge-shared", text: "已分享" }) : null,
      ]),
    ]);
    if (state.magpieRunning) {
      ensureThumbObserver().observe(thumb);
    }

    const shareBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm",
      title: item.shared ? "查看或管理分享链接" : "分享到 usemagpie.ai 给团队使用",
      onClick: (e) => { e.stopPropagation(); openShareDialog(item); },
    }, [el("span", { iconSvg: ICONS.share }), item.shared ? "已分享" : "分享"]);

    const openBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm",
      title: "在系统浏览器打开",
      onClick: (e) => { e.stopPropagation(); openInBrowser(item.id); },
    }, [el("span", { iconSvg: ICONS.external }), "浏览器"]);

    const delBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-danger",
      "aria-label": `删除 ${item.title}`,
      title: "删除",
      onClick: (e) => { e.stopPropagation(); openDeleteDialog(item); },
    }, [el("span", { iconSvg: ICONS.trash })]);

    return el("li", { className: "cm-ma-card" }, [
      thumb,
      el("div", { className: "cm-ma-card-body" }, [
        el("h3", { className: "cm-ma-card-title", text: item.title, title: item.title, onClick: openDetail }),
        el("p", { className: "cm-ma-card-desc", text: item.description || "由 Agent 通过 Magpie Artifacts 发布的可交互页面" }),
        el("div", { className: "cm-ma-card-meta" }, [
          el("span", { text: formatRelativeTime(item.updated) || "本地版本" }),
          item.agent ? el("span", { className: "cm-ma-agent-tag", text: item.agent }) : null,
        ]),
        el("div", { className: "cm-ma-card-actions" }, [
          shareBtn,
          openBtn,
          el("span", { className: "cm-ma-spacer" }),
          delBtn,
        ]),
      ]),
    ]);
  }

  function buildListRow(item) {
    const openDetail = () => navigateArtifacts(item.id);
    return el("li", { className: "cm-ma-list-row" }, [
      el("div", { className: "cm-ma-list-icon", iconSvg: ICONS.artifacts, onClick: openDetail }),
      el("div", { className: "cm-ma-list-main", onClick: openDetail }, [
        el("div", { className: "cm-ma-list-title-row" }, [
          el("span", { className: "cm-ma-card-title", text: item.title }),
          el("span", { className: "cm-ma-badge", text: `v${item.latestVersion}` }),
          item.shared ? el("span", { className: "cm-ma-badge cm-ma-badge-shared", text: "已分享" }) : null,
        ]),
        el("p", { className: "cm-ma-card-desc", text: item.description || item.id }),
      ]),
      el("div", { className: "cm-ma-list-meta" }, [
        item.agent ? el("span", { className: "cm-ma-agent-tag", text: item.agent }) : null,
        el("span", { text: formatRelativeTime(item.updated) }),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          onClick: () => openShareDialog(item),
        }, [el("span", { iconSvg: ICONS.share }), item.shared ? "已分享" : "分享"]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          title: "在系统浏览器打开",
          onClick: () => openInBrowser(item.id),
        }, [el("span", { iconSvg: ICONS.external })]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-danger",
          title: "删除",
          onClick: () => openDeleteDialog(item),
        }, [el("span", { iconSvg: ICONS.trash })]),
      ]),
    ]);
  }

  function buildEmptyState() {
    if (state.error && !state.magpieInstalled) {
      return el("div", { className: "cm-ma-empty" }, [
        el("div", { className: "cm-ma-empty-icon", iconSvg: ICONS.artifacts }),
        el("h2", { text: "未检测到本机 Magpie" }),
        el("p", { text: "安装并启动 Magpie 后，在 Magpie 资源库中开启 magpie-artifacts，所有 Agent 发布的交互页面、架构图与联调工具都会自动同步展示在这里。" }),
        el("button", { type: "button", className: "cm-ma-btn cm-ma-btn-primary", text: "重新检测", onClick: () => fetchArtifacts() }),
      ]);
    }
    if (state.query.trim() || state.filter !== "all") {
      return el("div", { className: "cm-ma-empty" }, [
        el("div", { className: "cm-ma-empty-icon", iconSvg: ICONS.search }),
        el("h2", { text: "没有匹配的 Artifact" }),
        el("p", { text: "试试清空搜索关键词或切换到「全部」筛选。" }),
        el("button", {
          type: "button",
          className: "cm-ma-btn",
          text: "重置筛选",
          onClick: () => { state.query = ""; state.filter = "all"; render(); },
        }),
      ]);
    }
    const prompts = [
      { label: "画系统架构脉络图", prompt: "帮我梳理当前项目的模块依赖与核心链路，并用 magpie-artifacts 发布成一个可交互缩放、支持点击查看详情的架构脉络图页面。" },
      { label: "做接口联调时序图", prompt: "分析这次需求的上下游接口调用顺序、入参出参与异常分支，并用 magpie-artifacts 发布成一个交互式联调图工具，方便发给团队核对。" },
      { label: "建交互式排查看板", prompt: "把刚才的分析结果整理成一个可筛选、可切换 Tab 的交互式诊断看板，并通过 magpie-artifacts 发布出来。" },
    ];
    return el("div", { className: "cm-ma-empty" }, [
      el("div", { className: "cm-ma-empty-icon", iconSvg: ICONS.artifacts }),
      el("h2", { text: "还没有发布的 Artifact" }),
      el("p", { text: "在 Claude Code / Chat 中让模型用 Magpie Artifacts 发布交互页面、架构图、脉络图或联调工具后，会自动展示在这里，支持页内多版本预览与一键分享到团队。" }),
      el("div", { className: "cm-ma-prompt-chips" }, prompts.map((p) => el("button", {
        type: "button",
        className: "cm-ma-prompt-chip",
        text: `复制示例：${p.label}`,
        onClick: () => copyText(p.prompt, "已复制提示词，直接粘贴到对话即可"),
      }))),
    ]);
  }

  function buildGalleryBodyNode() {
    const items = filteredArtifacts();
    if (state.loading && state.artifacts.length === 0) {
      return el("div", { className: "cm-ma-empty" }, [
        el("p", { text: "正在加载本机 Magpie Artifacts…" }),
      ]);
    }
    if (items.length === 0) {
      return buildEmptyState();
    }
    if (state.view === "list") {
      return el("ul", { className: "cm-ma-list", role: "list" }, items.map(buildListRow));
    }
    return el("ul", { className: "cm-ma-grid", role: "list" }, items.map(buildCard));
  }

  function updateGalleryBody() {
    if (!galleryBodySlot || !galleryBodySlot.isConnected || !state.active || state.selectedId) return;
    clearThumbObservers();
    galleryBodySlot.replaceChildren(buildGalleryBodyNode());
  }

  function renderGallery() {
    const sharedCount = state.artifacts.filter((a) => a.shared).length;
    const localCount = state.artifacts.length - sharedCount;

    const searchInput = el("input", {
      type: "search",
      className: "cm-ma-search",
      placeholder: "搜索标题、描述、Agent…",
      value: state.query,
      "aria-label": "搜索 Artifacts",
      onCompositionstart: () => {
        searchComposing = true;
      },
      onCompositionend: (e) => {
        searchComposing = false;
        state.query = e.target.value;
        clearTimeout(searchDebounceTimer);
        updateGalleryBody();
      },
      onInput: (e) => {
        state.query = e.target.value;
        if (searchComposing) return;
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(updateGalleryBody, 120);
      },
    });

    const header = el("header", { className: "cm-ma-header" }, [
      el("div", { className: "cm-ma-title-group" }, [
        state.sidebarWidth === 0 ? el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          title: "返回对话 (Alt+Shift+A)",
          onClick: () => leaveArtifacts({ restoreRoute: true }),
        }, [el("span", { iconSvg: ICONS.back }), "返回"]) : null,
        el("h1", { className: "cm-ma-title", text: "Artifacts" }),
        el("span", { className: "cm-ma-count", text: `${state.artifacts.length}` }),
        el("span", {
          className: "cm-ma-status-pill",
          dataset: { online: String(state.magpieRunning) },
          title: state.magpieRunning ? `Magpie 本地服务运行中 (${state.origin})` : "请先启动本机 Magpie 应用以加载实时预览",
        }, [
          el("span", { className: "cm-ma-status-dot" }),
          state.magpieRunning ? "Magpie 已连接" : "Magpie 未运行",
        ]),
      ]),
      el("div", { className: "cm-ma-header-actions" }, [
        el("div", { className: "cm-ma-search-wrap" }, [
          el("span", { className: "cm-ma-search-icon", iconSvg: ICONS.search }),
          searchInput,
        ]),
        el("div", { className: "cm-ma-segmented", role: "group", "aria-label": "切换视图" }, [
          el("button", {
            type: "button",
            className: "cm-ma-seg-btn",
            "aria-pressed": String(state.view === "grid"),
            title: "画廊网格",
            onClick: () => { state.view = "grid"; localStorage.setItem(VIEW_KEY, "grid"); render(); },
          }, [el("span", { iconSvg: ICONS.grid })]),
          el("button", {
            type: "button",
            className: "cm-ma-seg-btn",
            "aria-pressed": String(state.view === "list"),
            title: "紧凑列表",
            onClick: () => { state.view = "list"; localStorage.setItem(VIEW_KEY, "list"); render(); },
          }, [el("span", { iconSvg: ICONS.list })]),
        ]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-auto-btn",
          "aria-pressed": String(state.autoPreview),
          title: "开启后，对话中新发布 Artifact 时自动在侧栏展开预览",
          onClick: () => { toggleAutoPreview(); render(); },
        }, [el("span", { iconSvg: ICONS.sparkle }), "自动预览"]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-icon",
          title: "刷新列表",
          "aria-label": "刷新列表",
          disabled: state.loading,
          onClick: () => fetchArtifacts({ force: true }),
        }, [el("span", { iconSvg: ICONS.refresh })]),
      ]),
    ]);

    const tabSpec = [
      { id: "all", label: "全部", count: state.artifacts.length },
      { id: "shared", label: "已分享", count: sharedCount },
      { id: "local", label: "仅本机", count: localCount },
    ];
    const sortSelect = el("select", {
      className: "cm-ma-select",
      "aria-label": "排序方式",
      onChange: (e) => {
        state.sort = e.target.value;
        localStorage.setItem(SORT_KEY, state.sort);
        render();
      },
    }, [
      el("option", { value: "updated", selected: state.sort === "updated", text: "按最近更新" }),
      el("option", { value: "versions", selected: state.sort === "versions", text: "按版本数" }),
      el("option", { value: "title", selected: state.sort === "title", text: "按标题" }),
    ]);

    const toolbar = el("div", { className: "cm-ma-toolbar" }, [
      el("div", { className: "cm-ma-tabs", role: "tablist", "aria-label": "Artifact 筛选" }, tabSpec.map((t) => el("button", {
        type: "button",
        role: "tab",
        className: "cm-ma-tab",
        "aria-selected": String(state.filter === t.id),
        onClick: () => { state.filter = t.id; render(); },
      }, [t.label, el("span", { className: "cm-ma-tab-count", text: String(t.count) })]))),
      sortSelect,
    ]);

    galleryBodySlot = el("div", { className: "cm-ma-gallery-body" }, [buildGalleryBodyNode()]);

    const container = el("div", { className: "cm-ma-container" }, [
      header,
      toolbar,
      state.error && state.artifacts.length > 0 ? el("p", { className: "cm-ma-dialog-text", text: state.error }) : null,
      galleryBodySlot,
    ]);
    return el("div", { className: "cm-ma-gallery-scroll" }, [container]);
  }

  // ── 视图渲染：页内工作室预览 ──────────────────────────────────

  function renderViewer(artifact) {
    const activeVer = state.selectedVersion ?? artifact.latestVersion;
    const isLatest = activeVer === artifact.latestVersion;
    const targetVer = isLatest ? null : activeVer;
    const frameSrc = buildShellSrc(artifact.id, targetVer);
    let viewerMode = "preview"; // preview | code

    const versionSelect = el("select", {
      className: "cm-ma-select",
      "aria-label": "切换版本",
      onChange: (e) => {
        const n = Number(e.target.value);
        state.selectedVersion = Number.isInteger(n) && n > 0 ? n : null;
        render();
      },
    }, (artifact.versions.length ? artifact.versions : [{ n: activeVer, at: artifact.updated, agent: artifact.agent }]).map((v) => el("option", {
      value: String(v.n),
      selected: v.n === activeVer,
      text: `v${v.n}${v.n === artifact.latestVersion ? " (最新)" : ""}${v.at ? ` · ${formatRelativeTime(v.at)}` : ""}`,
    })));

    const stage = el("div", { className: "cm-ma-stage", dataset: { viewport: state.viewport, mode: "preview" } });
    const iframe = el("iframe", {
      className: "cm-ma-stage-frame",
      src: frameSrc,
      title: artifact.title,
      allow: IFRAME_ALLOW,
    });
    const sourceView = createSourcePanel(artifact.id, targetVer, artifact.title);
    stage.append(iframe, sourceView.panel);

    const previewTabBtn = el("button", {
      type: "button",
      className: "cm-ma-seg-btn cm-ma-seg-label",
      "aria-pressed": "true",
      title: "实时交互预览（支持 Magpie 圈选批注与扩展能力）",
      onClick: () => setViewerMode("preview"),
    }, [el("span", { iconSvg: ICONS.eye }), "预览"]);
    const codeTabBtn = el("button", {
      type: "button",
      className: "cm-ma-seg-btn cm-ma-seg-label",
      "aria-pressed": "false",
      title: "查看干净 HTML 源码",
      onClick: () => setViewerMode("code"),
    }, [el("span", { iconSvg: ICONS.code }), "源码"]);

    const setViewerMode = (mode) => {
      viewerMode = mode;
      stage.dataset.mode = mode;
      const isCode = mode === "code";
      iframe.hidden = isCode;
      sourceView.panel.hidden = !isCode;
      previewTabBtn.setAttribute("aria-pressed", String(!isCode));
      codeTabBtn.setAttribute("aria-pressed", String(isCode));
      if (isCode) sourceView.load();
    };

    const bar = el("div", { className: "cm-ma-viewer-bar" }, [
      el("div", { className: "cm-ma-viewer-left" }, [
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          onClick: () => navigateArtifacts(null),
        }, [el("span", { iconSvg: ICONS.back }), "Artifacts"]),
        el("div", { className: "cm-ma-viewer-title-wrap" }, [
          el("h1", { className: "cm-ma-viewer-title", text: artifact.title }),
          artifact.description ? el("span", { className: "cm-ma-viewer-sub", text: artifact.description }) : null,
        ]),
      ]),
      el("div", { className: "cm-ma-viewer-right" }, [
        el("div", { className: "cm-ma-segmented", role: "group", "aria-label": "预览或源码" }, [
          previewTabBtn,
          codeTabBtn,
        ]),
        versionSelect,
        (() => {
          const modes = [
            { id: "desktop", icon: ICONS.desktop, title: "桌面全宽" },
            { id: "tablet", icon: ICONS.tablet, title: "平板宽度 (768px)" },
            { id: "mobile", icon: ICONS.mobile, title: "手机宽度 (390px)" },
          ];
          const buttons = [];
          const setViewport = (mode) => {
            state.viewport = mode;
            stage.dataset.viewport = mode;
            for (const b of buttons) {
              b.setAttribute("aria-pressed", String(b.dataset.vp === mode));
            }
          };
          for (const m of modes) {
            buttons.push(el("button", {
              type: "button",
              className: "cm-ma-seg-btn",
              dataset: { vp: m.id },
              "aria-pressed": String(state.viewport === m.id),
              title: m.title,
              onClick: () => setViewport(m.id),
            }, [el("span", { iconSvg: m.icon })]));
          }
          return el("div", { className: "cm-ma-segmented", role: "group", "aria-label": "预览视口宽度" }, buttons);
        })(),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon",
          title: "刷新预览与源码",
          "aria-label": "刷新预览",
          onClick: () => {
            sourceCache.delete(artifactRefKey(artifact.id, targetVer));
            iframe.src = buildShellSrc(artifact.id, targetVer, "", "", true);
            if (viewerMode === "code") sourceView.load({ force: true });
          },
        }, [el("span", { iconSvg: ICONS.refresh })]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          title: "下载干净单文件 HTML",
          onClick: () => downloadArtifactHtml(artifact.id, targetVer, artifact.title),
        }, [el("span", { iconSvg: ICONS.download }), "下载"]),
        el("button", {
          type: "button",
          className: artifact.shared ? "cm-ma-btn cm-ma-btn-sm" : "cm-ma-btn cm-ma-btn-sm cm-ma-btn-primary",
          onClick: () => openShareDialog(artifact),
        }, [el("span", { iconSvg: ICONS.share }), artifact.shared ? "已分享 · 管理" : "分享到团队"]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          title: "在系统浏览器打开",
          onClick: () => openInBrowser(artifact.id, targetVer),
        }, [el("span", { iconSvg: ICONS.external }), "浏览器"]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-danger",
          title: "删除",
          "aria-label": "删除 Artifact",
          onClick: () => openDeleteDialog(artifact),
        }, [el("span", { iconSvg: ICONS.trash })]),
      ]),
    ]);

    return el("div", { className: "cm-ma-viewer" }, [bar, stage]);
  }

  function disconnectLayoutObserver() {
    sidebarResizeObserver?.disconnect();
    sidebarResizeObserver = null;
    observedSidebar = null;
    observedMain = null;
    observedRightPane = null;
  }

  function render() {
    if (!rootEl) return;
    updateNavActiveState();
    if (!state.active) {
      rootEl.hidden = true;
      galleryBodySlot = null;
      clearTimeout(searchDebounceTimer);
      if (!state.drawer) disconnectLayoutObserver();
      // 离开 Artifacts 页时彻底释放画廊中 1280×800 实时缩略图 iframe 与 ResizeObserver，避免后台持续占用 GPU 合成层与内存。
      if (rootEl.childElementCount > 0 || thumbResizeObservers.size > 0) {
        clearThumbObservers();
        rootEl.replaceChildren();
      }
      return;
    }
    updateSidebarOffset();
    rootEl.hidden = false;
    clearThumbObservers();
    const selected = state.selectedId
      ? state.artifacts.find((a) => a.id === state.selectedId) || {
          id: state.selectedId,
          title: state.selectedId,
          description: "",
          updated: null,
          agent: "",
          shared: false,
          shareUrl: null,
          latestVersion: state.selectedVersion || 1,
          versionCount: state.selectedVersion || 1,
          versions: [],
        }
      : null;

    rootEl.replaceChildren(selected ? renderViewer(selected) : renderGallery());
  }

  // ── 会话内右侧滑出预览抽屉 ────────────────────────────────────

  function openDrawer({ id, version = null, search = "", hash = "", title = null }) {
    state.drawer = { id, version, search, hash, title: title || id };
    dismissedAutoRefs.delete(artifactRefKey(id, version));
    if (!drawerEl || !drawerEl.isConnected) {
      drawerEl = el("aside", { className: "cm-ma-drawer", hidden: true, "aria-label": "Magpie Artifact 预览" });
      document.body.append(drawerEl);
    }
    updateSidebarOffset();
    drawerEl.hidden = false;
    const safeSearch = typeof search === "string" && search.startsWith("?") ? search : "";
    const safeHash = typeof hash === "string" && hash.startsWith("#") ? hash : "";
    const src = buildShellSrc(id, version, safeSearch, safeHash);
    const known = state.artifacts.find((a) => a.id === id);
    const displayTitle = known?.title || title || "Magpie Artifact 预览";
    const iframe = el("iframe", {
      className: "cm-ma-stage-frame",
      src,
      title: displayTitle,
      allow: IFRAME_ALLOW,
    });
    const sourceView = createSourcePanel(id, version, displayTitle);
    const stage = el("div", { className: "cm-ma-stage", dataset: { mode: "preview" } }, [iframe, sourceView.panel]);
    let drawerMode = "preview";

    const previewBtn = el("button", {
      type: "button",
      className: "cm-ma-seg-btn",
      "aria-pressed": "true",
      title: "实时预览（支持 Magpie 圈选批注与扩展能力）",
      "aria-label": "实时预览",
      onClick: () => setDrawerMode("preview"),
    }, [el("span", { iconSvg: ICONS.eye })]);
    const codeBtn = el("button", {
      type: "button",
      className: "cm-ma-seg-btn",
      "aria-pressed": "false",
      title: "查看源码",
      "aria-label": "查看源码",
      onClick: () => setDrawerMode("code"),
    }, [el("span", { iconSvg: ICONS.code })]);

    const setDrawerMode = (mode) => {
      drawerMode = mode;
      stage.dataset.mode = mode;
      const isCode = mode === "code";
      iframe.hidden = isCode;
      sourceView.panel.hidden = !isCode;
      previewBtn.setAttribute("aria-pressed", String(!isCode));
      codeBtn.setAttribute("aria-pressed", String(isCode));
      if (isCode) sourceView.load();
    };

    const autoBtn = el("button", {
      type: "button",
      className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon cm-ma-auto-btn",
      "aria-pressed": String(state.autoPreview),
      title: state.autoPreview ? "已开启新发布自动预览（点击关闭）" : "已关闭新发布自动预览（点击开启）",
      "aria-label": "切换新发布自动预览",
      onClick: () => {
        const next = toggleAutoPreview();
        autoBtn.setAttribute("aria-pressed", String(next));
        autoBtn.title = next ? "已开启新发布自动预览（点击关闭）" : "已关闭新发布自动预览（点击开启）";
      },
    }, [el("span", { iconSvg: ICONS.sparkle })]);

    drawerTitleEl = el("span", { className: "cm-ma-viewer-title", text: displayTitle });
    const bar = el("div", { className: "cm-ma-viewer-bar" }, [
      el("div", { className: "cm-ma-viewer-left" }, [
        el("div", { className: "cm-ma-viewer-title-wrap" }, [
          drawerTitleEl,
          el("span", { className: "cm-ma-viewer-sub", text: `${version ? `${id} · v${version}` : id}${safeHash ? ` ${safeHash}` : ""}` }),
        ]),
      ]),
      el("div", { className: "cm-ma-viewer-right" }, [
        el("div", { className: "cm-ma-segmented", role: "group", "aria-label": "预览或源码" }, [
          previewBtn,
          codeBtn,
        ]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon",
          title: "下载干净 HTML 文件",
          "aria-label": "下载 HTML",
          onClick: () => downloadArtifactHtml(id, version, drawerTitleEl?.textContent || displayTitle),
        }, [el("span", { iconSvg: ICONS.download })]),
        autoBtn,
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon",
          title: "刷新预览与源码",
          "aria-label": "刷新预览",
          onClick: () => {
            sourceCache.delete(artifactRefKey(id, version));
            iframe.src = buildShellSrc(id, version, safeSearch, safeHash, true);
            if (drawerMode === "code") sourceView.load({ force: true });
          },
        }, [el("span", { iconSvg: ICONS.refresh })]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm",
          title: "在 Artifacts 页全屏打开",
          onClick: () => { closeDrawer(); navigateArtifacts(id, version); },
        }, [el("span", { iconSvg: ICONS.expand }), "全屏"]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon",
          title: "在系统浏览器打开",
          "aria-label": "在系统浏览器打开",
          onClick: () => openInBrowser(id, version),
        }, [el("span", { iconSvg: ICONS.external })]),
        el("button", {
          type: "button",
          className: "cm-ma-btn cm-ma-btn-sm cm-ma-btn-icon",
          title: "关闭预览",
          "aria-label": "关闭预览",
          onClick: closeDrawer,
        }, [el("span", { iconSvg: ICONS.close })]),
      ]),
    ]);

    drawerEl.replaceChildren(bar, stage);
    if (!known) fetchArtifacts({ silent: true });
  }

  function closeDrawer() {
    if (state.drawer) {
      dismissedAutoRefs.add(artifactRefKey(state.drawer.id, state.drawer.version));
    }
    state.drawer = null;
    drawerTitleEl = null;
    if (!state.active) disconnectLayoutObserver();
    if (drawerEl) {
      drawerEl.hidden = true;
      drawerEl.replaceChildren();
    }
  }

  // ── 路由与侧边栏同步（兼容 Claude Desktop v6 dframe：Chat / Cowork / Code） ──

  const NATIVE_ARTIFACTS_SELECTOR = [
    '[data-nav-item="artifacts"]',
    '[data-nav-item="artifacts-chorus"]',
    '[data-nav-item="cowork-artifacts"]',
    '[data-nav-item="epitaxy-apps"]',
    'a[href="/artifacts"]',
    'a[href="/epitaxy/apps"]',
    'a[href="/code/artifacts"]',
  ].join(", ");

  const NAV_ANCHOR_SELECTORS = [
    '[data-nav-item="customize"]',
    '[data-nav-item="plugins"]',
    '[data-nav-item="projects"]',
    '[data-nav-item="epitaxy-projects"]',
    '[data-nav-item="scheduled"]',
    '[data-nav-item="routines-chorus"]',
    '[data-nav-item="search"]',
    '[data-nav-item="new"]',
    'a[href="/plugins"]',
    'a[href="/customize"]',
    'a[href="/projects"]',
    'a[href="/recents"]',
    'a[href="/chats"]',
    'a[href="/code"]',
  ];

  function isArtifactsRoute(pathname = location.pathname) {
    return (
      pathname === "/artifacts" ||
      pathname.startsWith("/artifacts/") ||
      pathname === "/epitaxy/apps" ||
      pathname.startsWith("/epitaxy/artifact/") ||
      pathname === "/code/artifacts" ||
      pathname === "/cowork-artifact"
    );
  }

  function isElementVisible(node) {
    if (!node || !node.isConnected) return false;
    if (node.getAttribute?.("aria-hidden") === "true") return false;
    if (node.closest?.('[hidden], [inert], [aria-hidden="true"]')) return false;
    const rect = node.getBoundingClientRect?.();
    if (!rect) return true;
    return rect.width > 0 && rect.height > 0;
  }

  function parseRoute() {
    const onRoute = isArtifactsRoute(location.pathname);
    if (!onRoute) {
      state.lastNonArtifactsPath = `${location.pathname}${location.search}${location.hash}`;
      if (state.active) {
        state.active = false;
        state.selectedId = null;
        state.selectedVersion = null;
        render();
      }
      return;
    }
    const params = new URLSearchParams(location.search);
    const id = params.get("magpie");
    const ver = params.get("v");
    state.active = true;
    state.selectedId = id && /^[a-z0-9]{8,64}$/.test(id) ? id : null;
    state.selectedVersion = ver && /^[1-9]\d*$/.test(ver) ? Number(ver) : null;
    closeDrawer();
    render();
    fetchArtifacts({ silent: state.artifacts.length > 0 });
  }

  function navigateArtifacts(id = null, version = null) {
    state.active = true;
    state.selectedId = id && /^[a-z0-9]{8,64}$/.test(id) ? id : null;
    state.selectedVersion = version && Number.isInteger(Number(version)) && Number(version) > 0 ? Number(version) : null;
    if (isArtifactsRoute(location.pathname)) {
      const query = state.selectedId
        ? `?magpie=${encodeURIComponent(state.selectedId)}${state.selectedVersion ? `&v=${state.selectedVersion}` : ""}`
        : "";
      const target = `${location.pathname}${query}`;
      if (`${location.pathname}${location.search}` !== target) {
        origReplaceState(null, "", target);
      }
    }
    closeDrawer();
    render();
    fetchArtifacts({ silent: state.artifacts.length > 0 });
  }

  function leaveArtifacts({ restoreRoute = false } = {}) {
    state.active = false;
    state.selectedId = null;
    state.selectedVersion = null;
    render();
    if (restoreRoute && isArtifactsRoute(location.pathname)) {
      const back = state.lastNonArtifactsPath && !isArtifactsRoute(state.lastNonArtifactsPath)
        ? state.lastNonArtifactsPath
        : "/new";
      origPushState(null, "", back);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
  }

  function findSidebarNav() {
    const dframeSidebars = document.querySelectorAll(".dframe-sidebar, [data-app-frame-sidebar]");
    for (const sb of dframeSidebars) {
      if (isElementVisible(sb) && sb.querySelector("[data-nav-item], [data-row-nav], [data-nav-list], a[href]")) {
        return sb;
      }
    }
    const candidates = document.querySelectorAll('nav, aside, [data-testid*="sidebar"]');
    for (const nav of candidates) {
      if (!isElementVisible(nav)) continue;
      if (nav.querySelector('[data-nav-item], [data-row-nav], [data-nav-list], a[href="/plugins"], a[href="/customize"], a[href="/projects"], a[href="/recents"], a[href="/chats"], a[href="/new"], a[href="/code"]')) {
        return nav;
      }
    }
    return null;
  }

  const RIGHT_SIDE_PANE_SELECTOR = '[data-side-pane-box], [data-perf-region="side_pane"], [data-drawer-tabs-frame]';
  const BROWSER_PANE_MARKER_SELECTOR = '[data-preview-focus-sentinel], [data-browser-forward], [data-drawer-tabs-row]';
  const SIDE_PANE_MUTATION_SELECTOR = `${RIGHT_SIDE_PANE_SELECTOR}, ${BROWSER_PANE_MARKER_SELECTOR}, .tiles-slot`;

  function findRightSidePane(sidebarWidth = 0) {
    const vw = window.innerWidth || 0;
    if (vw < 400) return { el: null, width: 0 };
    const candidateSet = new Set(document.querySelectorAll(RIGHT_SIDE_PANE_SELECTOR));
    for (const marker of document.querySelectorAll(BROWSER_PANE_MARKER_SELECTOR)) {
      const host = marker.closest('[data-side-pane-box], [data-drawer-tabs-frame], .tiles-slot, [data-pane-root]');
      if (host) candidateSet.add(host);
    }
    const minLeft = Math.max(120, sidebarWidth + 120);
    let bestEl = null;
    let bestWidth = 0;
    for (const node of candidateSet) {
      if (node.closest(".cm-ma-root, .cm-ma-drawer, .cm-ma-dialog") || !isElementVisible(node)) continue;
      const rect = node.getBoundingClientRect();
      // 右侧分栏（内置浏览器 / 文档 / 文件预览）：贴近窗口右边缘、位于主内容区右侧，避免误命中主会话容器
      if (rect.width >= 160 && rect.right >= vw - 24 && rect.left >= minLeft) {
        const w = Math.max(0, Math.round(vw - rect.left));
        if (w > bestWidth && w < vw - minLeft + 24) {
          bestWidth = w;
          bestEl = node;
        }
      }
    }
    return { el: bestEl, width: bestWidth };
  }

  function updateSidebarOffset() {
    if (!rootEl) return;
    const trackLayout = state.active || Boolean(state.drawer);
    if (!trackLayout) return;
    const nav = findSidebarNav();
    const dframeRoot = document.querySelector(".dframe-root");
    const collapsed = Boolean(dframeRoot?.hasAttribute("data-collapsed") && !dframeRoot.hasAttribute("data-hovering"));
    const rect = nav && !collapsed ? nav.getBoundingClientRect() : null;
    const left = rect && rect.width > 20 && rect.left < 60 && rect.right < window.innerWidth * 0.55
      ? Math.round(rect.right)
      : 0;
    const rightPane = findRightSidePane(left);

    if (nav !== observedSidebar || dframeRoot !== observedMain || rightPane.el !== observedRightPane) {
      sidebarResizeObserver?.disconnect();
      observedSidebar = nav;
      observedMain = dframeRoot;
      observedRightPane = rightPane.el;
      if (nav || dframeRoot || rightPane.el) {
        sidebarResizeObserver = new ResizeObserver(updateSidebarOffset);
        if (nav) sidebarResizeObserver.observe(nav);
        if (dframeRoot) sidebarResizeObserver.observe(dframeRoot);
        if (rightPane.el) sidebarResizeObserver.observe(rightPane.el);
      }
    }

    let topOffset = 0;
    if (left === 0) {
      const titlebar = document.querySelector(".df-titlebar, .dframe-header");
      const tbRect = titlebar && isElementVisible(titlebar) ? titlebar.getBoundingClientRect() : null;
      topOffset = tbRect && tbRect.bottom > 0 && tbRect.bottom < 120 ? Math.round(tbRect.bottom) : (dframeRoot ? 44 : 0);
    } else if (rect && rect.top > 0 && rect.top < 120) {
      topOffset = 0;
    }

    const widthChanged = (state.sidebarWidth === 0) !== (left === 0);
    state.sidebarWidth = left;
    state.rightPaneWidth = rightPane.width;
    if (left !== lastAppliedSidebar || topOffset !== lastTopOffset || rightPane.width !== lastAppliedRightPane) {
      lastAppliedSidebar = left;
      lastTopOffset = topOffset;
      lastAppliedRightPane = rightPane.width;
      rootEl.style.setProperty("--cm-ma-sidebar-w", `${left}px`);
      rootEl.style.setProperty("--cm-ma-top-offset", `${topOffset}px`);
      rootEl.style.setProperty("--cm-ma-right-pane-w", `${rightPane.width}px`);
    }
    if (drawerEl) {
      drawerEl.style.setProperty("--cm-ma-sidebar-w", `${left}px`);
      drawerEl.style.setProperty("--cm-ma-top-offset", `${topOffset}px`);
      drawerEl.style.setProperty("--cm-ma-right-pane-w", `${rightPane.width}px`);
    }
    if (widthChanged && state.active && !state.selectedId) {
      queueMicrotask(render);
    }
  }

  function updateNavActiveState() {
    const links = document.querySelectorAll(`${NATIVE_ARTIFACTS_SELECTOR}, .cm-ma-nav-item`);
    for (const link of links) {
      if (state.active) {
        link.setAttribute("aria-current", "page");
        if (link.classList.contains("cm-ma-nav-item")) link.setAttribute("data-selected", "focused");
      } else {
        link.removeAttribute("aria-current");
        if (link.classList.contains("cm-ma-nav-item")) link.removeAttribute("data-selected");
      }
    }
  }

  function findNavAnchor(sidebar) {
    const scope = sidebar.querySelector("[data-nav-list]") || sidebar;
    for (const selector of NAV_ANCHOR_SELECTORS) {
      const matches = scope.querySelectorAll(selector);
      for (const elNode of matches) {
        if (elNode.classList.contains("cm-ma-nav-item") || elNode.closest(".cm-ma-nav-item")) continue;
        if (isElementVisible(elNode)) return elNode;
      }
    }
    const navRows = [...scope.querySelectorAll("[data-row-nav], [data-nav-item]")].filter(
      (n) => !n.classList.contains("cm-ma-nav-item") && isElementVisible(n),
    );
    if (navRows.length) return navRows[navRows.length - 1];
    if (scope !== sidebar) {
      for (const selector of NAV_ANCHOR_SELECTORS) {
        const matches = sidebar.querySelectorAll(selector);
        for (const elNode of matches) {
          if (elNode.classList.contains("cm-ma-nav-item") || elNode.closest(".cm-ma-nav-item")) continue;
          if (isElementVisible(elNode)) return elNode;
        }
      }
    }
    return null;
  }

  function findInsertionTarget(anchor, sidebar) {
    const li = anchor.closest("li");
    if (li && sidebar.contains(li)) return { node: li, asListItem: true };
    let target = anchor;
    let depth = 0;
    while (
      depth < 2 &&
      target.parentElement &&
      target.parentElement !== sidebar &&
      target.parentElement.children.length === 1 &&
      !target.parentElement.matches("nav, aside, ul, ol, .dframe-sidebar, .dframe-sidebar-body")
    ) {
      target = target.parentElement;
      depth += 1;
    }
    return { node: target, asListItem: false };
  }

  function hasActiveNavEntry() {
    return Boolean(navInjected?.isConnected || boundNativeNav?.isConnected);
  }

  function ensureSidebarEntry() {
    const nav = findSidebarNav();
    if (!nav) return;
    if (state.active || state.drawer) updateSidebarOffset();

    // 若官方侧边栏本身已渲染可见的 Artifacts 入口，直接接管点击，不重复注入
    const existingCandidates = nav.querySelectorAll(NATIVE_ARTIFACTS_SELECTOR);
    let existing = null;
    for (const cand of existingCandidates) {
      if (cand.classList.contains("cm-ma-nav-item") || cand.closest(".cm-ma-nav-item")) continue;
      if (isElementVisible(cand)) {
        existing = cand;
        break;
      }
    }
    if (existing) {
      if (navInjected?.isConnected) navInjected.remove();
      navInjected = null;
      boundNativeNav = existing;
      if (!existing.dataset.cmMaBound) {
        existing.dataset.cmMaBound = "1";
        existing.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          navigateArtifacts(null);
        }, true);
      }
      updateNavActiveState();
      return;
    }
    boundNativeNav = null;

    if (navInjected && navInjected.isConnected && nav.contains(navInjected)) {
      updateNavActiveState();
      return;
    }
    if (navInjected?.isConnected) {
      navInjected.remove();
      navInjected = null;
    }

    const anchor = findNavAnchor(nav);
    if (!anchor) return;

    const btn = el("button", {
      type: "button",
      className: "cm-ma-nav-item",
      dataset: { cmMaNav: "1", row: "", rowNav: "" },
      title: "Magpie Artifacts (Alt+Shift+A)",
      onClick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        navigateArtifacts(null);
      },
    }, [
      el("span", { className: "df-leading-slot cm-ma-nav-icon", iconSvg: ICONS.artifacts }),
      el("span", { className: "cm-ma-nav-label", text: "Artifacts" }),
    ]);

    const { node: insertAfter, asListItem } = findInsertionTarget(anchor, nav);
    if (asListItem) {
      const li = el("li", { className: insertAfter.className, dataset: { cmMaNavWrap: "1" } }, [btn]);
      insertAfter.insertAdjacentElement("afterend", li);
      navInjected = li;
    } else if (insertAfter.parentElement) {
      insertAfter.insertAdjacentElement("afterend", btn);
      navInjected = btn;
    }
    updateNavActiveState();
  }

  function ensureMounted() {
    if (document.head && !document.querySelector(`link[href="${STYLESHEET_HREF}"]`)) {
      const nonce = document.querySelector("script[nonce], link[nonce]")?.nonce ||
        document.querySelector("script[nonce], link[nonce]")?.getAttribute("nonce") ||
        undefined;
      document.head.append(el("link", { rel: "stylesheet", href: STYLESHEET_HREF, nonce }));
    }
    if (rootEl && !rootEl.isConnected && document.body) {
      document.body.append(rootEl);
    }
    // 常规态且侧边栏入口完好（含已接管的官方入口或自注入入口）时免做布局查询与强制重排，降低流式对话期主线程负担。
    if (hasActiveNavEntry() && !state.active && !state.drawer) {
      return;
    }
    ensureSidebarEntry();
    if (state.active || state.drawer) updateSidebarOffset();
  }

  // ── 会话中自动识别 Magpie Artifact 链接并加快捷预览按钮（增量扫描，避免流式输出全树遍历） ──

  const pendingScanRoots = new Set();
  let scanFallbackFull = false;

  function markRouteTransition() {
    lastRouteChangeAt = Date.now();
  }

  function maybeAutoPreview(candidate) {
    if (!candidate || state.active) return;
    const refKey = artifactRefKey(candidate.id, candidate.version);
    if (seenArtifactRefs.has(refKey)) return;
    seenArtifactRefs.add(refKey);

    // 正在预览同一个 Artifact 时，若会话出现新版本或新锚点链接则直接平滑刷新抽屉
    if (state.drawer && state.drawer.id === candidate.id) {
      sourceCache.delete(refKey);
      openDrawer(candidate);
      return;
    }

    if (!state.autoPreview || dismissedAutoRefs.has(refKey)) return;
    const rightPane = findRightSidePane(state.sidebarWidth);
    const availableWidth = (window.innerWidth || 0) - state.sidebarWidth - rightPane.width;
    if (availableWidth >= 380) {
      openDrawer(candidate);
    }
  }

  function scanConversationLinks(roots = null) {
    if (state.active) return;
    const isIncrementalLive = Boolean(roots && roots.length && Date.now() - lastRouteChangeAt >= ROUTE_SETTLE_MS);
    const targets = roots && roots.length ? roots : [document.body];
    let liveCandidate = null;
    const registerMatch = (id, ver, search, hash, title) => {
      const refKey = artifactRefKey(id, ver);
      if (!isIncrementalLive) {
        seenArtifactRefs.add(refKey);
        return;
      }
      if (!seenArtifactRefs.has(refKey)) {
        liveCandidate = { id, version: ver, search, hash, title: title || id };
      }
    };
    const attachChip = (targetNode, id, ver, search, hash, title) => {
      const chipBar = el("span", { className: "cm-ma-chat-chip-bar" }, [
        el("button", {
          type: "button",
          className: "cm-ma-chat-chip",
          text: "✦ 在 Claude 内预览",
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            openDrawer({ id, version: ver, search, hash, title: title || id });
          },
        }),
      ]);
      targetNode.insertAdjacentElement("afterend", chipBar);
      registerMatch(id, ver, search, hash, title);
    };

    for (const scope of targets) {
      if (!scope || !scope.isConnected) continue;
      const links = scope.matches?.('a[href*="/a/"]')
        ? [scope]
        : scope.querySelectorAll?.('a[href*="/a/"]') || [];
      for (const a of links) {
        if (a.dataset.cmMaEnhanced || a.closest(".cm-ma-root, .cm-ma-drawer, .cm-ma-dialog")) continue;
        const href = a.getAttribute("href") || "";
        const localMatch = href.match(LOCAL_ARTIFACT_URL_RE);
        const shareMatch = href.match(SHARE_ARTIFACT_URL_RE);
        if (!localMatch && !shareMatch) continue;
        a.dataset.cmMaEnhanced = "1";
        if (!localMatch) continue;
        attachChip(
          a,
          localMatch[1],
          localMatch[2] ? Number(localMatch[2]) : null,
          localMatch[3] || "",
          localMatch[4] || "",
          a.textContent?.trim(),
        );
      }

      const codes = scope.matches?.("code")
        ? [scope]
        : scope.querySelectorAll?.("code") || [];
      for (const code of codes) {
        if (code.dataset.cmMaEnhanced || code.closest("pre, a, .cm-ma-root, .cm-ma-drawer, .cm-ma-dialog")) continue;
        const text = (code.textContent || "").trim();
        if (!text.includes("/a/")) continue;
        const localMatch = text.match(LOCAL_ARTIFACT_EXACT_RE);
        if (!localMatch) continue;
        code.dataset.cmMaEnhanced = "1";
        attachChip(
          code,
          localMatch[1],
          localMatch[2] ? Number(localMatch[2]) : null,
          localMatch[3] || "",
          localMatch[4] || "",
          localMatch[1],
        );
      }
    }

    if (liveCandidate) {
      maybeAutoPreview(liveCandidate);
    }
  }

  function flushDomSync() {
    chatScanTimer = null;
    if (!hasActiveNavEntry() || !rootEl?.isConnected) {
      ensureMounted();
    }
    if (scanFallbackFull) {
      scanFallbackFull = false;
      pendingScanRoots.clear();
      scanConversationLinks();
    } else if (pendingScanRoots.size > 0) {
      const batch = [...pendingScanRoots];
      pendingScanRoots.clear();
      scanConversationLinks(batch);
    }
  }

  let pendingSidebarSync = false;
  let pendingLayoutSync = false;
  let domFrameId = null;

  function flushDomFrame() {
    domFrameId = null;
    const doSidebar = pendingSidebarSync;
    const doLayout = pendingLayoutSync;
    pendingSidebarSync = false;
    pendingLayoutSync = false;
    if (doSidebar) ensureSidebarEntry();
    else if (doLayout) updateSidebarOffset();
  }

  function queueDomFrame(sidebar, layout) {
    if (sidebar) pendingSidebarSync = true;
    if (layout) pendingLayoutSync = true;
    if (domFrameId !== null) return;
    domFrameId = window.requestAnimationFrame(flushDomFrame);
  }

  function scheduleDomSync(mutations) {
    if (Array.isArray(mutations)) {
      let needsSidebar = !hasActiveNavEntry();
      let needsLayout = false;
      const trackSidePane = state.active || Boolean(state.drawer) || observedRightPane !== null;
      for (const m of mutations) {
        if (m.type !== "childList" || (m.addedNodes.length === 0 && m.removedNodes.length === 0)) continue;
        const targetEl = m.target instanceof Element ? m.target : null;
        if (targetEl && (rootEl?.contains(targetEl) || targetEl.closest(".cm-ma-root, .cm-ma-drawer, .cm-ma-dialog"))) continue;
        if (!needsSidebar && targetEl && targetEl.closest(".dframe-sidebar, [data-app-frame-sidebar], nav")) {
          needsSidebar = true;
        }
        if (trackSidePane && !needsLayout && targetEl && targetEl.closest(SIDE_PANE_MUTATION_SELECTOR)) {
          needsLayout = true;
        }
        for (const node of m.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (rootEl?.contains(node) || node.closest(".cm-ma-root, .cm-ma-drawer, .cm-ma-dialog")) continue;
          const tag = node.tagName;
          if (tag === "A" || tag === "CODE" || node.childElementCount > 0) {
            if (pendingScanRoots.size < 40) pendingScanRoots.add(node);
            else if (String(node.textContent || "").includes("/a/")) scanFallbackFull = true;
          }
          if (!needsSidebar && (node.matches(".dframe-sidebar, [data-nav-list]") || node.querySelector?.("[data-nav-item]"))) {
            needsSidebar = true;
          }
          if (trackSidePane && !needsLayout && (node.matches(SIDE_PANE_MUTATION_SELECTOR) || node.querySelector?.(SIDE_PANE_MUTATION_SELECTOR))) {
            needsLayout = true;
          }
        }
        if (trackSidePane && !needsLayout) {
          for (const node of m.removedNodes) {
            if (!(node instanceof Element)) continue;
            if (node === observedRightPane || node.matches(SIDE_PANE_MUTATION_SELECTOR) || node.querySelector?.(SIDE_PANE_MUTATION_SELECTOR)) {
              needsLayout = true;
              break;
            }
          }
        }
      }
      if (needsSidebar || needsLayout) queueDomFrame(needsSidebar, needsLayout);
      if (pendingScanRoots.size === 0 && !scanFallbackFull) return;
    }
    if (chatScanTimer) return;
    chatScanTimer = setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(flushDomSync, { timeout: 500 });
      } else {
        flushDomSync();
      }
    }, 350);
  }

  // 点击侧边栏其他导航项/会话行或顶部模式切换标签时，记录会话切换时间窗，并在 Artifacts 覆盖层打开时自动退出
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest(".cm-ma-root, .cm-ma-drawer, .cm-ma-dialog, .cm-ma-nav-item")) return;
    if (target.closest(NATIVE_ARTIFACTS_SELECTOR)) return;

    const inSidebar = target.closest(".dframe-sidebar, [data-app-frame-sidebar], nav, aside, [data-testid*='sidebar']");
    const inModeBar = target.closest('.df-titlebar, [data-chrome-switcher], [role="tablist"], [role="radiogroup"]');
    const isNavClick = Boolean(
      (inSidebar && target.closest("[data-nav-item], [data-row], [data-row-main-button], a[href]")) ||
      (inModeBar && target.closest('[role="tab"], [role="radio"], [aria-pressed], a[href]')),
    );
    if (isNavClick) {
      markRouteTransition();
      if (state.active) leaveArtifacts({ restoreRoute: false });
    }
  }, true);

  // ── 拦截 SPA 历史变更 ─────────────────────────────────────────

  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function (...args) {
    markRouteTransition();
    const out = origPushState(...args);
    queueMicrotask(parseRoute);
    return out;
  };
  history.replaceState = function (...args) {
    markRouteTransition();
    const out = origReplaceState(...args);
    queueMicrotask(parseRoute);
    return out;
  };
  window.addEventListener("popstate", () => {
    markRouteTransition();
    parseRoute();
  });

  window.addEventListener("keydown", (event) => {
    if (event.altKey && event.shiftKey && event.code === "KeyA") {
      event.preventDefault();
      if (state.active) leaveArtifacts({ restoreRoute: true });
      else navigateArtifacts(null);
      return;
    }
    if (event.key === "Escape" && state.drawer && !document.querySelector("dialog[open]")) {
      closeDrawer();
    }
  });

  function boot() {
    rootEl = el("section", {
      className: "cm-ma-root",
      hidden: true,
      "aria-label": "Magpie Artifacts 工作区",
    });
    document.body.append(rootEl);

    const observer = new MutationObserver(scheduleDomSync);
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", updateSidebarOffset);
    setInterval(ensureMounted, 2500);

    ensureMounted();
    parseRoute();
    scanConversationLinks();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
