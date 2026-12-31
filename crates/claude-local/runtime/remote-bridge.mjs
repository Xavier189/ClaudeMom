// Remote Control Bridge + CCR v2 会话总线 + 手机 Web / PWA 遥控端。
//
// 电脑侧（Claude Desktop 6.x / Claude Code CLI）：
//   1. POST /v1/environments/bridge 注册机器与目录，GET /v1/environments/:id/work/poll 长轮询领任务
//   2. POST /v1/code/sessions/:id/bridge 或 worker/register 建立 CCR v2 会话
//   3. GET  /v1/code/sessions/:id/worker/events/stream 收取手机发来的消息与权限审批（control_response）
//   4. POST /v1/code/sessions/:id/worker/events 回传流式回复、工具调用与权限申请（can_use_tool）
//
// 手机侧（浏览器 / PWA）：
//   - 通过一次性配对码或强随机 Token 鉴权（HttpOnly Cookie / Bearer），默认仅监听 127.0.0.1，
//     按需通过 CLAUDE_LOCAL_REMOTE_HOST=0.0.0.0 或 Tailscale / Cloudflare Tunnel 接入。
//   - 永不自动放行工具权限：所有 can_use_tool 请求在手机端完整展示命令后等待人工确认。

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REMOTE_UI_PATH = path.join(HERE, "remote-ui.html");
let cachedRemoteUiHtml = null;
let cachedRemoteUiMtime = 0;
const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#d97757"/><path d="M32 14v36M14 32h36M19 19l26 26M45 19L19 45" stroke="#fff" stroke-width="5" stroke-linecap="round"/></svg>`;

const MAX_BODY_BYTES = 8 * 1024 * 1024;
// Claude CLI 的 work/poll 超时是 10s，这里必须短于 10s（6s），否则客户端会误判超时并进入重连退避。
const DEFAULT_POLL_TIMEOUT_MS = 6_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const SESSION_ID_RE = /^(?:session_|cse_)[A-Za-z0-9]{1,64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_WORK_QUEUE = 256;
const MAX_WAITERS_PER_ENVIRONMENT = 128;
const MAX_REMOTE_STREAMS = 32;
const MAX_SESSION_EVENTS = 2_000;
const MAX_SESSION_TIMELINE = 2_000;
const MAX_SESSION_EVENT_BYTES = 16 * 1024 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function randomHex(bytes = 12) {
  return crypto.randomBytes(bytes).toString("hex");
}

function mintLocalJwt(subject, expiresInSec = 86400) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    sub: subject,
    session_id: subject,
    iat: now,
    exp: now + expiresInSec,
    iss: "claude-local-bridge",
  })).toString("base64url");
  const sig = crypto.randomBytes(16).toString("base64url");
  return `sk-ant-si-${header}.${payload}.${sig}`;
}

function encodeWorkSecret({ sessionIngressToken, apiBaseUrl, useCodeSessions = true }) {
  return Buffer.from(JSON.stringify({
    version: 1,
    session_ingress_token: sessionIngressToken,
    api_base_url: apiBaseUrl,
    use_code_sessions: useCodeSessions,
  }), "utf8").toString("base64url");
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const map = new Map();
  if (typeof header !== "string") return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      let decoded = val;
      try { decoded = decodeURIComponent(val); } catch {}
      map.set(key, decoded);
    }
  }
  return map;
}

function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const buf = Buffer.concat(chunks);
      buf.tooLarge = tooLarge;
      resolve(buf);
    };
    req.on("data", (chunk) => {
      if (size + chunk.length > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    req.on("end", finish);
    req.on("error", finish);
  });
}

function withBody(req, res, fn) {
  readRawBody(req)
    .then((raw) => {
      if (raw.tooLarge) {
        if (!res.headersSent) sendJson(res, { error: "body_too_large" }, 413);
        return;
      }
      return fn(raw);
    })
    .catch((err) => {
      if (!res.headersSent) sendJson(res, { error: err?.message || "internal_error" }, 500);
    });
}

function parseJson(buffer) {
  try {
    const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

function sendJson(res, value, status = 200, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, html, status = 200) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

/** 归一化 worker 回传的单条事件，提取文本、工具调用和权限审批请求。 */
function extractWorkerItem(raw) {
  const payload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
  if (!payload || typeof payload !== "object") return null;
  const type = String(payload.type || raw?.event_type || "event");
  const id = String(raw?.event_id || payload.uuid || `evt_${randomHex(8)}`);
  const createdAt = raw?.created_at || nowIso();

  // 权限审批 / 用户对话控制请求（Desktop / CLI -> 手机）
  if (type === "control_request" && payload.request && typeof payload.request === "object") {
    const req = payload.request;
    const requestId = String(payload.request_id || req.request_id || id);
    if (req.subtype === "can_use_tool" || req.subtype === "request_user_dialog") {
      const input = req.input && typeof req.input === "object" ? req.input : {};
      const toolName = String(req.tool_name || req.toolName || req.subtype);
      const rawCommand = typeof input.command === "string"
        ? input.command
        : (typeof req.raw_command === "string" ? req.raw_command : "");
      const description = String(
        req.description ||
        req.action_description ||
        input.description ||
        (rawCommand ? `${toolName}: ${rawCommand}` : toolName),
      );
      return {
        kind: "permission_request",
        id,
        requestId,
        subtype: req.subtype,
        toolName,
        input,
        rawCommand,
        description,
        createdAt,
        raw: payload,
      };
    }
    return { kind: "control_request", id, requestId, subtype: req.subtype || "", createdAt, raw: payload };
  }

  if (type === "control_cancel_request") {
    return {
      kind: "control_cancel",
      id,
      requestId: String(payload.request_id || ""),
      createdAt,
    };
  }

  // 助手消息文本 / 工具块
  if (type === "assistant" && payload.message) {
    const content = Array.isArray(payload.message.content) ? payload.message.content : [];
    const textParts = [];
    const tools = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") textParts.push(block.text);
      else if (block?.type === "tool_use") tools.push({ id: block.id, name: block.name, input: block.input || {} });
    }
    return {
      kind: "assistant",
      id,
      model: typeof payload.message.model === "string" ? payload.message.model : undefined,
      text: textParts.join(""),
      tools,
      createdAt,
    };
  }

  if (type === "system" && payload.subtype === "init") {
    return {
      kind: "init",
      id,
      model: typeof payload.model === "string" ? payload.model : undefined,
      permissionMode: typeof payload.permissionMode === "string" ? payload.permissionMode : undefined,
      cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
      createdAt,
    };
  }

  if (type === "control_response" && payload.response && typeof payload.response === "object") {
    const r = payload.response;
    const inner = r.response && typeof r.response === "object" ? r.response : {};
    return {
      kind: "control_response",
      id,
      requestId: String(r.request_id || ""),
      subtype: String(r.subtype || ""),
      error: typeof r.error === "string" ? r.error : undefined,
      model: typeof inner.model === "string" ? inner.model : undefined,
      mode: typeof inner.mode === "string" ? inner.mode : undefined,
      createdAt,
    };
  }

  if (type === "stream_event" && payload.event?.type === "content_block_delta" && payload.event.delta?.type === "text_delta") {
    return {
      kind: "delta",
      id,
      text: String(payload.event.delta.text || ""),
      createdAt,
    };
  }

  if (type === "result") {
    return {
      kind: "result",
      id,
      subtype: String(payload.subtype || "success"),
      text: typeof payload.result === "string" ? payload.result : "",
      isError: payload.is_error === true,
      createdAt,
    };
  }

  if (type === "user" && payload.message) {
    const content = payload.message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((b) => b?.type === "text").map((b) => b.text).join("")
        : "";
    if (!text) return null;
    return { kind: "user", id, text, createdAt };
  }

  return { kind: "system", id, eventType: type, createdAt, summary: payload.subtype || type };
}

function detectLanIp() {
  try {
    const nets = os.networkInterfaces();
    const candidates = [];
    for (const [name, list] of Object.entries(nets)) {
      for (const info of list || []) {
        if (info.family !== "IPv4" || info.internal) continue;
        const ip = info.address;
        // 跳过链路本地地址与常见代理 TUN 虚拟网段（198.18.0.0/15）
        if (ip.startsWith("169.254.") || ip.startsWith("198.18.") || ip.startsWith("198.19.")) continue;
        const isPrivate = ip.startsWith("192.168.") || ip.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
        const isTun = /^(utun|tun|tap|ppp)/i.test(name);
        candidates.push({ ip, score: (isPrivate ? 2 : 0) + (isTun ? 0 : 1) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    if (candidates.length) return candidates[0].ip;
  } catch {}
  return "127.0.0.1";
}

export function rewriteSystemModelHint(system, modelId, displayName = "") {
  if (!system || !modelId) return system;
  const label = String(displayName || modelId).trim();
  const rewriteText = (text) => {
    if (typeof text !== "string" || (!text.includes("powered by the model named") && !text.includes("exact model ID is"))) {
      return text;
    }
    return text
      .replace(
        /You are powered by the model named [^\n]+?\.(?=\s|$)/g,
        () => `You are powered by the model named ${label}.`,
      )
      .replace(
        /The exact model ID is [^\n]+?\.(?=\s|$)/g,
        () => `The exact model ID is ${modelId}.`,
      );
  };
  if (typeof system === "string") return rewriteText(system);
  if (Array.isArray(system)) {
    return system.map((block) => {
      if (block && typeof block === "object" && typeof block.text === "string") {
        const nextText = rewriteText(block.text);
        if (nextText !== block.text) return { ...block, text: nextText };
      }
      return block;
    });
  }
  return system;
}

function mobilePwaHtml() {
  try {
    const mtime = fs.statSync(REMOTE_UI_PATH).mtimeMs;
    if (cachedRemoteUiHtml !== null && cachedRemoteUiMtime === mtime) return cachedRemoteUiHtml;
    cachedRemoteUiHtml = fs.readFileSync(REMOTE_UI_PATH, "utf8");
    cachedRemoteUiMtime = mtime;
    return cachedRemoteUiHtml;
  } catch {
    return cachedRemoteUiHtml ?? "<!doctype html><html><body>Remote UI unavailable</body></html>";
  }
}

/**
 * 创建本地 Remote Control Bridge + CCR v2 总线 + 手机 Web 遥控服务。
 *
 * @param {object} [options]
 * @param {string} [options.apiBaseUrl]      回填给 Desktop/CLI 的 api_base_url（默认 https://api.anthropic.com）
 * @param {string} [options.accessToken]     强随机访问令牌（默认现生成 256-bit hex）
 * @param {number} [options.pollTimeoutMs]   work/poll 长轮询等待毫秒（默认 12000）
 * @param {number} [options.keepaliveMs]     SSE 保活间隔毫秒（默认 15000）
 * @param {(line: string) => void} [options.log]
 */
export function createRemoteBridge({
  apiBaseUrl = "https://api.anthropic.com",
  accessToken = crypto.randomBytes(32).toString("hex"),
  localToken = "",
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  keepaliveMs = DEFAULT_KEEPALIVE_MS,
  stateFile = null,
  getModels = () => ({ defaultModel: "", models: [] }),
  log = () => {},
} = {}) {
  const environments = new Map();
  const sessions = new Map();
  const cliSessionIndex = new Map(); // cliSessionId (UUID) -> canonical sessionId
  const watchStreams = new Set();
  let watchSeq = 1;
  const activePairCodes = new Map(); // code -> expiresAtMs
  let saveTimer = null;
  let stateDirty = false;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const NATIVE_CLAUDE_MODEL_RE = /^(?:claude-|opus|sonnet|haiku|default\b)/i;

  function toCseId(id) {
    return String(id || "").replace(/^session_/, "cse_");
  }

  function bindCliSession(session, cliId) {
    if (typeof cliId !== "string" || !UUID_RE.test(cliId)) return;
    if (session.cliSessionId && session.cliSessionId !== cliId) {
      cliSessionIndex.delete(session.cliSessionId);
    }
    session.cliSessionId = cliId;
    cliSessionIndex.set(cliId, session.id);
  }

  function flushState() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!stateFile || !stateDirty) return;
    try {
      const payload = {
        version: 1,
        sessions: [...sessions.values()].map((s) => ({
          id: s.id,
          cliSessionId: s.cliSessionId || "",
          title: s.title,
          environmentId: s.environmentId,
          directory: s.directory,
          model: s.model,
          modelOverride: s.modelOverride || "",
          permissionMode: s.permissionMode,
          tags: s.tags,
          clientMetadata: s.clientMetadata,
          status: s.status === "running" || s.status === "requires_action" ? "idle" : s.status,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          timeline: s.timeline.slice(-200),
        })),
      };
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      stateDirty = false;
    } catch (err) {
      log(`remote-bridge save state failed: ${err?.message || err}`);
    }
  }

  function scheduleSave() {
    if (!stateFile) return;
    stateDirty = true;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushState, 200);
    saveTimer.unref?.();
  }

  function loadState() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (!raw || !Array.isArray(raw.sessions)) return;
      for (const item of raw.sessions) {
        const sid = canonicalSessionId(item?.id);
        if (!sid || sessions.has(sid)) continue;
        const loaded = {
          id: sid,
          cliSessionId: typeof item.cliSessionId === "string" ? item.cliSessionId : "",
          title: String(item.title || "Remote session"),
          environmentId: typeof item.environmentId === "string" ? item.environmentId : null,
          directory: typeof item.directory === "string" ? item.directory : "",
          model: typeof item.model === "string" ? item.model : "",
          modelOverride: typeof item.modelOverride === "string" ? item.modelOverride : "",
          permissionMode: typeof item.permissionMode === "string" ? item.permissionMode : "default",
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          clientMetadata: item.clientMetadata && typeof item.clientMetadata === "object" ? item.clientMetadata : null,
          status: item.status === "archived" ? "archived" : "idle",
          workerEpoch: 0,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : nowIso(),
          updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : nowIso(),
          nextSeq: 1,
          clientEvents: [],
          workerEvents: [],
          timeline: Array.isArray(item.timeline) ? item.timeline : [],
          pendingPermissions: new Map(),
          workerStreams: new Set(),
          mobileStreams: new Set(),
          dispatchedWorkIds: new Set(),
          workSecrets: new Set(),
          sessionIngressTokens: new Set(),
          workerTokens: new Set(),
        };
        sessions.set(sid, loaded);
        if (loaded.cliSessionId) bindCliSession(loaded, loaded.cliSessionId);
      }
      if (sessions.size > 0) log(`remote-bridge loaded ${sessions.size} persisted session(s)`);
    } catch (err) {
      log(`remote-bridge load state failed: ${err?.message || err}`);
    }
  }

  function mintPairCode(ttlMs = 10 * 60 * 1000) {
    // 清理已过期配对码
    const now = Date.now();
    for (const [k, exp] of activePairCodes) {
      if (exp <= now) activePairCodes.delete(k);
    }
    const code = crypto.randomBytes(12).toString("base64url");
    activePairCodes.set(code, now + ttlMs);
    return code;
  }

  function consumePairCode(code) {
    const key = String(code || "").trim();
    if (!key) return false;
    if (timingSafeEquals(key, accessToken)) return true;
    const exp = activePairCodes.get(key);
    if (!exp || exp <= Date.now()) {
      activePairCodes.delete(key);
      return false;
    }
    activePairCodes.delete(key);
    return true;
  }

  function isAuthorizedMobile(req) {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth.startsWith("Bearer ") && timingSafeEquals(auth.slice(7).trim(), accessToken)) return true;
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get("claude_remote_token");
    if (cookieToken && timingSafeEquals(cookieToken, accessToken)) return true;
    return false;
  }

  function requestTokens(req) {
    const tokens = [];
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (auth.startsWith("Bearer ")) tokens.push(auth.slice(7).trim());
    if (typeof req.headers["x-api-key"] === "string") tokens.push(req.headers["x-api-key"].trim());
    for (const name of ["x-environment-secret", "x-work-secret", "x-session-ingress-token"]) {
      if (typeof req.headers[name] === "string") tokens.push(req.headers[name].trim());
    }
    return tokens.filter(Boolean);
  }

  function hasAnyToken(req, candidates) {
    return requestTokens(req).some((supplied) => candidates.some((expected) => timingSafeEquals(supplied, expected)));
  }

  function localTokenAuthorized(req) {
    return Boolean(localToken) && hasAnyToken(req, [localToken]);
  }

  function environmentAuthorized(req, env) {
    if (!env) return false;
    return localTokenAuthorized(req) || hasAnyToken(req, [env.secret, ...env.workSecrets]);
  }

  function sessionAuthorized(req, session) {
    if (!session) return localTokenAuthorized(req);
    const env = session.environmentId ? environments.get(session.environmentId) : null;
    return localTokenAuthorized(req) ||
      (env && environmentAuthorized(req, env)) ||
      hasAnyToken(req, [...session.workSecrets, ...session.sessionIngressTokens, ...session.workerTokens]);
  }

  function denyUnauthorized(res) {
    sendJson(res, { error: { type: "authentication_error", message: "Remote bridge credential required" } }, 401, {
      "www-authenticate": "Bearer",
    });
    return true;
  }

  function envView(env) {
    return {
      id: env.id,
      machineName: env.machineName,
      directory: env.directory,
      branch: env.branch,
      gitRepoUrl: env.gitRepoUrl,
      maxSessions: env.maxSessions,
      online: env.online,
      registeredAt: env.registeredAt,
      lastSeenAt: env.lastSeenAt,
      queuedWork: env.workQueue.length,
    };
  }

  function sessionSummary(s, { useCsePrefix = false } = {}) {
    const outId = useCsePrefix ? toCseId(s.id) : s.id;
    const messageCount = s.timeline.filter((t) => t.kind === "user" || t.kind === "assistant" || (t.kind === "result" && t.text)).length;
    let lastPreview = "";
    for (let i = s.timeline.length - 1; i >= 0; i -= 1) {
      const item = s.timeline[i];
      if ((item.kind === "assistant" || item.kind === "user" || item.kind === "result") && item.text) {
        lastPreview = String(item.text).replace(/\s+/g, " ").trim().slice(0, 80);
        break;
      }
    }
    return {
      id: outId,
      session_id: outId,
      title: s.title,
      environment_id: s.environmentId,
      directory: s.directory || (s.environmentId && environments.get(s.environmentId)?.directory) || "",
      model: s.model || "",
      permissionMode: s.permissionMode || "default",
      workerConnected: s.workerStreams.size > 0,
      messageCount,
      lastPreview,
      session_status: s.status,
      status: s.status,
      lifecycle_status: s.status,
      tags: s.tags,
      config: { origin: "web_claude_ai", ...(s.model ? { model: s.model } : {}), ...(s.directory ? { cwd: s.directory } : {}) },
      ...(s.clientMetadata ? { client_metadata: s.clientMetadata } : {}),
      worker_epoch: s.workerEpoch,
      created_at: s.createdAt,
      updated_at: s.updatedAt,
      pendingPermissions: s.pendingPermissions.size,
    };
  }

  function sessionDetail(s) {
    trimSessionBuffers(s);
    return {
      ...sessionSummary(s),
      timeline: s.timeline,
      pendingPermissions: [...s.pendingPermissions.values()],
    };
  }

  function writeSse(res, eventName, data, id = null) {
    if (res.writableEnded || res.destroyed) return false;
    let frame = "";
    if (id !== null && id !== undefined) frame += `id: ${id}\n`;
    if (eventName) frame += `event: ${eventName}\n`;
    frame += `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
    try {
      return res.write(frame);
    } catch {
      return false;
    }
  }

  function trimSessionBuffers(session) {
    const trim = (items, limit) => {
      while (items.length > limit) items.shift();
    };
    trim(session.clientEvents, MAX_SESSION_EVENTS);
    trim(session.workerEvents, MAX_SESSION_EVENTS);
    trim(session.timeline, MAX_SESSION_TIMELINE);
    const totalBytes = () => session.clientEvents.reduce((sum, item) => sum + JSON.stringify(item).length, 0) +
      session.workerEvents.reduce((sum, item) => sum + JSON.stringify(item).length, 0) +
      session.timeline.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    while (totalBytes() > MAX_SESSION_EVENT_BYTES && (session.workerEvents.length || session.clientEvents.length || session.timeline.length)) {
      if (session.workerEvents.length) session.workerEvents.shift();
      else if (session.clientEvents.length) session.clientEvents.shift();
      else session.timeline.shift();
    }
    while (session.pendingPermissions.size > 256) {
      const oldest = session.pendingPermissions.keys().next().value;
      session.pendingPermissions.delete(oldest);
    }
  }

  function notifyWatchers(eventName, session) {
    if (!session?.environmentId) return;
    watchSeq += 1;
    const status = session.status === "archived"
      ? "SESSION_STATUS_ARCHIVED"
      : session.status === "failed"
        ? "SESSION_STATUS_FAILED"
        : "SESSION_STATUS_ACTIVE";
    const workerStatus = session.pendingPermissions.size > 0
      ? "WORKER_STATUS_REQUIRES_ACTION"
      : session.status === "running"
        ? "WORKER_STATUS_RUNNING"
        : "WORKER_STATUS_IDLE";
    const payload = {
      id: session.id,
      environment_id: session.environmentId,
      status,
      worker_status: workerStatus,
      last_event_at: session.updatedAt,
    };
    const token = `rt_${watchSeq}`;
    for (const res of [...watchStreams]) {
      if (!writeSse(res, eventName, payload, token)) watchStreams.delete(res);
    }
  }

  const MAX_CLIENT_EVENTS = 1000;
  const MAX_WORKER_EVENTS = 2000;
  const MAX_TIMELINE_ITEMS = 500;
  const MAX_DISPATCHED_WORK_IDS = 200;
  const MOBILE_DELTA_THROTTLE_MS = 80;
  const mobileNotifyTimers = new Map();

  function trimTimeline(session) {
    if (session.timeline.length > MAX_TIMELINE_ITEMS) {
      session.timeline.splice(0, session.timeline.length - MAX_TIMELINE_ITEMS);
    }
  }

  function notifyMobile(session) {
    const pendingTimer = mobileNotifyTimers.get(session.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      mobileNotifyTimers.delete(session.id);
    }
    if (!session.mobileStreams.size) return;
    const snap = sessionDetail(session);
    for (const res of [...session.mobileStreams]) {
      if (!writeSse(res, "snapshot", snap)) session.mobileStreams.delete(res);
    }
  }

  function scheduleMobileNotify(session) {
    if (!session.mobileStreams.size || mobileNotifyTimers.has(session.id)) return;
    const timer = setTimeout(() => {
      mobileNotifyTimers.delete(session.id);
      notifyMobile(session);
    }, MOBILE_DELTA_THROTTLE_MS);
    timer.unref?.();
    mobileNotifyTimers.set(session.id, timer);
  }

  function ensureEnvironment(id, body = {}) {
    const envId = (typeof id === "string" && SAFE_ID_RE.test(id)) ? id : `env_${randomHex(10)}`;
    const existing = environments.get(envId);
    const now = nowIso();
    if (existing) {
      existing.online = true;
      existing.lastSeenAt = now;
      if (typeof body.machine_name === "string" && body.machine_name) existing.machineName = body.machine_name;
      if (typeof body.directory === "string") existing.directory = body.directory;
      if (typeof body.branch === "string") existing.branch = body.branch;
      if (typeof body.git_repo_url === "string") existing.gitRepoUrl = body.git_repo_url;
      if (Number.isFinite(body.max_sessions)) existing.maxSessions = body.max_sessions;
      if (body.metadata && typeof body.metadata === "object") existing.metadata = body.metadata;
      return existing;
    }
    const env = {
      id: envId,
      secret: `envsec_${randomHex(16)}`,
      machineName: String(body.machine_name || os.hostname() || "Local Mac"),
      directory: typeof body.directory === "string" ? body.directory : "",
      branch: typeof body.branch === "string" ? body.branch : "",
      gitRepoUrl: typeof body.git_repo_url === "string" ? body.git_repo_url : "",
      maxSessions: Number.isFinite(body.max_sessions) ? body.max_sessions : 8,
      metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
      online: true,
      registeredAt: now,
      lastSeenAt: now,
      workQueue: [],
      waiters: new Set(),
      workSecrets: new Set(),
    };
    environments.set(envId, env);
    log(`remote-bridge env registered id=${envId} dir=${env.directory || "(none)"}`);
    return env;
  }

  function canonicalSessionId(id) {
    if (typeof id !== "string") return "";
    const m = id.match(/^(?:session_|cse_)([A-Za-z0-9]{1,64})$/);
    return m ? `session_${m[1]}` : "";
  }

  function findSession(id) {
    const key = canonicalSessionId(id);
    return key ? sessions.get(key) || null : null;
  }

  function matchEnvByDirectory(dir) {
    if (!dir || typeof dir !== "string") return null;
    for (const env of environments.values()) {
      if (env.directory === dir) return env;
    }
    return null;
  }

  function sessionLimitReached(env) {
    if (!env || !Number.isFinite(env.maxSessions)) return false;
    const active = [...sessions.values()].filter((session) => session.environmentId === env.id && session.status !== "archived").length;
    return active >= Math.max(0, Math.floor(env.maxSessions));
  }

  function createSession({ id, title = "Remote session", environmentId = null, directory = "", model = "", permissionMode = "default", tags = [] } = {}) {
    const sessionId = canonicalSessionId(id) || `session_${randomHex(12)}`;
    if (sessions.has(sessionId)) {
      const existing = sessions.get(sessionId);
      if (environmentId && !existing.environmentId) existing.environmentId = environmentId;
      if (directory && !existing.directory) existing.directory = directory;
      if (model && !existing.model) existing.model = model;
      return existing;
    }
    const matchedEnv = environmentId ? environments.get(environmentId) : matchEnvByDirectory(directory);
    const resolvedEnvId = environmentId || matchedEnv?.id || null;
    const resolvedDir = directory || matchedEnv?.directory || "";
    const now = nowIso();
    const session = {
      id: sessionId,
      cliSessionId: "",
      title: String(title || "Remote session"),
      environmentId: resolvedEnvId,
      directory: resolvedDir,
      model: typeof model === "string" ? model : "",
      modelOverride: "",
      permissionMode: ["default", "acceptEdits", "plan"].includes(permissionMode) ? permissionMode : "default",
      tags: Array.isArray(tags) ? tags.map(String) : [],
      clientMetadata: null,
      status: "idle",
      workerEpoch: 0,
      createdAt: now,
      updatedAt: now,
      nextSeq: 1,
      clientEvents: [],
      workerEvents: [],
      timeline: [],
      pendingPermissions: new Map(),
      workerStreams: new Set(),
      mobileStreams: new Set(),
      dispatchedWorkIds: new Set(),
      workSecrets: new Set(),
      sessionIngressTokens: new Set(),
      workerTokens: new Set(),
    };
    sessions.set(sessionId, session);
    notifyWatchers("added", session);
    scheduleSave();
    return session;
  }

  function resolveEnvForSession(session) {
    if (session.environmentId && environments.has(session.environmentId)) {
      return environments.get(session.environmentId);
    }
    if (session.directory) {
      const byDir = matchEnvByDirectory(session.directory);
      if (byDir) {
        session.environmentId = byDir.id;
        return byDir;
      }
    }
    const online = [...environments.values()].find((e) => e.online);
    if (online) {
      session.environmentId = online.id;
      if (!session.directory) session.directory = online.directory;
      return online;
    }
    return null;
  }

  function wakeSessionIfNeeded(session, overrideBaseUrl = apiBaseUrl) {
    if (session.workerStreams.size > 0) return null;
    const env = resolveEnvForSession(session);
    if (!env) return null;
    // 避免同一会话在 workQueue 里重复排队
    if (env.workQueue.some((w) => w?.data?.id === session.id)) return null;
    if (session.status === "archived") session.status = "idle";
    return enqueueWork(env.id, session, overrideBaseUrl);
  }

  function enqueueWork(envId, session, overrideBaseUrl = apiBaseUrl) {
    const env = environments.get(envId);
    if (!env) return null;
    if (env.waiters.size === 0 && env.workQueue.length >= MAX_WORK_QUEUE) return null;
    const workId = `work_${randomHex(10)}`;
    const token = mintLocalJwt(session.id);
    const work = {
      id: workId,
      data: { type: "session", id: session.id },
      secret: encodeWorkSecret({
        sessionIngressToken: token,
        apiBaseUrl: overrideBaseUrl,
        useCodeSessions: true,
      }),
      createdAt: nowIso(),
    };
    env.workSecrets.add(work.secret);
    session.workSecrets.add(work.secret);
    session.sessionIngressTokens.add(token);
    session.dispatchedWorkIds.add(workId);
    while (session.dispatchedWorkIds.size > MAX_DISPATCHED_WORK_IDS) {
      const oldest = session.dispatchedWorkIds.values().next().value;
      if (oldest === undefined) break;
      session.dispatchedWorkIds.delete(oldest);
    }
    notifyWatchers("changed", session);
    if (env.waiters.size > 0) {
      const waiter = env.waiters.values().next().value;
      env.waiters.delete(waiter);
      waiter(work);
      return work;
    }
    env.workQueue.push(work);
    return work;
  }

  /** 向 Desktop/CLI 的 CCR v2 worker SSE 流推送一条 client_event。 */
  function pushClientEvent(session, eventType, payload) {
    const seq = session.nextSeq++;
    const envelope = {
      sequence_num: seq,
      event_id: `evt_${randomHex(8)}`,
      event_type: eventType,
      payload,
      created_at: nowIso(),
    };
    session.clientEvents.push(envelope);
    trimSessionBuffers(session);
    session.updatedAt = envelope.created_at;
    for (const res of [...session.workerStreams]) {
      if (!writeSse(res, "client_event", envelope, seq)) {
        session.workerStreams.delete(res);
      }
    }
    return envelope;
  }

  function sendUserMessage(session, text) {
    const uuid = crypto.randomUUID();
    const payload = {
      type: "user",
      uuid,
      session_id: session.id,
      parent_tool_use_id: null,
      message: { role: "user", content: String(text) },
    };
    session.timeline.push({ kind: "user", id: uuid, text: String(text), createdAt: nowIso() });
    session.status = "running";
    const env = pushClientEvent(session, "user", payload);
    wakeSessionIfNeeded(session, apiBaseUrl);
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function sendSetModel(session, model) {
    const next = typeof model === "string" ? model.trim() : "";
    if (!next) return null;
    session.model = next;
    session.modelOverride = next;
    let env = null;
    // 内置 claude-* / 别名走原生 CCR v2 set_model；第三方/Magpie 模型 ID 会被 Claude Code 本地拒绝，
    // 改为记录 modelOverride，在 proxy.mjs forwardGateway 按 cliSessionId 透明改写请求模型。
    if (NATIVE_CLAUDE_MODEL_RE.test(next)) {
      const payload = {
        type: "control_request",
        request_id: `req_model_${randomHex(6)}`,
        request: { subtype: "set_model", model: next },
      };
      env = pushClientEvent(session, "control_request", payload);
    }
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function resolveModelOverride(cliSessionId) {
    if (typeof cliSessionId === "string" && cliSessionId) {
      const sid = cliSessionIndex.get(cliSessionId);
      if (sid) {
        const s = sessions.get(sid);
        return s?.modelOverride || "";
      }
      // 尚未绑定 cliSessionId：若当前恰好只有一个运行中的未绑定远程会话，自动完成绑定，保证后续多会话并行不串模型。
      if (UUID_RE.test(cliSessionId)) {
        const unbound = [...sessions.values()].filter((s) => s.status === "running" && s.workerStreams.size > 0 && !s.cliSessionId);
        if (unbound.length === 1) {
          bindCliSession(unbound[0], cliSessionId);
          scheduleSave();
          return unbound[0].modelOverride || "";
        }
      }
    }
    // 兜底：无 cliSessionId 或抢在绑定前到达时，仅在全局唯一活跃远程会话带覆盖时生效。
    const active = [...sessions.values()].filter((s) => s.status === "running" && s.workerStreams.size > 0 && s.modelOverride);
    if (active.length === 1) return active[0].modelOverride;
    return "";
  }

  function sendSetPermissionMode(session, mode) {
    const allowed = new Set(["default", "acceptEdits", "plan"]);
    if (!allowed.has(mode)) return null;
    session.permissionMode = mode;
    const payload = {
      type: "control_request",
      request_id: `req_mode_${randomHex(6)}`,
      request: { subtype: "set_permission_mode", mode },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function sendRenameSession(session, title) {
    const next = String(title || "").trim().slice(0, 120);
    if (!next) return null;
    session.title = next;
    session.updatedAt = nowIso();
    const payload = {
      type: "control_request",
      request_id: `req_rename_${randomHex(6)}`,
      request: { subtype: "rename_session", title: next },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    notifyWatchers("changed", session);
    scheduleSave();
    return env;
  }

  function sendPermissionDecision(session, requestId, { behavior = "deny", message = "", updatedInput } = {}) {
    const allow = behavior === "allow";
    const pending = session.pendingPermissions.get(requestId);
    session.pendingPermissions.delete(requestId);
    const responseBody = allow
      ? { behavior: "allow", updatedInput: updatedInput ?? pending?.input ?? {} }
      : { behavior: "deny", message: message || "Denied from mobile remote control" };
    const payload = {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: responseBody,
      },
    };
    session.timeline.push({
      kind: "system",
      id: `perm_${randomHex(6)}`,
      text: `${allow ? "已允许" : "已拒绝"}：${pending?.toolName || requestId}`,
      createdAt: nowIso(),
    });
    if (session.pendingPermissions.size === 0 && session.status === "requires_action") {
      session.status = "running";
    }
    const env = pushClientEvent(session, "control_response", payload);
    notifyMobile(session);
    scheduleSave();
    return env;
  }

  function sendInterrupt(session) {
    const payload = {
      type: "control_request",
      request_id: `req_${randomHex(8)}`,
      request: { subtype: "interrupt" },
    };
    const env = pushClientEvent(session, "control_request", payload);
    notifyMobile(session);
    return env;
  }

  function ingestWorkerEvents(session, body) {
    const list = Array.isArray(body)
      ? body
      : Array.isArray(body?.events)
        ? body.events
        : body && typeof body === "object"
          ? [body]
          : [];
    let hasNonDelta = false;
    for (const raw of list) {
      session.workerEvents.push(raw);
      if (session.workerEvents.length > MAX_WORKER_EVENTS) {
        session.workerEvents.splice(0, session.workerEvents.length - MAX_WORKER_EVENTS);
      }
      const rawPayload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
      const candidateCliId = rawPayload?.session_id || raw?.session_id || rawPayload?.message?.session_id;
      if (candidateCliId) bindCliSession(session, candidateCliId);
      const item = extractWorkerItem(raw);
      if (!item) continue;
      if (item.kind !== "delta") hasNonDelta = true;
      if (item.kind === "init") {
        if (item.model && !session.modelOverride) session.model = item.model;
        if (item.permissionMode) session.permissionMode = item.permissionMode;
        if (item.cwd && !session.directory) {
          session.directory = item.cwd;
          const env = matchEnvByDirectory(item.cwd);
          if (env && !session.environmentId) session.environmentId = env.id;
        }
      } else if (item.kind === "control_response") {
        if (item.model && !session.modelOverride) session.model = item.model;
        if (item.mode) session.permissionMode = item.mode;
        if (item.subtype === "error" && item.error) {
          session.timeline.push({ kind: "system", id: item.id, text: `操作失败：${item.error}`, createdAt: item.createdAt });
        }
      } else if (item.kind === "permission_request") {
        session.pendingPermissions.set(item.requestId, item);
        session.status = "requires_action";
        session.timeline.push(item);
      } else if (item.kind === "control_cancel") {
        session.pendingPermissions.delete(item.requestId);
        if (session.pendingPermissions.size === 0 && session.status === "requires_action") {
          session.status = "running";
        }
      } else if (item.kind === "delta") {
        const last = session.timeline[session.timeline.length - 1];
        if (last && last.kind === "assistant" && last.streaming) {
          last.text += item.text;
        } else {
          session.timeline.push({ kind: "assistant", id: item.id, text: item.text, tools: [], streaming: true, createdAt: item.createdAt });
        }
      } else if (item.kind === "assistant") {
        if (item.model && !session.modelOverride) session.model = item.model;
        const last = session.timeline[session.timeline.length - 1];
        if (last && last.kind === "assistant" && last.streaming) {
          last.text = item.text || last.text;
          last.tools = item.tools;
          last.streaming = false;
        } else if (!session.timeline.some((t) => t.kind === "assistant" && t.id === item.id)) {
          session.timeline.push(item);
        }
      } else if (item.kind === "result") {
        session.status = "idle";
        session.pendingPermissions.clear();
        const last = session.timeline[session.timeline.length - 1];
        const dupText = last && (last.kind === "assistant" || last.kind === "result") && last.text === item.text;
        if (item.text && !dupText) session.timeline.push(item);
        else if (dupText && item.isError) last.isError = true;
      } else if (item.kind === "user") {
        if (!session.timeline.some((t) => t.kind === "user" && t.id === item.id)) {
          session.timeline.push(item);
        }
      }
      trimTimeline(session);
    }
    trimSessionBuffers(session);
    session.updatedAt = nowIso();
    if (hasNonDelta) notifyMobile(session);
    else scheduleMobileNotify(session);
    scheduleSave();
  }

  loadState();

  // ── Desktop / CLI Bridge & CCR v2 HTTP 处理器 ───────────────
  function handleBridgeApi(req, res, url, effectiveApiBase = apiBaseUrl) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;

    // 1. 环境注册与生命周期：/v1/environments/bridge*
    if (method === "POST" && p === "/v1/environments/bridge") {
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const env = ensureEnvironment(body.environment_id, body);
        sendJson(res, { environment_id: env.id, environment_secret: env.secret });
      });
      return true;
    }

    const envDelete = p.match(/^\/v1\/environments\/bridge\/([A-Za-z0-9_-]{1,256})$/);
    if (envDelete && method === "DELETE") {
      const env = environments.get(envDelete[1]);
      if (env && !environmentAuthorized(req, env)) return denyUnauthorized(res);
      if (env) {
        env.online = false;
        for (const waiter of env.waiters) waiter(null);
        env.waiters.clear();
        environments.delete(env.id);
      }
      sendJson(res, { ok: true });
      return true;
    }

    const envOffline = p.match(/^\/v1\/environments\/bridge\/([A-Za-z0-9_-]{1,256})\/offline$/);
    if (envOffline && method === "POST") {
      withBody(req, res, () => {
        const env = environments.get(envOffline[1]);
        if (env && !environmentAuthorized(req, env)) return denyUnauthorized(res);
        if (env) {
          env.online = false;
          for (const waiter of env.waiters) waiter(null);
          env.waiters.clear();
        }
        sendJson(res, { ok: true });
      });
      return true;
    }

    const envPoll = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/work\/poll$/);
    if (envPoll && method === "GET") {
      const env = environments.get(envPoll[1]);
      if (!env) {
        sendJson(res, { error: { type: "not_found_error", message: "environment not found" } }, 404);
        return true;
      }
      if (!environmentAuthorized(req, env)) return denyUnauthorized(res);
      env.online = true;
      env.lastSeenAt = nowIso();
      if (env.workQueue.length > 0) {
        sendJson(res, env.workQueue.shift());
        return true;
      }
      if (env.waiters.size >= MAX_WAITERS_PER_ENVIRONMENT) {
        sendJson(res, { error: { type: "rate_limit_error", message: "too many environment pollers" } }, 429);
        return true;
      }
      let settled = false;
      const done = (work) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        env.waiters.delete(done);
        if (res.writableEnded || res.destroyed) return;
        if (work) sendJson(res, work);
        else {
          // Claude Desktop 的 J5 校验器强校验 HTTP 200（遇 204 会判为 Poll 失败并重连）；
          // Claude CLI 同时兼容 HTTP 200 + null（!y.data）。
          sendJson(res, null);
        }
      };
      const timer = setTimeout(() => done(null), pollTimeoutMs);
      timer.unref?.();
      env.waiters.add(done);
      req.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          env.waiters.delete(done);
        }
      });
      return true;
    }

    const envWorkAction = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/work\/([A-Za-z0-9_-]{1,256})\/(ack|heartbeat|stop)$/);
    if (envWorkAction && method === "POST") {
      withBody(req, res, () => {
        const env = environments.get(envWorkAction[1]);
        if (env && !environmentAuthorized(req, env)) return denyUnauthorized(res);
        if (env) env.lastSeenAt = nowIso();
        sendJson(res, { ok: true });
      });
      return true;
    }

    const envReconnect = p.match(/^\/v1\/environments\/([A-Za-z0-9_-]{1,256})\/bridge\/reconnect$/);
    if (envReconnect && method === "POST") {
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const env = environments.get(envReconnect[1]);
        if (env && !environmentAuthorized(req, env)) return denyUnauthorized(res);
        if (env && typeof body.session_id === "string") {
          const s = createSession({ id: body.session_id, environmentId: env.id });
          enqueueWork(env.id, s, effectiveApiBase);
        }
        sendJson(res, { ok: true });
      });
      return true;
    }

    // 1.5 Desktop 环境列表与清理：GET /v1/environment_providers/private/organizations/:org/environments
    if (method === "GET" && /^\/v1\/environment_providers\/private\/organizations\/[^/]+\/environments$/.test(p)) {
      if (!localTokenAuthorized(req)) return denyUnauthorized(res);
      const list = [...environments.values()].map((env) => ({
        environment_id: env.id,
        id: env.id,
        kind: "bridge",
        state: env.online ? "active" : "offline",
        bridge_info: {
          directory: env.directory,
          machine_name: env.machineName,
        },
      }));
      sendJson(res, { environments: list, data: list });
      return true;
    }

    // 2. 会话监听（SSE）、列表（含 resume_token）与创建：/v1/code/sessions*
    const wantsSse = typeof req.headers.accept === "string" && req.headers.accept.includes("text/event-stream");
    if (method === "GET" && (p === "/v1/code/sessions/watch" || (p === "/v1/code/sessions" && wantsSse))) {
      if (!localTokenAuthorized(req)) return denyUnauthorized(res);
      if (watchStreams.size >= MAX_REMOTE_STREAMS) return sendJson(res, { error: "too many watch streams" }, 429), true;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      watchStreams.add(res);
      writeSse(res, "sync", {}, `rt_${watchSeq}`);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        // Desktop watchSessions 将无 data 行的注释帧识别为 keepalive 并重置死流超时
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        watchStreams.delete(res);
      });
      return true;
    }

    if (method === "GET" && (p === "/v1/code/sessions" || p === "/v1/sessions") && !url.searchParams.get("chat_project_id")) {
      if (!localTokenAuthorized(req)) return denyUnauthorized(res);
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
      const list = [...sessions.values()]
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, limit)
        .map(sessionSummary);
      sendJson(res, {
        data: list,
        sessions: list,
        items: list,
        resume_token: `rt_${watchSeq}`,
        has_more: false,
        next_cursor: null,
      });
      return true;
    }

    if (method === "POST" && (p === "/v1/code/sessions" || p === "/v1/sessions")) {
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const isCodeSessions = p === "/v1/code/sessions";
        const cwd = body.config?.cwd || body.session_context?.cwd || body.cwd || "";
        const model = body.config?.model || body.model || "";
        const requestedEnv = typeof body.environment_id === "string" ? environments.get(body.environment_id) : null;
        if (!localTokenAuthorized(req) && !environmentAuthorized(req, requestedEnv)) return denyUnauthorized(res);
        const targetEnv = requestedEnv || matchEnvByDirectory(typeof cwd === "string" ? cwd : "");
        if (sessionLimitReached(targetEnv)) {
          return sendJson(res, { error: { type: "rate_limit_error", message: "environment session limit reached" } }, 429);
        }
        const s = createSession({
          title: body.title || "Remote session",
          environmentId: body.environment_id || null,
          directory: typeof cwd === "string" ? cwd : "",
          model: typeof model === "string" ? model : "",
          tags: body.tags || [],
        });
        if (Array.isArray(body.events) && body.events.length) {
          ingestWorkerEvents(s, body.events);
        }
        // Claude Code 2.1.331 强校验 POST /v1/code/sessions 返回的 session.id 必须以 cse_ 开头。
        const view = sessionSummary(s, { useCsePrefix: isCodeSessions });
        sendJson(res, { ...view, session: view });
      });
      return true;
    }

    // 3. 单个会话与 CCR v2 Worker 端点：/v1/(code/)?sessions/:id*
    const sessMatch = p.match(/^\/v1\/(?:code\/)?sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})(?:\/(.*))?$/);
    if (!sessMatch) return false;
    const rawSessionId = sessMatch[1];
    const sessionId = canonicalSessionId(rawSessionId);
    const sub = sessMatch[2] || "";
    if (!sessionAuthorized(req, findSession(sessionId))) return denyUnauthorized(res);

    // GET 会话详情（兼容 session_* 与 cse_* 两种前缀；不存在返回 404）
    if (method === "GET" && sub === "") {
      const s = findSession(sessionId);
      if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
      const view = sessionSummary(s, { useCsePrefix: rawSessionId.startsWith("cse_") });
      sendJson(res, { ...view, session: view });
      return true;
    }

    if ((method === "PUT" && sub === "") || (method === "POST" && (sub === "archive" || sub === "unarchive" || sub === "update"))) {
      withBody(req, res, (raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (sub === "archive") s.status = "archived";
        else if (sub === "unarchive") s.status = "idle";
        else {
          if (typeof body.title === "string" && body.title.trim()) s.title = body.title.trim();
          if (body.client_metadata && typeof body.client_metadata === "object") {
            s.clientMetadata = { ...(s.clientMetadata || {}), ...body.client_metadata };
            const refusal = body.client_metadata.desktop_rc_refusal;
            if (refusal && typeof refusal === "object") {
              if (s.status === "running" || s.status === "requires_action") {
                s.status = "idle";
              }
              const code = String(refusal.work?.enable_error_code || refusal.work?.enable_error || "").trim();
              const reason = String(refusal.reason || "").trim();
              const detail = [reason, code].filter((part, i, arr) => part && arr.indexOf(part) === i).join(" / ");
              const text = code === "remote_control_flags_disabled"
                ? "启动失败：内置 Claude Code 禁用了功能开关（remote_control_flags_disabled），请移除 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC / DISABLE_TELEMETRY / DO_NOT_TRACK 并重启 Claude。"
                : `启动失败：${String(refusal.title || s.title || "Claude Code 无法连接")}${detail ? `（${detail}）` : ""}`;
              const last = s.timeline.at(-1);
              if (!last || last.kind !== "system" || last.text !== text) {
                s.timeline.push({ kind: "system", tone: "error", id: `refusal_${randomHex(6)}`, text, createdAt: nowIso() });
              }
            }
          }
        }
        s.updatedAt = nowIso();
        notifyMobile(s);
        notifyWatchers("changed", s);
        scheduleSave();
        const view = sessionSummary(s, { useCsePrefix: rawSessionId.startsWith("cse_") });
        sendJson(res, { ...view, session: view });
      });
      return true;
    }

    // POST /v1/code/sessions/:id/bridge -> 返回 worker_jwt / expires_in / api_base_url / worker_epoch
    if (method === "POST" && sub === "bridge") {
      withBody(req, res, (raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (Number.isSafeInteger(body.expected_epoch) && s.workerEpoch > 0 && body.expected_epoch !== s.workerEpoch) {
          return sendJson(res, {
            error: { type: "conflict_error", message: "worker epoch mismatch" },
            expected_epoch: body.expected_epoch,
            actual_epoch: s.workerEpoch,
          }, 409);
        }
        s.workerEpoch += 1;
        s.updatedAt = nowIso();
        const workerJwt = mintLocalJwt(rawSessionId, 3600);
        s.workerTokens.add(workerJwt);
        sendJson(res, {
          worker_jwt: workerJwt,
          expires_in: 3600,
          api_base_url: effectiveApiBase,
          worker_epoch: s.workerEpoch,
        });
      });
      return true;
    }

    // CCR v2 worker 注册 / 状态读写 / 心跳 / 事件上报
    if (method === "POST" && sub === "worker/register") {
      withBody(req, res, () => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        s.workerEpoch += 1;
        s.updatedAt = nowIso();
        sendJson(res, { worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker") {
      const s = findSession(sessionId);
      if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
      sendJson(res, {
        worker_status: s.status,
        status: s.status,
        worker_epoch: s.workerEpoch,
        external_metadata: s.externalMetadata ?? null,
      });
      return true;
    }

    if ((method === "POST" || method === "PUT") && sub === "worker") {
      withBody(req, res, (raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        const body = parseJson(raw);
        if (typeof body.worker_status === "string") s.status = body.worker_status;
        else if (typeof body.status === "string") s.status = body.status;
        if (body.external_metadata !== undefined) s.externalMetadata = body.external_metadata;
        s.updatedAt = nowIso();
        notifyMobile(s);
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "POST" && sub === "worker/heartbeat") {
      withBody(req, res, () => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        s.updatedAt = nowIso();
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker/events") {
      const s = findSession(sessionId);
      if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
      sendJson(res, { events: s.workerEvents, data: s.workerEvents });
      return true;
    }

    if (method === "POST" && (sub === "worker/events" || sub === "worker/event-batch")) {
      withBody(req, res, (raw) => {
        const s = findSession(sessionId) || createSession({ id: sessionId });
        ingestWorkerEvents(s, parseJson(raw));
        sendJson(res, { ok: true, worker_epoch: s.workerEpoch });
      });
      return true;
    }

    if (method === "GET" && sub === "worker/internal-events") {
      sendJson(res, { events: [], data: [] });
      return true;
    }

    if (method === "POST" && (
      sub === "worker/internal-events" ||
      sub === "worker/events/delivery" ||
      sub === "device_events" ||
      sub === "tool_hosts/refuse" ||
      sub === "client/presence"
    )) {
      withBody(req, res, () => sendJson(res, { ok: true }));
      return true;
    }

    if (method === "POST" && sub === "worker/agent-metadata-events/batch-get") {
      withBody(req, res, () => sendJson(res, { events: [] }));
      return true;
    }

    // CCR v2 worker SSE 流：向 Desktop / CLI 推送手机指令与权限决定
    if (method === "GET" && (sub === "worker/events/stream" || sub === "events/stream")) {
      const s = sessions.get(sessionId) || createSession({ id: sessionId });
      if (s.workerStreams.size >= MAX_REMOTE_STREAMS) return sendJson(res, { error: "too many worker streams" }, 429), true;
      const fromSeq = Math.max(
        Number.parseInt(url.searchParams.get("from_sequence_num") || "", 10) || 0,
        Number.parseInt(String(req.headers["last-event-id"] || ""), 10) || 0,
      );
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      for (const evt of s.clientEvents) {
        if (evt.sequence_num > fromSeq) {
          writeSse(res, "client_event", evt, evt.sequence_num);
        }
      }
      s.workerStreams.add(res);
      notifyMobile(s);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        s.workerStreams.delete(res);
        notifyMobile(s);
      });
      return true;
    }

    // 客户端读写事件：GET/POST /v1/(code/)?sessions/:id/events
    if (sub === "events") {
      if (method === "GET") {
        const s = findSession(sessionId);
        if (!s) return sendJson(res, { error: { type: "not_found_error" } }, 404), true;
        sendJson(res, { data: s.workerEvents, events: s.workerEvents });
        return true;
      }
      const s = findSession(sessionId) || createSession({ id: sessionId });
      if (method === "POST") {
        withBody(req, res, (raw) => {
          const body = parseJson(raw);
          const list = Array.isArray(body?.events) ? body.events : [body];
          for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const eventType = String(item.type || item.event_type || "user");
            pushClientEvent(s, eventType, item);
          }
          sendJson(res, { ok: true });
        });
        return true;
      }
    }

    return false;
  }

  // ── 手机 Web / PWA HTTP 处理器 ──────────────────────────────
  function handleMobileHttp(req, res) {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      return sendJson(res, { error: "bad_request" }, 400);
    }
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;

    if (method === "GET" && p === "/") {
      return sendHtml(res, mobilePwaHtml());
    }
    if (method === "GET" && p === "/favicon.ico") {
      const buf = Buffer.from(FAVICON_SVG, "utf8");
      res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "content-length": buf.length, "cache-control": "public, max-age=86400" });
      return res.end(buf);
    }
    if (method === "GET" && p === "/manifest.webmanifest") {
      return sendJson(res, {
        name: "ClaudeMom Remote",
        short_name: "ClaudeMom",
        start_url: "/",
        display: "standalone",
        background_color: "#181818",
        theme_color: "#181818",
      });
    }
    if (method === "GET" && p === "/api/remote/health") {
      return sendJson(res, {
        ok: true,
        environments: environments.size,
        onlineEnvironments: [...environments.values()].filter((e) => e.online).length,
        sessions: sessions.size,
      });
    }
    if (method === "POST" && p === "/api/remote/logout") {
      return sendJson(res, { ok: true }, 200, {
        "set-cookie": "claude_remote_token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0",
      });
    }
    if (method === "POST" && p === "/api/remote/pair") {
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        if (!consumePairCode(body.code || body.token)) {
          return sendJson(res, { error: "invalid_or_expired_code" }, 403);
        }
        const secureCookie = mobileSecure ? "; Secure" : "";
        sendJson(res, { ok: true }, 200, {
          "set-cookie": `claude_remote_token=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secureCookie}`,
        });
      });
      return;
    }

    // 以下所有 /api/remote/* 均需强鉴权
    if (!p.startsWith("/api/remote/")) {
      return sendJson(res, { error: "not_found" }, 404);
    }
    if (!isAuthorizedMobile(req)) {
      return sendJson(res, { error: "unauthorized" }, 401);
    }

    if (method === "GET" && p === "/api/remote/overview") {
      const envs = [...environments.values()].map(envView);
      const sess = [...sessions.values()]
        .map((s) => sessionSummary(s))
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const catalog = getModels?.() || {};
      return sendJson(res, {
        hostName: os.hostname().replace(/\.local$/i, "") || "ClaudeMom",
        environments: envs,
        sessions: sess,
        defaultModel: typeof catalog.defaultModel === "string" ? catalog.defaultModel : "",
        models: Array.isArray(catalog.models) ? catalog.models : [],
      });
    }

    if (method === "POST" && p === "/api/remote/sessions") {
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        let envId = null;
        if (typeof body.environmentId === "string" && body.environmentId.trim()) {
          const requested = environments.get(body.environmentId.trim());
          if (!requested) return sendJson(res, { error: "environment_not_found" }, 404);
          if (!requested.online) return sendJson(res, { error: "environment_offline" }, 409);
          envId = requested.id;
        } else {
          envId = [...environments.values()].find((e) => e.online)?.id || null;
        }
        if (!envId) {
          return sendJson(res, { error: "no_online_environment" }, 409);
        }
        const targetEnv = environments.get(envId);
        if (sessionLimitReached(targetEnv)) {
          return sendJson(res, { error: "environment_session_limit" }, 429);
        }
        const model = typeof body.model === "string" ? body.model.trim() : "";
        const permissionMode = ["default", "acceptEdits", "plan"].includes(body.permissionMode)
          ? body.permissionMode
          : "default";
        const session = createSession({
          title: body.title || "手机远程任务",
          environmentId: envId,
          model,
          permissionMode,
        });
        const work = enqueueWork(envId, session, apiBaseUrl);
        if (model) sendSetModel(session, model);
        if (permissionMode !== "default") sendSetPermissionMode(session, permissionMode);
        if (typeof body.prompt === "string" && body.prompt.trim()) {
          sendUserMessage(session, body.prompt.trim());
        }
        sendJson(res, { session: sessionDetail(session), workId: work?.id || null }, 201);
      });
      return;
    }

    const detail = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})$/);
    if (detail && method === "GET") {
      const s = findSession(detail[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      return sendJson(res, { session: sessionDetail(s) });
    }

    if (detail && method === "DELETE") {
      const s = findSession(detail[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      for (const r of s.workerStreams) { try { r.end(); } catch {} }
      for (const r of s.mobileStreams) { try { r.end(); } catch {} }
      s.workerStreams.clear();
      s.mobileStreams.clear();
      if (s.cliSessionId) cliSessionIndex.delete(s.cliSessionId);
      sessions.delete(s.id);
      scheduleSave();
      return sendJson(res, { ok: true });
    }

    const stream = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/stream$/);
    if (stream && method === "GET") {
      const s = findSession(stream[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      if (s.mobileStreams.size >= MAX_REMOTE_STREAMS) return sendJson(res, { error: "too many mobile streams" }, 429);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      writeSse(res, "snapshot", sessionDetail(s));
      s.mobileStreams.add(res);
      const ka = setInterval(() => {
        if (res.writableEnded || res.destroyed) return clearInterval(ka);
        try { res.write(": keepalive\n\n"); } catch {}
      }, keepaliveMs);
      ka.unref?.();
      req.on("close", () => {
        clearInterval(ka);
        s.mobileStreams.delete(res);
      });
      return;
    }

    const msgRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/messages$/);
    if (msgRoute && method === "POST") {
      const s = findSession(msgRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) return sendJson(res, { error: "empty_message" }, 400);
        const evt = sendUserMessage(s, text);
        sendJson(res, { ok: true, sequence_num: evt.sequence_num });
      });
      return;
    }

    const modelRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/model$/);
    if (modelRoute && method === "POST") {
      const s = findSession(modelRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!model) return sendJson(res, { error: "empty_model" }, 400);
        const evt = sendSetModel(s, model);
        sendJson(res, { ok: true, model, sequence_num: evt?.sequence_num });
      });
      return;
    }

    const modeRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/mode$/);
    if (modeRoute && method === "POST") {
      const s = findSession(modeRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const mode = typeof body.mode === "string" ? body.mode.trim() : "";
        const evt = sendSetPermissionMode(s, mode);
        if (!evt) return sendJson(res, { error: "invalid_mode" }, 400);
        sendJson(res, { ok: true, mode, sequence_num: evt.sequence_num });
      });
      return;
    }

    const titleRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/title$/);
    if (titleRoute && method === "POST") {
      const s = findSession(titleRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) return sendJson(res, { error: "empty_title" }, 400);
        const evt = sendRenameSession(s, title);
        sendJson(res, { ok: true, title: s.title, sequence_num: evt?.sequence_num });
      });
      return;
    }

    const permRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/permissions\/([A-Za-z0-9_-]{1,128})$/);
    if (permRoute && method === "POST") {
      const s = findSession(permRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, (raw) => {
        const body = parseJson(raw);
        const behavior = body.behavior === "allow" ? "allow" : "deny";
        const evt = sendPermissionDecision(s, permRoute[2], {
          behavior,
          message: typeof body.message === "string" ? body.message : "",
          updatedInput: body.updatedInput,
        });
        sendJson(res, { ok: true, behavior, sequence_num: evt.sequence_num });
      });
      return;
    }

    const intRoute = p.match(/^\/api\/remote\/sessions\/((?:session_|cse_)[A-Za-z0-9]{1,64})\/interrupt$/);
    if (intRoute && method === "POST") {
      const s = findSession(intRoute[1]);
      if (!s) return sendJson(res, { error: "not_found" }, 404);
      withBody(req, res, () => {
        const evt = sendInterrupt(s);
        sendJson(res, { ok: true, sequence_num: evt.sequence_num });
      });
      return;
    }

    sendJson(res, { error: "not_found" }, 404);
  }

  let mobileServer = null;
  let mobilePort = null;
  let mobileHost = "127.0.0.1";
  let mobileSecure = false;

  function startMobileServer({ port = 0, host = "127.0.0.1", tlsCertPath = "", tlsKeyPath = "" } = {}) {
    if (mobileServer) return Promise.resolve({ host: mobileHost, port: mobilePort });
    const lanHost = host !== "127.0.0.1" && host !== "::1" && host !== "localhost";
    if (lanHost && (!tlsCertPath || !tlsKeyPath)) {
      return Promise.reject(new Error("LAN remote control requires HTTPS certificate and key"));
    }
    mobileHost = host;
    mobileSecure = Boolean(tlsCertPath && tlsKeyPath);
    try {
      mobileServer = mobileSecure
        ? https.createServer({ cert: fs.readFileSync(tlsCertPath), key: fs.readFileSync(tlsKeyPath) }, handleMobileHttp)
        : http.createServer(handleMobileHttp);
    } catch (error) {
      mobileSecure = false;
      return Promise.reject(new Error(`remote control TLS setup failed: ${error.message}`));
    }
    return new Promise((resolve, reject) => {
      mobileServer.once("error", reject);
      mobileServer.listen(port, host, () => {
        mobilePort = mobileServer.address().port;
        const scheme = mobileSecure ? "https" : "http";
        log(`remote-bridge mobile server listening on ${scheme}://${host}:${mobilePort}`);
        resolve({ host: mobileHost, port: mobilePort, secure: mobileSecure });
      });
    });
  }

  function pairingInfo() {
    if (!mobilePort) return null;
    const code = mintPairCode();
    const connectHost = mobileHost === "0.0.0.0" ? detectLanIp() : mobileHost;
    return {
      host: mobileHost,
      port: mobilePort,
      secure: mobileSecure,
      url: `${mobileSecure ? "https" : "http"}://${connectHost}:${mobilePort}/#pair=${code}`,
      pairCode: code,
      environments: [...environments.values()].map(envView),
      sessions: [...sessions.values()].map(sessionSummary),
    };
  }

  function close() {
    for (const timer of mobileNotifyTimers.values()) clearTimeout(timer);
    mobileNotifyTimers.clear();
    flushState();
    for (const env of environments.values()) {
      for (const waiter of env.waiters) waiter(null);
      env.waiters.clear();
    }
    for (const r of watchStreams) { try { r.end(); } catch {} }
    watchStreams.clear();
    for (const s of sessions.values()) {
      for (const r of s.workerStreams) { try { r.end(); } catch {} }
      for (const r of s.mobileStreams) { try { r.end(); } catch {} }
      s.workerStreams.clear();
      s.mobileStreams.clear();
    }
    if (mobileServer) {
      const srv = mobileServer;
      mobileServer = null;
      mobilePort = null;
      mobileSecure = false;
      return new Promise((resolve) => srv.close(() => resolve()));
    }
    return Promise.resolve();
  }

  return {
    handleBridgeApi,
    handleMobileHttp,
    startMobileServer,
    pairingInfo,
    mintPairCode,
    accessToken,
    environments,
    sessions,
    createSession,
    enqueueWork,
    sendUserMessage,
    sendSetModel,
    sendSetPermissionMode,
    sendRenameSession,
    resolveModelOverride,
    sendPermissionDecision,
    sendInterrupt,
    close,
  };
}
