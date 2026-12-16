/**
 * Claude Desktop ↔ Claude Code CLI 无缝会话交接与后台轻量增量同步模块
 *
 * 路由前缀：/__codex_plus/session-handoff/
 *   - GET  /__codex_plus/session-handoff/api/sessions            → 聚合 Desktop + CLI 会话与活进程状态
 *   - POST /__codex_plus/session-handoff/api/resume-in-terminal  → 安全释放空闲 Desktop 子进程并在终端续接
 *   - POST /__codex_plus/session-handoff/api/sync-now            → 立即执行一次增量同步
 *
 * 后台同步器（startLiveSessionSync）：
 *   - 增量合并 Desktop 对话用户提示到 `~/.claude/history.jsonl`（O_APPEND 去重追加，兼容 O_NOFOLLOW）
 *   - 增量将终端 CLI 新建或推进的未占用会话热同步到 `claude-code-sessions/<acct>/<org>/local_*.json`
 *   - 严格保持两边 API Base URL / 模型配置独立，绝不修改 `~/.claude/settings.json` 路由键。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

export const SESSION_HANDOFF_PREFIX = "/__codex_plus/session-handoff/";

const FULL_ACCOUNT = "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54";
const FULL_ORG = "e0e877d3-8475-44a1-a501-4fc431b085ab";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_ID_RE = /^local_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MAX_JSON_BODY = 64 * 1024;
const LIVE_SYNC_FALLBACK_INTERVAL_MS = 60_000;
const LIVE_SYNC_WATCH_DEBOUNCE_MS = 2_500;
const CACHE_SAVE_DEBOUNCE_MS = 10_000;
const HANDOFF_CACHE_VERSION = 1;
const HANDOFF_CACHE_MAX_ENTRIES = 2000;
const ALLOWED_CONTROL_ORIGINS = new Set([
  "https://claude.ai",
  "https://www.claude.ai",
  "https://claude.com",
  "https://www.claude.com",
]);

function isAllowedControlOrigin(req) {
  const fetchSite = typeof req.headers?.["sec-fetch-site"] === "string"
    ? req.headers["sec-fetch-site"].trim().toLowerCase()
    : "";
  if (fetchSite && fetchSite !== "same-origin") return false;
  const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim().toLowerCase() : "";
  if (origin && !ALLOWED_CONTROL_ORIGINS.has(origin)) return false;
  return true;
}

export function shellQuote(value) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

export function buildResumeCommand(cwd, cliSessionId, { model = null } = {}) {
  const parts = [`cd ${shellQuote(cwd)} && claude --resume ${shellQuote(cliSessionId)}`];
  if (model && /^[A-Za-z0-9._:/@[\]-]{1,128}$/.test(model)) {
    parts.push(`--model ${shellQuote(model)}`);
  }
  return parts.join(" ");
}

export function resolveHandoffPaths(opts = {}) {
  const home = opts.home || os.homedir();
  const env = opts.env || process.env;
  const cliDir = opts.cliDir || env.CLAUDE_LOCAL_HANDOFF_CLI_DIR || path.join(home, ".claude");
  const desktopSupportDir = opts.desktopSupportDir || env.CLAUDE_LOCAL_HANDOFF_DESKTOP_SUPPORT_DIR ||
    path.join(home, "Library", "Application Support", "Claude");
  const desktopSessionsDir = opts.desktopSessionsDir || env.CLAUDE_LOCAL_HANDOFF_SESSIONS_DIR ||
    path.join(desktopSupportDir, "claude-code-sessions", FULL_ACCOUNT, FULL_ORG);
  const desktopCodeDir = opts.desktopCodeDir || env.CLAUDE_LOCAL_HANDOFF_DESKTOP_CODE_DIR ||
    path.join(home, ".claude-desktop-local", "claude-code");
  return {
    home,
    cliDir,
    projectsDir: path.join(cliDir, "projects"),
    liveSessionsDir: path.join(cliDir, "sessions"),
    cliHistoryPath: path.join(cliDir, "history.jsonl"),
    desktopHistoryPath: path.join(desktopCodeDir, "history.jsonl"),
    desktopSessionsDir,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function readLiveSessions(liveSessionsDir, { checkAlive = isPidAlive } = {}) {
  const byCliId = new Map();
  let entries;
  try {
    entries = fs.readdirSync(liveSessionsDir);
  } catch {
    return byCliId;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(liveSessionsDir, name), "utf8"));
      const pid = Number(data?.pid);
      const cliId = typeof data?.sessionId === "string" ? data.sessionId.toLowerCase() : "";
      if (!UUID_RE.test(cliId) || !checkAlive(pid)) continue;
      const entry = {
        pid,
        sessionId: cliId,
        hostSessionId: typeof data.hostSessionId === "string" ? data.hostSessionId : null,
        cwd: typeof data.cwd === "string" ? data.cwd : "",
        entrypoint: typeof data.entrypoint === "string" ? data.entrypoint : "cli",
        status: typeof data.status === "string" ? data.status : "unknown",
        startedAt: Number(data.startedAt) || 0,
        updatedAt: Number(data.updatedAt) || 0,
        name: typeof data.name === "string" ? data.name : "",
      };
      const existing = byCliId.get(cliId);
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        byCliId.set(cliId, entry);
      }
    } catch {}
  }
  return byCliId;
}

function extractPromptText(content) {
  if (typeof content === "string") {
    const clean = content.trim();
    if (!clean || clean.startsWith("<local-command") || clean.startsWith("<command-name>")) return null;
    return clean.replace(/\s+/g, " ").slice(0, 200);
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") {
        const clean = part.text.trim();
        if (!clean || clean.startsWith("<local-command") || clean.startsWith("<command-name>")) continue;
        return clean.replace(/\s+/g, " ").slice(0, 200);
      }
    }
  }
  return null;
}

const TRANSCRIPT_SUMMARY_CACHE_MAX = 512;
const TRANSCRIPT_META_SLICE_BYTES = 64 * 1024;
const transcriptSummaryCache = new Map();

function readTranscriptSlices(filePath, size) {
  if (size <= TRANSCRIPT_META_SLICE_BYTES * 3) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const headBuf = Buffer.allocUnsafe(TRANSCRIPT_META_SLICE_BYTES);
    const headRead = fs.readSync(fd, headBuf, 0, TRANSCRIPT_META_SLICE_BYTES, 0);
    let head = headBuf.subarray(0, headRead).toString("utf8");
    const lastNl = head.lastIndexOf("\n");
    if (lastNl > 0) head = head.slice(0, lastNl);

    const tailOffset = Math.max(0, size - TRANSCRIPT_META_SLICE_BYTES);
    const tailLen = size - tailOffset;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, tailOffset);
    let tail = tailBuf.subarray(0, tailRead).toString("utf8");
    const firstNl = tail.indexOf("\n");
    if (firstNl >= 0) tail = tail.slice(firstNl + 1);

    return `${head}\n${tail}`;
  } finally {
    fs.closeSync(fd);
  }
}

function readCompleteLinesFromOffset(filePath, startOffset, endOffset) {
  const len = Math.max(0, endOffset - startOffset);
  if (!len) return { text: "", nextOffset: startOffset };
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, startOffset);
    if (read <= 0) return { text: "", nextOffset: startOffset };
    const slice = buf.subarray(0, read);
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl < 0) return { text: "", nextOffset: startOffset };
    return {
      text: slice.subarray(0, lastNl + 1).toString("utf8"),
      nextOffset: startOffset + lastNl + 1,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readTranscriptRange(filePath, startOffset, endOffset) {
  return readCompleteLinesFromOffset(filePath, startOffset, endOffset);
}

function parseTranscriptText(text, state, { collectUserEntries = true, collectDesktopOnly = false } = {}) {
  for (const line of text.split("\n")) {
    if (!line) continue;
    const isUser = line.includes('"type":"user"');
    const isAssistant = !isUser && line.includes('"type":"assistant"');
    const isCustomTitle = !isUser && !isAssistant && line.includes('"type":"custom-title"');
    const isAiTitle = !isUser && !isAssistant && !isCustomTitle && line.includes('"type":"ai-title"');
    if (!isUser && !isAssistant && !isCustomTitle && !isAiTitle) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.entrypoint === "string" && (!state.entrypoint || obj.entrypoint === "claude-desktop")) {
      state.entrypoint = obj.entrypoint;
    }
    if (isUser) {
      if (obj.isSidechain === true || obj.isMeta === true) continue;
      if (!state.cwd && typeof obj.cwd === "string" && obj.cwd.trim()) state.cwd = obj.cwd.trim();
      const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : Number(obj.timestamp);
      if (state.createdMs === null && Number.isFinite(ts) && ts > 0) state.createdMs = Math.round(ts);
      if (typeof obj.permissionMode === "string") state.permissionMode = obj.permissionMode;
      const prompt = extractPromptText(obj.message?.content);
      if (prompt) {
        if (!state.firstPrompt) state.firstPrompt = prompt;
        const shouldCollect = collectUserEntries && (
          !collectDesktopOnly ||
          obj.entrypoint === "claude-desktop" ||
          state.entrypoint === "claude-desktop"
        );
        if (shouldCollect && Number.isFinite(ts) && ts > 0) {
          state.userEntries.push({
            display: prompt,
            timestamp: Math.round(ts),
            project: (typeof obj.cwd === "string" && obj.cwd.trim()) || state.cwd,
          });
        }
      }
    } else if (isAssistant) {
      state.hasAssistant = true;
      const m = obj.message?.model;
      if (typeof m === "string" && m && !m.startsWith("<")) state.model = m;
    } else if (isCustomTitle && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      state.customTitle = obj.customTitle.trim();
    } else if (isAiTitle && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      state.aiTitle = obj.aiTitle.trim();
    }
  }
}

export function summarizeTranscript(filePath, { includeUserEntries = true } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cacheKey = `${filePath}\0${includeUserEntries ? "full" : "meta"}`;
  const cached = transcriptSummaryCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  const state = {
    cwd: "",
    customTitle: null,
    aiTitle: null,
    firstPrompt: null,
    model: null,
    permissionMode: null,
    createdMs: null,
    hasAssistant: false,
    entrypoint: null,
    userEntries: [],
  };
  const usedSlice = !includeUserEntries && stat.size > TRANSCRIPT_META_SLICE_BYTES * 3;
  try {
    const text = usedSlice
      ? readTranscriptSlices(filePath, stat.size)
      : fs.readFileSync(filePath, "utf8");
    parseTranscriptText(text, state, { collectUserEntries: includeUserEntries });
    // 首行若含超长粘贴/内联图片导致 64KB 切片未覆盖首条 user/assistant，回退全量读取确保零漏检（结果随后按 mtime+size 缓存）。
    if (usedSlice && (!state.hasAssistant || !state.cwd || !state.firstPrompt)) {
      parseTranscriptText(fs.readFileSync(filePath, "utf8"), state, { collectUserEntries: false });
    }
  } catch {
    return null;
  }

  const value = (!state.hasAssistant || !state.cwd || !state.firstPrompt) ? null : {
    cwd: state.cwd,
    title: (state.customTitle || state.aiTitle || state.firstPrompt).trim().slice(0, 120) || "命令行会话",
    customTitle: state.customTitle,
    aiTitle: state.aiTitle,
    firstPrompt: state.firstPrompt,
    model: state.model,
    permissionMode: state.permissionMode,
    createdMs: state.createdMs ?? Math.round(stat.mtimeMs),
    modifiedMs: Math.round(stat.mtimeMs),
    entrypoint: state.entrypoint,
    userEntries: state.userEntries,
  };
  if (transcriptSummaryCache.size >= TRANSCRIPT_SUMMARY_CACHE_MAX) {
    const oldestKey = transcriptSummaryCache.keys().next().value;
    if (oldestKey !== undefined) transcriptSummaryCache.delete(oldestKey);
  }
  transcriptSummaryCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

const desktopMetadataCache = new Map();

function readDesktopMetadata(desktopSessionsDir) {
  const byCliId = new Map();
  const bySessionId = new Map();
  const tombstones = new Set();
  let entries;
  try {
    entries = fs.readdirSync(desktopSessionsDir);
  } catch {
    return { byCliId, bySessionId, tombstones };
  }
  for (const name of entries) {
    if (name.startsWith("deleted_")) {
      const rest = name.slice("deleted_".length).replace(/\.json$/, "").toLowerCase();
      if (rest) tombstones.add(rest);
      continue;
    }
    const localMatch = name.match(/^local_([0-9a-f-]+)\.json$/i);
    if (!localMatch) continue;
    const filePath = path.join(desktopSessionsDir, name);
    try {
      const st = fs.statSync(filePath);
      const cached = desktopMetadataCache.get(filePath);
      let rec;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        rec = cached.rec;
      } else {
        const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : `local_${localMatch[1]}`;
        const cliSessionId = typeof raw.cliSessionId === "string" ? raw.cliSessionId : localMatch[1];
        rec = {
          filePath,
          sessionId,
          cliSessionId,
          cwd: typeof raw.cwd === "string" ? raw.cwd : (typeof raw.originCwd === "string" ? raw.originCwd : ""),
          title: typeof raw.title === "string" ? raw.title : "",
          model: typeof raw.model === "string" ? raw.model : null,
          lastActivityAt: Number(raw.lastActivityAt) || Math.round(st.mtimeMs),
          isArchived: raw.isArchived === true,
          raw,
        };
        if (desktopMetadataCache.size >= 1024) desktopMetadataCache.clear();
        desktopMetadataCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, rec });
      }
      bySessionId.set(rec.sessionId.toLowerCase(), rec);
      bySessionId.set(localMatch[1].toLowerCase(), rec);
      if (UUID_RE.test(rec.cliSessionId)) {
        byCliId.set(rec.cliSessionId.toLowerCase(), rec);
      }
      // 索引所有历史/清空前/溢出 cliSessionId，防止 Desktop /clear 或上下文溢出后产生幽灵重复会话卡。
      for (const singleKey of ["unarchivedCliSessionId", "preClearCliSessionId"]) {
        const val = rec.raw[singleKey];
        if (typeof val === "string" && UUID_RE.test(val)) {
          byCliId.set(val.toLowerCase(), rec);
        }
      }
      for (const listKey of ["priorCliSessionIds", "overflowCliSessionIds"]) {
        if (Array.isArray(rec.raw[listKey])) {
          for (const prior of rec.raw[listKey]) {
            if (typeof prior === "string" && UUID_RE.test(prior)) {
              byCliId.set(prior.toLowerCase(), rec);
            }
          }
        }
      }
    } catch {}
  }
  return { byCliId, bySessionId, tombstones };
}

function isDeletedInProjectDir(id, fileNames) {
  const released = `${id}.desktop-released.json`;
  const deletedPrefix = `${id}.jsonl.desktop-deleted-`;
  return fileNames.some((n) => n === released || n.startsWith(deletedPrefix));
}

export function listUnifiedSessions(opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const { byCliId: desktopByCli, tombstones } = readDesktopMetadata(paths.desktopSessionsDir);
  const liveByCli = readLiveSessions(paths.liveSessionsDir, opts);
  const sessions = new Map();

  // 1. 先录入 Desktop 已知会话
  for (const rec of new Set(desktopByCli.values())) {
    const cliKey = rec.cliSessionId.toLowerCase();
    if (!UUID_RE.test(cliKey) || tombstones.has(cliKey) || !rec.cwd) continue;
    const live = liveByCli.get(cliKey) || null;
    sessions.set(cliKey, {
      sessionId: rec.sessionId,
      cliSessionId: rec.cliSessionId,
      title: rec.title || path.basename(rec.cwd) || rec.cliSessionId.slice(0, 8),
      cwd: rec.cwd,
      projectName: path.basename(rec.cwd) || rec.cwd,
      model: rec.model,
      lastActivityAt: Math.max(rec.lastActivityAt, live?.updatedAt || 0),
      isArchived: rec.isArchived,
      source: rec.raw?.fromCliTranscript ? "both" : "desktop",
      liveProcess: live ? { pid: live.pid, status: live.status, entrypoint: live.entrypoint, startedAt: live.startedAt } : null,
      command: buildResumeCommand(rec.cwd, rec.cliSessionId),
    });
  }

  // 2. 补充扫描 ~/.claude/projects/*/*.jsonl（含 CLI 新建会话与更新的最新活跃时间）
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(paths.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {}

  for (const dir of projectDirs) {
    const dirPath = path.join(paths.projectsDir, dir.name);
    let names;
    try {
      names = fs.readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      const cliKey = id.toLowerCase();
      if (!UUID_RE.test(cliKey) || tombstones.has(cliKey) || isDeletedInProjectDir(id, names)) continue;
      const filePath = path.join(dirPath, name);
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      const existing = sessions.get(cliKey);
      if (existing) {
        if (stat.mtimeMs > existing.lastActivityAt) {
          existing.lastActivityAt = Math.round(stat.mtimeMs);
        }
        if (existing.source === "desktop" && !existing.liveProcess) {
          existing.source = "both";
        }
        continue;
      }
      const summary = summarizeTranscript(filePath, { includeUserEntries: false });
      if (!summary) continue;
      const live = liveByCli.get(cliKey) || null;
      sessions.set(cliKey, {
        sessionId: null,
        cliSessionId: id,
        title: summary.title,
        cwd: summary.cwd,
        projectName: path.basename(summary.cwd) || summary.cwd,
        model: summary.model,
        lastActivityAt: Math.max(summary.modifiedMs, live?.updatedAt || 0),
        isArchived: false,
        source: "cli",
        liveProcess: live ? { pid: live.pid, status: live.status, entrypoint: live.entrypoint, startedAt: live.startedAt } : null,
        command: buildResumeCommand(summary.cwd, id),
      });
    }
  }

  return [...sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function buildDesktopSessionRecord(id, summary, nowMs) {
  return {
    sessionId: `local_${id}`,
    cliSessionId: id,
    cwd: summary.cwd,
    originCwd: summary.cwd,
    title: summary.title,
    model: summary.model || undefined,
    permissionMode: summary.permissionMode || "default",
    createdAt: summary.createdMs,
    lastActivityAt: summary.modifiedMs,
    isArchived: false,
    fromCliTranscript: true,
    importedAt: nowMs,
  };
}

/**
 * 增量同步器状态：缓存已读 `history.jsonl` 字节偏移与各 transcript 的上次处理 mtime/size
 * （并持久化到本地缓存文件），重启后零全量重扫；首次冷扫按文件头分流非 Desktop 大记录避免阻塞事件循环。
 */
export function createLiveSyncEngine(opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const cachePath = opts.cachePath !== undefined
    ? opts.cachePath
    : (opts.stateDir
      ? path.join(opts.stateDir, "session-handoff-cache.json")
      : path.join(paths.cliDir, ".session-handoff-cache.json"));
  const seenHistoryKeys = new Set();
  let cliHistoryOffset = 0;
  let desktopHistoryOffset = 0;
  const processedTranscripts = new Map(); // filePath -> { mtimeMs, size, summary }
  let asyncInFlight = null;

  function loadPersistedCache() {
    if (!cachePath) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (!parsed || parsed.version !== HANDOFF_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== "object") {
        return;
      }
      for (const [filePath, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== "object") continue;
        const mtimeMs = Number(entry.mtimeMs);
        const size = Number(entry.size);
        if (!Number.isFinite(mtimeMs) || !Number.isFinite(size) || size < 0) continue;
        processedTranscripts.set(filePath, {
          mtimeMs,
          size,
          summary: entry.summary && typeof entry.summary === "object"
            ? { ...entry.summary, userEntries: [] }
            : null,
        });
      }
    } catch {
      // 缓存缺失或损坏时静默回退全量扫描。
    }
  }

  let cacheSaveTimer = null;
  let pendingCacheSave = false;

  function savePersistedCache() {
    if (cacheSaveTimer) {
      clearTimeout(cacheSaveTimer);
      cacheSaveTimer = null;
    }
    pendingCacheSave = false;
    if (!cachePath) return;
    try {
      const entriesList = [...processedTranscripts.entries()];
      if (entriesList.length > HANDOFF_CACHE_MAX_ENTRIES) {
        entriesList.sort((a, b) => (b[1].mtimeMs || 0) - (a[1].mtimeMs || 0));
        entriesList.length = HANDOFF_CACHE_MAX_ENTRIES;
      }
      const entries = Object.fromEntries(entriesList);
      atomicWriteJson(cachePath, { version: HANDOFF_CACHE_VERSION, entries });
    } catch {}
  }

  function scheduleSavePersistedCache() {
    if (!cachePath) return;
    pendingCacheSave = true;
    if (cacheSaveTimer) return;
    cacheSaveTimer = setTimeout(() => {
      cacheSaveTimer = null;
      if (pendingCacheSave) savePersistedCache();
    }, CACHE_SAVE_DEBOUNCE_MS);
    cacheSaveTimer.unref?.();
  }

  function flushCache() {
    if (pendingCacheSave) savePersistedCache();
  }

  loadPersistedCache();

  function ingestExistingCliHistory() {
    let stat;
    try {
      stat = fs.statSync(paths.cliHistoryPath);
    } catch {
      cliHistoryOffset = 0;
      return;
    }
    if (stat.size < cliHistoryOffset) {
      cliHistoryOffset = 0;
      seenHistoryKeys.clear();
    }
    if (stat.size === cliHistoryOffset) return;
    const { text, nextOffset } = readCompleteLinesFromOffset(paths.cliHistoryPath, cliHistoryOffset, stat.size);
    cliHistoryOffset = nextOffset;
    if (!text) return;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.sessionId && obj?.timestamp) {
          seenHistoryKeys.add(`${String(obj.sessionId).toLowerCase()}:${obj.timestamp}`);
        }
      } catch {}
    }
  }

  function appendHistoryEntries(entries) {
    if (!entries.length) return 0;
    // 追加前先吸收终端 CLI 可能新写入的行，避免并发偏移错位与重复追加。
    ingestExistingCliHistory();
    const lines = [];
    for (const item of entries) {
      const key = `${item.sessionId.toLowerCase()}:${item.timestamp}`;
      if (seenHistoryKeys.has(key)) continue;
      seenHistoryKeys.add(key);
      lines.push(JSON.stringify({
        display: item.display,
        pastedContents: item.pastedContents && typeof item.pastedContents === "object" ? item.pastedContents : {},
        timestamp: item.timestamp,
        project: item.project,
        sessionId: item.sessionId,
      }));
    }
    if (!lines.length) return 0;
    fs.mkdirSync(path.dirname(paths.cliHistoryPath), { recursive: true });
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT;
    const fd = fs.openSync(paths.cliHistoryPath, flags, 0o600);
    try {
      const payload = Buffer.from(`${lines.join("\n")}\n`, "utf8");
      fs.writeSync(fd, payload);
      try {
        cliHistoryOffset = fs.fstatSync(fd).size;
      } catch {
        cliHistoryOffset += payload.length;
      }
    } finally {
      fs.closeSync(fd);
    }
    return lines.length;
  }

  function syncDesktopHistoryFile() {
    let stat;
    try {
      stat = fs.statSync(paths.desktopHistoryPath);
    } catch {
      desktopHistoryOffset = 0;
      return 0;
    }
    if (stat.size < desktopHistoryOffset) {
      desktopHistoryOffset = 0;
    }
    if (stat.size <= desktopHistoryOffset) return 0;
    const { text: raw, nextOffset } = readCompleteLinesFromOffset(paths.desktopHistoryPath, desktopHistoryOffset, stat.size);
    desktopHistoryOffset = nextOffset;
    if (!raw) return 0;
    const pending = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (typeof obj.sessionId === "string" && UUID_RE.test(obj.sessionId) && Number.isFinite(obj.timestamp) && typeof obj.display === "string") {
          pending.push({
            display: obj.display,
            pastedContents: obj.pastedContents,
            timestamp: obj.timestamp,
            project: typeof obj.project === "string" ? obj.project : "",
            sessionId: obj.sessionId,
          });
        }
      } catch {}
    }
    return appendHistoryEntries(pending);
  }

  function summarizeForSync(filePath, stat, prev) {
    if (prev && stat.size > prev.size && prev.summary) {
      // 增量只读新增尾部完整行（按最后一个 \n 对齐，避免截断正在写入的半行），逐行识别 Desktop 入口。
      const { text: deltaText, nextOffset } = readTranscriptRange(filePath, prev.size, stat.size);
      const deltaState = {
        cwd: prev.summary.cwd,
        customTitle: prev.summary.customTitle,
        aiTitle: prev.summary.aiTitle,
        firstPrompt: prev.summary.firstPrompt,
        model: prev.summary.model,
        permissionMode: prev.summary.permissionMode,
        createdMs: prev.summary.createdMs,
        hasAssistant: true,
        entrypoint: prev.summary.entrypoint,
        userEntries: [],
      };
      if (deltaText) {
        parseTranscriptText(deltaText, deltaState, {
          collectUserEntries: true,
          collectDesktopOnly: true,
        });
      }
      return {
        processedSize: nextOffset,
        summary: {
          ...prev.summary,
          cwd: deltaState.cwd,
          title: (deltaState.customTitle || deltaState.aiTitle || deltaState.firstPrompt).trim().slice(0, 120) || prev.summary.title,
          customTitle: deltaState.customTitle,
          aiTitle: deltaState.aiTitle,
          model: deltaState.model,
          permissionMode: deltaState.permissionMode,
          modifiedMs: Math.round(stat.mtimeMs),
          entrypoint: deltaState.entrypoint,
          userEntries: deltaState.userEntries,
        },
      };
    }
    // 大于 192KB 的文件先走头尾 64KB 切片判断 entrypoint；非 claude-desktop 会话无需全量读入内存。
    if (stat.size > TRANSCRIPT_META_SLICE_BYTES * 3) {
      const meta = summarizeTranscript(filePath, { includeUserEntries: false });
      if (!meta || meta.entrypoint !== "claude-desktop") {
        return { processedSize: stat.size, summary: meta };
      }
    }
    return {
      processedSize: stat.size,
      summary: summarizeTranscript(filePath, { includeUserEntries: true }),
    };
  }

  function applySyncedTranscript(id, cliKey, filePath, stat, result, ctx) {
    const summary = result?.summary ?? null;
    const recordedSize = typeof result?.processedSize === "number" ? result.processedSize : stat.size;
    processedTranscripts.set(filePath, {
      mtimeMs: recordedSize === stat.size ? stat.mtimeMs : 0,
      size: recordedSize,
      summary: summary ? { ...summary, userEntries: [] } : null,
    });
    ctx.cacheDirty = true;
    if (!summary) return;

    // 1. Desktop 产生的对话记录同步进 ~/.claude/history.jsonl
    if (summary.entrypoint === "claude-desktop" && summary.userEntries.length) {
      ctx.historyAdded += appendHistoryEntries(
        summary.userEntries.map((u) => ({
          display: u.display,
          timestamp: u.timestamp,
          project: u.project,
          sessionId: id,
        })),
      );
    }

    // 2. CLI 新建或推进的未占用会话，热同步到 Desktop 的 claude-code-sessions/
    const live = ctx.liveByCli.get(cliKey);
    const heldByDesktop = live && live.entrypoint === "claude-desktop";
    if (heldByDesktop) return;

    const existing = ctx.desktopByCli.get(cliKey);
    if (!existing) {
      const target = path.join(paths.desktopSessionsDir, `local_${id}.json`);
      if (!fs.existsSync(target)) {
        atomicWriteJson(target, buildDesktopSessionRecord(id, summary, ctx.nowMs));
        ctx.cliImported += 1;
      }
    } else if (summary.modifiedMs > existing.lastActivityAt + 2_000) {
      const updated = {
        ...existing.raw,
        lastActivityAt: summary.modifiedMs,
        ...(summary.customTitle ? { title: summary.customTitle } : {}),
      };
      atomicWriteJson(existing.filePath, updated);
      ctx.desktopUpdated += 1;
    }
  }

  function finalizeSyncPass(seenFiles, ctx, failedDirPrefixes = [], { deferCacheSave = false } = {}) {
    for (const cachedPath of processedTranscripts.keys()) {
      if (!seenFiles.has(cachedPath)) {
        if (failedDirPrefixes.some((prefix) => cachedPath.startsWith(prefix))) continue;
        processedTranscripts.delete(cachedPath);
        ctx.cacheDirty = true;
      }
    }
    if (ctx.cacheDirty) {
      if (deferCacheSave) scheduleSavePersistedCache();
      else savePersistedCache();
    }
    return {
      historyAdded: ctx.historyAdded,
      cliImported: ctx.cliImported,
      desktopUpdated: ctx.desktopUpdated,
    };
  }

  function syncOnce() {
    ingestExistingCliHistory();
    const ctx = {
      historyAdded: syncDesktopHistoryFile(),
      cliImported: 0,
      desktopUpdated: 0,
      cacheDirty: false,
      desktopByCli: null,
      liveByCli: null,
      nowMs: Date.now(),
    };

    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(paths.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return { historyAdded: ctx.historyAdded, cliImported: 0, desktopUpdated: 0 };
    }

    const { byCliId: desktopByCli, tombstones } = readDesktopMetadata(paths.desktopSessionsDir);
    ctx.desktopByCli = desktopByCli;
    ctx.liveByCli = readLiveSessions(paths.liveSessionsDir, opts);
    const seenFiles = new Set();
    const failedDirPrefixes = [];

    for (const dir of projectDirs) {
      const dirPath = path.join(paths.projectsDir, dir.name);
      let names;
      try {
        names = fs.readdirSync(dirPath);
      } catch {
        failedDirPrefixes.push(`${dirPath}${path.sep}`);
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -".jsonl".length);
        const cliKey = id.toLowerCase();
        if (!UUID_RE.test(cliKey) || tombstones.has(cliKey) || isDeletedInProjectDir(id, names)) continue;
        const filePath = path.join(dirPath, name);
        seenFiles.add(filePath);
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }
        const prev = processedTranscripts.get(filePath);
        if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue;

        const result = summarizeForSync(filePath, stat, prev);
        applySyncedTranscript(id, cliKey, filePath, stat, result, ctx);
      }
    }

    return finalizeSyncPass(seenFiles, ctx, failedDirPrefixes);
  }

  async function syncOnceAsync({ yieldEvery = 1, deferCacheSave = false, skipActiveDesktopStreaming = false } = {}) {
    if (asyncInFlight) return asyncInFlight;
    const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));
    asyncInFlight = (async () => {
      ingestExistingCliHistory();
      const ctx = {
        historyAdded: syncDesktopHistoryFile(),
        cliImported: 0,
        desktopUpdated: 0,
        cacheDirty: false,
        desktopByCli: null,
        liveByCli: null,
        nowMs: Date.now(),
      };

      let projectDirs = [];
      try {
        projectDirs = (await fs.promises.readdir(paths.projectsDir, { withFileTypes: true }))
          .filter((d) => d.isDirectory());
      } catch {
        return { historyAdded: ctx.historyAdded, cliImported: 0, desktopUpdated: 0 };
      }

      const { byCliId: desktopByCli, tombstones } = readDesktopMetadata(paths.desktopSessionsDir);
      ctx.desktopByCli = desktopByCli;
      ctx.liveByCli = readLiveSessions(paths.liveSessionsDir, opts);
      const seenFiles = new Set();
      const failedDirPrefixes = [];
      let processedSinceYield = 0;
      let statsSinceYield = 0;

      for (const dir of projectDirs) {
        const dirPath = path.join(paths.projectsDir, dir.name);
        let names;
        try {
          names = await fs.promises.readdir(dirPath);
        } catch {
          failedDirPrefixes.push(`${dirPath}${path.sep}`);
          continue;
        }
        for (const name of names) {
          if (!name.endsWith(".jsonl")) continue;
          const id = name.slice(0, -".jsonl".length);
          const cliKey = id.toLowerCase();
          if (!UUID_RE.test(cliKey) || tombstones.has(cliKey) || isDeletedInProjectDir(id, names)) continue;
          const filePath = path.join(dirPath, name);
          seenFiles.add(filePath);
          if (skipActiveDesktopStreaming) {
            const live = ctx.liveByCli.get(cliKey);
            if (live && live.entrypoint === "claude-desktop" && live.status && !["idle", "exited", "unknown"].includes(live.status)) {
              continue;
            }
          }
          let stat;
          try {
            stat = await fs.promises.stat(filePath);
          } catch {
            continue;
          }
          statsSinceYield += 1;
          const prev = processedTranscripts.get(filePath);
          if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
            if (statsSinceYield >= 32) {
              statsSinceYield = 0;
              await yieldEventLoop();
            }
            continue;
          }

          const result = summarizeForSync(filePath, stat, prev);
          applySyncedTranscript(id, cliKey, filePath, stat, result, ctx);
          processedSinceYield += 1;
          if (processedSinceYield >= yieldEvery) {
            processedSinceYield = 0;
            statsSinceYield = 0;
            await yieldEventLoop();
          }
        }
      }

      return finalizeSyncPass(seenFiles, ctx, failedDirPrefixes, { deferCacheSave });
    })().finally(() => {
      asyncInFlight = null;
    });
    return asyncInFlight;
  }

  return { syncOnce, syncOnceAsync, flushCache, cachePath };
}

export function startLiveSessionSync(opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const engine = createLiveSyncEngine(opts);
  const isClientActive = typeof opts.isClientActive === "function" ? opts.isClientActive : () => true;
  const fallbackIntervalMs = opts.intervalMs || LIVE_SYNC_FALLBACK_INTERVAL_MS;
  const watchDebounceMs = opts.watchDebounceMs ?? LIVE_SYNC_WATCH_DEBOUNCE_MS;
  let timer = null;
  let watchTimer = null;
  let watcher = null;
  let watchDirty = false;
  let running = false;
  let rerunRequested = false;
  let stopped = false;

  const runAsync = () => {
    if (stopped) return;
    if (running) {
      rerunRequested = true;
      return;
    }
    running = true;
    watchDirty = false;
    engine.syncOnceAsync({ deferCacheSave: true, skipActiveDesktopStreaming: true })
      .catch(() => {})
      .finally(() => {
        running = false;
        if (!stopped && (rerunRequested || watchDirty)) {
          rerunRequested = false;
          runAsync();
        }
      });
  };

  const scheduleDebouncedWatch = () => {
    if (stopped) return;
    watchDirty = true;
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = null;
      runAsync();
    }, watchDebounceMs);
    watchTimer.unref?.();
  };

  const startWatcher = () => {
    if (stopped || watcher || opts.disableWatch) return;
    try {
      if (!fs.existsSync(paths.projectsDir)) return;
      watcher = fs.watch(paths.projectsDir, { recursive: true }, (_event, filename) => {
        if (filename && !String(filename).endsWith(".jsonl")) return;
        scheduleDebouncedWatch();
      });
      watcher.on("error", () => {
        try { watcher?.close(); } catch {}
        watcher = null;
      });
      watcher.unref?.();
      // 目录刚创建并首次挂上 watcher 时标记脏，确保补扫建目录窗口内落盘的记录。
      watchDirty = true;
    } catch {
      watcher = null;
    }
  };

  const initial = setTimeout(() => {
    runAsync();
    startWatcher();
    if (!stopped) {
      timer = setInterval(() => {
        if (stopped) return;
        if (!watcher) startWatcher();
        if (!watchDirty && !isClientActive()) return;
        runAsync();
      }, fallbackIntervalMs);
      timer.unref?.();
    }
  }, opts.initialDelayMs ?? 4_000);
  initial.unref?.();
  return {
    syncOnce: () => engine.syncOnce(),
    syncOnceAsync: () => engine.syncOnceAsync(),
    stop() {
      stopped = true;
      clearTimeout(initial);
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = null;
      if (timer) clearInterval(timer);
      timer = null;
      if (watcher) {
        try { watcher.close(); } catch {}
        watcher = null;
      }
      engine.flushCache();
    },
  };
}

function waitForPidExit(pid, timeoutMs = 1500, checkAlive = isPidAlive) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (!checkAlive(pid)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(poll, 60);
    };
    poll();
  });
}

async function isClaudeProcessPid(pid) {
  if (process.platform === "win32") return true;
  const res = await runCommandAsync("/bin/ps", ["-p", String(pid), "-o", "comm="]);
  if (!res.ok) return false;
  const comm = path.basename(res.stdout.trim()).toLowerCase();
  return comm.includes("claude") || comm === "node";
}

export async function releaseDesktopSessionProcess(cliSessionId, opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const checkAlive = opts.checkAlive || isPidAlive;
  const killFn = opts.killFn || ((pid, sig) => process.kill(pid, sig));
  const liveByCli = readLiveSessions(paths.liveSessionsDir, { checkAlive });
  const live = liveByCli.get(String(cliSessionId || "").toLowerCase());
  if (!live || live.entrypoint !== "claude-desktop") {
    return { ok: true, releasedPid: null };
  }
  if (live.status !== "idle" && !opts.force) {
    return {
      ok: false,
      busy: true,
      pid: live.pid,
      status: live.status,
      error: `该会话当前处于 ${live.status} 状态，请等本轮回复完成后再交接给终端（避免写入冲突）`,
    };
  }
  // 默认 kill 路径先核验进程名，防止 PID 复用误杀无关进程（测试注入自定义 killFn 时跳过）。
  if (!opts.killFn && !opts.skipPidVerify) {
    const matches = await isClaudeProcessPid(live.pid);
    if (!matches) {
      return { ok: true, releasedPid: null };
    }
  }
  try {
    killFn(live.pid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") {
      return { ok: false, error: `释放 Desktop 空闲子进程失败 (PID ${live.pid}): ${err.message}` };
    }
  }
  await waitForPidExit(live.pid, 1500, checkAlive);
  return { ok: true, releasedPid: live.pid };
}

export function detectPreferredTerminal(preferred = null, env = process.env) {
  const requested = String(preferred || env.CLAUDE_LOCAL_TERMINAL || "").trim();
  const candidates = requested
    ? [requested]
    : ["Ghostty", "iTerm", "Warp", "Terminal"];
  const appPaths = {
    Ghostty: "/Applications/Ghostty.app",
    iTerm: "/Applications/iTerm.app",
    iTerm2: "/Applications/iTerm.app",
    Warp: "/Applications/Warp.app",
    Terminal: "/System/Applications/Utilities/Terminal.app",
  };
  for (const name of candidates) {
    const appPath = appPaths[name];
    if (appPath && fs.existsSync(appPath)) return name === "iTerm2" ? "iTerm" : name;
  }
  return "Terminal";
}

function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function runCommandAsync(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: String(stderr || err.message || "launch failed").trim() });
      } else {
        resolve({ ok: true, stdout: String(stdout || "") });
      }
    });
  });
}

export async function launchTerminalWithCommand(command, opts = {}) {
  if (typeof opts.launchTerminal === "function") {
    return opts.launchTerminal(command, opts);
  }
  if (process.platform !== "darwin") {
    return { ok: false, terminalApp: null, error: "当前平台暂不支持自动唤起终端，请粘贴命令执行" };
  }
  const terminalApp = detectPreferredTerminal(opts.terminalApp, opts.env);
  if (terminalApp === "iTerm") {
    const escaped = escapeAppleScriptString(command);
    // 使用登录 shell 会话 + write text，避免 `command "..."` 绕过 login shell 导致 `cd && claude` 失败或缺少 PATH。
    const script = [
      'tell application "iTerm"',
      "  activate",
      "  if (count of windows) = 0 then",
      "    set newWin to (create window with default profile)",
      "    tell current session of newWin",
      `      write text "${escaped}"`,
      "    end tell",
      "  else",
      "    tell current window",
      "      set newTab to (create tab with default profile)",
      "      tell current session of newTab",
      `        write text "${escaped}"`,
      "      end tell",
      "    end tell",
      "  end if",
      "end tell",
    ].join("\n");
    const res = await runCommandAsync("/usr/bin/osascript", ["-e", script]);
    if (res.ok) return { ok: true, terminalApp: "iTerm" };
  }
  if (terminalApp === "Ghostty" || terminalApp === "Warp") {
    // 通过临时 .command 脚本由 Ghostty / Warp 打开，避免 AppleScript 权限与转义问题
    const scriptDir = path.join(os.tmpdir(), "claudemom-handoff");
    fs.mkdirSync(scriptDir, { recursive: true, mode: 0o700 });
    const scriptFile = path.join(scriptDir, `resume-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.command`);
    const body = [
      "#!/bin/zsh -il",
      `rm -f ${shellQuote(scriptFile)}`,
      'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
      command,
      "",
    ].join("\n");
    fs.writeFileSync(scriptFile, body, { mode: 0o700 });
    const appPath = terminalApp === "Ghostty" ? "/Applications/Ghostty.app" : "/Applications/Warp.app";
    const res = await runCommandAsync("/usr/bin/open", ["-a", appPath, scriptFile]);
    if (res.ok) return { ok: true, terminalApp };
  }
  const escaped = escapeAppleScriptString(command);
  const res = await runCommandAsync("/usr/bin/osascript", [
    "-e",
    `tell application "Terminal"\n  activate\n  do script "${escaped}"\nend tell`,
  ]);
  return res.ok
    ? { ok: true, terminalApp: "Terminal" }
    : { ok: false, terminalApp: "Terminal", error: res.error };
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BODY) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export function resolveSessionTarget(body, opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const { byCliId, bySessionId } = readDesktopMetadata(paths.desktopSessionsDir);
  const rawSid = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  const rawCli = typeof body?.cliSessionId === "string" ? body.cliSessionId.trim() : "";

  let matched = null;
  if (rawSid) {
    const m = rawSid.match(LOCAL_ID_RE);
    matched = bySessionId.get(rawSid.toLowerCase()) || (m ? bySessionId.get(m[1].toLowerCase()) : null) || byCliId.get(rawSid.toLowerCase()) || null;
  }
  if (!matched && rawCli && UUID_RE.test(rawCli)) {
    matched = byCliId.get(rawCli.toLowerCase()) || bySessionId.get(rawCli.toLowerCase()) || null;
  }
  if (matched) {
    return {
      sessionId: matched.sessionId,
      cliSessionId: matched.cliSessionId,
      cwd: matched.cwd || (typeof body?.cwd === "string" ? body.cwd.trim() : ""),
      title: matched.title,
    };
  }
  // 兜底在统一列表（含纯 CLI 会话）里查
  const all = listUnifiedSessions(opts);
  const found = all.find((s) =>
    (rawCli && s.cliSessionId.toLowerCase() === rawCli.toLowerCase()) ||
    (rawSid && (s.sessionId?.toLowerCase() === rawSid.toLowerCase() || s.cliSessionId.toLowerCase() === rawSid.toLowerCase())),
  );
  if (found) {
    return {
      sessionId: found.sessionId,
      cliSessionId: found.cliSessionId,
      cwd: found.cwd,
      title: found.title,
    };
  }
  if (rawCli && UUID_RE.test(rawCli) && typeof body?.cwd === "string" && body.cwd.trim()) {
    return { sessionId: rawSid || null, cliSessionId: rawCli, cwd: body.cwd.trim(), title: "" };
  }
  return null;
}

export function handleSessionHandoffRequest(req, res, url, opts = {}) {
  if (!url.pathname.startsWith(SESSION_HANDOFF_PREFIX)) return false;
  if (!isAllowedControlOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return true;
  }
  const sub = url.pathname.slice(SESSION_HANDOFF_PREFIX.length);

  if (req.method === "GET" && sub === "api/sessions") {
    try {
      const sessions = listUnifiedSessions(opts);
      sendJson(res, 200, { ok: true, sessions });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message, sessions: [] });
    }
    return true;
  }

  if (req.method === "POST" && sub === "api/sync-now") {
    const engine = opts.syncEngine || createLiveSyncEngine(opts);
    const run = typeof engine.syncOnceAsync === "function" ? engine.syncOnceAsync() : Promise.resolve(engine.syncOnce());
    run
      .then((result) => {
        if (!res.headersSent && !res.destroyed) sendJson(res, 200, { ok: true, ...result });
      })
      .catch((err) => {
        if (!res.headersSent && !res.destroyed) sendJson(res, 500, { ok: false, error: err?.message || "sync failed" });
      });
    return true;
  }

  if (req.method === "POST" && sub === "api/resume-in-terminal") {
    (async () => {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
      const target = resolveSessionTarget(body, opts);
      if (!target || !UUID_RE.test(target.cliSessionId) || !target.cwd) {
        return sendJson(res, 404, { ok: false, error: "未找到对应的 Claude Code 会话记录（请先发送至少一条消息）" });
      }
      const command = buildResumeCommand(target.cwd, target.cliSessionId, {
        model: typeof body.model === "string" ? body.model.trim() : null,
      });
      let releasedPid = null;
      if (body.releaseIdle !== false) {
        const releaseRes = await releaseDesktopSessionProcess(target.cliSessionId, {
          ...opts,
          force: body.force === true,
        });
        if (!releaseRes.ok) {
          return sendJson(res, releaseRes.busy ? 409 : 500, {
            ok: false,
            busy: Boolean(releaseRes.busy),
            pid: releaseRes.pid ?? null,
            status: releaseRes.status ?? null,
            error: releaseRes.error,
            command,
          });
        }
        releasedPid = releaseRes.releasedPid;
      }

      let terminalLaunched = false;
      let terminalApp = null;
      let launchError = null;
      if (body.openTerminal !== false) {
        const launchRes = await launchTerminalWithCommand(command, {
          ...opts,
          terminalApp: typeof body.terminalApp === "string" ? body.terminalApp : null,
        });
        terminalLaunched = launchRes.ok;
        terminalApp = launchRes.terminalApp ?? null;
        if (!launchRes.ok) launchError = launchRes.error ?? null;
      }

      return sendJson(res, 200, {
        ok: true,
        sessionId: target.sessionId,
        cliSessionId: target.cliSessionId,
        cwd: target.cwd,
        title: target.title,
        releasedPid,
        terminalLaunched,
        terminalApp,
        launchError,
        command,
      });
    })().catch((err) => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { ok: false, error: err?.message || "resume in terminal failed" });
      }
    });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
  return true;
}
