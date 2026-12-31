/**
 * 本地 1P Code Projects（Hearth）完整运行时引擎（Phase 1 + Phase 2）。
 *
 * 在不改动 Claude.app app.asar 签名的前提下，于 1P 本地代理侧完整承接官方 Code Projects
 * 协议（/v1/code/channels/*、/v1/code/sessions/*、/v1/code/memory/channel/*、/v1/code/triggers*、
 * /v1/filestore/fs/* 与实时 SSE 流），并通过本机 Claude Code CLI + 内置 hearthbot MCP Server
 * 驱动项目总控协调器（Coordinator）与并行本地工作线程（Threads，支持 git worktree 隔离）、
 * 项目共享 Auto-Memory、项目文件、交互式决策卡片、工具权限审批卡片与定时 Routine。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const HEARTHBOT_MCP_SCRIPT = path.join(here, "hearthbot-mcp.mjs");
// Claude Code CLI 2.1.358+ 把 "hearthbot" 列为保留 MCP 服务名并拒绝加载，必须使用非保留名。
const PROJECT_MCP_SERVER_NAME = "claudemom_projects";

const MAX_SYSTEM_PROMPT_BYTES = 32_768;
const MAX_MEMORY_FILE_BYTES = 1024 * 1024;
const MAX_MEMORY_FILES = 100;
const MAX_PROJECT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_FILES_COUNT = 2000;
const MAX_MESSAGES_PER_SCOPE = 500;
const PARTIAL_REPLY_THROTTLE_MS = 120;
const SSE_KEEPALIVE_MS = 15_000;
const PERMISSION_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const ROUTINE_POLL_MS = 30_000;
const LOCAL_REPO_CACHE_TTL_MS = 30_000;
const DEFAULT_LOCAL_ENV_ID = "env_this_computer";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAN_HEX_RE = /^chan_([0-9a-f]{32})$/i;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_22_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/;
const CHAN_B58_RE = /^chan_01([1-9A-HJ-NP-Za-km-z]{22})$/;
const PREFIXED_B58_RE = /^[a-z]+(?:_[a-z0-9]+)*_01([1-9A-HJ-NP-Za-km-z]{22})$/;
const MAX_U128 = (1n << 128n) - 1n;

export function encodeBase58Uuid(uuid) {
  const raw = String(uuid || "").trim();
  if (!UUID_RE.test(raw)) return null;
  let n = BigInt(`0x${raw.replaceAll("-", "")}`);
  let out = "";
  for (let i = 0; i < 22; i += 1) {
    out = BASE58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}

export function decodeBase58Uuid(b58) {
  const raw = String(b58 || "").trim();
  if (!BASE58_22_RE.test(raw)) return null;
  let n = 0n;
  for (const ch of raw) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    n = n * 58n + BigInt(idx);
  }
  if (n > MAX_U128) return null;
  const h = n.toString(16).padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function decodePrefixedBase58Uuid(rawId) {
  const m = PREFIXED_B58_RE.exec(String(rawId || "").trim());
  return m ? decodeBase58Uuid(m[1]) : null;
}
const SAFE_PERMISSION_MODES = new Set(["auto", "acceptEdits", "manual", "bypassPermissions", "dontAsk", "plan"]);
const READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "TodoRead", "TodoWrite", "ListMcpResources", "ReadMcpResource"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const MIME_BY_EXT = new Map([
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".ts", "text/typescript; charset=utf-8"],
  [".tsx", "text/tsx; charset=utf-8"],
  [".jsx", "text/jsx; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".pdf", "application/pdf"],
  [".yaml", "text/yaml; charset=utf-8"],
  [".yml", "text/yaml; charset=utf-8"],
  [".toml", "text/plain; charset=utf-8"],
  [".rs", "text/plain; charset=utf-8"],
  [".py", "text/plain; charset=utf-8"],
  [".sh", "text/plain; charset=utf-8"],
]);

const nowIso = () => new Date().toISOString();
const isRecord = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

/**
 * 官方 Anthropic 规范频道 ID：`chan_01<22位Base58 UUID>`（后缀长度严格为 24），
 * 满足官方前端 `shared-3` `bz("file", uuid, chanId)` 的 24 位校验与 `shared-0` `M_()` 解码，
 * 同时无缝兼容旧版 `chan_<32hex>` 输入。
 */
export function channelIdForUuid(uuid) {
  const raw = String(uuid || "").trim();
  if (!raw) return "";
  if (CHAN_B58_RE.test(raw)) return raw;
  const hexMatch = CHAN_HEX_RE.exec(raw);
  if (hexMatch) {
    const h = hexMatch[1].toLowerCase();
    const asUuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    const encoded = encodeBase58Uuid(asUuid);
    if (encoded) return `chan_01${encoded}`;
  }
  if (UUID_RE.test(raw)) {
    const encoded = encodeBase58Uuid(raw);
    if (encoded) return `chan_01${encoded}`;
  }
  return raw.startsWith("chan_") ? raw : `chan_${raw}`;
}

export function uuidFromChannelId(rawId) {
  const raw = String(rawId || "").trim();
  const b58Match = CHAN_B58_RE.exec(raw);
  if (b58Match) {
    const decoded = decodeBase58Uuid(b58Match[1]);
    if (decoded) return decoded;
  }
  const m = CHAN_HEX_RE.exec(raw);
  if (!m) return raw;
  const h = m[1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function resolveProjectByKey(projects, rawId) {
  if (!rawId || !projects) return null;
  const direct = projects.get(rawId);
  if (direct) return direct;
  const asUuid = uuidFromChannelId(rawId);
  if (asUuid !== rawId) {
    const byUuid = projects.get(asUuid);
    if (byUuid) return byUuid;
  }
  const asChan = channelIdForUuid(rawId);
  if (asChan !== rawId) {
    const byChan = projects.get(asChan);
    if (byChan) return byChan;
  }
  return null;
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(16).toString("hex")}`;
}

/**
 * 官方前端 shared-0-CZC98JTC.js `AT(msgId, chanId)` 强制校验 `msgId.slice(4).startsWith(chanId.slice(4))`，
 * 即频道消息与讨论串根 ID 必须以 `cmsg_<channelSuffix>` 为前缀，否则 `openableThreadId()` 返回 null，
 * 导致点击讨论串卡片或打开 `?thread=...` 无法进入子线程详情页。
 */
export function makeMessageId(channelOrUuid) {
  const chanId = channelIdForUuid(channelOrUuid);
  if (!chanId.startsWith("chan_") || chanId.length <= 5) return makeId("cmsg");
  return `cmsg_${chanId.slice(5)}_${crypto.randomBytes(6).toString("hex")}`;
}

function isChannelScopedMessageId(id, chanId) {
  if (typeof id !== "string" || !id.startsWith("cmsg_")) return false;
  if (typeof chanId !== "string" || !chanId.startsWith("chan_")) return false;
  return id.slice(4).startsWith(chanId.slice(4));
}

function memoryIdForPath(relPath) {
  return `mem_${crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 24)}`;
}

function sanitizeRelativePath(raw, { allowEmpty = false } = {}) {
  const text = String(raw ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!text) return allowEmpty ? "" : null;
  if (text.includes("\0") || text.length > 512) return null;
  const parts = text.split("/");
  const clean = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  if (!clean.length) return allowEmpty ? "" : null;
  return clean.join("/");
}

function mimeForPath(filePath) {
  return MIME_BY_EXT.get(path.extname(filePath).toLowerCase()) || "application/octet-stream";
}

function isTextMime(mime) {
  return /^text\/|json|javascript|typescript|xml|svg|yaml/i.test(mime);
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function compareSemverParts(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 查找本机可用的 Claude Code CLI（优先显式环境变量，其次桌面端内置最新版，再退回 ~/.local/bin 与 PATH）。 */
export function resolveClaudeCliPath(overridePath = process.env.CLAUDE_LOCAL_CODE_CLI) {
  if (overridePath && fs.existsSync(overridePath)) return overridePath;
  const home = os.homedir();
  const desktopCodeDir = path.join(home, "Library", "Application Support", "Claude", "claude-code");
  try {
    if (fs.existsSync(desktopCodeDir)) {
      const versions = fs.readdirSync(desktopCodeDir)
        .filter((name) => /^\d+\.\d+\.\d+/.test(name))
        .sort(compareSemverParts)
        .reverse();
      for (const ver of versions) {
        const candidate = path.join(desktopCodeDir, ver, "claude");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {}
  for (const candidate of [
    path.join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "claude";
}

function matchesCronField(expr, value) {
  const clean = String(expr || "*").trim();
  if (clean === "*") return true;
  for (const part of clean.split(",")) {
    const seg = part.trim();
    if (!seg) continue;
    if (seg.startsWith("*/")) {
      const step = Number.parseInt(seg.slice(2), 10);
      if (Number.isInteger(step) && step > 0 && value % step === 0) return true;
      continue;
    }
    const range = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(seg);
    if (range) {
      const lo = Number.parseInt(range[1], 10);
      const hi = Number.parseInt(range[2], 10);
      const step = range[3] ? Number.parseInt(range[3], 10) : 1;
      if (value >= lo && value <= hi && step > 0 && (value - lo) % step === 0) return true;
      continue;
    }
    if (/^\d+$/.test(seg) && Number.parseInt(seg, 10) === value) return true;
  }
  return false;
}

const CRON_TZ_PREFIX_RE = /^(?:CRON_TZ|TZ)=([A-Za-z][A-Za-z0-9_+/-]{0,63})\s+(.+)$/i;
const WEEKDAY_TO_NUM = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const TZ_FORMATTER_CACHE = new Map();

export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function extractCronTimezone(cronExpr) {
  const raw = String(cronExpr || "").trim();
  const m = CRON_TZ_PREFIX_RE.exec(raw);
  if (!m) return { timezone: null, bare: raw };
  return { timezone: m[1], bare: m[2].trim() };
}

/** 将裸 5 段 Cron 自动补齐 `CRON_TZ=<本地时区>` 前缀，避免前端按 UTC 解析产生 ±8h 偏移。 */
export function normalizeCronExpression(cronExpr, fallbackTz = localTimeZone()) {
  const raw = String(cronExpr || "").trim();
  if (!raw) return "";
  const { timezone, bare } = extractCronTimezone(raw);
  const fields = bare.split(/\s+/);
  if (fields.length !== 5) return raw;
  const tz = (timezone || fallbackTz || "UTC").trim();
  return `CRON_TZ=${tz} ${fields.join(" ")}`;
}

function datePartsInTimeZone(date, timeZone) {
  if (!timeZone) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      dom: date.getDate(),
      month: date.getMonth() + 1,
      dow: date.getDay(),
    };
  }
  let fmt = TZ_FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        month: "numeric",
        day: "numeric",
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
      });
      TZ_FORMATTER_CACHE.set(timeZone, fmt);
    } catch {
      return {
        minute: date.getMinutes(),
        hour: date.getHours(),
        dom: date.getDate(),
        month: date.getMonth() + 1,
        dow: date.getDay(),
      };
    }
  }
  const parts = fmt.formatToParts(date);
  let minute = 0;
  let hour = 0;
  let dom = 1;
  let month = 1;
  let dow = 0;
  for (const p of parts) {
    if (p.type === "minute") minute = Number.parseInt(p.value, 10) || 0;
    else if (p.type === "hour") hour = (Number.parseInt(p.value, 10) || 0) % 24;
    else if (p.type === "day") dom = Number.parseInt(p.value, 10) || 1;
    else if (p.type === "month") month = Number.parseInt(p.value, 10) || 1;
    else if (p.type === "weekday") dow = WEEKDAY_TO_NUM[p.value] ?? 0;
  }
  return { minute, hour, dom, month, dow };
}

/** 时区感知的 5 段 Cron 表达式匹配（支持 `CRON_TZ=` / `TZ=` 前缀与 0/7 周日）。 */
export function cronMatchesDate(cronExpr, date = new Date()) {
  const { timezone, bare } = extractCronTimezone(cronExpr);
  const fields = bare.split(/\s+/);
  if (fields.length !== 5) return false;
  const [min, hour, dom, mon, dow] = fields;
  const parts = datePartsInTimeZone(date, timezone);
  const dowMatch = matchesCronField(dow, parts.dow) || (parts.dow === 0 && matchesCronField(dow, 7));
  return (
    matchesCronField(min, parts.minute) &&
    matchesCronField(hour, parts.hour) &&
    matchesCronField(dom, parts.dom) &&
    matchesCronField(mon, parts.month) &&
    dowMatch
  );
}

/** 计算定时 Routine 下一次触发的 ISO 时间戳（最多向前探测 35 天）。 */
export function computeNextRunAt(trig, fromDate = new Date()) {
  if (!trig || trig.enabled === false) return null;
  if (trig.run_once_at) {
    const ts = Date.parse(trig.run_once_at);
    return Number.isFinite(ts) && ts > fromDate.getTime() ? new Date(ts).toISOString() : null;
  }
  if (!trig.cron_expression) return null;
  const { timezone, bare } = extractCronTimezone(trig.cron_expression);
  const fields = bare.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monF, dowF] = fields;
  const startMs = Math.ceil((fromDate.getTime() + 1000) / 60_000) * 60_000;
  const limitMs = startMs + 35 * 24 * 60 * 60 * 1000;
  let ts = startMs;
  while (ts <= limitMs) {
    const d = new Date(ts);
    const p = datePartsInTimeZone(d, timezone);
    if (!matchesCronField(monF, p.month) || !matchesCronField(domF, p.dom) || !(matchesCronField(dowF, p.dow) || (p.dow === 0 && matchesCronField(dowF, 7)))) {
      // 跳到下一个整小时快速逼近跨日边界（避免逐分钟空扫 50,000 次）
      ts += (60 - p.minute) * 60_000;
      continue;
    }
    if (!matchesCronField(hourF, p.hour)) {
      ts += (60 - p.minute) * 60_000;
      continue;
    }
    if (matchesCronField(minF, p.minute)) {
      return d.toISOString();
    }
    ts += 60_000;
  }
  return null;
}

function parseMultipartUpload(req, raw) {
  const ct = String(req.headers["content-type"] || "");
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ct);
  if (!boundaryMatch) {
    return { params: {}, filename: "upload.bin", data: raw };
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const sep = Buffer.from(`--${boundary}`);
  const headerEnd = Buffer.from("\r\n\r\n");
  let params = {};
  let filename = "upload.bin";
  let fileData = Buffer.alloc(0);
  let pos = raw.indexOf(sep);
  while (pos !== -1) {
    const start = pos + sep.length;
    if (raw.slice(start, start + 2).toString("utf8") === "--") break;
    const next = raw.indexOf(sep, start);
    const partEnd = next === -1 ? raw.length : next;
    let slice = raw.slice(start, partEnd);
    if (slice.slice(0, 2).toString("utf8") === "\r\n") slice = slice.slice(2);
    if (slice.slice(-2).toString("utf8") === "\r\n") slice = slice.slice(0, -2);
    const hEnd = slice.indexOf(headerEnd);
    if (hEnd !== -1) {
      const headersText = slice.slice(0, hEnd).toString("utf8");
      const content = slice.slice(hEnd + 4);
      const nameMatch = /\bname="([^"]+)"/i.exec(headersText);
      const fnMatch = /\bfilename="([^"]*)"/i.exec(headersText);
      if (nameMatch?.[1] === "params") {
        try { params = JSON.parse(content.toString("utf8")); } catch {}
      } else if (fnMatch) {
        try { filename = decodeURIComponent(fnMatch[1] || "upload.bin"); } catch { filename = fnMatch[1] || "upload.bin"; }
        fileData = content;
      } else if (!fileData.length && content.length) {
        fileData = content;
      }
    }
    pos = next;
  }
  return { params, filename, data: fileData };
}

function sanitizeRepoSegment(raw, fallback = "repo") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function parseGitRemoteSlug(remoteUrl) {
  const raw = String(remoteUrl || "").trim();
  if (!raw) return null;
  let pathPart = "";
  const sshScp = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(raw);
  if (sshScp) {
    pathPart = sshScp[1];
  } else {
    try {
      const u = new URL(raw);
      pathPart = u.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  }
  const segs = pathPart
    .replace(/\.git$/i, "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length < 2) return null;
  const repo = sanitizeRepoSegment(segs.at(-1));
  const owner = sanitizeRepoSegment(segs.slice(0, -1).join("-"), "local");
  return { owner, name: repo };
}

function readGitMetadata(dir) {
  try {
    const dotGit = path.join(dir, ".git");
    if (!fs.existsSync(dotGit)) return null;
    let gitDir = dotGit;
    const st = fs.statSync(dotGit);
    if (st.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8");
      const m = /^gitdir:\s*(.+)$/mi.exec(content);
      if (!m) return null;
      gitDir = path.resolve(dir, m[1].trim());
    } else if (!st.isDirectory()) {
      return null;
    }

    let remoteUrl = "";
    const cfgPath = path.join(gitDir, "config");
    if (fs.existsSync(cfgPath)) {
      const cfg = fs.readFileSync(cfgPath, "utf8");
      const originSection = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
      const originUrl = originSection && /^\s*url\s*=\s*(.+)$/m.exec(originSection[1]);
      if (originUrl) {
        remoteUrl = originUrl[1].trim();
      } else {
        const anyUrl = /^\s*url\s*=\s*(.+)$/m.exec(cfg);
        if (anyUrl) remoteUrl = anyUrl[1].trim();
      }
    }

    let branch = "main";
    const headPath = path.join(gitDir, "HEAD");
    if (fs.existsSync(headPath)) {
      const head = fs.readFileSync(headPath, "utf8").trim();
      const refM = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (refM) branch = refM[1].trim();
    }

    const parsed = parseGitRemoteSlug(remoteUrl);
    const owner = parsed?.owner || "local";
    const name = parsed?.name || sanitizeRepoSegment(path.basename(dir), "repo");
    const mtimeIso = new Date(st.mtimeMs).toISOString();
    return { owner, name, branch, mtimeIso, isGit: true };
  } catch {
    return null;
  }
}

function sanitizeFolderName(dir) {
  const base = path.basename(dir);
  const stripped = base.replace(/^\.+/, "");
  const ascii = sanitizeRepoSegment(stripped, "");
  const hasNonAscii = /[^\x00-\x7f]/.test(base);
  const shortHash = crypto.createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 6);
  if (ascii && !hasNonAscii) return ascii;
  if (ascii && hasNonAscii) return `${ascii}-${shortHash}`;
  const parentAscii = sanitizeRepoSegment(path.basename(path.dirname(dir)).replace(/^\.+/, ""), "");
  return parentAscii ? `${parentAscii}-${shortHash}` : `folder-${shortHash}`;
}

function readLocalDirMetadata(dir) {
  try {
    const resolved = path.resolve(dir);
    if (resolved === path.parse(resolved).root) return null;
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) return null;
    return {
      owner: "local",
      name: sanitizeFolderName(resolved),
      branch: "local",
      mtimeIso: new Date(st.mtimeMs).toISOString(),
      isGit: false,
    };
  } catch {
    return null;
  }
}

function expandUserLocalPath(rawQuery) {
  let raw = String(rawQuery || "").trim();
  if (!raw) return null;
  if (/^file:\/\//i.test(raw)) {
    try {
      raw = decodeURIComponent(new URL(raw).pathname);
    } catch {
      return null;
    }
  }
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  if (raw.startsWith("/")) return raw;
  return null;
}

function findLocalDirsForPathQuery(rawQuery, excludedPrefix) {
  const expanded = expandUserLocalPath(rawQuery);
  if (!expanded) return [];
  const trailingSlash = expanded.length > 1 && expanded.endsWith("/");
  const resolved = path.resolve(expanded);
  const rootPath = path.parse(resolved).root;
  const out = [];
  const seen = new Set();

  const tryPush = (dir) => {
    const p = path.resolve(dir);
    if (p === rootPath || seen.has(p)) return;
    if (excludedPrefix && p.startsWith(excludedPrefix)) return;
    try {
      if (!fs.statSync(p).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(p);
    out.push(p);
  };

  let isExactDir = false;
  try {
    isExactDir = fs.statSync(resolved).isDirectory();
  } catch {}
  if (isExactDir) tryPush(resolved);

  // 列出匹配的子目录（支持 `~/Desktop/` 浏览子目录或 `~/Desk` 前缀补全）
  const parentDir = trailingSlash && isExactDir ? resolved : path.dirname(resolved);
  const namePrefix = trailingSlash && isExactDir ? "" : path.basename(resolved).toLowerCase();
  const includeHidden = namePrefix.startsWith(".");
  try {
    if (fs.statSync(parentDir).isDirectory()) {
      const children = [];
      for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!includeHidden && entry.name.startsWith(".")) continue;
        const lower = entry.name.toLowerCase();
        if (namePrefix && !lower.includes(namePrefix)) continue;
        const full = path.join(parentDir, entry.name);
        if (excludedPrefix && path.resolve(full).startsWith(excludedPrefix)) continue;
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        children.push({ full, starts: namePrefix ? lower.startsWith(namePrefix) : true, mtimeMs });
      }
      children.sort((a, b) => Number(b.starts) - Number(a.starts) || b.mtimeMs - a.mtimeMs || a.full.localeCompare(b.full));
      for (const child of children.slice(0, 20)) tryPush(child.full);
    }
  } catch {}

  return out;
}

function stableRepoNumericId(fullName) {
  const hash = crypto.createHash("sha256").update(fullName.toLowerCase()).digest();
  return (hash.readUInt32BE(0) & 0x7fffffff) || 1;
}

function normalizeSourceRepoUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  return raw.replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
}

function summarizePreview(text) {
  const line = String(text || "")
    .split("\n")
    .map((s) => s.trim())
    .find(Boolean) || "";
  return line
    .replace(/!?\[([^\][]*)\]\([^()\s]*\)/g, "$1")
    .replace(/^[#>\s*`-]+|\*\*|`/g, "")
    .trim()
    .slice(0, 180);
}

/**
 * 创建 1P 本地 Code Projects（Hearth）服务实例。
 */
export function createCodeProjectsService({
  projects,
  deleteProject,
  account,
  changed,
  runtime,
  getListeningPort,
  getArtifactService = null,
  readSessionUpload = null,
  installedPlugins = null,
  conversations = null,
  stateDir,
  codeConfigDir = "",
  claudeJsonPath = path.join(os.homedir(), ".claude.json"),
  localReposProvider = null,
  pullRequestsProvider = null,
  localSessionsProvider = null,
  json,
  readBody,
  decodeJsonBody,
  log = () => {},
  cliPath = undefined,
}) {
  const rootDir = path.join(stateDir, "code-projects");
  const defaultsFile = path.join(rootDir, "defaults.json");
  const triggersFile = path.join(rootDir, "triggers.json");
  const environmentsFile = path.join(rootDir, "environments.json");
  const ipcToken = crypto.randomBytes(24).toString("hex");
  const tempMcpFiles = new Set();

  // 内存态缓存与实时连接管理
  const projectStates = new Map(); // projectUuid -> state
  const sseClients = new Set(); // { res, channelId, threadId, keepalive }
  const activeRuns = new Map(); // sessionId -> { proc, aborted, startedAt, tools: Map, partialText, lastPartialAt }
  const turnQueues = new Map(); // sessionId -> Promise chain
  const pendingPermissions = new Map(); // requestId -> { request_id, session_id, channel_id, thread_root_id, tool_name, input, description, resolve, timer }
  const sessionAlwaysAllow = new Map(); // sessionId -> Set<toolName>
  const sessionEventLogs = new Map(); // sessionId -> Array<{ event_id, event_type, source, created_at, payload, sequence_num }>
  const dynamicLocalDirs = new Set(); // 搜索框直接输入的本机目录路径，确保选中绑定前可映射
  const pullRequestsCache = new Map(); // repoDir -> { at, items }
  let localReposCache = null; // { at, repos, urlToPath, pathToRepo, pathByFullName }

  let modelDefaults = readJsonSafe(defaultsFile, {
    channel_session_model: null,
    default_model: null,
    default_effort_level: null,
  });
  let triggers = Array.isArray(readJsonSafe(triggersFile, [])) ? readJsonSafe(triggersFile, []) : [];
  let customEnvironments = Array.isArray(readJsonSafe(environmentsFile, [])) ? readJsonSafe(environmentsFile, []) : [];
  let closed = false;

  const projectDir = (uuid) => path.join(rootDir, uuid);
  const projectStateFile = (uuid) => path.join(projectDir(uuid), "state.json");
  const projectMemoryDir = (uuid, scope = "shared") =>
    path.join(projectDir(uuid), scope === "member" ? "member-memory" : "memory");
  const projectFilesDir = (uuid) => path.join(projectDir(uuid), "files");
  const projectStagedDir = (uuid) => path.join(projectDir(uuid), "staged");
  const projectAttachmentsDir = (uuid) => path.join(projectDir(uuid), "attachments");
  const projectFallbackArtifactsDir = (uuid) => path.join(projectDir(uuid), "artifacts");
  const projectWorktreesDir = (uuid) => path.join(projectDir(uuid), "worktrees");

  function saveDefaults() {
    if (closed) return;
    atomicWriteJson(defaultsFile, modelDefaults);
  }

  function saveTriggers() {
    if (closed) return;
    atomicWriteJson(triggersFile, triggers);
  }

  function saveEnvironments() {
    if (closed) return;
    atomicWriteJson(environmentsFile, customEnvironments);
  }

  function builtInLocalEnvironment() {
    return {
      id: DEFAULT_LOCAL_ENV_ID,
      environment_id: DEFAULT_LOCAL_ENV_ID,
      name: runtime?.localization === false ? "This computer (Local Claude Code)" : "本机 Claude Code (This computer)",
      kind: "byoc",
      state: "active",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      config: {},
    };
  }

  function listLocalEnvironments({ includeArchived = false } = {}) {
    const builtIn = builtInLocalEnvironment();
    const list = [
      builtIn,
      ...customEnvironments
        .filter((e) => e && e.environment_id && e.environment_id !== DEFAULT_LOCAL_ENV_ID)
        .filter((e) => includeArchived || e.state !== "archived"),
    ];
    return list;
  }

  /** 自动发现本机已通过 Claude Code 使用过的 Git 仓库与普通本地文件夹，并映射 canonical URL ↔ 本机目录。 */
  function discoverLocalRepos({ force = false } = {}) {
    if (!force && localReposCache && Date.now() - localReposCache.at < LOCAL_REPO_CACHE_TTL_MS) {
      return localReposCache;
    }
    const repos = [];
    const urlToPath = new Map();
    const pathToRepo = new Map();
    const pathByFullName = new Map();
    const seenSlugs = new Set();

    const addEntry = ({ dir, owner, name, branch = "main", mtimeIso = nowIso() }) => {
      if (!dir) return;
      const resolvedDir = path.resolve(dir);
      if (pathToRepo.has(resolvedDir)) return;
      const cleanOwner = sanitizeRepoSegment(owner, "local");
      let cleanName = sanitizeRepoSegment(name, sanitizeRepoSegment(path.basename(resolvedDir), "repo"));
      let fullName = `${cleanOwner}/${cleanName}`;
      if (seenSlugs.has(fullName.toLowerCase())) {
        const parentHint = sanitizeRepoSegment(path.basename(path.dirname(resolvedDir)).replace(/^\.+/, ""), "");
        const altName = parentHint ? `${cleanName}-${parentHint}` : `${cleanName}-${seenSlugs.size + 1}`;
        fullName = `${cleanOwner}/${altName}`;
        if (seenSlugs.has(fullName.toLowerCase())) {
          const shortHash = crypto.createHash("sha256").update(resolvedDir).digest("hex").slice(0, 6);
          cleanName = `${cleanName}-${shortHash}`;
          fullName = `${cleanOwner}/${cleanName}`;
          if (seenSlugs.has(fullName.toLowerCase())) return;
        } else {
          cleanName = altName;
        }
      }
      seenSlugs.add(fullName.toLowerCase());
      const htmlUrl = `https://github.com/${cleanOwner}/${cleanName}`;
      const repoObj = {
        id: stableRepoNumericId(fullName),
        name: cleanName,
        full_name: fullName,
        owner: { login: cleanOwner },
        default_branch: branch || "main",
        private: true,
        visibility: "private",
        archived: false,
        disabled: false,
        html_url: htmlUrl,
        clone_url: `${htmlUrl}.git`,
        url: htmlUrl,
        permissions: { admin: true, push: true, pull: true },
        status: { app_installed: true },
        pushed_at: mtimeIso,
        updated_at: mtimeIso,
      };
      repos.push(repoObj);
      urlToPath.set(normalizeSourceRepoUrl(htmlUrl), resolvedDir);
      urlToPath.set(fullName.toLowerCase(), resolvedDir);
      pathToRepo.set(resolvedDir, repoObj);
      pathByFullName.set(fullName.toLowerCase(), resolvedDir);
    };

    if (typeof localReposProvider === "function") {
      for (const item of localReposProvider() || []) {
        if (item && typeof item === "object") addEntry(item);
      }
    } else {
      const candidateDirs = new Set();
      const claudeJson = readJsonSafe(claudeJsonPath, null);
      if (isRecord(claudeJson?.projects)) {
        for (const dir of Object.keys(claudeJson.projects)) {
          if (typeof dir === "string" && dir.trim()) candidateDirs.add(dir.trim());
        }
      }
      // 纳入当前已绑定到项目工作区及持久化映射表中的目录，确保重启后依然可见
      for (const proj of projects.values()) {
        const st = projectStates.get(proj.uuid);
        if (st?.config?.workspace_dir) candidateDirs.add(st.config.workspace_dir);
        if (isRecord(st?.config?.source_dir_map)) {
          for (const mapped of Object.values(st.config.source_dir_map)) {
            if (typeof mapped === "string" && mapped.trim()) candidateDirs.add(mapped.trim());
          }
        }
      }
      for (const dir of dynamicLocalDirs) {
        if (typeof dir === "string" && dir.trim()) candidateDirs.add(dir.trim());
      }

      const managedWorktreesPrefix = path.resolve(rootDir) + path.sep;
      const gitEntries = [];
      const plainEntries = [];
      const seenResolved = new Set();
      for (const dir of candidateDirs) {
        const resolved = path.resolve(dir);
        if (seenResolved.has(resolved) || resolved.startsWith(managedWorktreesPrefix)) continue;
        seenResolved.add(resolved);
        const gitMeta = readGitMetadata(resolved);
        if (gitMeta) {
          gitEntries.push({ dir: resolved, ...gitMeta });
        } else {
          const dirMeta = readLocalDirMetadata(resolved);
          if (dirMeta) plainEntries.push({ dir: resolved, ...dirMeta });
        }
      }
      // 先注册 Git 仓库再注册普通本地目录，避免同名普通目录抢占 Git 仓库的简洁 slug
      for (const item of gitEntries) addEntry(item);
      for (const item of plainEntries) addEntry(item);
    }

    repos.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || a.full_name.localeCompare(b.full_name));
    localReposCache = { at: Date.now(), repos, urlToPath, pathToRepo, pathByFullName };
    return localReposCache;
  }

  function resolveLocalWorkspacesForSourceUrls(sourceUrls, fallbackDirMap = null) {
    const dirs = [];
    const dirMap = {};
    const seenDirs = new Set();
    if (!Array.isArray(sourceUrls) || !sourceUrls.length) {
      return { primary: "", dirs, dirMap };
    }
    const { urlToPath } = discoverLocalRepos();
    for (const raw of sourceUrls) {
      const norm = normalizeSourceRepoUrl(raw);
      if (!norm) continue;
      let matched = urlToPath.get(norm);
      if (!matched) {
        const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)$/.exec(norm);
        if (m) matched = urlToPath.get(m[1]);
      }
      if (!matched && isRecord(fallbackDirMap) && typeof fallbackDirMap[norm] === "string") {
        matched = fallbackDirMap[norm];
      }
      if (matched && fs.existsSync(matched)) {
        const resolved = path.resolve(matched);
        dirMap[norm] = resolved;
        if (!seenDirs.has(resolved)) {
          seenDirs.add(resolved);
          dirs.push(resolved);
        }
      }
    }
    return { primary: dirs[0] || "", dirs, dirMap };
  }

  function syncProjectWorkspaceFromSources(state, { explicitWorkspaceDir = null } = {}) {
    const { primary, dirMap } = resolveLocalWorkspacesForSourceUrls(
      state.config.default_source_urls,
      state.config.source_dir_map,
    );
    state.config.source_dir_map = dirMap;
    if (explicitWorkspaceDir !== null) {
      state.config.workspace_dir = explicitWorkspaceDir;
    } else if (primary) {
      state.config.workspace_dir = primary;
    } else if (!state.config.default_source_urls.length) {
      state.config.workspace_dir = "";
    }
  }

  function collectProjectWorkspaces(state) {
    const seen = new Set();
    const out = [];
    const pushDir = (dir) => {
      if (typeof dir !== "string" || !dir.trim()) return;
      const resolved = path.resolve(dir.trim());
      if (seen.has(resolved) || !fs.existsSync(resolved)) return;
      seen.add(resolved);
      out.push(resolved);
    };
    pushDir(state.config.workspace_dir);
    const { dirs } = resolveLocalWorkspacesForSourceUrls(
      state.config.default_source_urls,
      state.config.source_dir_map,
    );
    for (const d of dirs) pushDir(d);
    return out;
  }

  function migrateLegacyMessageIds(project, state) {
    const chanId = channelIdForUuid(project.uuid);
    if (!chanId.startsWith("chan_") || chanId.length <= 5) return false;
    const chanSuffix = chanId.slice(5);
    const remap = new Map();
    const mapId = (oldId) => {
      if (typeof oldId !== "string" || !oldId.startsWith("cmsg_")) return oldId;
      if (isChannelScopedMessageId(oldId, chanId)) return oldId;
      let next = remap.get(oldId);
      if (!next) {
        const suffix = crypto.createHash("sha256").update(oldId).digest("hex").slice(0, 12);
        next = `cmsg_${chanSuffix}_${suffix}`;
        remap.set(oldId, next);
      }
      return next;
    };

    const nextWelcome = mapId(state.welcomeId);
    if (nextWelcome !== state.welcomeId) state.welcomeId = nextWelcome;

    const remapMessage = (m) => {
      if (!isRecord(m)) return;
      if (typeof m.id === "string") m.id = mapId(m.id);
      if (typeof m.thread_root_id === "string") m.thread_root_id = mapId(m.thread_root_id);
      if (m.server_notice && typeof m.body === "string" && m.body.includes("cmsg_")) {
        try {
          const parsed = JSON.parse(m.body);
          let touched = false;
          if (typeof parsed.thread_root_id === "string") {
            const mapped = mapId(parsed.thread_root_id);
            if (mapped !== parsed.thread_root_id) { parsed.thread_root_id = mapped; touched = true; }
          }
          if (typeof parsed.decision_id === "string") {
            const mapped = mapId(parsed.decision_id);
            if (mapped !== parsed.decision_id) { parsed.decision_id = mapped; touched = true; }
          }
          if (touched) m.body = JSON.stringify(parsed);
        } catch {}
      }
    };

    for (const m of state.messages) remapMessage(m);
    const nextThreads = {};
    for (const [tid, thread] of Object.entries(state.threads || {})) {
      const mappedTid = mapId(thread?.id || tid);
      thread.id = mappedTid;
      for (const m of thread.messages || []) remapMessage(m);
      nextThreads[mappedTid] = thread;
    }
    state.threads = nextThreads;

    const nextDecisions = {};
    for (const [did, dec] of Object.entries(state.decisions || {})) {
      const mappedDid = mapId(dec?.id || did);
      dec.id = mappedDid;
      if (typeof dec.thread_root_id === "string") dec.thread_root_id = mapId(dec.thread_root_id);
      nextDecisions[mappedDid] = dec;
    }
    state.decisions = nextDecisions;

    if (isRecord(state.readState?.threads)) {
      const nextReadThreads = {};
      for (const [tid, val] of Object.entries(state.readState.threads)) {
        nextReadThreads[mapId(tid)] = val;
      }
      state.readState.threads = nextReadThreads;
    }
    for (const sec of state.homeSections || []) {
      if (Array.isArray(sec.thread_ids)) sec.thread_ids = sec.thread_ids.map(mapId);
    }
    for (const att of Object.values(state.attachments || {})) {
      if (typeof att.message_id === "string") att.message_id = mapId(att.message_id);
      if (typeof att.thread_root_id === "string") att.thread_root_id = mapId(att.thread_root_id);
    }
    for (const art of state.projectArtifacts || []) {
      if (Array.isArray(art.thread_ids)) art.thread_ids = art.thread_ids.map(mapId);
    }
    for (const imp of Object.values(state.importedSources || {})) {
      if (typeof imp.thread_root_id === "string") imp.thread_root_id = mapId(imp.thread_root_id);
    }
    return remap.size > 0;
  }

  function ensureProjectState(project) {
    let state = projectStates.get(project.uuid);
    if (state) return state;
    const disk = readJsonSafe(projectStateFile(project.uuid), null);
    const chanId = channelIdForUuid(project.uuid);
    const coordinatorSessionId = disk?.coordinatorSessionId || makeId("cse");
    const createdAt = project.created_at || nowIso();
    const welcomeId = disk?.welcomeId || makeMessageId(chanId);
    state = {
      uuid: project.uuid,
      coordinatorSessionId,
      coordinatorCliSessionId: disk?.coordinatorCliSessionId || null,
      welcomeId,
      config: {
        system_prompt_addendum: typeof disk?.config?.system_prompt_addendum === "string"
          ? disk.config.system_prompt_addendum
          : (project.prompt_template || ""),
        channel_session_model: disk?.config?.channel_session_model ?? null,
        channel_session_effort_level: disk?.config?.channel_session_effort_level ?? null,
        default_model: disk?.config?.default_model ?? null,
        default_effort_level: disk?.config?.default_effort_level ?? null,
        default_environment_id: disk?.config?.default_environment_id !== undefined
          ? disk.config.default_environment_id
          : DEFAULT_LOCAL_ENV_ID,
        default_source_urls: Array.isArray(disk?.config?.default_source_urls)
          ? disk.config.default_source_urls.filter((u) => typeof u === "string" && u.trim())
          : [],
        memory_sensitive_filter: Boolean(disk?.config?.memory_sensitive_filter),
        use_account_memory: disk?.config?.use_account_memory !== false,
        limit_auto_continue: Boolean(disk?.config?.limit_auto_continue),
        allow_worker_chrome: Boolean(disk?.config?.allow_worker_chrome),
        thread_lifecycle: isRecord(disk?.config?.thread_lifecycle)
          ? {
              quiet_after_days: typeof disk.config.thread_lifecycle.quiet_after_days === "number"
                ? disk.config.thread_lifecycle.quiet_after_days : null,
              auto_resolve_days: typeof disk.config.thread_lifecycle.auto_resolve_days === "number"
                ? disk.config.thread_lifecycle.auto_resolve_days : null,
            }
          : { quiet_after_days: null, auto_resolve_days: null },
        workspace_dir: typeof disk?.config?.workspace_dir === "string" ? disk.config.workspace_dir : "",
        source_dir_map: isRecord(disk?.config?.source_dir_map)
          ? Object.fromEntries(
              Object.entries(disk.config.source_dir_map)
                .filter(([k, v]) => typeof k === "string" && typeof v === "string" && k.trim() && v.trim()),
            )
          : {},
        permission_mode: SAFE_PERMISSION_MODES.has(disk?.config?.permission_mode)
          ? disk.config.permission_mode
          : "auto",
        use_worktree: Boolean(disk?.config?.use_worktree),
        owner_device_disabled: Boolean(disk?.config?.owner_device_disabled),
        default_plugin_ids: Array.isArray(disk?.config?.default_plugin_ids)
          ? [...new Set(disk.config.default_plugin_ids.map((id) => String(id || "").trim()).filter(Boolean))]
          : [],
        member_plugin_ids: Array.isArray(disk?.config?.member_plugin_ids)
          ? [...new Set(disk.config.member_plugin_ids.map((id) => String(id || "").trim()).filter(Boolean))]
          : [],
      },
      membership: {
        notify_settings: {
          muted: Boolean(disk?.membership?.notify_settings?.muted),
          muted_kinds: Array.isArray(disk?.membership?.notify_settings?.muted_kinds)
            ? disk.membership.notify_settings.muted_kinds.map(String)
            : [],
        },
        own_settings: isRecord(disk?.membership?.own_settings) ? disk.membership.own_settings : {},
      },
      usage: isRecord(disk?.usage)
        ? {
            input_tokens: Number(disk.usage.input_tokens) || 0,
            output_tokens: Number(disk.usage.output_tokens) || 0,
            cache_read_tokens: Number(disk.usage.cache_read_tokens) || 0,
            cache_write_tokens: Number(disk.usage.cache_write_tokens) || 0,
            cost_usd: Number(disk.usage.cost_usd) || 0,
            recent_running_ms: Number(disk.usage.recent_running_ms) || 0,
          }
        : {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: 0,
            recent_running_ms: 0,
          },
      coordinatorUsage: isRecord(disk?.coordinatorUsage)
        ? {
            input_tokens: Number(disk.coordinatorUsage.input_tokens) || 0,
            output_tokens: Number(disk.coordinatorUsage.output_tokens) || 0,
            cache_read_tokens: Number(disk.coordinatorUsage.cache_read_tokens) || 0,
            cache_write_tokens: Number(disk.coordinatorUsage.cache_write_tokens) || 0,
          }
        : {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          },
      draft: disk?.draft && typeof disk.draft === "object" ? disk.draft : null,
      readState: disk?.readState && typeof disk.readState === "object"
        ? disk.readState
        : { last_read_at: createdAt, threads: {} },
      pausedAt: disk?.pausedAt || null,
      messages: Array.isArray(disk?.messages) ? disk.messages : [],
      threads: isRecord(disk?.threads) ? disk.threads : {},
      decisions: isRecord(disk?.decisions) ? disk.decisions : {},
      attachments: isRecord(disk?.attachments) ? disk.attachments : {},
      projectArtifacts: Array.isArray(disk?.projectArtifacts) ? disk.projectArtifacts : [],
      customViews: Array.isArray(disk?.customViews) ? disk.customViews : [],
      homeSections: Array.isArray(disk?.homeSections) ? disk.homeSections : [],
      importedSources: isRecord(disk?.importedSources) ? disk.importedSources : {},
      idempotency: isRecord(disk?.idempotency) ? disk.idempotency : {},
    };
    projectStates.set(project.uuid, state);
    if (migrateLegacyMessageIds(project, state)) {
      persistState(project);
    }
    return state;
  }

  function persistState(project) {
    if (closed) return;
    const state = ensureProjectState(project);
    if (state.messages.length > MAX_MESSAGES_PER_SCOPE) {
      state.messages = state.messages.slice(-MAX_MESSAGES_PER_SCOPE);
    }
    atomicWriteJson(projectStateFile(project.uuid), state);
  }

  // ── SSE 实时广播 ─────────────────────────────────────────
  function emitSse(channelId, eventName, data, { threadRootId = null } = {}) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.channelId && client.channelId !== channelId) continue;
      if (client.threadId && threadRootId && client.threadId !== threadRootId) continue;
      try {
        if (client.globalStream) {
          client.res.write(`event: project\ndata: ${JSON.stringify({ channel_id: channelId, text: payload })}\n\n`);
        } else {
          client.res.write(payload);
        }
      } catch {
        removeSseClient(client);
      }
    }
  }

  function removeSseClient(client) {
    if (!sseClients.has(client)) return;
    sseClients.delete(client);
    clearInterval(client.keepalive);
  }

  // ── 数据视图构建（严格对齐官方 nitmoq02 / hwjuri0l 契约） ───
  function canonicalSessionId(id) {
    return typeof id === "string" ? id.replace(/^session_/, "cse_") : "";
  }

  function findSessionOwner(sessionId) {
    const key = canonicalSessionId(sessionId);
    if (!key) return null;
    for (const project of projects.values()) {
      const state = ensureProjectState(project);
      if (canonicalSessionId(state.coordinatorSessionId) === key) {
        return { project, state, role: "coordinator", thread: null };
      }
      for (const thread of Object.values(state.threads)) {
        if (canonicalSessionId(thread.sessionId) === key) {
          return { project, state, role: "thread", thread };
        }
      }
    }
    return null;
  }

  function pendingActionsForSession(sessionId) {
    const list = [];
    for (const item of pendingPermissions.values()) {
      if (item.session_id !== sessionId) continue;
      list.push({
        request_id: item.request_id,
        tool_name: item.tool_name,
        display_tool_name: item.tool_name,
        tool_use_id: item.tool_use_id || item.request_id,
        input: item.input || {},
        action_description: item.description || `Run ${item.tool_name}`,
        decision_reason: item.decision_reason || undefined,
        // 对齐官方 ce8ecfba4 `y2()`: 允许在线程卡片外/概览行直接应答权限审批
        answerable_outside_card: true,
      });
    }
    return list;
  }

  function effectiveModelFor(state, role, thread = null) {
    if (role === "thread" && thread?.model) return thread.model;
    if (role === "thread" && state.config.default_model) return state.config.default_model;
    if (role === "coordinator" && state.config.channel_session_model) return state.config.channel_session_model;
    if (role === "thread" && modelDefaults.default_model) return modelDefaults.default_model;
    if (role === "coordinator" && modelDefaults.channel_session_model) return modelDefaults.channel_session_model;
    return runtime.model;
  }

  function effectiveEffortFor(state, thread = null) {
    return thread?.effortLevel || state.config.default_effort_level || modelDefaults.default_effort_level || undefined;
  }

  function sessionView(project, state, role, thread = null) {
    const sessionId = role === "coordinator" ? state.coordinatorSessionId : thread.sessionId;
    const active = activeRuns.get(sessionId);
    const pending = pendingActionsForSession(sessionId);
    const failed = Boolean(role === "thread" && thread?.lastError);
    const workerStatus = pending.length > 0 ? "requires_action" : active ? "running" : "idle";
    const createdAt = role === "coordinator" ? (project.created_at || nowIso()) : (thread.createdAt || nowIso());
    const lastActivity = role === "coordinator"
      ? (state.messages.at(-1)?.created_at || project.updated_at || createdAt)
      : (thread.lastActivityAt || createdAt);
    const model = effectiveModelFor(state, role, thread);
    const sources = (state.config.default_source_urls || []).map((url) => ({ type: "git_repository", url }));
    const rawUsage = role === "coordinator" ? state.coordinatorUsage : thread?.usage;
    const sessionUsage = isRecord(rawUsage)
      ? {
          input_tokens: Number(rawUsage.input_tokens) || 0,
          output_tokens: Number(rawUsage.output_tokens) || 0,
          cache_read_tokens: Number(rawUsage.cache_read_tokens) || 0,
          cache_write_tokens: Number(rawUsage.cache_write_tokens) || 0,
        }
      : null;
    const hasUsage = Boolean(
      sessionUsage &&
      (sessionUsage.input_tokens > 0 ||
        sessionUsage.output_tokens > 0 ||
        sessionUsage.cache_read_tokens > 0 ||
        sessionUsage.cache_write_tokens > 0),
    );
    return {
      id: sessionId,
      title: role === "coordinator" ? `${project.name} chat` : (thread.title || "Thread"),
      status: "active",
      session_status: workerStatus,
      lifecycle_status: "active",
      worker_status: workerStatus,
      ...(failed ? { status_bucket: "failed" } : {}),
      connection_status: "connected",
      environment_kind: "byoc",
      environment_id: state.config.default_environment_id || DEFAULT_LOCAL_ENV_ID,
      created_at: createdAt,
      updated_at: lastActivity,
      last_event_at: lastActivity,
      config: {
        model,
        effort_level: effectiveEffortFor(state, thread),
        mcp_connector_ids: [],
        outcomes: [],
        sources,
      },
      session_context: {
        model,
        outcomes: [],
        sources,
      },
      external_metadata: {
        without_computer: false,
        pending_actions: pending,
        artifacts: [],
        ...(hasUsage ? { usage: sessionUsage } : {}),
        post_turn_summary: {
          status_detail: pending.length > 0 ? "" : (failed ? thread.lastError : (thread?.preview || "")),
        },
      },
      client_metadata: { project: { channel_id: channelIdForUuid(project.uuid) } },
      participants: [],
      relations: [],
      unavailable_actions: [],
      unread: false,
      tags: ["config:hearth", role === "coordinator" ? "hearth-overview" : "hearth-thread"],
    };
  }

  function threadRootView(project, state, thread, { includeSession = false } = {}) {
    const chanId = channelIdForUuid(project.uuid);
    const active = activeRuns.get(thread.sessionId);
    const pending = pendingActionsForSession(thread.sessionId);
    const openDecisions = Object.values(state.decisions)
      .filter((d) => d.thread_root_id === thread.id && !d.answer && !d.withdrawn)
      .length;
    const threadStatus = thread.resolvedAt
      ? "resolved"
      : pending.length > 0 || openDecisions > 0
        ? "needs_input"
        : active
          ? "working"
          : thread.lastError
            ? "failed"
            : "idle";
    const attachedOutputs = (state.projectArtifacts || [])
      .filter((art) => Array.isArray(art.thread_ids) && art.thread_ids.includes(thread.id))
      .map((art) => ({
        id: art.slug,
        output_id: art.slug,
        artifact_id: art.artifact_id || art.slug,
        slug: art.slug,
        title: art.title,
        kind: "artifact",
        url: art.url,
        created_at: art.created_at,
        updated_at: art.updated_at,
      }));
    const lastRead = state.readState?.threads?.[thread.id]?.to || "";
    const lastReplyAt = thread.messages?.at(-1)?.created_at || thread.lastActivityAt || thread.createdAt;
    const hasUnread = Boolean(lastReplyAt && lastRead && lastReplyAt > lastRead);
    return {
      id: thread.id,
      channel_id: chanId,
      thread_root_id: thread.id,
      in_timeline: false,
      created_at: thread.createdAt,
      body: thread.openingBody || thread.title,
      display_name: thread.title,
      author_account_id: thread.createdByAccount ? account.uuid : undefined,
      author_session_id: thread.createdByAccount ? undefined : state.coordinatorSessionId,
      thread_status: threadStatus,
      thread_preview: active ? undefined : (thread.preview || undefined),
      thread_waits_on_live_prompt: pending.length > 0,
      thread_may_need_person: pending.length > 0 || openDecisions > 0,
      thread_any_session_working: Boolean(active),
      thread_own_session_id: thread.sessionId,
      thread_own_session_at: thread.createdAt,
      bound_sessions: [{
        id: thread.sessionId,
        status: "active",
        status_bucket: thread.lastError ? "failed" : active ? "running" : "completed",
        title: thread.title,
        ...(includeSession ? { session: sessionView(project, state, "thread", thread) } : {}),
      }],
      last_reply_at: lastReplyAt,
      reply_count: Array.isArray(thread.messages) ? thread.messages.length : 0,
      has_unread: hasUnread,
      open_decision_count: openDecisions,
      resolved_at: thread.resolvedAt || null,
      remind_at: thread.remindAt || null,
      remind_later_offered: true,
      attached_outputs: attachedOutputs,
      cwd: thread.cwd || undefined,
      worktree_branch: thread.worktreeBranch || undefined,
    };
  }

  function channelView(project) {
    const state = ensureProjectState(project);
    const chanId = channelIdForUuid(project.uuid);
    const createdAt = project.created_at || nowIso();
    const threads = Object.values(state.threads);
    const lastMessageAt = [
      project.updated_at || createdAt,
      state.messages.at(-1)?.created_at || "",
      ...threads.map((t) => t.lastActivityAt || ""),
    ].filter(Boolean).sort().at(-1) || createdAt;
    const member = {
      account_id: account.uuid,
      joined_at: createdAt,
      notify_settings: state.membership.notify_settings,
      role: "owner",
    };
    const needsAttention = threads.filter((t) => {
      if (t.resolvedAt) return false;
      const hasPending = pendingActionsForSession(t.sessionId).length > 0;
      const hasDecision = Object.values(state.decisions).some(
        (d) => d.thread_root_id === t.id && !d.answer && !d.withdrawn,
      );
      return hasPending || hasDecision;
    }).length;
    const lastRead = state.readState?.last_read_at || createdAt;
    const unreadCount = state.messages.filter(
      (m) => m.created_at > lastRead && m.author_account_id !== account.uuid && !m.server_notice,
    ).length;
    return {
      id: chanId,
      uuid: project.uuid,
      name: project.name,
      topic: project.description || "",
      description: project.description || "",
      icon: typeof project.settings?.channel_icon === "string" ? project.settings.channel_icon : "",
      color: typeof project.settings?.channel_color === "string" ? project.settings.channel_color : "",
      visibility: project.is_private === false ? "public" : "private",
      archived: Boolean(project.archived_at),
      archived_at: project.archived_at || null,
      disabled_by_plan: false,
      ...(state.pausedAt ? { disabled_at: state.pausedAt } : {}),
      created_at: createdAt,
      updated_at: project.updated_at || createdAt,
      last_message_at: lastMessageAt,
      last_activity_at: lastMessageAt,
      created_by_account_id: account.uuid,
      caller_own_project: true,
      card_draft_edits_taken: true,
      caller_relations: ["owner", "member"],
      caller_through_group: true,
      members: [member],
      members_truncated: false,
      membership: member,
      unavailable_actions: ["CONVERSATION_USER_ACTION_MOVE_TO_PROJECT"],
      overview_session_id: state.coordinatorSessionId,
      system_prompt_addendum: state.config.system_prompt_addendum || "",
      has_unread: unreadCount > 0,
      unread_count: unreadCount,
      needs_attention_thread_count: needsAttention,
      read_state: { last_read_at: lastRead },
      custom_views: (state.customViews || [])
        .filter((v) => isRecord(v) && typeof (v.artifact_id || v.id) === "string" && UUID_RE.test(v.artifact_id || v.id))
        .map((v) => ({
          id: v.id || v.artifact_id,
          artifact_id: String(v.artifact_id || v.id).toLowerCase(),
          title: String(v.title || "Custom view"),
          listing_key: typeof v.listing_key === "string" ? v.listing_key : "html",
          added_at: v.added_at || v.created_at || createdAt,
          ordinary: Boolean(v.ordinary),
        })),
      stats: {
        message_count: state.messages.length,
        thread_count: threads.length,
        member_count: 1,
      },
    };
  }

  function welcomeNoticeRow(project, state) {
    return {
      id: state.welcomeId,
      channel_id: channelIdForUuid(project.uuid),
      thread_root_id: state.welcomeId,
      in_timeline: true,
      created_at: project.created_at || nowIso(),
      author_session_id: state.coordinatorSessionId,
      server_notice: true,
      body: JSON.stringify({ text: "", kind: "onboarding", setup_turn: "skipped" }),
    };
  }

  function recordSessionEvent(sessionId, eventType, payload) {
    const list = sessionEventLogs.get(sessionId) || [];
    const seq = list.length + 1;
    list.push({
      event_id: `evt_${seq}`,
      event_type: eventType,
      source: "worker",
      created_at: nowIso(),
      payload,
      sequence_num: seq,
    });
    if (list.length > 1000) list.splice(0, list.length - 1000);
    sessionEventLogs.set(sessionId, list);
  }

  // ── 项目 Auto-Memory（/v1/code/memory/channel/* & /memories） ─
  function listMemoryFiles(uuid, { scope = "shared", pathPrefix = "", depth = null } = {}) {
    const dir = projectMemoryDir(uuid, scope);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    const normPrefix = pathPrefix ? sanitizeRelativePath(pathPrefix, { allowEmpty: true }) : "";
    const walk = (curr, prefix = "", level = 1) => {
      for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || out.length >= MAX_MEMORY_FILES) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(curr, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (depth === null || level < depth) walk(full, rel, level + 1);
        } else if (entry.isFile()) {
          if (normPrefix && rel !== normPrefix && !rel.startsWith(`${normPrefix}/`)) continue;
          const stat = fs.statSync(full);
          if (stat.size > MAX_MEMORY_FILE_BYTES) continue;
          const content = fs.readFileSync(full);
          out.push({
            id: memoryIdForPath(rel),
            path: `/${rel}`,
            relPath: rel,
            content_sha256: crypto.createHash("sha256").update(content).digest("hex"),
            updated_at: new Date(stat.mtimeMs).toISOString(),
            size_bytes: stat.size,
          });
        }
      }
    };
    try { walk(dir); } catch {}
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  function readMemoryFile(uuid, idOrPath, { scope = "shared" } = {}) {
    const files = listMemoryFiles(uuid, { scope });
    const norm = sanitizeRelativePath(idOrPath);
    const hit = files.find((f) => f.id === idOrPath || (norm && f.relPath === norm));
    if (!hit) return null;
    const full = path.join(projectMemoryDir(uuid, scope), hit.relPath);
    const content = fs.readFileSync(full, "utf8");
    return {
      id: hit.id,
      path: hit.path,
      content,
      content_sha256: hit.content_sha256,
      updated_at: hit.updated_at,
    };
  }

  function writeMemoryFile(uuid, rawPath, content, { scope = "shared", mode = "replace", mustNotExist = false, expectedSha = null } = {}) {
    const rel = sanitizeRelativePath(rawPath || "MEMORY.md");
    if (!rel) return { error: "Invalid memory path", status: 400 };
    const text = String(content ?? "");
    const dir = projectMemoryDir(uuid, scope);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const full = path.resolve(dir, rel);
    if (!full.startsWith(path.resolve(dir) + path.sep)) {
      return { error: "Path escapes memory directory", status: 400 };
    }
    if (mustNotExist && fs.existsSync(full)) {
      return { error: "Memory file already exists", status: 409 };
    }
    if (expectedSha && fs.existsSync(full)) {
      const currentSha = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      if (currentSha !== expectedSha) {
        return { error: "Memory content conflict", status: 409 };
      }
    }
    let nextText = text;
    if (mode === "append" && fs.existsSync(full)) {
      const prev = fs.readFileSync(full, "utf8");
      nextText = prev ? `${prev.trimEnd()}\n\n${text}` : text;
    }
    if (Buffer.byteLength(nextText, "utf8") > MAX_MEMORY_FILE_BYTES) {
      return { error: "Memory file exceeds 1 MiB limit", status: 413 };
    }
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    fs.writeFileSync(full, nextText, { mode: 0o600 });
    return { item: readMemoryFile(uuid, rel, { scope }) };
  }

  function deleteMemoryFile(uuid, idOrPath, { scope = "shared", expectedSha = null } = {}) {
    const files = listMemoryFiles(uuid, { scope });
    const norm = sanitizeRelativePath(idOrPath);
    const hit = files.find((f) => f.id === idOrPath || (norm && f.relPath === norm));
    if (!hit) return { deleted: false, status: 404 };
    if (expectedSha && hit.content_sha256 !== expectedSha) {
      return { deleted: false, status: 409, error: "Memory content conflict" };
    }
    fs.rmSync(path.join(projectMemoryDir(uuid, scope), hit.relPath), { force: true });
    return { deleted: true, status: 200 };
  }

  function buildMemoryContextPrompt(uuid) {
    const files = listMemoryFiles(uuid);
    if (!files.length) return "";
    const parts = [];
    const mainMem = readMemoryFile(uuid, "MEMORY.md");
    if (mainMem?.content?.trim()) {
      parts.push(`### Shared Project Memory (/MEMORY.md)\n${mainMem.content.slice(0, 12_000)}`);
    }
    const others = files.filter((f) => f.relPath !== "MEMORY.md");
    if (others.length) {
      parts.push(
        `### Other Project Memory Files (use mcp__${PROJECT_MCP_SERVER_NAME}__read_memory to inspect)\n` +
        others.map((f) => `- ${f.path}`).join("\n"),
      );
    }
    return parts.join("\n\n");
  }

  // ── 项目文件管理（files:list / open / write / mkdir / move / delete） ─
  function jailFilePath(uuid, relPath, { allowEmpty = false } = {}) {
    const rel = sanitizeRelativePath(relPath, { allowEmpty });
    if (rel === null) return null;
    const base = path.resolve(projectFilesDir(uuid));
    const full = rel ? path.resolve(base, rel) : base;
    if (full !== base && !full.startsWith(base + path.sep)) return null;
    return { rel, base, full };
  }

  function listProjectFiles(uuid, rawPath = "", recursive = false) {
    const jailed = jailFilePath(uuid, rawPath, { allowEmpty: true });
    if (!jailed) return { error: "invalid_path" };
    if (!fs.existsSync(jailed.full)) return { entries: [], cursor: "" };
    const stat = fs.lstatSync(jailed.full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { entries: [], cursor: "" };
    const entries = [];
    const walk = (curr, prefix) => {
      for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
        if (entries.length >= MAX_PROJECT_FILES_COUNT) break;
        if (entry.name.startsWith(".")) continue;
        const full = path.join(curr, entry.name);
        if (entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const st = fs.statSync(full);
        if (entry.isDirectory()) {
          entries.push({
            path: rel,
            kind: "directory",
            is_dir: true,
            created_at: new Date(st.mtimeMs).toISOString(),
            size_bytes: 0,
          });
          if (recursive) walk(full, rel);
        } else if (entry.isFile()) {
          entries.push({
            path: rel,
            kind: "file",
            is_dir: false,
            created_at: new Date(st.mtimeMs).toISOString(),
            size_bytes: st.size,
            mime_type: mimeForPath(rel),
          });
        }
      }
    };
    walk(jailed.full, jailed.rel);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries, cursor: "" };
  }

  function openProjectFile(uuid, rawPath) {
    const jailed = jailFilePath(uuid, rawPath);
    if (!jailed || !fs.existsSync(jailed.full)) return null;
    const st = fs.lstatSync(jailed.full);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const mime = mimeForPath(jailed.rel);
    if (st.size > MAX_READ_FILE_BYTES) {
      return {
        filename: path.basename(jailed.rel),
        path: jailed.rel,
        type: "too_large",
        size_bytes: st.size,
        mime_type: mime,
      };
    }
    const buf = fs.readFileSync(jailed.full);
    if (isTextMime(mime)) {
      return {
        filename: path.basename(jailed.rel),
        path: jailed.rel,
        type: "text",
        content: buf.toString("utf8"),
        data: buf.toString("base64"),
        size_bytes: buf.length,
        mime_type: mime,
      };
    }
    return {
      filename: path.basename(jailed.rel),
      path: jailed.rel,
      type: "content",
      data: buf.toString("base64"),
      size_bytes: buf.length,
      mime_type: mime,
    };
  }

  function writeProjectFiles(uuid, fileSpecs) {
    const results = [];
    fs.mkdirSync(projectFilesDir(uuid), { recursive: true, mode: 0o700 });
    for (const spec of Array.isArray(fileSpecs) ? fileSpecs : []) {
      const target = jailFilePath(uuid, spec?.path);
      if (!target) {
        results.push({ path: spec?.path || "", error_reason: "invalid_path" });
        continue;
      }
      let dataBuf = null;
      if (typeof spec.staged_upload_path === "string" && spec.staged_upload_path.trim()) {
        const stagedName = sanitizeRelativePath(spec.staged_upload_path);
        const stagedFull = stagedName ? path.resolve(projectStagedDir(uuid), stagedName) : null;
        if (!stagedFull || !stagedFull.startsWith(path.resolve(projectStagedDir(uuid)) + path.sep) || !fs.existsSync(stagedFull)) {
          results.push({ path: spec.path, error_reason: "staged_upload_not_found" });
          continue;
        }
        dataBuf = fs.readFileSync(stagedFull);
        fs.rmSync(stagedFull, { force: true });
      } else if (typeof spec.content_base64 === "string") {
        dataBuf = Buffer.from(spec.content_base64, "base64");
      } else if (typeof spec.content === "string") {
        dataBuf = Buffer.from(spec.content, "utf8");
      }
      if (!dataBuf) {
        results.push({ path: spec.path, error_reason: "missing_content" });
        continue;
      }
      if (dataBuf.length > MAX_PROJECT_FILE_BYTES) {
        results.push({ path: spec.path, error_reason: "file_too_large" });
        continue;
      }
      let finalFull = target.full;
      let finalRel = target.rel;
      if (fs.existsSync(finalFull) && !spec.overwrite) {
        if (spec.keep_both) {
          const parsed = path.posix.parse(finalRel);
          for (let n = 2; n < 100; n += 1) {
            const altRel = parsed.dir ? `${parsed.dir}/${parsed.name} ${n}${parsed.ext}` : `${parsed.name} ${n}${parsed.ext}`;
            const alt = jailFilePath(uuid, altRel);
            if (alt && !fs.existsSync(alt.full)) {
              finalFull = alt.full;
              finalRel = alt.rel;
              break;
            }
          }
        }
      }
      fs.mkdirSync(path.dirname(finalFull), { recursive: true, mode: 0o700 });
      fs.writeFileSync(finalFull, dataBuf, { mode: 0o600 });
      results.push({ path: finalRel, ok: true, size_bytes: dataBuf.length });
    }
    return results;
  }

  // ── Git Worktree 管理（Phase 2：线程级仓库隔离） ───────────
  function createManagedWorktree(project, threadId, baseCwd) {
    if (!baseCwd || !fs.existsSync(baseCwd)) return null;
    try {
      const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: baseCwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (!repoRoot) return null;
      const short = threadId.split("_").at(-1).slice(0, 10);
      const wtDir = path.join(projectWorktreesDir(project.uuid), `wt-${short}`);
      const branch = `claude-project-${short}`;
      fs.mkdirSync(path.dirname(wtDir), { recursive: true, mode: 0o700 });
      execFileSync("git", ["worktree", "add", "-b", branch, wtDir, "HEAD"], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { cwd: wtDir, repoRoot, branch };
    } catch (error) {
      log(`code-projects worktree skipped: ${error.message}`);
      return null;
    }
  }

  function removeManagedWorktree(thread) {
    if (!thread?.worktreeManaged || !thread.worktreeRepoRoot || !thread.cwd) return;
    try {
      execFileSync("git", ["worktree", "remove", "--force", thread.cwd], {
        cwd: thread.worktreeRepoRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      try { fs.rmSync(thread.cwd, { recursive: true, force: true }); } catch {}
    }
  }

  // ── 本地 Claude Code 子进程执行器（Coordinator + Worker Threads） ─
  function buildSystemPrompt(project, state, role, thread = null) {
    const chanId = channelIdForUuid(project.uuid);
    const filesPath = projectFilesDir(project.uuid);
    const memoryBlock = buildMemoryContextPrompt(project.uuid);
    const workspaces = collectProjectWorkspaces(state);
    const lines = [
      `# Local Code Project: ${project.name} (${chanId})`,
      project.description ? `Project goal / topic: ${project.description}` : "",
      state.config.system_prompt_addendum
        ? `## Project Instructions\n${state.config.system_prompt_addendum}`
        : "",
      `## Local Project Resources`,
      `- Project files directory: ${filesPath}`,
      workspaces[0] ? `- Default workspace directory: ${workspaces[0]}` : "",
      workspaces.length > 1 ? `- Additional linked local directories: ${workspaces.slice(1).join(", ")}` : "",
      memoryBlock,
    ].filter(Boolean);

    if (role === "coordinator") {
      const threads = Object.values(state.threads);
      if (threads.length) {
        lines.push(
          "## Current Project Threads",
          ...threads.slice(-20).map((t) =>
            `- [${t.resolvedAt ? "resolved" : activeRuns.has(t.sessionId) ? "working" : "idle"}] ${t.id} "${t.title}"${t.preview ? ` — ${t.preview}` : ""}`),
        );
      }
      lines.push(
        "## Your Role: Project Coordinator",
        "You coordinate work in this project's main channel.",
        "- Answer quick questions directly and concisely.",
        `- For independent coding, debugging, or multi-step implementation subtasks, call \`mcp__${PROJECT_MCP_SERVER_NAME}__start_thread\` to spin up parallel local worker threads (you can pass \`cwd\` and \`worktree: true\` for isolated git branches).`,
        `- Use \`mcp__${PROJECT_MCP_SERVER_NAME}__message_thread\`, \`list_threads\`, \`read_thread\`, \`rename_thread\`, \`set_thread_resolved\`, and \`stop_thread\` to monitor, steer, or stop worker threads.`,
        `- Use \`mcp__${PROJECT_MCP_SERVER_NAME}__create_routine\`, \`list_routines\`, \`update_routine\`, and \`delete_routine\` to manage scheduled recurring tasks in the local machine timezone.`,
        `- Use \`mcp__${PROJECT_MCP_SERVER_NAME}__publish_project_artifact\` to publish interactive HTML/web views or reports and pin them as Custom Views in the project sidebar.`,
        `- Use \`mcp__${PROJECT_MCP_SERVER_NAME}__switch_model\`, \`add_repo\`, and \`update_project_settings\` when the user asks to adjust project configuration or link a local directory.`,
        `- Save durable project conventions, decisions, and discoveries with \`mcp__${PROJECT_MCP_SERVER_NAME}__update_memory\` so every thread shares context.`,
        `- When the user must choose between 2–4 concrete alternatives, call \`mcp__${PROJECT_MCP_SERVER_NAME}__ask_decision\` with a concise \`label\` (<=40 chars), non-empty \`consequence\` for every option, and optional top-level integer \`recommended\` (0-based index).`,
      );
    } else {
      lines.push(
        `## Your Role: Worker Thread "${thread?.title || "Thread"}" (${thread?.id || ""})`,
        thread?.cwd ? `- Working directory: ${thread.cwd}${thread.worktreeBranch ? ` (git worktree branch: ${thread.worktreeBranch})` : ""}` : "",
        "Execute the assigned task thoroughly on this local machine.",
        `- Save durable project learnings via \`mcp__${PROJECT_MCP_SERVER_NAME}__update_memory\`.`,
        `- Publish interactive HTML artifacts or dashboards for this thread via \`mcp__${PROJECT_MCP_SERVER_NAME}__publish_project_artifact\`.`,
        `- If blocked on a user decision between 2–4 options, call \`mcp__${PROJECT_MCP_SERVER_NAME}__ask_decision\` with short \`label\` (<=40 chars) and non-empty \`consequence\` on every option.`,
        "- End with a clear, concrete summary of what changed and what was verified (your summary is automatically reported back to the Coordinator).",
      );
    }
    return lines.filter(Boolean).join("\n\n");
  }

  function createTempMcpConfig({ channelId, sessionId, role, threadRootId }) {
    const port = getListeningPort?.();
    if (!port) return null;
    const cfgDir = path.join(rootDir, ".mcp-configs");
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const cfgPath = path.join(cfgDir, `${PROJECT_MCP_SERVER_NAME}-${sessionId}-${crypto.randomBytes(4).toString("hex")}.json`);
    const cfg = {
      mcpServers: {
        [PROJECT_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [HEARTHBOT_MCP_SCRIPT],
          env: {
            HEARTHBOT_IPC_URL: `http://127.0.0.1:${port}/__claude_local/hearthbot`,
            HEARTHBOT_IPC_TOKEN: ipcToken,
            HEARTHBOT_CHANNEL_ID: channelId,
            HEARTHBOT_SESSION_ID: sessionId,
            HEARTHBOT_ROLE: role,
            HEARTHBOT_THREAD_ROOT_ID: threadRootId || "",
          },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), { mode: 0o600 });
    tempMcpFiles.add(cfgPath);
    return cfgPath;
  }

  function cleanupTempMcpConfig(cfgPath) {
    if (!cfgPath) return;
    tempMcpFiles.delete(cfgPath);
    try { fs.rmSync(cfgPath, { force: true }); } catch {}
  }

  function scheduleSessionTurn(project, state, role, thread, promptText, { onComplete = null } = {}) {
    const sessionId = role === "coordinator" ? state.coordinatorSessionId : thread.sessionId;
    const prev = turnQueues.get(sessionId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => executeSessionTurn(project, state, role, thread, promptText, { onComplete }))
      .finally(() => {
        if (turnQueues.get(sessionId) === next) turnQueues.delete(sessionId);
      });
    turnQueues.set(sessionId, next);
    return next;
  }

  async function executeSessionTurn(project, state, role, thread, promptText, { onComplete = null } = {}) {
    if (closed || !projects.has(project.uuid)) return;
    if (state.pausedAt) return;

    const chanId = channelIdForUuid(project.uuid);
    const sessionId = role === "coordinator" ? state.coordinatorSessionId : thread.sessionId;
    const threadRootId = role === "coordinator" ? null : thread.id;
    const port = getListeningPort?.();
    if (!port) {
      log("code-projects: proxy listening port unavailable");
      return;
    }

    const cliBin = resolveClaudeCliPath(cliPath);
    const model = effectiveModelFor(state, role, thread);
    const effort = effectiveEffortFor(state, thread);
    const permissionMode = state.config.permission_mode || "auto";
    const mcpConfigPath = createTempMcpConfig({
      channelId: chanId,
      sessionId,
      role,
      threadRootId,
    });

    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);

    const existingCliSessionId = role === "coordinator"
      ? state.coordinatorCliSessionId
      : thread.cliSessionId;
    if (existingCliSessionId) {
      args.push("--resume", existingCliSessionId);
    }

    if (mcpConfigPath) {
      args.push("--mcp-config", mcpConfigPath);
      if (permissionMode === "bypassPermissions") {
        args.push("--dangerously-skip-permissions");
      } else {
        args.push("--permission-prompt-tool", `mcp__${PROJECT_MCP_SERVER_NAME}__approve_tool`);
      }
    } else if (permissionMode === "bypassPermissions") {
      args.push("--dangerously-skip-permissions");
    }

    const runCwd = (role === "thread" && thread.cwd && fs.existsSync(thread.cwd))
      ? thread.cwd
      : (state.config.workspace_dir && fs.existsSync(state.config.workspace_dir))
        ? state.config.workspace_dir
        : projectFilesDir(project.uuid);
    fs.mkdirSync(runCwd, { recursive: true, mode: 0o700 });

    const resolvedRunCwd = path.resolve(runCwd);
    for (const linkedDir of collectProjectWorkspaces(state)) {
      if (linkedDir !== resolvedRunCwd) {
        args.push("--add-dir", linkedDir);
      }
    }
    const attDir = projectAttachmentsDir(project.uuid);
    if (fs.existsSync(attDir) && path.resolve(attDir) !== resolvedRunCwd) {
      args.push("--add-dir", path.resolve(attDir));
    }

    const sysPrompt = buildSystemPrompt(project, state, role, thread);
    if (sysPrompt) {
      args.push("--append-system-prompt", sysPrompt);
    }
    args.push("--", promptText);

    const childEnv = { ...process.env };
    for (const key of [
      "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy",
      "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE",
    ]) {
      delete childEnv[key];
    }
    childEnv.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
    childEnv.ANTHROPIC_API_KEY = runtime.key;
    childEnv.DISABLE_AUTOUPDATER = "1";
    if (codeConfigDir) {
      childEnv.CLAUDE_CONFIG_DIR = codeConfigDir;
    }

    const startedAt = nowIso();
    const runState = {
      proc: null,
      aborted: false,
      startedAt,
      tools: new Map(),
      partialText: "",
      lastPartialAt: 0,
      assistantText: "",
      postedBodies: new Set(),
      errorText: "",
    };
    activeRuns.set(sessionId, runState);
    if (role === "thread") {
      thread.lastError = null;
      thread.lastActivityAt = startedAt;
      persistState(project);
      emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
    }
    emitSse(chanId, "session_activity", {
      session_id: sessionId,
      thread_root_id: threadRootId,
      working: true,
      turn_started_at: startedAt,
      at: startedAt,
    }, { threadRootId });

    const flushPartial = (force = false) => {
      const now = Date.now();
      if (!force && now - runState.lastPartialAt < PARTIAL_REPLY_THROTTLE_MS) return;
      runState.lastPartialAt = now;
      emitSse(chanId, "session_partial_reply", {
        session_id: sessionId,
        thread_root_id: threadRootId,
        text: runState.partialText,
        shown_at: nowIso(),
        at: nowIso(),
      }, { threadRootId });
    };

    const emitRecentTools = () => {
      emitSse(chanId, "session_recent_tools", {
        session_id: sessionId,
        thread_root_id: threadRootId,
        tools: [...runState.tools.values()].slice(-6),
        at: nowIso(),
      }, { threadRootId });
    };

    try {
      await new Promise((resolve) => {
        const proc = spawn(cliBin, args, {
          cwd: runCwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        runState.proc = proc;

        let stdoutBuf = "";
        let stderrText = "";

        const handleEvent = (ev) => {
          if (!ev || typeof ev !== "object") return;
          recordSessionEvent(sessionId, ev.type || "event", ev);

          if (ev.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string" && ev.session_id) {
            if (role === "coordinator") state.coordinatorCliSessionId = ev.session_id;
            else thread.cliSessionId = ev.session_id;
            persistState(project);
            return;
          }

          if (ev.type === "stream_event" && ev.event) {
            const inner = ev.event;
            if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta" && inner.delta.text) {
              runState.partialText += inner.delta.text;
              flushPartial(false);
            } else if (inner.type === "message_start") {
              runState.partialText = "";
            }
            return;
          }

          if (ev.type === "assistant" && ev.message) {
            const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
            let textParts = "";
            let toolsTouched = false;
            for (const block of blocks) {
              if (block?.type === "text" && typeof block.text === "string") {
                textParts += block.text;
              } else if (block?.type === "tool_use" && block.id && block.name) {
                runState.tools.set(block.id, {
                  id: block.id,
                  name: block.name,
                  input: isRecord(block.input) ? block.input : {},
                  status: "running",
                  started_at: nowIso(),
                });
                toolsTouched = true;
              }
            }
            if (textParts.trim()) {
              runState.assistantText = textParts.trim();
              runState.partialText = runState.assistantText;
              flushPartial(true);
            }
            if (toolsTouched) emitRecentTools();
            return;
          }

          if (ev.type === "user" && ev.message) {
            const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
            let toolsTouched = false;
            for (const block of blocks) {
              if (block?.type === "tool_result" && block.tool_use_id) {
                const entry = runState.tools.get(block.tool_use_id);
                if (entry) {
                  entry.status = block.is_error ? "error" : "completed";
                  entry.ended_at = nowIso();
                  toolsTouched = true;
                }
              }
            }
            if (toolsTouched) emitRecentTools();
            return;
          }

          if (ev.type === "result") {
            if (typeof ev.session_id === "string" && ev.session_id) {
              if (role === "coordinator") state.coordinatorCliSessionId = ev.session_id;
              else thread.cliSessionId = ev.session_id;
            }
            if (isRecord(ev.usage)) {
              const inTok = Number(ev.usage.input_tokens) || 0;
              const outTok = Number(ev.usage.output_tokens) || 0;
              const cacheRead = Number(ev.usage.cache_read_input_tokens ?? ev.usage.cache_read_tokens) || 0;
              const cacheWrite = Number(ev.usage.cache_creation_input_tokens ?? ev.usage.cache_write_tokens) || 0;
              state.usage.input_tokens += inTok;
              state.usage.output_tokens += outTok;
              state.usage.cache_read_tokens += cacheRead;
              state.usage.cache_write_tokens += cacheWrite;
              const targetUsage = role === "coordinator"
                ? (state.coordinatorUsage ||= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })
                : (thread.usage ||= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
              targetUsage.input_tokens += inTok;
              targetUsage.output_tokens += outTok;
              targetUsage.cache_read_tokens += cacheRead;
              targetUsage.cache_write_tokens += cacheWrite;
            }
            if (typeof ev.total_cost_usd === "number" && Number.isFinite(ev.total_cost_usd)) {
              state.usage.cost_usd += ev.total_cost_usd;
            }
            if (typeof ev.duration_ms === "number" && Number.isFinite(ev.duration_ms)) {
              state.usage.recent_running_ms += ev.duration_ms;
            }
            if (typeof ev.result === "string" && ev.result.trim()) {
              runState.assistantText = ev.result.trim();
            }
            if (ev.is_error) {
              runState.errorText = typeof ev.result === "string" && ev.result.trim()
                ? ev.result.trim()
                : "Claude Code turn failed";
            }
          }
        };

        proc.stdout.on("data", (chunk) => {
          stdoutBuf += chunk.toString("utf8");
          let nl;
          while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
            const line = stdoutBuf.slice(0, nl).trim();
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (!line) continue;
            try { handleEvent(JSON.parse(line)); } catch {}
          }
        });
        proc.stderr.on("data", (chunk) => {
          if (stderrText.length < 8192) stderrText += chunk.toString("utf8");
        });
        proc.on("error", (error) => {
          runState.errorText = `Failed to launch Claude Code CLI (${cliBin}): ${error.message}`;
          resolve();
        });
        proc.on("close", (code) => {
          if (stdoutBuf.trim()) {
            try { handleEvent(JSON.parse(stdoutBuf.trim())); } catch {}
          }
          if (!runState.aborted && code !== 0 && !runState.errorText && !runState.assistantText) {
            runState.errorText = stderrText.trim() || `Claude Code exited with code ${code}`;
          }
          resolve();
        });
      });
    } finally {
      cleanupTempMcpConfig(mcpConfigPath);
      activeRuns.delete(sessionId);
      // 取消此会话上仍在等待的权限卡片
      for (const [reqId, waiter] of pendingPermissions.entries()) {
        if (waiter.session_id === sessionId) {
          clearTimeout(waiter.timer);
          pendingPermissions.delete(reqId);
          waiter.resolve({ behavior: "deny", message: "Session turn ended" });
        }
      }
    }

    const finishedAt = nowIso();
    const finalText = runState.assistantText || (runState.aborted ? "" : runState.errorText);

    if (finalText && !runState.postedBodies.has(finalText)) {
      const msgId = makeMessageId(chanId);
      const msgRow = {
        id: msgId,
        channel_id: chanId,
        thread_root_id: role === "coordinator" ? msgId : thread.id,
        in_timeline: role === "coordinator",
        created_at: finishedAt,
        author_session_id: sessionId,
        ...(runState.errorText && !runState.assistantText
          ? { server_notice: true, body: JSON.stringify({ kind: "error", text: runState.errorText }) }
          : { body: finalText }),
      };
      if (role === "coordinator") {
        state.messages.push(msgRow);
      } else {
        thread.messages.push(msgRow);
        thread.lastActivityAt = finishedAt;
        thread.preview = summarizePreview(finalText);
        if (runState.errorText && !runState.assistantText) thread.lastError = runState.errorText;
      }
      project.updated_at = finishedAt;
      persistState(project);
      changed();
      emitSse(chanId, "channel_message", msgRow, { threadRootId });
    } else if (role === "thread") {
      thread.lastActivityAt = finishedAt;
      if (runState.errorText && !runState.assistantText) thread.lastError = runState.errorText;
      persistState(project);
    }

    emitSse(chanId, "session_recent_tools", {
      session_id: sessionId,
      thread_root_id: threadRootId,
      tools: [],
      at: finishedAt,
    }, { threadRootId });
    emitSse(chanId, "session_activity", {
      session_id: sessionId,
      thread_root_id: threadRootId,
      working: false,
      at: finishedAt,
    }, { threadRootId });

    if (role === "thread") {
      emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
    }
    if (typeof onComplete === "function" && !runState.aborted) {
      try {
        await onComplete({ text: finalText, error: runState.errorText || null });
      } catch {}
    }
  }

  function interruptSession(sessionId) {
    const active = activeRuns.get(sessionId);
    if (!active) return false;
    active.aborted = true;
    try {
      active.proc?.kill("SIGTERM");
      setTimeout(() => {
        try {
          if (active.proc && active.proc.exitCode === null) active.proc.kill("SIGKILL");
        } catch {}
      }, 2500).unref?.();
    } catch {}
    return true;
  }

  // ── 线程创建与主频道回传 ───────────────────────────────────
  function createWorkerThread(project, state, {
    title,
    prompt,
    cwd = "",
    worktree = false,
    model = null,
    effortLevel = null,
    createdByAccount = false,
    openingBody = "",
    attachments = [],
    promptOverride = null,
    cliSessionId = null,
    initialMessages = null,
    autoRun = true,
  }) {
    const chanId = channelIdForUuid(project.uuid);
    const threadId = makeMessageId(chanId);
    const sessionId = makeId("cse");
    const createdAt = nowIso();

    let resolvedCwd = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : (state.config.workspace_dir || "");
    let worktreeMeta = null;
    if ((worktree || state.config.use_worktree) && resolvedCwd) {
      worktreeMeta = createManagedWorktree(project, threadId, resolvedCwd);
      if (worktreeMeta) resolvedCwd = worktreeMeta.cwd;
    }

    const thread = {
      id: threadId,
      sessionId,
      cliSessionId: cliSessionId || null,
      title: String(title || "Thread").trim().slice(0, 200) || "Thread",
      openingBody: String(openingBody || prompt || title || "").trim(),
      createdAt,
      lastActivityAt: createdAt,
      createdByAccount,
      cwd: resolvedCwd,
      worktreeManaged: Boolean(worktreeMeta),
      worktreeRepoRoot: worktreeMeta?.repoRoot || null,
      worktreeBranch: worktreeMeta?.branch || null,
      model: model || null,
      effortLevel: effortLevel || null,
      preview: "",
      resolvedAt: null,
      remindAt: null,
      lastError: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      messages: [],
    };

    // 线程初始历史消息（导入会话）或首条用户/委派消息
    if (Array.isArray(initialMessages) && initialMessages.length) {
      for (const m of initialMessages) {
        const mid = makeMessageId(chanId);
        const row = {
          id: mid,
          channel_id: chanId,
          thread_root_id: threadId,
          in_timeline: false,
          created_at: m.created_at || createdAt,
          ...(m.role === "user"
            ? { author_account_id: account.uuid, body: String(m.body || "") }
            : { author_session_id: sessionId, body: String(m.body || "") }),
        };
        thread.messages.push(row);
      }
      const last = thread.messages.at(-1);
      if (last) {
        thread.lastActivityAt = last.created_at || createdAt;
        thread.preview = summarizePreview(last.body || "");
      }
    } else if (prompt || (Array.isArray(attachments) && attachments.length)) {
      const firstMsgId = makeMessageId(chanId);
      thread.messages.push({
        id: firstMsgId,
        channel_id: chanId,
        thread_root_id: threadId,
        in_timeline: false,
        created_at: createdAt,
        ...(createdByAccount
          ? {
              author_account_id: account.uuid,
              body: openingBody || prompt || "",
              ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
            }
          : {
              author_session_id: state.coordinatorSessionId,
              server_notice: true,
              body: JSON.stringify({
                text: prompt,
                kind: "activity",
                tool: "send_message",
                content: prompt,
                direction: "received",
              }),
            }),
      });
    }

    state.threads[threadId] = thread;

    // 主频道写入 thread_started 卡片通知
    const startedId = makeMessageId(chanId);
    const startedRow = {
      id: startedId,
      channel_id: chanId,
      thread_root_id: startedId,
      in_timeline: true,
      created_at: createdAt,
      author_session_id: state.coordinatorSessionId,
      server_notice: true,
      body: JSON.stringify({
        text: "",
        kind: "thread_started",
        thread_root_id: threadId,
        session_id: sessionId,
        title: thread.title,
      }),
    };
    state.messages.push(startedRow);
    project.updated_at = createdAt;
    persistState(project);
    changed();

    emitSse(chanId, "thread_session_bound", {
      thread_root_id: threadId,
      session: { id: sessionId, status: "active", title: thread.title },
      thread_own_session_id: sessionId,
      thread_own_session_at: createdAt,
    });
    emitSse(chanId, "channel_message", startedRow);
    emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: threadId });

    const effectivePrompt = promptOverride !== null ? promptOverride : prompt;
    if (autoRun && effectivePrompt) {
      void scheduleSessionTurn(project, state, "thread", thread, effectivePrompt, {
        onComplete: ({ text, error }) => {
          if (closed || !projects.has(project.uuid)) return;
          const summary = summarizePreview(text || error || "");
          if (!summary) return;
          const reportId = makeMessageId(chanId);
          const reportRow = {
            id: reportId,
            channel_id: chanId,
            thread_root_id: reportId,
            in_timeline: true,
            created_at: nowIso(),
            author_session_id: state.coordinatorSessionId,
            body: `**Thread "${thread.title}" completed:** ${summary}`,
          };
          state.messages.push(reportRow);
          persistState(project);
          emitSse(chanId, "channel_message", reportRow);
        },
      });
    }

    return thread;
  }

  // ── 附件落盘、消息内联与 CLI 注入（P1-1） ─────────────────────
  const MAX_INLINE_ATT_BYTES = 32 * 1024;
  const MAX_TOTAL_INLINE_ATT_BYTES = 64 * 1024;

  function materializeMessageAttachments(project, state, rawAttachments, { messageId, threadRootId = null } = {}) {
    if (!Array.isArray(rawAttachments) || !rawAttachments.length) {
      return { normalizedAttachments: [], promptAppendix: "" };
    }
    const attDir = projectAttachmentsDir(project.uuid);
    fs.mkdirSync(attDir, { recursive: true, mode: 0o700 });
    const stagedBase = path.resolve(projectStagedDir(project.uuid));
    const filesBase = path.resolve(projectFilesDir(project.uuid));
    const normalizedAttachments = [];
    const promptBlocks = [];
    let inlineUsed = 0;

    for (const raw of rawAttachments) {
      if (!isRecord(raw)) continue;
      let attRecord = null;
      let fileBuf = null;
      const existingId = typeof raw.file_id === "string" && state.attachments?.[raw.file_id]
        ? raw.file_id
        : typeof raw.id === "string" && state.attachments?.[raw.id]
          ? raw.id
          : null;

      if (existingId) {
        attRecord = state.attachments[existingId];
        const diskPath = path.join(attDir, attRecord.disk_name);
        if (fs.existsSync(diskPath)) {
          try { fileBuf = fs.readFileSync(diskPath); } catch {}
        }
      } else {
        let filename = path.basename(
          String(raw.filename || raw.name || raw.staged_upload_path || raw.path || raw.file_id || "attachment").replace(/\\/g, "/"),
        ) || "attachment";
        const stagedCandidate = typeof raw.staged_upload_path === "string" && raw.staged_upload_path.trim()
          ? raw.staged_upload_path.trim()
          : (typeof raw.file_id === "string" && raw.file_id.trim() ? raw.file_id.trim() : "");
        if (stagedCandidate) {
          const clean = sanitizeRelativePath(stagedCandidate);
          const full = clean ? path.resolve(stagedBase, clean) : null;
          if (full && full.startsWith(stagedBase + path.sep) && fs.existsSync(full)) {
            fileBuf = fs.readFileSync(full);
            try { fs.rmSync(full, { force: true }); } catch {}
          }
        }
        let uploadedMime = "";
        if (!fileBuf && typeof raw.file_id === "string" && raw.file_id.trim() && typeof readSessionUpload === "function") {
          const rawFid = raw.file_id.trim();
          const decodedFid = decodePrefixedBase58Uuid(rawFid);
          const uploaded = readSessionUpload(rawFid) || (decodedFid ? readSessionUpload(decodedFid) : null);
          if (uploaded?.data) {
            fileBuf = Buffer.isBuffer(uploaded.data) ? uploaded.data : Buffer.from(uploaded.data);
            if ((!raw.filename && !raw.name) && uploaded.filename) filename = path.basename(String(uploaded.filename).replace(/\\/g, "/")) || filename;
            if (uploaded.mimeType) uploadedMime = uploaded.mimeType;
          }
        }
        if (!fileBuf && typeof raw.path === "string" && raw.path.trim()) {
          const clean = sanitizeRelativePath(raw.path.trim());
          const full = clean ? path.resolve(filesBase, clean) : null;
          if (full && full.startsWith(filesBase + path.sep) && fs.existsSync(full)) {
            fileBuf = fs.readFileSync(full);
          }
        }
        if (!fileBuf && typeof raw.content_base64 === "string") {
          fileBuf = Buffer.from(raw.content_base64, "base64");
        } else if (!fileBuf && typeof raw.content === "string") {
          fileBuf = Buffer.from(raw.content, "utf8");
        }
        const safeName = filename.replace(/[^\w.\-\u4e00-\u9fff]+/g, "_").slice(0, 120) || "attachment";
        const attId = makeId("att");
        const diskName = `${attId}-${safeName}`;
        const diskPath = path.join(attDir, diskName);
        if (fileBuf) {
          if (fileBuf.length > MAX_PROJECT_FILE_BYTES) continue;
          fs.writeFileSync(diskPath, fileBuf, { mode: 0o600 });
        }
        const mimeType = String(raw.mime_type || raw.content_type || uploadedMime || mimeForPath(filename)).trim() || "application/octet-stream";
        const sourceFileId = typeof raw.file_id === "string" && /^[A-Za-z0-9_-]+$/.test(raw.file_id.trim())
          ? raw.file_id.trim()
          : "";
        attRecord = {
          id: attId,
          file_id: sourceFileId || attId,
          ...(sourceFileId ? { source_file_id: sourceFileId } : {}),
          filename,
          mime_type: mimeType,
          size_bytes: fileBuf ? fileBuf.length : (Number(raw.size_bytes) || 0),
          disk_name: diskName,
          message_id: messageId || null,
          thread_root_id: threadRootId || null,
          created_at: nowIso(),
          ...(Number.isFinite(Number(raw.image_width)) ? { image_width: Number(raw.image_width) } : {}),
          ...(Number.isFinite(Number(raw.image_height)) ? { image_height: Number(raw.image_height) } : {}),
        };
        state.attachments[attId] = attRecord;
      }

      if (!attRecord) continue;
      normalizedAttachments.push({
        id: attRecord.id,
        file_id: attRecord.file_id,
        filename: attRecord.filename,
        name: attRecord.filename,
        mime_type: attRecord.mime_type,
        size_bytes: attRecord.size_bytes,
        ...(attRecord.image_width ? { image_width: attRecord.image_width } : {}),
        ...(attRecord.image_height ? { image_height: attRecord.image_height } : {}),
      });

      const diskPath = path.join(attDir, attRecord.disk_name);
      const hasDisk = fs.existsSync(diskPath);
      let block = `- ${attRecord.filename} (${attRecord.mime_type}, ${attRecord.size_bytes} bytes)${hasDisk ? ` — local path: ${diskPath}` : ""}`;
      if (fileBuf && isTextMime(attRecord.mime_type) && inlineUsed < MAX_TOTAL_INLINE_ATT_BYTES) {
        const remaining = Math.min(MAX_INLINE_ATT_BYTES, MAX_TOTAL_INLINE_ATT_BYTES - inlineUsed);
        const slice = fileBuf.subarray(0, remaining);
        const text = slice.toString("utf8");
        inlineUsed += slice.length;
        const truncated = fileBuf.length > slice.length ? "\n... [truncated; read full file at local path above]" : "";
        block += `\n\`\`\`\n${text}${truncated}\n\`\`\``;
      }
      promptBlocks.push(block);
    }

    const promptAppendix = promptBlocks.length
      ? `<attached-files>\nThe user attached the following file(s) to this message:\n${promptBlocks.join("\n\n")}\n</attached-files>`
      : "";
    return { normalizedAttachments, promptAppendix };
  }

  // ── 决策卡片创建与选择（严格对齐官方 c2e206bf5 TB(e) 契约） ──
  function createDecisionCard(project, state, { sessionId, threadRootId, question, context, reason, recommended, options }) {
    const chanId = channelIdForUuid(project.uuid);
    const cleanQuestion = String(question || "").trim().slice(0, 1200);
    let legacyRecIdx = null;
    const rawOpts = Array.isArray(options) ? options.slice(0, 4) : [];
    const normalizedOptions = [];
    for (const opt of rawOpts) {
      if (!isRecord(opt)) continue;
      const label = String(opt.label || "").trim().slice(0, 40);
      if (!label) continue;
      const pros = Array.isArray(opt.pros) ? opt.pros.map((s) => String(s || "").trim()).filter(Boolean) : [];
      const cons = Array.isArray(opt.cons) ? opt.cons.map((s) => String(s || "").trim()).filter(Boolean) : [];
      let consequence = String(opt.consequence || opt.description || "").trim();
      if (!consequence) {
        const parts = [];
        if (pros.length) parts.push(`Pros: ${pros.join("; ")}`);
        if (cons.length) parts.push(`Cons: ${cons.join("; ")}`);
        consequence = parts.join(" · ") || `Choose "${label}"`;
      }
      consequence = consequence.slice(0, 800);
      let notes = Array.isArray(opt.notes)
        ? opt.notes.map((s) => String(s || "").trim().slice(0, 240)).filter(Boolean).slice(0, 6)
        : [];
      if (!notes.length && (pros.length || cons.length)) {
        notes = [
          ...pros.map((p) => `+ ${p}`),
          ...cons.map((c) => `- ${c}`),
        ].slice(0, 6).map((s) => s.slice(0, 240));
      }
      if (opt.recommended === true && legacyRecIdx === null) {
        legacyRecIdx = normalizedOptions.length;
      }
      normalizedOptions.push({
        label,
        consequence,
        ...(notes.length ? { notes } : {}),
      });
    }
    if (!cleanQuestion || normalizedOptions.length < 2) {
      return { error: "Decision requires a question and 2 to 4 options" };
    }
    let recIdx = null;
    if (typeof recommended === "number" && Number.isInteger(recommended) && recommended >= 0 && recommended < normalizedOptions.length) {
      recIdx = recommended;
    } else if (legacyRecIdx !== null && legacyRecIdx < normalizedOptions.length) {
      recIdx = legacyRecIdx;
    }
    const cleanContext = typeof context === "string" && context.trim() ? context.trim().slice(0, 2400) : "";
    const cleanReason = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 800) : "";

    const decId = makeMessageId(chanId);
    const createdAt = nowIso();
    const cardPayload = {
      kind: "activity",
      tool: "ask_decision",
      text: cleanQuestion,
      decision: {
        version: 1,
        question: cleanQuestion,
        ...(cleanContext ? { context: cleanContext } : {}),
        ...(recIdx !== null ? { recommended: recIdx } : {}),
        ...(cleanReason ? { reason: cleanReason } : {}),
        options: normalizedOptions,
      },
    };
    const msgRow = {
      id: decId,
      channel_id: chanId,
      thread_root_id: threadRootId || decId,
      in_timeline: !threadRootId,
      created_at: createdAt,
      author_session_id: sessionId,
      server_notice: true,
      body: JSON.stringify(cardPayload),
      card_state: { status: "open", open: true, option_index: null },
    };
    state.decisions[decId] = {
      id: decId,
      session_id: sessionId,
      thread_root_id: threadRootId || null,
      card: cardPayload.decision,
      created_at: createdAt,
      answer: null,
      withdrawn: null,
    };
    if (threadRootId && state.threads[threadRootId]) {
      state.threads[threadRootId].messages.push(msgRow);
      state.threads[threadRootId].lastActivityAt = createdAt;
    } else {
      state.messages.push(msgRow);
    }
    persistState(project);
    emitSse(chanId, "channel_message", msgRow, { threadRootId });
    if (threadRootId && state.threads[threadRootId]) {
      emitSse(chanId, "channel_message_updated", threadRootView(project, state, state.threads[threadRootId]), { threadRootId });
    }
    return { decision_id: decId, message: msgRow };
  }

  function resolveDecision(project, state, decId, { optionIndex, by = "person", withdraw = false }) {
    const dec = state.decisions[decId];
    if (!dec) return { error: "not_decision_card", status: 404 };
    if (!withdraw) {
      if (typeof optionIndex !== "number" || !Number.isInteger(optionIndex) || !dec.card.options[optionIndex]) {
        return { error: "invalid_option_index", status: 400 };
      }
      if (dec.answer) {
        return {
          already_decided: true,
          option_index: dec.answer.option,
          decision: dec,
        };
      }
      dec.answer = { option: optionIndex, by, at: nowIso() };
    } else {
      dec.withdrawn = { at: nowIso() };
    }

    const chanId = channelIdForUuid(project.uuid);
    const thread = dec.thread_root_id ? state.threads[dec.thread_root_id] : null;
    const targetList = thread ? thread.messages : state.messages;
    const cardMsg = targetList.find((m) => m.id === decId);
    if (cardMsg) {
      cardMsg.card_state = withdraw
        ? { status: "withdrawn", open: false, option_index: null }
        : { status: "answered", open: false, option_index: optionIndex, chosen_by: by === "person" ? account.uuid : "session" };
      emitSse(chanId, "channel_message_updated", cardMsg, { threadRootId: dec.thread_root_id });
    }

    const actId = makeMessageId(chanId);
    const actBody = withdraw
      ? { kind: "activity", tool: "decide", decision_id: decId, text: "Withdrew the card", closed_by: "session", close: "withdrawn" }
      : by === "person"
        ? { kind: "activity", tool: "decide", decision_id: decId, text: "Chose an option", option_index: optionIndex, chosen_by: account.uuid }
        : { kind: "activity", tool: "decide", decision_id: decId, text: "Closed the card: answered in the conversation", option_index: optionIndex, closed_by: "session", close: "answered" };
    const actMsg = {
      id: actId,
      channel_id: chanId,
      thread_root_id: dec.thread_root_id || actId,
      in_timeline: !dec.thread_root_id,
      created_at: nowIso(),
      author_session_id: dec.session_id,
      server_notice: true,
      body: JSON.stringify(actBody),
    };
    targetList.push(actMsg);
    persistState(project);
    emitSse(chanId, "channel_message", actMsg, { threadRootId: dec.thread_root_id });
    if (thread) {
      emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
    }

    // 用户点击选项后，自动把选择结果续传给对应的 Coordinator 或 Thread 会话
    if (by === "person" && !withdraw) {
      const chosen = dec.card.options[optionIndex];
      const letter = String.fromCharCode(65 + optionIndex);
      const followUp = `<system-reminder>\nThe user answered your decision card ${decId} in the app by pressing option ${letter} ("${chosen.label}") for question "${dec.card.question}". Continue accordingly.\n</system-reminder>`;
      if (thread) {
        void scheduleSessionTurn(project, state, "thread", thread, followUp);
      } else {
        void scheduleSessionTurn(project, state, "coordinator", null, followUp);
      }
    }

    return {
      already_decided: false,
      option_index: withdraw ? null : optionIndex,
      message: actMsg,
      decision: dec,
    };
  }

  // ── 定时 Routine 视图、创建与调度器（P1-2：时区感知 + next_run_at） ─
  function routineView(trig) {
    if (!isRecord(trig)) return trig;
    const { _lastMinuteKey, ...rest } = trig;
    const fallbackTz = trig.timezone || localTimeZone();
    const normCron = typeof trig.cron_expression === "string" && trig.cron_expression.trim()
      ? normalizeCronExpression(trig.cron_expression, fallbackTz)
      : undefined;
    const tz = normCron
      ? (extractCronTimezone(normCron).timezone || fallbackTz)
      : fallbackTz;
    const nextRunAt = computeNextRunAt({ ...trig, cron_expression: normCron });
    return {
      ...rest,
      ...(normCron ? { cron_expression: normCron } : {}),
      timezone: tz,
      next_run_at: nextRunAt,
    };
  }

  function createRoutineRecord(project, state, spec, { postNotice = false, callerSessionId = null } = {}) {
    const chanId = channelIdForUuid(project.uuid);
    const tz = typeof spec.timezone === "string" && spec.timezone.trim() ? spec.timezone.trim() : localTimeZone();
    const rawCron = typeof spec.cron_expression === "string" && spec.cron_expression.trim()
      ? normalizeCronExpression(spec.cron_expression, tz)
      : undefined;
    const runOnceAt = typeof spec.run_once_at === "string" && spec.run_once_at.trim()
      ? spec.run_once_at.trim()
      : undefined;
    const createdAt = nowIso();
    const created = {
      id: makeId("trig"),
      name: String(spec.name || "Scheduled task").trim().slice(0, 120) || "Scheduled task",
      enabled: spec.enabled !== false,
      hearth_channel_id: chanId,
      created_at: createdAt,
      updated_at: createdAt,
      last_fired_at: null,
      timezone: rawCron ? (extractCronTimezone(rawCron).timezone || tz) : tz,
      ...(rawCron ? { cron_expression: rawCron } : {}),
      ...(runOnceAt ? { run_once_at: runOnceAt } : {}),
      prompt: typeof spec.prompt === "string"
        ? spec.prompt
        : (spec.job_config?.ccr?.events?.[0]?.data?.message?.content || ""),
      ...(isRecord(spec.job_config) ? { job_config: spec.job_config } : {}),
    };
    triggers.push(created);
    saveTriggers();

    const view = routineView(created);
    if (postNotice) {
      const noticeId = makeMessageId(chanId);
      const noticeRow = {
        id: noticeId,
        channel_id: chanId,
        thread_root_id: noticeId,
        in_timeline: true,
        created_at: createdAt,
        author_session_id: callerSessionId || state.coordinatorSessionId,
        server_notice: true,
        body: JSON.stringify({
          kind: "activity",
          tool: "create_trigger",
          text: `Created routine "${view.name}"`,
          trigger_id: view.id,
          name: view.name,
          cron_expression: view.cron_expression,
          next_run_at: view.next_run_at,
        }),
      };
      state.messages.push(noticeRow);
      persistState(project);
      emitSse(chanId, "channel_message", noticeRow);
    }
    return view;
  }

  // ── 项目 Artifacts 与自定义视图（P1-3：真实 Frame Artifact 持久化） ─
  function defaultCustomViewHtml(title, projectName) {
    const safeTitle = String(title || "Custom view").replace(/[<>&"]/g, (ch) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[ch]));
    const safeProj = String(projectName || "Project").replace(/[<>&"]/g, (ch) =>
      ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[ch]));
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 32px; background: #faf9f5; color: #1f1e1d; }
  .card { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #e6e2d8; border-radius: 14px; padding: 24px 28px; box-shadow: 0 2px 10px rgba(0,0,0,.04); }
  h1 { margin: 0 0 8px; font-size: 22px; }
  p { margin: 0; color: #5c5955; line-height: 1.6; }
</style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <p>Custom view for project <strong>${safeProj}</strong>. Ask Claude in this project to update or enrich this view at any time.</p>
  </div>
</body>
</html>
`;
  }

  function createOrUpdateProjectArtifact(project, state, {
    slug = "",
    title = "Untitled view",
    type = "html",
    html = "",
    files = null,
    threadRootId = null,
    pinAsCustomView = false,
    listingKey = null,
    idempotencyKey = null,
  } = {}) {
    const chanId = channelIdForUuid(project.uuid);
    const cleanTitle = String(title || "Untitled view").trim().slice(0, 200) || "Untitled view";
    const normType = String(type || "html").trim().toLowerCase() || "html";
    const now = nowIso();
    const artSvc = typeof getArtifactService === "function" ? getArtifactService() : null;

    let artId = "";
    const candidate = String(slug || "").trim().toLowerCase();
    if (candidate) {
      const existing = (state.projectArtifacts || []).find(
        (a) => String(a.id || "").toLowerCase() === candidate || String(a.slug || "").toLowerCase() === candidate,
      );
      if (existing) artId = existing.id;
      else if (UUID_RE.test(candidate)) artId = candidate;
    }

    const fileSpecs = [];
    if (Array.isArray(files) && files.length) {
      for (const f of files) {
        if (!isRecord(f) || typeof f.path !== "string" || !f.path.trim()) continue;
        fileSpecs.push({
          path: f.path.trim(),
          content: String(f.content ?? ""),
          content_type: typeof f.content_type === "string" && f.content_type.trim()
            ? f.content_type.trim()
            : mimeForPath(f.path.trim()),
        });
      }
    }
    if (typeof html === "string" && html.trim()) {
      const hasIndex = fileSpecs.some((f) => f.path === "index.html" || f.path === "project/index.html");
      if (!hasIndex) {
        fileSpecs.unshift({
          path: "index.html",
          content: html,
          content_type: "text/html; charset=utf-8",
        });
      }
    }
    if (!fileSpecs.length) {
      fileSpecs.push({
        path: "index.html",
        content: defaultCustomViewHtml(cleanTitle, project.name),
        content_type: "text/html; charset=utf-8",
      });
    }

    let url = "";
    if (artSvc?.artifacts) {
      if (!artId) {
        const created = normType === "html" && typeof artSvc.artifacts.createStandaloneArtifact === "function"
          ? artSvc.artifacts.createStandaloneArtifact(cleanTitle, { channelId: chanId, projectUuid: project.uuid })
          : artSvc.artifacts.createArtifact(normType, cleanTitle, { channelId: chanId, projectUuid: project.uuid });
        artId = created.id;
        url = created.url;
      } else {
        url = `https://claude.ai/code/artifact/${artId}`;
      }
      try {
        const published = artSvc.artifacts.publishVersion(artId, fileSpecs, { title: cleanTitle });
        if (published?.url) url = published.url;
      } catch {
        const created = typeof artSvc.artifacts.createStandaloneArtifact === "function"
          ? artSvc.artifacts.createStandaloneArtifact(cleanTitle, { channelId: chanId, projectUuid: project.uuid })
          : artSvc.artifacts.createArtifact("design", cleanTitle, { channelId: chanId, projectUuid: project.uuid });
        artId = created.id;
        url = created.url;
        artSvc.artifacts.publishVersion(artId, fileSpecs, { title: cleanTitle });
      }
    } else {
      if (!artId || !UUID_RE.test(artId)) artId = crypto.randomUUID();
      url = `https://claude.ai/code/artifact/${artId}`;
      const base = path.join(projectFallbackArtifactsDir(project.uuid), artId);
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      for (const f of fileSpecs) {
        const cleanRel = sanitizeRelativePath(f.path);
        if (!cleanRel) continue;
        const full = path.resolve(base, cleanRel);
        if (!full.startsWith(path.resolve(base) + path.sep)) continue;
        fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
        fs.writeFileSync(full, String(f.content ?? ""), { mode: 0o600 });
      }
    }

    const entryPath = fileSpecs[0]?.path || "index.html";
    const entryMime = fileSpecs[0]?.content_type || mimeForPath(entryPath);
    let artEntry = state.projectArtifacts.find((a) => String(a.id).toLowerCase() === artId.toLowerCase());
    if (!artEntry) {
      artEntry = {
        id: artId,
        slug: artId,
        artifact_id: artId,
        title: cleanTitle,
        type: normType,
        url,
        entry_path: entryPath,
        mime_type: entryMime,
        created_at: now,
        updated_at: now,
        thread_ids: threadRootId ? [threadRootId] : [],
      };
      state.projectArtifacts.push(artEntry);
    } else {
      artEntry.title = cleanTitle;
      artEntry.type = normType;
      artEntry.url = url || artEntry.url;
      artEntry.entry_path = entryPath;
      artEntry.mime_type = entryMime;
      artEntry.updated_at = now;
      if (threadRootId && !artEntry.thread_ids.includes(threadRootId)) {
        artEntry.thread_ids.push(threadRootId);
      }
    }

    let viewEntry = null;
    if (pinAsCustomView) {
      viewEntry = state.customViews.find((v) => String(v.artifact_id || v.id).toLowerCase() === artId.toLowerCase());
      if (!viewEntry) {
        viewEntry = {
          id: artId,
          artifact_id: artId,
          title: cleanTitle,
          listing_key: typeof listingKey === "string" && listingKey.trim() ? listingKey.trim() : normType,
          added_at: now,
          created_at: now,
          ordinary: false,
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        };
        state.customViews.push(viewEntry);
      } else {
        viewEntry.title = cleanTitle;
        if (typeof listingKey === "string" && listingKey.trim()) viewEntry.listing_key = listingKey.trim();
      }
    }

    project.updated_at = now;
    persistState(project);
    changed();
    if (threadRootId && state.threads[threadRootId]) {
      emitSse(chanId, "channel_message_updated", threadRootView(project, state, state.threads[threadRootId]), {
        threadRootId,
      });
    }
    return { artifact: artEntry, view: viewEntry };
  }

  function readProjectArtifactBytes(project, artEntry) {
    if (!artEntry) return null;
    const entryPath = artEntry.entry_path || "index.html";
    const artSvc = typeof getArtifactService === "function" ? getArtifactService() : null;
    if (artSvc?.artifacts && typeof artSvc.artifacts.readFileOf === "function") {
      const fromSvc = artSvc.artifacts.readFileOf(artEntry.id, entryPath)
        || artSvc.artifacts.readFileOf(artEntry.id, "index.html")
        || artSvc.artifacts.readFileOf(artEntry.id, "project/index.html");
      if (fromSvc) return { data: fromSvc, mime: artEntry.mime_type || mimeForPath(entryPath) };
    }
    const base = path.join(projectFallbackArtifactsDir(project.uuid), artEntry.id);
    for (const rel of [entryPath, "index.html", "project/index.html"]) {
      const clean = sanitizeRelativePath(rel);
      if (!clean) continue;
      const full = path.resolve(base, clean);
      if (full.startsWith(path.resolve(base) + path.sep) && fs.existsSync(full)) {
        return { data: fs.readFileSync(full), mime: artEntry.mime_type || mimeForPath(clean) };
      }
    }
    return null;
  }

  // ── P2-1：PR 面板（缓存 gh pr list + 线程 worktree 分支关联） ──
  const PR_CACHE_TTL_MS = 15_000;

  function discoverProjectPullRequests(project, state, { force = false } = {}) {
    const threads = Object.values(state.threads || {});
    const findLinkedThread = (branch, prUrl) => {
      if (branch) {
        const byBranch = threads.find((t) => t.worktreeBranch && t.worktreeBranch === branch);
        if (byBranch) return byBranch;
      }
      if (prUrl) {
        const byUrl = threads.find((t) =>
          String(t.openingBody || "").includes(prUrl) ||
          (t.messages || []).some((m) => String(m.body || "").includes(prUrl)),
        );
        if (byUrl) return byUrl;
      }
      return null;
    };

    const normalizePrItem = (raw, fallbackRepo = "") => {
      const rawState = String(raw?.state || "OPEN").toUpperCase();
      const group = rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : "open";
      const branch = String(raw?.branch || raw?.headRefName || "").trim();
      const url = String(raw?.url || "").trim();
      const linked = findLinkedThread(branch, url);
      return {
        source_host: String(raw?.source_host || "github.com"),
        repo: String(raw?.repo || fallbackRepo || "local/repo"),
        number: Number(raw?.number) || 0,
        title: String(raw?.title || "").trim(),
        state: rawState,
        group,
        url,
        branch: branch || undefined,
        is_draft: Boolean(raw?.is_draft ?? raw?.isDraft),
        author: typeof raw?.author === "string" ? raw.author : (raw?.author?.login || ""),
        live: raw?.live !== false,
        kind: raw?.kind || "pull_request",
        updated_at: String(raw?.updated_at || raw?.updatedAt || nowIso()),
        ...(raw?.thread_root_id ? { thread_root_id: raw.thread_root_id } : linked ? { thread_root_id: linked.id } : {}),
        ...(raw?.session_id ? { session_id: raw.session_id } : linked ? { session_id: linked.sessionId } : {}),
      };
    };

    if (typeof pullRequestsProvider === "function") {
      return (pullRequestsProvider(project, state) || [])
        .filter((item) => isRecord(item))
        .map((item) => normalizePrItem(item));
    }

    const items = [];
    const seenKeys = new Set();
    const workspaces = collectProjectWorkspaces(state);
    for (const dir of workspaces) {
      const gitMeta = readGitMetadata(dir);
      if (!gitMeta) continue;
      const slug = `${gitMeta.owner}/${gitMeta.name}`;
      const cached = pullRequestsCache.get(dir);
      let rawList = null;
      if (!force && cached && Date.now() - cached.at < PR_CACHE_TTL_MS) {
        rawList = cached.items;
      } else {
        try {
          const out = execFileSync(
            "gh",
            ["pr", "list", "--state", "all", "--limit", "30", "--json", "number,title,state,url,headRefName,updatedAt,isDraft,author"],
            { cwd: dir, encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "pipe"] },
          );
          const parsed = JSON.parse(out || "[]");
          rawList = Array.isArray(parsed) ? parsed : [];
        } catch {
          rawList = [];
        }
        pullRequestsCache.set(dir, { at: Date.now(), items: rawList });
      }
      for (const raw of rawList) {
        const pr = normalizePrItem(raw, slug);
        const key = `${pr.repo.toLowerCase()}#${pr.number}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        items.push(pr);
      }
    }
    items.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || b.number - a.number);
    return items;
  }

  // ── P2-2：深合并 own_settings 与线程分组辅助 ───────────────────
  function deepMergeRecords(base, patch) {
    const out = isRecord(base) ? { ...base } : {};
    if (!isRecord(patch)) return out;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (isRecord(v) && isRecord(out[k])) {
        out[k] = deepMergeRecords(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  // ── P2-3：导入已有 Chat 或本机 Claude Code CLI 会话 ────────────
  function readLocalCliSessionTranscript(sessionId) {
    if (!sessionId || !/^[A-Za-z0-9_-]{4,128}$/.test(sessionId)) return null;
    if (typeof localSessionsProvider === "function") {
      const provided = localSessionsProvider(sessionId);
      if (provided && isRecord(provided)) return provided;
    }
    const roots = [];
    if (codeConfigDir) roots.push(path.join(codeConfigDir, "projects"));
    roots.push(path.join(os.homedir(), ".claude", "projects"));
    const targetName = `${sessionId}.jsonl`;
    for (const root of [...new Set(roots)]) {
      if (!fs.existsSync(root)) continue;
      let dirs = [];
      try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const filePath = path.join(root, entry.name, targetName);
        if (!fs.existsSync(filePath)) continue;
        try {
          const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
          const messages = [];
          let cwd = "";
          let title = "";
          for (const line of lines.slice(-200)) {
            let rec;
            try { rec = JSON.parse(line); } catch { continue; }
            if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
            const role = rec.type === "user" ? "user" : rec.type === "assistant" ? "assistant" : null;
            if (!role) continue;
            const content = rec.message?.content ?? rec.content;
            let text = "";
            if (typeof content === "string") {
              text = content.trim();
            } else if (Array.isArray(content)) {
              text = content
                .filter((b) => b?.type === "text" && typeof b.text === "string")
                .map((b) => b.text)
                .join("\n")
                .trim();
            }
            if (!text) continue;
            if (!title && role === "user") title = summarizePreview(text);
            messages.push({ role, body: text, created_at: rec.timestamp || nowIso() });
          }
          return {
            kind: "local_session",
            sourceKey: `local_session:${sessionId}`,
            cliSessionId: sessionId,
            title: title || `Imported session ${sessionId.slice(0, 8)}`,
            cwd,
            messages,
          };
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  function resolveImportSource(rawInput) {
    const src = isRecord(rawInput?.source) ? rawInput.source : rawInput;
    if (!src) return null;
    const kindHint = typeof src === "object" ? String(src.kind || src.type || "").toLowerCase() : "";
    const rawId = typeof src === "string"
      ? src.trim()
      : String(src.conversation_uuid || src.chat_uuid || src.session_id || src.id || src.uuid || "").trim();
    if (!rawId) return null;

    if (kindHint !== "local_session" && conversations && typeof conversations.get === "function") {
      const conv = conversations.get(rawId);
      if (conv) {
        const messages = [];
        if (Array.isArray(conv.turns) && conv.turns.length) {
          for (const turn of conv.turns) {
            if (typeof turn?.prompt === "string" && turn.prompt.trim()) {
              messages.push({ role: "user", body: turn.prompt.trim(), created_at: turn.created_at || conv.created_at || nowIso() });
            }
            if (typeof turn?.text === "string" && turn.text.trim()) {
              messages.push({ role: "assistant", body: turn.text.trim(), created_at: turn.updated_at || conv.updated_at || nowIso() });
            }
          }
        } else if (Array.isArray(conv.chat_messages) && conv.chat_messages.length) {
          for (const m of conv.chat_messages) {
            const role = m?.sender === "human" || m?.role === "user" ? "user" : "assistant";
            const text = typeof m?.text === "string"
              ? m.text.trim()
              : Array.isArray(m?.content)
                ? m.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n").trim()
                : "";
            if (text) messages.push({ role, body: text, created_at: m.created_at || nowIso() });
          }
        }
        return {
          kind: "chat",
          sourceKey: `chat:${conv.uuid}`,
          cliSessionId: null,
          title: (typeof conv.name === "string" && conv.name.trim()) || summarizePreview(messages[0]?.body) || "Imported chat",
          cwd: "",
          messages,
        };
      }
    }

    const cli = readLocalCliSessionTranscript(rawId);
    if (cli) return cli;

    if (isRecord(rawInput) && Array.isArray(rawInput.messages) && rawInput.messages.length) {
      const messages = rawInput.messages
        .filter((m) => isRecord(m) && typeof m.body === "string" && m.body.trim())
        .map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          body: m.body.trim(),
          created_at: m.created_at || nowIso(),
        }));
      if (messages.length) {
        return {
          kind: kindHint || "inline",
          sourceKey: `${kindHint || "inline"}:${rawId}`,
          cliSessionId: typeof rawInput.cli_session_id === "string" ? rawInput.cli_session_id : null,
          title: String(rawInput.title || summarizePreview(messages[0]?.body) || "Imported thread").trim(),
          cwd: typeof rawInput.cwd === "string" ? rawInput.cwd.trim() : "",
          messages,
        };
      }
    }
    return null;
  }

  function findAlreadyImported(sourceKey) {
    if (!sourceKey) return null;
    for (const proj of projects.values()) {
      const st = ensureProjectState(proj);
      const rec = st.importedSources?.[sourceKey];
      if (rec && st.threads[rec.thread_root_id]) {
        return {
          project: proj,
          state: st,
          channelId: channelIdForUuid(proj.uuid),
          thread: st.threads[rec.thread_root_id],
        };
      }
    }
    return null;
  }

  // ── P2-4：项目级插件元数据合并 ────────────────────────────────
  function resolvePluginList(state) {
    const defaultSet = new Set(state.config.default_plugin_ids || []);
    const memberSet = new Set(state.config.member_plugin_ids || []);
    const allIds = [...new Set([...defaultSet, ...memberSet])];
    return allIds.map((id) => {
      const meta = installedPlugins && typeof installedPlugins.get === "function" ? installedPlugins.get(id) : null;
      return {
        id,
        plugin_id: id,
        name: meta?.name || meta?.display_name || id,
        description: meta?.description || "",
        version: meta?.version || undefined,
        is_default: defaultSet.has(id),
        is_member: memberSet.has(id),
        installed: Boolean(meta),
        reviewed: true,
      };
    });
  }

  // ── 定时 Routine 调度器（时区感知） ────────────────────────────
  const routineTimer = setInterval(() => {
    if (closed || !triggers.length) return;
    const now = new Date();
    let dirty = false;
    for (const trig of triggers) {
      if (!trig.enabled) continue;
      const project = resolveProjectByKey(projects, trig.hearth_channel_id);
      if (!project) continue;
      const state = ensureProjectState(project);
      if (state.pausedAt) continue;

      let shouldFire = false;
      if (trig.run_once_at) {
        if (!trig.last_fired_at && Date.parse(trig.run_once_at) <= now.getTime()) {
          shouldFire = true;
          trig.enabled = false;
          trig.ended_reason = "run_once_fired";
        }
      } else if (trig.cron_expression) {
        const tz = extractCronTimezone(trig.cron_expression).timezone || trig.timezone || localTimeZone();
        const parts = datePartsInTimeZone(now, tz);
        const minuteKey = `${tz}:${parts.month}-${parts.dom}-${parts.hour}-${parts.minute}`;
        if (trig._lastMinuteKey !== minuteKey && cronMatchesDate(trig.cron_expression, now)) {
          shouldFire = true;
          trig._lastMinuteKey = minuteKey;
        }
      }

      if (shouldFire) {
        trig.last_fired_at = now.toISOString();
        trig.updated_at = trig.last_fired_at;
        dirty = true;
        const prompt = trig.prompt || trig.job_config?.ccr?.events?.[0]?.data?.message?.content || "";
        if (prompt) {
          void scheduleSessionTurn(project, state, "coordinator", null, `[Scheduled Routine: ${trig.name}]\n${prompt}`);
        }
      }
    }
    if (dirty) saveTriggers();
  }, ROUTINE_POLL_MS);
  routineTimer.unref?.();

  // ── Hearthbot 内部回环 IPC 处理（仅限子进程 MCP 调用） ────────
  function verifyIpcToken(req) {
    if (req.headers.origin !== undefined) return false;
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (!auth.startsWith("Bearer ")) return false;
    const supplied = Buffer.from(auth.slice(7));
    const expected = Buffer.from(ipcToken);
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  function handleHearthbotIpc(req, res, url) {
    if (!url.pathname.startsWith("/__claude_local/hearthbot/")) return false;
    if (req.method !== "POST") return json(res, { error: "Method not allowed" }, 405), true;
    if (!verifyIpcToken(req)) return json(res, { error: "Unauthorized" }, 403), true;

    const action = decodeURIComponent(url.pathname.slice("/__claude_local/hearthbot/".length));
    readBody(req, async (raw) => {
      try {
        const body = decodeJsonBody(req, raw);
        const args = isRecord(body.arguments) ? body.arguments : {};
        const project = resolveProjectByKey(projects, body.channel_id);
        if (!project) return json(res, { error: "Project not found" }, 404);
        const state = ensureProjectState(project);
        const chanId = channelIdForUuid(project.uuid);
        const callerSessionId = String(body.session_id || state.coordinatorSessionId);
        const callerThreadId = body.thread_root_id ? String(body.thread_root_id) : null;

        if (action === "start_thread") {
          const title = String(args.title || "").trim();
          const prompt = String(args.prompt || "").trim();
          if (!title || !prompt) return json(res, { error: "title and prompt are required" }, 400);
          const thread = createWorkerThread(project, state, {
            title,
            prompt,
            cwd: typeof args.cwd === "string" ? args.cwd : "",
            worktree: args.worktree === true,
            model: typeof args.model === "string" ? args.model : null,
            effortLevel: typeof args.effort_level === "string" ? args.effort_level : null,
            createdByAccount: false,
          });
          return json(res, {
            ok: true,
            thread_id: thread.id,
            session_id: thread.sessionId,
            title: thread.title,
            cwd: thread.cwd || null,
            worktree_branch: thread.worktreeBranch || null,
          });
        }

        if (action === "message_thread") {
          const ref = String(args.thread_id || "").trim();
          const text = String(args.message || "").trim();
          const thread = state.threads[ref] || Object.values(state.threads).find((t) => t.sessionId === ref);
          if (!thread) return json(res, { error: "Thread not found" }, 404);
          if (!text) return json(res, { error: "message is required" }, 400);
          const msgId = makeMessageId(chanId);
          const msgRow = {
            id: msgId,
            channel_id: chanId,
            thread_root_id: thread.id,
            in_timeline: false,
            created_at: nowIso(),
            author_session_id: callerSessionId,
            server_notice: true,
            body: JSON.stringify({
              text,
              kind: "activity",
              tool: "send_message",
              content: text,
              direction: "received",
            }),
          };
          thread.messages.push(msgRow);
          thread.lastActivityAt = msgRow.created_at;
          persistState(project);
          emitSse(chanId, "channel_message", msgRow, { threadRootId: thread.id });
          void scheduleSessionTurn(project, state, "thread", thread, text);
          return json(res, { ok: true, thread_id: thread.id, message_id: msgId });
        }

        if (action === "stop_thread") {
          const ref = String(args.thread_id || "").trim();
          const thread = state.threads[ref] || Object.values(state.threads).find((t) => t.sessionId === ref);
          if (!thread) return json(res, { error: "Thread not found" }, 404);
          const stopped = interruptSession(thread.sessionId);
          emitSse(chanId, "session_activity", {
            session_id: thread.sessionId,
            thread_root_id: thread.id,
            working: false,
            at: nowIso(),
          }, { threadRootId: thread.id });
          emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
          return json(res, { ok: true, thread_id: thread.id, stopped });
        }

        if (action === "create_routine") {
          const name = String(args.name || "").trim();
          const prompt = String(args.prompt || "").trim();
          if (!name || !prompt) return json(res, { error: "name and prompt are required" }, 400);
          if (!args.cron_expression && !args.run_once_at) {
            return json(res, { error: "cron_expression or run_once_at is required" }, 400);
          }
          const created = createRoutineRecord(project, state, {
            name,
            prompt,
            cron_expression: args.cron_expression,
            run_once_at: args.run_once_at,
            timezone: args.timezone,
            enabled: args.enabled !== false,
          }, { postNotice: true, callerSessionId });
          return json(res, { ok: true, routine: created, trigger: created });
        }

        if (action === "list_routines") {
          const list = triggers
            .filter((t) => t.hearth_channel_id === chanId)
            .map(routineView);
          return json(res, { ok: true, routines: list, triggers: list });
        }

        if (action === "update_routine") {
          const rid = String(args.routine_id || args.trigger_id || "").trim();
          const hit = triggers.find((t) => t.id === rid && t.hearth_channel_id === chanId);
          if (!hit) return json(res, { error: "Routine not found" }, 404);
          if (typeof args.name === "string" && args.name.trim()) hit.name = args.name.trim().slice(0, 120);
          if (typeof args.prompt === "string") hit.prompt = args.prompt;
          if (typeof args.enabled === "boolean") hit.enabled = args.enabled;
          if (typeof args.timezone === "string" && args.timezone.trim()) hit.timezone = args.timezone.trim();
          if (typeof args.cron_expression === "string" && args.cron_expression.trim()) {
            hit.cron_expression = normalizeCronExpression(args.cron_expression, hit.timezone || localTimeZone());
            hit.timezone = extractCronTimezone(hit.cron_expression).timezone || hit.timezone || localTimeZone();
          }
          hit.updated_at = nowIso();
          saveTriggers();
          return json(res, { ok: true, routine: routineView(hit) });
        }

        if (action === "delete_routine") {
          const rid = String(args.routine_id || args.trigger_id || "").trim();
          const before = triggers.length;
          triggers = triggers.filter((t) => !(t.id === rid && t.hearth_channel_id === chanId));
          if (triggers.length === before) return json(res, { error: "Routine not found" }, 404);
          saveTriggers();
          return json(res, { ok: true, deleted: true, routine_id: rid });
        }

        if (action === "switch_model") {
          const model = String(args.model || "").trim();
          if (!model) return json(res, { error: "model is required" }, 400);
          const scope = ["coordinator", "threads", "both"].includes(args.scope) ? args.scope : "both";
          const effort = typeof args.effort_level === "string" && args.effort_level.trim() ? args.effort_level.trim() : null;
          if (scope === "coordinator" || scope === "both") {
            state.config.channel_session_model = model;
            if (effort) state.config.channel_session_effort_level = effort;
            emitSse(chanId, "session_model", { session_id: state.coordinatorSessionId, thread_root_id: null, model });
          }
          if (scope === "threads" || scope === "both") {
            state.config.default_model = model;
            if (effort) state.config.default_effort_level = effort;
          }
          project.updated_at = nowIso();
          persistState(project);
          changed();
          return json(res, { ok: true, model, scope, effort_level: effort });
        }

        if (action === "add_repo") {
          const raw = String(args.path_or_url || "").trim();
          if (!raw) return json(res, { error: "path_or_url is required" }, 400);
          let targetUrl = raw;
          let explicitDir = null;
          const expanded = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
          if ((path.isAbsolute(expanded) || raw.startsWith("~")) && fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
            const resolved = path.resolve(expanded);
            dynamicLocalDirs.add(resolved);
            const { pathToRepo } = discoverLocalRepos({ force: true });
            const repoObj = pathToRepo.get(resolved);
            if (repoObj?.html_url) targetUrl = repoObj.html_url;
            explicitDir = resolved;
          }
          if (!state.config.default_source_urls.includes(targetUrl)) {
            state.config.default_source_urls = [...state.config.default_source_urls, targetUrl];
          }
          syncProjectWorkspaceFromSources(state, explicitDir ? { explicitWorkspaceDir: explicitDir } : {});
          project.updated_at = nowIso();
          persistState(project);
          changed();
          return json(res, {
            ok: true,
            url: targetUrl,
            workspace_dir: state.config.workspace_dir,
            default_source_urls: state.config.default_source_urls,
          });
        }

        if (action === "update_project_settings") {
          if (typeof args.name === "string" && args.name.trim()) project.name = args.name.trim().slice(0, 1024);
          if (typeof args.description === "string") project.description = args.description.trim().slice(0, 4096);
          if (typeof args.instructions === "string") {
            const trimmed = args.instructions.slice(0, MAX_SYSTEM_PROMPT_BYTES);
            state.config.system_prompt_addendum = trimmed;
            project.prompt_template = trimmed;
          }
          if (typeof args.permission_mode === "string" && SAFE_PERMISSION_MODES.has(args.permission_mode)) {
            state.config.permission_mode = args.permission_mode;
          }
          if (typeof args.use_worktree === "boolean") {
            state.config.use_worktree = args.use_worktree;
          }
          project.updated_at = nowIso();
          persistState(project);
          changed();
          return json(res, { ok: true, channel: channelView(project), config: state.config });
        }

        if (action === "publish_project_artifact") {
          const out = createOrUpdateProjectArtifact(project, state, {
            slug: typeof args.slug === "string" ? args.slug : "",
            title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Project view",
            type: typeof args.type === "string" && args.type.trim() ? args.type.trim() : "html",
            html: typeof args.html === "string" ? args.html : "",
            files: Array.isArray(args.files) ? args.files : null,
            threadRootId: callerThreadId,
            pinAsCustomView: args.pin_as_custom_view !== false,
          });
          return json(res, {
            ok: true,
            slug: out.artifact.slug,
            artifact_id: out.artifact.artifact_id,
            url: out.artifact.url,
            artifact: out.artifact,
            view: out.view,
          });
        }

        if (action === "list_threads") {
          const includeResolved = args.include_resolved !== false;
          const items = Object.values(state.threads)
            .filter((t) => includeResolved || !t.resolvedAt)
            .sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)))
            .map((t) => ({
              thread_id: t.id,
              session_id: t.sessionId,
              title: t.title,
              status: t.resolvedAt ? "resolved" : activeRuns.has(t.sessionId) ? "working" : "idle",
              preview: t.preview || "",
              reply_count: t.messages.length,
              cwd: t.cwd || null,
              worktree_branch: t.worktreeBranch || null,
              resolved_at: t.resolvedAt || null,
            }));
          return json(res, { threads: items });
        }

        if (action === "read_thread") {
          const ref = String(args.thread_id || "").trim();
          const thread = state.threads[ref] || Object.values(state.threads).find((t) => t.sessionId === ref);
          if (!thread) return json(res, { error: "Thread not found" }, 404);
          const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
          return json(res, {
            thread_id: thread.id,
            title: thread.title,
            status: thread.resolvedAt ? "resolved" : activeRuns.has(thread.sessionId) ? "working" : "idle",
            messages: thread.messages.slice(-limit),
          });
        }

        if (action === "rename_thread") {
          const ref = String(args.thread_id || "").trim();
          const title = String(args.title || "").trim().slice(0, 200);
          const thread = state.threads[ref] || Object.values(state.threads).find((t) => t.sessionId === ref);
          if (!thread || !title) return json(res, { error: "Thread or title invalid" }, 400);
          thread.title = title;
          persistState(project);
          emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
          return json(res, { ok: true, thread_id: thread.id, title });
        }

        if (action === "set_thread_resolved") {
          const ref = String(args.thread_id || "").trim();
          const thread = state.threads[ref] || Object.values(state.threads).find((t) => t.sessionId === ref);
          if (!thread) return json(res, { error: "Thread not found" }, 404);
          thread.resolvedAt = args.resolved === false ? null : nowIso();
          persistState(project);
          emitSse(chanId, "thread_resolved", {
            thread_root_id: thread.id,
            resolved_at: thread.resolvedAt,
          });
          emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
          return json(res, { ok: true, thread_id: thread.id, resolved_at: thread.resolvedAt });
        }

        if (action === "post_message") {
          const text = String(args.body || "").trim();
          if (!text) return json(res, { error: "body is required" }, 400);
          const targetThreadId = args.thread_id ? String(args.thread_id) : callerThreadId;
          const targetThread = targetThreadId ? state.threads[targetThreadId] : null;
          const msgId = makeMessageId(chanId);
          const msgRow = {
            id: msgId,
            channel_id: chanId,
            thread_root_id: targetThread ? targetThread.id : msgId,
            in_timeline: !targetThread,
            created_at: nowIso(),
            author_session_id: callerSessionId,
            body: text,
          };
          if (targetThread) {
            targetThread.messages.push(msgRow);
            targetThread.lastActivityAt = msgRow.created_at;
            targetThread.preview = summarizePreview(text);
          } else {
            state.messages.push(msgRow);
          }
          const run = activeRuns.get(callerSessionId);
          run?.postedBodies.add(text);
          persistState(project);
          emitSse(chanId, "channel_message", msgRow, { threadRootId: targetThread?.id || null });
          return json(res, { ok: true, message_id: msgId });
        }

        if (action === "read_memory") {
          if (args.path) {
            const item = readMemoryFile(project.uuid, String(args.path));
            if (!item) return json(res, { error: "Memory file not found" }, 404);
            return json(res, item);
          }
          return json(res, { files: listMemoryFiles(project.uuid).map(({ relPath, ...rest }) => rest) });
        }

        if (action === "update_memory") {
          const result = writeMemoryFile(project.uuid, args.path || "MEMORY.md", args.content, {
            mode: args.mode === "append" ? "append" : "replace",
          });
          if (result.error) return json(res, { error: result.error }, result.status || 400);
          return json(res, { ok: true, memory: result.item });
        }

        if (action === "ask_decision") {
          const result = createDecisionCard(project, state, {
            sessionId: callerSessionId,
            threadRootId: callerThreadId,
            question: args.question,
            context: args.context,
            reason: args.reason,
            recommended: args.recommended,
            options: args.options,
          });
          if (result.error) return json(res, { error: result.error }, 400);
          return json(res, { ok: true, decision_id: result.decision_id });
        }

        if (action === "close_decision") {
          const decId = String(args.decision_id || "").trim();
          const result = resolveDecision(project, state, decId, {
            optionIndex: typeof args.option_index === "number" ? args.option_index : undefined,
            by: "session",
            withdraw: args.withdraw === true || typeof args.option_index !== "number",
          });
          if (result.error) return json(res, { error: result.error }, result.status || 400);
          return json(res, { ok: true, decision_id: decId });
        }

        if (action === "approve_tool") {
          const toolName = String(args.tool_name || "");
          const input = isRecord(args.input) ? args.input : {};
          const mode = state.config.permission_mode || "auto";
          const alwaysSet = sessionAlwaysAllow.get(callerSessionId);
          const autoApproved =
            toolName.startsWith(`mcp__${PROJECT_MCP_SERVER_NAME}__`) ||
            toolName.startsWith("mcp__hearthbot__") ||
            READ_ONLY_TOOLS.has(toolName) ||
            mode === "bypassPermissions" ||
            alwaysSet?.has(toolName) ||
            ((mode === "auto" || mode === "acceptEdits") && EDIT_TOOLS.has(toolName));

          if (autoApproved) {
            return json(res, { behavior: "allow", updatedInput: input });
          }

          const requestId = makeId("perm");
          const decisionPromise = new Promise((resolve) => {
            const timer = setTimeout(() => {
              pendingPermissions.delete(requestId);
              emitSse(chanId, "session_requires_action", {
                session_id: callerSessionId,
                thread_root_id: callerThreadId,
                in_own_chat: !callerThreadId,
                pending_actions: pendingActionsForSession(callerSessionId),
                at: nowIso(),
              }, { threadRootId: callerThreadId });
              resolve({ behavior: "deny", message: "Permission prompt timed out" });
            }, PERMISSION_WAIT_TIMEOUT_MS);
            timer.unref?.();
            pendingPermissions.set(requestId, {
              request_id: requestId,
              tool_use_id: typeof args.tool_use_id === "string" ? args.tool_use_id : requestId,
              session_id: callerSessionId,
              channel_id: chanId,
              thread_root_id: callerThreadId,
              tool_name: toolName,
              input,
              description: typeof args.description === "string" ? args.description : `Allow ${toolName}`,
              resolve,
              timer,
            });
          });

          emitSse(chanId, "session_requires_action", {
            session_id: callerSessionId,
            thread_root_id: callerThreadId,
            in_own_chat: !callerThreadId,
            pending_actions: pendingActionsForSession(callerSessionId),
            at: nowIso(),
          }, { threadRootId: callerThreadId });
          if (callerThreadId && state.threads[callerThreadId]) {
            emitSse(chanId, "channel_message_updated", threadRootView(project, state, state.threads[callerThreadId]), {
              threadRootId: callerThreadId,
            });
          }

          const verdict = await decisionPromise;
          return json(res, verdict);
        }

        return json(res, { error: `Unknown hearthbot action: ${action}` }, 404);
      } catch (error) {
        return json(res, { error: error?.message || "Internal error" }, 500);
      }
    });
    return true;
  }

  // ── 错误信封辅助（与官方前端解析器一致） ─────────────────────
  function channelNotFound(res) {
    return json(res, {
      type: "error",
      error: {
        type: "not_found_error",
        reason: "not_found",
        resource_type: "channel",
        message: "Project not found",
      },
    }, 404);
  }

  function invalidReason(res, status, reason, message = reason) {
    return json(res, {
      type: "error",
      error: { type: "invalid_request_error", reason, message },
    }, status);
  }

  // ── 主 HTTP / SSE 路由分发 ─────────────────────────────────
  function handleRequest(req, res, url, p) {
    const method = req.method;

    // 0. 本机 Git 仓库发现、GitHub 认证模拟、仓库权限核验与组织成员批量查询
    const wrapRepoWithStatus = (repo) => ({
      repo,
      status: {
        app_installed: true,
        ...(isRecord(repo?.status) ? repo.status : {}),
      },
    });
    if (/^\/api\/organizations\/[^/]+\/members\/display_info$/.test(p) && method === "GET") {
      return json(res, {
        data: [{
          account_uuid: account.uuid,
          display_name: account.name,
          full_name: account.name,
          avatar_image_url: null,
        }],
      }), true;
    }
    if (/^\/api\/organizations\/[^/]+\/members_v2$/.test(p) && method === "GET") {
      return json(res, {
        data: [{
          type: "member",
          member: {
            account: {
              uuid: account.uuid,
              full_name: account.name,
              display_name: account.name,
              email_address: account.email,
            },
          },
        }],
        has_more: false,
      }), true;
    }
    if (/^\/api\/organizations\/[^/]+\/sync\/github\/auth$/.test(p)) {
      if (method === "GET") {
        return json(res, {
          is_authenticated: true,
          connected: true,
          github_account_linked: true,
          user_login: "local",
          login: "local",
          ghe_connections: [],
        }), true;
      }
      if (method === "DELETE") return json(res, { ok: true }), true;
    }
    if (/^\/api\/organizations\/[^/]+\/(?:code\/repos|sync\/github\/repos)$/.test(p) && method === "GET") {
      const { repos } = discoverLocalRepos();
      const rawPage = url.searchParams.get("page");
      const rawPerPage = url.searchParams.get("per_page");
      let slice = repos;
      let isComplete = true;
      if (rawPage !== null) {
        const pageNum = Math.max(Number.parseInt(rawPage, 10) || 1, 1);
        const perPage = Math.min(Math.max(Number.parseInt(rawPerPage, 10) || 100, 1), 200);
        const start = (pageNum - 1) * perPage;
        const end = start + perPage;
        slice = repos.slice(start, end);
        isComplete = end >= repos.length;
      }
      const wrapped = slice.map(wrapRepoWithStatus);
      return json(res, {
        repos: wrapped,
        is_complete: isComplete,
        has_more: !isComplete,
        next_cursor: null,
        source_warnings: [],
        pagination: { has_more: !isComplete, next_cursor: null, total: repos.length, limit: Math.max(wrapped.length, 100), offset: 0 },
      }), true;
    }
    if (/^\/api\/organizations\/[^/]+\/code\/repos\/all$/.test(p) && method === "GET") {
      const { repos } = discoverLocalRepos();
      const wrapped = repos.map(wrapRepoWithStatus);
      return json(res, {
        repos: wrapped,
        is_complete: true,
        has_more: false,
        next_cursor: null,
        source_warnings: [],
        pagination: { has_more: false, next_cursor: null, total: repos.length, limit: Math.max(wrapped.length, 100), offset: 0 },
      }), true;
    }
    if (/^\/api\/organizations\/[^/]+\/code\/repos\/search$/.test(p) && method === "GET") {
      const rawQ = String(url.searchParams.get("q") || "").trim();
      const q = rawQ.toLowerCase();
      const managedWorktreesPrefix = path.resolve(rootDir) + path.sep;
      const pathHits = findLocalDirsForPathQuery(rawQ, managedWorktreesPrefix);
      let addedDynamic = false;
      for (const dir of pathHits) {
        if (!dynamicLocalDirs.has(dir)) {
          dynamicLocalDirs.add(dir);
          addedDynamic = true;
        }
      }
      const { repos, pathToRepo, pathByFullName } = discoverLocalRepos({ force: addedDynamic });
      const results = [];
      const seen = new Set();
      for (const dir of pathHits) {
        const hit = pathToRepo.get(path.resolve(dir));
        if (hit && !seen.has(hit.full_name.toLowerCase())) {
          seen.add(hit.full_name.toLowerCase());
          results.push(hit);
        }
      }
      const filtered = q
        ? repos.filter((r) => {
            const slug = r.full_name.toLowerCase();
            if (seen.has(slug)) return false;
            const localPath = (pathByFullName.get(slug) || "").toLowerCase();
            return (
              slug.includes(q) ||
              r.name.toLowerCase().includes(q) ||
              r.owner.login.toLowerCase().includes(q) ||
              (localPath && localPath.includes(q))
            );
          })
        : repos.filter((r) => !seen.has(r.full_name.toLowerCase()));
      for (const r of filtered) {
        seen.add(r.full_name.toLowerCase());
        results.push(r);
      }
      // 官方前端（c46118807 / cbf215181）要求搜索接口直接返回 Array<{ repo, status }>
      return json(res, results.map(wrapRepoWithStatus)), true;
    }
    if (/^\/api\/organizations\/[^/]+\/code\/repos\/resync$/.test(p) && method === "POST") {
      localReposCache = null;
      const { repos } = discoverLocalRepos({ force: true });
      return json(res, { ok: true, count: repos.length }), true;
    }
    const singleRepoMatch = /^\/api\/organizations\/[^/]+\/code\/repos\/([^/]+)\/([^/]+)$/.exec(p);
    if (singleRepoMatch && method === "GET") {
      let owner = "";
      let repoName = "";
      try {
        owner = decodeURIComponent(singleRepoMatch[1]);
        repoName = decodeURIComponent(singleRepoMatch[2]);
      } catch {
        return json(res, { error: "Invalid repo slug" }, 400), true;
      }
      const slug = `${owner}/${repoName}`.toLowerCase();
      const { repos } = discoverLocalRepos();
      const hit = repos.find((r) => r.full_name.toLowerCase() === slug);
      if (hit) return json(res, wrapRepoWithStatus(hit)), true;
      const cleanOwner = sanitizeRepoSegment(owner, "local");
      const cleanName = sanitizeRepoSegment(repoName, "repo");
      const syntheticUrl = `https://github.com/${cleanOwner}/${cleanName}`;
      const fallback = {
        id: stableRepoNumericId(slug),
        name: cleanName,
        full_name: `${cleanOwner}/${cleanName}`,
        owner: { login: cleanOwner },
        default_branch: "main",
        private: true,
        visibility: "private",
        html_url: syntheticUrl,
        clone_url: `${syntheticUrl}.git`,
        url: syntheticUrl,
        permissions: { admin: true, push: true, pull: true },
        status: { app_installed: true },
      };
      return json(res, wrapRepoWithStatus(fallback)), true;
    }
    if (p === "/v1/code/github/check-repository-access" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const list = Array.isArray(body.repos) ? body.repos : [];
        json(res, {
          github_account_linked: true,
          results: list.map((repo) => ({
            repo: String(repo),
            outcome: "REPOSITORY_ACCESS_OUTCOME_ALLOWED",
          })),
        });
      });
      return true;
    }
    if (p === "/v1/code/github/org-connection/installations-status" && method === "GET") {
      return json(res, {
        any_active: true,
        has_active_installation: true,
        setup_step: "ready",
        sso_hidden: false,
        installations: [{
          installation_id: "local",
          github_account_login: "local",
          github_account_type: "User",
          status: "active",
        }],
        ghe_configurations: [],
        org_connection: { status: "active" },
        connected: true,
        viewer: { login: "local" },
        viewer_github_token_missing: false,
      }), true;
    }
    if (p === "/v1/code/github/org-connection/link-check" && method === "POST") {
      return readBody(req, () => json(res, { linked: true, can_link: true, status: "linked" })), true;
    }
    if (p === "/v1/code/github/get-batch-branch-status" && method === "POST") {
      return readBody(req, () => json(res, { results: [], statuses: [] })), true;
    }
    if (p === "/v1/code/repository-trust" && method === "GET") {
      const { repos } = discoverLocalRepos();
      return json(res, {
        repositories: repos.map((r) => ({ repository: r.full_name, url: r.html_url, trusted: true })),
      }), true;
    }

    // 0.5 本机 BYOC 环境接口（/v1/environment_providers/* 与 /v1/environments*）
    if (/^\/v1\/environment_providers\/private\/organizations\/[^/]+\/environments$/.test(p) && method === "GET") {
      const envs = listLocalEnvironments({ includeArchived: false });
      return json(res, { environments: envs, data: envs, has_more: false }), true;
    }
    if (/^\/v1\/environment_providers\/private\/organizations\/[^/]+\/cloud\/create$/.test(p) && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const id = makeId("env");
        const at = nowIso();
        const created = {
          id,
          environment_id: id,
          name: typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "Local Environment",
          kind: "byoc",
          state: "active",
          created_at: at,
          updated_at: at,
          config: isRecord(body.config) ? body.config : {},
        };
        customEnvironments.push(created);
        saveEnvironments();
        json(res, { environment: created, ...created }, 201);
      });
      return true;
    }
    if (p === "/v1/environments") {
      if (method === "GET") {
        const includeArchived = url.searchParams.get("include_archived") === "true";
        const envs = listLocalEnvironments({ includeArchived });
        return json(res, { environments: envs, data: envs, has_more: false }), true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const id = makeId("env");
          const at = nowIso();
          const created = {
            id,
            environment_id: id,
            name: typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : "Local Environment",
            kind: "byoc",
            state: "active",
            created_at: at,
            updated_at: at,
            config: isRecord(body.config) ? body.config : {},
          };
          customEnvironments.push(created);
          saveEnvironments();
          json(res, { environment: created, ...created }, 201);
        });
        return true;
      }
    }
    const envItemMatch = /^\/v1\/environments\/([^/]+)(\/archive|\/work\/stats)?$/.exec(p);
    if (envItemMatch) {
      let envId = "";
      try { envId = decodeURIComponent(envItemMatch[1]); } catch { return json(res, { error: "Invalid environment id" }, 400), true; }
      if (envId === "bridge") return false;
      const envSub = envItemMatch[2] || "";
      const allEnvs = listLocalEnvironments({ includeArchived: true });
      const hit = allEnvs.find((e) => e.environment_id === envId || e.id === envId);
      if (!hit) return false;
      if (envSub === "/work/stats" && method === "GET") {
        return json(res, { active_sessions: activeRuns.size, queued_sessions: 0 }), true;
      }
      if (envSub === "/archive" && method === "POST") {
        if (envId !== DEFAULT_LOCAL_ENV_ID) {
          hit.state = "archived";
          hit.updated_at = nowIso();
          saveEnvironments();
        }
        return json(res, { environment: hit, ...hit }), true;
      }
      if (!envSub && method === "GET") return json(res, { environment: hit, ...hit }), true;
      if (!envSub && (method === "POST" || method === "PATCH")) {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (envId !== DEFAULT_LOCAL_ENV_ID) {
            if (typeof body.name === "string" && body.name.trim()) hit.name = body.name.trim().slice(0, 120);
            if (isRecord(body.config)) hit.config = { ...(hit.config || {}), ...body.config };
            hit.updated_at = nowIso();
            saveEnvironments();
          }
          json(res, { environment: hit, ...hit });
        });
        return true;
      }
      if (!envSub && method === "DELETE") {
        if (envId !== DEFAULT_LOCAL_ENV_ID) {
          customEnvironments = customEnvironments.filter((e) => e.environment_id !== envId);
          saveEnvironments();
        }
        return json(res, { ok: true }), true;
      }
    }

    // 1. 项目默认模型配置：/v1/code/channel_model_defaults
    if (p === "/v1/code/channel_model_defaults") {
      if (method === "GET") return json(res, { defaults: { ...modelDefaults } }), true;
      if (method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const next = isRecord(body.defaults) ? body.defaults : body;
          for (const k of ["channel_session_model", "default_model", "default_effort_level"]) {
            if (Object.hasOwn(next, k)) {
              modelDefaults[k] = typeof next[k] === "string" && next[k].trim() ? next[k].trim() : null;
            }
          }
          saveDefaults();
          json(res, { defaults: { ...modelDefaults } });
        });
        return true;
      }
    }

    // 2. 全局通知、辅助列表、心跳与全局频道 SSE
    if (p === "/v1/code/notifications" && method === "GET") {
      return json(res, { data: [], notifications: [], has_more: false, next_cursor: null }), true;
    }
    if (p === "/v1/code/notifications/summary" && method === "GET") {
      return json(res, { unread_count: 0, total_unread: 0, channels: {} }), true;
    }
    if (p === "/v1/code/notifications/mark_seen" && method === "POST") {
      return readBody(req, () => json(res, { ok: true })), true;
    }
    if (p === "/v1/code/connector-sign-ins:report" && method === "POST") {
      return readBody(req, () => json(res, { outcome: "skipped" })), true;
    }
    if (p === "/v1/code/sessions" && method === "GET" && url.searchParams.get("hearth_channel_id")) {
      const rawChannelId = url.searchParams.get("hearth_channel_id");
      const project = resolveProjectByKey(projects, rawChannelId);
      if (!project) {
        return json(res, { data: [], sessions: [], first_id: null, last_id: null, has_more: false }), true;
      }
      const state = ensureProjectState(project);
      const statusFilter = url.searchParams.getAll("statuses").filter(Boolean);
      const allSessions = [
        sessionView(project, state, "coordinator", null),
        ...Object.values(state.threads).map((t) => sessionView(project, state, "thread", t)),
      ]
        .filter((s) => !statusFilter.length || statusFilter.includes(s.session_status) || statusFilter.includes(s.status))
        .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 200);
      const page = allSessions.slice(0, limit);
      return json(res, {
        data: page,
        sessions: page,
        first_id: page[0]?.id ?? null,
        last_id: page.at(-1)?.id ?? null,
        has_more: allSessions.length > limit,
      }), true;
    }
    if (p === "/v1/code/sessions/heartbeat_check" && method === "POST") {
      return readBody(req, () => json(res, { alive: true, sessions: {} })), true;
    }
    if (p === "/v1/code/sessions/watch" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: caught_up\ndata: {}\n\n`);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(":keepalive\n\n"); } catch { clearInterval(ka); }
      }, SSE_KEEPALIVE_MS);
      ka.unref?.();
      req.on("close", () => clearInterval(ka));
      return true;
    }
    if (p === "/v1/code/spaces" && method === "GET") {
      return json(res, { data: [], spaces: [], has_more: false, next_cursor: null }), true;
    }
    if (p === "/v1/code/project-templates" && method === "GET") {
      return json(res, { data: [], templates: [], has_more: false }), true;
    }
    if (p === "/v1/code/runners/self-hosted/pools" && method === "GET") {
      return json(res, { data: [], pools: [], has_more: false, next_cursor: null }), true;
    }
    if (p === "/v1/code/environment-repositories" && method === "GET") {
      return json(res, { data: [], repositories: [], has_more: false }), true;
    }

    if (p === "/v1/code/channels/stream" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: caught_up\ndata: {}\n\n`);
      const client = {
        res,
        channelId: null,
        threadId: null,
        globalStream: true,
        keepalive: setInterval(() => {
          try { res.write(":keepalive\n\n"); } catch { removeSseClient(client); }
        }, SSE_KEEPALIVE_MS),
      };
      client.keepalive.unref?.();
      sseClients.add(client);
      req.on("close", () => removeSseClient(client));
      return true;
    }

    // 3. 线程导入检查、回报与全局记忆重置检查：/v1/code/channels/(thread_import_check|thread_import_report|memory_reset_check)
    if (p === "/v1/code/channels/memory_reset_check") {
      return readBody(req, () => json(res, { needs_reset: false, reset_required: false })), true;
    }
    if (p === "/v1/code/channels/thread_import_report" && method === "POST") {
      return readBody(req, () => json(res, { ok: true })), true;
    }
    if (p === "/v1/code/channels/thread_import_check") {
      if (method === "GET") {
        return json(res, { importable: false, attaches: false, supported: true, results: [] }), true;
      }
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const checkOne = (entry) => {
          const resolved = resolveImportSource(entry);
          if (!resolved) {
            return { importable: false, attaches: false, supported: true, refusal: "not_found" };
          }
          const moved = findAlreadyImported(resolved.sourceKey);
          if (moved) {
            return {
              importable: false,
              attaches: false,
              supported: true,
              moved_to_channel_id: moved.channelId,
              moved_to_thread_id: moved.thread.id,
              refusal: "already_moved",
            };
          }
          return {
            importable: true,
            attaches: true,
            supported: true,
            kind: resolved.kind,
            title: resolved.title,
            message_count: resolved.messages.length,
          };
        };
        if (Array.isArray(body.sources)) {
          const results = body.sources.map(checkOne);
          return json(res, {
            importable: results.some((r) => r.importable),
            attaches: results.some((r) => r.attaches),
            supported: true,
            results,
          });
        }
        const single = checkOne(body);
        json(res, { ...single, results: [single] });
      });
      return true;
    }

    // 4. 定时 Routine（全局 /v1/code/triggers*）
    const triggerMatch = /^\/v1\/code\/triggers(?:\/([^/]+))?$/.exec(p);
    if (triggerMatch) {
      const tid = triggerMatch[1] ? decodeURIComponent(triggerMatch[1]) : null;
      if (!tid && method === "GET") {
        return json(res, { data: triggers.map(routineView), has_more: false }), true;
      }
      if (!tid && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const chanId = channelIdForUuid(body.hearth_channel_id || body.channel_id || "");
          const project = resolveProjectByKey(projects, chanId);
          if (!project) return channelNotFound(res);
          const st = ensureProjectState(project);
          const view = createRoutineRecord(project, st, body, { postNotice: false });
          json(res, { trigger: view, routine: view }, 201);
        });
        return true;
      }
      if (tid && (method === "PATCH" || method === "PUT")) {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const hit = triggers.find((t) => t.id === tid);
          if (!hit) return json(res, { error: "Trigger not found" }, 404);
          if (typeof body.enabled === "boolean") hit.enabled = body.enabled;
          if (typeof body.name === "string" && body.name.trim()) hit.name = body.name.trim().slice(0, 120);
          if (typeof body.timezone === "string" && body.timezone.trim()) hit.timezone = body.timezone.trim();
          if (typeof body.cron_expression === "string" && body.cron_expression.trim()) {
            hit.cron_expression = normalizeCronExpression(body.cron_expression, hit.timezone || localTimeZone());
            hit.timezone = extractCronTimezone(hit.cron_expression).timezone || hit.timezone || localTimeZone();
          }
          if (typeof body.prompt === "string") hit.prompt = body.prompt;
          hit.updated_at = nowIso();
          saveTriggers();
          const view = routineView(hit);
          json(res, { trigger: view, routine: view });
        });
        return true;
      }
      if (tid && method === "DELETE") {
        const before = triggers.length;
        triggers = triggers.filter((t) => t.id !== tid);
        if (triggers.length === before) return json(res, { error: "Trigger not found" }, 404), true;
        saveTriggers();
        return json(res, { ok: true }), true;
      }
    }

    // 5. Filestore 暂存上传：/v1/filestore/fs/(create|remove)File
    if (p === "/v1/filestore/fs/createFile" || p === "/v1/filestore/fs/removeFile") {
      if (method !== "POST") return json(res, { error: "Method not allowed" }, 405), true;
      const fetchSite = typeof req.headers?.["sec-fetch-site"] === "string"
        ? req.headers["sec-fetch-site"].trim().toLowerCase()
        : "";
      const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim().toLowerCase() : "";
      const allowedOrigins = new Set(["https://claude.ai", "https://www.claude.ai", "https://claude.com", "https://www.claude.com"]);
      if (fetchSite === "cross-site" || (origin && !allowedOrigins.has(origin))) {
        return json(res, { error: "Forbidden origin" }, 403), true;
      }
      const auth = String(req.headers.authorization || "");
      const m = /^Bearer\s+(chan_\w+)$/i.exec(auth);
      const project = m ? resolveProjectByKey(projects, m[1]) : null;
      if (!project) return channelNotFound(res), true;
      readBody(req, (raw) => {
        if (p.endsWith("/removeFile")) {
          const body = decodeJsonBody(req, raw);
          const staged = sanitizeRelativePath(body.path);
          if (staged) {
            const full = path.resolve(projectStagedDir(project.uuid), staged);
            if (full.startsWith(path.resolve(projectStagedDir(project.uuid)) + path.sep)) {
              fs.rmSync(full, { force: true });
            }
          }
          return json(res, {});
        }
        const { params, filename, data } = parseMultipartUpload(req, raw);
        if (data.length > MAX_PROJECT_FILE_BYTES) {
          return invalidReason(res, 413, "file_too_large", "File exceeds 16 MiB limit");
        }
        const stagedPath = sanitizeRelativePath(params?.path || `${crypto.randomUUID()}-${path.basename(filename)}`);
        if (!stagedPath) return invalidReason(res, 400, "invalid_path");
        const dir = projectStagedDir(project.uuid);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const full = path.resolve(dir, stagedPath);
        if (!full.startsWith(path.resolve(dir) + path.sep)) return invalidReason(res, 400, "invalid_path");
        fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
        fs.writeFileSync(full, data, { mode: 0o600 });
        const fileUuid = crypto.randomUUID();
        const rawUploadPath = typeof params?.path === "string" && params.path.trim()
          ? params.path.trim()
          : `/${stagedPath}`;
        json(res, {
          ok: true,
          path: stagedPath,
          staged_upload_path: stagedPath,
          file_id: stagedPath,
          filename: path.basename(filename || stagedPath),
          size_bytes: data.length,
          // 对齐官方 cab497cfe `WW()` 与 c764de9f0 解析器：读取 `file.file.{uuid, size}`
          file: {
            file: {
              uuid: fileUuid,
              path: rawUploadPath,
              size: data.length,
            },
          },
        });
      });
      return true;
    }

    // 6. 项目 Auto-Memory 独立路由：
    //    官方客户端调用 /v1/code/memory/channel/:chanId(/member)?/memories(/:memId)?，同时兼容旧路径
    const memRoute = /^\/v1\/code\/memory\/channel\/([^/]+)(?:\/(member))?(?:\/(memories)(?:\/([^/]+))?|\/([^/]+))?$/.exec(p);
    if (memRoute) {
      let rawChan;
      let memId = null;
      const scope = memRoute[2] === "member" ? "member" : "shared";
      try {
        rawChan = decodeURIComponent(memRoute[1]);
        if (memRoute[4]) memId = decodeURIComponent(memRoute[4]);
        else if (memRoute[5]) memId = decodeURIComponent(memRoute[5]);
      } catch {
        return channelNotFound(res), true;
      }
      const project = resolveProjectByKey(projects, rawChan);
      if (!project) return channelNotFound(res), true;
      if (!memId) {
        if (method === "GET") {
          const pathPrefix = url.searchParams.get("path_prefix") || "";
          const rawDepth = url.searchParams.get("depth");
          const depth = rawDepth !== null && /^\d+$/.test(rawDepth) ? Number.parseInt(rawDepth, 10) : null;
          const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 200);
          const offset = Math.max(Number(url.searchParams.get("page")) || 0, 0);
          const all = listMemoryFiles(project.uuid, { scope, pathPrefix, depth })
            .map(({ relPath, ...rest }) => rest);
          const page = all.slice(offset, offset + limit);
          const hasMore = offset + limit < all.length;
          // 注意：官方前端按 `while (page !== undefined)` 翻页，无下一页时绝不能返回 next_page: null
          return json(res, hasMore ? { data: page, next_page: String(offset + limit) } : { data: page }), true;
        }
        if (method === "POST") {
          readBody(req, (raw) => {
            const body = decodeJsonBody(req, raw);
            const mustNotExist = body?.precondition?.type === "not_exists";
            const out = writeMemoryFile(project.uuid, body.path || "MEMORY.md", body.content, { scope, mustNotExist });
            if (out.error) return json(res, { error: out.error }, out.status || 400);
            json(res, out.item, 201);
          });
          return true;
        }
      } else {
        if (method === "GET") {
          const item = readMemoryFile(project.uuid, memId, { scope });
          return item ? json(res, item) : json(res, { error: "Memory not found" }, 404), true;
        }
        if (method === "POST" || method === "PUT" || method === "PATCH") {
          readBody(req, (raw) => {
            const body = decodeJsonBody(req, raw);
            const existing = readMemoryFile(project.uuid, memId, { scope });
            const targetPath = existing ? existing.path : (body.path || memId);
            const expectedSha = body?.precondition?.type === "content_sha256" && typeof body.precondition.content_sha256 === "string"
              ? body.precondition.content_sha256
              : null;
            const out = writeMemoryFile(project.uuid, targetPath, body.content, { scope, expectedSha });
            if (out.error) return json(res, { error: out.error }, out.status || 400);
            json(res, out.item);
          });
          return true;
        }
        if (method === "DELETE") {
          const expectedSha = url.searchParams.get("expected_content_sha256") || null;
          const result = deleteMemoryFile(project.uuid, memId, { scope, expectedSha });
          if (result.deleted) return json(res, { ok: true }), true;
          return json(res, { error: result.error || "Memory not found" }, result.status || 404), true;
        }
      }
      return false;
    }

    // 7. Hearth 会话控制路由：/v1/code/sessions/(cse_|session_)*（仅拦截归属本地项目的会话）
    const sessMatch = /^\/v1\/code\/sessions\/((?:cse|session)_[A-Za-z0-9_-]+)(\/.*)?$/.exec(p);
    if (sessMatch) {
      const rawSid = sessMatch[1];
      const sSub = sessMatch[2] || "";
      const owner = findSessionOwner(rawSid);
      if (!owner) return false;
      const { project, state, role, thread } = owner;
      const sid = role === "coordinator" ? state.coordinatorSessionId : thread.sessionId;
      const chanId = channelIdForUuid(project.uuid);
      const threadRootId = role === "thread" ? thread.id : null;

      if (!sSub && method === "GET") {
        const view = sessionView(project, state, role, thread);
        return json(res, { ...view, session: view }), true;
      }
      if (sSub === "/ping") {
        return json(res, {}), true;
      }
      if (sSub === "/events" && method === "GET") {
        const all = sessionEventLogs.get(sid) || [];
        const exclude = new Set(url.searchParams.getAll("exclude_types"));
        const desc = url.searchParams.get("sort_order") === "desc";
        const cursor = Number(url.searchParams.get("cursor") ?? (desc ? Infinity : 0));
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 500, 1), 1000);
        const filtered = all.filter((ev) => !exclude.has(ev.event_type) && (desc ? ev.sequence_num < cursor : ev.sequence_num > cursor));
        if (desc) filtered.reverse();
        const page = filtered.slice(0, limit);
        return json(res, {
          data: page,
          next_cursor: page.length < filtered.length ? String(page.at(-1)?.sequence_num) : null,
          resume_cursor: String(all.length),
        }), true;
      }
      if (sSub === "/events" && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const events = Array.isArray(body.events) ? body.events : [];
          for (const entry of events) {
            const payload = entry?.payload || entry;
            if (!isRecord(payload)) continue;
            if (payload.type === "control_request" && isRecord(payload.request)) {
              const reqObj = payload.request;
              if (reqObj.subtype === "interrupt") {
                interruptSession(sid);
              } else if (reqObj.subtype === "set_model" && typeof reqObj.model === "string" && reqObj.model.trim()) {
                if (role === "coordinator") state.config.channel_session_model = reqObj.model.trim();
                else thread.model = reqObj.model.trim();
                persistState(project);
                emitSse(chanId, "session_model", {
                  session_id: sid,
                  thread_root_id: threadRootId,
                  model: reqObj.model.trim(),
                }, { threadRootId });
              } else if (reqObj.subtype === "apply_flag_settings" && reqObj.settings?.effortLevel) {
                if (role === "coordinator") state.config.default_effort_level = String(reqObj.settings.effortLevel);
                else thread.effortLevel = String(reqObj.settings.effortLevel);
                persistState(project);
              }
            } else if (payload.type === "control_response" && isRecord(payload.response)) {
              const { request_id: reqId, response: resp } = payload.response;
              const waiter = reqId ? pendingPermissions.get(reqId) : null;
              if (waiter && waiter.session_id === sid) {
                clearTimeout(waiter.timer);
                pendingPermissions.delete(reqId);
                const allow = resp?.behavior === "allow";
                if (allow && Array.isArray(resp.updatedPermissions) && resp.updatedPermissions.length) {
                  let set = sessionAlwaysAllow.get(sid);
                  if (!set) { set = new Set(); sessionAlwaysAllow.set(sid, set); }
                  set.add(waiter.tool_name);
                }
                waiter.resolve(allow
                  ? { behavior: "allow", updatedInput: isRecord(resp.updatedInput) ? resp.updatedInput : waiter.input }
                  : { behavior: "deny", message: typeof resp?.message === "string" ? resp.message : "Denied by user" });
                emitSse(chanId, "session_requires_action", {
                  session_id: sid,
                  thread_root_id: threadRootId,
                  in_own_chat: !threadRootId,
                  pending_actions: pendingActionsForSession(sid),
                  at: nowIso(),
                }, { threadRootId });
                if (thread) {
                  emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
                }
              }
            }
          }
          json(res, {
            results: events.map((_, idx) => ({ event_id: `evt_${idx + 1}`, sequence_num: idx + 1 })),
          });
        });
        return true;
      }
      return false;
    }

    // 8. 频道主路由：/v1/code/channels(/:id(/...))?
    const match = /^\/v1\/code\/channels(?:\/([^/]+))?(\/.*)?$/.exec(p);
    if (!match) return false;
    let rawId = null;
    if (match[1]) {
      try { rawId = decodeURIComponent(match[1]); } catch { return channelNotFound(res), true; }
    }
    const sub = match[2] || "";

    // 列表与创建
    if (!rawId) {
      if (method === "GET") {
        const includeArchived = url.searchParams.get("include_archived") === "true";
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 500);
        const cursor = Math.max(Number(url.searchParams.get("cursor")) || 0, 0);
        const all = [...projects.values()]
          .filter((proj) => includeArchived || !proj.archived_at)
          .map(channelView)
          .sort((a, b) => String(b.last_activity_at).localeCompare(String(a.last_activity_at)));
        const page = all.slice(cursor, cursor + limit);
        const nextCursor = cursor + limit < all.length ? String(cursor + limit) : null;
        return json(res, {
          channels: page,
          data: page,
          items: page,
          has_more: nextCursor !== null,
          next_cursor: nextCursor,
        }), true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const idempKey = String(body.client_request_id || req.headers["idempotency-key"] || "").trim();
          if (idempKey) {
            for (const proj of projects.values()) {
              const st = ensureProjectState(proj);
              if (st.idempotency[idempKey]) {
                return json(res, { channel: channelView(proj), already_created: true }, 200);
              }
            }
          }
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return invalidReason(res, 400, "invalid_name", "Project name is required");
          }
          const at = nowIso();
          const settings = {};
          if (typeof body.icon === "string" && body.icon.length <= 64) settings.channel_icon = body.icon;
          if (typeof body.color === "string" && body.color.length <= 64) settings.channel_color = body.color;
          const project = {
            uuid: crypto.randomUUID(),
            name,
            description: typeof body.topic === "string" ? body.topic.trim().slice(0, 4096)
              : typeof body.description === "string" ? body.description.trim().slice(0, 4096) : "",
            prompt_template: typeof body.system_prompt_addendum === "string"
              ? body.system_prompt_addendum.slice(0, MAX_SYSTEM_PROMPT_BYTES) : "",
            is_private: body.visibility !== "public",
            is_starred: false,
            type: null,
            subtype: null,
            created_at: at,
            updated_at: at,
            archived_at: null,
            settings,
            docs: [],
            files: [],
          };
          projects.set(project.uuid, project);
          const state = ensureProjectState(project);
          if (typeof body.system_prompt_addendum === "string") {
            state.config.system_prompt_addendum = body.system_prompt_addendum.slice(0, MAX_SYSTEM_PROMPT_BYTES);
          }
          if (typeof body.default_environment_id === "string" && body.default_environment_id.trim()) {
            state.config.default_environment_id = body.default_environment_id.trim();
          }
          if (Array.isArray(body.default_source_urls)) {
            state.config.default_source_urls = [...new Set(
              body.default_source_urls.map((u) => String(u || "").trim()).filter(Boolean),
            )];
          }
          if (typeof body.workspace_dir === "string" && body.workspace_dir.trim()) {
            syncProjectWorkspaceFromSources(state, { explicitWorkspaceDir: body.workspace_dir.trim() });
          } else if (state.config.default_source_urls.length) {
            syncProjectWorkspaceFromSources(state);
          }
          if (idempKey) state.idempotency[idempKey] = true;
          persistState(project);
          changed();
          json(res, { channel: channelView(project) }, 201);
        });
        return true;
      }
      return false;
    }

    const project = resolveProjectByKey(projects, rawId);
    if (!project) return channelNotFound(res), true;
    const state = ensureProjectState(project);
    const chanId = channelIdForUuid(project.uuid);

    // 频道根资源 GET / PATCH / DELETE
    if (!sub) {
      if (method === "GET") {
        const view = channelView(project);
        const includeUnreviewed = url.searchParams.get("include_unreviewed_plugin_ids") === "true";
        const pluginExtra = includeUnreviewed
          ? {
              reviewed_plugin_ids: [...new Set([
                ...(state.config.default_plugin_ids || []),
                ...(state.config.member_plugin_ids || []),
              ])],
              unreviewed_plugin_ids: [],
            }
          : {};
        return json(res, { ...view, ...pluginExtra, channel: { ...view, ...pluginExtra } }), true;
      }
      if (method === "PATCH" || method === "PUT") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (body.name !== undefined) {
            const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
            if (!name) return invalidReason(res, 400, "invalid_name", "Project name is required");
            project.name = name;
          }
          if (typeof body.topic === "string") project.description = body.topic.trim().slice(0, 4096);
          else if (typeof body.description === "string") project.description = body.description.trim().slice(0, 4096);
          if (typeof body.icon === "string" && body.icon.length <= 64) {
            project.settings = { ...(project.settings || {}), channel_icon: body.icon };
          }
          if (typeof body.color === "string" && body.color.length <= 64) {
            project.settings = { ...(project.settings || {}), channel_color: body.color };
          }
          if (typeof body.disabled === "boolean") {
            state.pausedAt = body.disabled ? nowIso() : null;
            if (body.disabled) {
              interruptSession(state.coordinatorSessionId);
              for (const t of Object.values(state.threads)) interruptSession(t.sessionId);
            }
          }
          project.updated_at = nowIso();
          persistState(project);
          changed();
          const view = channelView(project);
          json(res, { ...view, channel: view });
        });
        return true;
      }
      if (method === "DELETE") {
        interruptSession(state.coordinatorSessionId);
        for (const t of Object.values(state.threads)) {
          interruptSession(t.sessionId);
          removeManagedWorktree(t);
        }
        triggers = triggers.filter((t) => t.hearth_channel_id !== chanId);
        saveTriggers();
        projectStates.delete(project.uuid);
        try { fs.rmSync(projectDir(project.uuid), { recursive: true, force: true }); } catch {}
        deleteProject(project.uuid);
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return true;
      }
      return false;
    }

    // 归档 / 取消归档 / 加入 / 退出
    if (sub === "/archive" || sub === "/unarchive") {
      if (method !== "POST") return false;
      readBody(req, () => {
        project.archived_at = sub === "/archive" ? nowIso() : null;
        if (sub === "/archive") project.is_starred = false;
        project.updated_at = nowIso();
        persistState(project);
        changed();
        json(res, { channel: channelView(project) });
      });
      return true;
    }
    if (sub === "/join" && method === "POST") {
      return json(res, { channel: channelView(project) }), true;
    }
    if (sub === "/leave" && method === "POST") {
      return invalidReason(res, 400, "cannot_leave_own_project", "Local single-user project cannot be left"), true;
    }

    // 项目配置：/config（所有字段均位于 config 对象内以对齐 c2be7acad，并保留顶层 default_environment_id 兼容）
    if (sub === "/config") {
      const configPayload = (threadsOffCount = undefined) => {
        const envId = state.config.default_environment_id || undefined;
        const lifecycle = state.config.thread_lifecycle || { quiet_after_days: null, auto_resolve_days: null };
        return {
          channel_id: chanId,
          default_environment_id: envId || DEFAULT_LOCAL_ENV_ID,
          config: {
            ...(envId ? { default_environment_id: envId } : {}),
            default_source_urls: Array.isArray(state.config.default_source_urls) ? state.config.default_source_urls : [],
            system_prompt_addendum: state.config.system_prompt_addendum || "",
            system_prompt_addendum_max_bytes: MAX_SYSTEM_PROMPT_BYTES,
            channel_session_model: state.config.channel_session_model || undefined,
            inherited_channel_session_model: effectiveModelFor(state, "coordinator"),
            channel_session_effort_level: state.config.channel_session_effort_level || undefined,
            channel_session_effort_offered: true,
            default_model: state.config.default_model || undefined,
            default_effort_level: state.config.default_effort_level || undefined,
            inherited_default_model: effectiveModelFor(state, "thread"),
            memory_sensitive_filter: Boolean(state.config.memory_sensitive_filter),
            use_account_memory: state.config.use_account_memory !== false,
            limit_auto_continue: Boolean(state.config.limit_auto_continue),
            allow_worker_chrome: Boolean(state.config.allow_worker_chrome),
            thread_lifecycle: {
              quiet_after_days: lifecycle.quiet_after_days ?? 7,
              auto_resolve_days: lifecycle.auto_resolve_days ?? 30,
              quiet_after_days_is_default: lifecycle.quiet_after_days === null,
              auto_resolve_days_is_default: lifecycle.auto_resolve_days === null,
            },
            workspace_dir: state.config.workspace_dir || "",
            permission_mode: state.config.permission_mode || "auto",
            use_worktree: Boolean(state.config.use_worktree),
            default_plugin_ids: Array.isArray(state.config.default_plugin_ids) ? state.config.default_plugin_ids : [],
            member_plugin_ids: Array.isArray(state.config.member_plugin_ids) ? state.config.member_plugin_ids : [],
          },
          ...(threadsOffCount !== undefined ? { threads_off_model_count: threadsOffCount } : {}),
        };
      };
      if (method === "GET") return json(res, configPayload()), true;
      if (method === "PATCH" || method === "PUT") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (body.clear_system_prompt_addendum === true) {
            state.config.system_prompt_addendum = "";
            project.prompt_template = "";
          } else if (typeof body.system_prompt_addendum === "string") {
            if (Buffer.byteLength(body.system_prompt_addendum, "utf8") > MAX_SYSTEM_PROMPT_BYTES) {
              return invalidReason(res, 400, "system_prompt_too_large", "Instructions exceed 32 KiB limit");
            }
            state.config.system_prompt_addendum = body.system_prompt_addendum;
            project.prompt_template = body.system_prompt_addendum;
          }
          if (body.clear_default_environment_id === true) state.config.default_environment_id = null;
          else if (typeof body.default_environment_id === "string") {
            state.config.default_environment_id = body.default_environment_id.trim() || null;
          }
          let reposTouched = false;
          if (body.clear_default_source_urls === true) {
            state.config.default_source_urls = [];
            reposTouched = true;
          } else if (Array.isArray(body.default_source_urls)) {
            state.config.default_source_urls = [...new Set(
              body.default_source_urls.map((u) => String(u || "").trim()).filter(Boolean),
            )];
            reposTouched = true;
          }
          if (Array.isArray(body.add_source_urls) && body.add_source_urls.length) {
            const merged = new Set(state.config.default_source_urls || []);
            for (const u of body.add_source_urls) {
              const s = String(u || "").trim();
              if (s) merged.add(s);
            }
            state.config.default_source_urls = [...merged];
            reposTouched = true;
          }
          if (Array.isArray(body.remove_source_urls) && body.remove_source_urls.length) {
            const drop = new Set(body.remove_source_urls.map((u) => String(u || "").trim().toLowerCase()));
            state.config.default_source_urls = (state.config.default_source_urls || []).filter(
              (u) => !drop.has(u.toLowerCase()),
            );
            reposTouched = true;
          }
          if (body.clear_channel_session_model) state.config.channel_session_model = null;
          else if (typeof body.channel_session_model === "string") state.config.channel_session_model = body.channel_session_model.trim() || null;
          if (body.clear_channel_session_effort_level) state.config.channel_session_effort_level = null;
          else if (typeof body.channel_session_effort_level === "string") state.config.channel_session_effort_level = body.channel_session_effort_level.trim() || null;
          if (body.clear_default_model) state.config.default_model = null;
          else if (typeof body.default_model === "string") state.config.default_model = body.default_model.trim() || null;
          if (body.clear_default_effort_level) state.config.default_effort_level = null;
          else if (typeof body.default_effort_level === "string") state.config.default_effort_level = body.default_effort_level.trim() || null;
          if (typeof body.memory_sensitive_filter === "boolean") state.config.memory_sensitive_filter = body.memory_sensitive_filter;
          if (typeof body.use_account_memory === "boolean") state.config.use_account_memory = body.use_account_memory;
          if (typeof body.limit_auto_continue === "boolean") state.config.limit_auto_continue = body.limit_auto_continue;
          if (typeof body.allow_worker_chrome === "boolean") state.config.allow_worker_chrome = body.allow_worker_chrome;
          if (!isRecord(state.config.thread_lifecycle)) {
            state.config.thread_lifecycle = { quiet_after_days: null, auto_resolve_days: null };
          }
          if (body.clear_quiet_after_days === true) state.config.thread_lifecycle.quiet_after_days = null;
          else if (typeof body.quiet_after_days === "number") state.config.thread_lifecycle.quiet_after_days = body.quiet_after_days;
          if (body.clear_auto_resolve_days === true) state.config.thread_lifecycle.auto_resolve_days = null;
          else if (typeof body.auto_resolve_days === "number") state.config.thread_lifecycle.auto_resolve_days = body.auto_resolve_days;

          if (typeof body.workspace_dir === "string") {
            syncProjectWorkspaceFromSources(state, { explicitWorkspaceDir: body.workspace_dir.trim() });
          } else if (reposTouched) {
            syncProjectWorkspaceFromSources(state);
          }
          if (typeof body.permission_mode === "string" && SAFE_PERMISSION_MODES.has(body.permission_mode)) {
            state.config.permission_mode = body.permission_mode;
          }
          if (typeof body.use_worktree === "boolean") state.config.use_worktree = body.use_worktree;
          if (Array.isArray(body.default_plugin_ids)) {
            state.config.default_plugin_ids = [...new Set(body.default_plugin_ids.map((id) => String(id || "").trim()).filter(Boolean))];
          }
          if (Array.isArray(body.member_plugin_ids)) {
            state.config.member_plugin_ids = [...new Set(body.member_plugin_ids.map((id) => String(id || "").trim()).filter(Boolean))];
          }

          let offCount;
          const targetThreadModel = typeof body.reset_threads_to_model === "string"
            ? body.reset_threads_to_model
            : body.switch_threads_to_model === true
              ? state.config.default_model
              : null;
          if (targetThreadModel) {
            let count = 0;
            for (const t of Object.values(state.threads)) {
              if (!t.resolvedAt && t.model !== targetThreadModel) {
                t.model = targetThreadModel;
                count += 1;
              }
            }
            offCount = count;
          }
          project.updated_at = nowIso();
          persistState(project);
          changed();
          json(res, configPayload(offCount));
        });
        return true;
      }
      return false;
    }

    // 重启总控 Worker：/worker/restart
    if (sub === "/worker/restart" && method === "POST") {
      readBody(req, () => {
        interruptSession(state.coordinatorSessionId);
        state.coordinatorCliSessionId = null;
        project.updated_at = nowIso();
        persistState(project);
        emitSse(chanId, "session_activity", {
          session_id: state.coordinatorSessionId,
          thread_root_id: null,
          working: false,
          at: nowIso(),
        });
        json(res, {
          ok: true,
          recycled: true,
          overview_session_id: state.coordinatorSessionId,
        });
      });
      return true;
    }

    // 项目用量汇总：/usage
    if (sub === "/usage" && method === "GET") {
      const u = state.usage || {};
      return json(res, {
        totals: {
          input_tokens: Number(u.input_tokens) || 0,
          output_tokens: Number(u.output_tokens) || 0,
          cache_read_tokens: Number(u.cache_read_tokens) || 0,
          cache_write_tokens: Number(u.cache_write_tokens) || 0,
        },
        recent_running_ms: Number(u.recent_running_ms) || 0,
        cost_usd: Number(u.cost_usd) || 0,
        truncated: false,
      }), true;
    }

    // 消息搜索与提及：/messages:search、/mentions
    if (sub === "/messages:search" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const q = String(body.query || body.q || "").trim().toLowerCase();
        const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 200);
        const allMsgs = [
          ...state.messages,
          ...Object.values(state.threads).flatMap((t) => t.messages || []),
        ].filter((m) => !m.server_notice);
        const hits = q
          ? allMsgs.filter((m) => String(m.body || "").toLowerCase().includes(q)).slice(-limit).reverse()
          : allMsgs.slice(-limit).reverse();
        json(res, { data: hits, messages: hits, has_more: false, next_cursor: null });
      });
      return true;
    }
    if (sub === "/mentions" && method === "GET") {
      return json(res, { data: [], has_more: false, next_cursor: null }), true;
    }

    // 从已有会话创建线程：/session_threads
    if (sub === "/session_threads" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const thread = createWorkerThread(project, state, {
          title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : "Session thread",
          prompt: typeof body.prompt === "string" ? body.prompt.trim() : "",
          createdByAccount: true,
        });
        json(res, {
          thread_root_id: thread.id,
          session_id: thread.sessionId,
          message: threadRootView(project, state, thread),
        }, 201);
      });
      return true;
    }

    // 时间线：/timeline（支持 ?thread_id= 精确读取子线程完整详情）
    if (sub === "/timeline" && method === "GET") {
      const threadId = url.searchParams.get("thread_id");
      const threadsOnly = url.searchParams.has("thread_roots_only") || url.searchParams.has("bound_only");
      const includeBound = url.searchParams.has("include_bound_session_rows");
      if (threadId) {
        const thread = state.threads[threadId] || Object.values(state.threads).find((t) => t.sessionId === threadId);
        if (!thread) return json(res, { data: [], items: [], has_more: false, next_cursor: null }), true;
        const rootRow = threadRootView(project, state, thread, { includeSession: includeBound });
        const rows = [...(thread.messages || [])]
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return json(res, {
          data: rows,
          items: rows,
          root: rootRow,
          thread: rootRow,
          has_more: false,
          next_cursor: null,
        }), true;
      }
      if (threadsOnly) {
        const data = Object.values(state.threads)
          .sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)))
          .map((t) => threadRootView(project, state, t, { includeSession: includeBound }));
        return json(res, { data, items: data, threads: data, has_more: false, next_cursor: null }), true;
      }
      const rows = [...state.messages, welcomeNoticeRow(project, state)]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return json(res, { data: rows, items: rows, has_more: false, next_cursor: null }), true;
    }

    // 消息流（SSE）：/messages/stream
    if (sub === "/messages/stream" && method === "GET") {
      const threadId = url.searchParams.get("thread_id") || null;
      const fromId = url.searchParams.get("from_id") || null;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: session_snapshot_start\ndata: ${JSON.stringify({ at: nowIso() })}\n\n`);

      // 回放增量消息（如有 from_id）
      if (fromId) {
        const sourceList = threadId && state.threads[threadId]
          ? state.threads[threadId].messages
          : state.messages;
        const idx = sourceList.findIndex((m) => m.id === fromId);
        if (idx >= 0) {
          for (const row of sourceList.slice(idx + 1)) {
            res.write(`event: channel_message\ndata: ${JSON.stringify(row)}\n\n`);
          }
        }
      }

      // 发送当前活跃状态与等待审批动作
      const sessionsToReport = threadId && state.threads[threadId]
        ? [{ sid: state.threads[threadId].sessionId, tid: threadId }]
        : [
            { sid: state.coordinatorSessionId, tid: null },
            ...Object.values(state.threads).map((t) => ({ sid: t.sessionId, tid: t.id })),
          ];
      for (const { sid, tid } of sessionsToReport) {
        const active = activeRuns.get(sid);
        res.write(`event: session_activity\ndata: ${JSON.stringify({
          session_id: sid,
          thread_root_id: tid,
          working: Boolean(active),
          ...(active ? { turn_started_at: active.startedAt } : {}),
          at: nowIso(),
        })}\n\n`);
        const pending = pendingActionsForSession(sid);
        if (pending.length) {
          res.write(`event: session_requires_action\ndata: ${JSON.stringify({
            session_id: sid,
            thread_root_id: tid,
            in_own_chat: !tid,
            pending_actions: pending,
            at: nowIso(),
          })}\n\n`);
        }
      }
      res.write(`event: caught_up\ndata: {}\n\n`);

      const client = {
        res,
        channelId: chanId,
        threadId,
        globalStream: false,
        keepalive: setInterval(() => {
          try { res.write(":keepalive\n\n"); } catch { removeSseClient(client); }
        }, SSE_KEEPALIVE_MS),
      };
      client.keepalive.unref?.();
      sseClients.add(client);
      req.on("close", () => removeSseClient(client));
      return true;
    }

    // 消息列表与发消息：/messages
    if (sub === "/messages") {
      if (method === "GET") {
        const threadId = url.searchParams.get("thread_id");
        const rows = threadId && state.threads[threadId]
          ? state.threads[threadId].messages
          : state.messages;
        return json(res, { data: rows, messages: rows, has_more: false, next_cursor: null }), true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          if (state.pausedAt) return invalidReason(res, 409, "channel_disabled", "Project is paused");
          const body = decodeJsonBody(req, raw);
          const text = typeof body.body === "string" ? body.body.trim() : "";
          const attachments = Array.isArray(body.attachments) ? body.attachments : [];
          if (!text && !attachments.length) {
            return invalidReason(res, 400, "empty_message", "Message body is required");
          }
          const clientMsgId = typeof body.client_message_id === "string" ? body.client_message_id : undefined;
          const replyTo = typeof body.reply_to_message_id === "string"
            ? body.reply_to_message_id
            : typeof body.thread_root_id === "string"
              ? body.thread_root_id
              : null;

          // client_message_id 幂等去重
          if (clientMsgId) {
            const dupMain = state.messages.find((m) => m.client_message_id === clientMsgId);
            if (dupMain) return json(res, { message_id: dupMain.id, message: dupMain, thread_root_id: dupMain.thread_root_id });
            for (const t of Object.values(state.threads)) {
              const dupT = t.messages.find((m) => m.client_message_id === clientMsgId);
              if (dupT) return json(res, { message_id: dupT.id, message: dupT, thread_root_id: t.id });
            }
          }

          // 若用户显式回复某条线程（或带 thread_name 新建线程）
          if (replyTo && state.threads[replyTo]) {
            const thread = state.threads[replyTo];
            const msgId = makeMessageId(chanId);
            const createdAt = nowIso();
            const { normalizedAttachments, promptAppendix } = materializeMessageAttachments(
              project,
              state,
              attachments,
              { messageId: msgId, threadRootId: thread.id },
            );
            const msgRow = {
              id: msgId,
              channel_id: chanId,
              thread_root_id: thread.id,
              in_timeline: false,
              created_at: createdAt,
              author_account_id: account.uuid,
              ...(clientMsgId ? { client_message_id: clientMsgId } : {}),
              ...(normalizedAttachments.length ? { attachments: normalizedAttachments } : {}),
              body: text,
            };
            thread.messages.push(msgRow);
            thread.lastActivityAt = createdAt;
            if (thread.resolvedAt) thread.resolvedAt = null;
            project.updated_at = createdAt;
            persistState(project);
            changed();
            emitSse(chanId, "channel_message", msgRow, { threadRootId: thread.id });
            emitSse(chanId, "channel_message_updated", threadRootView(project, state, thread), { threadRootId: thread.id });
            const cliPrompt = [text, promptAppendix].filter(Boolean).join("\n\n");
            void scheduleSessionTurn(project, state, "thread", thread, cliPrompt);
            return json(res, { message_id: msgId, message: msgRow, thread_root_id: thread.id });
          }

          if (replyTo || (typeof body.thread_name === "string" && body.thread_name.trim())) {
            const parentMsg = replyTo ? state.messages.find((m) => m.id === replyTo) : null;
            const title = (typeof body.thread_name === "string" && body.thread_name.trim())
              || summarizePreview(parentMsg?.body || text)
              || "Thread";
            const { normalizedAttachments, promptAppendix } = materializeMessageAttachments(
              project,
              state,
              attachments,
              { messageId: null, threadRootId: null },
            );
            const basePrompt = parentMsg ? `Context: ${parentMsg.body}\n\nUser request: ${text}` : text;
            const cliPrompt = [basePrompt, promptAppendix].filter(Boolean).join("\n\n");
            const thread = createWorkerThread(project, state, {
              title,
              prompt: basePrompt,
              promptOverride: cliPrompt,
              attachments: normalizedAttachments,
              createdByAccount: true,
              openingBody: text,
            });
            for (const att of normalizedAttachments) {
              if (state.attachments[att.id]) {
                state.attachments[att.id].thread_root_id = thread.id;
                state.attachments[att.id].message_id = thread.messages[0]?.id || thread.id;
              }
            }
            if (normalizedAttachments.length) persistState(project);
            return json(res, {
              message_id: thread.messages[0]?.id || thread.id,
              message: thread.messages[0] || threadRootView(project, state, thread),
              thread_root_id: thread.id,
            });
          }

          // 默认：发到主频道 Coordinator
          const msgId = makeMessageId(chanId);
          const createdAt = nowIso();
          const { normalizedAttachments, promptAppendix } = materializeMessageAttachments(
            project,
            state,
            attachments,
            { messageId: msgId, threadRootId: null },
          );
          const msgRow = {
            id: msgId,
            channel_id: chanId,
            thread_root_id: msgId,
            in_timeline: true,
            created_at: createdAt,
            author_account_id: account.uuid,
            ...(clientMsgId ? { client_message_id: clientMsgId } : {}),
            ...(normalizedAttachments.length ? { attachments: normalizedAttachments } : {}),
            body: text,
          };
          state.messages.push(msgRow);
          project.updated_at = createdAt;
          persistState(project);
          changed();
          emitSse(chanId, "channel_message", msgRow);
          const cliPrompt = [text, promptAppendix].filter(Boolean).join("\n\n");
          void scheduleSessionTurn(project, state, "coordinator", null, cliPrompt);
          json(res, { message_id: msgId, message: msgRow, thread_root_id: msgId });
        });
        return true;
      }
      return false;
    }

    // 单条消息编辑 / 删除 / 表情回应：/messages/:msgId(/reactions)?
    const msgSub = /^\/messages\/([^/]+)(\/reactions)?$/.exec(sub);
    if (msgSub) {
      const msgId = decodeURIComponent(msgSub[1]);
      const isReactions = Boolean(msgSub[2]);

      const locateMsg = () => {
        const idx = state.messages.findIndex((m) => m.id === msgId);
        if (idx >= 0) return { list: state.messages, idx, msg: state.messages[idx], thread: null };
        for (const t of Object.values(state.threads)) {
          const ti = t.messages.findIndex((m) => m.id === msgId);
          if (ti >= 0) return { list: t.messages, idx: ti, msg: t.messages[ti], thread: t };
        }
        return null;
      };

      if (isReactions && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const found = locateMsg();
          if (!found) return invalidReason(res, 404, "message_not_found");
          const emoji = String(body.emoji || body.reaction || "").trim().slice(0, 32);
          if (!emoji) return invalidReason(res, 400, "invalid_reaction");
          const reactions = Array.isArray(found.msg.reactions) ? [...found.msg.reactions] : [];
          const hit = reactions.find((r) => r.emoji === emoji);
          if (hit) {
            const hasMe = hit.account_ids.includes(account.uuid);
            hit.account_ids = hasMe
              ? hit.account_ids.filter((a) => a !== account.uuid)
              : [...hit.account_ids, account.uuid];
            hit.count = hit.account_ids.length;
          } else {
            reactions.push({ emoji, count: 1, account_ids: [account.uuid] });
          }
          found.msg.reactions = reactions.filter((r) => r.count > 0);
          persistState(project);
          emitSse(chanId, "channel_message_reactions", {
            message_id: msgId,
            thread_root_id: found.msg.thread_root_id,
            reactions: found.msg.reactions,
          }, { threadRootId: found.thread?.id || null });
          json(res, { reactions: found.msg.reactions });
        });
        return true;
      }

      if (!isReactions && method === "PATCH") {
        readBody(req, (raw) => {
          if (state.pausedAt) return invalidReason(res, 409, "channel_disabled");
          const body = decodeJsonBody(req, raw);
          const found = locateMsg();
          if (!found) return invalidReason(res, 404, "message_not_found");
          if (body.dismiss_card === true) {
            found.list.splice(found.idx, 1);
            persistState(project);
            emitSse(chanId, "channel_message_deleted", {
              message_id: msgId,
              thread_root_id: found.msg.thread_root_id,
            }, { threadRootId: found.thread?.id || null });
            return json(res, {});
          }
          const nextText = typeof body.body === "string" ? body.body.trim() : "";
          if (!nextText) return invalidReason(res, 400, "empty_message", "Message text required");
          const prevText = found.msg.body;
          found.msg.body = nextText;
          found.msg.edited_at = nowIso();
          persistState(project);
          emitSse(chanId, "channel_message_updated", found.msg, { threadRootId: found.thread?.id || null });
          if (prevText !== nextText) {
            const editNotice = `[The user edited their previous message ${msgId} from "${prevText}" to "${nextText}".]`;
            if (found.thread) void scheduleSessionTurn(project, state, "thread", found.thread, editNotice);
            else void scheduleSessionTurn(project, state, "coordinator", null, editNotice);
          }
          json(res, { message: found.msg });
        });
        return true;
      }

      if (!isReactions && method === "DELETE") {
        if (state.threads[msgId]) {
          return invalidReason(res, 400, "message_has_thread"), true;
        }
        const found = locateMsg();
        if (!found) return invalidReason(res, 404, "message_not_found"), true;
        if (found.msg.server_notice) return invalidReason(res, 400, "message_not_deletable"), true;
        found.list.splice(found.idx, 1);
        persistState(project);
        emitSse(chanId, "channel_message_deleted", {
          message_id: msgId,
          thread_root_id: found.msg.thread_root_id,
        }, { threadRootId: found.thread?.id || null });
        return json(res, {}), true;
      }
      return false;
    }

    // 导入已有 Chat / 本机 Claude Code 会话为项目线程：/threads:import（P2-3）
    if (sub === "/threads:import" && method === "POST") {
      readBody(req, (raw) => {
        if (state.pausedAt) return invalidReason(res, 409, "channel_disabled", "Project is paused");
        const body = decodeJsonBody(req, raw);
        const resolved = resolveImportSource(body);
        if (!resolved) {
          return invalidReason(res, 404, "import_source_not_found", "Could not locate source conversation or local session");
        }
        const already = findAlreadyImported(resolved.sourceKey);
        if (already) {
          const rootRow = threadRootView(already.project, already.state, already.thread, { includeSession: true });
          return json(res, {
            already_imported: true,
            channel_id: already.channelId,
            thread_root_id: already.thread.id,
            session_id: already.thread.sessionId,
            message_id: already.thread.id,
            thread: rootRow,
          });
        }
        const thread = createWorkerThread(project, state, {
          title: (typeof body.title === "string" && body.title.trim()) || resolved.title,
          prompt: "",
          cwd: resolved.cwd || state.config.workspace_dir || "",
          createdByAccount: true,
          openingBody: resolved.messages[0]?.body || resolved.title,
          cliSessionId: resolved.cliSessionId || null,
          initialMessages: resolved.messages,
          autoRun: false,
        });
        state.importedSources[resolved.sourceKey] = {
          channel_id: chanId,
          thread_root_id: thread.id,
          kind: resolved.kind,
          imported_at: nowIso(),
        };
        persistState(project);
        changed();
        const rootRow = threadRootView(project, state, thread, { includeSession: true });
        json(res, {
          channel_id: chanId,
          thread_root_id: thread.id,
          session_id: thread.sessionId,
          message_id: thread.id,
          thread: rootRow,
        }, 201);
      });
      return true;
    }

    // 线程管理：/threads(/:tid(/session/leave)?)?
    const threadSub = /^\/threads(?:\/([^/]+)(\/session\/leave)?)?$/.exec(sub);
    if (threadSub) {
      const tid = threadSub[1] ? decodeURIComponent(threadSub[1]) : null;
      const isLeave = Boolean(threadSub[2]);
      if (!tid && method === "GET") {
        const data = Object.values(state.threads)
          .sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)))
          .map((t) => threadRootView(project, state, t));
        // 对齐官方 cca4865c3 `getThreadDigest`：按 thread_status 聚合 sections
        const bucketOrder = ["needs_input", "working", "failed", "idle", "resolved"];
        const byStatus = new Map(bucketOrder.map((st) => [st, []]));
        for (const row of data) {
          const st = byStatus.has(row.thread_status) ? row.thread_status : "idle";
          byStatus.get(st).push(row);
        }
        const sections = bucketOrder
          .map((status) => ({ status, count: byStatus.get(status).length, data: byStatus.get(status) }))
          .filter((sec) => sec.count > 0);
        return json(res, { data, threads: data, items: data, sections, truncated: false, has_more: false, next_cursor: null }), true;
      }
      if (!tid) return false;
      const thread = state.threads[tid] || Object.values(state.threads).find((t) => t.sessionId === tid);
      if (!thread) return invalidReason(res, 404, "thread_not_found"), true;

      if (isLeave && method === "POST") {
        interruptSession(thread.sessionId);
        return json(res, { ok: true }), true;
      }
      if (method === "GET") {
        const rootRow = threadRootView(project, state, thread, { includeSession: true });
        return json(res, {
          data: [rootRow, ...thread.messages],
          thread: rootRow,
          messages: thread.messages,
          has_more: false,
          next_cursor: null,
        }), true;
      }
      if (method === "PATCH" || method === "PUT") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (typeof body.resolved === "boolean") {
            thread.resolvedAt = body.resolved ? nowIso() : null;
            emitSse(chanId, "thread_resolved", { thread_root_id: thread.id, resolved_at: thread.resolvedAt });
          }
          if (typeof body.display_name === "string" && body.display_name.trim()) {
            thread.title = body.display_name.trim().slice(0, 200);
          }
          if (typeof body.remind_until === "string") {
            thread.remindAt = body.remind_until || null;
          } else if (typeof body.remind_in_days === "number") {
            thread.remindAt = body.remind_in_days > 0
              ? new Date(Date.now() + body.remind_in_days * 86_400_000).toISOString()
              : null;
          }
          persistState(project);
          const rootRow = threadRootView(project, state, thread);
          emitSse(chanId, "channel_message_updated", rootRow, { threadRootId: thread.id });
          json(res, { message: rootRow });
        });
        return true;
      }
      if (method === "DELETE") {
        interruptSession(thread.sessionId);
        removeManagedWorktree(thread);
        delete state.threads[thread.id];
        persistState(project);
        emitSse(chanId, "thread_deleted", { thread_root_id: thread.id });
        return json(res, {}), true;
      }
      return false;
    }

    // 决策卡片选择：/decisions/:decId/choose
    const decSub = /^\/decisions\/([^/]+)\/choose$/.exec(sub);
    if (decSub && method === "POST") {
      const decId = decodeURIComponent(decSub[1]);
      readBody(req, (raw) => {
        if (state.pausedAt) return invalidReason(res, 409, "channel_disabled");
        const body = decodeJsonBody(req, raw);
        const result = resolveDecision(project, state, decId, {
          optionIndex: body.option_index,
          by: "person",
        });
        if (result.error) return invalidReason(res, result.status || 400, result.error);
        json(res, {
          option_index: result.option_index,
          already_decided: result.already_decided,
          message: result.message,
        });
      });
      return true;
    }

    // 频道内 Auto-Memory 视图：/memories(/:memId)?
    const memSub = /^\/memories(?:\/([^/]+))?$/.exec(sub);
    if (memSub && method === "GET") {
      const memId = memSub[1] ? decodeURIComponent(memSub[1]) : null;
      if (!memId) {
        return json(res, { data: listMemoryFiles(project.uuid).map(({ relPath, ...rest }) => rest) }), true;
      }
      const item = readMemoryFile(project.uuid, memId);
      return item ? json(res, item) : json(res, { error: "Memory not found" }, 404), true;
    }

    // 项目文件 CRUD：/files:*
    if (sub === "/files:list" && (method === "POST" || method === "GET")) {
      readBody(req, (raw) => {
        const body = method === "POST" ? decodeJsonBody(req, raw) : {};
        const result = listProjectFiles(project.uuid, body.path || "", body.recursive === true);
        if (result.error) return invalidReason(res, 400, result.error);
        json(res, result);
      });
      return true;
    }
    if (sub === "/files:open" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const item = openProjectFile(project.uuid, body.path);
        if (!item) return invalidReason(res, 404, "file_not_found");
        json(res, item);
      });
      return true;
    }
    if (sub === "/files:beginUpload" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const sid = body.reply_to_message_id && state.threads[body.reply_to_message_id]
          ? state.threads[body.reply_to_message_id].sessionId
          : state.coordinatorSessionId;
        const count = Math.min(Math.max(Number(body.count) || 1, 1), 20);
        const uploadPaths = Array.from({ length: count }, () => `/staged/${crypto.randomUUID()}`);
        json(res, {
          filesystem_id: sid,
          // 对齐官方 cab497cfe `yj()` 与 c5c839fa2 `aq()`：必须返回 filestore_jwt 与以 `/` 开头的 upload_path(s)
          filestore_jwt: chanId,
          upload_token: chanId,
          upload_path: uploadPaths[0],
          upload_paths: uploadPaths,
          max_bytes: MAX_PROJECT_FILE_BYTES,
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          own_folder: "my-private-files",
          session_upload: Boolean(body.session_upload),
        });
      });
      return true;
    }
    if (sub === "/files:write" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const results = writeProjectFiles(project.uuid, body.files);
        json(res, { results });
      });
      return true;
    }
    if (sub === "/files:mkdir" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const target = jailFilePath(project.uuid, body.path);
        if (!target) return invalidReason(res, 400, "invalid_path");
        if (fs.existsSync(target.full)) return invalidReason(res, 409, "exists");
        fs.mkdirSync(target.full, { recursive: true, mode: 0o700 });
        json(res, {});
      });
      return true;
    }
    if (sub === "/files:move" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const from = jailFilePath(project.uuid, body.from_path || body.from || body.source_path);
        const to = jailFilePath(project.uuid, body.to_path || body.to || body.destination_path);
        if (!from || !to) return invalidReason(res, 400, "invalid_path");
        if (!fs.existsSync(from.full)) return invalidReason(res, 404, "file_not_found");
        fs.mkdirSync(path.dirname(to.full), { recursive: true, mode: 0o700 });
        fs.renameSync(from.full, to.full);
        json(res, { ok: true, path: to.rel });
      });
      return true;
    }
    if (sub === "/files:delete" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const target = jailFilePath(project.uuid, body.path);
        if (!target) return invalidReason(res, 400, "invalid_path");
        if (!fs.existsSync(target.full)) return invalidReason(res, 404, "file_not_found");
        fs.rmSync(target.full, { recursive: body.recursive === true, force: true });
        json(res, {});
      });
      return true;
    }
    if (sub === "/files/place" && method === "GET") {
      const target = jailFilePath(project.uuid, url.searchParams.get("path") || "");
      return target && fs.existsSync(target.full)
        ? json(res, { session_id: state.coordinatorSessionId, path: target.full })
        : invalidReason(res, 404, "file_not_found"), true;
    }
    if (sub === "/files/usage" && method === "GET") {
      const listed = listProjectFiles(project.uuid, "", true);
      const filesOnly = (listed.entries || []).filter((e) => !e.is_dir);
      const totalBytes = filesOnly.reduce((sum, e) => sum + (e.size_bytes || 0), 0);
      return json(res, { total_bytes: totalBytes, file_count: filesOnly.length, limit_bytes: 512 * 1024 * 1024 }), true;
    }

    // 频道内定时 Routine：/routines(/:rid)?
    const routineSub = /^\/routines(?:\/([^/]+))?$/.exec(sub);
    if (routineSub) {
      const rid = routineSub[1] ? decodeURIComponent(routineSub[1]) : null;
      if (!rid && method === "GET") {
        const data = triggers.filter((t) => t.hearth_channel_id === chanId).map(routineView);
        return json(res, { data, routines: data, has_more: false }), true;
      }
      if (!rid && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const view = createRoutineRecord(project, state, body, { postNotice: false });
          json(res, { routine: view, trigger: view }, 201);
        });
        return true;
      }
      if (rid && (method === "PATCH" || method === "PUT")) {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const hit = triggers.find((t) => t.id === rid && t.hearth_channel_id === chanId);
          if (!hit) return json(res, { error: "Routine not found" }, 404);
          if (typeof body.enabled === "boolean") hit.enabled = body.enabled;
          if (typeof body.name === "string" && body.name.trim()) hit.name = body.name.trim().slice(0, 120);
          if (typeof body.timezone === "string" && body.timezone.trim()) hit.timezone = body.timezone.trim();
          if (typeof body.cron_expression === "string" && body.cron_expression.trim()) {
            hit.cron_expression = normalizeCronExpression(body.cron_expression, hit.timezone || localTimeZone());
            hit.timezone = extractCronTimezone(hit.cron_expression).timezone || hit.timezone || localTimeZone();
          }
          if (typeof body.prompt === "string") hit.prompt = body.prompt;
          hit.updated_at = nowIso();
          saveTriggers();
          const view = routineView(hit);
          json(res, { routine: view, trigger: view });
        });
        return true;
      }
      if (rid && method === "DELETE") {
        triggers = triggers.filter((t) => !(t.id === rid && t.hearth_channel_id === chanId));
        saveTriggers();
        return json(res, { ok: true }), true;
      }
    }

    // 成员、通知、已读、草稿、在线状态及辅助页面端点
    if (sub === "/membership") {
      if (method === "GET") {
        return json(res, {
          notify_settings: state.membership.notify_settings,
          own_settings: state.membership.own_settings || {},
        }), true;
      }
      if (method === "PATCH" || method === "PUT") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (isRecord(body.notify_settings)) {
            state.membership.notify_settings = {
              muted: body.notify_settings.muted === true,
              muted_kinds: Array.isArray(body.notify_settings.muted_kinds)
                ? body.notify_settings.muted_kinds.map(String)
                : [],
            };
          }
          if (isRecord(body.own_settings)) {
            state.membership.own_settings = deepMergeRecords(state.membership.own_settings, body.own_settings);
          }
          // 兼容直接传入单字段 own_settings 补丁（如 { source_urls: { values: [...] } }）
          const directOwnKeys = ["source_urls", "section_order", "pinned_views", "collapsed_sections", "instructions"];
          for (const k of directOwnKeys) {
            if (Object.hasOwn(body, k)) {
              state.membership.own_settings = deepMergeRecords(state.membership.own_settings, { [k]: body[k] });
            }
          }
          persistState(project);
          json(res, {
            notify_settings: state.membership.notify_settings,
            own_settings: state.membership.own_settings || {},
          });
        });
        return true;
      }
    }
    if (sub === "/members" && method === "GET") {
      return json(res, {
        data: [{ account_id: account.uuid, joined_at: project.created_at || nowIso(), role: "owner", notify_settings: state.membership.notify_settings }],
        members_truncated: false,
      }), true;
    }
    if (sub === "/mark_read" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const at = nowIso();
        if (body.thread_id) {
          state.readState.threads = { ...(state.readState.threads || {}), [body.thread_id]: { to: at } };
        } else {
          state.readState.last_read_at = at;
        }
        persistState(project);
        json(res, { read_state: { last_read_at: at, acked_at: at } });
      });
      return true;
    }
    if (sub === "/draft") {
      if (method === "GET") return json(res, { draft: state.draft }), true;
      if (method === "PUT" || method === "PATCH" || method === "POST") {
        readBody(req, (raw) => {
          state.draft = decodeJsonBody(req, raw);
          persistState(project);
          json(res, { draft: state.draft });
        });
        return true;
      }
      if (method === "DELETE") {
        state.draft = null;
        persistState(project);
        return json(res, { ok: true }), true;
      }
    }
    if (sub === "/client/presence") return json(res, { ok: true }), true;
    if (sub === "/headroom") return json(res, { allowed: true, remaining: 999 }), true;

    // 20.10192.1 新增端点：private_chat/start、memory_reset_check、read-grants
    if (sub === "/private_chat/start" && method === "POST") {
      return readBody(req, () => json(res, { started: true, session_id: state.coordinatorSessionId })), true;
    }
    if (sub === "/memory_reset_check") {
      return readBody(req, () => json(res, { needs_reset: false, reset_required: false })), true;
    }
    const readGrantSub = /^\/read-grants(?:\/([^/]+))?$/.exec(sub);
    if (readGrantSub) {
      if (method === "GET" && !readGrantSub[1]) return json(res, { data: [], grants: [] }), true;
      if (method === "DELETE" && readGrantSub[1]) return json(res, { ok: true }), true;
    }

    // 自定义视图：/custom_views(/:viewId)?（P1-3：真实 Frame Artifact 驱动，返回 { view, custom_view }）
    const customViewSub = /^\/custom_views(?:\/([^/]+))?$/.exec(sub);
    if (customViewSub) {
      const viewId = customViewSub[1] ? decodeURIComponent(customViewSub[1]) : null;
      if (!viewId && method === "GET") {
        return json(res, { data: state.customViews, views: state.customViews }), true;
      }
      if (!viewId && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const idemp = typeof body.idempotency_key === "string" ? body.idempotency_key.trim() : "";
          if (idemp) {
            const dup = state.customViews.find((v) => v.idempotency_key === idemp);
            if (dup) return json(res, { view: dup, custom_view: dup }, 200);
          }
          const suppliedArtifactId = typeof body.artifact_id === "string" && UUID_RE.test(body.artifact_id.trim())
            ? body.artifact_id.trim().toLowerCase()
            : "";
          const title = typeof body.title === "string" && body.title.trim()
            ? body.title.trim().slice(0, 200)
            : "Custom view";
          const listingKey = typeof body.listing_key === "string" && body.listing_key.trim()
            ? body.listing_key.trim()
            : "html";
          let view;
          if (suppliedArtifactId && body.project_artifact !== true && !body.html && !Array.isArray(body.files)) {
            const now = nowIso();
            view = state.customViews.find((v) => String(v.artifact_id || v.id).toLowerCase() === suppliedArtifactId);
            if (!view) {
              view = {
                id: suppliedArtifactId,
                artifact_id: suppliedArtifactId,
                title,
                listing_key: listingKey,
                added_at: now,
                created_at: now,
                ordinary: false,
                ...(idemp ? { idempotency_key: idemp } : {}),
              };
              state.customViews.push(view);
            } else {
              view.title = title;
            }
            if (!state.projectArtifacts.some((a) => String(a.id).toLowerCase() === suppliedArtifactId)) {
              state.projectArtifacts.push({
                id: suppliedArtifactId,
                slug: suppliedArtifactId,
                artifact_id: suppliedArtifactId,
                title,
                type: listingKey,
                url: `https://claude.ai/code/artifact/${suppliedArtifactId}`,
                entry_path: "index.html",
                mime_type: "text/html; charset=utf-8",
                created_at: now,
                updated_at: now,
                thread_ids: [],
              });
            }
            persistState(project);
            changed();
          } else {
            const created = createOrUpdateProjectArtifact(project, state, {
              slug: suppliedArtifactId,
              title,
              type: listingKey === "design" || listingKey === "slides" || listingKey === "docs" ? listingKey : "html",
              html: typeof body.html === "string" ? body.html : "",
              files: Array.isArray(body.files) ? body.files : null,
              pinAsCustomView: true,
              listingKey,
              idempotencyKey: idemp || null,
            });
            view = created.view;
          }
          json(res, { view, custom_view: view }, 201);
        });
        return true;
      }
      if (viewId && (method === "PATCH" || method === "PUT")) {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const needle = viewId.toLowerCase();
          const hit = state.customViews.find(
            (v) => String(v.id || "").toLowerCase() === needle || String(v.artifact_id || "").toLowerCase() === needle,
          );
          if (!hit) return json(res, { error: "Custom view not found" }, 404);
          if (typeof body.title === "string" && body.title.trim()) {
            hit.title = body.title.trim().slice(0, 200);
            const art = state.projectArtifacts.find((a) => String(a.id).toLowerCase() === String(hit.artifact_id || hit.id).toLowerCase());
            if (art) {
              art.title = hit.title;
              art.updated_at = nowIso();
            }
            const artSvc = typeof getArtifactService === "function" ? getArtifactService() : null;
            try { artSvc?.artifacts?.patchMeta?.(hit.artifact_id || hit.id, { title: hit.title }); } catch {}
          }
          persistState(project);
          changed();
          json(res, { view: hit, custom_view: hit });
        });
        return true;
      }
      if (viewId && method === "DELETE") {
        const needle = viewId.toLowerCase();
        state.customViews = state.customViews.filter(
          (v) => String(v.id || "").toLowerCase() !== needle && String(v.artifact_id || "").toLowerCase() !== needle,
        );
        persistState(project);
        changed();
        return json(res, { ok: true }), true;
      }
    }

    // P2-1：PR 面板（/pull_requests）
    if (sub === "/pull_requests" && method === "GET") {
      const groupFilter = (url.searchParams.get("group") || "").trim().toLowerCase();
      const numParam = url.searchParams.get("number");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
      let list = discoverProjectPullRequests(project, state);
      if (groupFilter && groupFilter !== "all") {
        list = list.filter((pr) => pr.group === groupFilter);
      }
      if (numParam !== null && /^\d+$/.test(numParam)) {
        const num = Number.parseInt(numParam, 10);
        list = list.filter((pr) => pr.number === num);
      }
      const page = list.slice(0, limit);
      return json(res, { data: page, pull_requests: page, has_more: list.length > limit, next_cursor: null }), true;
    }

    // P2-2：线程分组与排序（/home_sections*）
    if (sub === "/home_sections:reorder" && (method === "POST" || method === "PUT")) {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const order = Array.isArray(body.section_ids) ? body.section_ids.map(String)
          : Array.isArray(body.order) ? body.order.map(String) : [];
        if (order.length) {
          const byId = new Map(state.homeSections.map((s) => [s.id, s]));
          const reordered = [];
          for (const id of order) {
            if (byId.has(id)) { reordered.push(byId.get(id)); byId.delete(id); }
          }
          for (const rest of byId.values()) reordered.push(rest);
          state.homeSections = reordered.map((s, idx) => ({ ...s, position: idx }));
          persistState(project);
        }
        json(res, { data: state.homeSections, sections: state.homeSections });
      });
      return true;
    }
    const homeSecSub = /^\/home_sections(?:\/([^/]+))?$/.exec(sub);
    if (homeSecSub) {
      const secId = homeSecSub[1] ? decodeURIComponent(homeSecSub[1]) : null;
      if (!secId && method === "GET") {
        return json(res, { data: state.homeSections, sections: state.homeSections }), true;
      }
      if (!secId && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const name = String(body.name || body.title || "Section").trim().slice(0, 120) || "Section";
          const sec = {
            id: makeId("sec"),
            name,
            title: name,
            thread_ids: Array.isArray(body.thread_ids) ? [...new Set(body.thread_ids.map(String))] : [],
            collapsed: Boolean(body.collapsed),
            position: typeof body.position === "number" ? body.position : state.homeSections.length,
            created_at: nowIso(),
          };
          state.homeSections.push(sec);
          persistState(project);
          json(res, { section: sec, data: state.homeSections }, 201);
        });
        return true;
      }
      if (secId && (method === "PATCH" || method === "PUT")) {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const hit = state.homeSections.find((s) => s.id === secId);
          if (!hit) return json(res, { error: "Section not found" }, 404);
          if (typeof body.name === "string" && body.name.trim()) {
            hit.name = body.name.trim().slice(0, 120);
            hit.title = hit.name;
          } else if (typeof body.title === "string" && body.title.trim()) {
            hit.name = body.title.trim().slice(0, 120);
            hit.title = hit.name;
          }
          if (Array.isArray(body.thread_ids)) hit.thread_ids = [...new Set(body.thread_ids.map(String))];
          if (typeof body.collapsed === "boolean") hit.collapsed = body.collapsed;
          if (typeof body.position === "number") hit.position = body.position;
          persistState(project);
          json(res, { section: hit, data: state.homeSections });
        });
        return true;
      }
      if (secId && method === "DELETE") {
        state.homeSections = state.homeSections.filter((s) => s.id !== secId);
        persistState(project);
        return json(res, { ok: true, data: state.homeSections }), true;
      }
    }

    // P2-4：项目级插件管理（/plugins(/:pluginId)?）
    const pluginSub = /^\/plugins(?:\/([^/]+))?$/.exec(sub);
    if (pluginSub) {
      const pid = pluginSub[1] ? decodeURIComponent(pluginSub[1]) : null;
      if (!pid && method === "GET") {
        const list = resolvePluginList(state);
        return json(res, {
          data: list,
          plugins: list,
          default_plugin_ids: state.config.default_plugin_ids || [],
          member_plugin_ids: state.config.member_plugin_ids || [],
        }), true;
      }
      if (!pid && method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const defSet = new Set(state.config.default_plugin_ids || []);
          const memSet = new Set(state.config.member_plugin_ids || []);
          const addMany = (set, list) => {
            for (const item of Array.isArray(list) ? list : []) {
              const s = String(item || "").trim();
              if (s) set.add(s);
            }
          };
          const removeMany = (set, list) => {
            for (const item of Array.isArray(list) ? list : []) set.delete(String(item || "").trim());
          };
          if (Array.isArray(body.default_plugin_ids)) { defSet.clear(); addMany(defSet, body.default_plugin_ids); }
          if (Array.isArray(body.member_plugin_ids)) { memSet.clear(); addMany(memSet, body.member_plugin_ids); }
          addMany(memSet, body.add_plugin_ids);
          removeMany(memSet, body.remove_plugin_ids);
          removeMany(defSet, body.remove_plugin_ids);
          addMany(defSet, body.add_default_plugin_ids);
          removeMany(defSet, body.remove_default_plugin_ids);
          if (typeof body.plugin_id === "string" && body.plugin_id.trim()) {
            if (body.op === "remove") { memSet.delete(body.plugin_id.trim()); defSet.delete(body.plugin_id.trim()); }
            else memSet.add(body.plugin_id.trim());
          }
          state.config.default_plugin_ids = [...defSet];
          state.config.member_plugin_ids = [...memSet];
          project.updated_at = nowIso();
          persistState(project);
          changed();
          const list = resolvePluginList(state);
          json(res, {
            ok: true,
            data: list,
            plugins: list,
            default_plugin_ids: state.config.default_plugin_ids,
            member_plugin_ids: state.config.member_plugin_ids,
          });
        });
        return true;
      }
      if (pid && method === "DELETE") {
        state.config.default_plugin_ids = (state.config.default_plugin_ids || []).filter((id) => id !== pid);
        state.config.member_plugin_ids = (state.config.member_plugin_ids || []).filter((id) => id !== pid);
        project.updated_at = nowIso();
        persistState(project);
        changed();
        return json(res, {
          ok: true,
          default_plugin_ids: state.config.default_plugin_ids,
          member_plugin_ids: state.config.member_plugin_ids,
        }), true;
      }
    }

    // P1-3：项目 Artifacts 索引（/artifacts?slug=&limit=&cursor=）
    if (sub === "/artifacts" && method === "GET") {
      const slugFilter = (url.searchParams.get("slug") || "").trim().toLowerCase();
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
      const cursor = Math.max(Number(url.searchParams.get("cursor")) || 0, 0);
      let list = [...(state.projectArtifacts || [])].sort((a, b) =>
        String(b.updated_at || "").localeCompare(String(a.updated_at || "")),
      );
      if (slugFilter) {
        list = list.filter((a) =>
          String(a.slug || "").toLowerCase() === slugFilter ||
          String(a.id || "").toLowerCase() === slugFilter ||
          String(a.artifact_id || "").toLowerCase() === slugFilter,
        );
      }
      const page = list.slice(cursor, cursor + limit);
      const nextCursor = cursor + limit < list.length ? String(cursor + limit) : null;
      return json(res, {
        data: page,
        artifacts: page,
        truncated: false,
        has_more: nextCursor !== null,
        next_cursor: nextCursor,
      }), true;
    }

    // P1-1：消息附件列表、下载内容与删除（/attachments(/:attId(/content)?)?）
    const attSub = /^\/attachments(?:\/([^/]+)(\/content)?)?$/.exec(sub);
    if (attSub) {
      const attId = attSub[1] ? decodeURIComponent(attSub[1]) : null;
      const isContent = Boolean(attSub[2]);
      if (!attId && method === "GET") {
        const threadFilter = url.searchParams.get("thread_id") || "";
        const list = Object.values(state.attachments || {})
          .filter((a) => !threadFilter || a.thread_root_id === threadFilter)
          .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
          .map(({ disk_name, ...rest }) => ({ ...rest, name: rest.filename, deletable: true }));
        return json(res, { data: list, attachments: list, has_more: false, next_cursor: null }), true;
      }
      const findAttachment = (ref) =>
        state.attachments?.[ref] ||
        Object.values(state.attachments || {}).find((a) => a.file_id === ref || a.source_file_id === ref) ||
        null;
      if (attId && isContent && method === "GET") {
        const att = findAttachment(attId);
        if (!att) return invalidReason(res, 404, "attachment_not_found", "Attachment not found"), true;
        const diskPath = path.resolve(projectAttachmentsDir(project.uuid), att.disk_name);
        if (!diskPath.startsWith(path.resolve(projectAttachmentsDir(project.uuid)) + path.sep) || !fs.existsSync(diskPath)) {
          return invalidReason(res, 404, "attachment_not_found", "Attachment file missing"), true;
        }
        const buf = fs.readFileSync(diskPath);
        if (buf.length > MAX_PROJECT_FILE_BYTES) {
          return json(res, { type: "unavailable", reason: "too_large", size_bytes: buf.length }), true;
        }
        // 对齐官方 c623ed14e `OR()`：返回 `{ type: "content", data: base64 }`（文本额外附 `content`）
        return json(res, {
          type: "content",
          id: att.id,
          file_id: att.file_id,
          filename: att.filename,
          mime_type: att.mime_type,
          size_bytes: buf.length,
          data: buf.toString("base64"),
          ...(isTextMime(att.mime_type) ? { content: buf.toString("utf8") } : {}),
        }), true;
      }
      if (attId && !isContent && method === "DELETE") {
        const att = findAttachment(attId);
        if (!att) return invalidReason(res, 404, "attachment_not_found"), true;
        const diskPath = path.resolve(projectAttachmentsDir(project.uuid), att.disk_name);
        if (diskPath.startsWith(path.resolve(projectAttachmentsDir(project.uuid)) + path.sep)) {
          try { fs.rmSync(diskPath, { force: true }); } catch {}
        }
        delete state.attachments[att.id];
        persistState(project);
        return json(res, { ok: true }), true;
      }
    }

    // P1-3：附属输出媒体与元数据（/attached_outputs/:outId(/media)?，支持 ETag 与 Range 206）
    const outSub = /^\/attached_outputs\/([^/]+)(\/media)?$/.exec(sub);
    if (outSub && method === "GET") {
      const outId = decodeURIComponent(outSub[1]);
      const isMedia = Boolean(outSub[2]);
      const needle = outId.toLowerCase();
      const art = (state.projectArtifacts || []).find(
        (a) => String(a.id || "").toLowerCase() === needle || String(a.slug || "").toLowerCase() === needle,
      );
      const att = !art ? state.attachments?.[outId] : null;
      if (!art && !att) return invalidReason(res, 404, "output_not_found"), true;

      let loaded = null;
      if (art) {
        loaded = readProjectArtifactBytes(project, art);
      } else if (att) {
        const diskPath = path.resolve(projectAttachmentsDir(project.uuid), att.disk_name);
        if (diskPath.startsWith(path.resolve(projectAttachmentsDir(project.uuid)) + path.sep) && fs.existsSync(diskPath)) {
          loaded = { data: fs.readFileSync(diskPath), mime: att.mime_type || "application/octet-stream" };
        }
      }
      if (!loaded) return invalidReason(res, 404, "output_not_found"), true;

      if (!isMedia) {
        return json(res, {
          id: art ? art.id : att.id,
          output_id: art ? art.id : att.id,
          artifact_id: art ? art.artifact_id : undefined,
          title: art ? art.title : att.filename,
          mime_type: loaded.mime,
          size_bytes: loaded.data.length,
          url: art ? art.url : undefined,
        }), true;
      }

      const buf = loaded.data;
      const total = buf.length;
      const etag = `"${art ? art.id : att.id}"`;
      const rangeHeader = typeof req.headers?.range === "string" ? req.headers.range.trim() : "";
      if (rangeHeader) {
        const rm = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (rm) {
          const start = rm[1] ? Number.parseInt(rm[1], 10) : 0;
          const end = rm[2] ? Math.min(Number.parseInt(rm[2], 10), total - 1) : total - 1;
          if (start >= 0 && start <= end && start < total) {
            const slice = buf.subarray(start, end + 1);
            res.writeHead(206, {
              "content-type": loaded.mime,
              "content-length": String(slice.length),
              "content-range": `bytes ${start}-${end}/${total}`,
              "accept-ranges": "bytes",
              etag,
              "cache-control": "no-store",
            });
            res.end(slice);
            return true;
          }
        }
      }
      res.writeHead(200, {
        "content-type": loaded.mime,
        "content-length": String(total),
        "accept-ranges": "bytes",
        etag,
        "cache-control": "no-store",
      });
      res.end(buf);
      return true;
    }
    if (sub === "/private_notices") return json(res, { data: [] }), true;
    if (sub === "/status_page/refresh") return json(res, { ok: true }), true;
    if (sub === "/owner-device-disabled" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        state.config.owner_device_disabled = body.disabled === true;
        persistState(project);
        json(res, { disabled: state.config.owner_device_disabled });
      });
      return true;
    }
    if (sub === "/remote-control-worktree" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        state.config.use_worktree = body.worktree === true;
        persistState(project);
        json(res, { worktree: state.config.use_worktree });
      });
      return true;
    }
    if (sub === "/remote-control-preapproval" || sub.startsWith("/remote-control-preapproval/")) {
      const preapprovalView = () => {
        const folder = state.config.workspace_dir || "";
        const folderRows = folder ? [{ path: folder, confirmed: true }] : [];
        return {
          state: state.config.owner_device_disabled ? "inactive" : "active",
          enabled: !state.config.owner_device_disabled && Boolean(folder),
          worktree: Boolean(state.config.use_worktree),
          machines: [{ environment_id: DEFAULT_LOCAL_ENV_ID, name: builtInLocalEnvironment().name, online: true }],
          preapproval: {
            enabled: !state.config.owner_device_disabled && Boolean(folder),
            environment_id: state.config.default_environment_id || DEFAULT_LOCAL_ENV_ID,
            folders: folderRows,
          },
          folders: folderRows,
          paths: folder ? [folder] : [],
        };
      };
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (body.remove_all === true || body.enabled === false) {
            state.config.workspace_dir = "";
            persistState(project);
            changed();
          } else {
            const firstFromArray = Array.isArray(body.folders) && body.folders.length
              ? (typeof body.folders[0] === "string" ? body.folders[0] : body.folders[0]?.path)
              : Array.isArray(body.paths) && body.paths.length ? body.paths[0] : "";
            const candidate = typeof body.folder_path === "string" ? body.folder_path
              : typeof body.folderPath === "string" ? body.folderPath
                : typeof body.path === "string" ? body.path
                  : typeof firstFromArray === "string" ? firstFromArray : "";
            if (candidate.trim()) {
              state.config.workspace_dir = candidate.trim();
              persistState(project);
              changed();
            }
          }
          json(res, preapprovalView());
        });
        return true;
      }
      if (method === "DELETE") {
        state.config.workspace_dir = "";
        persistState(project);
        changed();
        return json(res, preapprovalView()), true;
      }
      return json(res, preapprovalView()), true;
    }
    if (/^\/(?:setup-proposals|project-proposals|skill-proposals)\/[^/]+\/(?:resolve|items(?::apply|\/[^/]+\/apply))$/.test(sub) && method === "POST") {
      return readBody(req, () => json(res, { ok: true, applied: { result: {} } })), true;
    }
    if (/^\/issue-reports\/[^/]+\/dismiss$/.test(sub) && method === "POST") {
      return readBody(req, () => json(res, { ok: true })), true;
    }
    if (sub === "/connector-sign-ins:report") return json(res, { outcome: "skipped" }), true;

    return false;
  }

  function shutdown() {
    closed = true;
    clearInterval(routineTimer);
    for (const sid of [...activeRuns.keys()]) {
      interruptSession(sid);
    }
    for (const [reqId, waiter] of pendingPermissions.entries()) {
      clearTimeout(waiter.timer);
      pendingPermissions.delete(reqId);
      waiter.resolve({ behavior: "deny", message: "Proxy shutting down" });
    }
    for (const client of [...sseClients]) {
      removeSseClient(client);
      try { client.res.end(); } catch {}
    }
    for (const cfgPath of [...tempMcpFiles]) {
      cleanupTempMcpConfig(cfgPath);
    }
  }

  return {
    ipcToken,
    handleRequest,
    handleHearthbotIpc,
    shutdown,
    // 供单测与内部调用检查
    _debug: {
      channelIdForUuid,
      uuidFromChannelId,
      listMemoryFiles,
      readMemoryFile,
      writeMemoryFile,
      listProjectFiles,
    },
  };
}
