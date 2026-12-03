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
const LIVE_SYNC_INTERVAL_MS = 8_000;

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

export function summarizeTranscript(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let cwd = "";
  let customTitle = null;
  let aiTitle = null;
  let firstPrompt = null;
  let model = null;
  let permissionMode = null;
  let createdMs = null;
  let hasAssistant = false;
  let entrypoint = null;
  const userEntries = [];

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
    if (!entrypoint && typeof obj.entrypoint === "string") entrypoint = obj.entrypoint;
    if (isUser) {
      if (obj.isSidechain === true || obj.isMeta === true) continue;
      if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) cwd = obj.cwd.trim();
      const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : Number(obj.timestamp);
      if (createdMs === null && Number.isFinite(ts) && ts > 0) createdMs = Math.round(ts);
      if (typeof obj.permissionMode === "string") permissionMode = obj.permissionMode;
      const prompt = extractPromptText(obj.message?.content);
      if (prompt) {
        if (!firstPrompt) firstPrompt = prompt;
        if (Number.isFinite(ts) && ts > 0) {
          userEntries.push({
            display: prompt,
            timestamp: Math.round(ts),
            project: (typeof obj.cwd === "string" && obj.cwd.trim()) || cwd,
          });
        }
      }
    } else if (isAssistant) {
      hasAssistant = true;
      const m = obj.message?.model;
      if (typeof m === "string" && m && !m.startsWith("<")) model = m;
    } else if (isCustomTitle && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
    } else if (isAiTitle && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      aiTitle = obj.aiTitle.trim();
    }
  }

  if (!hasAssistant || !cwd || !firstPrompt) return null;
  const title = (customTitle || aiTitle || firstPrompt).trim().slice(0, 120) || "命令行会话";
  return {
    cwd,
    title,
    customTitle,
    aiTitle,
    firstPrompt,
    model,
    permissionMode,
    createdMs: createdMs ?? Math.round(stat.mtimeMs),
    modifiedMs: Math.round(stat.mtimeMs),
    entrypoint,
    userEntries,
  };
}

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
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : `local_${localMatch[1]}`;
      const cliSessionId = typeof raw.cliSessionId === "string" ? raw.cliSessionId : localMatch[1];
      const rec = {
        filePath,
        sessionId,
        cliSessionId,
        cwd: typeof raw.cwd === "string" ? raw.cwd : (typeof raw.originCwd === "string" ? raw.originCwd : ""),
        title: typeof raw.title === "string" ? raw.title : "",
        model: typeof raw.model === "string" ? raw.model : null,
        lastActivityAt: Number(raw.lastActivityAt) || Math.round(fs.statSync(filePath).mtimeMs),
        isArchived: raw.isArchived === true,
        raw,
      };
      bySessionId.set(sessionId.toLowerCase(), rec);
      bySessionId.set(localMatch[1].toLowerCase(), rec);
      if (UUID_RE.test(cliSessionId)) {
        byCliId.set(cliSessionId.toLowerCase(), rec);
      }
      if (Array.isArray(raw.priorCliSessionIds)) {
        for (const prior of raw.priorCliSessionIds) {
          if (typeof prior === "string" && UUID_RE.test(prior)) {
            byCliId.set(prior.toLowerCase(), rec);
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
      const summary = summarizeTranscript(filePath);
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
 * 增量同步器状态：缓存已读 `history.jsonl` 字节偏移与各 transcript 的上次处理 mtime，
 * 无新写入时每轮耗费 < 1ms。
 */
export function createLiveSyncEngine(opts = {}) {
  const paths = resolveHandoffPaths(opts);
  const seenHistoryKeys = new Set();
  let cliHistoryOffset = 0;
  let desktopHistoryOffset = 0;
  const processedTranscripts = new Map(); // filePath -> mtimeMs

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
    const fd = fs.openSync(paths.cliHistoryPath, "r");
    try {
      const buf = Buffer.alloc(stat.size - cliHistoryOffset);
      fs.readSync(fd, buf, 0, buf.length, cliHistoryOffset);
      cliHistoryOffset = stat.size;
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj?.sessionId && obj?.timestamp) {
            seenHistoryKeys.add(`${String(obj.sessionId).toLowerCase()}:${obj.timestamp}`);
          }
        } catch {}
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  function appendHistoryEntries(entries) {
    if (!entries.length) return 0;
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
      cliHistoryOffset += payload.length;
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
      return 0;
    }
    if (stat.size <= desktopHistoryOffset) return 0;
    const fd = fs.openSync(paths.desktopHistoryPath, "r");
    let raw = "";
    try {
      const buf = Buffer.alloc(stat.size - desktopHistoryOffset);
      fs.readSync(fd, buf, 0, buf.length, desktopHistoryOffset);
      desktopHistoryOffset = stat.size;
      raw = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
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

  function syncOnce() {
    ingestExistingCliHistory();
    let historyAdded = syncDesktopHistoryFile();
    let cliImported = 0;
    let desktopUpdated = 0;

    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(paths.projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return { historyAdded, cliImported, desktopUpdated };
    }

    const { byCliId: desktopByCli, tombstones } = readDesktopMetadata(paths.desktopSessionsDir);
    const liveByCli = readLiveSessions(paths.liveSessionsDir, opts);
    const nowMs = Date.now();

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
        const prevMtime = processedTranscripts.get(filePath);
        if (prevMtime === stat.mtimeMs) continue;
        processedTranscripts.set(filePath, stat.mtimeMs);

        const summary = summarizeTranscript(filePath);
        if (!summary) continue;

        // 1. Desktop 产生的对话记录同步进 ~/.claude/history.jsonl
        if (summary.entrypoint === "claude-desktop" && summary.userEntries.length) {
          historyAdded += appendHistoryEntries(
            summary.userEntries.map((u) => ({
              display: u.display,
              timestamp: u.timestamp,
              project: u.project,
              sessionId: id,
            })),
          );
        }

        // 2. CLI 新建或推进的未占用会话，热同步到 Desktop 的 claude-code-sessions/
        const live = liveByCli.get(cliKey);
        const heldByDesktop = live && live.entrypoint === "claude-desktop";
        if (heldByDesktop) continue;

        const existing = desktopByCli.get(cliKey);
        if (!existing) {
          const target = path.join(paths.desktopSessionsDir, `local_${id}.json`);
          if (!fs.existsSync(target)) {
            atomicWriteJson(target, buildDesktopSessionRecord(id, summary, nowMs));
            cliImported += 1;
          }
        } else if (summary.modifiedMs > existing.lastActivityAt + 2_000) {
          const updated = {
            ...existing.raw,
            lastActivityAt: summary.modifiedMs,
            ...(summary.customTitle ? { title: summary.customTitle } : {}),
          };
          atomicWriteJson(existing.filePath, updated);
          desktopUpdated += 1;
        }
      }
    }

    return { historyAdded, cliImported, desktopUpdated };
  }

  return { syncOnce };
}

export function startLiveSessionSync(opts = {}) {
  const engine = createLiveSyncEngine(opts);
  let timer = null;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    try {
      engine.syncOnce();
    } catch {}
  };
  const initial = setTimeout(() => {
    run();
    if (!stopped) {
      timer = setInterval(run, opts.intervalMs || LIVE_SYNC_INTERVAL_MS);
      timer.unref?.();
    }
  }, opts.initialDelayMs ?? 3_000);
  initial.unref?.();
  return {
    syncOnce: () => engine.syncOnce(),
    stop() {
      stopped = true;
      clearTimeout(initial);
      if (timer) clearInterval(timer);
      timer = null;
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
    const script = [
      'tell application "iTerm"',
      "  activate",
      "  if (count of windows) = 0 then",
      `    create window with default profile command "${escaped}"`,
      "  else",
      "    tell current window",
      `      create tab with default profile command "${escaped}"`,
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
    const body = `#!/bin/zsh\nrm -f ${shellQuote(scriptFile)}\n${command}\n`;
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
    try {
      const result = opts.syncEngine ? opts.syncEngine.syncOnce() : createLiveSyncEngine(opts).syncOnce();
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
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
    })();
    return true;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
  return true;
}
