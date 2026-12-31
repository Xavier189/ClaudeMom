import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { validConnector } from "./connectors.mjs";
import { installablePlugin } from "./plugins.mjs";
import { validProject } from "./projects.mjs";

const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;
// 没声明窗口的模型按 Claude 自己的假定值走；声明了就一律以声明为准。
const DEFAULT_MODEL_WINDOW = 200_000;
export const CHAT_DEFAULT_MAX_TOKENS = 16_384;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value, max = MAX_TEXT) => typeof value === "string" && value.length <= max;
const isId = (value) => typeof value === "string" && idPattern.test(value);
const isDate = (value) => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));

// Claude 前端只认 free / pro / max 和 max 的 5x/20x，没有 Ultra 档：
// Ultra 按最高档 max_20x 发，只是显示名不同。
export const PLANS = {
  free:  { plan: "free", label: "Free",  capabilities: [],                           rateLimitTier: "default_claude_ai",      analytics: "claude_free" },
  pro:   { plan: "pro",  label: "Pro",   capabilities: ["claude_pro"],               rateLimitTier: "default_claude_ai",      analytics: "claude_pro" },
  max:   { plan: "max",  label: "Max",   capabilities: ["claude_pro", "claude_max"], rateLimitTier: "default_claude_max_5x",  analytics: "claude_max" },
  ultra: { plan: "max",  label: "Ultra", capabilities: ["claude_pro", "claude_max"], rateLimitTier: "default_claude_max_20x", analytics: "claude_max" },
};

export function planProfile(plan) {
  return Object.hasOwn(PLANS, plan) ? PLANS[plan] : PLANS.ultra;
}

export function runtimeConfig(env = process.env) {
  const managed = env.CLAUDE_LOCAL_MANAGED === "1";
  const flag = (name) => env[`CLAUDE_LOCAL_${name}`] !== "0";
  if (managed && ["URL", "KEY", "MODEL"].some((name) => !env[`CLAUDE_LOCAL_GATEWAY_${name}`])) {
    throw new Error("Managed Claude requires a configured local gateway and model");
  }
  const gatewayUrl = env.CLAUDE_LOCAL_GATEWAY_URL || "http://127.0.0.1:3425";
  const gateway = new URL(gatewayUrl);
  if (!["http:", "https:"].includes(gateway.protocol) || gateway.username || gateway.password || gateway.search || gateway.hash) {
    throw new Error("Invalid Claude local gateway address");
  }
  const model = env.CLAUDE_LOCAL_GATEWAY_MODEL || "claude-sonnet-4-6";
  const smallModel = env.CLAUDE_LOCAL_GATEWAY_SMALL_MODEL || model;
  const key = env.CLAUDE_LOCAL_GATEWAY_KEY || "magpie";
  const apiFormat = env.CLAUDE_LOCAL_GATEWAY_API_FORMAT || "anthropic";
  if (!["anthropic", "openai_responses"].includes(apiFormat)) {
    throw new Error("Unsupported Claude upstream API format");
  }
  if (!isText(model, 512) || !model || !isText(smallModel, 512) || !smallModel ||
    !isText(key, 8192) || /[\r\n]/.test(key)) {
    throw new Error("Invalid Claude local gateway configuration");
  }
  let models = managed ? [model] : ["claude-sonnet-4-6", "claude-opus-4-6"];
  if (env.CLAUDE_LOCAL_GATEWAY_MODELS) {
    try {
      models = JSON.parse(env.CLAUDE_LOCAL_GATEWAY_MODELS);
    } catch {
      throw new Error("Invalid Claude local gateway model list");
    }
    if (!Array.isArray(models) || models.length > 4096 || models.some((id) => !isText(id, 512) || !id || /[\r\n]/.test(id))) {
      throw new Error("Invalid Claude local gateway model list");
    }
  }
  let modelWindows = {};
  if (env.CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS) {
    try {
      modelWindows = JSON.parse(env.CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS);
    } catch {
      throw new Error("Invalid Claude local gateway model windows");
    }
    if (!isRecord(modelWindows) || Object.entries(modelWindows).length > 4096 ||
      Object.entries(modelWindows).some(([id, window]) =>
        !isText(id, 512) || !id || !Number.isSafeInteger(window) || window <= 0)) {
      throw new Error("Invalid Claude local gateway model windows");
    }
  }
  // 选择器显示名（id → {name, description}）：坏数据当没给，界面回退 id。
  const modelNames = (() => {
    try {
      const value = JSON.parse(env.CLAUDE_LOCAL_GATEWAY_MODEL_NAMES || "{}");
      if (!isRecord(value)) return {};
      return Object.fromEntries(Object.entries(value).filter(([id, info]) =>
        isText(id, 512) && id && isRecord(info) && isText(info.name, 512) && (info.description === undefined || isText(info.description, 512))));
    } catch { return {}; }
  })();
  // 选中模型没有逐模型窗口时用这个值兜底（网关按 binding 解析出的窗口）。
  // 写坏了就当没给，不让一次启动失败在建环境变量上。
  const defaultWindow = (() => {
    const raw = env.CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW;
    if (raw === undefined || raw === "") return DEFAULT_MODEL_WINDOW;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MODEL_WINDOW;
  })();
  // 完整功能模式的「PoC 数据路径」：CLAUDE_LOCAL_RECORDED_DIR 指向本机一份
  // 录制数据（.cache/ 静态资产 + mock/bootstrap.json + mock/api/* + i18n/），
  // 命中时数据面按非托管 PoC 回放；目录缺失/不完整则保持合成数据。
  const recordedDir = (() => {
    if (!managed || !env.CLAUDE_LOCAL_RECORDED_DIR) return null;
    const resolved = path.resolve(env.CLAUDE_LOCAL_RECORDED_DIR);
    try {
      if (!fs.statSync(resolved).isDirectory()) return null;
      if (!fs.statSync(path.join(resolved, ".cache")).isDirectory()) return null;
      if (!fs.statSync(path.join(resolved, "mock", "bootstrap.json")).isFile()) return null;
    } catch { return null; }
    return resolved;
  })();
  const chatMaxTokens = (() => {
    const raw = env.CLAUDE_LOCAL_CHAT_MAX_TOKENS;
    if (raw === undefined || raw === "") return CHAT_DEFAULT_MAX_TOKENS;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 256 && value <= 65536 ? value : CHAT_DEFAULT_MAX_TOKENS;
  })();
  return {
    managed, gateway, model, smallModel, key, apiFormat,
    models: [...new Set([model, smallModel, ...models])],
    modelWindows,
    modelNames,
    defaultWindow,
    chatMaxTokens,
    recordedDir,
    localization: flag("LOCALIZATION"),
    // 页面扩展（见 extensions.mjs）：先内置后用户的扩展目录，和记录启用了哪些的状态文件。
    extensionDirs: [env.CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR, env.CLAUDE_LOCAL_EXTENSIONS_DIR].filter(Boolean),
    extensionsState: env.CLAUDE_LOCAL_EXTENSIONS_STATE || "",
    // Codex++ 拓展包（codexpp.json）：宿主程序写的注入计划、页面回报加载结果的文件，
    // 以及外部托管方（Codex++ 自己托管拓展后台时）的凭据文件。
    pagePlan: env.CLAUDE_LOCAL_PAGE_PLAN || "",
    pageStatus: env.CLAUDE_LOCAL_PAGE_STATUS || "",
    extHostReceipt: env.CLAUDE_LOCAL_EXT_HOST_RECEIPT || "",
    voiceInput: flag("VOICE_INPUT"),
    computerUse: flag("COMPUTER_USE"),
    backgroundMode: flag("BACKGROUND_MODE"),
    // 无视 Claude 对后台模式的 macOS 版本上限（见 proxy.mjs 的 /api/desktop/features）。
    // 只认显式的 1：没设置时保持 Claude 自己的限制。
    forceBackgroundMode: env.CLAUDE_LOCAL_FORCE_BACKGROUND_MODE === "1",
    // Claude Desktop 18.x 实验能力开关：新增 4 项只认显式 1（默认关，零额外开销）；
    // builtinBrowser / sideSessions 延续本分支默认开（未设置时按开，传 0 可单独关闭）。
    quickWrite: env.CLAUDE_LOCAL_QUICK_WRITE === "1",
    watchRecord: env.CLAUDE_LOCAL_WATCH_RECORD === "1",
    simulator: env.CLAUDE_LOCAL_SIMULATOR === "1",
    artifactApps: env.CLAUDE_LOCAL_ARTIFACT_APPS === "1",
    builtinBrowser: flag("BUILTIN_BROWSER"),
    sideSessions: flag("SIDE_SESSIONS"),
    // Cowork 总开关（GrowthBook yukon_silver，见 proxy.mjs 的 resolvedBootstrap）；没设置时按开。
    cowork: flag("COWORK"),
    // 实验性：有模板时页面外壳也用本机 Claude 自带的版本（见 proxy.mjs 的 useOfficialShell）。
    // 只认显式的 1：模板数据是配线上页面的，配本机页面目前缺汉化、账号和会话列表。
    hubHome: env.CLAUDE_LOCAL_HUB_HOME === "1",
    template: (env.CLAUDE_LOCAL_TEMPLATE || "").trim(),
    // 录制 bootstrap 里自带的原生模型（Opus / Sonnet / Haiku …）不对应任何供应商，
    // 选了也会被 gatewayModel 换成默认模型；默认从选择器里拿掉，只留供应商池里的。
    hideUnroutedModels: flag("HIDE_UNROUTED_MODELS"),
    displayName: displayName(env.CLAUDE_LOCAL_DISPLAY_NAME),
    email: email(env.CLAUDE_LOCAL_EMAIL),
    plan: Object.hasOwn(PLANS, env.CLAUDE_LOCAL_PLAN ?? "") ? env.CLAUDE_LOCAL_PLAN : "ultra",
  };
}

// 显示名：trim、去控制字符、最多 64 字符；空则按默认。
function displayName(value) {
  const name = String(value ?? "").trim().replace(/[\u0000-\u001F\u007F]/g, "").slice(0, 64).trim();
  return name || "Local User";
}

// 邮箱：trim 后须形如 a@b（最长 254、无空白与控制字符）；空或不合法按默认。
function email(value) {
  const text = String(value ?? "").trim();
  const at = text.lastIndexOf("@");
  const valid = text.length <= 254 && !/[\s\u0000-\u001F\u007F]/.test(text) && at > 0 && at < text.length - 1;
  return valid ? text : "local@claude.local";
}

export function gatewayTarget(config, requestPath) {
  const target = new URL(config.gateway);
  const requested = new URL(requestPath, "http://localhost");
  target.pathname = `${target.pathname.replace(/\/+$/, "")}/${requested.pathname.replace(/^\/+/, "")}`;
  target.search = requested.search;
  return target;
}

const OPENCODE_FALLBACK_SESSION = crypto.randomUUID();

/**
 * OpenCode Go（opencode.ai）要求每个请求带 x-opencode-session，缺了回 400 MissingSessionID（#42）。
 * 它按会话分缓存，同一会话要一直用同一个值：`sessionId()` 给出会话 ID；没有会话的请求
 * （标题生成、Claude 的模型探测）用进程启动时生成的固定值。其它上游不加。
 */
export function opencodeSessionHeaders(target, sessionId = () => "") {
  if (!/(^|\.)opencode\.ai$/i.test(target.hostname)) return {};
  const value = sessionId();
  const valid = typeof value === "string" && /^[\x21-\x7e]{1,200}$/.test(value);
  return { "x-opencode-session": valid ? value : OPENCODE_FALLBACK_SESSION };
}

/** /v1/messages 请求里 Claude 自己的会话 ID：请求头，或 metadata 里的 session_id / user_id 中的会话段。 */
export function requestSessionId(headers, body) {
  const header = headers["x-claude-code-session-id"];
  if (typeof header === "string" && header) return header;
  try {
    const metadata = JSON.parse(body.toString("utf8"))?.metadata;
    if (typeof metadata?.session_id === "string" && metadata.session_id) return metadata.session_id;
    if (typeof metadata?.user_id === "string") {
      return metadata.user_id.match(/session(?:_id)?["':_\s]*([0-9a-f]{8}-[0-9a-f-]{27})/i)?.[1] || "";
    }
  } catch {}
  return "";
}

const WINDOW_SUFFIX = /\[\d+[km]\]$/i;

function uniqueModelAlias(models, requested) {
  const target = requested.replace(WINDOW_SUFFIX, "");
  if (!target) return;
  const suffix = requested.slice(target.length).toLowerCase();
  let bestRank = 0;
  let match;
  for (const id of models) {
    const name = id.replace(WINDOW_SUFFIX, "");
    const candidateSuffix = id.slice(name.length).toLowerCase();
    if (suffix && candidateSuffix && suffix !== candidateSuffix) continue;
    const fullName = name === target;
    if (!fullName && !name.endsWith(`.${target}`) && !name.endsWith(`/${target}`)) continue;
    const rank = (fullName ? 3 : 1) + Number(suffix !== "" && suffix === candidateSuffix);
    if (rank > bestRank) {
      bestRank = rank;
      match = id;
    } else if (rank === bestRank) {
      match = undefined;
    }
  }
  return match;
}

export function gatewayModel(config, requested) {
  if (typeof requested !== "string" || !requested) return config.model;
  if (config.models.includes(requested)) return requested;
  const matched = uniqueModelAlias(config.models, requested);
  if (matched) return matched;

  if (/^(?:claude-)?haiku(?:-|$)/i.test(requested)) return config.smallModel;
  if (config.managed || /^(?:claude-|sonnet|opus|haiku)/i.test(requested)) return config.model;
  return requested;
}

const GATEWAY_RAW_LIMIT = 1 << 20;

export function gatewayErrorText(value) {
  if (!isRecord(value)) return "";
  const error = value.error;
  if (typeof error === "string") return error;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return typeof value.message === "string" ? value.message : "";
}

function clip(text, limit = 300) {
  const value = String(text).replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** 上游 /v1/messages 回了非 2xx 时给用户看的原因：状态码 + 上游自己的错误信息。 */
export function gatewayHttpError(status, body) {
  const raw = Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "");
  let detail = "";
  try { detail = gatewayErrorText(JSON.parse(raw)); } catch {}
  detail = clip(detail || raw);
  return detail ? `上游返回 HTTP ${status}：${detail}` : `上游返回 HTTP ${status}`;
}

/**
 * 解析上游 /v1/messages 的流式响应（只取文本）。
 *
 * 各家网关并不都按规范来：事件之间用 CRLF 分隔、一个事件多行 data、流里带 `type:"error"`、
 * 不发 message_stop 就结束，甚至无视 stream:true 直接回一整段 JSON。以前遇到这些
 * 一律静默结束，Claude 只能显示「连接已中断」；这里统一归结为 text / stop / error 三种回调。
 */
export function createGatewayStreamParser({ text, thinking, thinkingStop, stop, error }) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let pendingCr = false;
  let raw = "";
  let sawEvent = false;
  let sawText = false;
  let sawOutput = false;
  const thinkingIndices = new Set();
  let finished = false;

  const finish = (fn, ...args) => {
    if (finished) return;
    finished = true;
    fn(...args);
  };
  const dispatch = (block) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
      .join("\n")
      .trim();
    if (!data) return;
    sawEvent = true;
    if (data === "[DONE]" || finished) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (event.type === "content_block_start") {
      const idx = event.index ?? 0;
      const content = event.content_block;
      if (content?.type === "thinking") {
        thinkingIndices.add(idx);
        if (content.thinking) {
          sawOutput = true;
          thinking?.(content.thinking);
        }
      } else if (content?.type === "text" && content.text) {
        sawText = true;
        sawOutput = true;
        text(content.text);
      }
    } else if (event.type === "content_block_delta" && event.delta?.type === "thinking_delta" && event.delta.thinking) {
      if (event.index !== undefined) thinkingIndices.add(event.index);
      sawOutput = true;
      thinking?.(event.delta.thinking);
    } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
      sawText = true;
      sawOutput = true;
      text(event.delta.text);
    } else if (event.type === "content_block_stop") {
      const idx = event.index ?? 0;
      if (thinkingIndices.has(idx)) {
        thinkingIndices.delete(idx);
        thinkingStop?.();
      }
    } else if (event.type === "message_stop") {
      if (thinkingIndices.size) {
        thinkingIndices.clear();
        thinkingStop?.();
      }
      finish(stop);
    } else if (event.type === "error" || (event.error && !event.type)) {
      finish(error, `上游返回错误：${clip(gatewayErrorText(event) || data)}`);
    }
  };
  const feed = (chunk) => {
    let next = (pendingCr ? "\r" : "") + chunk;
    pendingCr = next.endsWith("\r");
    if (pendingCr) next = next.slice(0, -1);
    if (!sawEvent && raw.length < GATEWAY_RAW_LIMIT) raw += next;
    buf += next.replace(/\r\n?/g, "\n");
    let index;
    while ((index = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, index);
      buf = buf.slice(index + 2);
      dispatch(block);
    }
  };
  return {
    write(chunk) {
      feed(typeof chunk === "string" ? chunk : decoder.write(chunk));
    },
    end() {
      feed(decoder.end() + (pendingCr ? "\n" : ""));
      if (buf.trim()) dispatch(buf);
      buf = "";
      if (finished) return;
      if (!sawEvent) {
        // 不是 SSE：可能是网关忽略了 stream:true，回了整段 JSON（正常回复或错误）。
        let value = null;
        try { value = JSON.parse(raw); } catch {}
        const message = gatewayErrorText(value);
        if (value && (value.type === "error" || (value.error && !Array.isArray(value.content)))) {
          return finish(error, `上游返回错误：${clip(message || raw)}`);
        }
        const blocks = Array.isArray(value?.content) ? value.content : [];
        const thought = blocks.filter((block) => block?.type === "thinking").map((block) => block.thinking || "").join("");
        const reply = blocks.filter((block) => block?.type === "text").map((block) => block.text || "").join("");
        if (thought) {
          thinking?.(thought);
          thinkingStop?.();
        }
        if (reply) {
          text(reply);
          return finish(stop);
        }
        if (thought && thinking) return finish(stop);
        return finish(error, raw.trim()
          ? `上游返回的不是流式回复：${clip(raw)}`
          : "上游没有返回任何内容");
      }
      if (thinkingIndices.size) {
        thinkingIndices.clear();
        thinkingStop?.();
      }
      // 有的网关流完不发 message_stop；有文本或思考内容就当正常结束。
      if (sawText || (sawOutput && thinking)) return finish(stop);
      return finish(error, "上游没有返回任何内容");
    },
  };
}

/**
 * 凭据文件是否只有当前用户能读：普通文件、不是链接、属主是自己、其他人没有权限。
 * Windows 上 lstat 的 mode 恒为 0o666、没有 uid，POSIX 权限位不反映 ACL，
 * 按它校验必然失败（听写一直 503，#16）；那里只检查是普通文件、不是链接，
 * 权限交给所在的用户目录（%APPDATA%）自身的 ACL。
 */
export function isPrivateFile(metadata, { platform = process.platform, uid = process.getuid?.() } = {}) {
  if (!metadata.isFile() || metadata.isSymbolicLink()) return false;
  if (platform === "win32") return true;
  if ((metadata.mode & 0o077) !== 0) return false;
  return uid === undefined || metadata.uid === uid;
}

const GATEWAY_BODY_FAST_PATH_MIN_BYTES = 32 * 1024;
const GATEWAY_BODY_FAST_PATH_SCAN_BYTES = 4096;

/**
 * 仅在 JSON 顶层（大括号深度 === 1）扫描指定字符串字段，正确跳过嵌套对象/数组与转义引号，
 * 避免 `tools`/`metadata`/`system` 内的同名 `"model"` 误命中。
 */
function findTopLevelJsonStringFieldSpan(text, fieldName) {
  let i = 0;
  const n = text.length;
  while (i < n && (text[i] === " " || text[i] === "\n" || text[i] === "\r" || text[i] === "\t")) i += 1;
  if (i >= n || text[i] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < n; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === "{") { depth += 1; continue; }
    if (ch === "}") { depth -= 1; if (depth <= 0) return null; continue; }
    if (ch === "[") { depth += 1; continue; }
    if (ch === "]") { depth -= 1; continue; }
    if (ch === '"') {
      if (depth === 1) {
        // 读取顶层字符串字面量，若后面紧跟 ':' 则它是对象键名
        const keyStart = i + 1;
        let keyEnd = -1;
        let keyEsc = false;
        for (let j = keyStart; j < n; j += 1) {
          const c = text[j];
          if (keyEsc) { keyEsc = false; continue; }
          if (c === "\\") { keyEsc = true; continue; }
          if (c === '"') { keyEnd = j; break; }
        }
        if (keyEnd < 0) return null;
        let k = keyEnd + 1;
        while (k < n && (text[k] === " " || text[k] === "\n" || text[k] === "\r" || text[k] === "\t")) k += 1;
        if (k < n && text[k] === ":") {
          const key = text.slice(keyStart, keyEnd);
          k += 1;
          while (k < n && (text[k] === " " || text[k] === "\n" || text[k] === "\r" || text[k] === "\t")) k += 1;
          if (key === fieldName) {
            if (k >= n || text[k] !== '"') return null;
            const valStart = k + 1;
            for (let j = valStart; j < n; j += 1) {
              const c = text[j];
              if (c === "\\") return null; // 含转义字符回退完整 JSON.parse
              if (c === '"') {
                const value = text.slice(valStart, j);
                return value.length >= 1 && value.length <= 128
                  ? { value, quoteStart: k, quoteEnd: j + 1 }
                  : null;
              }
            }
            return null;
          }
          i = k - 1;
          continue;
        }
        i = keyEnd;
        continue;
      }
      inString = true;
    }
  }
  return null;
}


// 只认 `头名: key=value; key=value;` 独占一行的计费归因格式，以头名开头的普通说明文字不算。
const BILLING_LINE_RE =
  /^x-anthropic-billing-(?:header|hdr):[ \t]*\w+=[^;\r\n]*(?:;[ \t]*\w+=[^;\r\n]*)*;?[ \t]*(?:[\r\n]+|$)/i;

function isAnthropicOAuthKey(key) {
  return typeof key === "string" && key.startsWith("sk-ant-oat");
}

/**
 * 去掉 Claude Code 在 system 开头注入的计费归因块（`x-anthropic-billing-header:` /
 * `x-anthropic-billing-hdr:`），避免每轮变化的 `cch=` 打穿第三方上游的前缀缓存与粘性会话（#72）。
 * 上游使用官方 Anthropic OAuth 令牌（`sk-ant-oat...`）时保留。
 */
export function stripBillingSystem(value, key) {
  if (isAnthropicOAuthKey(key)) return false;
  const { system } = value;
  if (typeof system === "string") {
    if (!BILLING_LINE_RE.test(system)) return false;
    const text = system.replace(BILLING_LINE_RE, "");
    if (text.trim()) value.system = text;
    else delete value.system;
    return true;
  }
  if (!Array.isArray(system)) return false;
  const isBilling = (block) => isRecord(block) && block.type === "text" &&
    typeof block.text === "string" && BILLING_LINE_RE.test(block.text);
  if (!system.some(isBilling)) return false;
  const kept = system.flatMap((block) => {
    if (!isBilling(block)) return [block];
    const text = block.text.replace(BILLING_LINE_RE, "");
    return text.trim() ? [{ ...block, text }] : [];
  });
  // 有的上游拒收空数组，整个字段一起省略。
  if (kept.length) value.system = kept;
  else delete value.system;
  return true;
}

function tryFastPathGatewayBody(config, buf) {
  if (buf.length < GATEWAY_BODY_FAST_PATH_MIN_BYTES) return null;
  // 快速跳过大上下文 Code/Cowork 请求的整包 JSON.parse：首尾为 JSON 对象、无 diagnostics 字段、
  // 且不含待剔除的计费归因头，前 4KB 头部经深度精确扫描提取到顶层 model 时，model 一致则零拷贝透传，
  // 需要映射到网关模型时直接对 Buffer 切片原地替换 model 字段，避免序列化多 MB 截图/长上下文。
  let start = 0;
  while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x0a || buf[start] === 0x0d || buf[start] === 0x09)) start += 1;
  let end = buf.length - 1;
  while (end > start && (buf[end] === 0x20 || buf[end] === 0x0a || buf[end] === 0x0d || buf[end] === 0x09)) end -= 1;
  if (buf[start] !== 0x7b || buf[end] !== 0x7d) return null;
  if (buf.indexOf('"diagnostics"') !== -1) return null;
  if (!isAnthropicOAuthKey(config?.key) && buf.indexOf("anthropic-billing-") !== -1) return null;
  const scanEnd = Math.min(buf.length, start + GATEWAY_BODY_FAST_PATH_SCAN_BYTES);
  const head = buf.subarray(start, scanEnd).toString("utf8");
  const found = findTopLevelJsonStringFieldSpan(head, "model");
  if (!found) return null;
  const resolvedModel = gatewayModel(config, found.value);
  if (resolvedModel === found.value) return buf;
  // 头部包含非法 UTF-8 替换字符时放弃字节偏移拼接，回退完整 JSON.parse。
  if (head.slice(0, found.quoteEnd).includes("\uFFFD")) return null;
  const valByteStart = start + Buffer.byteLength(head.slice(0, found.quoteStart), "utf8");
  const valByteEnd = start + Buffer.byteLength(head.slice(0, found.quoteEnd), "utf8");
  if (buf[valByteStart] !== 0x22 || buf[valByteEnd - 1] !== 0x22) return null;
  return Buffer.concat([
    buf.subarray(0, valByteStart),
    Buffer.from(JSON.stringify(resolvedModel), "utf8"),
    buf.subarray(valByteEnd),
  ]);
}

export function isRetryableStaleSocketError(reqObj, err, startedAt = 0) {
  if (!reqObj?.reusedSocket) return false;
  if (err?.code !== "ECONNRESET" && err?.code !== "EPIPE") return false;
  // 非幂等 POST 仅在写管道已断开、请求体尚未发完或 2s 极短连接复用窗口内重试，避免上游执行后重复计费。
  return err.code === "EPIPE" || !reqObj.writableFinished || (startedAt > 0 && Date.now() - startedAt < 2000);
}

/**
 * 本地估算 /v1/messages/count_tokens 的输入 token 数：
 * 无 base64 媒体块时按字节长度 / 4 快速估算；包含图片或 PDF 的 base64 块时按视觉/文档合理 token 估算，
 * 避免一张 1.5MB 浏览器截图被当成 50 万 token 误触发上下文超限或提前压缩。
 */
export function estimateMessageTokens(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || "");
  if (!buf.length) return 1;
  if (!buf.includes('"base64"')) {
    return Math.max(1, Math.ceil(buf.length / 4));
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    return Math.max(1, Math.ceil(buf.length / 4));
  }
  let textChars = 0;
  let mediaTokens = 0;
  const walk = (node, parentType = "", depth = 0) => {
    if (node == null || depth > 32) return;
    if (typeof node === "string") {
      textChars += node.length;
      return;
    }
    if (typeof node === "number" || typeof node === "boolean") {
      textChars += 4;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, parentType, depth + 1);
      return;
    }
    if (typeof node !== "object") return;
    if (node.type === "base64" && typeof node.data === "string") {
      const mediaType = String(node.media_type || "").toLowerCase();
      if (parentType === "image" || mediaType.startsWith("image/")) {
        mediaTokens += 1600;
      } else if (parentType === "document" || mediaType === "application/pdf") {
        mediaTokens += Math.min(16_000, Math.max(1_500, Math.ceil(node.data.length / 400)));
      } else {
        mediaTokens += Math.min(4_000, Math.max(256, Math.ceil(node.data.length / 1024)));
      }
      textChars += mediaType.length + 16;
      return;
    }
    const nextParentType = typeof node.type === "string" ? node.type : parentType;
    for (const [k, v] of Object.entries(node)) {
      textChars += k.length + 3;
      walk(v, nextParentType, depth + 1);
    }
  };
  walk(parsed);
  return Math.max(1, Math.ceil(textChars / 4) + mediaTokens);
}

export function gatewayBody(config, raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const fast = tryFastPathGatewayBody(config, buf);
  if (fast) return fast;
  const value = JSON.parse(buf.toString("utf8"));
  if (!isRecord(value)) throw new Error("Invalid model request");
  const hadDiagnostics = Object.hasOwn(value, "diagnostics") ||
    (isRecord(value.metadata) && Object.hasOwn(value.metadata, "diagnostics"));
  const strippedBilling = stripBillingSystem(value, config?.key);
  const resolvedModel = gatewayModel(config, value.model);
  // 大上下文 Code 请求多数无需改写 model 也不含 diagnostics/计费头：直接零拷贝透传原始 Buffer，避免每轮同步 stringify 数 MB JSON。
  if (!hadDiagnostics && !strippedBilling && value.model === resolvedModel) {
    return buf;
  }
  delete value.diagnostics;
  if (isRecord(value.metadata)) delete value.metadata.diagnostics;
  value.model = resolvedModel;
  return Buffer.from(JSON.stringify(value));
}

/**
 * 为多轮 Chat 历史自动打 Prompt Cache 断点（cache_control: ephemeral）：
 * 仅在历史达 3 条以上且前置对话文本 >= 1024 字符时，为倒数第二条消息的末尾块加缓存标记，
 * 显著降低长对话后续轮次的 TTFT，同时保持短测试消息形状不变。
 */
export function withConversationCache(payload) {
  if (!isRecord(payload) || !Array.isArray(payload.messages) || payload.messages.length < 3) {
    return payload;
  }
  let priorChars = 0;
  for (let i = 0; i < payload.messages.length - 1; i += 1) {
    const content = payload.messages[i]?.content;
    if (typeof content === "string") priorChars += content.length;
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === "string") priorChars += block.text.length;
      }
    }
  }
  if (priorChars < 1024) return payload;
  const targetIdx = payload.messages.length - 2;
  const target = payload.messages[targetIdx];
  if (!isRecord(target)) return payload;
  let nextTarget;
  if (typeof target.content === "string") {
    if (!target.content) return payload;
    nextTarget = {
      ...target,
      content: [{ type: "text", text: target.content, cache_control: { type: "ephemeral" } }],
    };
  } else if (Array.isArray(target.content) && target.content.length > 0) {
    const blocks = target.content.map((b) => (isRecord(b) ? { ...b } : b));
    const last = blocks[blocks.length - 1];
    if (!isRecord(last)) return payload;
    if (!last.cache_control) last.cache_control = { type: "ephemeral" };
    nextTarget = { ...target, content: blocks };
  } else {
    return payload;
  }
  const messages = payload.messages.slice();
  messages[targetIdx] = nextTarget;
  return { ...payload, messages };
}

/**
 * 清理转发给上游的 anthropic-beta 请求头。
 *
 * Desktop 6.x 在 Code 页签里强制以 CLAUDE_CODE_OAUTH_TOKEN 启动内置 Claude Code，
 * CLI 会自动附带 `oauth-2025-04-20` beta 标记。本地服务把凭据替换成用户的上游 Key 后，
 * 仍留着 `oauth-*` 会让按 OAuth 鉴权分流的网关（含官方 API 及中转）拒掉普通 API Key 返回 401，
 * 界面进而提示「无法验证您的登录」（#45）。只有上游 Key 本身是 Anthropic OAuth 令牌时才保留。
 */
export function gatewayBetaHeader(rawBeta, key) {
  const text = Array.isArray(rawBeta) ? rawBeta.join(",") : String(rawBeta ?? "");
  if (!text.trim()) return undefined;
  if (isAnthropicOAuthKey(key)) return text;
  const kept = text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry && !/^oauth-/i.test(entry));
  return kept.length ? kept.join(",") : undefined;
}

/**
 * 生成符合 Desktop 6.x 格式的本地 sessionKey：
 * 前缀 `sk-ant-sid02-` 后跟 16 字节账号 UUID 的 base64url（22 字符），
 * 让客户端的账号解析（Qk）准确解出本地 ACCOUNT.uuid，多账号场景下不再判成「无主会话」拒签 OAuth。
 */
export function localSessionKey(accountUuid) {
  const hex = String(accountUuid ?? "").replace(/-/g, "");
  if (/^[0-9a-f]{32}$/i.test(hex)) {
    const encoded = Buffer.from(hex, "hex").toString("base64url");
    return `sk-ant-sid02-${encoded}-local-session`;
  }
  return `${accountUuid}-local-session`;
}

/**
 * 从录制 bootstrap 的各份模型清单里删掉供应商池之外的条目（就地修改）。
 *
 * 这些条目是 Claude 官方模型，池里没有对应的路由：选中后请求会被
 * `gatewayModel` 悄悄换成默认模型，名字与实际不符。只动选择器读的几份清单；
 * growthbook 不碰（池模型本来就不在那里，删空了前端怎么兜底说不准）。
 */
export function dropUnroutedModels(bootstrap, config) {
  if (!isRecord(bootstrap) || !config.models.length) return;
  const routable = new Set(config.models);
  const keep = (list, key) => Array.isArray(list)
    ? list.filter((entry) => !isRecord(entry) || routable.has(entry[key]))
    : list;
  const orgs = [
    bootstrap.activeOrganization,
    ...(Array.isArray(bootstrap.account?.memberships) ? bootstrap.account.memberships.map((m) => m?.organization) : []),
  ];
  for (const org of orgs) {
    if (isRecord(org) && Array.isArray(org.claude_ai_bootstrap_models_config)) {
      org.claude_ai_bootstrap_models_config = keep(org.claude_ai_bootstrap_models_config, "model");
    }
  }
  if (isRecord(bootstrap.claude_ai_available_models)) {
    bootstrap.claude_ai_available_models.models = keep(bootstrap.claude_ai_available_models.models, "model_id");
  }
  if (Array.isArray(bootstrap.model_selector_config)) {
    for (const selector of bootstrap.model_selector_config) {
      if (isRecord(selector)) selector.models = keep(selector.models, "id");
    }
  }
}

// 录制模板里第一项通常是被套餐限制的原生模型，带着这组字段：disabled /
// disabled_reason（upgrade_required）/ selection_notice（CTA「升级」）/ badge
// （「Pro、Max 或 Ultra」）。池内模型已经全部可用，这些限制不该跟着模板复制，
// 否则选择器里每个上游模型都显示「升级」，点它只会打开订阅页。
const MODEL_GATE_KEYS = [
  "badge", "disabled", "disabled_reason", "selection_notice",
  "notice", "notice_text", "tooltip", "inactive", "min_claude_code_version",
  "required_plan",
];

function clearModelGates(entry) {
  for (const key of MODEL_GATE_KEYS) delete entry[key];
  return entry;
}

function isUnlockedTemplateModel(entry) {
  return Boolean(entry && typeof entry === "object" && !entry.disabled && !entry.disabled_reason && !entry.selection_notice && !entry.inactive);
}

function pickTemplateModel(list) {
  return list.find(isUnlockedTemplateModel)
    ?? list.find((m) => m && !m.disabled && !m.disabled_reason && !m.inactive)
    ?? list[0]
    ?? {};
}

/**
 * 把网关池模型并入录制 bootstrap 的模型清单（就地修改）。
 *
 * 原生条目先拿来当新条目的模板；优先挑选未锁定条目并用 `clearModelGates`
 * 摘掉套餐限制，名称与副标题用池里的友好名。`hideUnroutedModels`（默认开）时
 * 最后把池外条目删掉，选择器里只剩 provider/model 条目。
 */
export function mergePoolModels(bootstrap, config) {
  const ids = config.models;
  if (!isRecord(bootstrap) || !ids.length) return;
  const label = (id) => modelLabel(config, id);
  const cfg = bootstrap.activeOrganization?.claude_ai_bootstrap_models_config;
  if (Array.isArray(cfg)) {
    const seen = new Set(cfg.map((m) => m?.model));
    const cleanTpl = clearModelGates({ ...pickTemplateModel(cfg) });
    for (const entry of cfg) {
      if (!isRecord(entry) || !ids.includes(entry.model)) continue;
      clearModelGates(entry);
      entry.hard_limit = modelWindow(config, entry.model);
      entry.context_window = modelWindow(config, entry.model);
    }
    for (const id of ids) {
      if (!seen.has(id)) cfg.push(clearModelGates({
        ...structuredClone(cleanTpl),
        model: id,
        name: label(id).name,
        description: label(id).description || id,
        hard_limit: modelWindow(config, id),
        context_window: modelWindow(config, id),
      }));
    }
  }
  const avail = bootstrap.claude_ai_available_models?.models;
  if (Array.isArray(avail)) {
    const seen = new Set(avail.map((m) => m?.model_id));
    for (const entry of avail) {
      if (isRecord(entry) && ids.includes(entry.model_id)) entry.minimum_tier = "free";
    }
    for (const id of ids) {
      if (!seen.has(id)) avail.push({ model_id: id, minimum_tier: "free" });
    }
  }
  if (Array.isArray(bootstrap.model_selector_config)) {
    for (const sel of bootstrap.model_selector_config) {
      if (!Array.isArray(sel?.models)) continue;
      const seen = new Set(sel.models.map((m) => m?.id));
      const cleanTpl = clearModelGates({ ...pickTemplateModel(sel.models) });
      for (const entry of sel.models) {
        if (!isRecord(entry) || !ids.includes(entry.id)) continue;
        clearModelGates(entry);
        entry.disabled = false;
        entry.disabled_reason = null;
        if (entry.id === config.model) entry.section = "main";
        entry.hard_limit = modelWindow(config, entry.id);
        entry.context_window = modelWindow(config, entry.id);
        entry.runtime = { max_input_tokens: modelWindow(config, entry.id) };
      }
      for (const id of ids) {
        if (seen.has(id)) continue;
        const entry = clearModelGates({
          ...structuredClone(cleanTpl),
          id,
          name: label(id).name,
          short_name: label(id).name,
          description: label(id).description || id,
          ...(id === config.model ? { section: "main" } : {}),
          hard_limit: modelWindow(config, id),
          context_window: modelWindow(config, id),
          runtime: { max_input_tokens: modelWindow(config, id) },
        });
        // 清掉模板的限制后再补上明确的「可用」，与 modelSelectors() 生成的条目一致。
        entry.disabled = false;
        entry.disabled_reason = null;
        sel.models.push(entry);
      }
    }
  }
  if (Array.isArray(bootstrap.model_selector_state)) {
    const defaultThinking = { type: "effort", effort: "medium" };
    bootstrap.model_selector_state = bootstrap.model_selector_state.map((s) => {
      if (!s || typeof s !== "object") return s;
      // 保留录制模板各 surface 原有的 thinking 结构（如 effort_and_mode + mode:"auto"），避免破坏思考模式切换。
      const thinking = isRecord(s.thinking) && typeof s.thinking.type === "string"
        ? structuredClone(s.thinking)
        : { ...defaultThinking };
      return {
        ...s,
        model: config.model,
        thinking,
        thinking_by_model: ids.map((id) => ({ id, thinking: structuredClone(thinking) })),
      };
    });
  }
  if (config.hideUnroutedModels) dropUnroutedModels(bootstrap, config);
}

const LOCAL_ACCESS_FEATURES = new Set(["work_across_apps", "omelette", "amber_tributary"]);
const COWORK_ACCESS_FEATURES = new Set([
  "cowork",
  "cowork_browser_pane",
  "browser_data_import",
  "cowork_watch_record",
]);

const CLOUD_ONLY_BRIDGE_ACCESS_FEATURES = new Set([
  "dramatic_shrimp",
  "marble_heron",
]);

function isCloudOnlyFrameArtifactFeature(name) {
  // 上游 v0.1.15 已提供本地 Frame Artifacts 后端（artifacts.mjs + app.asar resources/frame/），
  // 放行主开关 cobalt_plinth，但仍屏蔽依赖云端协同的 cobalt_plinth_* 子特性（如 presence/juniper）。
  return name.startsWith("cobalt_plinth_");
}

function isCloudOnlyLocalBlockedFeature(name) {
  return isCloudOnlyFrameArtifactFeature(name) || CLOUD_ONLY_BRIDGE_ACCESS_FEATURES.has(name);
}

/**
 * 解锁免费账号录制模板（如 2026-11-17 的 a4ced7f85b）中按套餐屏蔽的本地可用功能，
 * 同时关闭需要 Anthropic 云端后端的 `cobalt_plinth*`（云端 Frame Artifacts）与
 * `dramatic_shrimp` / `marble_heron`（云端 wss://bridge.claudeusercontent.com 远程设备桥接，
 * 无官方账号时会每 30 秒触发 401 重连并驱逐本地 OAuth Token 缓存）。
 *
 * 仅原地更新已有的 `features` 条目，不在无模板的合成空表里凭空造条目；
 * 其余云端专属能力（Remote Control / Routines / Fast Mode 等）保持原状态。
 */
export function normalizeCurrentUserAccess(access, config) {
  if (!isRecord(access) || !Array.isArray(access.features) || !access.features.length) return access;
  const features = access.features.map((entry) => {
    if (!isRecord(entry) || typeof entry.feature !== "string") return entry;
    const name = entry.feature;
    if (isCloudOnlyLocalBlockedFeature(name) && entry.status === "available") {
      return { ...entry, status: "blocked_by_platform" };
    }
    const browserEnabled = config.cowork && config.builtinBrowser;
    if (name === "amber_tributary" && entry.status !== "available") {
      return { ...entry, status: "available" };
    }
    if (entry.status === "blocked_by_org_tier") {
      const unlock = LOCAL_ACCESS_FEATURES.has(name) ||
        (name === "cowork_browser_pane" ? browserEnabled : config.cowork && COWORK_ACCESS_FEATURES.has(name)) ||
        (config.computerUse && name === "computer_use");
      if (unlock) return { ...entry, status: "available" };
    } else if (entry.status === "available") {
      if ((name === "cowork_browser_pane" ? !browserEnabled : !config.cowork && COWORK_ACCESS_FEATURES.has(name)) ||
          (!config.computerUse && name === "computer_use")) {
        return { ...entry, status: "blocked_by_org_tier" };
      }
    }
    return entry;
  });
  return { ...access, features };
}

/** 选择器里的名称与副标题：有友好名用友好名（副标题是供应商），否则名称沿用模型 id、副标题为空。 */
export function modelLabel(config, id) {
  const entry = config.modelNames?.[id];
  return { name: entry?.name || id, description: entry?.description || "" };
}

export function modelList(config) {
  return {
    data: config.models.map((id) => ({
      id, type: "model", display_name: config.modelNames?.[id]?.name || id, created_at: "2026-01-01T00:00:00Z",
    })),
    has_more: false,
    first_id: config.models[0] ?? null,
    last_id: config.models.at(-1) ?? null,
  };
}

/**
 * 一个模型在界面上显示多长窗口。
 *
 * 逐模型声明最优先；键可能是 `provider/model`，也可能只是裸模型名（老配置和
 * 手写的 `modelWindows` 都是后者），所以两边都认。选中的那个模型还没声明时，
 * 用网关按 binding 解析出的 `defaultWindow` —— 它就是启动 Claude Code 时
 * 写进 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 的同一个数，界面和 CLI 不该各说各话。
 * 其余没声明的模型仍按 Claude 自己的假定值。
 */
export function modelWindow(config, model) {
  const windows = config.modelWindows ?? {};
  const id = typeof model === "string" ? model : "";
  if (Object.hasOwn(windows, id)) return windows[id];
  const folded = id.toLowerCase();
  const match = (key) => key.toLowerCase() === folded;
  const declared = Object.entries(windows).find(([key]) => match(key));
  if (declared !== undefined) return declared[1];
  const bareName = (value) => (value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value);
  const wanted = bareName(id);
  if (wanted !== "") {
    const bare = Object.entries(windows).find(([key]) => bareName(key).toLowerCase() === wanted.toLowerCase());
    if (bare !== undefined) return bare[1];
  }
  if (id !== "" && id === (config.model ?? "")) return config.defaultWindow ?? DEFAULT_MODEL_WINDOW;
  return DEFAULT_MODEL_WINDOW;
}

export function modelSelectors(config, selected = config.model) {
  const model = gatewayModel(config, selected);
  const thinking = { type: "effort", effort: "medium" };
  // Code / Cowork 等页面的模型选择器读的是这里，不是 /v1/models：名称与副标题同样用友好名。
  const models = config.models.map((id) => ({
    id,
    name: modelLabel(config, id).name,
    short_name: modelLabel(config, id).name,
    description: modelLabel(config, id).description,
    section: "main",
    disabled: false, disabled_reason: null,
    hard_limit: modelWindow(config, id),
    context_window: modelWindow(config, id),
    runtime: { max_input_tokens: modelWindow(config, id) },
    capabilities: { compass: false, gsuite_tools: false, mm_images: true, mm_pdf: true, web_search: false },
    thinking: {
      type: "effort",
      effort_options: [
        { id: "low", name: "Low" },
        { id: "medium", name: "Medium", recommended: true },
        { id: "high", name: "High" },
        { id: "xhigh", name: "Extra High" },
        { id: "max", name: "Max" },
      ],
    },
  }));
  const surfaces = [
    "chat", "code", "cc", "ccr", "ccd",
    "code_projects_coordinator", "code_projects_threads",
    "cowork", "design", "office_agent", "chrome", "voice", "claude_science",
  ];
  return {
    model_selector_state: surfaces.map((id) => ({
      id, model, thinking, thinking_by_model: config.models.map((id) => ({ id, thinking })),
      selection_source: "global_default",
    })),
    model_selector_config: surfaces.map((id) => ({
      id, models, description: "",
      settings_vocabulary: { create_mode: { default: 1 }, effort_level: { medium: 2 }, thinking_mode: { off: 3 } },
    })),
  };
}

export const LOCAL_SETTINGS_KEYS = [
  "account",
  "accountSettings",
  "accountProfile",
  "orgSettings",
  "memorySettings",
  "reflectionsSettings",
  "coworkSettings",
  "userSettings",
  "memoryData",
  "privacyConsents",
  "banners",
  "dismissedFlags",
  "dismissedExperiences",
  "modelSelectorState",
];

const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function sanitizeJsonValue(value, depth = 0) {
  if (depth > 16) return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 512).map((item) => sanitizeJsonValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const clean = {};
  for (const [key, item] of Object.entries(value)) {
    if (UNSAFE_JSON_KEYS.has(key) || !isText(key, 256)) continue;
    const next = sanitizeJsonValue(item, depth + 1);
    if (next !== undefined) clean[key] = next;
  }
  return clean;
}

function validateJsonNode(value, depth = 0) {
  if (depth > 16) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 512 && value.every((item) => validateJsonNode(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, item]) => !UNSAFE_JSON_KEYS.has(key) && isText(key, 256) && validateJsonNode(item, depth + 1),
  );
}

function validateLocalSettings(settings) {
  if (settings === undefined) return true;
  if (!isRecord(settings)) return false;
  for (const [key, value] of Object.entries(settings)) {
    if (UNSAFE_JSON_KEYS.has(key) || !isText(key, 256)) return false;
    if (LOCAL_SETTINGS_KEYS.includes(key)) {
      if (!isRecord(value) || !validateJsonNode(value, 1)) return false;
    } else if (!validateJsonNode(value, 1)) {
      // 忽略旧版本残留的已废弃顶层键（如 marketplaces），加载时只提取已知键，避免整份状态被判为损坏。
      return false;
    }
  }
  return Buffer.byteLength(JSON.stringify(settings)) <= 1024 * 1024;
}

function validateTurn(turn) {
  return isRecord(turn) &&
    ["humanId", "asstId", "groupId", "blockId"].every((key) => isId(turn[key])) &&
    (turn.humanParent === undefined || isId(turn.humanParent)) &&
    (turn.thinkingBlockId === undefined || isId(turn.thinkingBlockId)) &&
    (turn.thinkingText === undefined || isText(turn.thinkingText)) &&
    (turn.thinkingComplete === undefined || typeof turn.thinkingComplete === "boolean") &&
    Number.isSafeInteger(turn.humanIndex) && turn.humanIndex >= 0 &&
    Number.isSafeInteger(turn.asstIndex) && turn.asstIndex >= 0 &&
    isText(turn.prompt) && isText(turn.text) &&
    typeof turn.complete === "boolean" &&
    (turn.model === undefined || isText(turn.model, 512)) &&
    (turn.stopReason === null || isText(turn.stopReason, 128)) &&
    isDate(turn.created);
}

function validateConversation(conv) {
  return isRecord(conv) && isId(conv.uuid) && isText(conv.name, 4096) &&
    (conv.model === undefined || isText(conv.model, 512)) &&
    isDate(conv.created_at) && isDate(conv.updated_at) &&
    Number.isSafeInteger(conv.nextIndex) && conv.nextIndex >= 0 &&
    (conv.leafMessageId === null || isId(conv.leafMessageId)) &&
    (conv.project_uuid === undefined || conv.project_uuid === null || isId(conv.project_uuid)) &&
    Array.isArray(conv.turns) && conv.turns.length <= 10000 && conv.turns.every(validateTurn) &&
    Array.isArray(conv.chat_messages) && conv.chat_messages.length <= 20000 &&
    conv.chat_messages.every((message) => isRecord(message) && isId(message.uuid) &&
      ["human", "assistant"].includes(message.sender) && isText(message.text) &&
      Number.isSafeInteger(message.index) && message.index >= 0 && isDate(message.created_at) &&
      (message.parent_message_uuid === null || isId(message.parent_message_uuid)));
}

function validateNotifications(entry) {
  if (!isRecord(entry) || !isId(entry.org) || !isRecord(entry.value)) return false;
  const state = entry.value;
  if (!isRecord(state.preferences) || !isRecord(state.preferences.feature_preference) ||
    !isRecord(state.effective_preferences) || !isRecord(state.push_reachability)) return false;
  const reachability = state.push_reachability;
  if (typeof reachability.has_active_channel !== "boolean" ||
    !Array.isArray(reachability.platforms) || reachability.platforms.length > 64 ||
    !reachability.platforms.every((platform) => isText(platform, 128)) ||
    !(reachability.most_recent_token_refresh === null || isDate(reachability.most_recent_token_refresh))) return false;
  return [state.preferences.feature_preference, state.effective_preferences].every((features) =>
    Object.entries(features).length <= 512 && Object.entries(features).every(([feature, channels]) =>
      isText(feature, 256) && isRecord(channels) && Object.entries(channels).every(([key, value]) =>
        ["enable_push", "enable_email"].includes(key) ? typeof value === "boolean" :
          ["push_source", "email_source"].includes(key) && isText(value, 64))));
}

/**
 * 本机和局域网里的地址。出站代理是按「怎么连 claude.ai」选出来的，系统代理的例外名单没带过来：
 * 局域网里的上游（NAS、另一台机器上的网关）不能绕去代理，代理软件开着全局模式时会连不上。
 */
export function isLocalNetworkHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || !/[.:]/.test(host)) return true;
  if (net.isIPv4(host)) return /^(?:10|127)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
  return net.isIPv6(host) && (host === "::1" || /^(?:f[cd]|fe[89ab])/.test(host));
}

/**
 * `plugins`：装上的插件，id → 安装时那份目录记录。`connectors`：添加的连接器，uuid → 记录（含登录令牌）。
 * `projects`：项目，uuid → 记录（知识正文和文件不在这里，见 projects.mjs）。
 * `localSettings`：本地持久化的账号/个人资料/设置补丁。旧状态文件没有这几项。
 */
export function createStateStore(file, conversations, notifications, warn = () => {}, plugins = new Map(), connectors = new Map(), projects = new Map(), localSettings = null) {
  let timer;
  let disabled = false;
  if (file && fs.existsSync(file)) {
    try {
      if (fs.statSync(file).size > MAX_STATE_BYTES) throw new Error("State exceeds size limit");
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.conversations) ||
        state.conversations.length > 2000 || !state.conversations.every(validateConversation) ||
        !Array.isArray(state.notifications) || state.notifications.length > 2000 ||
        !state.notifications.every(validateNotifications) ||
        !(state.plugins === undefined || Array.isArray(state.plugins) && state.plugins.length <= 500 &&
          state.plugins.every(installablePlugin)) ||
        !(state.connectors === undefined || Array.isArray(state.connectors) && state.connectors.length <= 500 &&
          state.connectors.every(validConnector)) ||
        !(state.projects === undefined || Array.isArray(state.projects) && state.projects.length <= 2000 &&
          state.projects.every(validProject)) ||
        !validateLocalSettings(state.localSettings)) throw new Error("Invalid state contract");
      for (const conv of state.conversations) {
        // 中断的请求不自动重发，避免重启后重复计费或执行。
        for (const turn of conv.turns) {
          if (!turn.complete) {
            turn.complete = true;
            if (turn.thinkingComplete === false) turn.thinkingComplete = true;
            turn.stopReason = "interrupted";
          }
          turn.replyStarted = false;
          turn.created = new Date(turn.created);
        }
        conversations.set(conv.uuid, conv);
      }
      for (const entry of state.notifications) notifications.set(entry.org, entry.value);
      for (const entry of state.plugins ?? []) plugins.set(entry.id, entry);
      for (const entry of state.connectors ?? []) connectors.set(entry.uuid, entry);
      for (const entry of state.projects ?? []) projects.set(entry.uuid, entry);
      if (localSettings && isRecord(state.localSettings)) {
        for (const key of LOCAL_SETTINGS_KEYS) {
          if (isRecord(state.localSettings[key])) {
            localSettings[key] = sanitizeJsonValue(state.localSettings[key]) ?? {};
          }
        }
      }
    } catch {
      disabled = true;
      warn("Local conversation state is invalid; the original file was preserved");
    }
  }
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!file || disabled) return;
    let temporary;
    try {
      const payload = {
        version: 1,
        conversations: [...conversations.values()],
        notifications: [...notifications].map(([org, value]) => ({ org, value })),
        plugins: [...plugins.values()],
        connectors: [...connectors.values()],
        projects: [...projects.values()],
      };
      if (localSettings) payload.localSettings = localSettings;
      const body = Buffer.from(JSON.stringify(payload));
      if (body.length > MAX_STATE_BYTES) throw new Error("State exceeds size limit");
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, body, { mode: 0o600 });
      fs.renameSync(temporary, file);
      fs.chmodSync(file, 0o600);
    } catch {
      warn("Local conversation state could not be saved");
    }
  };
  return {
    flush,
    changed() {
      if (!file || disabled || timer) return;
      timer = setTimeout(flush, 2000);
      timer.unref();
    },
  };
}
