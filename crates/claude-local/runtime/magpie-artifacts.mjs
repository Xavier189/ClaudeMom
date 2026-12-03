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
const DEFAULT_MAGPIE_ADDR = "127.0.0.1:3425";
const MAX_JSON_BODY = 64 * 1024;
const CLI_TIMEOUT_MS = 15_000;
const LIST_CACHE_TTL_MS = 4_000;
const SHARE_URL_RE = /https:\/\/usemagpie\.ai\/a\/[A-Za-z0-9_-]+(?:\/[^\s"'<>]*)?/;
const listCache = new Map();
const listInFlight = new Map();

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

export function resolveMagpieAddr(env = process.env, home = os.homedir()) {
  if (env.CLAUDE_LOCAL_MAGPIE_ADDR) {
    return parseLoopbackAddr(env.CLAUDE_LOCAL_MAGPIE_ADDR);
  }
  try {
    const gatewayPath = path.join(resolveMagpieConfigDir(env, home), "gateway.json");
    const data = JSON.parse(fs.readFileSync(gatewayPath, "utf8"));
    if (data && typeof data.addr === "string" && data.addr.trim()) {
      return parseLoopbackAddr(data.addr);
    }
  } catch {}
  return parseLoopbackAddr(DEFAULT_MAGPIE_ADDR);
}

export function resolveMagpieBin(env = process.env, home = os.homedir()) {
  if (env.CLAUDE_LOCAL_MAGPIE_BIN) return env.CLAUDE_LOCAL_MAGPIE_BIN;
  const candidates = [
    "/Applications/magpie.app/Contents/MacOS/magpie",
    path.join(home, "Applications", "magpie.app", "Contents", "MacOS", "magpie"),
    "/usr/local/bin/magpie",
    "/opt/homebrew/bin/magpie",
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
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

function rewriteProxiedHtml(html, origin) {
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactOriginA = new RegExp(`${escaped}/a/`, "gi");
  const localhostA = new RegExp(`http://(?:127\\.0\\.0\\.1|localhost):\\d+/a/`, "gi");
  return html
    .replace(exactOriginA, MAGPIE_A_PREFIX)
    .replace(localhostA, MAGPIE_A_PREFIX);
}

function sanitizeProxyCsp(csp) {
  if (typeof csp !== "string" || !csp.trim()) return csp;
  return csp
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\b/i.test(part))
    .join("; ");
}

function proxyToMagpie(req, res, upstreamPath, target) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  delete headers["accept-encoding"];
  headers.host = `${target.host}:${target.port}`;
  headers["accept-encoding"] = "identity";

  const upstreamReq = http.request({
    host: target.host,
    port: target.port,
    path: upstreamPath,
    method: req.method,
    headers,
    timeout: 30_000,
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

    const isHtml = /^text\/html\b/i.test(contentType) && req.method !== "HEAD";
    if (!isHtml) {
      res.writeHead(status, outHeaders);
      upstreamRes.pipe(res);
      return;
    }

    const chunks = [];
    upstreamRes.on("data", (chunk) => chunks.push(chunk));
    upstreamRes.on("end", () => {
      const rawHtml = Buffer.concat(chunks).toString("utf8");
      const rewritten = Buffer.from(rewriteProxiedHtml(rawHtml, target.origin), "utf8");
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
  req.on("close", () => {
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
  const target = resolveMagpieAddr(opts.env, opts.home);

  // 来自 Magpie Artifact 预览 iframe（含 opaque sandbox origin）的根路径子请求：
  // 1. `/_blob/<id>` 仅 Magpie 使用，claude.ai 不存在该路径；
  // 2. `/a/<ref>/...` 在 Referer 命中或 sandboxed iframe 发起（Origin: null）时透传。
  if (!pathname.startsWith(MAGPIE_ARTIFACTS_PREFIX) && !hasPathTraversal(pathname)) {
    const isBlobAsset = BLOB_PATH_RE.test(pathname);
    const isProxiedSubPath =
      (isMagpieArtifactReferer(req) && (pathname.startsWith("/_blob/") || pathname.startsWith("/a/"))) ||
      isBlobAsset ||
      (DIRECT_A_PATH_RE.test(pathname) && String(req.headers.origin || "").toLowerCase() === "null");
    if (isProxiedSubPath) {
      proxyToMagpie(req, res, `${pathname}${url.search}`, target);
      return true;
    }
  }

  if (!pathname.startsWith(MAGPIE_ARTIFACTS_PREFIX)) {
    return false;
  }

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
    proxyToMagpie(req, res, `/a/${ref}${tail}${url.search}`, target);
    return true;
  }

  // 2. 管理 API：list / share / unshare / open / delete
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
      sendJson(res, 200, payload);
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
    })();
    return true;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
  return true;
}
