/**
 * Magpie Artifacts 本地桥接与同源反代模块（供 ClaudeMom 页面扩展在 Claude Desktop 内直接浏览/预览/分享）
 *
 * 路由前缀：/__codex_plus/magpie-artifacts/
 *   - GET  /__codex_plus/magpie-artifacts/api/list       → 调用本机 `magpie artifacts --json` 返回全部本地 Artifact 与版本列表
 *   - POST /__codex_plus/magpie-artifacts/api/share      → 调用 `magpie artifacts share <id>` 生成/同步 usemagpie.ai 团队分享链接
 *   - POST /__codex_plus/magpie-artifacts/api/unshare    → 调用 `magpie artifacts unshare <id>` 撤回分享外链
 *   - POST /__codex_plus/magpie-artifacts/api/open       → 调用 `magpie artifacts open <id[@n]>` 在系统浏览器打开
 *   - POST /__codex_plus/magpie-artifacts/api/delete     → 调用 `magpie artifacts delete <id>` 删除 Artifact
 *   - ALL  /__codex_plus/magpie-artifacts/a/<ref>/<rest> → 同源反代至 Magpie 本地服务 http://127.0.0.1:<port>/a/<ref>/<rest>
 *   - ALL  /a/<ref>/... 或 /_blob/...（当 Referer 来自本扩展预览帧时）→ 透传反代至 Magpie 本地服务
 *
 * 安全边界：
 *   - 仅允许回环地址（127.0.0.1 / localhost / ::1），拒绝任何非本机主机，防 SSRF。
 *   - 严格校验 artifact id / version 格式，拒绝路径穿越。
 */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const MAGPIE_ARTIFACTS_PREFIX = "/__codex_plus/magpie-artifacts/";
const MAGPIE_A_PREFIX = `${MAGPIE_ARTIFACTS_PREFIX}a/`;

const ARTIFACT_ID_RE = /^[a-z0-9]{8,64}$/;
const ARTIFACT_REF_RE = /^[a-z0-9]{8,64}(?:@[1-9]\d{0,5})?$/;
const BLOB_PATH_RE = /^\/_blob\/[A-Za-z0-9._-]{4,128}$/;
const DIRECT_A_PATH_RE = /^\/a\/([a-z0-9]{8,64}(?:@[1-9]\d{0,5})?)(?:\/|$)/;
const WS_PROXIED_LIVE_RE = /^\/__codex_plus\/magpie-artifacts\/a\/([a-z0-9]{8,64}(?:@[1-9]\d{0,5})?)\/_api\/live$/;
const WS_DIRECT_LIVE_RE = /^\/a\/([a-z0-9]{8,64}(?:@[1-9]\d{0,5})?)\/_api\/live$/;
const DEFAULT_MAGPIE_ADDR = "127.0.0.1:3425";
const MAX_JSON_BODY = 64 * 1024;
const CLI_TIMEOUT_MS = 15_000;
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
const LIST_CACHE_TTL_MS = 4_000;
const MAX_WS_CONNECTIONS = 16;
const MAX_WS_HEAD_BYTES = 64 * 1024;
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SHARE_URL_RE = /https:\/\/usemagpie\.ai\/a\/[A-Za-z0-9_-]+(?:\/[^\s"'<>]*)?/;
const listCache = new Map();
const listInFlight = new Map();
let activeWsConnections = 0;

function invalidateListCache(cacheKey) {
  if (cacheKey) {
    listCache.delete(cacheKey);
    listInFlight.delete(cacheKey);
  } else {
    listCache.clear();
    listInFlight.clear();
  }
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
];

function cleanCliEnv(env = process.env) {
  const next = { ...env };
  for (const key of PROXY_ENV_KEYS) delete next[key];
  return next;
}

export function isLoopbackHost(host) {
  if (!host || typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function parseLoopbackAddr(raw, fallback = DEFAULT_MAGPIE_ADDR) {
  const candidate = String(raw || fallback).trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  let host = "127.0.0.1";
  let port = 3425;
  const v6 = candidate.match(/^\[([^\]]+)\]:(\d+)$/);
  if (v6) {
    host = v6[1];
    port = Number(v6[2]);
  } else {
    const colon = candidate.lastIndexOf(":");
    if (colon > 0) {
      host = candidate.slice(0, colon);
      port = Number(candidate.slice(colon + 1));
    } else if (candidate) {
      host = candidate;
    }
  }
  if (!isLoopbackHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { host: "127.0.0.1", port: 3425, origin: "http://127.0.0.1:3425" };
  }
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return { host, port, origin: `http://${formattedHost}:${port}` };
}

export function resolveMagpieConfigDir(env = process.env, home = os.homedir()) {
  if (env.CLAUDE_LOCAL_MAGPIE_CONFIG_DIR) return env.CLAUDE_LOCAL_MAGPIE_CONFIG_DIR;
  return path.join(home, ".config", "magpie");
}

const addrFileCache = new Map(); // gatewayPath -> { mtimeMs, size, addr }
const binResolveCache = new Map(); // home -> { at, bin }
const BIN_CACHE_TTL_MS = 30_000;

export function resolveMagpieAddr(env = process.env, home = os.homedir()) {
  if (env.CLAUDE_LOCAL_MAGPIE_ADDR) {
    return parseLoopbackAddr(env.CLAUDE_LOCAL_MAGPIE_ADDR);
  }
  const gatewayPath = path.join(resolveMagpieConfigDir(env, home), "gateway.json");
  try {
    const stat = fs.statSync(gatewayPath);
    const cached = addrFileCache.get(gatewayPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.addr;
    }
    const data = JSON.parse(fs.readFileSync(gatewayPath, "utf8"));
    const addr = data && typeof data.addr === "string" && data.addr.trim()
      ? parseLoopbackAddr(data.addr)
      : parseLoopbackAddr(DEFAULT_MAGPIE_ADDR);
    addrFileCache.set(gatewayPath, { mtimeMs: stat.mtimeMs, size: stat.size, addr });
    return addr;
  } catch {
    addrFileCache.delete(gatewayPath);
  }
  return parseLoopbackAddr(DEFAULT_MAGPIE_ADDR);
}

export function resolveMagpieBin(env = process.env, home = os.homedir()) {
  if (env.CLAUDE_LOCAL_MAGPIE_BIN) return env.CLAUDE_LOCAL_MAGPIE_BIN;
  const cached = binResolveCache.get(home);
  const now = Date.now();
  if (cached && now - cached.at < BIN_CACHE_TTL_MS) {
    return cached.bin;
  }
  const candidates = [
    "/Applications/magpie.app/Contents/MacOS/magpie",
    path.join(home, "Applications", "magpie.app", "Contents/MacOS/magpie"),
    "/usr/local/bin/magpie",
    "/opt/homebrew/bin/magpie",
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      binResolveCache.set(home, { at: now, bin: candidate });
      return candidate;
    } catch {}
  }
  binResolveCache.set(home, { at: now, bin: "magpie" });
  return "magpie";
}

function runMagpieCli(args, { env = process.env, home = os.homedir(), timeoutMs = CLI_TIMEOUT_MS } = {}) {
  const bin = resolveMagpieBin(env, home);
  return new Promise((resolve) => {
    execFile(bin, args, {
      env: cleanCliEnv(env),
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const missing = error.code === "ENOENT";
        resolve({
          ok: false,
          missing,
          code: error.code ?? null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          message: String(stderr || error.message || "Magpie command failed").trim(),
        });
        return;
      }
      resolve({
        ok: true,
        missing: false,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    });
  });
}

function probeMagpieHttp(target, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request({
      host: target.host,
      port: target.port,
      path: "/a/__probe_ping__/",
      method: "HEAD",
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

export function normalizeArtifactEntry(raw, origin) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ARTIFACT_ID_RE.test(id)) return null;

  const versions = Array.isArray(raw.versions)
    ? raw.versions
        .filter((v) => v && typeof v === "object" && Number.isInteger(v.n) && v.n > 0)
        .map((v) => ({
          n: v.n,
          at: typeof v.at === "string" ? v.at : null,
          agent: typeof v.agent === "string" ? v.agent : "",
          label: typeof v.label === "string" ? v.label : "",
          url: typeof v.url === "string" ? v.url : `${origin}/a/${id}@${v.n}/`,
          proxyUrl: `${MAGPIE_A_PREFIX}${id}@${v.n}/`,
        }))
        .sort((a, b) => b.n - a.n)
    : [];

  const shareCandidate =
    (typeof raw.share === "string" ? raw.share : raw.share?.url) ||
    raw.shareUrl ||
    raw.share_url ||
    raw.sharedUrl ||
    raw.shared_url ||
    (typeof raw.shared === "string" ? raw.shared : raw.shared?.url) ||
    null;
  const shareUrl = typeof shareCandidate === "string" && /^https?:\/\//i.test(shareCandidate)
    ? shareCandidate
    : null;
  const shared = Boolean(shareUrl || raw.shared === true || raw.share?.active === true);
  const latestVersion = versions[0]?.n ?? (Number.isInteger(raw.version) ? raw.version : 1);
  const latestAgent = versions[0]?.agent || (typeof raw.agent === "string" ? raw.agent : "");
  const localUrl = typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : `${origin}/a/${id}/`;

  return {
    id,
    title: (typeof raw.title === "string" && raw.title.trim()) ? raw.title.trim() : id,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    updated: typeof raw.updated === "string" ? raw.updated : (versions[0]?.at ?? null),
    agent: latestAgent,
    url: localUrl,
    proxyUrl: `${MAGPIE_A_PREFIX}${id}/`,
    shareUrl,
    shared,
    latestVersion,
    versionCount: versions.length || latestVersion,
    versions,
  };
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

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function rewriteProxiedHtml(html, origin, publicOrigin = "", { isShell = false } = {}) {
  const escaped = escapeRegex(origin);
  const exactOriginA = new RegExp(`${escaped}/a/`, "gi");
  const localhostA = new RegExp(`http://(?:127\\.0\\.0\\.1|localhost):\\d+/a/`, "gi");
  let out = html
    .replace(exactOriginA, MAGPIE_A_PREFIX)
    .replace(localhostA, MAGPIE_A_PREFIX)
    // 让 Magpie 原生壳与页面运行时把 _api / src / home 全部留在同源反代命名空间下，不依赖 Referer
    .replace(/"(api|src|home)":"\/a\//g, `"$1":"${MAGPIE_A_PREFIX}`);

  // 将页面运行时的 C.origin 改写为宿主页 origin（如 https://claude.ai），打通壳与内层沙箱页的 postMessage 握手
  if (typeof publicOrigin === "string" && /^https?:\/\/[^"\\<>\s]+$/i.test(publicOrigin)) {
    const exactOriginProp = new RegExp(`,"origin":"${escaped}"`, "gi");
    out = out.replace(exactOriginProp, `,"origin":${JSON.stringify(publicOrigin)}`);
  }

  // 原生 Viewer Shell：禁用 PWA Service Worker 注册与 Install as App，防止在 claude.ai 下残留 SW
  if (isShell || out.includes("// The viewer shell")) {
    out = out
      .replace(/,"app":"[^"]*"/g, `,"app":""`)
      .replace(/<link\s+rel="manifest"\s+href="[^"]*">/gi, "")
      .replace(/<link\s+rel="icon"\s+href="\/a\//gi, `<link rel="icon" href="${MAGPIE_A_PREFIX}`);
  }
  return out;
}

function sanitizeProxyCsp(csp) {
  if (typeof csp !== "string" || !csp.trim()) return csp;
  return csp
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\b/i.test(part))
    .join("; ");
}

function proxyToMagpie(req, res, upstreamPath, target, { forceShell = false, rawHtmlMode = false, publicOrigin = "" } = {}) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  delete headers["accept-encoding"];
  headers.host = `${target.host}:${target.port}`;
  headers["accept-encoding"] = "identity";
  if (forceShell) {
    headers["sec-fetch-dest"] = "document";
    headers["sec-fetch-mode"] = "navigate";
    headers.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  } else if (rawHtmlMode) {
    headers["sec-fetch-dest"] = "empty";
    headers["sec-fetch-mode"] = "cors";
  }

  const isSsePath = /\/_api\/(?:events|shell)$/.test(upstreamPath.split("?")[0]);
  const upstreamReq = http.request({
    host: target.host,
    port: target.port,
    path: upstreamPath,
    method: req.method,
    headers,
    ...(isSsePath ? { agent: false, timeout: 0 } : { timeout: 30_000 }),
  }, (upstreamRes) => {
    const status = upstreamRes.statusCode || 502;
    const contentType = String(upstreamRes.headers["content-type"] || "");
    const outHeaders = {};
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "transfer-encoding" || lower === "connection" || lower === "keep-alive" || lower === "x-frame-options") continue;
      if (lower === "content-security-policy") {
        const cleaned = sanitizeProxyCsp(Array.isArray(v) ? v.join("; ") : v);
        if (cleaned) outHeaders[k] = cleaned;
        continue;
      }
      if (lower === "location" && typeof v === "string") {
        if (v.startsWith(`${target.origin}/a/`)) {
          outHeaders[k] = `${MAGPIE_A_PREFIX}${v.slice(`${target.origin}/a/`.length)}`;
        } else if (v.startsWith("/a/")) {
          outHeaders[k] = `${MAGPIE_A_PREFIX}${v.slice(3)}`;
        } else {
          outHeaders[k] = v;
        }
        continue;
      }
      outHeaders[k] = v;
    }

    const isSse = /^text\/event-stream\b/i.test(contentType);
    if (isSse) {
      upstreamReq.setTimeout(0);
      delete outHeaders["content-length"];
      res.writeHead(status, outHeaders);
      res.flushHeaders?.();
      upstreamRes.on("error", () => { if (!res.destroyed) res.destroy(); });
      upstreamRes.pipe(res);
      return;
    }

    const isHtml = /^text\/html\b/i.test(contentType) && req.method !== "HEAD";
    if (!isHtml || rawHtmlMode) {
      res.writeHead(status, outHeaders);
      upstreamRes.on("error", () => { if (!res.destroyed) res.destroy(); });
      upstreamRes.pipe(res);
      return;
    }

    const MAX_PROXIED_HTML_BYTES = 16 * 1024 * 1024;
    const chunks = [];
    let htmlBytes = 0;
    let htmlOverflow = false;
    upstreamRes.on("data", (chunk) => {
      htmlBytes += chunk.length;
      if (htmlBytes > MAX_PROXIED_HTML_BYTES) {
        htmlOverflow = true;
        upstreamReq.destroy();
        if (!res.headersSent) {
          sendJson(res, 502, { ok: false, error: "Magpie Artifact HTML 体积超出上限" });
        } else if (!res.destroyed) {
          res.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    upstreamRes.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: "Magpie 响应流中断" });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    upstreamRes.on("end", () => {
      if (htmlOverflow || res.headersSent || res.destroyed) return;
      const rawHtml = Buffer.concat(chunks).toString("utf8");
      const rewritten = Buffer.from(
        rewriteProxiedHtml(rawHtml, target.origin, publicOrigin, { isShell: forceShell }),
        "utf8",
      );
      delete outHeaders["content-length"];
      delete outHeaders["content-encoding"];
      outHeaders["content-length"] = rewritten.length;
      if (!outHeaders["referrer-policy"]) {
        outHeaders["referrer-policy"] = "no-referrer-when-downgrade";
      }
      res.writeHead(status, outHeaders);
      res.end(rewritten);
    });
  });

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy();
    if (!res.headersSent) sendJson(res, 504, { ok: false, error: "Magpie 本地服务响应超时" });
  });
  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { ok: false, error: `无法连接 Magpie 本地服务（${target.origin}）：${err.message}` });
    }
  });
  req.once("aborted", () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });
  res.once("close", () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  if (["GET", "HEAD"].includes(req.method)) {
    upstreamReq.end();
  } else {
    req.pipe(upstreamReq);
  }
}

function hasPathTraversal(rawPath) {
  if (rawPath.includes("..")) return true;
  try {
    return decodeURIComponent(rawPath).includes("..");
  } catch {
    return true;
  }
}

export function isMagpieArtifactReferer(req) {
  const ref = String(req.headers.referer || "");
  return ref.includes(MAGPIE_A_PREFIX);
}

/**
 * 处理 `/__codex_plus/magpie-artifacts/*` 路由以及来自预览帧的 `/a/*`、`/_blob/*` 子请求。
 * 返回 true 表示已接管响应；false 表示与本模块无关。
 */
export function handleMagpieArtifactsRequest(req, res, url, opts = {}) {
  const pathname = url.pathname;
  const isMagpiePrefixed = pathname.startsWith(MAGPIE_ARTIFACTS_PREFIX);

  // 快速短路：绝大多数 claude.ai 请求与 Magpie 无关，先做前缀与子路径匹配再读配置文件，避免热路径每请求 sync stat/read。
  if (!isMagpiePrefixed) {
    if (hasPathTraversal(pathname) || (!pathname.startsWith("/_blob/") && !pathname.startsWith("/a/"))) {
      return false;
    }
    const isBlobAsset = BLOB_PATH_RE.test(pathname);
    const isProxiedSubPath =
      isMagpieArtifactReferer(req) ||
      isBlobAsset ||
      (DIRECT_A_PATH_RE.test(pathname) && String(req.headers.origin || "").toLowerCase() === "null");
    if (!isProxiedSubPath) {
      return false;
    }
    const target = resolveMagpieAddr(opts.env, opts.home);
    proxyToMagpie(req, res, `${pathname}${url.search}`, target, { publicOrigin: url.origin });
    return true;
  }

  const target = resolveMagpieAddr(opts.env, opts.home);
  const sub = pathname.slice(MAGPIE_ARTIFACTS_PREFIX.length);

  // 1. 同源反代 /__codex_plus/magpie-artifacts/a/<ref>/<rest>
  if (sub.startsWith("a/")) {
    const rest = sub.slice(2);
    const slash = rest.indexOf("/");
    const ref = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "/" : rest.slice(slash);
    if (!ARTIFACT_REF_RE.test(ref) || hasPathTraversal(tail)) {
      sendJson(res, 400, { ok: false, error: "无效的 Artifact 地址" });
      return true;
    }
    const forwardedParams = new URLSearchParams(url.search);
    const wantShell = forwardedParams.get("__cm_shell") === "1";
    const wantRaw = forwardedParams.get("__cm_raw") === "1";
    forwardedParams.delete("__cm_shell");
    forwardedParams.delete("__cm_raw");
    const forwardedSearch = forwardedParams.toString() ? `?${forwardedParams.toString()}` : "";
    const forceShell = wantShell && !wantRaw && req.method === "GET" && (tail === "/" || tail === "");
    const rawHtmlMode = wantRaw && req.method === "GET" && (tail === "/" || tail === "");
    proxyToMagpie(req, res, `/a/${ref}${tail}${forwardedSearch}`, target, {
      forceShell,
      rawHtmlMode,
      publicOrigin: url.origin,
    });
    return true;
  }

  // 2. 管理 API：list / share / unshare / open / delete（防跨站 / sandboxed iframe 越权调用）
  if (sub.startsWith("api/") && !isAllowedControlOrigin(req)) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return true;
  }
  const cacheKey = `${resolveMagpieBin(opts.env, opts.home)}::${target.origin}`;
  if (req.method === "GET" && sub === "api/list") {
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const cached = !forceRefresh ? listCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.at < LIST_CACHE_TTL_MS) {
      sendJson(res, 200, cached.payload);
      return true;
    }
    const fetchList = async () => {
      const [cliRes, magpieRunning] = await Promise.all([
        runMagpieCli(["artifacts", "--json"], opts),
        probeMagpieHttp(target),
      ]);
      if (!cliRes.ok) {
        return {
          ok: false,
          magpieInstalled: !cliRes.missing,
          magpieRunning,
          origin: target.origin,
          error: cliRes.missing ? "未找到本机 Magpie 可执行文件" : cliRes.message,
          artifacts: [],
        };
      }
      let parsed = [];
      try {
        const raw = JSON.parse(cliRes.stdout.trim() || "[]");
        if (Array.isArray(raw)) {
          parsed = raw
            .map((item) => normalizeArtifactEntry(item, target.origin))
            .filter(Boolean);
        }
      } catch (err) {
        return {
          ok: false,
          magpieInstalled: true,
          magpieRunning,
          origin: target.origin,
          error: `解析 Magpie Artifacts 列表失败：${err.message}`,
          artifacts: [],
        };
      }
      return {
        ok: true,
        magpieInstalled: true,
        magpieRunning,
        origin: target.origin,
        artifacts: parsed,
      };
    };
    let pending = !forceRefresh ? listInFlight.get(cacheKey) : null;
    if (!pending) {
      pending = fetchList().finally(() => {
        if (listInFlight.get(cacheKey) === pending) listInFlight.delete(cacheKey);
      });
      listInFlight.set(cacheKey, pending);
    }
    pending.then((payload) => {
      if (payload.ok) {
        listCache.set(cacheKey, { at: Date.now(), payload });
      }
      if (!res.headersSent && !res.destroyed) sendJson(res, 200, payload);
    }).catch((err) => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { ok: false, error: err?.message || "读取 Magpie Artifacts 列表失败", artifacts: [] });
      }
    });
    return true;
  }

  if (req.method === "POST" && /^api\/(?:share|unshare|open|delete)$/.test(sub)) {
    const action = sub.slice(4);
    (async () => {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!ARTIFACT_ID_RE.test(id)) {
        return sendJson(res, 400, { ok: false, error: "无效的 Artifact ID" });
      }
      let refArg = id;
      if (action === "open" && body.version != null) {
        const n = Number(body.version);
        if (!Number.isInteger(n) || n < 1 || n > 999999) {
          return sendJson(res, 400, { ok: false, error: "无效的版本号" });
        }
        refArg = `${id}@${n}`;
      }
      const cliRes = await runMagpieCli(["artifacts", action, refArg], opts);
      if (!cliRes.ok) {
        return sendJson(res, 500, { ok: false, error: cliRes.message });
      }
      if (action !== "open") invalidateListCache(cacheKey);
      let shareUrl = null;
      const combined = `${cliRes.stdout}\n${cliRes.stderr}`;
      const urlMatch = combined.match(SHARE_URL_RE);
      if (urlMatch) shareUrl = urlMatch[0];

      let artifact = null;
      if (action === "share" || action === "unshare") {
        const listRes = await runMagpieCli(["artifacts", "--json"], opts);
        if (listRes.ok) {
          try {
            const items = JSON.parse(listRes.stdout.trim() || "[]");
            if (Array.isArray(items)) {
              const found = items.find((item) => item?.id === id);
              artifact = normalizeArtifactEntry(found, target.origin);
              if (!shareUrl && artifact?.shareUrl) shareUrl = artifact.shareUrl;
            }
          } catch {}
        }
      }
      return sendJson(res, 200, {
        ok: true,
        id,
        action,
        shareUrl,
        output: cliRes.stdout.trim(),
        artifact,
      });
    })().catch((err) => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, { ok: false, error: err?.message || "Magpie 操作失败" });
      }
    });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
  return true;
}

function rejectWsUpgrade(socket, statusLine, message) {
  const body = Buffer.from(message, "utf8");
  if (!socket.destroyed && socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusLine}\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${body.length}\r\n` +
      "Connection: close\r\n\r\n",
    );
    socket.end(body, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } else if (!socket.destroyed) {
    socket.destroy();
  }
}

function validWsKey(key) {
  if (typeof key !== "string") return false;
  const decoded = Buffer.from(key, "base64");
  return decoded.length === 16 && decoded.toString("base64") === key;
}

function expectedWsAccept(key) {
  return crypto.createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
}

function formatUpgradeResponse(response) {
  let raw = `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage || ""}\r\n`;
  for (let i = 0; i < response.rawHeaders.length; i += 2) {
    raw += `${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`;
  }
  return `${raw}\r\n`;
}

/**
 * 转发 Magpie Artifact 实时协作房间（`claude.use("room")`）的 WebSocket 连接至本机回环 Magpie。
 * 返回 true 表示已接管该 upgrade 请求；false 表示与本模块无关。
 */
export function handleMagpieArtifactsUpgrade(req, clientSocket, head, url, opts = {}) {
  const pathname = url.pathname;
  let match = pathname.match(WS_PROXIED_LIVE_RE);
  if (!match && String(req.headers.origin || "").toLowerCase() === "null") {
    match = pathname.match(WS_DIRECT_LIVE_RE);
  }
  if (!match) return false;

  const ref = match[1];
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (originHeader && originHeader.toLowerCase() !== "null" && opts.allowedOrigins instanceof Set) {
    if (!opts.allowedOrigins.has(originHeader)) {
      rejectWsUpgrade(clientSocket, "403 Forbidden", "forbidden");
      return true;
    }
  }

  const connection = String(req.headers.connection || "").toLowerCase().split(",").map((part) => part.trim());
  const key = req.headers["sec-websocket-key"];
  if (
    req.method !== "GET" ||
    String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
    !connection.includes("upgrade") ||
    req.headers["sec-websocket-version"] !== "13" ||
    !validWsKey(key) ||
    (head && head.length > MAX_WS_HEAD_BYTES)
  ) {
    rejectWsUpgrade(clientSocket, "400 Bad Request", "invalid websocket request");
    return true;
  }

  if (activeWsConnections >= MAX_WS_CONNECTIONS) {
    rejectWsUpgrade(clientSocket, "503 Service Unavailable", "too many magpie room connections");
    return true;
  }

  const target = resolveMagpieAddr(opts.env, opts.home);
  activeWsConnections += 1;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    activeWsConnections = Math.max(0, activeWsConnections - 1);
  };

  const upstreamHeaders = {
    host: `${target.host}:${target.port}`,
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": key,
    "sec-websocket-version": "13",
  };
  if (typeof req.headers["sec-websocket-protocol"] === "string") {
    upstreamHeaders["sec-websocket-protocol"] = req.headers["sec-websocket-protocol"];
  }

  const upstreamReq = http.request({
    hostname: target.host,
    port: target.port,
    method: "GET",
    path: `/a/${ref}/_api/live${url.search}`,
    agent: false,
    headers: upstreamHeaders,
  });

  clientSocket.pause();
  clientSocket.once("close", () => {
    finish();
    upstreamReq.destroy();
  });

  const fail = (statusLine = "502 Bad Gateway", msg = "magpie live service unavailable") => {
    finish();
    if (!clientSocket.destroyed) rejectWsUpgrade(clientSocket, statusLine, msg);
  };

  upstreamReq.setTimeout(10_000, () => upstreamReq.destroy());
  upstreamReq.on("upgrade", (response, upstreamSocket, upstreamHead) => {
    upstreamReq.setTimeout(0);
    if (finished || clientSocket.destroyed) {
      upstreamSocket.destroy();
      return;
    }
    if (
      response.statusCode !== 101 ||
      String(response.headers.upgrade || "").toLowerCase() !== "websocket" ||
      response.headers["sec-websocket-accept"] !== expectedWsAccept(key)
    ) {
      upstreamSocket.destroy();
      return fail("502 Bad Gateway", "invalid magpie upgrade response");
    }

    const closeNow = () => {
      finish();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    clientSocket.on("error", closeNow);
    upstreamSocket.on("error", closeNow);
    clientSocket.once("end", closeNow);
    clientSocket.once("close", closeNow);
    clientSocket.once("finish", closeNow);
    upstreamSocket.once("end", closeNow);
    upstreamSocket.once("close", closeNow);

    clientSocket.write(formatUpgradeResponse(response));
    if (upstreamHead?.length) clientSocket.write(upstreamHead);
    if (head?.length) upstreamSocket.write(head);
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
    clientSocket.resume();
  });

  upstreamReq.on("response", (response) => {
    const chunks = [];
    response.on("error", () => fail());
    response.on("data", (c) => chunks.push(c));
    response.on("end", () => {
      finish();
      const body = Buffer.concat(chunks);
      const status = response.statusCode || 502;
      const msg = response.statusMessage || "Bad Gateway";
      const ct = response.headers["content-type"] || "text/plain; charset=utf-8";
      if (!clientSocket.destroyed && clientSocket.writable) {
        clientSocket.write(
          `HTTP/1.1 ${status} ${msg}\r\n` +
          `Content-Type: ${ct}\r\n` +
          `Content-Length: ${body.length}\r\n` +
          "Connection: close\r\n\r\n",
        );
        clientSocket.end(body, () => {
          if (!clientSocket.destroyed) clientSocket.destroy();
        });
      } else if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
  });
  upstreamReq.on("error", () => fail());
  upstreamReq.end();
  return true;
}
