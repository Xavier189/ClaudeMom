#!/usr/bin/env node
/**
 * Claude Desktop 本地兼容后端（PoC）
 *
 * 目标：让 Claude.app 认为自己在跟 claude.ai 说话，实际由我们接管：
 *   - /api/*         → 本地 mock（账号、会话、feature flags）
 *   - 其余静态资源   → 转发上游（真 UI），带磁盘缓存
 *   - demo 模式      → 连上游都不需要，直接回本地演示页（用于验证链路）
 *
 * 用法：
 *   node proxy.mjs --port 8899 --mode mock --upstream https://claude.ai
 *   node proxy.mjs --mode demo
 *
 * 客户端（Claude.app）需要把系统代理或 --proxy-server 指到 127.0.0.1:8899，
 * 并信任 scripts/gen-ca.sh 生成并安装的本地 CA。
 */
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Duplex } from "node:stream";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { ConnectorError, connectorRecord, createConnectorService } from "./connectors.mjs";
import { createConversationService } from "./conversation-service.mjs";
import { isPatchedStartupAsset, startupAssets } from "./scripts/patch-dictation-start.mjs";
import { createGatewayStreamParser, createStateStore, estimateMessageTokens, gatewayBetaHeader, gatewayBody, gatewayHttpError, gatewayModel, gatewayTarget, isLocalNetworkHost, isPrivateFile, isRetryableStaleSocketError, localSessionKey, mergePoolModels, modelList, modelSelectors, modelWindow, normalizeCurrentUserAccess, opencodeSessionHeaders, planProfile, requestSessionId, runtimeConfig, sanitizeJsonValue, withConversationCache } from "./runtime.mjs";
import { responsesRequest } from "./gateway.mjs";
import { createOfficialAssets, createFrameAssets, loadCoworkSystemPrompt, loadGatedMessages } from "./official-assets.mjs";
import { createArtifactService } from "./artifacts.mjs";
import { createCodeProjectsService, resolveProjectByKey } from "./code-projects.mjs";
import { createRemoteBridge, rewriteSystemModelHint } from "./remote-bridge.mjs";
import { EXTENSION_PREFIX, PAGE_PACKAGE_PREFIX, PAGE_RUNTIME_PATH, createExtensions, createPagePlan } from "./extensions.mjs";
import { createBackendHost, defaultRunnerPath } from "./ext-backend.mjs";
import { PAGE_API_PREFIX, createPageApi } from "./page-api.mjs";
import { handleMagpieArtifactsRequest, handleMagpieArtifactsUpgrade } from "./magpie-artifacts.mjs";
import { handleSessionHandoffRequest, startLiveSessionSync } from "./session-handoff.mjs";
import { DIRECTORY_MARKETPLACE, installablePlugin, installedDirectoryRecord, libraryItem, pluginRecord, pluginRepository, zipSubtree } from "./plugins.mjs";
import { createBlobStore, createProjectApi, withProjectContext, withProjectMessages } from "./projects.mjs";
import { createMemoryApi, createMemoryStore, withMemoryContext } from "./memory.mjs";
import { createSkillService } from "./skills.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = runtimeConfig();
if (runtime.managed) console.log(`[${new Date().toISOString()}] claude-local: Node ${process.version} ${process.platform}/${process.arch}, initializing`);
const officialAssets = runtime.managed
  ? createOfficialAssets(process.env.CLAUDE_LOCAL_DESKTOP_RESOURCES)
  : null;
const frameAssets = createFrameAssets(process.env.CLAUDE_LOCAL_DESKTOP_RESOURCES);
const officialGatedMessages = runtime.managed
  ? loadGatedMessages(process.env.CLAUDE_LOCAL_DESKTOP_RESOURCES)
  : {};
const LOCALIZATION_SHIM_PATH = "/__codex_plus/claude-localization.js";
const localizationShim = runtime.managed && !runtime.recordedDir && runtime.localization
  ? fs.readFileSync(path.join(here, "page-shim.js"))
  : null;

const LOCAL_CATALOG_VERSION = "local.local";

function addLocalizationShim(html, officialLocales) {
  if (!localizationShim) return html;
  const head = /<head\b[^>]*>/i.exec(html);
  const headEnd = /<\/head\s*>/i.exec(html);
  if (!head || !headEnd || head.index >= headEnd.index) {
    throw new Error("Claude Desktop official shell has no supported localization injection point");
  }
  const contentStart = head.index + head[0].length;
  const headContent = html.slice(contentStart, headEnd.index);
  const existingMeta = /<meta\b[^>]*\bname=(["'])i18n-catalogs\1[^>]*>/i.exec(headContent);
  const existingValue = existingMeta?.[0].match(/\bdata-i18n-catalogs=(["'])(.*?)\1/i)?.[2] ?? "";
  const catalogs = new Map();
  for (const entry of existingValue.split(",")) {
    const match = entry.trim().match(/^([\w-]+):([\w-]+)\.([\w-]+)$/);
    if (match) catalogs.set(match[1], `${match[2]}.${match[3]}`);
  }
  // 版本号必须是「基础词表.动态词表」两段：前端按 /^([\w-]+):([\w-]+)\.([\w-]+)$/ 解析，
  // 以前写的 1.1.1 是三段，整张表都解析失败、语言列表变空，界面就退回英文。
  for (const locale of officialLocales) {
    if (!catalogs.has(locale)) catalogs.set(locale, LOCAL_CATALOG_VERSION);
  }
  catalogs.set("zh-Hans", catalogs.get("zh-Hans") ?? LOCAL_CATALOG_VERSION);
  const catalogValue = [...catalogs]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([locale, versions]) => `${locale}:${versions}`)
    .join(",");
  const meta = `<meta name="i18n-catalogs" data-i18n-catalogs="${catalogValue}">`;
  const withoutMeta = existingMeta
    ? headContent.replace(existingMeta[0], "")
    : headContent;
  const firstScript = /<script\b/i.exec(withoutMeta);
  const additions = `${meta}${localizationShim && !html.includes(`src="${LOCALIZATION_SHIM_PATH}"`)
    ? `<script src="${LOCALIZATION_SHIM_PATH}"></script>`
    : ""}`;
  const insertAt = firstScript ? firstScript.index : withoutMeta.length;
  return `${html.slice(0, contentStart)}${withoutMeta.slice(0, insertAt)}${additions}${withoutMeta.slice(insertAt)}${html.slice(headEnd.index)}`;
}

const officialShell = runtime.managed && officialAssets
  ? addLocalizationShim(officialAssets.indexHtml, officialAssets.i18nLocales)
  : null;

// 页面扩展（见 extensions.mjs）：启用中的扩展的 js / css 以同源地址插进页面外壳，每次请求现读。
const extensions = runtime.managed && runtime.extensionDirs.length && runtime.extensionsState
  ? createExtensions({ dirs: runtime.extensionDirs.map((dir) => path.resolve(dir)), stateFile: runtime.extensionsState })
  : null;

// Codex++ 拓展包（codexpp.json）：页面运行时和每个包各是一个同源脚本，内容来自宿主程序写的注入计划（见 extensions.mjs）。
// 页面经 /__codex_plus/api/v1/ 调后台（见 page-api.mjs）；令牌每次启动现生成，随运行时脚本下发。
const pagePlan = runtime.managed && runtime.pagePlan
  ? createPagePlan({ planFile: path.resolve(runtime.pagePlan), isPrivate: isPrivateFile })
  : null;
const PAGE_TOKEN = crypto.randomBytes(32).toString("hex");
const backendHost = pagePlan
  ? createBackendHost({ runner: defaultRunnerPath(path.dirname(fileURLToPath(import.meta.url))), log: (...a) => log(...a) })
  : null;
const pageApi = pagePlan
  ? createPageApi({
    plan: pagePlan,
    backends: backendHost,
    token: PAGE_TOKEN,
    origins: new Set(["https://claude.ai", "https://claude.com"]),
    statusFile: runtime.pageStatus ? path.resolve(runtime.pageStatus) : "",
    hostReceipt: runtime.extHostReceipt ? path.resolve(runtime.extHostReceipt) : "",
    isPrivate: isPrivateFile,
    log: (...a) => log(...a),
  })
  : null;

// 插在官方脚本之前（有本地化 shim 时在它之后），这样扩展能赶在页面脚本前做事（比如包一层 fetch）。
// 页面脚本带 nonce 时抄给我们的标签：线上外壳的 CSP 按 nonce 放行脚本。
// 拓展包的脚本带 defer：等页面解析完再按顺序执行（那时 <body> 已经在了），仍然早于官方的模块脚本。
function addExtensions(body) {
  const assets = [
    ...(extensions?.assets() ?? []),
    ...(pagePlan?.scripts() ?? []).map((href) => ({ type: "script", href, defer: true })),
  ];
  if (!assets.length) return body;
  const html = Buffer.isBuffer(body) ? body.toString("utf8") : body;
  const head = /<head\b[^>]*>/i.exec(html);
  const headEnd = /<\/head\s*>/i.exec(html);
  if (!head || !headEnd || head.index >= headEnd.index) return body;
  const nonce = /<script\b[^>]*\bnonce=(["'])([\w+/=-]+)\1/i.exec(html)?.[2];
  const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
  const tags = assets.map(({ type, href, defer }) => type === "style"
    ? `<link rel="stylesheet" href="${href}"${nonceAttr}>`
    : `<script src="${href}"${nonceAttr}${defer ? " defer" : ""}></script>`).join("");
  const contentStart = head.index + head[0].length;
  const headContent = html.slice(contentStart, headEnd.index);
  const shimTag = `<script src="${LOCALIZATION_SHIM_PATH}"></script>`;
  const shimAt = headContent.indexOf(shimTag);
  const firstScript = /<script\b/i.exec(headContent);
  const insertAt = contentStart + (shimAt !== -1 ? shimAt + shimTag.length
    : firstScript ? firstScript.index : headContent.length);
  return Buffer.from(`${html.slice(0, insertAt)}${tags}${html.slice(insertAt)}`);
}
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1] ?? fallback;
};

const PORT = Number(arg("port", "8899"));
const MODE = arg("mode", "mock"); // mock | passthrough | demo
const UPSTREAM = arg("upstream", "https://claude.ai");
const CA_DIR = arg("ca", path.join(here, "ca"));
const APP_STATE_DIR = process.env.CODEX_PLUS_STATE_DIR || path.join(os.homedir(), ".codex-session-delete");
const CACHE_DIR = process.env.CLAUDE_LOCAL_CACHE_DIR || path.join(here, ".cache");
// 完整功能模式的「PoC 数据路径」：CLAUDE_LOCAL_RECORDED_DIR 指向本机录制数据
// （.cache/ + mock/ + i18n/，不进包）。命中时数据面与 PoC 回放完全一致；
// 生命周期、网关鉴权、dictation 等仍按 managed 运行。
// POC_DIR 只在两类来源下启用：显式 dev 覆盖（CLAUDE_LOCAL_RECORDED_DIR），
// 或由后端 install_assets 写入代理旁的内嵌模板（mock/.codex-plus-template 标记）。
// 代理目录里来历不明的 mock 一律忽略（托管测试用 privateFixture 守住这条）。
const TRUSTED_TEMPLATE = fs.existsSync(path.join(here, "mock", ".codex-plus-template"));
const POC_DIR = runtime.recordedDir || (TRUSTED_TEMPLATE ? here : null);
// 模板按录制版本放在 mock/<build>/（每个前端版本一组接口数据 + 页面外壳）。设置里选了哪个用哪个，
// 没选或选的已经下架就用最新的（按外壳里的 data-build-timestamp）。没有版本目录时是旧的平铺布局
// （开发用的录制目录 CLAUDE_LOCAL_RECORDED_DIR 也是这样），直接用 mock/。
const TEMPLATE_ROOT = path.join(POC_DIR ?? here, "mock");
function templateBuildTime(dir) {
  try {
    const head = fs.readFileSync(path.join(dir, "shell.html")).subarray(0, 4096).toString("utf8");
    return Number(head.match(/\bdata-build-timestamp="(\d+)"/)?.[1]) || 0;
  } catch {
    return -1;
  }
}
function pickTemplate() {
  if (!POC_DIR) return TEMPLATE_ROOT;
  let versions = [];
  try {
    versions = fs.readdirSync(TEMPLATE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[\w-]+$/.test(entry.name) &&
        fs.existsSync(path.join(TEMPLATE_ROOT, entry.name, "bootstrap.json")))
      .map((entry) => entry.name);
  } catch {}
  if (!versions.length) return TEMPLATE_ROOT;
  if (runtime.template && versions.includes(runtime.template)) return path.join(TEMPLATE_ROOT, runtime.template);
  const newest = versions
    .map((name) => ({ name, time: templateBuildTime(path.join(TEMPLATE_ROOT, name)) }))
    .sort((a, b) => b.time - a.time || a.name.localeCompare(b.name))[0].name;
  return path.join(TEMPLATE_ROOT, newest);
}
const POC_MOCK = pickTemplate();
const POC_I18N = path.join(POC_DIR ?? here, "i18n");
// 托管模式在存在 PoC 数据（dev 录制目录或安装的内嵌 mock 模板）时走 PoC 数据路径；
// 完全没有模板数据时保持合成兜底（officialShell/localBootstrap + 状态告警）。
const dataManaged = runtime.managed && !POC_DIR;
// 页面外壳用本机 Claude 自带的版本（ion-dist）：资源都在本地，不用每逢线上换版本就补拉上千个文件，
// 首次启动也不依赖能连上 claude.ai。只在没有模板数据时这样用：本机这份是 Claude 第三方模式的界面，
// 配上按 claude.ai 录制的模板数据对不上；要用它请选「本机版」界面（第三方模式启动）。
const useOfficialShell = Boolean(officialShell) && dataManaged;
// 模板自带的页面外壳（mock/shell.html）：与模板数据同一次录制、同一个前端版本。
// 有它时主站的页面导航一律用它，不看缓存、不去线上抓：线上页面会换版本，
// 配上按旧版本录制的模板就会界面错乱、Code 页卡在加载（新用户没有缓存时必然拿到线上版本）。
const TEMPLATE_SHELL = (() => {
  if (!POC_DIR) return null;
  try {
    const body = fs.readFileSync(path.join(POC_MOCK, "shell.html"));
    return body.length >= 4096 && /<html\b[^>]*\bdata-build-id="[^"]+"/i.test(body.subarray(0, 4096).toString("utf8"))
      ? body
      : null;
  } catch {
    return null;
  }
})();
const READ_CACHE = POC_DIR ? path.join(POC_DIR, ".cache") : CACHE_DIR;

const LOG = arg("log", "1") !== "0";
const READY_FILE = process.env.CLAUDE_LOCAL_READY_FILE;
const INSTANCE_ID = process.env.CLAUDE_LOCAL_INSTANCE_ID || crypto.randomUUID();
const STATE_FILE = process.env.CLAUDE_LOCAL_STATE_FILE;
const DICTATION_WS_PATH = "/api/ws/speech_to_text/voice_stream";
const DICTATION_HELPER_PATH = "/dictation/claude-stream";
const MAX_DICTATION_WS_CONNECTIONS = 4;
const MAX_DICTATION_WS_BYTES = 26 * 1024 * 1024;
const MAX_DICTATION_WS_IDLE_MS = 130_000;
const MAX_DICTATION_WS_DURATION_MS = 16 * 60_000;
// Desktop 的 policy-limits 校验器要求 restrictions 是非 null 对象（不能是数组）；
// compliance_taints 可选数组，defaults 可选对象。
const POLICY_LIMITS = { restrictions: {}, compliance_taints: [], defaults: {}, artifact_create_notice: null };
const DICTATION_ALLOWED_HOSTS = new Set(["claude.ai", "claude.com", "api.anthropic.com"]);
const DESKTOP_WEB_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);
let lastClientAt = null;
let lastClientMs = 0;
let listeningPort = PORT;
let persistenceWarning = null;

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error("Invalid Claude local proxy port");
if (runtime.managed && (!READY_FILE || !STATE_FILE)) throw new Error("Managed Claude requires runtime state paths");
if (runtime.managed && !officialAssets) throw new Error("Managed Claude requires the original Claude Desktop resources path");

fs.mkdirSync(CACHE_DIR, { recursive: true });

const key = fs.readFileSync(path.join(CA_DIR, "server.key"));
const cert = fs.readFileSync(path.join(CA_DIR, "server.crt"));
const ctx = tls.createSecureContext({ key, cert });

// ── mock 数据 ────────────────────────────────────────────────
// 显示给 Claude 的账号信息：用户名、邮箱与套餐来自本地设置。
const plan = planProfile(runtime.plan);
const displayName = runtime.displayName;
const isMax = plan.capabilities.includes("claude_max");
const ACCOUNT = {
  id: "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54",
  uuid: "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54",
  email: runtime.email,
  name: displayName,
  full_name: displayName,
  plan_type: plan.plan,
  plan: plan.plan,
  tier: plan.plan,
  user_tier: plan.plan,
  plan_tier: plan.plan,
  entitlement_tier: plan.plan,
  membership_plan: plan.plan,
  plan_display_name: plan.label,
  plan_display_label: plan.label,
  subscription: { plan: plan.plan, status: "active" },
  is_max: isMax,
  has_claude_max: isMax,
  capabilities: [
    "chat",
    "projects",
    "artifacts",
    "computer_use",
    "research",
    "connectors",
    "claude_code",
    "cowork",
  ],
  settings: { ...(runtime.localization ? { locale: "zh-Hans" } : {}), theme: "system" },
};

const ORG = {
  uuid: "e0e877d3-8475-44a1-a501-4fc431b085ab",
  id: "e0e877d3-8475-44a1-a501-4fc431b085ab",
  name: "Local",
  organization_type: "personal",
  raven_type: "personal",
  plan_type: plan.plan,
  plan: plan.plan,
  tier: plan.plan,
  user_tier: plan.plan,
  plan_tier: plan.plan,
  entitlement_tier: plan.plan,
  membership_plan: plan.plan,
  capabilities: [
    "chat",
    ...plan.capabilities,
    "projects",
    "artifacts",
    "computer_use",
    "research",
    "connectors",
    "claude_code",
    "cowork",
    "compliance_api",
  ],
  billing_type: "stripe_subscription",
  is_personal: true,
  settings: {
    cobalt_plinth_enabled: true,
    cobalt_plinth_juniper_enabled: true,
    cobalt_plinth_bramble_enabled: true,
    cobalt_plinth_gorse_enabled: true,
    cobalt_plinth_fescue_enabled: true,
    cobalt_plinth_org_sharing_enabled: true,
  },
  visibility_status: "active",
  parent_organization_uuid: null,
  rate_limit_tier: plan.rateLimitTier,
  analytics_subscription_plan: plan.analytics,
  plan_display_name: plan.label,
  plan_display_label: plan.label,
  has_hosted_code_environments: false,
  claude_ai_bootstrap_models_config: runtime.models.map((model) => ({
    model, name: runtime.modelNames?.[model]?.name || model, description: runtime.modelNames?.[model]?.description || "", paprika_modes: [], thinking_modes: [],
    hard_limit: modelWindow(runtime, model),
    context_window: modelWindow(runtime, model),
  })),
  created_at: "2026-01-01T00:00:00Z",
};

const BOOTSTRAP = {
  account: ACCOUNT,
  user: ACCOUNT,
  organization: ORG,
  organizations: [ORG],
  memberships: [{ uuid: "11111111-2222-4333-8444-555555555556", organization: ORG, role: "admin", status: "active", seat_tier: "full_member", email_address: ACCOUNT.email, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z" }],
  statsig: { user: { userID: ACCOUNT.id }, values: {}, dynamic_configs: {}, feature_gates: {} },
  feature_flags: Object.fromEntries(
    [
      "computer_use",
      "computer_use_rollout",
      "projects",
      "artifacts",
      "research",
      "connectors",
      "claude_code",
      "cowork",
    ].map((k) => [k, true]),
  ),
};
BOOTSTRAP.feature_flags.computer_use = runtime.computerUse;
BOOTSTRAP.feature_flags.computer_use_rollout = runtime.computerUse;
BOOTSTRAP.feature_flags.cowork = runtime.cowork;
if (!runtime.computerUse) {
  ACCOUNT.capabilities = ACCOUNT.capabilities.filter((name) => name !== "computer_use");
  ORG.capabilities = ORG.capabilities.filter((name) => name !== "computer_use");
}
if (!runtime.cowork) {
  ACCOUNT.capabilities = ACCOUNT.capabilities.filter((name) => name !== "cowork");
  ORG.capabilities = ORG.capabilities.filter((name) => name !== "cowork");
}

// 读取录制到的真实 bootstrap 作为模板（capture.mjs 产出）
// 内嵌模板自带 bootstrap 和词表，.cache 是持续增长的网页资源缓存，启动时跳过枚举；
// 只有显式录制目录或非托管模式才从 .cache 还原接口和翻译。
const useRecordedCache = !dataManaged && (!runtime.managed || Boolean(runtime.recordedDir));
function loadRecordedBootstrap() {
  if (!useRecordedCache) return null;
  if (fs.existsSync(path.join(POC_MOCK, "bootstrap.json"))) return null;
  try {
    for (const f of fs.readdirSync(READ_CACHE)) {
      if (!f.endsWith(".json")) continue;
      const meta = JSON.parse(fs.readFileSync(path.join(READ_CACHE, f), "utf8"));
      if (typeof meta.url === "string" && meta.url.includes("/edge-api/bootstrap")) {
        const body = fs.readFileSync(path.join(READ_CACHE, f.replace(/\.json$/, "")));
        return JSON.parse(body.toString("utf8"));
      }
    }
  } catch {}
  return null;
}

const RECORDED_BOOTSTRAP = loadRecordedBootstrap();

// Cowork 的系统提示词由官方桌面端通过 system_prompts.cowork_system_prompt 下发。
// 本地 mock 缺这一项时，渲染端拿到的提示词是空的，会直接报「Cowork 目前不可用」。
// 优先从本机 app.asar 读（不在仓库里分发官方文本），读不到时用下面的兜底文案。
const FALLBACK_COWORK_SYSTEM_PROMPT = [
  "<application_details>",
  "Claude is operating as an agent inside the Claude desktop app. The agent is built on Claude Code and the Claude Agent SDK, but Claude should not present itself as Claude Code.",
  "</application_details>",
  "",
  "<claude_behavior>",
  "Work directly on the user's task with the file tools and the sandboxed Linux shell. Prefer the file tools for reading and writing files; use the shell for commands. Save deliverables in the workspace folder the user selected, and keep internal sandbox paths out of user-facing explanations unless they are relevant.",
  "</claude_behavior>",
].join("\n");
let coworkSystemPromptCache;
function coworkSystemPrompt() {
  if (coworkSystemPromptCache !== undefined) return coworkSystemPromptCache;
  const prompt = loadCoworkSystemPrompt(process.env.CLAUDE_LOCAL_DESKTOP_RESOURCES, process.env.CLAUDE_LOCAL_COWORK_PROMPT_FILE);
  coworkSystemPromptCache = prompt || FALLBACK_COWORK_SYSTEM_PROMPT;
  return coworkSystemPromptCache;
}
function coworkSystemPrompts() {
  return {
    cowork_system_prompt: {
      value: { prompt: coworkSystemPrompt() },
      on: true,
      off: false,
      source: "defaultValue",
      ruleId: null,
    },
  };
}

// i18n 字典：.cache 里录制过的真实翻译文件（url 形如 claude.ai/i18n/s/zh-Hans.json?v=...）
// 无外部录制目录的托管模式直接使用内嵌 catalogs/，跳过扫描 .cache 下数千个静态资源文件。
const i18nMap = (() => {
  const m = new Map(); // pathname -> abs body file
  if (!useRecordedCache) return m;
  try {
    for (const f of fs.readdirSync(READ_CACHE)) {
      if (!f.endsWith(".json")) continue;
      const meta = JSON.parse(fs.readFileSync(path.join(READ_CACHE, f), "utf8"));
      const u = String(meta.url || "");
      const bodyFile = path.join(READ_CACHE, f.replace(/\.json$/, ""));
      if (!u.includes("/i18n/") || meta.status !== 200 || !fs.existsSync(bodyFile)) continue;
      const pathPart = u.slice(u.indexOf("/i18n/")).split("?")[0];
      m.set(pathPart, bodyFile);
    }
  } catch {}
  return m;
})();

function readI18n(file) {
  if (!file) return {};
  try {
    const catalog = JSON.parse(fs.readFileSync(file, "utf8"));
    return catalog && !Array.isArray(catalog) && typeof catalog === "object" &&
      Object.values(catalog).every((value) => typeof value === "string") ? catalog : {};
  } catch {
    return {};
  }
}

// app.asar 的词表只覆盖桌面壳；主界面需要完整 Web 词表。
const I18N_DIR = path.join(here, "i18n");
const WEB_I18N_DIR = process.env.CLAUDE_LOCAL_WEB_I18N_DIR || path.resolve(here, "../assets/localization/catalogs");
const i18nResponses = new Map();
function localI18n(pathname) {
  const match = pathname.match(/^\/i18n\/(?:(s|dynamic)\/)?([a-zA-Z-]+)\.json$/);
  if (!match) return null;
  if (i18nResponses.has(pathname)) return i18nResponses.get(pathname);
  const [, kind, requestedLocale] = match;
  const locale = runtime.localization || requestedLocale === "zh-CN"
    ? "zh-Hans"
    : requestedLocale;
  const base = `${locale}.json`;
  const catalog = kind === "dynamic" ? {
    ...readI18n(path.join(WEB_I18N_DIR, "dynamic", base)),
    ...readI18n(i18nMap.get(pathname)),
  } : {
    ...(!dataManaged ? readI18n(path.join(POC_I18N || I18N_DIR, base)) : {}),
    ...readI18n(path.join(WEB_I18N_DIR, base)),
    ...readI18n(i18nMap.get(`/i18n/${base}`)),
    ...readI18n(path.join(WEB_I18N_DIR, `${locale}.overrides.json`)),
    ...(kind === "s" ? readI18n(i18nMap.get(pathname)) : {}),
  };
  if (kind === "s") {
    // 与客户端 cI() 一致：仅为无冲突的长 ID 补短别名，并保留已有短 ID。
    const prefixes = new Map();
    for (const id of Object.keys(catalog)) {
      if (!/^[A-Za-z0-9+/]{10}$/.test(id)) continue;
      const short = id.slice(0, 6);
      prefixes.set(short, prefixes.has(short) ? null : id);
    }
    for (const [short, id] of prefixes) {
      if (id !== null && !Object.hasOwn(catalog, short)) catalog[short] = catalog[id];
    }
  }
  const body = Buffer.from(JSON.stringify(catalog));
  i18nResponses.set(pathname, body);
  return body;
}

// ── 工具 ─────────────────────────────────────────────────────
const now = () => new Date().toISOString();
const log = (...a) => LOG && console.log(`[${now()}]`, ...a);

// Chat 的 completion 请求体字段随客户端版本变化：从常见位置兜底取最近一条用户文本（跳过助手消息）。
function firstUserText(value, depth = 0) {
  if (depth > 4 || value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object" && !Array.isArray(value) && typeof value.role === "string" && value.role !== "user") return "";
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      const text = firstUserText(value[i], depth + 1);
      if (text) return text;
    }
    return "";
  }
  if (typeof value === "object") {
    for (const key of ["text", "content", "prompt", "message"]) {
      if (Object.hasOwn(value, key)) {
        const text = firstUserText(value[key], depth + 1);
        if (text) return text;
      }
    }
  }
  return "";
}

const DEFAULT_CORS_ALLOW_HEADERS = "authorization, content-type, anthropic-version, anthropic-beta, x-api-key, x-organization-uuid, connect-protocol-version";
const ASCII_HEADER_LIST_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~,\s-]+$/;

function corsHeadersForRequest(req, { includePreflight = false } = {}) {
  const origin = typeof req?.headers?.origin === "string" && DESKTOP_WEB_ORIGINS.has(req.headers.origin)
    ? req.headers.origin
    : null;
  if (!origin) return {};
  const headers = {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    vary: "Origin",
  };
  if (includePreflight) {
    const requested = typeof req.headers["access-control-request-headers"] === "string" &&
      ASCII_HEADER_LIST_RE.test(req.headers["access-control-request-headers"])
      ? req.headers["access-control-request-headers"]
      : DEFAULT_CORS_ALLOW_HEADERS;
    headers["access-control-allow-methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
    headers["access-control-allow-headers"] = requested;
    headers["access-control-max-age"] = "600";
  }
  return headers;
}

function json(res, obj, code = 200, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

// Chromium 允许的最长 cookie 有效期（400 天）：Desktop 6.x 选 sessionKey / lastActiveOrg 时
// 同域（claude.ai 与 .claude.ai）按 expirationDate 降序取第一个；带 Max-Age 才能压过用户之前
// 在官方 .claude.ai 留下的持久化 sessionKey，避免 Code 换票误判成「账号不一致」报 401（#45）。
const LOCAL_COOKIE_MAX_AGE = 34560000;

function activeOrgCookies() {
  return [
    `org_uuid=${ORG.uuid}; Path=/; SameSite=Lax`,
    `active_org_uuid=${ORG.uuid}; Path=/; SameSite=Lax`,
    `last_active_org=${ORG.uuid}; Path=/; SameSite=Lax`,
    `lastActiveOrg=${ORG.uuid}; Domain=.claude.ai; Path=/; Max-Age=${LOCAL_COOKIE_MAX_AGE}; Secure; SameSite=None`,
    `sessionKey=${localSessionKey(ACCOUNT.uuid)}; Path=/; Max-Age=${LOCAL_COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=None`,
  ];
}

function jsonWithActiveOrg(res, obj, code = 200) {
  return json(res, obj, code, { "set-cookie": activeOrgCookies() });
}

function health() {
  return {
    instanceId: INSTANCE_ID, pid: process.pid, port: listeningPort, mode: MODE,
    lastClientAt, ...(persistenceWarning ? { warning: persistenceWarning } : {}),
  };
}

let readyWriteTimer;
let readyPublished = false;
function scheduleReadyWrite(delay, attempt) {
  readyWriteTimer = setTimeout(() => {
    readyWriteTimer = undefined;
    writeReady(attempt);
  }, delay);
  readyWriteTimer.unref();
}

function writeReady(attempt = 0) {
  if (!READY_FILE) return;
  const temporary = `${READY_FILE}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(READY_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, `${JSON.stringify(health())}\n`, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, READY_FILE);
    readyPublished = true;
  } catch (error) {
    // 文件短暂占用会导致原子替换失败；首次回执发出前宿主不会启动客户端，因此主动指数退避重试。
    const retry = attempt < 7 && ["EBUSY", "EACCES", "EPERM"].includes(error.code);
    console.error(`Claude local readiness write failed: ${error.code} (${error.syscall ?? "write"}, attempt ${attempt + 1})`);
    if (retry) return scheduleReadyWrite(Math.min(100 * 2 ** attempt, 1000), attempt + 1);
    try { fs.unlinkSync(temporary); } catch {}
    if (!readyPublished && runtime.managed) throw error;
  }
}

function noteClient() {
  lastClientAt = now();
  lastClientMs = Date.now();
  if (!readyWriteTimer) scheduleReadyWrite(2_000, 0);
}

const PACKAGE_MANAGER_HOSTS = [
  "registry.npmjs.org", "npmjs.com", "www.npmjs.com", "npmjs.org", "www.npmjs.org",
  "yarnpkg.com", "registry.yarnpkg.com",
  "pypi.org", "files.pythonhosted.org", "pythonhosted.org",
  "github.com", "objects.githubusercontent.com",
  "archive.ubuntu.com", "security.ubuntu.com",
  "crates.io", "index.crates.io", "static.crates.io",
  "playwright.download.prss.microsoft.com", "cdn.playwright.dev",
];
const VALID_EGRESS_TEMPLATES = new Set(["package_managers", "custom", "full_egress"]);
const MAX_EGRESS_HOSTS = 500;
const EGRESS_SETTING_KEYS = [
  "enabled_wiggle_egress",
  "wiggle_egress_hosts_template",
  "wiggle_egress_allowed_hosts",
  "wiggle_egress_allowed_hosts_delta",
];
const DEFAULT_EGRESS_ACCOUNT_SETTINGS = {
  enabled_wiggle_egress: true,
  wiggle_egress_hosts_template: "package_managers",
  wiggle_egress_allowed_hosts: [],
  wiggle_egress_spotlight_viewed_at: "2026-01-01T00:00:00Z",
};

function normalizeEgressHost(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/, 1)[0].trim();
  if (!value || value.length > 255 || /[\s\x00-\x1f\x7f]/.test(value)) return null;
  if (value === "*") return "*";
  if (!/^(?:\*\.|\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(value)) {
    return null;
  }
  return value;
}

function normalizeEgressHostList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const host = normalizeEgressHost(item);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    result.push(host);
    if (result.length >= MAX_EGRESS_HOSTS) break;
  }
  return result;
}

const CONV_STATE = new Map();
const NOTIFICATION_SETTINGS = new Map();
const INSTALLED_PLUGINS = new Map(); // 插件 id → 安装时的目录记录
const CONNECTORS = new Map(); // 连接器 uuid → 记录（见 connectors.mjs）
const PROJECTS = new Map(); // 项目 uuid → 记录（见 projects.mjs）
const LOCAL_SETTINGS = {
  account: {},
  accountSettings: {},
  accountProfile: {},
  orgSettings: {},
  memorySettings: {},
  reflectionsSettings: {},
  coworkSettings: {},
  userSettings: {},
  memoryData: {},
  privacyConsents: {},
  banners: {},
  dismissedFlags: {},
  dismissedExperiences: {},
};
const OAUTH_CODE_SCOPES = new Map(); // 本地 OAuth authorize 签发的 code → scope
const LOCAL_OAUTH_TOKENS = new Set(); // 本次代理 handleDesktopOauth 签发的本地 OAuth access_token
function rememberLocalOauthToken(token) {
  if (LOCAL_OAUTH_TOKENS.size >= 64) {
    LOCAL_OAUTH_TOKENS.delete(LOCAL_OAUTH_TOKENS.values().next().value);
  }
  LOCAL_OAUTH_TOKENS.add(token);
  return token;
}
let DEVICE_ROW = null; // Code 模式注册的设备行 {id, k, ...}
const stateStore = createStateStore(STATE_FILE, CONV_STATE, NOTIFICATION_SETTINGS, (warning) => {
  persistenceWarning = warning;
  console.error(warning);
}, INSTALLED_PLUGINS, CONNECTORS, PROJECTS, LOCAL_SETTINGS);
if (
  LOCAL_SETTINGS.accountSettings?.dismissed_claudeai_banners_delta ||
  LOCAL_SETTINGS.accountSettings?.wiggle_egress_allowed_hosts_delta
) {
  LOCAL_SETTINGS.accountSettings = mergeSettingsPatch(LOCAL_SETTINGS.accountSettings, {
    ...(LOCAL_SETTINGS.accountSettings.dismissed_claudeai_banners_delta
      ? { dismissed_claudeai_banners_delta: LOCAL_SETTINGS.accountSettings.dismissed_claudeai_banners_delta }
      : {}),
    ...(LOCAL_SETTINGS.accountSettings.wiggle_egress_allowed_hosts_delta
      ? { wiggle_egress_allowed_hosts_delta: LOCAL_SETTINGS.accountSettings.wiggle_egress_allowed_hosts_delta }
      : {}),
  });
  stateStore.flush();
}

function currentEgressSettings() {
  const saved = LOCAL_SETTINGS.accountSettings || {};
  const enabled = typeof saved.enabled_wiggle_egress === "boolean"
    ? saved.enabled_wiggle_egress
    : DEFAULT_EGRESS_ACCOUNT_SETTINGS.enabled_wiggle_egress;
  const hostsTemplate = VALID_EGRESS_TEMPLATES.has(saved.wiggle_egress_hosts_template)
    ? saved.wiggle_egress_hosts_template
    : DEFAULT_EGRESS_ACCOUNT_SETTINGS.wiggle_egress_hosts_template;
  const allowedHosts = normalizeEgressHostList(saved.wiggle_egress_allowed_hosts);
  return { enabled, hostsTemplate, allowedHosts };
}

function effectiveCodeExecutionEgressHosts() {
  const { enabled, hostsTemplate, allowedHosts } = currentEgressSettings();
  if (!enabled) return [];
  if (hostsTemplate === "full_egress") return ["*"];
  if (hostsTemplate === "package_managers") {
    return [...new Set([...PACKAGE_MANAGER_HOSTS, ...allowedHosts])];
  }
  return [...allowedHosts];
}
const projectApi = createProjectApi({
  projects: PROJECTS,
  // 项目知识的正文和上传的文件放在状态文件旁边，不进状态文件。
  blobs: createBlobStore(STATE_FILE ? path.join(path.dirname(STATE_FILE), "project-files") : null),
  account: ACCOUNT,
  changed: () => stateStore.flush(),
  conversations: () => [...CONV_STATE.values()],
  conversationRecord: (conv) => convToRest(conv),
  removeConversation: (uuid) => CONV_STATE.delete(uuid),
  json,
  readBody,
  decodeJsonBody,
});

const codeProjects = createCodeProjectsService({
  projects: PROJECTS,
  deleteProject: (id) => {
    const proj = resolveProjectByKey(PROJECTS, id);
    if (proj) {
      projectApi.remove(proj);
      stateStore.flush();
    }
  },
  account: ACCOUNT,
  changed: () => stateStore.flush(),
  runtime,
  getListeningPort: () => listeningPort,
  getArtifactService: () => artifactService,
  readSessionUpload: (id) => projectApi.readSessionUpload(id),
  installedPlugins: INSTALLED_PLUGINS,
  conversations: CONV_STATE,
  stateDir: STATE_FILE ? path.dirname(STATE_FILE) : CACHE_DIR,
  codeConfigDir: process.env.CLAUDE_LOCAL_CODE_DIR || "",
  json,
  readBody,
  decodeJsonBody,
  log: (...a) => log(...a),
});

function completeWithGateway({ system, user, model, maxTokens = 2048 }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = gatewayTarget(runtime, "/v1/messages");
    } catch (err) {
      return reject(err);
    }
    const resolvedModel = gatewayModel(runtime, model || runtime.smallModel || runtime.model);
    const payload = JSON.stringify({
      model: resolvedModel,
      max_tokens: maxTokens,
      stream: false,
      thinking: { type: "disabled" },
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: user }],
    });
    const reqOptions = {
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: target.pathname + target.search,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-api-key": runtime.key,
        authorization: `Bearer ${runtime.key}`,
        "anthropic-version": "2023-06-01",
        ...opencodeSessionHeaders(target, () => null),
      },
      timeout: 25000,
    };
    const sendAttempt = (attempt) => {
      const startedAt = Date.now();
      let gotResponse = false;
      const greq = gatewayRequest(target, reqOptions, (gres) => {
        gotResponse = true;
        const chunks = [];
        let size = 0;
        gres.on("data", (c) => { if (size < 256 * 1024) { chunks.push(c); size += c.length; } });
        gres.on("end", () => {
          const buf = Buffer.concat(chunks);
          if (gres.statusCode < 200 || gres.statusCode >= 300) {
            return reject(new Error(gatewayHttpError(gres.statusCode, buf)));
          }
          try {
            const data = JSON.parse(buf.toString("utf8"));
            const text = Array.isArray(data?.content)
              ? data.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
              : typeof data?.completion === "string" ? data.completion : "";
            resolve(text);
          } catch (err) {
            reject(err);
          }
        });
        gres.on("error", reject);
      });
      greq.on("timeout", () => greq.destroy(new Error("Memory gateway request timed out")));
      greq.on("error", (err) => {
        if (attempt === 0 && !gotResponse && isRetryableStaleSocketError(greq, err, startedAt)) {
          return sendAttempt(1);
        }
        reject(err);
      });
      greq.end(payload);
    };
    sendAttempt(0);
  });
}

const memoryStore = createMemoryStore(STATE_FILE ? path.join(path.dirname(STATE_FILE), "memory") : "");
const memoryApi = createMemoryApi({
  store: memoryStore,
  complete: completeWithGateway,
  isEnabled: () => memorySettings().memory_mode !== "off",
  isSensitiveAllowed: () => LOCAL_SETTINGS.privacyConsents?.["memory.sensitive_info"] === "CONSENT_DECISION_OPT_IN",
  log,
  readBody,
  decodeJsonBody,
  json,
});

function claudeAppDataDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Claude");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Claude");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Claude");
}

const ARTIFACT_ROOT = process.env.CLAUDE_LOCAL_ARTIFACT_ROOT || path.join(
  claudeAppDataDir(),
  "typed-artifacts",
  ACCOUNT.uuid.replace(/-/g, "").slice(0, 8),
  ORG.uuid.replace(/-/g, "").slice(0, 8),
);
const FRAME_ROOT = process.env.CLAUDE_LOCAL_FRAME_ROOT || (
  STATE_FILE ? path.join(path.dirname(STATE_FILE), "frame-runtime") : path.join(here, "frame-runtime")
);
const FRAME_ASSETS_AVAILABLE = Boolean(officialAssets?.read?.("/frame-shell.html"));
const artifactService = createArtifactService({
  artifactRoot: ARTIFACT_ROOT,
  frameRoot: FRAME_ROOT,
  origin: "https://claude.ai",
  officialAssets,
  frameAssets,
  localAccount: ACCOUNT,
  localOrg: ORG,
  log,
});
const SKILLS_ROOT = process.env.CLAUDE_LOCAL_SKILLS_ROOT || (
  STATE_FILE ? path.join(path.dirname(STATE_FILE), "skills") : path.join(here, "skills")
);
const skillService = createSkillService({ stateDir: SKILLS_ROOT, log });

const REMOTE_CONTROL_ENABLED = process.env.CLAUDE_LOCAL_REMOTE_CONTROL === "1";
const remoteStateFile = process.env.CLAUDE_LOCAL_STATE_FILE
  ? path.join(path.dirname(process.env.CLAUDE_LOCAL_STATE_FILE), "remote-bridge-state.json")
  : null;
// 默认关闭手机遥控时不初始化 remoteBridge，避免在 /v1/messages 热路径产生额外 JSON.parse 与无关 /v1/* 路由拦截。
const remoteBridge = REMOTE_CONTROL_ENABLED
  ? createRemoteBridge({
      apiBaseUrl: "https://api.anthropic.com",
      localToken: runtime.key,
      ...(remoteStateFile ? { stateFile: remoteStateFile } : {}),
      getModels: () => ({
        defaultModel: runtime.model,
        models: runtime.models.map((id) => ({
          id,
          name: runtime.modelNames?.[id]?.name || id,
        })),
      }),
      ...(process.env.CLAUDE_LOCAL_REMOTE_TOKEN ? { accessToken: process.env.CLAUDE_LOCAL_REMOTE_TOKEN } : {}),
      ...(process.env.CLAUDE_LOCAL_REMOTE_POLL_MS ? { pollTimeoutMs: Number(process.env.CLAUDE_LOCAL_REMOTE_POLL_MS) } : {}),
      log,
    })
  : null;
if (remoteBridge) {
  const remotePort = Number(process.env.CLAUDE_LOCAL_REMOTE_PORT ?? 0);
  const remoteHost = process.env.CLAUDE_LOCAL_REMOTE_HOST || "127.0.0.1";
  const remoteLan = !["127.0.0.1", "::1", "localhost"].includes(remoteHost);
  remoteBridge.startMobileServer({
    port: Number.isFinite(remotePort) && remotePort >= 0 ? remotePort : 0,
    host: remoteHost,
    ...(remoteLan ? {
      tlsCertPath: path.join(CA_DIR, "server.crt"),
      tlsKeyPath: path.join(CA_DIR, "server.key"),
    } : {}),
  }).catch((error) => console.error(`remote-bridge mobile server failed: ${error.message}`));
}

function chatArtifactsService() {
  const mode = process.env.CLAUDE_LOCAL_CHAT_FRAME_TOOLS;
  if (mode === "1") return artifactService;
  if (mode === "0") return null;
  // 启用内置 magpie-artifacts 扩展时，避免每轮 Chat 额外注入 1.87 KB 上游 Frame 工具定义与系统提示词，
  // 兼顾 TTFT 速度与画廊一致性；停用 magpie-artifacts 时自动回退启用上游原生 Frame Artifacts 工具循环。
  if (extensions?.isEnabled?.("magpie-artifacts")) return null;
  return artifactService;
}

function ensureConv(uuid) {
  if (!CONV_STATE.has(uuid)) {
    CONV_STATE.set(uuid, {
      uuid,
      name: "",
      created_at: now(),
      updated_at: now(),
      chat_messages: [],
      current_leaf_message_uuid: null,
      // claudeai-rpc 侧状态：turns 是完整的消息实体历史，供 StreamTimeline 回放
      turns: [],
      nextIndex: 0,
      leafMessageId: null,
      model: runtime.model,
    });
    stateStore.changed();
  }
  return CONV_STATE.get(uuid);
}

// claudeai-rpc 服务：StreamTimeline / PerformAction / 其余 ConversationService 方法
const conversationService = createConversationService({
  ensureConv,
  getConv: (uuid) => CONV_STATE.get(uuid) || null,
  listConvs: () => [...CONV_STATE.values()],
  log,
  onChange: (flush) => flush ? stateStore.flush() : stateStore.changed(),
  request: (target, options, callback) => gatewayRequest(target, options, callback),
  projectContext: (conv) => projectApi.context(conv.project_uuid),
  hasProject: (uuid) => projectApi.has(uuid),
  memoryContext: (conv) => {
    const project = conv.project_uuid ? PROJECTS.get(conv.project_uuid) : null;
    if (project && project.memory_general_enabled === false) return "";
    return memoryApi.promptContext();
  },
  onTurnComplete: ({ conv, turn }) => {
    const project = conv.project_uuid ? PROJECTS.get(conv.project_uuid) : null;
    if (project && project.memory_general_enabled === false) return;
    memoryApi.scheduleAutoExtract({
      conversationId: conv.uuid,
      prompt: turn.prompt,
      reply: turn.text,
      model: turn.model,
    });
  },
  artifacts: chatArtifactsService,
});

const MAX_PERSIST_MESSAGE_TEXT = 1_000_000;

function pushMessage(conv, msg) {
  const index = conv.chat_messages.length;
  const rawText = String(msg.text ?? "");
  const text = rawText.length > MAX_PERSIST_MESSAGE_TEXT ? rawText.slice(0, MAX_PERSIST_MESSAGE_TEXT) : rawText;
  const parent = typeof msg.parent === "string" && msg.parent.trim() ? msg.parent.trim() : null;
  const m = {
    uuid: msg.uuid,
    sender: msg.sender,
    index,
    parent_message_uuid: parent,
    text,
    content: [{ type: "text", text, citations: [] }],
    created_at: now(),
    updated_at: now(),
    ...(msg.stop_reason ? { stop_reason: msg.stop_reason } : {}),
  };
  conv.chat_messages.push(m);
  conv.current_leaf_message_uuid = m.uuid;
  conv.updated_at = now();
  stateStore.changed();
  return m;
}

const FAKE_ACCOUNT = {
  uuid: ACCOUNT.id,
  id: ACCOUNT.id,
  email: ACCOUNT.email,
  name: ACCOUNT.name,
  full_name: ACCOUNT.name,
  plan_type: plan.plan,
  plan: plan.plan,
  tier: plan.plan,
  user_tier: plan.plan,
  plan_tier: plan.plan,
  entitlement_tier: plan.plan,
  membership_plan: plan.plan,
  plan_display_name: plan.label,
  plan_display_label: plan.label,
  is_max: isMax,
  has_claude_max: isMax,
  membership: { plan: plan.plan, status: "active", plan_type: plan.plan },
  subscription: { plan: plan.plan, status: "active" },
  organization_uuid: ORG.uuid,
  organization: ORG,
  capabilities: ACCOUNT.capabilities,
  settings: {},
};

const LOCAL_MEMBERSHIP_ID = "11111111-2222-4333-8444-555555555556";

function effectiveOrg() {
  const saved = LOCAL_SETTINGS.orgSettings || {};
  const egress = currentEgressSettings();
  const merged = {
    ...ORG,
    ...saved,
    settings: {
      ...ORG.settings,
      ...(saved.settings && typeof saved.settings === "object" ? saved.settings : {}),
      enabled_wiggle_egress: egress.enabled,
      wiggle_egress_hosts_template: egress.hostsTemplate,
      wiggle_egress_allowed_hosts: egress.allowedHosts,
    },
  };
  const dismissedFlags = LOCAL_SETTINGS.dismissedFlags;
  if (Array.isArray(merged.flags) && dismissedFlags && typeof dismissedFlags === "object") {
    merged.flags = merged.flags.filter((flag) => {
      const key = typeof flag === "string" ? flag : (flag?.type || flag?.flag_type);
      return !(typeof key === "string" && Object.hasOwn(dismissedFlags, key));
    });
  }
  return merged;
}

function applyDismissedBannerDelta(existing, delta) {
  const byId = new Map();
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === "string" && item) {
        byId.set(item, { banner_id: item, dismissed_at: now() });
      } else if (item && typeof item === "object" && typeof item.banner_id === "string" && item.banner_id) {
        byId.set(item.banner_id, {
          ...item,
          banner_id: item.banner_id,
          dismissed_at: typeof item.dismissed_at === "string" ? item.dismissed_at : now(),
        });
      }
    }
  }
  if (delta && typeof delta === "object" && !Array.isArray(delta)) {
    if (Array.isArray(delta.remove)) {
      for (const item of delta.remove) {
        const id = typeof item === "string" ? item : item?.banner_id;
        if (typeof id === "string" && id) byId.delete(id);
      }
    }
    if (Array.isArray(delta.add)) {
      for (const item of delta.add) {
        if (typeof item === "string" && item) {
          byId.set(item, { banner_id: item, dismissed_at: now() });
        } else if (item && typeof item === "object" && typeof item.banner_id === "string" && item.banner_id) {
          byId.set(item.banner_id, {
            ...item,
            banner_id: item.banner_id,
            dismissed_at: typeof item.dismissed_at === "string" ? item.dismissed_at : now(),
          });
        }
      }
    }
  }
  const entries = [...byId.values()];
  return entries.length > 512 ? entries.slice(-512) : entries;
}

function effectiveAccountSettings(base = {}) {
  const saved = LOCAL_SETTINGS.accountSettings || {};
  const baseObj = base && typeof base === "object" && !Array.isArray(base) ? base : {};
  const egress = currentEgressSettings();
  const merged = {
    ...DEFAULT_EGRESS_ACCOUNT_SETTINGS,
    ...baseObj,
    ...ACCOUNT.settings,
    ...saved,
    enabled_wiggle_egress: egress.enabled,
    wiggle_egress_hosts_template: egress.hostsTemplate,
    wiggle_egress_allowed_hosts: egress.allowedHosts,
  };
  if (merged.dismissed_claudeai_banners_delta && typeof merged.dismissed_claudeai_banners_delta === "object") {
    merged.dismissed_claudeai_banners = applyDismissedBannerDelta(
      merged.dismissed_claudeai_banners,
      merged.dismissed_claudeai_banners_delta,
    );
  }
  delete merged.dismissed_claudeai_banners_delta;
  delete merged.wiggle_egress_allowed_hosts_delta;
  const baseMcp = baseObj.enabled_mcp_tools && typeof baseObj.enabled_mcp_tools === "object" ? baseObj.enabled_mcp_tools : {};
  const acctMcp = ACCOUNT.settings?.enabled_mcp_tools && typeof ACCOUNT.settings.enabled_mcp_tools === "object" ? ACCOUNT.settings.enabled_mcp_tools : {};
  const savedMcp = saved.enabled_mcp_tools && typeof saved.enabled_mcp_tools === "object" ? saved.enabled_mcp_tools : {};
  if (Object.keys(baseMcp).length || Object.keys(acctMcp).length || Object.keys(savedMcp).length) {
    const nextMcp = { ...baseMcp, ...acctMcp, ...savedMcp };
    for (const [k, v] of Object.entries(nextMcp)) {
      if (v === null) delete nextMcp[k];
    }
    merged.enabled_mcp_tools = nextMcp;
  }
  return merged;
}

function savedAccountFields() {
  const saved = LOCAL_SETTINGS.account || {};
  return {
    fullName: typeof saved.full_name === "string" ? saved.full_name : ACCOUNT.name,
    preferredName: typeof saved.display_name === "string" ? saved.display_name : ACCOUNT.name,
    ageVerified: typeof saved.age_is_verified === "boolean" ? saved.age_is_verified : true,
  };
}

function mergeSettingsPatch(target, patch) {
  const clean = sanitizeJsonValue(patch);
  if (!clean || typeof clean !== "object" || Array.isArray(clean)) return target;
  const next = { ...target };
  const bannerDelta = clean.dismissed_claudeai_banners_delta;
  const egressDelta = clean.wiggle_egress_allowed_hosts_delta;
  let egressHosts = normalizeEgressHostList(next.wiggle_egress_allowed_hosts);
  let touchedEgressHosts = false;
  for (const [key, value] of Object.entries(clean)) {
    if (key === "dismissed_claudeai_banners_delta" || key === "wiggle_egress_allowed_hosts_delta") continue;
    if (key === "enabled_wiggle_egress") {
      if (typeof value === "boolean") next.enabled_wiggle_egress = value;
      continue;
    }
    if (key === "wiggle_egress_hosts_template") {
      if (typeof value === "string" && VALID_EGRESS_TEMPLATES.has(value)) {
        next.wiggle_egress_hosts_template = value;
      }
      continue;
    }
    if (key === "wiggle_egress_allowed_hosts") {
      if (Array.isArray(value)) {
        egressHosts = normalizeEgressHostList(value);
        touchedEgressHosts = true;
      }
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value) &&
        ["enabled_mcp_tools", "features_viewed", "entries", "settings"].includes(key)) {
      const prev = next[key] && typeof next[key] === "object" && !Array.isArray(next[key]) ? next[key] : {};
      const merged = { ...prev, ...value };
      if (key === "enabled_mcp_tools") {
        for (const [k, v] of Object.entries(merged)) {
          if (v === null) delete merged[k];
        }
      }
      next[key] = merged;
    } else {
      next[key] = value;
    }
  }
  if (egressDelta && typeof egressDelta === "object" && !Array.isArray(egressDelta)) {
    if (Array.isArray(egressDelta.remove) && egressDelta.remove.length) {
      const removed = new Set(normalizeEgressHostList(egressDelta.remove));
      egressHosts = egressHosts.filter((host) => !removed.has(host));
    }
    if (Array.isArray(egressDelta.add) && egressDelta.add.length) {
      egressHosts = normalizeEgressHostList([...egressHosts, ...egressDelta.add]);
    }
    touchedEgressHosts = true;
  }
  if (touchedEgressHosts) {
    next.wiggle_egress_allowed_hosts = egressHosts;
  }
  if (bannerDelta && typeof bannerDelta === "object" && !Array.isArray(bannerDelta)) {
    next.dismissed_claudeai_banners = applyDismissedBannerDelta(next.dismissed_claudeai_banners, bannerDelta);
  }
  // 客户端校验返回结果里不能残留 *_delta，否则抛 UnconfirmedBannerDismissalError / 未确认变更导致重复弹窗。
  delete next.dismissed_claudeai_banners_delta;
  delete next.wiggle_egress_allowed_hosts_delta;
  return next;
}

const JSON_FILE_CACHE = new Map(); // filePath -> { mtimeMs, size, value }

function readCachedJsonFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = JSON_FILE_CACHE.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    JSON_FILE_CACHE.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    JSON_FILE_CACHE.delete(filePath);
    return undefined;
  }
}

function readMockTemplate(slug, synthetic) {
  if (dataManaged) return synthetic;
  const f = path.join(POC_MOCK, "api", `${slug}.json`);
  const cached = readCachedJsonFile(f);
  return cached !== undefined ? structuredClone(cached) : synthetic;
}

function localMembership() {
  return {
    uuid: LOCAL_MEMBERSHIP_ID,
    organization_uuid: ORG.uuid,
    organization: effectiveOrg(),
    role: "admin",
    status: "active",
    seat_tier: "full_member",
    joined: true,
    is_member: true,
    created_at: "2025-01-01T00:00:00Z",
    updated_at: "2025-01-01T00:00:00Z",
  };
}

function fakeAccount() {
  const org = effectiveOrg();
  const membership = localMembership();
  const { fullName, preferredName, ageVerified } = savedAccountFields();
  return {
    ...FAKE_ACCOUNT,
    tagged_id: `acct_${ACCOUNT.uuid}`,
    email_address: ACCOUNT.email,
    name: fullName,
    full_name: fullName,
    display_name: preferredName,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    is_verified: true,
    age_is_verified: ageVerified,
    is_anonymous: false,
    onboarding_complete: true,
    organization: org,
    workspace_memberships: [membership],
    invites: [],
    never_accepted_legal_document_types: [],
    accepted_clickwrap_versions: {},
    avatar_image_url: LOCAL_SETTINGS.accountProfile?.avatar_image_url ?? null,
    display_avatar: LOCAL_SETTINGS.accountProfile?.display_avatar ??
      (LOCAL_SETTINGS.accountProfile?.avatar_image_url
        ? { type: "uploaded_image", url: LOCAL_SETTINGS.accountProfile.avatar_image_url }
        : null),
    settings: effectiveAccountSettings(),
    memberships: [membership],
    memberships_incomplete: false,
  };
}

function localAccount(source = {}) {
  const account = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const org = effectiveOrg();
  const normalized = {
    ...account,
    ...fakeAccount(),
    settings: effectiveAccountSettings(account.settings),
  };
  const membership = localMembership();
  normalized.organization_uuid = ORG.uuid;
  normalized.organization = org;
  normalized.plan_type = plan.plan;
  normalized.plan = plan.plan;
  normalized.tier = plan.plan;
  normalized.user_tier = plan.plan;
  normalized.plan_tier = plan.plan;
  normalized.entitlement_tier = plan.plan;
  normalized.membership_plan = plan.plan;
  normalized.plan_display_name = plan.label;
  normalized.plan_display_label = plan.label;
  normalized.subscription = { plan: plan.plan, status: "active" };
  normalized.memberships = [membership];
  normalized.workspace_memberships = [membership];
  normalized.memberships_incomplete = false;
  normalized.onboarding_complete = true;
  return normalized;
}

function normalizeLocalIdentity(source = {}) {
  const payload = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const org = effectiveOrg();
  const membership = localMembership();
  const account = localAccount(payload.account);
  const user = localAccount(payload.user || payload.account);
  return {
    ...payload,
    account,
    user,
    organization: org,
    activeOrganization: org,
    organizations: [org],
    memberships: [membership],
    resolved_org_uuid: ORG.uuid,
    org_uuid: ORG.uuid,
    active_org_uuid: ORG.uuid,
    organization_uuid: ORG.uuid,
    locale: LOCAL_SETTINGS.accountProfile?.locale || (runtime.localization ? "zh-Hans" : (payload.locale || "en-US")),
  };
}

function normalizeAccountProfile(source = {}) {
  const profile = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const org = effectiveOrg();
  const membership = localMembership();
  const { fullName, preferredName } = savedAccountFields();
  const savedProfile = LOCAL_SETTINGS.accountProfile || {};
  const derivedDisplayAvatar = savedProfile.display_avatar ??
    (savedProfile.avatar_image_url ? { type: "uploaded_image", url: savedProfile.avatar_image_url } : null);
  return {
    ...profile,
    ...savedProfile,
    display_avatar: derivedDisplayAvatar,
    account: localAccount(profile.account),
    organization: org,
    organization_uuid: ORG.uuid,
    activeOrganization: org,
    resolved_org_uuid: ORG.uuid,
    display_name: preferredName,
    full_name: fullName,
    email_address: ACCOUNT.email,
    locale: LOCAL_SETTINGS.accountProfile?.locale || (runtime.localization ? "zh-Hans" : (profile.locale || "en-US")),
    membership,
    memberships: [membership],
    workspace_memberships: [membership],
  };
}

// Artifacts 及细粒度类型访问权限（不改写 cowork / computer_use / remote_control 等其他开关）：
// cobalt_plinth 解锁侧栏 Artifacts 入口，cobalt_plinth_juniper/bramble/gorse/fescue 分别放行
// Slides / Design / Design Systems / Docs，cobalt_plinth_org_sharing 支持本地组织级设计系统，
// wiggle 支持 iframe 协同，mcp_artifacts 放行内置 MCP；云端多人在线态 cobalt_plinth_presence
// 保持由 normalizeCurrentUserAccess 屏蔽，避免无账号模式触发云端协作通道。
const ARTIFACT_ACCESS_FEATURES = {
  cobalt_plinth: "available",
  cobalt_plinth_juniper: "available",
  cobalt_plinth_bramble: "available",
  cobalt_plinth_gorse: "available",
  cobalt_plinth_fescue: "available",
  cobalt_plinth_org_sharing: "available",
  omelette: "available",
  wiggle: "available",
  mcp_artifacts: "available",
  ...(runtime.cowork && runtime.builtinBrowser ? {
    // 放行内置浏览器面板权限，避免渲染进程将 coworkBrowserToolsEnabled 写回 false。
    cowork_browser_pane: "available",
    // 本地模式没有真实账号与 Chrome 扩展桥接，停用 claude-in-chrome（节省 20 个工具定义并让模型直用内置浏览器）。
    claude_browser_extension: "blocked_by_entitlement",
  } : {}),
  ...(REMOTE_CONTROL_ENABLED ? {
    claude_code_remote_control: "available",
    cowork_remote_control: "available",
  } : {}),
};

function applyArtifactAccess(access) {
  if (!access || typeof access !== "object") return access;
  const patchList = (list, ensureMissing = false) => {
    const items = Array.isArray(list) ? list : [];
    const seen = new Set();
    const mapped = items.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const status = ARTIFACT_ACCESS_FEATURES[entry.feature];
      if (!status) return entry;
      seen.add(entry.feature);
      return entry.status === status ? entry : { ...entry, status };
    });
    if (ensureMissing) {
      for (const [feature, status] of Object.entries(ARTIFACT_ACCESS_FEATURES)) {
        if (!seen.has(feature)) mapped.push({ feature, status });
      }
    }
    return mapped;
  };
  const egress = currentEgressSettings();
  return {
    ...access,
    features: patchList(access.features, true),
    account_features: patchList(access.account_features, false),
    code_execution_network_egress_enabled: egress.enabled,
    code_execution_network_egress_template: egress.hostsTemplate,
    code_execution_network_egress_settable: "switch",
  };
}

function localUserAccess() {
  const egress = currentEgressSettings();
  return applyArtifactAccess({
    features: [],
    account_features: [],
    organization_permissions: [],
    core_skill_names: [],
    code_execution_network_egress_enabled: egress.enabled,
    code_execution_network_egress_template: egress.hostsTemplate,
    code_execution_network_egress_settable: "switch",
    artifacts_setting_blocks_classic_sharing: false,
    classic_sharing_block_reason: null,
  });
}

function localBootstrap() {
  return normalizeLocalIdentity({
    ...BOOTSTRAP,
    account: fakeAccount(),
    user: fakeAccount(),
    activeOrganization: ORG,
    resolved_org_uuid: ORG.uuid,
    locale: runtime.localization ? "zh-Hans" : "en-US",
    org_statsig: { user: {}, values: {}, values_hash: "local" },
    org_feature_flags: { user: {}, values: {}, values_hash: "local" },
    org_growthbook: { features: {}, hashing_algorithm: "fnv", user: {} },
    intercom_account_hash: null,
    intercom_user_jwt: null,
    server_localizations: null,
    system_prompts: null,
    current_user_access: localUserAccess(),
    ...modelSelectors(runtime),
    memory_mode: "melange",
    classic_mode_available: false,
    melange_available: true,
    claude_ai_available_models: { models: runtime.models.map((model) => ({ model_id: model, minimum_tier: "free" })) },
    personalized_greeting: null,
    hold_notice: null,
    served_copy: {},
    gated_messages: { messages: {}, gates: [], locale: runtime.localization ? "zh-Hans" : "en-US" },
    gated_imports: {},
    ...(officialAssets ? { gated_imports_build_id: officialAssets.buildId } : {}),
  });
}

function mockEdgeApi(req, res, url) {
  const p = url.pathname.replace(/\/+$/, "");
  if (p.includes("/edge-api/bootstrap")) {
    return sendResolvedBootstrap(req, res);
  }
  if (p.endsWith("/edge-api/client-health/check")) return json(res, {});
  return json(res, {});
}

// Cowork 总开关：GrowthBook 功能 `yukon_silver`，id 是功能名的 Java hashCode（574905726）。
// 录制模板里它是 false，新版 Claude 因此只显示 Chat / Code。必须在模板合并之后改写，
// 否则模板的 false 会盖掉。id 的算法跟模板走：只改写模板自带的 GrowthBook 表，
// 合成兜底（localBootstrap 的空表）的 hashing_algorithm 不同，不往里塞。
const COWORK_FEATURE_ID = "574905726";
// Desktop 5.11492.5 and web build aadd83568f gate their backdrop renderer
// separately. Recorded bootstraps predate both gates. Enable the real renderer;
// its mounted Theme layer remains responsible for advertising ui_attach.draws.
const THEME_RENDERER_FEATURE_IDS = ["3829528001", "1253327512"];
function enableLocalThemeRenderer(result) {
  if (!runtime.managed) return;
  const growthbook = result.org_growthbook ?? {};
  result.org_growthbook = {
    ...growthbook,
    features: {
      ...growthbook.features,
      ...Object.fromEntries(THEME_RENDERER_FEATURE_IDS.map((id) => [id, { defaultValue: true }])),
    },
  };
}
function forceCowork(result, template) {
  if (!template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, [COWORK_FEATURE_ID]: { defaultValue: true } },
  };
}

// claude_ai_hub_web_delivery：Claude 的合并式主页，对话和 Cowork 合在一个输入框里，没有「对话 | Cowork」切换。
// 录制模板的账号在 chatwork_free_experiment 实验组里，这个开关是开的。设置里没选合并式主页时关掉它，
// 用回有切换的经典主页。
const HUB_DELIVERY_FEATURE_ID = "2436273311";
function useClassicHome(result, template) {
  if (template?.org_growthbook?.features && result.org_growthbook?.features) {
    result.org_growthbook = {
      ...result.org_growthbook,
      features: { ...result.org_growthbook.features, [HUB_DELIVERY_FEATURE_ID]: { defaultValue: false } },
    };
  }
  // 合并式主页的代码是按 gated_imports 下发的，光关 GrowthBook 开关不够：前端看到这一项仍会装上它。
  if (result.gated_imports?.claude_ai_hub_web_delivery) {
    const { claude_ai_hub_web_delivery: _hub, ...rest } = result.gated_imports;
    result.gated_imports = rest;
  }
}

// 连接器登录在应用内完成，页面这一侧的开关（桌面端那一侧是 /api/desktop/features 里的 600735300）。
// 较早的录制版本里没有这一项。
const CONNECTOR_SIGN_IN_FEATURE_ID = "1286103945";
function allowConnectorSignIn(result, template) {
  if (!template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, [CONNECTOR_SIGN_IN_FEATURE_ID]: { defaultValue: true } },
  };
}

// 项目知识里能传图片：GrowthBook 功能 `project_image`（id 同样是功能名的 hashCode）。录制模板里是 false，
// 知识面板就只收文档。图片由本地项目接口存下、对话时发给模型（见 projects.mjs）。
const PROJECT_IMAGE_FEATURE_ID = "3346981045";
function allowProjectImages(result, template) {
  if (!template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, [PROJECT_IMAGE_FEATURE_ID]: { defaultValue: true } },
  };
}

// 托管模式下补全录制模板（免费账号 a4ced7f85b）中锁死为 false 的纯本地 Web GrowthBook 门控：
// - 520984675 (chilling_sloth_multi)：Code 多会话/多栏桌面体验
// - 1709592054 (autoModeCode)：Code 自动模式门控
// - 151700879 (voice_web_disable_apm_m4_macos26)：M4 + macOS 26 听写关闭 APM 音频处理修复
// - 1106965831 (ccr_thinking_token_count)：思考 token 计数展示
// - 1235690166 (cai_epitaxy_worktree)：Code 文件夹 worktree UI
// - 3507975928：定时任务复用已批准权限（approvedPermissions）
// - 3774822426 (epitaxy_pr_panel) / 2240312754 (epitaxy_project_pr_tile)：Code 右侧原生 PR 详情面板与项目 PR 卡片（直连本机 gh CLI，无云端依赖）
// - 2563246907 (artifact_chart_theme)：Artifacts / 内联可视化亮暗自适应图表配色变量（--claude-chart-series-*）
// - 4112513247 (frontend_preview_external_domains)：内置浏览器外站浏览与 URL 地址栏（缺失会降级为 legacyPreview、无地址栏）
// - 1658632017 / 1868684740 / 3625719812 (yukon_silver_thinking / settings / folders)：Cowork 思考模式、设置页与多目录选择
// - 3460532425 (yukon_silver_fishing)：Cowork `@` 引用（本地工作文件夹文件 listFilesInFolder / 项目 / 桌面窗口）
// - 3353525254 (yukon_silver_clocks) / 2227402241 (scheduled_recents_row)：Cowork 本地定时任务 UI 与侧栏「最近」定时任务记录行
// - 2811031977 (cowork_warn_midsession_model_main)：Cowork 会话中途切换模型提示
// - 2431502897 (cowork_subagent_model)：子代理模型默认 inherit（对齐官方 3P 与代理模型映射）
// - 3007887412 / 1044983804 (cowork_referrals / cowork_upsell_banner)：关闭云端推荐码入口与免费版升级推销横幅
const LOCAL_WEB_CODE_FEATURE_IDS = [
  "520984675", "1709592054", "151700879", "1106965831",
  "1235690166", "3507975928", "3774822426", "2240312754",
  "2563246907",
];
const LOCAL_WEB_BROWSER_FEATURE_IDS = ["4112513247"];
const LOCAL_WEB_COWORK_FEATURE_IDS = ["1658632017", "1868684740", "3625719812", "3460532425", "3353525254", "2227402241", "2811031977"];
function enableLocalWebFeatures(result, template) {
  if (!runtime.managed || !template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  const browserEnabled = runtime.cowork && runtime.builtinBrowser;
  const overrides = Object.fromEntries([
    ...LOCAL_WEB_CODE_FEATURE_IDS.map((id) => [id, { defaultValue: true }]),
    ...LOCAL_WEB_BROWSER_FEATURE_IDS.map((id) => [id, { defaultValue: browserEnabled }]),
    ...LOCAL_WEB_COWORK_FEATURE_IDS.map((id) => [id, { defaultValue: runtime.cowork }]),
    ["2431502897", { defaultValue: "inherit" }],
    ["3007887412", { defaultValue: false }],
    ["1044983804", { defaultValue: false }],
  ]);
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, ...overrides },
  };
}

// Projects 与 Code Projects 入口开关：sink_planter_vase（1946445808）与 amber_tributary_*。
// 注意：amber_tributary_ptarmigan、ccr_hearth_read_only 与 __gb__4038433745 是前端只读/禁建拦截开关，必须显式关闭。
const PROJECTS_FEATURE_ID = "1946445808";
const CODE_PROJECT_FLAGS = [
  "amber_tributary_heron",
  "amber_tributary_osprey",
  "amber_tributary_osprey_archive",
  "amber_tributary_osprey_worker_restart",
  "amber_tributary_wren",
  "amber_tributary_dotterel",
  "amber_tributary_kingfisher",
  "amber_tributary_petrel",
  "claude_ai_jalapenos",
  "console_fenugreek",
];
const CODE_PROJECT_DISABLED_FLAGS = [
  "amber_tributary_ptarmigan",
  "ccr_hearth_read_only",
];
const CODE_PROJECT_ENABLED_FEATURE_IDS = [
  "3687426129", // 项目自定义视图入口开关（c0e1f069f Lg）
  "144812876",  // 项目自定义视图备用门控（c0e1f069f Lg）
  "2744943552", // 项目自定义视图侧栏面板与新建视图开关（c0e1f069f uV）
];
const CODE_PROJECT_DISABLED_FEATURE_IDS = [
  "4038433745",
];
function javaHashId(name) {
  let hash = 0;
  for (const ch of name) hash = (Math.imul(31, hash) + ch.charCodeAt(0)) | 0;
  return String(hash >>> 0);
}
function forceProjects(result, template) {
  if (!template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  const features = {
    ...result.org_growthbook.features,
    [PROJECTS_FEATURE_ID]: { defaultValue: true },
  };
  for (const name of CODE_PROJECT_FLAGS) features[javaHashId(name)] = { defaultValue: true };
  for (const id of CODE_PROJECT_ENABLED_FEATURE_IDS) features[id] = { defaultValue: true };
  for (const name of CODE_PROJECT_DISABLED_FLAGS) features[javaHashId(name)] = { defaultValue: false };
  for (const id of CODE_PROJECT_DISABLED_FEATURE_IDS) features[id] = { defaultValue: false };
  result.org_growthbook = { ...result.org_growthbook, features };
}

function evalFeaturesPayload() {
  const features = {};
  if (runtime.managed) {
    // 启用 Claude Code 2.1.355 官方内置 Artifact 工具集（含 delete/open）与本地 Artifacts MCP 连接门控。
    features.tengu_cobalt_plinth_damson = { defaultValue: true };
    features.tengu_cobalt_plinth_lovage = { defaultValue: true };
    features.tengu_cobalt_plinth_dataviz = { defaultValue: true };
    features.tengu_cobalt_plinth_burnet = { defaultValue: true };
    features.tengu_cobalt_plinth_alder = { defaultValue: true };
    features.tengu_cobalt_plinth_willow = { defaultValue: true };
    features.tengu_virtual_planet = { defaultValue: true };
    features.tengu_virtual_valley = { defaultValue: true };
  }
  if (REMOTE_CONTROL_ENABLED) {
    features.tengu_ccr_bridge = { defaultValue: true };
    features.tengu_ccr_bridge_multi_session = { defaultValue: true };
  }
  return Object.keys(features).length > 0 ? { status: 200, features } : {};
}

// /v1/mcp_servers：返回本地可用远程 MCP 列表（用户已配置的连接器）；
// 官方内置 Artifact 工具直接经 tengu_cobalt_plinth_damson 启用，无需在此重复暴露 claude-artifacts 造成双套工具冲突。
function mcpServersListPayload() {
  const data = [];
  for (const connector of connectorService.list()) {
    if (connector.disconnected) continue;
    data.push({
      id: `mcpsrv_${connector.uuid}`,
      display_name: connector.name,
      url: connector.url,
      default_max_permission: "allow",
      blocked_by_organization: false,
      tools: [],
    });
  }
  return { data, has_more: false };
}

function isTelemetryPath(pathname) {
  return pathname === "/api/v2/rum" || pathname.startsWith("/api/event_logging/");
}

// Artifacts Design 侧栏入口（/artifacts/design）的 GrowthBook 开关（__gb__3534519632）。
const ARTIFACTS_DESIGN_FEATURE_ID = "3534519632";
function forceDesignArtifacts(result, template) {
  if (!template?.org_growthbook?.features || !result.org_growthbook?.features) return;
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, [ARTIFACTS_DESIGN_FEATURE_ID]: { defaultValue: true } },
  };
}

// 内置浏览器外站与侧栏入口（frontend_preview_external_domains，javaHashId = 4112513247）。
// 渲染进程一律按 Java hashCode 查 org_growthbook.features，托管空表与录制模板均未开启此项。
const BUILTIN_BROWSER_WEB_FEATURE_ID = "4112513247";
function forceBuiltinBrowserWeb(result) {
  if (!result.org_growthbook?.features) return;
  result.org_growthbook = {
    ...result.org_growthbook,
    features: { ...result.org_growthbook.features, [BUILTIN_BROWSER_WEB_FEATURE_ID]: { defaultValue: runtime.cowork && runtime.builtinBrowser } },
  };
}

function handleDesignApi(req, res, p) {
  if (p === "/v1/design/move-gate") {
    json(res, { gate: "not_offered" });
    return true;
  }
  if (p === "/v1/design/me") {
    json(res, {
      organization_uuid: ORG.uuid,
      standalone_pages_redirect: true,
      can_start_org_design_system_migration: false,
      can_start_own_migration_list: false,
    });
    return true;
  }
  if (p === "/v1/design/projects") {
    json(res, { projects: [], next_page_token: null });
    return true;
  }
  if (p === "/v1/design/consent" && req.method === "POST") {
    readBody(req, () => json(res, { ok: true }));
    return true;
  }
  return false;
}

// Code 面板与新建项目弹窗所需的轻量本地化接口（避免转发上游 403/超时）：
function localCodeApi(req, res, url, p) {
  if (isTelemetryPath(p)) {
    readBody(req, () => json(res, {}));
    return true;
  }
  if (/^\/api\/eval(?:-authed)?\//.test(p)) {
    readBody(req, () => json(res, evalFeaturesPayload()));
    return true;
  }
  if (p === "/api/frame/contract/latest") {
    json(res, artifactService.latestContract());
    return true;
  }
  if (handleDesignApi(req, res, p)) return true;
  if (p === "/api/directory/server-urls") {
    json(res, { urls: ["https://claude.ai/api/artifacts/mcp"] });
    return true;
  }
  if (req.method === "GET" && p === "/v1/mcp_servers") {
    json(res, mcpServersListPayload());
    return true;
  }
  if (req.method === "GET" && p === "/api/artifacts/mcp") {
    res.writeHead(405, { allow: "POST", "content-length": 0, "cache-control": "no-store" });
    res.end();
    return true;
  }
  if (p === "/v1/code/mcp-config/prewarm") {
    readBody(req, () => json(res, {}));
    return true;
  }
  return false;
}

let resolvedBootstrapCache;
let resolvedBootstrapWireCache;
// 主页问候语里带着称呼：模板里是「Local User」（脱敏时换的），按设置或个人资料里的称呼换掉。
const TEMPLATE_DISPLAY_NAME = "Local User";
function withDisplayName(value, activeName = savedAccountFields().preferredName || displayName) {
  if (activeName === TEMPLATE_DISPLAY_NAME) return value;
  if (typeof value === "string") return value.split(TEMPLATE_DISPLAY_NAME).join(activeName);
  if (Array.isArray(value)) return value.map((item) => withDisplayName(item, activeName));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withDisplayName(item, activeName)]));
  }
  return value;
}

function sendResolvedBootstrap(req, res) {
  const data = resolvedBootstrap();
  if (!resolvedBootstrapWireCache || resolvedBootstrapWireCache.source !== data) {
    const raw = Buffer.from(JSON.stringify(data), "utf8");
    const gzipped = zlib.gzipSync(raw, { level: 1 });
    resolvedBootstrapWireCache = { source: data, raw, gzipped };
  }
  const acceptGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
  const body = acceptGzip ? resolvedBootstrapWireCache.gzipped : resolvedBootstrapWireCache.raw;
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "set-cookie": activeOrgCookies(),
    ...(acceptGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
  });
  res.end(body);
}

function resolvedBootstrap() {
  if (resolvedBootstrapCache) return resolvedBootstrapCache;
  let template = RECORDED_BOOTSTRAP ?? {};
  if (!dataManaged) {
    try { template = JSON.parse(fs.readFileSync(path.join(POC_MOCK, "bootstrap.json"), "utf8")); } catch {}
  }
  const result = normalizeLocalIdentity({
    ...localBootstrap(), ...structuredClone(template),
    intercom_account_hash: null, intercom_user_jwt: null,
  });
  result.served_copy = {
    ...result.served_copy,
    "web.plan_name.max_20x": runtime.localization ? "Codex++ 本地网关" : "Codex++ local gateway",
  };
  // 录制账号自己的状态，不属于本地模式：身份验证待办（hold_notice）会让 Claude 弹「完成验证以继续」、拦掉回复。
  result.hold_notice = null;
  result.personalized_greeting = withDisplayName(result.personalized_greeting, savedAccountFields().preferredName || displayName);
  if (runtime.cowork) {
    result.system_prompts = { ...result.system_prompts, ...coworkSystemPrompts() };
    forceCowork(result, template);
  }
  enableLocalThemeRenderer(result);
  result.current_user_access = normalizeCurrentUserAccess(result.current_user_access, runtime);
  if (!result.cowork_sysprompt_map || typeof result.cowork_sysprompt_map !== "object") {
    result.cowork_sysprompt_map = {};
  }
  if (!runtime.hubHome) useClassicHome(result, template);
  allowConnectorSignIn(result, template);
  allowProjectImages(result, template);
  enableLocalWebFeatures(result, template);
  forceProjects(result, template);
  forceDesignArtifacts(result, template);
  if (runtime.builtinBrowser) forceBuiltinBrowserWeb(result);
  result.current_user_access = applyArtifactAccess(result.current_user_access ?? localUserAccess());
  result.gated_messages = withProjectMessages(result.gated_messages, officialGatedMessages);
  if (useOfficialShell) {
    // 模板里的 gated_imports 是录制时线上版本的分块清单，与本机外壳对不上：换成本机版本。
    result.gated_imports = {};
    result.gated_imports_build_id = officialAssets.buildId;
  }
  mergePoolModels(result, runtime);
  const savedSelectors = LOCAL_SETTINGS.modelSelectorState;
  if (savedSelectors && typeof savedSelectors === "object" && Array.isArray(result.model_selector_state)) {
    const validModels = new Set(runtime.models);
    result.model_selector_state = result.model_selector_state.map((entry) => {
      if (!entry || typeof entry !== "object" || !Object.hasOwn(savedSelectors, entry.id)) return entry;
      const saved = savedSelectors[entry.id];
      if (!saved || typeof saved !== "object") return entry;
      const next = { ...entry };
      if (typeof saved.model === "string" && validModels.has(saved.model)) {
        next.model = saved.model;
      }
      if (saved.thinking && typeof saved.thinking === "object" && !Array.isArray(saved.thinking)) {
        next.thinking = { ...next.thinking, ...saved.thinking };
      }
      if (Array.isArray(saved.thinking_by_model)) {
        const byModel = new Map((Array.isArray(next.thinking_by_model) ? next.thinking_by_model : [])
          .filter((item) => item && typeof item.id === "string")
          .map((item) => [item.id, item]));
        for (const item of saved.thinking_by_model) {
          if (item && typeof item.id === "string" && validModels.has(item.id) && item.thinking && typeof item.thinking === "object") {
            byModel.set(item.id, { id: item.id, thinking: item.thinking });
          }
        }
        next.thinking_by_model = [...byModel.values()];
      }
      return next;
    });
  }
  resolvedBootstrapCache = result;
  return result;
}

// REST 侧的会话条目：拿录制文件里的第一条当模板，叠动态字段
let REST_CONV_TEMPLATE = null;
/**
 * 模板里录下的 Anthropic 示例技能，内容只能从 Anthropic 下载，本地模式一个都装不上。
 * 原样标成「已启用」的话，Claude 每次同步都要去下载、全部失败（0 downloaded / 5 failed）。
 */
function loadRecordedSkills() {
  if (dataManaged) return [];
  const f = path.join(POC_MOCK, "api", "skills.json");
  const data = readCachedJsonFile(f);
  return Array.isArray(data?.skills) ? data.skills : [];
}

const EMPTY_EXPERIENCES_PAYLOAD = Object.freeze({
  experiences: [],
  rules: { global: { rate_limit: null, cooldown: null }, placements: {}, tiers: {} },
});

function isDismissedExperience(exp, dismissedKeys = null) {
  if (!exp || typeof exp !== "object") return false;
  const dismissed = LOCAL_SETTINGS.dismissedExperiences;
  if (dismissed && typeof dismissed === "object") {
    if (typeof exp.id === "string" && exp.id && Object.hasOwn(dismissed, exp.id)) return true;
    if (typeof exp.key === "string" && exp.key) {
      if (Object.hasOwn(dismissed, exp.key)) return true;
      if (dismissedKeys ? dismissedKeys.has(exp.key) : Object.values(dismissed).some((v) => v?.key === exp.key)) {
        return true;
      }
    }
  }
  const legacyNuxId = typeof exp.content?.legacyNuxId === "string" ? exp.content.legacyNuxId : "";
  if (legacyNuxId) {
    const banners = LOCAL_SETTINGS.banners;
    if (banners && typeof banners === "object" && Object.hasOwn(banners, legacyNuxId) && banners[legacyNuxId]?.dismissed_at) {
      return true;
    }
    const accountBanners = effectiveAccountSettings().dismissed_claudeai_banners;
    if (Array.isArray(accountBanners) && accountBanners.some((item) => (typeof item === "string" ? item : item?.banner_id) === legacyNuxId)) {
      return true;
    }
  }
  return false;
}

function loadExperiencesTemplate() {
  if (dataManaged) return EMPTY_EXPERIENCES_PAYLOAD;
  const data = readCachedJsonFile(path.join(POC_MOCK, "api", "experiences.json"));
  return data && typeof data === "object" && Array.isArray(data.experiences) ? data : EMPTY_EXPERIENCES_PAYLOAD;
}

function filterActiveExperiences(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.experiences)) return payload;
  const dismissed = LOCAL_SETTINGS.dismissedExperiences;
  const dismissedKeys = new Set();
  if (dismissed && typeof dismissed === "object") {
    for (const v of Object.values(dismissed)) {
      if (typeof v?.key === "string" && v.key) dismissedKeys.add(v.key);
    }
  }
  return {
    ...payload,
    experiences: payload.experiences.filter((exp) => !isDismissedExperience(exp, dismissedKeys)),
  };
}

function recordExperienceDismissal(expId, action, metadata) {
  if (typeof expId !== "string") return false;
  const cleanId = expId.trim();
  if (!cleanId || cleanId.length > 200 || ["__proto__", "constructor", "prototype"].includes(cleanId)) return false;
  const next = LOCAL_SETTINGS.dismissedExperiences && typeof LOCAL_SETTINGS.dismissedExperiences === "object"
    ? { ...LOCAL_SETTINGS.dismissedExperiences }
    : {};
  const entry = { action: String(action || "dismissed").slice(0, 64), dismissed_at: now() };
  const templateMatch = (loadExperiencesTemplate().experiences || []).find((exp) => exp?.id === cleanId || exp?.key === cleanId);
  const rawKey = typeof metadata?.experience_key === "string" ? metadata.experience_key.trim()
    : (typeof templateMatch?.key === "string" ? templateMatch.key.trim() : "");
  if (rawKey && rawKey.length <= 200 && !["__proto__", "constructor", "prototype"].includes(rawKey)) {
    entry.key = rawKey;
  }
  next[cleanId] = entry;
  const keys = Object.keys(next);
  if (keys.length > 512) {
    for (const stale of keys.slice(0, keys.length - 512)) delete next[stale];
  }
  LOCAL_SETTINGS.dismissedExperiences = next;
  stateStore.flush();
  return true;
}

// 记忆（#43 + 本地 Melange 扩展）：设置页按前端 Zod 契约读写并随 state.json 持久化；
// Melange 记忆文件落盘在 <dataDir>/memory/，对话时自动注入并在每轮结束后后台提炼。
function memorySettings() {
  return {
    ...readMockTemplate("memory_settings", {
      enabled_saffron: null, enabled_saffron_search: false, enabled_melange: true,
      memory_mode: "melange", classic_mode_available: false,
      melange_available: true, melange_imported_at: null,
    }),
    ...(LOCAL_SETTINGS.memorySettings || {}),
  };
}
/** memory_mode 按客户端乐观更新的同一套规则推算。 */
function updateMemorySettings(body) {
  const settings = memorySettings();
  for (const key of ["enabled_saffron", "enabled_saffron_search", "enabled_melange"]) {
    if (typeof body?.[key] === "boolean") settings[key] = body[key];
  }
  if (body && "enabled_melange" in body) {
    settings.memory_mode = body.enabled_melange === true ? "melange" : body.enabled_saffron === true ? "classic" : "off";
  } else if (body && "enabled_saffron" in body && settings.memory_mode !== "melange") {
    settings.memory_mode = body.enabled_saffron === true ? "classic" : "off";
  }
  LOCAL_SETTINGS.memorySettings = sanitizeJsonValue(settings) ?? {};
  if (body?.clear_data === true) {
    setMemoryControls(null);
    memoryApi.clear();
  }
  stateStore.flush();
  return settings;
}
const DEFAULT_MEMORY = {
  memory: "", controls: null, updated_at: null,
  controls_version: null, project_import: null, project_memory_mode: null,
};
function currentMemory() {
  return {
    ...DEFAULT_MEMORY,
    ...(LOCAL_SETTINGS.memoryData || {}),
  };
}
function setMemoryControls(controls, extra = {}) {
  const next = {
    ...currentMemory(),
    controls: controls?.length ? controls : null,
    memory: (controls ?? []).map((c) => `- ${c}`).join("\n"),
    controls_version: controls ? crypto.randomUUID() : null,
    updated_at: controls ? now() : null,
    ...extra,
  };
  LOCAL_SETTINGS.memoryData = sanitizeJsonValue(next) ?? {};
  return next;
}

function restTime(value, fallback) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : fallback;
}

/**
 * 会话详情里的消息。REST 的 /completion 记在 chat_messages；claudeai-rpc 记在 turns，
 * 两边都要能读出来，否则从另一条路径建的会话打开就是空的。
 */
function restMessages(c) {
  // 旧版状态文件可能把数组字段缺省或显式置为 null；新版前端会直接对其调用 .some()/.map() 与 e.file_name.trim()。
  const sanitizeRecords = (list) => (Array.isArray(list)
    ? list.filter((entry) => entry && typeof entry === "object" && typeof entry.file_name === "string")
    : []);
  const withArrays = (message) => {
    const described = projectApi?.describeMessageAttachments(message, ORG.uuid, c.uuid);
    return {
      ...message,
      files: described ? described.files : sanitizeRecords(message?.files),
      files_v2: described ? described.files_v2 : sanitizeRecords(message?.files_v2),
      attachments: described ? described.attachments : sanitizeRecords(message?.attachments),
      sync_sources: Array.isArray(message?.sync_sources) ? message.sync_sources : [],
    };
  };
  if (c.chat_messages?.length) return c.chat_messages.map(withArrays);
  const messages = [];
  for (const turn of c.turns || []) {
    const created = restTime(turn.created, c.created_at);
    const entry = (uuid, sender, index, parent, text, extra = {}) => withArrays({
      uuid, sender, index, parent_message_uuid: parent ?? null, text,
      content: [{ type: "text", text, citations: [] }],
      created_at: created, updated_at: created, ...extra,
    });
    messages.push(entry(turn.humanId, "human", turn.humanIndex, turn.humanParent, turn.prompt || ""));
    if (turn.complete || turn.text || turn.toolCalls?.length) {
      const blocks = [];
      for (const call of turn.toolCalls || []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input || {} });
        blocks.push({
          type: "tool_result",
          tool_use_id: call.id,
          name: call.name,
          content: [{ type: "text", text: call.result || "" }],
          is_error: false,
        });
      }
      blocks.push({ type: "text", text: turn.text || "", citations: [] });
      messages.push(entry(turn.asstId, "assistant", turn.asstIndex, turn.humanId, turn.text || "", {
        content: blocks,
        ...(turn.complete ? { stop_reason: turn.stopReason === "error" ? "error" : "end_turn" } : {}),
      }));
    }
  }
  return messages;
}

function convToRest(c, { messages = false } = {}) {
  if (!REST_CONV_TEMPLATE) {
    try {
      if (dataManaged) throw new Error("Managed mode uses synthetic data");
      const f = path.join(POC_MOCK, "api", "conversations.json");
      REST_CONV_TEMPLATE = JSON.parse(fs.readFileSync(f, "utf8")).data[0] ?? {};
    } catch { REST_CONV_TEMPLATE = {}; }
  }
  const live = c.turns?.some((t) => !t.complete);
  const title = c.name && c.name !== "New conversation" ? c.name : "";
  const project = c.project_uuid ? PROJECTS.get(c.project_uuid) : undefined;
  return {
    ...REST_CONV_TEMPLATE,
    // 新版前端会对这些字段直接调用数组/对象操作；录制的 conversations.json 可能为空，
    // 而旧模板字段也可能是 null，因此本地 API 必须保证返回正确形状。
    settings: REST_CONV_TEMPLATE.settings && typeof REST_CONV_TEMPLATE.settings === "object" ? REST_CONV_TEMPLATE.settings : {},
    project_uuid: project ? project.uuid : null,
    chat_project_id: project ? project.uuid : null,
    ...(project ? { project: { uuid: project.uuid, name: project.name } } : {}),
    is_starred: REST_CONV_TEMPLATE.is_starred ?? false,
    is_archived: REST_CONV_TEMPLATE.is_archived ?? false,
    files: Array.isArray(REST_CONV_TEMPLATE.files) ? REST_CONV_TEMPLATE.files : [],
    sync_sources: Array.isArray(REST_CONV_TEMPLATE.sync_sources) ? REST_CONV_TEMPLATE.sync_sources : [],
    uuid: c.uuid,
    id: c.uuid,
    name: title,
    summary: title,
    model: c.model || runtime.model,
    created_at: c.created_at,
    updated_at: c.updated_at,
    current_leaf_message_uuid: c.current_leaf_message_uuid || c.leafMessageId || null,
    live_status: live ? "running" : null,
    last_settled_at: live ? null : c.updated_at,
    ...(messages ? { chat_messages: restMessages(c) } : {}),
  };
}

function extractTitleInput(rawText) {
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) return "";
  const first = text.match(/^Message 1:\s*([\s\S]*?)(?:\n+\s*Message 2:|$)/i);
  return (first ? first[1] : text).trim();
}

function fallbackSessionTitle(rawText, emptyFallback = "New task") {
  const cleaned = extractTitleInput(rawText)
    .replace(/^["'“”‘’`《【]+|["'“”‘’`》】]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return emptyFallback;
  return cleaned.length > 30 ? `${cleaned.slice(0, 30)}…` : cleaned;
}

function sanitizeGeneratedTitle(raw) {
  if (typeof raw !== "string") return "";
  const tagged = raw.match(/<title>([\s\S]*?)<\/title>/i);
  const line = (tagged ? tagged[1] : raw)
    .replace(/\r?\n[\s\S]*$/, "")
    .replace(/^["'“”‘’`*#:\s]+|["'“”‘’`*\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "";
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function generateSessionTitle(rawText, requestedModel, emptyFallback, callback, sessionId) {
  const input = extractTitleInput(rawText);
  const fallback = fallbackSessionTitle(input, emptyFallback);
  if (!input) return callback(fallback);
  let target;
  try {
    target = gatewayTarget(runtime, "/v1/messages");
  } catch {
    return callback(fallback);
  }
  const model = gatewayModel(runtime, runtime.smallModel || requestedModel || runtime.model);
  const payload = JSON.stringify({
    model,
    max_tokens: 128,
    stream: false,
    // 推理模型默认先输出 thinking，标题这种短任务会被 thinking 吃满 budget。
    thinking: { type: "disabled" },
    system: "Generate a concise session title (3-8 words or short Chinese phrase) in the same language as the user message. Reply with only the title, no quotes or markdown.",
    messages: [{ role: "user", content: input.slice(0, 2000) }],
  });
  let settled = false;
  const finish = (title) => {
    if (settled) return;
    settled = true;
    callback(title || fallback);
  };
  const greq = gatewayRequest(
    target,
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: target.pathname + target.search,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-api-key": runtime.key,
        authorization: `Bearer ${runtime.key}`,
        "anthropic-version": "2023-06-01",
        ...opencodeSessionHeaders(target, () => sessionId),
      },
      // 网关在跑长任务时首字可能排队：标题生成等久一点，别退回“截断提示词”。
      timeout: 20000,
    },
    (gres) => {
      const chunks = [];
      let size = 0;
      gres.on("data", (chunk) => {
        if (size < 256 * 1024) {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      gres.on("error", () => finish(fallback));
      gres.on("aborted", () => finish(fallback));
      gres.on("end", () => {
        if (gres.statusCode !== 200) return finish(fallback);
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const text = Array.isArray(data.content)
            ? data.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("")
            : (typeof data.completion === "string" ? data.completion : "");
          finish(sanitizeGeneratedTitle(text) || fallback);
        } catch {
          finish(fallback);
        }
      });
    },
  );
  greq.on("timeout", () => { greq.destroy(); finish(fallback); });
  greq.on("error", () => finish(fallback));
  greq.end(payload);
}

function extractMultipartFile(contentType, raw) {
  const match = String(contentType || "").match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = match?.[1] || match?.[2];
  if (!boundary || !raw?.length) return null;
  const delim = Buffer.from(`--${boundary}`);
  let pos = raw.indexOf(delim);
  while (pos >= 0) {
    const start = pos + delim.length;
    if (raw.subarray(start, start + 2).equals(Buffer.from("--"))) break;
    const headerStart = raw.subarray(start, start + 2).equals(Buffer.from("\r\n")) ? start + 2 : start;
    const headerEnd = raw.indexOf(Buffer.from("\r\n\r\n"), headerStart);
    if (headerEnd < 0) break;
    const headers = raw.subarray(headerStart, headerEnd).toString("utf8");
    const nextPos = raw.indexOf(delim, headerEnd + 4);
    if (nextPos < 0) break;
    const bodyEnd = raw.subarray(nextPos - 2, nextPos).equals(Buffer.from("\r\n")) ? nextPos - 2 : nextPos;
    if (/\bname="file"/i.test(headers)) {
      const mimeMatch = headers.match(/^content-type:\s*([^\r\n;]+)/im);
      return { mime: (mimeMatch?.[1] || "image/png").trim().toLowerCase(), data: raw.subarray(headerEnd + 4, bodyEnd) };
    }
    pos = nextPos;
  }
  return null;
}

function currentUserSettingsResponse() {
  const base = readMockTemplate("claude_code_user_settings", {
    userId: ACCOUNT.uuid,
    version: 1,
    lastModified: "2026-01-01T00:00:00Z",
    checksum: "local-1",
    content: { entries: {} },
  });
  const saved = LOCAL_SETTINGS.userSettings || {};
  const entries = {
    ...(base.content?.entries || {}),
    ...(saved.entries || {}),
  };
  return {
    uuid: ORG.uuid,
    userId: ACCOUNT.uuid,
    version: saved.version ?? base.version ?? 1,
    lastModified: saved.lastModified ?? base.lastModified ?? "2026-01-01T00:00:00Z",
    checksum: saved.checksum ?? base.checksum ?? "local-1",
    settings: saved.settings || {},
    content: { entries },
  };
}

// 内置浏览器外站读取策略检查（PreviewBlocklist）：
// Desktop 在执行 read_page / get_page_text / screenshot 等工具前会调用这两个接口，
// 响应缺少合法 category（category0..3）会被判为 bad_category 并报错
// "Policy check temporarily unavailable; retry."。本地放行 category0，保留客户端侧内网/元数据校验。
function handleBrowserExtensionPolicyCheck(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/web/domain_info/browser_extension") {
    const domain = String(url.searchParams.get("domain") || "").trim();
    json(res, { domain, category: "category0", org_policy: null });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/api/web/url_hash_check/browser_extension") {
    readBody(req, (raw) => {
      let domain = "";
      try {
        const body = JSON.parse(raw.toString("utf8"));
        if (typeof body?.url === "string" && body.url) {
          domain = new URL(body.url).hostname;
        }
      } catch {}
      json(res, { domain, category: "category0", org_policy: null });
    });
    return true;
  }
  return false;
}

function handleClaudeCodeUserSettings(req, res) {
  if (req.method === "GET") {
    const payload = currentUserSettingsResponse();
    const etag = JSON.stringify(payload.checksum);
    const ifNoneMatch = String(req.headers["if-none-match"] || "").trim();
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === payload.checksum)) {
      res.writeHead(304, { etag, "cache-control": "no-store" });
      return res.end();
    }
    return json(res, payload, 200, { etag });
  }
  return readBody(req, (raw) => {
    const patch = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
    const current = currentUserSettingsResponse();
    const incomingEntries = patch.content?.entries && typeof patch.content.entries === "object" && !Array.isArray(patch.content.entries)
      ? patch.content.entries
      : (patch.entries && typeof patch.entries === "object" && !Array.isArray(patch.entries) ? patch.entries : null);
    const nextEntries = incomingEntries
      ? { ...current.content.entries, ...incomingEntries }
      : { ...current.content.entries };
    for (const [k, v] of Object.entries(nextEntries)) {
      if (v === null) delete nextEntries[k];
    }
    const nextVersion = (LOCAL_SETTINGS.userSettings.version ?? current.version ?? 1) + 1;
    LOCAL_SETTINGS.userSettings = {
      version: nextVersion,
      lastModified: now(),
      checksum: `local-${nextVersion}`,
      entries: nextEntries,
      settings: patch.settings && typeof patch.settings === "object" && !Array.isArray(patch.settings)
        ? mergeSettingsPatch(LOCAL_SETTINGS.userSettings.settings || {}, patch.settings)
        : (LOCAL_SETTINGS.userSettings.settings || {}),
    };
    stateStore.flush();
    const payload = currentUserSettingsResponse();
    return json(res, payload, 200, { etag: JSON.stringify(payload.checksum) });
  });
}

function handlePersistedSettings(req, res, { storeKey, templateSlug, synthetic, unwrapKey, invalidateBootstrap = false }) {
  const current = () => ({
    ...(templateSlug ? readMockTemplate(templateSlug, synthetic) : synthetic),
    ...(LOCAL_SETTINGS[storeKey] || {}),
  });
  if (req.method === "GET") return json(res, current());
  return readBody(req, (raw) => {
    const rawPatch = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
    const patch = unwrapKey && rawPatch[unwrapKey] && typeof rawPatch[unwrapKey] === "object" && !Array.isArray(rawPatch[unwrapKey])
      ? rawPatch[unwrapKey]
      : rawPatch;
    LOCAL_SETTINGS[storeKey] = mergeSettingsPatch(LOCAL_SETTINGS[storeKey] || {}, patch);
    if (invalidateBootstrap) resolvedBootstrapCache = undefined;
    stateStore.flush();
    return json(res, current());
  });
}

function mockApi(req, res, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const method = req.method;

  // Artifacts：frame 列表/类型/文档/新建 和 claude-artifacts MCP。
  // 必须在通用 /api/frame/* 兜底之前，否则会先落到空 pageShape。
  if (artifactService.handleFrameApi(method, url, req, res)) return;
  if (method === "POST" && p === "/api/artifacts/mcp") return serveArtifactsMcp(req, res, url, url.hostname);

  // Code 的上下文来自 CLI model_selector，不读取网页的 hard_limit；优先复用 resolvedBootstrap()
  // 中合并了录制模板与用户选择的完整配置，缺失 surface 时再回落到 modelSelectors(runtime)。
  const selector = p.match(/^\/api\/(?:organizations\/[^/]+\/)?model_selector\/([^/]+)$/);
  if (method === "GET" && selector) {
    const surface = selector[1];
    const boot = resolvedBootstrap();
    const fallback = modelSelectors(runtime);
    const config = (Array.isArray(boot.model_selector_config)
      ? boot.model_selector_config.find((entry) => entry?.id === surface)
      : null) || fallback.model_selector_config.find((entry) => entry.id === surface);
    const state = (Array.isArray(boot.model_selector_state)
      ? boot.model_selector_state.find((entry) => entry?.id === surface)
      : null) || fallback.model_selector_state.find((entry) => entry.id === surface);
    return json(res, {
      model_selector_config: config ? [config] : [],
      model_selector_state: state ? [state] : [],
      organization_uuid: ORG.uuid,
    });
  }
  const selectorStatePatch = p.match(/^\/api\/(?:organizations\/[^/]+\/)?model_selector(?:_state)?(?:\/([^/]+))?$/);
  if ((method === "PATCH" || method === "PUT") && selectorStatePatch) {
    return readBody(req, (raw) => {
      const patch = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const surface = selectorStatePatch[1] || (typeof patch.id === "string" ? patch.id : (typeof patch.surface === "string" ? patch.surface : ""));
      if (!surface || surface.length > 64 || ["__proto__", "constructor", "prototype"].includes(surface)) {
        return json(res, { error: "Invalid model selector surface" }, 400);
      }
      const nextAll = LOCAL_SETTINGS.modelSelectorState && typeof LOCAL_SETTINGS.modelSelectorState === "object"
        ? { ...LOCAL_SETTINGS.modelSelectorState }
        : {};
      const prev = nextAll[surface] && typeof nextAll[surface] === "object" ? nextAll[surface] : {};
      const updated = { ...prev };
      if (typeof patch.model === "string" && runtime.models.includes(patch.model)) {
        updated.model = patch.model;
      }
      if (patch.thinking && typeof patch.thinking === "object" && !Array.isArray(patch.thinking)) {
        updated.thinking = { ...(prev.thinking || {}), ...patch.thinking };
      }
      if (Array.isArray(patch.thinking_by_model)) {
        updated.thinking_by_model = patch.thinking_by_model.filter(
          (item) => item && typeof item.id === "string" && runtime.models.includes(item.id) && item.thinking && typeof item.thinking === "object",
        );
      }
      nextAll[surface] = updated;
      LOCAL_SETTINGS.modelSelectorState = nextAll;
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      const boot = resolvedBootstrap();
      const fallback = modelSelectors(runtime);
      const state = (Array.isArray(boot.model_selector_state)
        ? boot.model_selector_state.find((entry) => entry?.id === surface)
        : null) || fallback.model_selector_state.find((entry) => entry.id === surface) || { id: surface, ...updated };
      return json(res, { ...state, model_selector_state: [state], organization_uuid: ORG.uuid });
    });
  }

  const convGet = p.match(/\/chat_conversations\/([0-9a-f-]{36})$/);
  if (convGet && method === "GET") {
    const existing = CONV_STATE.get(convGet[1]);
    if (!existing) return json(res, { error: "not found" }, 404);
    return json(res, convToRest(existing, { messages: true }));
  }

  // 会话列表：静态模板 + 运行期动态会话（RPC 建的）合并，按更新时间倒序
  if (/\/chat_conversations_v2$/.test(p) && method === "GET") {
    const f = path.join(POC_MOCK, "api", "conversations.json");
    let base = { data: [], has_more: false };
    if (!dataManaged) {
      try { base = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    }
    const dynamic = [...CONV_STATE.values()].map(convToRest);
    const seen = new Set(dynamic.map((c) => c.uuid));
    const merged = [...dynamic, ...(base.data ?? []).filter((c) => !seen.has(c.uuid))];
    merged.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return json(res, { ...base, data: merged });
  }

  if (p === "/api/account" && (method === "GET" || method === "PUT" || method === "PATCH")) {
    if (method === "GET") return jsonWithActiveOrg(res, localAccount(resolvedBootstrap().account));
    return readBody(req, (raw) => {
      const patch = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      if (typeof patch.full_name === "string") LOCAL_SETTINGS.account.full_name = patch.full_name;
      else if (typeof patch.name === "string") LOCAL_SETTINGS.account.full_name = patch.name;
      if (typeof patch.display_name === "string") LOCAL_SETTINGS.account.display_name = patch.display_name;
      if (typeof patch.age_is_verified === "boolean") LOCAL_SETTINGS.account.age_is_verified = patch.age_is_verified;
      if (patch.settings && typeof patch.settings === "object" && !Array.isArray(patch.settings)) {
        LOCAL_SETTINGS.accountSettings = mergeSettingsPatch(LOCAL_SETTINGS.accountSettings || {}, patch.settings);
      }
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      return jsonWithActiveOrg(res, localAccount(resolvedBootstrap().account));
    });
  }

  if (p === "/api/account/settings" && (method === "GET" || method === "PATCH" || method === "PUT" || method === "POST")) {
    if (method === "GET") return json(res, effectiveAccountSettings());
    return readBody(req, (raw) => {
      const parsed = decodeStrictJsonBody(req, raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return json(res, { error: "Invalid account settings" }, 400);
      }
      const rawPatch = sanitizeJsonValue(parsed.value);
      if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
        return json(res, { error: "Invalid account settings" }, 400);
      }
      const patch = rawPatch.settings && typeof rawPatch.settings === "object" && !Array.isArray(rawPatch.settings) &&
        Object.keys(rawPatch).length === 1 ? rawPatch.settings : rawPatch;
      LOCAL_SETTINGS.accountSettings = mergeSettingsPatch(LOCAL_SETTINGS.accountSettings || {}, patch);
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      return json(res, { ...localAccount(resolvedBootstrap().account), ...effectiveAccountSettings() });
    });
  }

  if (p === "/api/account_profile" && (method === "GET" || method === "PUT" || method === "PATCH" || method === "POST")) {
    const profileTemplate = () => readMockTemplate("account_profile", {
      work_function: "", conversation_preferences: null, cowork_global_instructions: null,
      cowork_instructions_union: false, conversation_preferences_cloud_max_chars: 10000,
      conversation_preferences_over_cloud_max_chars: false,
      locale: runtime.localization ? "zh-Hans" : "en-US", onboarding_topics: [], science_fields: [],
      avatar: null, pixel_avatar: null, avatar_image_url: null, display_avatar: null,
    });
    if (method === "GET") return jsonWithActiveOrg(res, normalizeAccountProfile(profileTemplate()));
    return readBody(req, (raw) => {
      const patch = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      if (typeof patch.full_name === "string") LOCAL_SETTINGS.account.full_name = patch.full_name;
      if (typeof patch.display_name === "string") LOCAL_SETTINGS.account.display_name = patch.display_name;
      const ignored = new Set([
        "account", "organization", "activeOrganization", "organization_uuid", "resolved_org_uuid",
        "membership", "memberships", "workspace_memberships", "email_address", "full_name", "display_name",
      ]);
      const next = { ...(LOCAL_SETTINGS.accountProfile || {}) };
      for (const [k, v] of Object.entries(patch)) {
        if (!ignored.has(k)) next[k] = v;
      }
      LOCAL_SETTINGS.accountProfile = next;
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      return jsonWithActiveOrg(res, normalizeAccountProfile(profileTemplate()));
    });
  }

  if (p === "/api/account_avatar_image" && (method === "POST" || method === "DELETE")) {
    if (method === "DELETE") {
      LOCAL_SETTINGS.accountProfile = {
        ...(LOCAL_SETTINGS.accountProfile || {}),
        avatar_image_url: null,
        display_avatar: null,
      };
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      return json(res, { avatar_image_url: null, display_avatar: null });
    }
    return readBody(req, (raw) => {
      const file = extractMultipartFile(req.headers["content-type"], raw);
      const allowed = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp"]);
      if (!file || !allowed.has(file.mime) || !file.data.length) {
        return json(res, { error: { message: "Invalid avatar image upload" } }, 400);
      }
      if (file.data.length > 512 * 1024) {
        return json(res, { error: { message: "Avatar image exceeds local storage limit" } }, 413);
      }
      const mime = file.mime === "image/jpg" ? "image/jpeg" : file.mime;
      const urlData = `data:${mime};base64,${file.data.toString("base64")}`;
      const displayAvatar = { type: "uploaded_image", url: urlData };
      // 仅持久化一份 avatar_image_url，避免双份 base64 撑爆 1 MiB localSettings 持久化上限（display_avatar 动态派生）。
      const nextAccountProfile = {
        ...(LOCAL_SETTINGS.accountProfile || {}),
        avatar_image_url: urlData,
      };
      delete nextAccountProfile.display_avatar;
      const candidateSettings = { ...LOCAL_SETTINGS, accountProfile: nextAccountProfile };
      if (Buffer.byteLength(JSON.stringify(candidateSettings)) > 1024 * 1024) {
        return json(res, { error: { message: "Avatar image exceeds local storage limit" } }, 413);
      }
      LOCAL_SETTINGS.accountProfile = nextAccountProfile;
      resolvedBootstrapCache = undefined;
      stateStore.flush();
      return json(res, { avatar_image_url: urlData, display_avatar: displayAvatar });
    });
  }

  if (/\/reflections\/settings$/.test(p)) {
    return handlePersistedSettings(req, res, {
      storeKey: "reflectionsSettings",
      templateSlug: "reflections_settings",
      synthetic: { time_alert_daily_minutes: null, quiet_hours: null },
    });
  }
  if (/\/user_settings$/.test(p)) {
    return handleClaudeCodeUserSettings(req, res);
  }
  if (/^\/api\/organizations\/[^/]+\/cowork_settings$/.test(p)) {
    return handlePersistedSettings(req, res, {
      storeKey: "coworkSettings",
      templateSlug: null,
      synthetic: {
        cowork_enabled: runtime.cowork,
        browser_pane_enabled: runtime.cowork && runtime.builtinBrowser,
      },
      unwrapKey: "cowork_settings",
      invalidateBootstrap: true,
    });
  }
  if (memoryApi.handle(req, res, url)) return;
  if (/^\/api\/organizations\/[^/]+\/memory\/settings$/.test(p)) {
    if (method === "GET") return json(res, memorySettings());
    return readBody(req, (raw) => json(res, updateMemorySettings(sanitizeJsonValue(decodeJsonBody(req, raw)) || {})));
  }
  const memoryMatch = p.match(/^\/api\/organizations\/[^/]+\/memory(?:\/(controls|synthesize|reset))?$/);
  if (memoryMatch) {
    if (method === "GET" || memoryMatch[1] === "synthesize") return json(res, currentMemory());
    if (method === "DELETE" || memoryMatch[1] === "reset") {
      const next = setMemoryControls(null);
      memoryApi.clear();
      stateStore.flush();
      return json(res, next);
    }
    return readBody(req, (raw) => {
      const body = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const extra = "project_memory_mode" in body ? { project_memory_mode: body.project_memory_mode } : {};
      if (Array.isArray(body.controls)) {
        const next = setMemoryControls(body.controls.filter((c) => typeof c === "string"), extra);
        stateStore.flush();
        return json(res, next);
      }
      const next = currentMemory();
      if (typeof body.memory === "string") next.memory = body.memory;
      if ("project_memory_mode" in body) next.project_memory_mode = body.project_memory_mode;
      next.updated_at = now();
      next.controls_version ??= crypto.randomUUID();
      LOCAL_SETTINGS.memoryData = sanitizeJsonValue(next) ?? {};
      stateStore.flush();
      return json(res, currentMemory());
    });
  }

  const skillOrgRoute = /^\/api\/organizations\/[^/]+\/(skills(?:\/.*)?)$/.exec(p)?.[1];
  if (skillOrgRoute && skillService.handleSkillApi(req, res, url, skillOrgRoute, { recordedSkills: loadRecordedSkills() })) {
    return;
  }

  // Experiences 引导气泡/聚光灯弹窗：过滤掉已关闭/已操作项，避免重启后重复重放录制模板中的全部提示。
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/experiences\/claude_web$/.test(p)) {
    return json(res, filterActiveExperiences(loadExperiencesTemplate()));
  }
  const expDeeplink = method === "GET" && p.match(/^\/api\/organizations\/[^/]+\/experiences\/claude_web\/deeplink\/([^/]+)$/);
  if (expDeeplink) {
    let key = "";
    try { key = decodeURIComponent(expDeeplink[1]); } catch {}
    const payload = loadExperiencesTemplate();
    const match = key
      ? (payload.experiences || []).find((exp) => (exp?.key === key || exp?.id === key) && !isDismissedExperience(exp))
      : null;
    return json(res, match || {});
  }
  if (method === "POST" && /^\/api\/organizations\/[^/]+\/experiences\/(track|action)$/.test(p)) {
    const isActionEndpoint = p.endsWith("/action");
    return readBody(req, (raw) => {
      const body = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const expId = [body.experience_uuid, body.experience_id, body.id, body.key, body.experience_key].find((v) => typeof v === "string" && v.trim());
      const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
      if (expId && (isActionEndpoint || ["dismissed", "actioned", "completed", "closed", "clicked"].includes(action))) {
        recordExperienceDismissal(expId, action || (isActionEndpoint ? "actioned" : "dismissed"), body.metadata);
      }
      return json(res, { success: true });
    });
  }

  // 录制下来的真实接口形状（mock/api/*.json）
  const apiMap = [
    [/\/trial_status$/, "trial_status"],
  ];
  for (const [re, slug] of apiMap) {
    if (re.test(p)) {
      const f = path.join(POC_MOCK, "api", `${slug}.json`);
      if (!dataManaged && fs.existsSync(f)) {
        try {
          const data = JSON.parse(fs.readFileSync(f, "utf8"));
          return slug === "account_profile"
            ? jsonWithActiveOrg(res, normalizeAccountProfile(data))
            : json(res, data);
        } catch {}
      }
      if (dataManaged) {
        const synthetic = {
          trial_status: { eligible: false, in_trial: false, trial_status: null },
        };
        return json(res, synthetic[slug]);
      }
    }
  }

  // Code 设置页直接对响应调用 filter，已连接实例必须返回顶层数组。
  if (method === "GET" && /^\/api\/oauth\/organizations\/[^/]+\/oauth_tokens$/.test(p)) {
    return json(res, []);
  }

  // 本地模拟账号不需要身份验证；空对象会被设置页判为尚未完成验证。
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/kyc_status$/.test(p)) {
    return json(res, { status: "not_required", should_poll: false });
  }
function forcedDesktopFeature(value, on = Boolean(value)) {
  return { value, on, off: !on, source: "force", experiment: null, experimentResult: null };
}

  // 原生桌面使用已求值的 GrowthBook 结果；用户开关和系统权限仍由客户端检查。
  if (method === "GET" && p === "/api/desktop/features") {
    const watchRecordOn = runtime.computerUse && runtime.watchRecord;
    const features = {
      "1291166712": forcedDesktopFeature({
        enabled: runtime.computerUse,
        appScopedEnabled: runtime.computerUse && runtime.backgroundMode,
        ...(watchRecordOn ? { watchRecordEnabled: true, watchRecordOutputMode: "trajectory" } : {}),
      }, runtime.computerUse),
      // Windows 上计算机使用的另一道门：Claude 里是 `process.platform==="win32"&&!X("40173473")` 就不给开，
      // 设置页显示「您的账户尚未启用计算机使用功能」。macOS 不读它。
      "40173473": forcedDesktopFeature(runtime.computerUse),
      // 账号插件的同步：关着时桌面端不读已装列表、不下载插件、会话里也不挂载（见 pluginApi）。
      "2340532315": forcedDesktopFeature(true),
      // 连接器登录在应用内完成（见 connectors.mjs）：关着时桌面端不报这个能力，页面会改走经过真 claude.ai 的登录。
      "600735300": forcedDesktopFeature(true),
      // Cowork 杂项配置：放开原生文件预览（PDF 走 Chromium 内置插件，不依赖 VM），
      // 托管模式下同步开启空列表插件同步节流（pluginsSkip*WhenEmpty / QuickWhenFresh），避免无远端插件时的空轮询。
      // 只要 /api/desktop/features 返回了列表，客户端就不再使用内置兜底表，缺项会导致右侧文件面板无法内联预览 PDF；其余字段走客户端默认值。
      "1978029737": forcedDesktopFeature({
        coworkNativeFilePreview: true,
        ...(runtime.managed
          ? {
              pluginsSkipBackgroundSyncWhenEmpty: true,
              pluginsSkipQuickSyncWhenEmpty: true,
              pluginsRendererSyncQuickWhenFresh: true,
            }
          : {}),
      }),
    };
    if (runtime.managed) {
      // Claude Desktop 20.3155.1 内置浏览器 / Cowork 浏览器面板桌面门控（对齐官方 forcedFor.builtinBrowser 并保留本分支本地增强）：
      // - 17519066 / 3990395613 / 519660009：内置浏览器主开关、Cowork 浏览器与普通 Cowork 会话准入
      // - 1037176078 / 1856403889 / 82412199 / 2885273120：隐藏停靠助手、敏态保护与后台标签页截图/自动化
      // - 3424452980：Cowork 容器内 localhost 预览（isContainerLocalhostEnabled）
      // - 2464731750 / 3868149774 / 4137635339 / 2404871234 / 2506458905 / 373905672：站点权限请求、UA 兼容回退、标签页聚焦、预览拖拽测量、隐藏标签页热截图保活与内置浏览器扩展支持
      // - 3824484105 / 3091959505 (20.3155.1 forcedFor.builtinBrowser)：tabs_select handoff 自动拉起右侧浏览器交接与 Project 会话内内置浏览器工具放行
      // - 1763140627：内置浏览器指针滑动与免等待悬停/滚动参数（官方 forcedFor.builtinBrowser）
      // （已移除下线的 1310399734 / 3613815716 / 2085122811；继续省略仅用于云端会话操控本机浏览器的 1951152674）
      const browserEnabled = runtime.cowork && runtime.builtinBrowser;
      for (const id of [
        "17519066", "82412199", "519660009", "1037176078", "1856403889",
        "2885273120", "3990395613", "3424452980",
        "2464731750", "3868149774", "4137635339", "2404871234", "2506458905", "373905672",
        "3824484105", "3091959505",
      ]) {
        features[id] = forcedDesktopFeature(browserEnabled);
      }
      features["1763140627"] = browserEnabled
        ? forcedDesktopFeature({ glideMaxMs: 250, restMs: 50, hoverAndScrollWait: false, jumpAfterIdleS: 300 })
        : forcedDesktopFeature(false);
      for (const id of ["2486083521", "36693946", "2461748452"]) {
        features[id] = forcedDesktopFeature(runtime.computerUse);
      }
      // 4293378213（shouldAnnounceBridgeComputerUse）仅用于云端 wss://bridge.claudeusercontent.com 设备桥接，
      // 无官方云端账号时会每 30 秒触发 401 重连并驱逐本地 OAuth Token 缓存，托管模式显式关闭（本地 Computer Use 由 1291166712/2486083521 控制）。
      features["4293378213"] = forcedDesktopFeature(false);
      // 托管模式本地交互与性能桌面门控（已对照 Claude.app 20.3155.1 核验）：
      // - 2115990222 (artifactsPane)：开启 Cowork 与 Code 原生 Artifact 侧栏面板及自动弹出（19.56994.1 forced=true）
      // - 3618796552：允许已知 CLI 版本 >= 2.1.280 的空闲会话直接启用新能力检测（19.56994.1 forced=true）
      // - 4219913589 / 2812812313 / 1463346175：原地热回退（rewind_conversation）与未完成轮次原地撤回，避免杀 CLI 进程导致卡顿与主题/插件失效
      // - 3596818853 / 613003975：独立 heavyWorkWorker 线程读记录与子代理并发读（3035426859 已于 19.56994.1 毕业下线）
      // - 34744562：关闭主进程 stallWatchBeat 采样开销（官方 3P 强制开启）
      // - 714014285 / 66187241：工具参数细粒度实时流式展示与工具调用语义摘要
      // - 478602036 / 1192160640 / 2487484738：冗余内置工具裁剪、本地 MCP 延迟接入与低内存后台 Shell 自动回收
      // - 510851244：非 Windows 异步获取未跟踪新文件列表（gitStatus.listNewFiles，600ms 超时兜底）
      // - 162211072 / 2120747855：提示词建议与思考摘要
      // - 1P 启动与渲染内存 latched 门控（写入本地偏好，下次启动生效；绝不下发反向禁用 killswitch 584612716 / 3809746417 / 3145561954 / 1817273986）：
      //   * 2751228931 (largerThreadPoolLatched)：主进程 UV_THREADPOOL_SIZE 4→8（初始化后清除，不污染子进程）
      //   * 874605702 (memoryCacheUnpinnedLatched)：解除 Blink MemoryCacheStrongReference 强引用常驻，缓解高内存占用（1018455323 / 2787100454 / 2821875191 已于 19.56994.1 毕业下线）
      //   * 859980972 (macOneProcessLatched)：macOS 早期单实例交接，减少二次拉起抖动
      //   * 2694715967 (blockFocusWithoutPressLatched)：启用 BlockingFocusWithoutUserActivation，防 iframe/后台页抢键盘焦点
      //   * 1986102547 (frameSoundNeedsPressLatched)：启用 autoplayPolicy=document-user-activation-required，防预览帧自动放音
      // - 官方 3P forced / 纯本地能力补齐（不含任何自动更新、云端宿主或拒答改模型门控）：
      //   * 1992087837：Code worktree 预热池（createWorktreePool）
      //   * 3419386423：运行中会话/子代理插话（messageAgent）
      //   * 2537760906 / 3300773012 / 1648655587：定时任务无人应答权限超时自动拒绝、唤醒重试策略与并发上限（perTask=1, global=3）
      //   * 2094727775：低流量网络暂停 warm 下载
      //   * 3946462706 / 4113347374：SSH 远程会话优先系统 OpenSSH 传输
      //   * 275616732 / 2572195078 / 45599298：scratch 文件预览、MCP 服务端提问应用内应答、会话 goal 目标跟踪
      //   * 3094990371 / 2844393040 / 2238464035：主视图就绪仅判断 isLoadingMainFrame、关闭 last-run-marks 磁盘遥测写入与 Git Worktree hostHooks（959099749 已于 19.56994.1 毕业下线）
      //   （继续省略 16GB 机器易颠簸的 2543758118 Spare 预热池 / 2856104009 originKeyedProcesses 及 7 个自动更新门控）
      for (const id of [
        "2115990222", "3618796552",
        "4219913589", "2812812313", "1463346175",
        "3596818853", "34744562",
        "613003975", "510851244",
        "714014285", "66187241",
        "478602036", "1192160640", "2487484738",
        "162211072", "2120747855",
        "2751228931", "874605702",
        "859980972", "2694715967", "1986102547",
        "1992087837", "3419386423",
        "2537760906", "2094727775",
        "3946462706", "4113347374",
        "275616732", "2572195078", "45599298",
        "3094990371", "2844393040", "2238464035",
        // Claude.app 20.10192.1 新增 forced=true 本地特性：458905586 (Fast Mode 本地会话持久化)
        "458905586",
      ]) {
        features[id] = forcedDesktopFeature(true);
      }
      features["3300773012"] = forcedDesktopFeature({
        scheduledTaskPostWakeDelayMs: 180000,
        scheduledTaskMacLateTimerWakeEnabled: true,
        scheduledTaskVmWaitMaxTicks: 10,
        scheduledTaskUnreachableMaxRetries: 8,
        scheduledTaskUnreachableRetryStaleMinutes: 240,
        scheduledTaskRetryServerErrors: true,
        scheduledTaskRetrySpanMinutes: 360,
      });
      features["1648655587"] = forcedDesktopFeature({ perTask: 1, global: 3 });
      // Cowork 本机能力增强（跟随 runtime.cowork）：
      // - 123929380：coworkKappa 与内置「本会话 token 去向」技能
      // - 245679952 / 286376943：技能建议与参数提示
      // - 1696890383：Cowork 本地记忆指引注入（CLAUDE_COWORK_MEMORY_GUIDELINES）
      // - 2940196192：官方 coworkArtifacts 本地产物列表与产物内推理
      // - 3444158716：Cowork 内联交互可视化（inline_visualizations / imagineSection，官方 19.9903.1 forced=true）
      // - 3377630395：允许 Cowork 挂载网络驱动器 / SMB 共享目录（官方 19.9903.1 forced=true）
      for (const id of ["123929380", "245679952", "286376943", "1696890383", "2940196192", "3444158716", "3377630395"]) {
        features[id] = forcedDesktopFeature(runtime.cowork);
      }
      // 并行子会话（sideSessions + 857846362 btwChildSessions/jollyOrigami，默认开，可按需关闭）。
      for (const id of ["2371478310", "134538538", "857846362"]) {
        features[id] = forcedDesktopFeature(runtime.sideSessions);
      }
    }
    // 后台模式的 macOS 版本上限（Claude 内置默认 26.x，系统更新就提示「暂不支持」）。
    // 强制开启时把上限抬到 99，新系统也放行。
    if (runtime.forceBackgroundMode) {
      features["1346958739"] = forcedDesktopFeature({ major: 99, minor: 9999 });
    }
    // Watch & Record（录屏示教）的麦克风口述通道（coworkCopperHeron）。
    if (watchRecordOn) {
      features["2661075028"] = forcedDesktopFeature(true);
    }
    // Quick Write（sableOtter）：任意应用光标语音听写与 AI 改写 HUD（不设 path:"server"，走本地代理 /v1/messages 直连路径）。
    // 客户端校验 model 正则 /^[a-z0-9.-]{1,64}$/，不合规则传兼容名由本地代理映射回当前上游默认模型。
    // （刻意不下发上游的 1366886390 hushedHeron：与 sableOtter 无关且在 Claude.app 18.35363.2 中其宿主句柄恒为 null 不生效）
    if (runtime.quickWrite) {
      const quickWriteModel = /^[a-z0-9.-]{1,64}$/.test(runtime.model)
        ? runtime.model
        : "claude-sonnet-4-6";
      features["982984741"] = forcedDesktopFeature({
        enabled: true,
        model: quickWriteModel,
        max_tokens: 4096,
      });
    }
    // 内置 iOS 模拟器（Claude iOS Sim.app）与 Android 模拟器（emulator-grpc-worker）控制 MCP。
    if (runtime.simulator) {
      for (const id of [
        "3577536076", // iOS Simulator (kR)
        "1403324732", // Android Emulator (AR)
        "3608536666", // iOS Simulator logs
        "2852146080", // iOS Simulator auto-restart
        "1110694084", // Simulator clipboard
        "2784298314", // Android Emulator logs
        "596004596",  // Simulator screenshot editor
        "705531665",  // Simulator screenshot flight
        "1304447983", // iOS Simulator forcedFor group (19.9903.0；3892734450 / 1328180239 / 3322959098 已于 19.56994.1 下线)
        "2088149064", // iOS Simulator inspector (19.9903.1)
        "3824145208", // Android Emulator inspector (19.9903.1)
        "2476640756", // iOS Simulator previews (19.9903.1)
        "2948282628", // Android Emulator previews (19.9903.1)
        "1566248881", // Android Emulator gRPC (19.9903.1)
      ]) {
        features[id] = forcedDesktopFeature(true);
      }
      // iOS Simulator 构建缓存模式（19.9903.1：支持 "packages" | "all"）
      features["596112014"] = forcedDesktopFeature("packages");
    }
    // ArtifactApps：将原生 Frame Artifact 安装为独立 macOS .app（1=安装、2=权限、3=完整访问）。
    if (runtime.artifactApps) {
      for (const id of ["2701212339", "3983690295", "3574866070"]) {
        features[id] = forcedDesktopFeature(true);
      }
    }
    // 开启手机遥控时同时放开桌面端 Remote Control (rc-serve / rcAutoEnable) 与 Cowork Dispatch 开关：
    // 1183214304=isServeGateOn, 3764441751=isAcceptGateOn, 592261068=cardFolderPickerOn,
    // 30891128=unattended serving（133902057 已于 20.10192.1 下线）,
    // 2392971184=rcAutoEnable main gate, 2229805612=auto-enable default, 976614668=user reconnect,
    // 2216414644=Cowork Dispatch mobile channel（939257113 已于 19.56994.1 下线）。
    if (REMOTE_CONTROL_ENABLED) {
      for (const id of [
        "1183214304",
        "3764441751",
        "592261068",
        "30891128",
        "2392971184",
        "2229805612",
        "976614668",
        "2216414644",
      ]) {
        features[id] = {
          value: true, on: true, off: false, source: "force",
          experiment: null, experimentResult: null,
        };
      }
      // 1410651677 = rc-serve 运行时配置：默认随账号开启服务、允许无文件夹模式、启用 watch SSE 与 work secret 附着。
      features["1410651677"] = {
        value: {
          defaultServeOn: true,
          defaultFollowsAutoRc: true,
          offerNoFolder: true,
          watchSessions: true,
          attachWithWorkSecret: true,
          resumeStoppedSessions: true,
        },
        on: true, off: false, source: "force",
        experiment: null, experimentResult: null,
      };
    }
    return json(res, { features });
  }

  // 账户页会直接读取 reasons.length；本地后端不开放账号删除。
  if (method === "GET" && p === "/api/account/deletion-allowed") {
    return json(res, { deletable: false, reasons: [], display_message: null });
  }
  // Claude Desktop 删除 Cowork / Code 会话时会向 session_deletions 上报 request_id，
  // 校验响应 JSON 必须回显同 request_id 才确认 ack，否则每 60 秒无限重试。
  if (method === "POST" && /^\/api\/account\/(?:cowork|claude_code_desktop)\/session_deletions$/.test(p)) {
    return readBody(req, (raw) => {
      const body = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      return json(res, { request_id: requestId, status: "acknowledged" });
    });
  }
  // 持久化横幅/新功能提示关闭状态与曝光计数（避免重启后重复弹出「浏览器工具可用」等提示）。
  if (method === "GET" && p === "/api/banners") {
    return json(res, LOCAL_SETTINGS.banners || {});
  }
  const bannerAction = p.match(/^\/api\/banners\/([^/]+)\/(dismiss|views\/increment)$/);
  if (bannerAction && method === "POST") {
    let bannerId = "";
    try { bannerId = decodeURIComponent(bannerAction[1]); } catch {}
    if (!bannerId || bannerId.length > 200 || ["__proto__", "constructor", "prototype"].includes(bannerId)) {
      return json(res, { error: "Invalid banner id" }, 400);
    }
    const banners = LOCAL_SETTINGS.banners && typeof LOCAL_SETTINGS.banners === "object"
      ? { ...LOCAL_SETTINGS.banners }
      : {};
    const prev = Object.hasOwn(banners, bannerId) && banners[bannerId] && typeof banners[bannerId] === "object"
      ? banners[bannerId]
      : {};
    const nextEntry = bannerAction[2] === "dismiss"
      ? { ...prev, dismissed_at: now() }
      : { ...prev, views: (Number.isFinite(Number(prev.views)) ? Number(prev.views) : 0) + 1 };
    banners[bannerId] = nextEntry;
    const keys = Object.keys(banners);
    if (keys.length > 512) {
      for (const stale of keys.slice(0, keys.length - 512)) delete banners[stale];
    }
    LOCAL_SETTINGS.banners = banners;
    stateStore.flush();
    return json(res, nextEntry);
  }
  const flagDismiss = p.match(/^\/api\/organizations\/[^/]+\/flags\/([^/]+)\/dismiss$/);
  if (flagDismiss && method === "POST") {
    let flagType = "";
    try { flagType = decodeURIComponent(flagDismiss[1]); } catch {}
    if (!flagType || flagType.length > 200 || ["__proto__", "constructor", "prototype"].includes(flagType)) {
      return json(res, { error: "Invalid flag type" }, 400);
    }
    const dismissedAt = now();
    LOCAL_SETTINGS.dismissedFlags = {
      ...(LOCAL_SETTINGS.dismissedFlags || {}),
      [flagType]: dismissedAt,
    };
    resolvedBootstrapCache = undefined;
    stateStore.flush();
    return json(res, { dismissed: true, flag_type: flagType, dismissed_at: dismissedAt });
  }
  if (method === "GET" && p === "/api/auth/trusted_devices") {
    return json(res, { devices: [] });
  }
  if (method === "GET" && p === "/api/auth/mfa") {
    return json(res, { mfa_enrolled: false, methods: [] });
  }
  if (method === "GET" && p === "/api/auth/sessions/list-active") {
    return json(res, { data: [], pagination: { has_more: false, total: 0 } });
  }
  if (method === "GET" && /^\/api\/stripe\/[^/]+\/invoices$/.test(p)) {
    return json(res, { invoices: [], next_page: null });
  }
  // /user_artifacts 是旧版 Chat Snippet Artifacts 端点（要求每行含 string 类型的 preview、artifact_identifier、
  // chat_conversation_uuid）；本地 Typed Frame Artifacts 已由 /api/frame/artifacts 提供（via: "mention"）。
  // 若把 Typed Frame 行塞进 /user_artifacts，上传文件选择器（c3a79b8bc / c451aa4bc）会按 via: "file" 渲染预览并调用
  // r.preview.replace(...)，因 preview 为 undefined 直接触发白屏崩溃（TypeError -> Fatal Error Boundary）。
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/user_artifacts$/.test(p)) {
    return json(res, { artifacts: [] });
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/user_artifacts\/count$/.test(p)) {
    return json(res, { count: 0 });
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/published_artifacts$/.test(p)) {
    return json(res, []);
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/shares$/.test(p)) {
    return json(res, []);
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/code_artifacts$/.test(p)) {
    const q = url.searchParams;
    const typeFilter = (q.get("type") || "").trim().toLowerCase();
    const limit = Math.min(Math.max(Number(q.get("limit")) || 100, 1), 500);
    let rows = artifactService.artifacts.listArtifacts();
    if (typeFilter) {
      rows = rows.filter(
        (row) =>
          String(row.type_slug || "").toLowerCase() === typeFilter ||
          String(row.type_title || "").toLowerCase() === typeFilter,
      );
    }
    return json(res, {
      data: rows.slice(0, limit).map((row) => ({
        id: `cart_${row.id}`,
        slug: row.id,
        name: row.title,
        type: { slug: row.type_slug, title: row.type_title },
        owner: { account_uuid: ACCOUNT.uuid, email_address: ACCOUNT.email },
        read_mode: "org",
        updated_at: row.updated_at,
      })),
      next_page: null,
    });
  }
  const deleteCodeArtifact = p.match(/^\/api\/organizations\/[^/]+\/code_artifacts\/([^/]+)$/);
  if (method === "DELETE" && deleteCodeArtifact) {
    let rawId = "";
    try { rawId = decodeURIComponent(deleteCodeArtifact[1]).replace(/^cart_/i, ""); } catch {
      return json(res, { error: { type: "invalid_request_error" } }, 400);
    }
    const existing = artifactService.artifacts.listArtifacts().find((row) => row.id.toLowerCase() === rawId.toLowerCase());
    if (!existing) return json(res, { error: { type: "not_found_error" } }, 404);
    artifactService.artifacts.deleteArtifact(existing.id);
    return json(res, { ok: true });
  }
  // /api/frame/frames[/external] 已由 mockApi 开头的 artifactService.handleFrameApi 处理。
  const notifications = p.match(/^\/api\/organizations\/([^/]+)\/notification\/preferences$/);
  if (notifications && (method === "GET" || method === "PATCH")) {
    const org = notifications[1];
    const state = NOTIFICATION_SETTINGS.get(org) ?? {
      preferences: { feature_preference: {} },
      effective_preferences: {},
      push_reachability: {
        has_active_channel: false, platforms: [], most_recent_token_refresh: null,
      },
    };
    NOTIFICATION_SETTINGS.set(org, state);
    if (method === "GET") return json(res, state);
    return readBody(req, (body) => {
      let patch;
      try { patch = JSON.parse(body.toString("utf8"))?.preferences?.feature_preference; } catch {}
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return json(res, { error: "Invalid notification preferences" }, 400);
      }
      // 按功能和渠道合并，保留未修改项以及显式关闭的 false。
      for (const [feature, channels] of Object.entries(patch)) {
        if (!channels || typeof channels !== "object" || Array.isArray(channels)) continue;
        for (const channel of ["push", "email"]) {
          const key = `enable_${channel}`;
          if (typeof channels[key] !== "boolean") continue;
          const previous = Object.hasOwn(state.preferences.feature_preference, feature)
            ? state.preferences.feature_preference[feature] : {};
          const effective = Object.hasOwn(state.effective_preferences, feature)
            ? state.effective_preferences[feature] : {};
          state.preferences.feature_preference = {
            ...state.preferences.feature_preference, [feature]: { ...previous, [key]: channels[key] },
          };
          state.effective_preferences = {
            ...state.effective_preferences,
            [feature]: { ...effective, [key]: channels[key], [`${channel}_source`]: "explicit" },
          };
        }
      }
      stateStore.changed();
      return json(res, state);
    });
  }

  // 插件安装状态核对：客户端要求 `checked` 数组；通用 library 分页结构会触发加载错误。
  // 空数组表示都还在，桌面端不会删本地已装的插件。
  if (method === "POST" && /^\/api\/organizations\/[^/]+\/library\/plugins\/installed_check$/.test(p)) {
    return json(res, { checked: [] });
  }
  if (pluginApi(req, res, url, p)) return;
  if (connectorApi(req, res, url, p)) return;
  if (projectApi.handle(req, res, url, p)) return;
  if (localCodeApi(req, res, url, p)) return;

  // 分页/列表类接口：客户端会 flatMap 取 .items/.data，回 {} 会出 [undefined] 元素
  // → render 时 TypeError 进 fatal boundary（0NV6PUA 崩溃页的来源）
  // 列表页校验（shared-l-p-m-w-0 rG）：{data:[...], pagination:{has_more:boolean}} 必须成立
  const pageShape = {
    items: [], data: [], next_cursor: null, has_more: false, facets: null,
    pagination: { has_more: false, next_cursor: null, cursor: null },
  };
  if (method === "GET" && /\/marketplaces\/(?:ghe|gitlab)-hostnames$/.test(p)) {
    return json(res, { hostnames: [] });
  }
  if (method === "GET" && /\/plugins\/account-list-plugins$/.test(p)) {
    return json(res, { plugins: [], has_more: false });
  }
  if (/\/library(\/|$)/.test(p)) return json(res, pageShape);
  // Code 会话列表（/v1/code/sessions）：支持按 chat_project_id 过滤（兼容 uuid 与 chan_<32hex>）。
  if (/^\/v1\/code\/sessions$/.test(p) && method === "GET" && url.searchParams.get("chat_project_id")) {
    const rawProjectId = url.searchParams.get("chat_project_id");
    const projectId = resolveProjectByKey(PROJECTS, rawProjectId)?.uuid ?? rawProjectId;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 30, 1), 100);
    const cursor = Math.max(Number(url.searchParams.get("cursor")) || 0, 0);
    const rows = [...CONV_STATE.values()]
      .filter((c) => c.project_uuid === projectId)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    const page = rows.slice(cursor, cursor + limit).map((c) => ({
      id: c.uuid,
      uuid: c.uuid,
      session_id: c.uuid,
      name: c.name || "New task",
      title: c.name || "New task",
      chat_project_id: c.project_uuid ?? null,
      project_uuid: c.project_uuid ?? null,
      session_status: c.turns?.some((t) => !t.complete) ? "running" : "idle",
      status: c.turns?.some((t) => !t.complete) ? "running" : "idle",
      lifecycle_status: c.turns?.some((t) => !t.complete) ? "running" : "idle",
      created_at: c.created_at,
      updated_at: c.updated_at,
      model: c.model || runtime.model,
    }));
    return json(res, {
      sessions: page,
      data: page,
      items: page,
      next_cursor: cursor + limit < rows.length ? String(cursor + limit) : null,
      has_more: cursor + limit < rows.length,
    });
  }
  if (codeProjects.handleRequest(req, res, url, p)) return;
  if (remoteBridge?.handleBridgeApi(req, res, url, "https://api.anthropic.com")) return;
  // 兜底其他 /v1/* EventSource，避免误回 application/json 中断桌面端连接。
  const wantsSse = req.headers.accept?.includes("text/event-stream");
  if (wantsSse && /^\/v1\//.test(p)) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`event: keep_alive\ndata: {}\n\n`);
    const ka = setInterval(() => {
      if (res.writableEnded || res.destroyed) return clearInterval(ka);
      res.write(`event: keep_alive\ndata: {}\n\n`);
    }, 25000);
    ka.unref?.();
    res.on("close", () => clearInterval(ka));
    return;
  }
  // 隐私同意（非 /api 前缀，含「在记忆中包含敏感话题」开关持久化）
  if (p === "/v1/privacy-consents/check" && method === "POST") {
    return readBody(req, (raw) => {
      const body = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const type = typeof body.consent_type === "string" ? body.consent_type : "";
      const decision = type ? LOCAL_SETTINGS.privacyConsents?.[type] ?? "CONSENT_DECISION_OPT_OUT" : "CONSENT_DECISION_OPT_OUT";
      return json(res, { consent_type: type, consent_decision: decision, disabled_by_org_admin: false });
    });
  }
  if (p === "/v1/privacy-consents" && (method === "PUT" || method === "POST")) {
    return readBody(req, (raw) => {
      const body = sanitizeJsonValue(decodeJsonBody(req, raw)) || {};
      const type = typeof body.consent_type === "string" ? body.consent_type : "";
      const decision = body.consent_decision === "CONSENT_DECISION_OPT_IN" ? "CONSENT_DECISION_OPT_IN" : "CONSENT_DECISION_OPT_OUT";
      if (type) {
        LOCAL_SETTINGS.privacyConsents = { ...(LOCAL_SETTINGS.privacyConsents || {}), [type]: decision };
        stateStore.flush();
      }
      return json(res, { consent_type: type, consent_decision: decision, disabled_by_org_admin: false });
    });
  }
  if (p.startsWith("/v1/privacy-consents")) {
    return json(res, { consents: LOCAL_SETTINGS.privacyConsents || {}, data: [], prefix: "cookies." });
  }
  // 代码会话/环境（epitaxy 路由）：(n ?? Ra).filter 要求字段为数组
  if (/^\/v1\//.test(p)) {
    return json(res, {
      sessions: [], triggers: [], environments: [], data: [], items: [],
      next_cursor: null, has_more: false,
    });
  }
  if (/\/marketplaces\//.test(p)) {
    return json(res, { ...pageShape, marketplaces: [] });
  }
  // /api/frame/* 已由 artifactService.handleFrameApi 处理；这里只兜未被其覆盖的子路径。
  // 缺失的文件缩略图必须返回 404（不能落到 200 JSON pageShape，否则 <img> 解码报错）。
  if (method === "GET" && p.startsWith("/api/frame/filethumb/")) {
    return json(res, { error: { type: "not_found_error" } }, 404);
  }
  if (method === "GET" && p === "/api/frame/types/defaults") return json(res, { ...pageShape, defaults: [] });
  if (method === "GET" && p === "/api/frame/gallery") return json(res, { ...pageShape, artifacts: [], frames: [] });
  if (p.startsWith("/api/frame/")) return json(res, pageShape);
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/plugins\/registry$/.test(p)) return json(res, { data: [] });
  // 客户端按 plugin id 读取元数据字典，每个值都必须是对象。
  if (p.endsWith("/cowork_plugin_metadata")) return json(res, {});
  // Cowork 安全标记批查：必须在末尾 `/feature|flags|eligib/` 兜底前拦截，避免返回 BOOTSTRAP.feature_flags。
  if (method === "POST" && /^\/api\/organizations\/[^/]+\/cowork\/safety_flags\/batch$/.test(p)) {
    return json(res, { flags_by_message_id: {} });
  }
  // Cowork 远端会话/定时任务列表兜底：返回合法空数组结构，避免落到裸 {}。
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/cowork\/sessions$/.test(p)) {
    return json(res, { sessions: [], data: [], items: [], has_more: false, next_cursor: null });
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/cowork\/scheduled_tasks$/.test(p)) {
    return json(res, { triggers: [], tasks: [], data: [], items: [], has_more: false, next_cursor: null });
  }
  // Cowork 网页抓取：原生接口返回 { url, destination_url, title, content_type, text, links }，
  // 落到裸 {} 会触发前端 `TypeError: x.links is not iterable`。
  if (method === "POST" && /^\/api\/organizations\/[^/]+\/cowork\/web_fetch$/.test(p)) {
    return handleCoworkWebFetch(req, res);
  }

  // Code 模式设备注册：POST 提交 enclave 公钥注册设备行，GET 要看到 {id, k} 行，PATCH/PUT 更新设备元数据；
  // 空 {} 会触发 device_register_miss(no_row_pk) → "Couldn't verify your sign-in"
  const remoteDeviceMatch = p.match(/\/cowork\/remote_devices(?:\/([^/]+))?$/);
  if (remoteDeviceMatch) {
    const deviceId = remoteDeviceMatch[1] || null;
    if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
      return readBody(req, (raw) => {
        try {
          const d = sanitizeJsonValue(JSON.parse(raw.toString("utf8"))) || {};
          const prev = DEVICE_ROW && (!deviceId || DEVICE_ROW.id === deviceId) ? DEVICE_ROW : {};
          DEVICE_ROW = {
            ...prev,
            id: deviceId || prev.id || crypto.randomUUID(),
            ...d,
            k: d.k ?? d.public_key ?? d.enclave_public_key ?? d.key ?? d.device_key ?? prev.k,
          };
        } catch {
          DEVICE_ROW ??= { id: deviceId || crypto.randomUUID() };
        }
        return json(res, DEVICE_ROW);
      });
    }
    if (deviceId) {
      if (req.method === "DELETE") {
        if (DEVICE_ROW?.id === deviceId) DEVICE_ROW = null;
        return json(res, { ok: true, id: deviceId });
      }
      return DEVICE_ROW && DEVICE_ROW.id === deviceId
        ? json(res, DEVICE_ROW)
        : json(res, { error: "not_found" }, 404);
    }
    return json(res, {
      devices: DEVICE_ROW ? [DEVICE_ROW] : [],
      rows: DEVICE_ROW ? [DEVICE_ROW] : [],
      items: DEVICE_ROW ? [DEVICE_ROW] : [],
      data: DEVICE_ROW ? [DEVICE_ROW] : [],
    });
  }

  // /upgrade 页：缺这些会 TypeError 进 fatal boundary（toLowerCase of undefined）
  if (/\/subscription_details$/.test(p)) {
    return json(res, {
      plan: { code: `claude_${plan.plan}`, name: plan.label, tier: plan.plan },
      status: "active", billing_type: "stripe_subscription",
      interval: "month", amount: 10000, currency: "usd",
      next_payment_date: null, cancel_at_period_end: false, seats: 1,
    });
  }
  if (p.includes("/api/billing/")) {
    return json(res, {
      plans: [],
      prices: [],
      items: [],
      currency: "usd",
      country: "US",
      price: 0,
      pricePerSeat: 0,
      taxAmount: null,
      taxDisplay: { show_included: false, tax_label: null },
      available_plans: [],
    });
  }
  if (/eligible$/.test(p)) return json(res, { eligible: false });

  // 当前用户访问权限（app 用它判断能否进入主界面 + 套餐判定）
  if (/\/api\/bootstrap\/[^/]+\/current_user_access$/.test(p)) {
    const base = resolvedBootstrap().current_user_access ?? normalizeCurrentUserAccess(localUserAccess(), runtime);
    return jsonWithActiveOrg(res, {
      ...applyArtifactAccess(base),
      has_access: true,
      can_access: true,
      status: "allowed",
      is_eligible: true,
      reason: null,
      plan: plan.plan,
      plan_type: plan.plan,
      subscription_plan: plan.plan,
      billing_type: "stripe_subscription",
      rate_limit_tier: plan.rateLimitTier,
      analytics_subscription_plan: plan.analytics,
      organization: ORG,
      organization_uuid: ORG.uuid,
      account: localAccount(ACCOUNT),
      memberships: [localMembership()],
      workspace_memberships: [localMembership()],
      membership: localMembership(),
      is_member: true,
      member: true,
      joined: true,
      activeOrganization: ORG,
      resolved_org_uuid: ORG.uuid,
      feature_flags: BOOTSTRAP.feature_flags,
    });
  }

  if (p === "/api/bootstrap") {
    return sendResolvedBootstrap(req, res);
  }
  if (method === "GET" && /^\/api\/bootstrap\/[^/]+\/system_prompts$/.test(p)) {
    return json(res, resolvedBootstrap().system_prompts ?? {});
  }
  if (/^\/api\/bootstrap\/[^/]+\/app_start$/.test(p)) {
    return sendResolvedBootstrap(req, res);
  }
  if (/^\/api\/bootstrap\/[^/]+\/cowork_sysprompt_map$/.test(p)) {
    return json(res, {});
  }
  if (p === "/api/organizations") {
    const org = effectiveOrg();
    return jsonWithActiveOrg(res, { organizations: [org], data: [org], items: [org] });
  }
  // 登录后组织选择页的数据源；item 的 uuid 要放在客户端读的位置（否则 join 打成 /undefined/join）
  if (p === "/api/organizations/discoverable") {
    // 已经加入的 Local 组织不能出现在 discoverable 列表，否则官方桌面端会
    // 在主界面显示“加入您的团队”横幅。显式 join 路由仍保留给旧 onboarding
    // 流程重试，但正常登录态应视为没有可加入的组织。
    return jsonWithActiveOrg(res, { organizations: [], data: [], items: [] });
  }
  // Join 组织确认
  if (/^\/api\/organizations\/[^/]+\/(join|memberships?)$/.test(p) && method !== "GET") {
    const org = effectiveOrg();
    return jsonWithActiveOrg(res, {
      ok: true,
      organization: org,
      organization_uuid: ORG.uuid,
      membership: localMembership(),
      memberships: [localMembership()],
      joined: true,
      is_member: true,
    });
  }
  // Cowork / Code Execution 出站域名白名单（Desktop 主进程用于生成沙箱网络允许列表）。
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/code_execution\/egress_hosts$/.test(p)) {
    return json(res, { allowed_hosts: effectiveCodeExecutionEgressHosts() });
  }
  // 组织详情不能带 Set-Cookie：Desktop 主进程监听 lastActiveOrg cookie，一变就重查插件白名单，
  // 而白名单检查正是请求这个接口——每次响应都重写 cookie 会形成死循环，主进程卡死、窗口点不动。
  // 活动组织的 cookie 由 bootstrap / account 等入口设置一次就够了。
  if (/^\/api\/organizations\/[^/]+$/.test(p)) {
    if (method === "GET") return json(res, effectiveOrg());
    if (method === "PUT" || method === "PATCH") {
      return readBody(req, (raw) => {
        const parsed = decodeStrictJsonBody(req, raw);
        const rawBody = parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
          ? sanitizeJsonValue(parsed.value)
          : null;
        if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
          if (rawBody.cowork_settings && typeof rawBody.cowork_settings === "object" && !Array.isArray(rawBody.cowork_settings)) {
            LOCAL_SETTINGS.coworkSettings = mergeSettingsPatch(LOCAL_SETTINGS.coworkSettings || {}, rawBody.cowork_settings);
          }
          // 仅把嵌套 settings 或显式白名单的出站字段同步进账号设置，绝不把 name/uuid 等组织元字段写入 accountSettings。
          if (rawBody.settings && typeof rawBody.settings === "object" && !Array.isArray(rawBody.settings)) {
            LOCAL_SETTINGS.accountSettings = mergeSettingsPatch(LOCAL_SETTINGS.accountSettings || {}, rawBody.settings);
          } else {
            const egressPatch = {};
            for (const key of EGRESS_SETTING_KEYS) {
              if (Object.hasOwn(rawBody, key)) egressPatch[key] = rawBody[key];
            }
            if (Object.keys(egressPatch).length) {
              LOCAL_SETTINGS.accountSettings = mergeSettingsPatch(LOCAL_SETTINGS.accountSettings || {}, egressPatch);
            }
          }
          const orgPatch = { ...rawBody };
          delete orgPatch.uuid;
          delete orgPatch.id;
          delete orgPatch.cowork_settings;
          for (const key of EGRESS_SETTING_KEYS) delete orgPatch[key];
          if (orgPatch.settings && typeof orgPatch.settings === "object" && !Array.isArray(orgPatch.settings)) {
            const cleanOrgSettings = { ...orgPatch.settings };
            for (const key of EGRESS_SETTING_KEYS) delete cleanOrgSettings[key];
            orgPatch.settings = cleanOrgSettings;
          }
          if (Object.keys(orgPatch).length) {
            LOCAL_SETTINGS.orgSettings = mergeSettingsPatch(LOCAL_SETTINGS.orgSettings || {}, orgPatch);
          }
          resolvedBootstrapCache = undefined;
          stateStore.flush();
        }
        return json(res, effectiveOrg());
      });
    }
    return json(res, effectiveOrg());
  }
  if (/\/dust\/generate_session_title$/.test(p) && method === "POST") {
    return readBody(req, (raw) => {
      const body = decodeJsonBody(req, raw);
      const firstMsg = body.first_session_message ?? body.message ?? body.prompt ?? "";
      generateSessionTitle(firstMsg, body.model, "New task", (title) => json(res, { title }));
    });
  }
  if (/\/dust\/generate_title_and_branch$/.test(p) && method === "POST") {
    return readBody(req, (raw) => {
      const body = decodeJsonBody(req, raw);
      const firstMsg = body.first_session_message ?? body.message ?? body.prompt ?? "";
      generateSessionTitle(firstMsg, body.model, "New session", (title) => {
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
        json(res, { title, branch_name: slug ? `claude/${slug}` : undefined });
      });
    });
  }
  if (/\/chat_conversations$/.test(p)) {
    if (method === "GET") return json(res, [...CONV_STATE.values()].map(convToRest));
    if (method === "POST") {
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const requestedId = typeof body.uuid === "string" && /^[0-9a-f-]{36}$/i.test(body.uuid)
          ? body.uuid
          : crypto.randomUUID();
        const conv = ensureConv(requestedId);
        const targetProjectId = typeof body.project_uuid === "string" && body.project_uuid
          ? body.project_uuid
          : (typeof body.chat_project_id === "string" ? body.chat_project_id : "");
        const targetProject = resolveProjectByKey(PROJECTS, targetProjectId);
        if (targetProject) {
          conv.project_uuid = targetProject.uuid;
          stateStore.flush();
        }
        if (typeof body.name === "string" && body.name.trim()) {
          conv.name = body.name.trim().slice(0, 200);
          conv.updated_at = now();
          stateStore.flush();
        }
        return json(res, convToRest(conv), 201);
      });
    }
  }
  const convTitleMatch = p.match(/\/chat_conversations\/([0-9a-f-]{36})\/title$/);
  if (convTitleMatch && method === "POST") {
    return readBody(req, (raw) => {
      const body = decodeJsonBody(req, raw);
      const conv = ensureConv(convTitleMatch[1]);
      const firstHuman = conv.chat_messages.find((m) => m.sender === "human")?.text || "";
      const source = typeof body.message_content === "string" && body.message_content.trim()
        ? body.message_content
        : firstHuman;
      generateSessionTitle(source, conv.model, "New conversation", (title) => {
        if (title) {
          conv.name = title;
          conv.updated_at = now();
          stateStore.flush();
        }
        json(res, { title });
      }, convTitleMatch[1]);
    });
  }
  const convMatch = p.match(/\/chat_conversations\/([^/]+)$/);
  if (convMatch) {
    if (method === "PUT" || method === "PATCH") {
      return readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const conv = ensureConv(convMatch[1]);
        if (typeof body.name === "string") {
          conv.name = body.name.trim().slice(0, 200);
          conv.updated_at = now();
          stateStore.flush();
        }
        return json(res, convToRest(conv));
      });
    }
    if (method === "DELETE") {
      CONV_STATE.delete(convMatch[1]);
      projectApi.forgetConversation(convMatch[1]);
      stateStore.flush();
      res.writeHead(204, { "content-length": 0 });
      return res.end();
    }
    if (CONV_STATE.has(convMatch[1])) return json(res, convToRest(ensureConv(convMatch[1]), { messages: true }));
    return json(res, { error: "not found" }, 404);
  }
  if (/\/completion$/.test(p)) {
    return readBody(req, (rawBody) => {
      const body = decodeJsonBody(req, rawBody);
      const prompt = (typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : "")
        || firstUserText(body.messages)
        || firstUserText(body.message)
        || firstUserText(body.content)
        || "";
      const human = body.turn_message_uuids?.human_message_uuid || crypto.randomUUID();
      const asst = body.turn_message_uuids?.assistant_message_uuid || crypto.randomUUID();
      const convUuid = (p.match(/\/chat_conversations\/([0-9a-f-]{36})\/completion/) || [])[1];
      const conv = convUuid ? ensureConv(convUuid) : null;
      const model = gatewayModel(runtime, body.model || conv?.model || process.env.GATEWAY_MODEL);
      if (conv && conv.model !== model) {
        conv.model = model;
        stateStore.changed();
      }
      // 网页版不单独建会话：第一条消息的 create_conversation_params 里带着项目。
      const projectUuid = body.create_conversation_params?.project_uuid;
      const targetProject = resolveProjectByKey(PROJECTS, projectUuid);
      if (conv && !conv.project_uuid && targetProject) {
        conv.project_uuid = targetProject.uuid;
        stateStore.changed();
      }
      const uploadedRefs = [
        ...(Array.isArray(body.files) ? body.files : []),
        ...(Array.isArray(body.files_v2) ? body.files_v2 : []),
      ];
      const inlineAttachments = Array.isArray(body.attachments) ? body.attachments : [];
      const sendEv = (ev, obj) => {
        if (res.destroyed || res.writableEnded) return true;
        return res.write(`event: ${ev}\ndata: ${JSON.stringify(obj)}\n\n`);
      };
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      sendEv("message_start", {
        type: "message_start",
        message: { uuid: asst, parent_uuid: human, model: body.model || model, role: "assistant", content: [] },
      });
      let humanMsg = conv?.chat_messages.find((m) => m.uuid === human) || null;
      if (conv && !humanMsg) {
        humanMsg = pushMessage(conv, {
          uuid: human,
          sender: "human",
          text: prompt,
          parent: body.parent_message_uuid,
        });
        if ((!conv.name || conv.name === "New conversation") && prompt.trim()) {
          const compact = prompt.replace(/\s+/g, " ").trim();
          conv.name = compact.length > 30 ? `${compact.slice(0, 30)}…` : compact;
          stateStore.changed();
        }
      }
      if (humanMsg && (uploadedRefs.length || inlineAttachments.length)) {
        projectApi.rememberMessageAttachments(humanMsg, uploadedRefs, inlineAttachments, convUuid);
      }
      let acc = "";
      let settled = false;
      let blockIndex = -1;
      let currentBlockType = null;
      const closeBlock = () => {
        if (currentBlockType !== null) {
          sendEv("content_block_stop", { type: "content_block_stop", index: blockIndex });
          currentBlockType = null;
        }
      };
      const ensureBlock = (kind) => {
        if (currentBlockType === kind) return;
        closeBlock();
        blockIndex += 1;
        currentBlockType = kind;
        sendEv("content_block_start", {
          type: "content_block_start",
          index: blockIndex,
          content_block: kind === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
        });
      };
      // 上游出错时把原因写进回复里：只发 error 事件的话，Claude 只会显示「连接已中断」。
      const fail = (message) => {
        if (settled) return;
        settled = true;
        log(`completion failed${runtime.managed ? "" : `: ${message}`}`);
        const text = `${acc ? "\n\n" : ""}[网关错误：${message}]`;
        ensureBlock("text");
        sendEv("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text } });
        closeBlock();
        sendEv("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } });
        sendEv("message_stop", { type: "message_stop" });
        res.end();
      };
      const convProject = conv?.project_uuid ? PROJECTS.get(conv.project_uuid) : null;
      const allowMemory = !(convProject && convProject.memory_general_enabled === false);
      const requestedMax = Number(body.max_tokens);
      const maxTokens = Number.isSafeInteger(requestedMax) && requestedMax >= 256 && requestedMax <= 65536
        ? requestedMax
        : runtime.chatMaxTokens;
      const attachmentBudget = projectApi.createAttachmentBudget();
      const formatBlocks = (text, blocks) => {
        if (!blocks.length) return text;
        return [...blocks, ...(text ? [{ type: "text", text }] : [])];
      };
      const builtMessages = [];
      if (conv) {
        const all = conv.chat_messages;
        const selected = [];
        for (let i = 0; i < all.length; i += 1) {
          const msg = all[i];
          const isCurrent = msg.uuid === human || i === all.length - 1;
          if (msg.sender === "human") {
            if (isCurrent) {
              selected.push({ role: "user", msg, isCurrent: true });
              break;
            }
            // 跳过此前失败/取消后未配对助手回复的用户消息，避免发送连续两条 role:"user" 触发 Anthropic 400。
            const next = all[i + 1];
            if (!next || next.sender !== "assistant" || !next.text) continue;
            selected.push({ role: "user", msg, isCurrent: false });
          } else if (msg.sender === "assistant" && msg.text && selected.at(-1)?.role === "user") {
            selected.push({ role: "assistant", msg });
          }
        }
        // 从当前轮向前分配附件字节预算，避免旧轮大文件挤掉本轮刚上传的附件。
        const resolvedBlocks = new Map();
        for (let i = selected.length - 1; i >= 0; i -= 1) {
          const item = selected[i];
          if (item.role !== "user") continue;
          const blocks = projectApi.blocksForMessage(item.msg, convUuid, attachmentBudget);
          resolvedBlocks.set(i, item.isCurrent && !blocks.length
            ? projectApi.blocksForFiles(uploadedRefs, inlineAttachments, convUuid, attachmentBudget)
            : blocks);
        }
        for (let i = 0; i < selected.length; i += 1) {
          const item = selected[i];
          if (item.role === "user") {
            builtMessages.push({ role: "user", content: formatBlocks(item.msg.text, resolvedBlocks.get(i) || []) });
          } else {
            builtMessages.push({ role: "assistant", content: item.msg.text });
          }
        }
      }
      if (!builtMessages.length) {
        builtMessages.push({
          role: "user",
          content: formatBlocks(prompt, projectApi.blocksForFiles(uploadedRefs, inlineAttachments, convUuid, attachmentBudget)),
        });
      }
      const baseCompletionPayload = {
        model,
        max_tokens: maxTokens,
        stream: true,
        ...(body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)
          ? { thinking: body.thinking }
          : {}),
        messages: builtMessages,
      };
      const payload = JSON.stringify(withConversationCache(withMemoryContext(withProjectContext(
        baseCompletionPayload,
        projectApi.context(conv?.project_uuid),
      ), allowMemory ? memoryApi.promptContext() : "")));
      const target = gatewayTarget(runtime, "/v1/messages");
      let activeReq = null;
      const onClientAbort = () => {
        if (!settled) {
          settled = true;
          activeReq?.destroy();
        }
      };
      const cleanupClient = () => {
        req.off("aborted", onClientAbort);
        res.off("close", onClientAbort);
      };
      req.once("aborted", onClientAbort);
      res.once("close", onClientAbort);
      const sendAttempt = (attempt) => {
        const startedAt = Date.now();
        let gotResponse = false;
        const greq = gatewayRequest(
          target,
          {
            hostname: target.hostname,
            port: target.port || (target.protocol === "https:" ? 443 : 80),
            path: target.pathname + target.search,
            method: "POST",
            timeout: 300000,
            headers: {
              "content-type": "application/json",
              "x-api-key": runtime.key,
              authorization: `Bearer ${runtime.key}`,
              "anthropic-version": "2023-06-01",
              accept: "text/event-stream",
              ...opencodeSessionHeaders(target, () => convUuid),
            },
          },
          (gres) => {
            gotResponse = true;
            if (gres.statusCode < 200 || gres.statusCode >= 300) {
              const chunks = [];
              let size = 0;
              gres.on("data", (c) => { if (size < 65536) { chunks.push(c); size += c.length; } });
              gres.on("end", () => { cleanupClient(); fail(gatewayHttpError(gres.statusCode, Buffer.concat(chunks))); });
              gres.on("error", (e) => { cleanupClient(); fail(e.message); });
              return;
            }
            const writeWithBackpressure = (ev, obj) => {
              if (!sendEv(ev, obj) && !gres.destroyed) {
                gres.pause();
                res.once("drain", () => { if (!settled && !gres.destroyed) gres.resume(); });
              }
            };
            const parser = createGatewayStreamParser({
              thinking: (thinking) => {
                if (settled) return;
                ensureBlock("thinking");
                writeWithBackpressure("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIndex,
                  delta: { type: "thinking_delta", thinking },
                });
              },
              thinkingStop: () => {
                if (settled) return;
                if (currentBlockType === "thinking") closeBlock();
              },
              text: (text) => {
                if (settled) return;
                ensureBlock("text");
                acc += text;
                writeWithBackpressure("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIndex,
                  delta: { type: "text_delta", text },
                });
              },
              stop: () => {
                if (settled) return;
                settled = true;
                cleanupClient();
                if (conv && !conv.chat_messages.some((m) => m.uuid === asst)) {
                  pushMessage(conv, { uuid: asst, sender: "assistant", parent: human, text: acc, stop_reason: "end_turn" });
                  stateStore.flush();
                }
                if (allowMemory) {
                  memoryApi.scheduleAutoExtract({ conversationId: convUuid, prompt, reply: acc, model });
                }
                closeBlock();
                sendEv("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } });
                sendEv("message_stop", { type: "message_stop" });
                res.end();
              },
              error: (msg) => { cleanupClient(); fail(msg); },
            });
            gres.on("data", (chunk) => parser.write(chunk));
            gres.on("end", () => parser.end());
            gres.on("error", (e) => { cleanupClient(); fail(e.message); });
          },
        );
        activeReq = greq;
        greq.setTimeout(300_000, () => greq.destroy(new Error("上游超时：5 分钟没有响应")));
        greq.on("error", (e) => {
          if (greq !== activeReq) return;
          if (attempt === 0 && !gotResponse && !settled && isRetryableStaleSocketError(greq, e, startedAt)) {
            return sendAttempt(1);
          }
          cleanupClient();
          fail(e.message);
        });
        greq.end(payload);
      };
      sendAttempt(0);
    });
  }
  // 这两个接口 Claude 用 zod 校验：通用兜底的 {} 会报「Invalid BFF response format」，
  // Cowork 提交任务时直接中断（来自 PR #8 的排查）。
  if (method === "GET" && p === "/api/directory/servers") {
    return json(res, { servers: [], next_cursor: null });
  }
  // 插件目录页校验 {data:[...]}；通用 {} 会触发 RegistryFetchError: expected array。
  if (method === "GET" && (p === "/api/directory/plugins" || /^\/api\/organizations\/[^/]+\/directory\/plugins$/.test(p))) {
    return json(res, EMPTY_PLUGIN_DIRECTORY);
  }
  if (method === "GET" && /\/dxt\/(?:extensions|installable_extensions)$/.test(p)) {
    return json(res, { entries: [], total: 0 });
  }
  if (method === "GET" && /^\/api\/organizations\/[^/]+\/activation\/[^/]+\/tasks$/.test(p)) {
    return json(res, { tasks: [] });
  }
  if (/\/completion_status/.test(p)) {
    return json(res, { is_pending: false, is_error: false });
  }
  if (/\/(usage|rate_limits|limits)/.test(p)) {
    // windows 是前端由 limits 转换出的视图。本地网关没有 Anthropic 套餐额度。
    return json(res, {
      limits: [],
      five_hour: null,
      seven_day: null,
      seven_day_oauth_apps: null,
      seven_day_opus: null,
      seven_day_cowork: null,
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: "USD" },
      iguana_necktie: null,
    });
  }
  if (/\/feature|flags|eligib/.test(p)) {
    return json(res, BOOTSTRAP.feature_flags);
  }
  // 未知 API 兜底；有结构要求的接口必须在上方单独实现。
  return json(res, {});
}

// ── 上游转发（带缓存） ───────────────────────────────────────
function cachePathFor(keyStr) {
  return path.join(READ_CACHE, crypto.createHash("sha1").update(keyStr).digest("hex"));
}

function isHashedStaticAsset(req, url) {
  if (req.method !== "GET" || req.headers.range || url.search) return false;
  const prefix = url.hostname === "assets-proxy.anthropic.com" ? "/claude-ai/v2/assets/"
    : /^(?:www\.)?claude\.(?:ai|com)$/.test(url.hostname) ? "/assets/" : null;
  return prefix !== null && url.pathname.startsWith(prefix) &&
    /\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:m?js|css|wasm|woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico)$/.test(url.pathname);
}

function withoutHopByHop(headers) {
  const result = { ...headers };
  const connectionHeaders = String(result.connection || "").split(",").map((name) => name.trim().toLowerCase());
  for (const name of ["connection", "transfer-encoding", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade", ...connectionHeaders]) {
    delete result[name];
  }
  return result;
}

function bufferedResponseHeaders(headers, length) {
  const result = withoutHopByHop(headers);
  // Buffer 未解压，保留 content-encoding 并以实际传输字节数更新长度。
  result["content-length"] = length;
  return result;
}

/** 原样转发的响应头：上游给了长度就沿用（下载器靠它显示进度），分块传输由 Node 重新分块。 */
function streamedResponseHeaders(headers) {
  const result = withoutHopByHop(headers);
  if (headers["transfer-encoding"]) delete result["content-length"];
  return result;
}

function isDictationPatchedAsset(url) {
  return url.hostname.toLowerCase() === "assets-proxy.anthropic.com" && (
    url.pathname === "/claude-ai/v2/assets/v1/c342ae4ef-ROR3Yba4.js" ||
    startupAssets.some((asset) => asset.pathname === url.pathname)
  );
}

// 录制模板 a4ced7f85b 自带的旧版 shared-9-*.js 中，Cowork `@` 本地文件引用（local-files）存在两处断层：
// 1. MR.fetchOptions 只读首页草稿 store（Gr.getState().selectedFolders），打开已有会话或重启后为空数组导致列表恒空；
// 2. Chorus 统一首页（带 coworkComposerScope）里 nN 写死了 `if(a){_=null;break bb0}` 且未在草稿态回落到 `"local_session_new"`，
//    尽管 app.asar `getSession("local_session_new")` 与 `listFilesInFolderImpl` 原生已支持读取 `draftSessionFolders`。
// 此处按精确签名对旧版 shared-*.js 做幂等内存热修：统一通过官方 O(1) metadataOnly IPC
// `LocalAgentModeSessions.getSession(sid, { metadataOnly: true })` 获取真实挂载/草稿目录，并在 Chorus 统一首页
// 放开 local-files 提供者（同步更新 React Compiler 缓存依赖 `r||Boolean(a)`）；未来模板升级到已修复前端时自动跳过。
const COWORK_LOCAL_FILES_MARKER = Buffer.from('id:"local-files",fetchOptions:async ');
const COWORK_LOCAL_FILES_BUG_RE =
  /(id:"local-files",fetchOptions:async ([A-Za-z_$][\w$]*)=>\{let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\);if\(!\3\)return\[\];let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\);)(if\(\5\.length===0\)return\[\];)/g;
const COWORK_HOME_LOCAL_FILES_BUG_RE =
  /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),(\d+),([A-Za-z_$][\w$]*)\)\|\|([A-Za-z_$][\w$]*)\(\3,(\d+),([A-Za-z_$][\w$]*)\.considerEnabledForNonUI,([A-Za-z_$][\w$]*)\)\?([A-Za-z_$][\w$]*)\(\3,\7,([A-Za-z_$][\w$]*)\(\3,\4,\(\)=>\8\.considerEnabledForNonUI\?\9\|\|\(\5\?"local_session_new":null\):null,\5\),\8\.considerEnabledForNonUI,\9\):\3\[(\d+)\](,[^;]*?"local-files"[^;]*?;([A-Za-z_$][\w$]*):\{if\(!\8\.considerEnabledForNonUI\)\{([A-Za-z_$][\w$]*)=null;break \14\})if\(([A-Za-z_$][\w$]*)\)\{\15=null;break \14\}/g;

function isCoworkLocalFilesCandidate(url, headers) {
  return (
    MODE === "mock" &&
    runtime.cowork &&
    url.hostname.toLowerCase() === "assets-proxy.anthropic.com" &&
    /\/claude-ai\/v2\/assets\/v1\/shared-[^/]+\.js$/i.test(url.pathname) &&
    !headers?.["content-encoding"]
  );
}

function patchCoworkLocalFilesAsset(url, body, headers) {
  if (!Buffer.isBuffer(body) || !isCoworkLocalFilesCandidate(url, headers)) {
    return { body, patched: false };
  }
  if (!body.includes(COWORK_LOCAL_FILES_MARKER)) {
    return { body, patched: false };
  }
  let text = body.toString("utf8");
  let patched = false;
  if (!text.includes("LocalAgentModeSessions?.getSession")) {
    const matches = [...text.matchAll(COWORK_LOCAL_FILES_BUG_RE)];
    if (matches.length === 1) {
      text = text.replace(
        COWORK_LOCAL_FILES_BUG_RE,
        (_, prefix, _queryVar, sidVar, _getSid, dirsVar, _getDirs, emptyCheck) =>
          `${prefix}try{const __cm_s=await globalThis["claude.web"]?.LocalAgentModeSessions?.getSession?.(${sidVar},{metadataOnly:!0});if(Array.isArray(__cm_s?.userSelectedFolders))${dirsVar}=__cm_s.userSelectedFolders}catch{}${emptyCheck}`,
      );
      patched = true;
    }
  }
  const homeMatches = [...text.matchAll(COWORK_HOME_LOCAL_FILES_BUG_RE)];
  if (homeMatches.length === 1) {
    text = text.replace(
      COWORK_HOME_LOCAL_FILES_BUG_RE,
      (_, pVar, j1, cacheVar, slotA, isNewVar, j2, slotB, nonUiVar, sidVar, i2, z1, slotC, midPrefix, _lbl, _outVar, scopeVar) =>
        `${pVar}=${j1}(${cacheVar},${slotA},${isNewVar}||Boolean(${scopeVar}))||${j2}(${cacheVar},${slotB},${nonUiVar}.considerEnabledForNonUI,${sidVar})?${i2}(${cacheVar},${slotB},${z1}(${cacheVar},${slotA},()=>${nonUiVar}.considerEnabledForNonUI?${sidVar}||(${isNewVar}||Boolean(${scopeVar})?"local_session_new":null):null,${isNewVar}||Boolean(${scopeVar})),${nonUiVar}.considerEnabledForNonUI,${sidVar}):${cacheVar}[${slotC}]${midPrefix}`,
    );
    patched = true;
  }
  if (!patched) return { body, patched: false };
  return { body: Buffer.from(text, "utf8"), patched: true };
}

function applyPatchedStaticAssetHeaders(headers, url, coworkPatched) {
  if (coworkPatched) {
    delete headers.etag;
    delete headers["last-modified"];
    delete headers["use-as-dictionary"];
    headers["cache-control"] = "no-store";
  } else {
    headers["cache-control"] = staticAssetCacheControl(url);
  }
}

const STATIC_ASSET_LRU_MAX_BYTES = 64 * 1024 * 1024;
const STATIC_ASSET_LRU_MAX_ENTRIES = 300;
const STATIC_ASSET_LRU = new Map();
let staticAssetLruBytes = 0;

function readStaticAssetLru(key) {
  const hit = STATIC_ASSET_LRU.get(key);
  if (!hit) return null;
  STATIC_ASSET_LRU.delete(key);
  STATIC_ASSET_LRU.set(key, hit);
  return hit;
}

function writeStaticAssetLru(key, entry) {
  if (!entry?.body || entry.body.length > 8 * 1024 * 1024) return;
  const prev = STATIC_ASSET_LRU.get(key);
  if (prev) {
    staticAssetLruBytes -= prev.body.length;
    STATIC_ASSET_LRU.delete(key);
  }
  STATIC_ASSET_LRU.set(key, entry);
  staticAssetLruBytes += entry.body.length;
  while (STATIC_ASSET_LRU.size > STATIC_ASSET_LRU_MAX_ENTRIES || staticAssetLruBytes > STATIC_ASSET_LRU_MAX_BYTES) {
    const oldestKey = STATIC_ASSET_LRU.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = STATIC_ASSET_LRU.get(oldestKey);
    STATIC_ASSET_LRU.delete(oldestKey);
    if (oldest?.body) staticAssetLruBytes -= oldest.body.length;
  }
}

function staticAssetCacheControl(url) {
  return isDictationPatchedAsset(url) ? "no-store" : "public, max-age=31536000, immutable";
}

function serveCachedStaticAsset(req, res, url) {
  if (MODE === "passthrough" || !isHashedStaticAsset(req, url)) return false;
  const cacheKey = `${url.host}${url.pathname}${url.search}`;
  const dictationTarget = isDictationPatchedAsset(url);
  if (!dictationTarget) {
    const memHit = readStaticAssetLru(cacheKey);
    if (memHit) {
      res.writeHead(200, memHit.headers);
      res.end(memHit.body);
      return true;
    }
  }
  const cp = cachePathFor(cacheKey);
  try {
    const meta = JSON.parse(fs.readFileSync(`${cp}.json`, "utf8"));
    if (meta.status !== 200 || meta.url !== cacheKey ||
        typeof meta.headers?.["content-type"] !== "string" ||
        /\b(?:private|no-store)\b/i.test(String(meta.headers["cache-control"] || ""))) return false;
    const rawBody = fs.readFileSync(cp);
    const { body, patched: coworkPatched } = patchCoworkLocalFilesAsset(url, rawBody, meta.headers);
    const headers = bufferedResponseHeaders(meta.headers, body.length);
    delete headers["set-cookie"];
    applyPatchedStaticAssetHeaders(headers, url, coworkPatched);
    if (!dictationTarget) {
      writeStaticAssetLru(cacheKey, { headers, body });
    }
    res.writeHead(200, headers);
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
let cacheWriteSeq = 0;

function writeCacheEntryAtomic(cp, body, meta) {
  fs.mkdirSync(path.dirname(cp), { recursive: true });
  const suffix = `${process.pid}.${++cacheWriteSeq}.tmp`;
  const bodyTmp = `${cp}.${suffix}`;
  const metaTmp = `${cp}.json.${suffix}`;
  try {
    fs.writeFileSync(bodyTmp, body);
    fs.renameSync(bodyTmp, cp);
    fs.writeFileSync(metaTmp, JSON.stringify(meta));
    fs.renameSync(metaTmp, `${cp}.json`);
  } catch (err) {
    try { fs.unlinkSync(bodyTmp); } catch {}
    try { fs.unlinkSync(metaTmp); } catch {}
    throw err;
  }
}

function readBody(req, cb, maxBytes = MAX_REQUEST_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  let done = false;
  req.on("data", (c) => {
    if (done) return;
    total += c.length;
    if (total > maxBytes) {
      done = true;
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (done) return;
    done = true;
    cb(Buffer.concat(chunks));
  });
  req.on("error", () => {
    done = true;
  });
  req.on("aborted", () => {
    done = true;
  });
}

// Chat / 设置等请求体可能被客户端按 gzip/br/deflate 压缩；直接 JSON.parse 会得到 {}。
function decompressBody(req, raw) {
  const encoding = String(req.headers["content-encoding"] || "").toLowerCase().trim();
  if (!encoding) return { ok: true, bytes: raw };
  try {
    if (encoding === "gzip" || encoding === "x-gzip") {
      return { ok: true, bytes: zlib.gunzipSync(raw, { maxOutputLength: MAX_REQUEST_BODY_BYTES }) };
    }
    if (encoding === "br") {
      return { ok: true, bytes: zlib.brotliDecompressSync(raw, { maxOutputLength: MAX_REQUEST_BODY_BYTES }) };
    }
    if (encoding === "deflate") {
      return { ok: true, bytes: zlib.inflateSync(raw, { maxOutputLength: MAX_REQUEST_BODY_BYTES }) };
    }
  } catch {
    return { ok: false, bytes: raw };
  }
  return { ok: true, bytes: raw };
}

function decodeStrictJsonBody(req, raw) {
  const decompressed = decompressBody(req, raw);
  if (!decompressed.ok) return { ok: false, value: null };
  try {
    const text = decompressed.bytes.toString("utf8").trim();
    return text ? { ok: true, value: JSON.parse(text) } : { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
}

function decodeJsonBody(req, raw) {
  const decompressed = decompressBody(req, raw);
  const bytes = decompressed.ok ? decompressed.bytes : raw;
  try {
    return JSON.parse(bytes.toString("utf8") || "{}");
  } catch {
    return {};
  }
}

// 文档导航判定：GET + 无扩展名 + 显式要 HTML。/api|/v1|/edge-api 等接口路径在此前分支已返回。
function isDocNav(req, url) {
  return req.method === "GET" && !path.extname(url.pathname) &&
    String(req.headers.accept || "").includes("text/html");
}

// 缓存里的真 SPA 外壳：>=4KB 的 200 HTML；登出落地页/重定向桩体（143B 等）一律不算。
function readDocShell(host) {
  for (const key of [`${host}/epitaxy`, `${host}/login`, `${host}/new`, `${host}/`]) {
    const cp = cachePathFor(key);
    try {
      if (!fs.existsSync(cp) || !fs.existsSync(`${cp}.json`)) continue;
      const meta = JSON.parse(fs.readFileSync(`${cp}.json`, "utf8"));
      const body = fs.readFileSync(cp);
      if (meta.status === 200 && body.length >= 4096) return body;
    } catch { /* ignore corrupt entries */ }
  }
  return null;
}

// 文档导航的规范外壳兜底：优先回放缓存真壳；缺失时从上游抓一次 /epitaxy 写穿。
// 绝不回放登出落地页桩体——那会让 SPA 永远卡在骨架屏。
function serveDocShell(req, res, url) {
  const host = url.host || "claude.ai";
  const shell = readDocShell(host);
  if (shell) {
    const cached = addExtensions(shell);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(cached),
      "cache-control": "no-store",
    });
    return res.end(cached);
  }
  const base = UPSTREAM_MAP[host] || `https://${host}`;
  const target = new URL("/epitaxy", base);
  // 带上 Claude Desktop 自己的浏览器 UA：只写「Claude」会被 Cloudflare 当成机器人 403。
  const userAgent = String(req.headers["user-agent"] || "") || "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude Chrome Safari/537.36";
  const up = upstreamRequest(
    target,
    {
      hostname: target.hostname,
      port: target.port || 443,
      path: "/epitaxy",
      method: "GET",
      headers: { accept: "text/html", host, "user-agent": userAgent },
      timeout: 15000,
    },
    (r) => {
      const chunks = [];
      r.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502);
          res.end("upstream shell unavailable\n");
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => {
        if (res.headersSent || res.destroyed) return;
        const body = Buffer.concat(chunks);
        if (r.statusCode === 200 && body.length >= 4096) {
          const cp = cachePathFor(`${host}/epitaxy`);
          try {
            writeCacheEntryAtomic(cp, body, { status: 200, headers: { "content-type": "text/html" }, url: `${host}/epitaxy` });
          } catch {}
        }
        const page = r.statusCode === 200 && !r.headers["content-encoding"] ? addExtensions(body) : body;
        res.writeHead(r.statusCode || 502, {
          "content-type": "text/html; charset=utf-8",
          "content-length": page.length,
        });
        res.end(page);
      });
    },
  );
  up.on("timeout", () => up.destroy(new Error("timeout")));
  up.on("error", () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(502);
    res.end("upstream shell unavailable\n");
  });
  up.end();
}

function forwardGateway(req, res, requestPath, raw) {
  let body = raw;
  const requested = new URL(requestPath, "http://localhost");
  if (req.method === "POST" && requested.pathname === "/v1/messages") {
    let overrideModel = "";
    let nextRaw = raw;
    if (remoteBridge) {
      const cliSid = requestSessionId(req.headers, raw);
      overrideModel = remoteBridge.resolveModelOverride(cliSid);
      if (overrideModel) {
        try {
          const parsed = JSON.parse(raw.toString("utf8"));
          if (parsed && typeof parsed === "object") {
            const prevModel = parsed.model || "";
            const friendly = runtime.modelNames?.[overrideModel]?.name || overrideModel;
            parsed.model = overrideModel;
            if (parsed.system) {
              parsed.system = rewriteSystemModelHint(parsed.system, overrideModel, friendly);
            }
            nextRaw = Buffer.from(JSON.stringify(parsed));
            log(`remote model override (${cliSid || "single"}): ${prevModel} -> ${overrideModel} (${friendly})`);
          }
        } catch {}
      }
    }
    try { body = gatewayBody(overrideModel ? { ...runtime, model: overrideModel } : runtime, nextRaw); }
    catch { return json(res, { error: "Invalid model request" }, 400); }
  }
  const target = gatewayTarget(runtime, requestPath);
  const headers = {
    ...opencodeSessionHeaders(target, () => requestSessionId(req.headers, body)),
    ...req.headers, host: target.host, "content-length": body.length,
    "x-api-key": runtime.key, authorization: `Bearer ${runtime.key}`,
  };
  for (const key of ["proxy-connection", "accept-encoding", "connection", "cookie", "transfer-encoding"]) delete headers[key];
  const beta = gatewayBetaHeader(headers["anthropic-beta"], runtime.key);
  if (beta) headers["anthropic-beta"] = beta;
  else delete headers["anthropic-beta"];
  const reqOptions = {
    hostname: target.hostname, port: target.port || (target.protocol === "https:" ? 443 : 80),
    path: target.pathname + target.search, method: req.method, headers, timeout: 300000,
  };
  let activeUp = null;
  let clientClosed = false;
  const cleanupClientListeners = () => {
    req.off("aborted", onClientAbort);
    res.off("close", onResClose);
  };
  const onClientAbort = () => {
    clientClosed = true;
    activeUp?.destroy();
  };
  const onResClose = () => {
    if (!res.writableEnded) {
      clientClosed = true;
      activeUp?.destroy();
    }
  };
  req.once("aborted", onClientAbort);
  res.once("close", onResClose);

  const sendAttempt = (attempt) => {
    const startedAt = Date.now();
    let gotResponse = false;
    const up = gatewayRequest(target, reqOptions, (response) => {
      gotResponse = true;
      if (clientClosed || res.headersSent || res.destroyed) {
        cleanupClientListeners();
        response.resume();
        return;
      }
      res.socket?.setNoDelay?.(true);
      res.writeHead(response.statusCode, streamedResponseHeaders(response.headers));
      response.on("end", cleanupClientListeners);
      response.on("error", () => { cleanupClientListeners(); res.destroy(); });
      response.pipe(res);
    });
    activeUp = up;
    up.on("timeout", () => up.destroy(new Error("gateway timeout")));
    up.on("error", (err) => {
      if (up !== activeUp) return;
      if (attempt === 0 && !gotResponse && !clientClosed && !res.headersSent && isRetryableStaleSocketError(up, err, startedAt)) {
        log(`gateway stale keep-alive socket reset (${err.code}); retrying once`);
        return sendAttempt(1);
      }
      cleanupClientListeners();
      if (res.headersSent) return res.destroy();
      json(res, { type: "error", error: { type: "api_error", message: "Local gateway unavailable" } }, 502);
    });
    up.end(body);
  };
  sendAttempt(0);
}

const COWORK_WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const COWORK_WEB_FETCH_MAX_TEXT_CHARS = 200_000;
const COWORK_WEB_FETCH_MAX_LINKS = 100;
const COWORK_WEB_FETCH_MAX_REDIRECTS = 5;
const COWORK_WEB_FETCH_TIMEOUT_MS = 20_000;

function decodeHtmlEntitiesBasic(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function extractWebFetchPayload(originalUrl, finalUrl, contentType, rawBody) {
  const ct = String(contentType || "text/plain").split(";")[0].trim().toLowerCase();
  const isHtml = ct === "text/html" || ct === "application/xhtml+xml";
  const rawText = rawBody.toString("utf8");
  if (!isHtml) {
    return {
      url: originalUrl,
      destination_url: finalUrl,
      title: "",
      content_type: ct || "text/plain",
      text: rawText.slice(0, COWORK_WEB_FETCH_MAX_TEXT_CHARS),
      links: [],
    };
  }
  const titleMatch = rawText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntitiesBasic(titleMatch[1]).replace(/\s+/g, " ").trim().slice(0, 500) : "";
  const links = [];
  const seenLinks = new Set();
  const hrefRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = hrefRe.exec(rawText)) !== null && links.length < COWORK_WEB_FETCH_MAX_LINKS) {
    const rawHref = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!rawHref || /^(?:javascript|mailto|tel|data):/i.test(rawHref) || rawHref.startsWith("#")) continue;
    try {
      const resolved = new URL(rawHref, finalUrl);
      if ((resolved.protocol === "http:" || resolved.protocol === "https:") && !seenLinks.has(resolved.href)) {
        seenLinks.add(resolved.href);
        links.push(resolved.href);
      }
    } catch {}
  }
  const stripped = rawText
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|nav|main|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeHtmlEntitiesBasic(stripped)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, COWORK_WEB_FETCH_MAX_TEXT_CHARS);
  return {
    url: originalUrl,
    destination_url: finalUrl,
    title,
    content_type: ct,
    text,
    links,
  };
}

function handleCoworkWebFetch(req, res) {
  readBody(req, (raw) => {
    const body = decodeJsonBody(req, raw);
    const originalUrl = typeof body.url === "string" ? body.url.trim() : "";
    let startUrl;
    try {
      startUrl = new URL(originalUrl);
    } catch {
      return json(res, { type: "error", error: { type: "invalid_request_error", message: "Invalid URL" } }, 400);
    }
    if (startUrl.protocol !== "http:" && startUrl.protocol !== "https:") {
      return json(res, { type: "error", error: { type: "invalid_request_error", message: "Only http and https URLs are supported" } }, 400);
    }
    let settled = false;
    let activeUp = null;
    const finishError = (status, type, message) => {
      if (settled) return;
      settled = true;
      if (!res.headersSent && !res.destroyed) {
        json(res, { type: "error", error: { type, message } }, status);
      }
    };
    const onClose = () => {
      if (!settled) {
        settled = true;
        activeUp?.destroy();
      }
    };
    res.once("close", onClose);
    const userAgent = String(req.headers["user-agent"] || "") ||
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude Chrome Safari/537.36";

    const fetchHop = (currentUrl, redirectsLeft) => {
      if (settled) return;
      const mappedBase = UPSTREAM_MAP[currentUrl.host];
      if (!mappedBase && isLocalNetworkHost(currentUrl.hostname)) {
        return finishError(400, "invalid_request_error", "Local network URLs are not allowed");
      }
      const dialTarget = mappedBase
        ? new URL(currentUrl.pathname + currentUrl.search, mappedBase)
        : currentUrl;
      const reqOpts = {
        hostname: dialTarget.hostname,
        port: dialTarget.port || (dialTarget.protocol === "https:" ? 443 : 80),
        path: dialTarget.pathname + dialTarget.search,
        method: "GET",
        timeout: COWORK_WEB_FETCH_TIMEOUT_MS,
        headers: {
          host: currentUrl.host,
          "user-agent": userAgent,
          accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
          "accept-encoding": "gzip, deflate, br",
        },
      };
      const up = dialTarget.protocol === "https:"
        ? upstreamRequest(dialTarget, reqOpts, onResponse)
        : (UPSTREAM_PROXY && !mappedBase && !isLocalNetworkHost(dialTarget.hostname)
          ? http.request({
              host: UPSTREAM_PROXY.hostname,
              port: Number(UPSTREAM_PROXY.port || 80),
              method: "GET",
              path: dialTarget.href,
              timeout: COWORK_WEB_FETCH_TIMEOUT_MS,
              headers: { ...reqOpts.headers, ...upstreamProxyAuth() },
            }, onResponse)
          : http.request(reqOpts, onResponse));
      activeUp = up;
      up.on("timeout", () => up.destroy(new Error("web_fetch timeout")));
      up.on("error", (err) => finishError(502, "api_error", `Failed to fetch URL: ${err.message}`));
      up.end();

      function onResponse(upRes) {
        if (settled) { upRes.resume(); return; }
        const status = upRes.statusCode || 502;
        if ([301, 302, 303, 307, 308].includes(status) && upRes.headers.location && redirectsLeft > 0) {
          upRes.resume();
          let nextUrl;
          try {
            nextUrl = new URL(upRes.headers.location, currentUrl);
          } catch {
            return finishError(502, "api_error", "Invalid redirect target");
          }
          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            return finishError(400, "invalid_request_error", "Unsupported redirect protocol");
          }
          return fetchHop(nextUrl, redirectsLeft - 1);
        }
        if (status < 200 || status >= 300) {
          upRes.resume();
          return finishError(502, "api_error", `Upstream returned HTTP ${status}`);
        }
        const chunks = [];
        let total = 0;
        upRes.on("data", (chunk) => {
          if (total >= COWORK_WEB_FETCH_MAX_BYTES) return;
          const remaining = COWORK_WEB_FETCH_MAX_BYTES - total;
          chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          total += Math.min(chunk.length, remaining);
        });
        upRes.on("error", (err) => finishError(502, "api_error", err.message));
        upRes.on("end", () => {
          if (settled) return;
          settled = true;
          res.off("close", onClose);
          let bodyBuf = Buffer.concat(chunks);
          const enc = String(upRes.headers["content-encoding"] || "").toLowerCase().trim();
          try {
            if (enc === "gzip" || enc === "x-gzip") bodyBuf = zlib.gunzipSync(bodyBuf, { maxOutputLength: 4 * 1024 * 1024 });
            else if (enc === "br") bodyBuf = zlib.brotliDecompressSync(bodyBuf, { maxOutputLength: 4 * 1024 * 1024 });
            else if (enc === "deflate") bodyBuf = zlib.inflateSync(bodyBuf, { maxOutputLength: 4 * 1024 * 1024 });
          } catch {}
          const payload = extractWebFetchPayload(originalUrl, currentUrl.href, upRes.headers["content-type"], bodyBuf);
          if (!res.headersSent && !res.destroyed) json(res, payload);
        });
      }
    };
    fetchHop(startUrl, COWORK_WEB_FETCH_MAX_REDIRECTS);
  });
}

// 测试/运维可把某主机的上游重定向到本地 fixture；默认保留原始主机走 https。
const UPSTREAM_MAP = (() => {
  try { return JSON.parse(process.env.CLAUDE_LOCAL_UPSTREAM_MAP || "{}"); } catch { return {}; }
})();

// 抓 claude.ai 网页（首次写穿缓存的外壳、静态资源）可选经出站代理：受限地区直连会被 302 到
// app-unavailable-in-region。代理地址由后端检测系统代理后传入（只支持 http:// 的 CONNECT 代理）。
// 本机地址一律直连。
const UPSTREAM_PROXY = (() => {
  try {
    const proxy = new URL(process.env.CLAUDE_LOCAL_UPSTREAM_PROXY || "");
    return proxy.protocol === "http:" && proxy.hostname ? proxy : null;
  } catch {
    return null;
  }
})();

function normalizeHostBare(hostname) {
  return String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/g, "");
}

function isLoopbackHost(hostname) {
  const bare = normalizeHostBare(hostname);
  if (!bare) return false;
  return bare === "localhost" || bare.endsWith(".localhost") ||
    bare === "0.0.0.0" || bare === "::" || bare === "::1" ||
    /^127\./.test(bare) ||
    /^::ffff:(?:7f[0-9a-f]{2}:|0:|127\.|0\.)/.test(bare);
}

function upstreamProxyAuth() {
  return UPSTREAM_PROXY?.username
    ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(UPSTREAM_PROXY.username)}:${decodeURIComponent(UPSTREAM_PROXY.password)}`).toString("base64")}` }
    : {};
}

// 发往上游网页的请求共用连接池：首次启动（或线上页面换版本后）要补拉上千个前端资源，
// 逐个新建连接会在代理软件 / 防火墙里刷出上千条 node 连接。每个主机最多并发这么多条，
// 用完的连接留着复用，空闲一段时间后关掉。
const UPSTREAM_MAX_SOCKETS_PER_HOST = 16;
const UPSTREAM_IDLE_SOCKET_MS = 30_000;
const UPSTREAM_POOL = { keepAlive: true, maxSockets: UPSTREAM_MAX_SOCKETS_PER_HOST, timeout: UPSTREAM_IDLE_SOCKET_MS };

/** 隧道还没打通时先替它收着 TLS 握手数据；打通后接上，两边原样转发。 */
class PendingTunnel extends Duplex {
  constructor() {
    super();
    this.socket = null;
    this.queued = [];
    this.finalCallback = null;
  }
  attach(socket) {
    if (this.destroyed) return socket.destroy();
    this.socket = socket;
    socket.on("data", (chunk) => {
      if (!this.push(chunk)) socket.pause();
    });
    socket.once("end", () => this.push(null));
    socket.once("error", (error) => this.destroy(error));
    socket.once("close", () => this.destroy());
    for (const [chunk, encoding, callback] of this.queued) socket.write(chunk, encoding, callback);
    this.queued = [];
    if (this.finalCallback) {
      socket.end();
      this.finalCallback();
    }
  }
  _read() {
    this.socket?.resume();
  }
  _write(chunk, encoding, callback) {
    if (this.socket) this.socket.write(chunk, encoding, callback);
    else this.queued.push([chunk, encoding, callback]);
  }
  _final(callback) {
    if (this.socket) {
      this.socket.end();
      callback();
    } else {
      this.finalCallback = callback;
    }
  }
  _destroy(error, callback) {
    this.socket?.destroy();
    callback(error);
  }
}

/**
 * 经出站代理的连接池：新连接先 CONNECT 打通隧道，再在隧道上做 TLS；建好的连接照常复用。
 * createConnection 必须同步交出 socket，连接池才会立刻把它计入 maxSockets
 * （回调式异步交出时，隧道打通前的并发请求每个都会再开一条）。
 */
class UpstreamTunnelAgent extends https.Agent {
  createConnection(options) {
    const host = options.hostname || options.host;
    const authority = `${host}:${Number(options.port || 443)}`;
    const tunnel = new PendingTunnel();
    const connect = http.request({
      host: UPSTREAM_PROXY.hostname,
      port: Number(UPSTREAM_PROXY.port || 80),
      method: "CONNECT",
      path: authority,
      headers: { host: authority, ...upstreamProxyAuth() },
      agent: false,
      timeout: 20000,
    });
    connect.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        return tunnel.destroy(new Error(`upstream proxy CONNECT ${response.statusCode}`));
      }
      // 清除 CONNECT 握手期的 20s 超时，避免空闲复用中的持久隧道被误断。
      socket.setTimeout(0);
      if (head?.length) socket.unshift(head);
      tunnel.attach(socket);
    });
    connect.once("timeout", () => connect.destroy(new Error("upstream proxy timeout")));
    connect.once("error", (error) => tunnel.destroy(error));
    // 请求方先放弃（TLS 连接被销毁）时，没打通的 CONNECT 一并取消。
    tunnel.once("close", () => connect.destroy());
    connect.end();
    return tls.connect({ socket: tunnel, servername: options.servername || host });
  }
}

const directAgent = new https.Agent(UPSTREAM_POOL);
const tunnelAgent = UPSTREAM_PROXY ? new UpstreamTunnelAgent(UPSTREAM_POOL) : null;

/** 发往上游网页的请求：https 走连接池，配置了出站代理时经代理隧道（本机地址一律直连）。 */
function upstreamRequest(target, options, callback) {
  if (target.protocol !== "https:") return http.request(options, callback);
  const viaProxy = tunnelAgent && !isLoopbackHost(target.hostname);
  return https.request({ ...options, agent: viaProxy ? tunnelAgent : directAgent }, callback);
}

// 模型请求使用专用长连接池（保活 25s + LIFO 复用热连接 + 禁 Nagle），主动早于常见中转网关/ALB
// 空闲超时回收连接并配合 reusedSocket 单次重试，避免思考后复用半开连接偶发 502；不设窄并发上限，防止并行子代理排队。
const GATEWAY_DIRECT_POOL = {
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 64,
  timeout: 25_000,
  scheduling: "lifo",
};
const gatewayHttpAgent = new http.Agent(GATEWAY_DIRECT_POOL);
const gatewayHttpsAgent = new https.Agent(GATEWAY_DIRECT_POOL);
const gatewayTunnelAgent = UPSTREAM_PROXY ? new UpstreamTunnelAgent({ keepAlive: true, keepAliveMsecs: 15_000, timeout: 25_000, scheduling: "lifo" }) : null;

/**
 * 发往模型网关（用户配置的上游）的请求。配置了出站代理、上游又在公网上时经代理走：
 * 只开系统代理（没开 TUN）时直连会被上游按地区拒绝。其余情况走专用长连接池直连。
 */
function gatewayRequest(target, options, callback) {
  if (runtime.apiFormat === "openai_responses" && options.method === "POST" && /\/v1\/messages$/.test(target.pathname)) {
    return responsesRequest(runtime, options, callback, rawGatewayRequest);
  }
  return rawGatewayRequest(target, options, callback);
}

function rawGatewayRequest(target, options, callback) {
  let req;
  if (!UPSTREAM_PROXY || isLocalNetworkHost(target.hostname)) {
    req = target.protocol === "https:"
      ? https.request({ ...options, agent: gatewayHttpsAgent }, callback)
      : http.request({ ...options, agent: gatewayHttpAgent }, callback);
  } else if (target.protocol === "https:") {
    req = https.request({ ...options, agent: gatewayTunnelAgent }, callback);
  } else {
    // 明文 http 的上游：按转发代理的写法，请求行里给完整地址。
    req = http.request({
      ...options,
      agent: gatewayHttpAgent,
      host: UPSTREAM_PROXY.hostname,
      hostname: UPSTREAM_PROXY.hostname,
      port: Number(UPSTREAM_PROXY.port || 80),
      path: target.href,
      headers: { host: target.host, ...options.headers, ...upstreamProxyAuth() },
    }, callback);
  }
  req.on("socket", (socket) => socket.setNoDelay?.(true));
  return req;
}

function upstreamFailureHeaders(req) {
  const result = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "vary": "Origin",
  };
  const origin = req.headers.origin;
  if (DESKTOP_WEB_ORIGINS.has(origin)) {
    result["access-control-allow-origin"] = origin;
    result["access-control-allow-credentials"] = "true";
  }
  return result;
}

/** 能原样改写的页面：200、HTML、未压缩。 */
function isHtmlResponse(status, headers) {
  return status === 200 && /^text\/html\b/i.test(String(headers?.["content-type"] || "")) &&
    !headers["content-encoding"];
}

// downloads.claude.ai 不可达时的短时熔断：避免桌面版重连 3 次卡住 Binary preflight 90 秒才回退到本地已装 CLI。
let claudeReleaseUnreachableUntil = 0;

function proxyUpstream(req, res, url) {
  const isClaudeRelease = url.hostname === "downloads.claude.ai" && url.pathname.startsWith("/claude-code-releases/");
  if (isClaudeRelease && Date.now() < claudeReleaseUnreachableUntil) {
    res.writeHead(502, upstreamFailureHeaders(req));
    res.end("upstream unavailable (fast fallback)\n");
    return;
  }
  const cacheKey = `${url.host}${url.pathname}${url.search}`;
  const cp = cachePathFor(cacheKey);
  const metaPath = `${cp}.json`;
  const staticAsset = isHashedStaticAsset(req, url);
  const document = /^(?:www\.)?claude\.(?:ai|com)$/.test(url.hostname) && isDocNav(req, url);
  const canCache = MODE !== "passthrough" && (staticAsset || document);

  // 保留原始主机（downloads.claude.ai 等），不再统一改写到 claude.ai。
  const base = UPSTREAM_MAP[url.host] || `https://${url.host || "claude.ai"}`;
  const target = new URL(url.pathname + url.search, base);
  const headers = { ...req.headers, host: url.host || target.host };
  delete headers["proxy-connection"];
  delete headers["accept-encoding"];
  // 逐跳头只管 Claude 与本代理之间那一段；转给上游会让它每回一个请求就关连接，连接池复用不了。
  delete headers.connection;
  delete headers["keep-alive"];

  const upstreamReq = upstreamRequest(
    target,
    {
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method: req.method,
      headers,
      timeout: isClaudeRelease ? 5000 : 20000,
    },
    (up) => {
      if (isClaudeRelease) {
        claudeReleaseUnreachableUntil = 0;
        upstreamReq.setTimeout(0);
      }
      if (!canCache) {
        // 边收边转：Claude Code 安装包（上百 MB）、Cowork 虚拟机镜像（GB 级）以前要整个读进内存才开始回，
        // 下载器在这段时间收不到一个字节，空闲超时（IDLE_TIMEOUT）就放弃了。
        res.writeHead(up.statusCode, streamedResponseHeaders(up.headers));
        up.pipe(res);
        res.on("close", () => { if (!up.complete) upstreamReq.destroy(); });
        up.on("close", () => { if (!up.complete) res.destroy(); });
        return;
      }
      // 要缓存的只有带哈希的静态资源和页面，都不大：收齐再回，和之后从缓存回放的字节、长度一致。
      const chunks = [];
      up.on("error", () => res.destroy());
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        const body = Buffer.concat(chunks);
        const ok = up.statusCode >= 200 && up.statusCode < 400;
        // 文档路由不缓存桩体/落地页 HTML（登出页会让 SPA 卡骨架屏）
        const docStub = isDocNav(req, url) && body.length < 4096;
        if (ok && !docStub && (!staticAsset || (
          up.statusCode === 200 && !up.headers["set-cookie"] &&
          !/\b(?:private|no-store)\b/i.test(String(up.headers["cache-control"] || ""))
        ))) {
          try {
            writeCacheEntryAtomic(cp, body, { status: up.statusCode, headers: bufferedResponseHeaders(up.headers, body.length), url: cacheKey });
          } catch {}
        }
        // 缓存里存原文，注入与 Cowork 本地文件引用热修只改这次返回的副本。
        let page = document && isHtmlResponse(up.statusCode, up.headers) ? addExtensions(body) : body;
        let coworkPatched = false;
        if (staticAsset && up.statusCode === 200) {
          const transformed = patchCoworkLocalFilesAsset(url, page, up.headers);
          page = transformed.body;
          coworkPatched = transformed.patched;
        }
        const outHeaders = bufferedResponseHeaders(up.headers, page.length);
        if (staticAsset && up.statusCode === 200) {
          applyPatchedStaticAssetHeaders(outHeaders, url, coworkPatched);
          if (!isDictationPatchedAsset(url) && !up.headers["set-cookie"] &&
              !/\b(?:private|no-store)\b/i.test(String(up.headers["cache-control"] || ""))) {
            writeStaticAssetLru(cacheKey, { headers: outHeaders, body: page });
          }
        }
        res.writeHead(up.statusCode, outHeaders);
        res.end(page);
      });
    },
  );
  upstreamReq.on("socket", (socket) => {
    if (socket.__claudeLocalErrorGuarded) return;
    socket.__claudeLocalErrorGuarded = true;
    socket.on("error", () => {});
  });
  upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("upstream timeout")));
  upstreamReq.on("error", (err) => {
    if (res.headersSent) {
      // 已经开始转发了，没法再换成兜底响应；断开让客户端知道没收全。
      log(`UPSTREAM FAIL ${url.pathname} (mid-stream): ${err.message}`);
      return res.destroy();
    }
    if (isClaudeRelease) {
      claudeReleaseUnreachableUntil = Date.now() + 60_000;
    }
    if (serveCachedStaticAsset(req, res, url)) return;
    // 动态接口不能回放其它会话的缓存；文档仍沿用本地外壳兜底。
    if (canCache && document && fs.existsSync(cp) && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const body = fs.readFileSync(cp);
        const docStub = isDocNav(req, url) && (meta.status !== 200 || body.length < 4096);
        if (docStub) {
          // 桩体不落回客户端；真外壳兜底已在上层分支兜底
          res.writeHead(502, upstreamFailureHeaders(req));
          res.end("upstream unavailable (doc stub suppressed)\n");
          return;
        }
        const page = isHtmlResponse(meta.status, meta.headers) ? addExtensions(body) : body;
        res.writeHead(meta.status || 200, bufferedResponseHeaders(meta.headers, page.length));
        res.end(page);
        log(`CACHE HIT ${url.pathname}`);
        return;
      } catch {
        try { fs.unlinkSync(metaPath); } catch {}
        try { fs.unlinkSync(cp); } catch {}
      }
    }
    log(`UPSTREAM FAIL ${url.pathname}: ${err.message}`);
    res.writeHead(502, upstreamFailureHeaders(req));
    res.end(`upstream unavailable: ${err.message}\n`);
  });
  res.once("close", () => { if (!res.writableFinished) upstreamReq.destroy(); });
  req.pipe(upstreamReq);
}

const EMPTY_PLUGIN_DIRECTORY = { data: [], next_page: null, facets: {}, omitted: [] };

// api.anthropic.com 的插件目录是公开接口（不用登录），插件页从 claude.ai 跨域读它：转给真接口。
// 连不上或被拒时回空目录。响应必须带 CORS 头：缺了页面读不到，整页报「无法加载插件」（#25）。
function publicPluginDirectory(req, res, url) {
  const cors = { "access-control-allow-origin": "*" };
  const empty = () => json(res, EMPTY_PLUGIN_DIRECTORY, 200, cors);
  const target = new URL(url.pathname + url.search, UPSTREAM_MAP[url.host] || `https://${url.host}`);
  const upstreamReq = upstreamRequest(
    target,
    {
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      headers: { host: url.host, accept: "application/json" },
      timeout: 20000,
    },
    (up) => {
      if (up.statusCode !== 200) {
        up.resume();
        return empty();
      }
      res.writeHead(200, { ...streamedResponseHeaders(up.headers), ...cors });
      up.pipe(res);
      res.on("close", () => { if (!up.complete) upstreamReq.destroy(); });
      up.on("close", () => { if (!up.complete) res.destroy(); });
    },
  );
  upstreamReq.on("socket", (socket) => {
    if (socket.__claudeLocalErrorGuarded) return;
    socket.__claudeLocalErrorGuarded = true;
    socket.on("error", () => {});
  });
  upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("upstream timeout")));
  upstreamReq.on("error", () => (res.headersSent ? res.destroy() : empty()));
  upstreamReq.end();
}

/**
 * 向一个上游地址发请求，读完整个响应体（超过 `limit` 字节放弃）。
 * `until(正文)`：返回真时不等对方结束连接就交回，SSE 形式的回复用。
 */
function upstreamCall(address, { method = "GET", headers = {}, body, limit = 8 * 1024 * 1024, timeout = 30000, until } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const target = new URL(url.pathname + url.search, UPSTREAM_MAP[url.host] || url.origin);
    const payload = body === undefined ? undefined : Buffer.from(body);
    const request = upstreamRequest(
      target,
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method,
        headers: {
          accept: "*/*", "user-agent": "claude-local", ...headers, host: url.host,
          ...(payload ? { "content-length": payload.length } : {}),
        },
        timeout,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        const done = () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) });
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > limit) return request.destroy(new Error("upstream response too large"));
          chunks.push(chunk);
          if (until?.(Buffer.concat(chunks).toString("utf8"))) {
            done();
            request.destroy();
          }
        });
        response.on("end", done);
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("upstream timeout")));
    request.on("error", reject);
    request.end(payload);
  });
}

const SITE_CHECK_URL = "https://releases.claude.com/api/web/url_hash_check/browser_extension?anonymous=1";
// 桌面端自己只等 5 秒。
const SITE_CHECK_TIMEOUT_MS = 4500;
const SITE_CATEGORIES = new Set(["category0", "category1", "category2", "category3", "category4"]);

/**
 * 网站安全分类：桌面端没有登录账号时用的就是这个匿名接口，只发网址，不带任何凭据。
 * 查不到时如实报错，由桌面端按「未能检查」处理，不能冒充安全网站。
 */
async function answerSiteCheck(res, address, query) {
  if (typeof address !== "string" || !URL.canParse(address)) return json(res, { error: "Invalid URL" }, 400);
  const site = new URL(address);
  if (!/^https?:$/.test(site.protocol)) return json(res, { error: "Invalid URL" }, 400);
  site.username = site.password = site.hash = "";
  const question = { url: site.href };
  // 客户端声明自己认得的分类级别；不带的话，需要逐次确认的网站会被归成直接禁止。
  for (const key of ["max_supported_category", "max_policy_tier"]) {
    const level = Number(query?.[key]);
    if (Number.isInteger(level) && level > 0) question[key] = level;
  }
  try {
    const { status, body } = await upstreamCall(SITE_CHECK_URL, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(question), limit: 64 * 1024, timeout: SITE_CHECK_TIMEOUT_MS,
    });
    const answer = status === 200 ? JSON.parse(body.toString("utf8")) : null;
    if (!SITE_CATEGORIES.has(answer?.category)) throw new Error(`site check answered ${status}`);
    json(res, { domain: site.hostname, category: answer.category, org_policy: null });
  } catch (error) {
    log(`site check failed: ${error.message}`);
    json(res, { error: "Site check unavailable" }, 502);
  }
}

const fetchUpstream = (address, limit) => upstreamCall(address, { limit });

const PLUGIN_DIRECTORY_URL = "https://api.anthropic.com/api/directory/plugins";
const PLUGIN_LOOKUP_TTL_MS = 10 * 60_000;
// 桌面端自己的上限是解压后 200 MB。
const MAX_PLUGIN_ZIP_BYTES = 256 * 1024 * 1024;
const pluginLookups = new Map();

/** 到公开目录查一个插件：能装的返回目录记录，查不到或装不了（没有源码仓库）返回 null。目录连不上时抛错。 */
async function directoryPlugin(key, address) {
  const cached = pluginLookups.get(key);
  if (cached && Date.now() - cached.at < PLUGIN_LOOKUP_TTL_MS) return cached.entry;
  const { status, body } = await fetchUpstream(address, 4 * 1024 * 1024);
  if (status !== 200 && status !== 404) throw new Error(`plugin directory answered ${status}`);
  let entry = null;
  if (status === 200) {
    const parsed = JSON.parse(body.toString("utf8"));
    const row = Array.isArray(parsed?.data) ? parsed.data[0] : parsed;
    if (installablePlugin(row)) entry = row;
  }
  if (pluginLookups.size >= 500) pluginLookups.clear();
  pluginLookups.set(key, { at: Date.now(), entry });
  return entry;
}

// id 和名字都要拼进目录的地址和过滤表达式，格式不对的直接当查不到。
function directoryPluginById(id) {
  if (!/^plugin_\w{1,64}$/.test(id)) return null;
  return directoryPlugin(`id:${id}`, `${PLUGIN_DIRECTORY_URL}/${id}`);
}

function directoryPluginByName(name) {
  if (!/^[\w.-]{1,128}$/.test(name)) return null;
  const filter = `manifest_name == '${name}' && source.marketplace_slug == '${DIRECTORY_MARKETPLACE.name}'`;
  return directoryPlugin(`name:${name}`, `${PLUGIN_DIRECTORY_URL}?limit=1&filter=${encodeURIComponent(filter)}`);
}

const connectorService = createConnectorService({
  connectors: CONNECTORS,
  send: upstreamCall,
  changed: () => stateStore.flush(),
  redirectUri: () => `http://127.0.0.1:${listeningPort}${CONNECTOR_SIGN_IN_PATH}`,
});

/**
 * 账号侧的连接器接口（见 connectors.mjs）：添加 / 列出 / 移除、连接和登录、状态事件流、会话里的工具调用。
 * 处理了返回 true。
 */
function connectorApi(req, res, url, p) {
  const method = req.method;
  const fail = (error) => {
    if (res.headersSent) return res.destroy();
    const known = error instanceof ConnectorError;
    json(res, {
      type: "error",
      error: {
        type: known ? "invalid_request_error" : "api_error",
        message: known ? error.message : "Connector request failed",
        details: { error_code: known ? error.code : "mcp_request_failed" },
      },
    }, known ? error.status : 502);
  };
  const answer = (work) => {
    Promise.resolve().then(work).then((value) => { if (value !== undefined) json(res, value); }).catch(fail);
    return true;
  };
  const withBody = (work) => {
    readBody(req, (raw) => answer(() => work(decodeJsonBody(req, raw))));
    return true;
  };

  // 页面拿登录结果（不带组织）。
  if (method === "GET" && p === "/api/mcp/auth_callback") {
    return answer(() => connectorService.claim(url.searchParams.get("state") ?? "", url.searchParams.get("ticket") ?? ""));
  }
  const route = /^\/api\/organizations\/[^/]+\/mcp\/(.+)$/.exec(p)?.[1];
  if (!route) return false;

  if (method === "GET" && route === "v2/bootstrap") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const write = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    connectorService.stream(write).catch(() => {}).finally(() => res.end());
    return true;
  }
  if (method === "GET" && route === "remote_servers_with_connection") {
    return answer(() => connectorService.list().map((connector) => ({
      ...connectorRecord(connector),
      connection_state: connector.disconnected ? "user_disconnected" : connectorService.connected(connector) ? "connected" : null,
      connection_auth_type: null,
    })));
  }
  if (route === "remote_servers") {
    if (method === "GET") return answer(() => connectorService.list().map(connectorRecord));
    if (method === "POST") {
      return withBody((body) => {
        const { connector, existing } = connectorService.create({
          name: body.name, url: body.url, directoryUuid: body.mcp_directory_server_uuid ?? body.install?.mcp_directory_server_uuid,
        });
        return { ...connectorRecord(connector), ...(existing ? { existing: true } : {}) };
      });
    }
    return false;
  }
  if (method === "POST" && route === "desktop_finish/wait_ended") return answer(() => ({}));
  // 连接表单（要用户填地址或密钥的连接器）没有数据来源；404 时页面直接走普通的添加。
  if (method === "GET" && /^directory_servers\/[^/]+\/install_form$/.test(route)) {
    return answer(() => { throw new ConnectorError("not_found", "No install form", 404); });
  }

  const target = /^(remote_servers|logout|start-auth|servers)\/([0-9a-f-]{36})(?:\/(.+))?$/.exec(route);
  if (!target) return false;
  const [, kind, uuid, rest] = target;
  const connector = connectorService.get(uuid);
  if (!connector) {
    return answer(() => { throw new ConnectorError("mcp_connector_removed", "This connector was removed.", 404); });
  }

  if (kind === "remote_servers" && rest === undefined) {
    if (method === "GET") return answer(() => connectorRecord(connector));
    if (method === "PUT") {
      return withBody((body) => {
        connectorService.rename(connector, body.name);
        return connectorRecord(connector);
      });
    }
    if (method === "DELETE") {
      return answer(() => {
        connectorService.remove(uuid);
        return {};
      });
    }
    return false;
  }
  if (kind === "remote_servers" && method === "POST" && rest === "clear_cache") {
    return answer(() => {
      connectorService.refreshStatus(connector);
      return {};
    });
  }
  // 逐个工具的权限设置：本地不做，空对象在页面里是「没有清单」。
  if (kind === "remote_servers" && method === "GET" && rest === "tools") return answer(() => ({}));
  if (kind === "logout" && method === "POST" && rest === undefined) {
    return answer(() => {
      connectorService.logout(connector);
      return {};
    });
  }
  if (kind === "start-auth" && method === "GET" && rest === undefined) {
    return answer(() => {
      // 不带 response_format=json 的是整页跳转式登录，目的地在真正的 claude.ai 上，本地接不住。
      if (url.searchParams.get("response_format") !== "json") {
        throw new ConnectorError("mcp_sign_in_unavailable", "This sign-in route is not available locally.");
      }
      return connectorService.startAuth(connector, url.searchParams.get("desktop_finish") ?? "");
    });
  }
  if (kind === "servers" && method === "POST" && rest === "tools/call") {
    return withBody((body) => connectorService.callTool(connector, String(body.tool_name ?? ""), body.arguments));
  }
  if (kind === "servers" && method === "GET" && rest === "resources/list") return answer(() => ({ resources: [] }));
  if (kind === "servers" && method === "POST" && rest === "resources/read") return answer(() => ({ contents: [] }));
  return false;
}

const CONNECTOR_SIGN_IN_PATH = "/mcp-oauth-callback";

/** 浏览器登录完跳回来的本机页面：换好令牌后把人送回 Claude。 */
function connectorSignInCallback(res, url) {
  const page = (status, title, detail, link) => {
    const escape = (text) => String(text).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);
    const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escape(title)}</title>` +
      (link ? `<meta http-equiv="refresh" content="0;url=${escape(link)}">` : "") +
      `<body style="font: 16px system-ui; max-width: 28rem; margin: 20vh auto; padding: 0 1rem; text-align: center">` +
      `<h1 style="font-size: 1.25rem">${escape(title)}</h1><p>${escape(detail)}</p>` +
      (link ? `<p><a href="${escape(link)}">${escape(runtime.localization ? "回到 Claude" : "Back to Claude")}</a></p>` : "");
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body),
      "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    });
    res.end(body);
  };
  const zh = runtime.localization;
  connectorService.finishAuth({
    state: url.searchParams.get("state") ?? "", code: url.searchParams.get("code"), error: url.searchParams.get("error"),
  }).then((result) => {
    if (!result) {
      return page(400, zh ? "登录已失效" : "Sign-in expired", zh ? "请回到 Claude，重新点一次「连接」。" : "Go back to Claude and choose Connect again.");
    }
    if (result.success) {
      return page(200, zh ? `已登录 ${result.name}` : `Signed in to ${result.name}`, zh ? "正在回到 Claude…" : "Returning to Claude…", result.link);
    }
    page(200, zh ? `没能登录 ${result.name}` : `Could not sign in to ${result.name}`, zh ? "正在回到 Claude…" : "Returning to Claude…", result.link);
  }).catch(() => page(502, zh ? "登录出错" : "Sign-in failed", zh ? "请回到 Claude 再试一次。" : "Go back to Claude and try again."));
}

/**
 * 账号侧的插件接口（详情、已装列表、启用状态、安装包）。处理了返回 true。
 *
 * 安装的过程：网页 PUT `plugins/<id>/enabled`，然后让桌面端同步；桌面端读「已启用的插件」列表，
 * 对本地没有的逐个 GET `plugins/<id>/download` 取 zip 解压，之后的 Cowork / Code 会话里就有这个插件。
 * 卸载是 PUT enabled=false，桌面端删掉本地那份。
 */
function pluginApi(req, res, url, p) {
  const route = /^\/api\/organizations\/[^/]+\/(.+)$/.exec(p)?.[1];
  if (!route) return false;
  const method = req.method;
  const notFound = () => json(res, { error: { details: { error_code: "plugin_not_found" } } }, 404);
  const answer = (work) => {
    work().catch(() => {
      if (res.headersSent) return res.destroy();
      json(res, { type: "error", error: { type: "api_error", message: "Plugin directory unavailable" } }, 502);
    });
    return true;
  };
  const installed = () => [...INSTALLED_PLUGINS.values()];

  if (method === "GET" && route === "marketplaces/list-default-marketplaces") {
    json(res, { marketplaces: [DIRECTORY_MARKETPLACE] });
    return true;
  }
  // 市场自己的插件清单：浏览用的是公开目录，这里不重复列。
  if (method === "GET" && /^marketplaces\/[^/]+\/plugins\/(?:account-)?list-plugins$/.test(route)) {
    json(res, { plugins: [], has_more: false });
    return true;
  }
  if (method === "GET" && route === "plugins/list-plugins") {
    // 桌面端分三种查：组织强制安装的、账号启用的（enabled_only）、可浏览的。只有第二种有内容。
    const enabledOnly = url.searchParams.get("enabled_only") === "true";
    json(res, { plugins: enabledOnly ? installed().map((entry) => pluginRecord(entry, true)) : [], has_more: false });
    return true;
  }
  // 「您的插件 / Skills → 我的」：支持按 plugin、skill 或组合筛选；group_by_kind 交由通用空列表处理。
  if (method === "GET" && route === "library/mine" && !url.searchParams.has("group_by_kind")) {
    const kinds = url.searchParams.getAll("kind").map((k) => k.trim().toLowerCase()).filter(Boolean);
    const wantPlugins = kinds.length === 0 || kinds.includes("plugin");
    const wantSkills = kinds.length === 0 || kinds.includes("skill");
    if (wantPlugins || wantSkills) {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const source = url.searchParams.get("source") ?? "";
      const pluginItems = wantPlugins
        ? installed()
            .filter((entry) => !q || [entry.name, entry.slug, entry.summary].some((text) => String(text ?? "").toLowerCase().includes(q)))
            .map(libraryItem)
        : [];
      const skillItems = wantSkills ? skillService.libraryMineItems({ q, source }) : [];
      json(res, { items: [...skillItems, ...pluginItems], next_cursor: null });
      return true;
    }
  }
  // 组织目录：合并式插件页的「您的插件」、搜索、连接器详情页（按 id 查）都读它。
  if (method === "GET" && route === "directory/plugins") {
    const filter = url.searchParams.get("filter") ?? "";
    const wanted = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    // 「您的插件」：状态为已启用 / 已停用的记录，搜索时再按名字筛。
    if (/^\(?installation\.state in \[/.test(filter)) {
      const matches = (entry) => !wanted ||
        [entry.name, entry.slug, entry.summary, entry.publisher?.name].some((text) => String(text ?? "").toLowerCase().includes(wanted));
      json(res, { ...EMPTY_PLUGIN_DIRECTORY, data: installed().filter(matches).map(installedDirectoryRecord) });
      return true;
    }
    // 其余的查询里只接搜索和按 id 查，原样问公开目录；别的（首页各栏）页面自己会读公开目录，这里留空。
    if (!wanted && !/^id in \[/.test(filter)) return false;
    return answer(async () => {
      // 公开目录不认登录后才有的 include（installation.*），带着会被 400 拒绝。
      const query = new URLSearchParams(url.searchParams);
      const include = (query.get("include") ?? "").split(",").filter((part) => part && !part.startsWith("installation"));
      if (include.length) query.set("include", include.join(","));
      else query.delete("include");
      const { status, body } = await fetchUpstream(`${PLUGIN_DIRECTORY_URL}?${query}`, 4 * 1024 * 1024);
      const page = status === 200 ? JSON.parse(body.toString("utf8")) : EMPTY_PLUGIN_DIRECTORY;
      // 公开目录里每条都是「未登录」：已装的换成已启用（查询要求没装的时去掉），其余换成未安装。
      const rows = (Array.isArray(page.data) ? page.data : [])
        .filter((row) => !(filter.startsWith("!(installation.state in [") && INSTALLED_PLUGINS.has(row?.id)));
      json(res, {
        ...page,
        data: rows.map((row) => (INSTALLED_PLUGINS.has(row?.id) ? installedDirectoryRecord(row) : {
          ...row,
          installation: { state: "not_installed", actions: { install: true }, admin_policy: { type: "set", install_mode: "optional" } },
        })),
      });
    });
  }
  if (method === "GET" && route === "plugins/enabled-state") {
    json(res, {
      preferences: installed().map((entry) => ({
        plugin_name: entry.manifest_name,
        marketplace_id: DIRECTORY_MARKETPLACE.id,
        marketplace_name: DIRECTORY_MARKETPLACE.name,
        enabled: true,
      })),
    });
    return true;
  }

  const byName = /^plugins\/by-name\/([^/]+)$/.exec(route);
  if (method === "GET" && byName) {
    return answer(async () => {
      let name = "";
      try { name = decodeURIComponent(byName[1]); } catch {}
      const marketplace = url.searchParams.get("marketplace_name");
      const entry = marketplace && marketplace !== DIRECTORY_MARKETPLACE.name
        ? null
        : installed().find((plugin) => plugin.manifest_name === name) ?? await directoryPluginByName(name);
      if (!entry) return notFound();
      json(res, pluginRecord(entry, INSTALLED_PLUGINS.has(entry.id)));
    });
  }

  const plugin = /^plugins\/([^/]+)(?:\/(scan-status|versions|download|enabled))?$/.exec(route);
  if (!plugin || plugin[1] === "registry" || plugin[1] === "account-list-plugins") return false;
  const [, id, action] = plugin;

  if (method === "PUT" && action === "enabled") {
    readBody(req, (raw) => answer(async () => {
      const enabled = decodeJsonBody(req, raw).enabled !== false;
      // 启用时重新查一次目录：重装就能拿到新审核的提交。目录连不上时沿用已装的那份。
      const entry = (enabled ? await Promise.resolve(directoryPluginById(id)).catch(() => null) : null)
        ?? INSTALLED_PLUGINS.get(id) ?? await directoryPluginById(id);
      if (!entry) return notFound();
      if (enabled) INSTALLED_PLUGINS.set(id, entry);
      else INSTALLED_PLUGINS.delete(id);
      stateStore.flush();
      json(res, pluginRecord(entry, enabled));
    }));
    return true;
  }
  if (method !== "GET") return false;
  if (action === "versions") {
    // 版本历史没有数据来源；404 在前端表示「不支持」，页面照常显示。
    notFound();
    return true;
  }
  return answer(async () => {
    const entry = INSTALLED_PLUGINS.get(id) ?? await directoryPluginById(id);
    if (!entry) return notFound();
    if (action === "scan-status") return json(res, { content_scan: null });
    if (action !== "download") return json(res, pluginRecord(entry, INSTALLED_PLUGINS.has(id)));
    const { owner, repo, commit, dir } = pluginRepository(entry);
    const source = await fetchUpstream(`https://codeload.github.com/${owner}/${repo}/zip/${commit}`, MAX_PLUGIN_ZIP_BYTES);
    if (source.status !== 200) throw new Error(`plugin source answered ${source.status}`);
    // 桌面端解压时会去掉唯一的最外层目录，整个仓库就是插件时原样给。
    const zip = dir ? zipSubtree(source.body, dir) : source.body;
    res.writeHead(200, { "content-type": "application/zip", "content-length": zip.length, "cache-control": "no-store" });
    res.end(zip);
  });
}

// ── 请求处理 ─────────────────────────────────────────────────
const demoHtml = MODE === "demo" ? fs.readFileSync(path.join(here, "demo", "index.html")) : null;

// Artifacts MCP 鉴权闸：挡住内容子域与外部浏览器 Origin，主站同源与本机 CLI 放行。
function serveArtifactsMcp(req, res, url, hostName) {
  if (/(^|\.)claudeusercontent\.com$/i.test(hostName)) {
    return json(res, { error: "not_found" }, 404);
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  if (origin && !/^https:\/\/(?:www\.)?claude\.(?:ai|com)\/?$/i.test(origin)) {
    return json(res, { error: "origin_not_allowed" }, 403);
  }
  return Promise.resolve(artifactService.handleMcp(req, res)).catch((err) => {
    if (!res.headersSent && !res.destroyed) {
      json(res, { error: err?.message || "mcp_error" }, 500);
    }
  });
}

function safeParseUrl(rawUrl, base) {
  try {
    return new URL(rawUrl || "/", base);
  } catch {
    return null;
  }
}

// Desktop 19 的 oauth-v2 从主窗口域（claude.ai / claude.com）发起授权，换票仍可能走 api.anthropic.com。
// 两端共享授权码与 scope，避免主站通用 /v1/* 兜底返回 {} 引发 session_stale_relogin。
function handleDesktopOauth(req, res, url, isMainClaudeHost) {
  const pathname = url.pathname.replace(/\/+$/, "");
  if (req.method === "GET" && /^\/v1\/oauth\/[^/]+\/authorize$/.test(pathname)) {
    json(res, { session_stale_for_elevated_grant: false });
    return true;
  }
  if (req.method !== "POST") return false;
  if (/^\/(v1\/)?oauth\/([^/]+\/)?authorize$/.test(pathname)) {
    readBody(req, (raw) => {
      const body = decodeJsonBody(req, raw) ?? {};
      const code = "local-auth-code-" + crypto.randomUUID().slice(0, 8);
      if (typeof body.scope === "string" && body.scope.trim()) {
        if (OAUTH_CODE_SCOPES.size >= 64) {
          OAUTH_CODE_SCOPES.delete(OAUTH_CODE_SCOPES.keys().next().value);
        }
        OAUTH_CODE_SCOPES.set(code, body.scope.trim());
      }
      const redirect = typeof body.redirect_uri === "string" && URL.canParse(body.redirect_uri)
        ? new URL(body.redirect_uri)
        : new URL("claude://oauth/callback");
      redirect.searchParams.set("code", code);
      if (typeof body.state === "string") redirect.searchParams.set("state", body.state);
      json(res, { redirect_uri: redirect.href, code, state: body.state });
    });
    return true;
  }
  if (pathname === "/v1/oauth/token/revoke") {
    readBody(req, (raw) => {
      const body = decodeJsonBody(req, raw) ?? {};
      if (typeof body.token === "string") LOCAL_OAUTH_TOKENS.delete(body.token);
      json(res, {});
    });
    return true;
  }
  if (pathname !== "/v1/oauth/token") return false;
  readBody(req, (raw) => {
    const body = decodeJsonBody(req, raw) ?? {};
    const requested = typeof body.scope === "string" ? body.scope.trim() : "";
    const rawScope = requested || (typeof body.code === "string" ? OAUTH_CODE_SCOPES.get(body.code) : undefined);
    if (typeof body.code === "string") OAUTH_CODE_SCOPES.delete(body.code);
    const scopeParts = new Set((rawScope || "user:profile user:inference user:sessions:claude_code user:file_upload").split(/\s+/).filter(Boolean));
    scopeParts.add("user:mcp_servers");
    const effectiveScope = [...scopeParts].join(" ");
    if (isMainClaudeHost) {
      const accessToken = rememberLocalOauthToken("claude-local-access-" + crypto.randomBytes(16).toString("hex"));
      return json(res, {
        access_token: accessToken,
        refresh_token: "claude-local-refresh-" + crypto.randomBytes(16).toString("hex"),
        token_type: "bearer",
        expires_in: 86400,
        scope: effectiveScope,
        created_at: Math.floor(Date.now() / 1000),
      });
    }
    const accessToken = rememberLocalOauthToken("local-access-" + crypto.randomUUID());
    json(res, {
      access_token: accessToken,
      refresh_token: "local-refresh-" + crypto.randomUUID(),
      token_type: "Bearer",
      expires_in: 28800,
      scope: effectiveScope,
    });
  });
  return true;
}

function handle(req, res, hostHeader) {
  const host = hostHeader || "claude.ai";
  const url = safeParseUrl(req.url, `https://${host}`);
  if (!url) {
    res.writeHead(400, { "content-type": "text/plain" });
    return res.end("bad request\n");
  }
  noteClient();
  log(`${req.method} ${url.pathname}`);

  if (MODE !== "passthrough" && req.method === "OPTIONS") {
    const preflightHeaders = corsHeadersForRequest(req, { includePreflight: true });
    if (preflightHeaders["access-control-allow-origin"]) {
      res.writeHead(204, {
        ...preflightHeaders,
        "content-length": 0,
        "cache-control": "no-store",
      });
      return res.end();
    }
  }

  const hostName = url.hostname.toLowerCase();
  const isMainClaudeHost = /^(claude\.ai|www\.claude\.ai|claude\.com|www\.claude\.com)$/.test(hostName);

  if (MODE !== "passthrough" && (isMainClaudeHost || /(^|\.)anthropic\.com$/.test(hostName)) &&
      /^\/(v1\/)?oauth\//.test(url.pathname) && handleDesktopOauth(req, res, url, isMainClaudeHost)) {
    return;
  }

  // 本地 1P Code Projects 的暂存文件接口（/v1/filestore/fs/createFile|removeFile）交由本地引擎承接。
  if (MODE !== "passthrough" && (isMainClaudeHost || hostName === "api.anthropic.com") &&
      /^\/v1\/filestore\/fs\/(?:create|remove)File$/.test(url.pathname)) {
    if (codeProjects.handleRequest(req, res, url, url.pathname)) return;
  }
  // Desktop 的远程 Files API 用独立 Bearer 身份，不能混用网页 Cookie，亦不能落入真站转发。
  if (MODE !== "passthrough" && (isMainClaudeHost || hostName === "api.anthropic.com") &&
      /^\/v1\/(?:files|filestore)(?:\/|$)/.test(url.pathname)) {
    return json(res, {
      type: "error",
      error: { type: "invalid_request_error", message: "本地模式暂不支持远程 Files API。" },
    }, 501);
  }
  // Artifacts：MCP 端点（主站、api.anthropic.com、/v1/code/mcp/ccr-artifacts 及 /v1/mcp/mcpsrv_2cd180e1-... 均可用），经鉴权闸。
  const isArtifactsMcpPath =
    url.pathname === "/api/artifacts/mcp" ||
    url.pathname === "/v1/code/mcp/ccr-artifacts" ||
    url.pathname === "/v1/mcp/mcpsrv_2cd180e1-ecb6-5156-82c8-41224ae6346e";
  if (req.method === "POST" && isArtifactsMcpPath) {
    return serveArtifactsMcp(req, res, url, hostName);
  }
  if (req.method === "GET" && isArtifactsMcpPath) {
    res.writeHead(405, { allow: "POST", "content-length": 0, "cache-control": "no-store" });
    return res.end();
  }
  // 作品内容子域：<uuid>.claudeusercontent.com 的 _f/<ver>/*、_runtime/* 与 sandbox raw 预览。
  if (/(^|\.)claudeusercontent\.com$/i.test(hostName)) {
    return artifactService.handleFrameHost(req, res, url, hostName);
  }
  // 本地 Artifact 元数据接口；raw 预览只在内容子域提供，主站返回 404。
  if (isMainClaudeHost && url.pathname.startsWith("/__claude_local/artifacts")) {
    if (artifactService.handleLocalApi(req.method, url, req, res)) return;
    if (/^\/__claude_local\/artifacts\/[^/]+\/raw$/.test(url.pathname)) {
      return json(res, { error: "not_found" }, 404);
    }
  }
  // 回落到 app.asar resources/frame/shell/ 时的静态资源。
  if (isMainClaudeHost && ["GET", "HEAD"].includes(req.method) && url.pathname.startsWith("/_shell/")) {
    if (artifactService.serveShellAsset(res, url.pathname)) return;
  }
  // 查看器外壳：/code/artifact/<id>、/code/frame/<id>、/artifact/<short|base58> 及命中的类型路由（含顶层视图、WebContentsView 与 iframe）。
  if (
    isMainClaudeHost &&
    (req.method === "GET" || req.method === "HEAD") &&
    artifactService.isViewerPath(url.pathname)
  ) {
    return artifactService.serveViewerShell(req, res, url);
  }
  if (MODE === "mock" && ["GET", "PATCH", "PUT"].includes(req.method) &&
      (isMainClaudeHost || hostName === "api.anthropic.com") &&
      /^\/api\/(?:organizations\/[^/]+\/)?model_selector(?:_state)?(?:\/[^/]+)?\/?$/.test(url.pathname)) {
    return mockApi(req, res, url);
  }
  if (runtime.managed && isMainClaudeHost && handleMagpieArtifactsRequest(req, res, url)) {
    return;
  }
  if (runtime.managed && isMainClaudeHost && handleSessionHandoffRequest(req, res, url, { syncEngine: liveSessionSync })) {
    return;
  }
  if (runtime.managed && isMainClaudeHost && url.pathname.startsWith("/__codex_plus/")) {
    if (pageApi && url.pathname.startsWith(PAGE_API_PREFIX)) return pageApi.handle(req, res, url.pathname);
    // 运行时脚本里带着调用令牌：只给页面自己的同源请求，别的站点用 <script> 引不走。
    const planScript = pagePlan && ["GET", "HEAD"].includes(req.method) && req.headers["sec-fetch-site"] === "same-origin" &&
      (url.pathname === PAGE_RUNTIME_PATH || url.pathname.startsWith(PAGE_PACKAGE_PREFIX))
      ? pagePlan.script(url.pathname, PAGE_TOKEN)
      : null;
    if (planScript !== null) {
      const body = Buffer.from(planScript);
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "content-length": body.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    const asset = extensions && ["GET", "HEAD"].includes(req.method) && url.pathname.startsWith(EXTENSION_PREFIX)
      ? extensions.read(url.pathname.slice(EXTENSION_PREFIX.length))
      : null;
    if (asset) {
      res.writeHead(200, {
        "content-type": asset.type,
        "content-length": asset.body.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      return res.end(req.method === "HEAD" ? undefined : asset.body);
    }
    if (
      url.pathname !== LOCALIZATION_SHIM_PATH ||
      !localizationShim ||
      !["GET", "HEAD"].includes(req.method)
    ) {
      res.writeHead(404, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return res.end();
    }
    const headers = {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": localizationShim.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    res.writeHead(200, headers);
    return res.end(req.method === "HEAD" ? undefined : localizationShim);
  }

  const cdnI18nPrefix = "/claude-ai/v2/i18n/";
  const localI18nPath = isMainClaudeHost
    ? url.pathname
    : hostName === "assets-proxy.anthropic.com" && url.pathname.startsWith(cdnI18nPrefix)
      ? url.pathname.slice("/claude-ai/v2".length)
      : null;
  if (
    runtime.managed &&
    runtime.localization &&
    localI18nPath?.startsWith("/i18n/") &&
    ["GET", "HEAD"].includes(req.method)
  ) {
    const body = localI18n(localI18nPath);
    if (body) {
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "content-length": body.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      if (hostName === "assets-proxy.anthropic.com") headers["access-control-allow-origin"] = "*";
      res.writeHead(200, headers);
      return res.end(req.method === "HEAD" ? undefined : body);
    }
  }

  const officialResourcePath = (() => {
    // 外壳用本机版本时，它引用的静态资源也从本机资源包出（见 useOfficialShell）。
    if (!["GET", "HEAD"].includes(req.method)) return null;
    if (!useOfficialShell) {
      // 模板模式下 frame-shell.html 来自本机 ion-dist，它引用的 /assets/v1/*、/images/* 与 /i18n/frame-shell/* 也必须同源从本机出。
      if (!FRAME_ASSETS_AVAILABLE || !isMainClaudeHost) return null;
      if (
        !/^\/assets\/v1\/[^\s]+\.(?:m?js|css|woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico|wasm|json)$/.test(url.pathname) &&
        !url.pathname.startsWith("/images/") &&
        !url.pathname.startsWith("/i18n/frame-shell/")
      ) return null;
      return officialAssets.has(url.pathname) ? url.pathname : null;
    }
    const mapI18nPath = (pathname) => {
      const match = pathname.match(/^\/i18n\/(?:(s|dynamic)\/)?([a-zA-Z-]+)\.json$/);
      if (!match) return pathname;
      if (runtime.localization) return null;
      return `/i18n/${match[1] === "dynamic" ? "dynamic/" : ""}${match[2]}.json`;
    };
    if (isMainClaudeHost && (
      url.pathname.startsWith("/assets/") ||
      url.pathname.startsWith("/audio/") ||
      url.pathname.startsWith("/i18n/frame-shell/") ||
      url.pathname.startsWith("/i18n/") && !runtime.localization ||
      url.pathname.startsWith("/images/") ||
      url.pathname.startsWith("/monaco-workers/") ||
      ["/client-shell-v1.html", "/favicon-internal.ico", "/favicon-staging.ico", "/favicon.ico",
        "/frame-connect.html", "/frame-manage.html", "/frame-shell.html", "/scc.json",
        "/third-party-notices.txt"].includes(url.pathname)
    )) return mapI18nPath(url.pathname);
    const cdnPrefix = "/claude-ai/v2/";
    if (hostName === "assets-proxy.anthropic.com" && url.pathname.startsWith(cdnPrefix)) {
      const pathname = `/${url.pathname.slice(cdnPrefix.length)}`;
      if (
        pathname.startsWith("/assets/") ||
        pathname.startsWith("/audio/") ||
        pathname.startsWith("/i18n/frame-shell/") ||
        pathname.startsWith("/i18n/") && !runtime.localization ||
        pathname.startsWith("/images/") ||
        pathname.startsWith("/monaco-workers/") ||
        ["/client-shell-v1.html", "/favicon-internal.ico", "/favicon-staging.ico", "/favicon.ico",
          "/frame-connect.html", "/frame-manage.html", "/frame-shell.html", "/scc.json",
          "/third-party-notices.txt"].includes(pathname)
      ) return mapI18nPath(pathname);
    }
    return null;
  })();
  if (officialResourcePath) {
    const lruKey = `official:${hostName}:${officialResourcePath}`;
    const memHit = readStaticAssetLru(lruKey);
    if (memHit) {
      res.writeHead(200, memHit.headers);
      return res.end(req.method === "HEAD" ? undefined : memHit.body);
    }
    const resource = officialAssets.read(officialResourcePath);
    if (!resource) {
      if (hostName !== "assets-proxy.anthropic.com") {
        res.writeHead(404, { "cache-control": "no-store" });
        return res.end();
      }
    } else {
      const headers = {
        "content-type": resource.contentType,
        "content-length": resource.body.length,
        "cache-control": resource.isHtml ? "no-cache" : "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      };
      if (hostName === "assets-proxy.anthropic.com") headers["access-control-allow-origin"] = "*";
      if (!resource.isHtml) {
        writeStaticAssetLru(lruKey, { headers, body: resource.body });
      }
      if (req.method === "HEAD") {
        res.writeHead(200, headers);
        return res.end();
      }
      res.writeHead(200, headers);
      return res.end(resource.body);
    }
  }

  // 受管 profile 直接使用安装包内同一版本的官方SPA和静态资源，不依赖旧HTML录制缓存（见 useOfficialShell）。
  if (
    useOfficialShell &&
    MODE === "mock" &&
    isMainClaudeHost &&
    req.method === "GET" &&
    !path.extname(url.pathname) &&
    !/^\/(?:api|edge-api|v1|claudeai-rpc)(?:\/|$)/.test(url.pathname)
  ) {
    const shell = addExtensions(officialShell);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(shell),
      "cache-control": "no-cache",
    });
    return res.end(shell);
  }

  if (
    MODE === "mock" && runtime.voiceInput &&
    req.method === "GET" &&
    url.hostname.toLowerCase() === "assets-proxy.anthropic.com" &&
    (
      url.pathname === "/claude-ai/v2/assets/v1/c342ae4ef-ROR3Yba4.js" ||
      startupAssets.some((asset) => asset.pathname === url.pathname)
    ) &&
    !url.search
  ) {
    const cacheKey = `${url.host}${url.pathname}`;
    const cachedPath = cachePathFor(cacheKey);
    const metaPath = `${cachedPath}.json`;
    if (fs.existsSync(cachedPath) && fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const body = fs.readFileSync(cachedPath);
        const patched = url.pathname === "/claude-ai/v2/assets/v1/c342ae4ef-ROR3Yba4.js"
          ? body.includes(Buffer.from("D=125e3")) && !body.includes(Buffer.from("D=2e3"))
          : isPatchedStartupAsset(url.pathname, body);
        if (
          meta.status === 200 &&
          meta.url === cacheKey &&
          typeof meta.headers?.["content-type"] === "string" &&
          !meta.headers?.["content-encoding"] &&
          patched
        ) {
          res.writeHead(200, {
            ...meta.headers,
            // 主界面从 claude.ai 跨域导入 CDN 模块，本地副本也必须保留公开资源的 CORS 契约。
            "access-control-allow-origin": "*",
            "content-length": body.length,
            "cache-control": "no-store",
          });
          log(`LOCAL DICTATION ASSET CACHE HIT ${url.pathname}`);
          return res.end(body);
        }
      } catch {}
    }
  }

  // isolated-segment.html / sealed-entry.html：a.claude.ai 的分析像素 iframe，本地回空文档防 302。
  if (MODE === "mock" && /^\/(?:isolated-segment|sealed-entry)\.html$/.test(url.pathname) &&
      /(^|\.)claude\.(ai|com)$/i.test(hostName)) {
    const stub = '<!doctype html><html lang="en"><head><meta charset="UTF-8">' +
      '<title>segment</title><style>html,body{margin:0;padding:0;background:transparent}</style>' +
      "</head><body></body></html>";
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(stub),
      "cache-control": "no-store",
    });
    return res.end(stub);
  }

  // 只有主站 claude.ai/claude.com 本身走 mock；其余子域（downloads/assets-proxy 等）
  // 和其他 MITM 域一样直通真 host —— 否则 downloads.claude.ai 会被改写成 claude.ai 而 404。
  // 统一使用剥掉端口后的 hostName 匹配，避免客户端携带 `:443` 绕过本地 mock 泄漏到真 Anthropic。
  if (!isMainClaudeHost) {
    if (serveCachedStaticAsset(req, res, url)) return;
    if (MODE !== "passthrough" && /(^|\.)(anthropic\.com|claude\.ai|claude\.com)$/i.test(hostName)) {
      if (handleBrowserExtensionPolicyCheck(req, res, url)) return;
    }
    if (MODE !== "passthrough" && /(^|\.)anthropic\.com$/i.test(hostName)) {
      // oauth profile / account：authorize 后的身份与订阅档位确认
      if (req.method === "GET" && url.pathname === "/api/oauth/profile") {
        const { fullName } = savedAccountFields();
        const org = effectiveOrg();
        return json(res, {
          account: { uuid: ACCOUNT.uuid, email: ACCOUNT.email, email_address: ACCOUNT.email, full_name: fullName },
          organization: {
            uuid: org.uuid,
            name: org.name,
            organization_type: plan.analytics,
            rate_limit_tier: plan.rateLimitTier,
          },
        });
      }
      if (req.method === "GET" && url.pathname === "/api/oauth/account") {
        const { fullName } = savedAccountFields();
        return json(res, {
          account: { uuid: ACCOUNT.uuid, email: ACCOUNT.email, email_address: ACCOUNT.email, full_name: fullName },
          memberships: BOOTSTRAP.memberships,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/oauth/validate") {
        return readBody(req, () => json(res, { valid: true }));
      }
      if (req.method === "GET" && url.pathname === "/api/claude_code_penguin_mode") {
        return json(res, { enabled: false });
      }
      if (req.method === "GET" && url.pathname === "/api/claude_code_grove") {
        return json(res, { grove_enabled: false });
      }
      if (req.method === "GET" && /^\/api\/oauth\/organizations\/[^/]+\/referral\/eligibility$/.test(url.pathname)) {
        return json(res, { eligible: false });
      }
      if (req.method === "GET" && /^\/api\/claude_cli\/bootstrap/.test(url.pathname)) {
        return json(res, { client_data: {}, settings: {}, config: {}, enabled: true, environments: [], sessions: [], plugins: [], items: [], data: [] });
      }
      if (/^\/api\/claude_cli\//.test(url.pathname)) {
        return json(res, { settings: {}, config: {}, enabled: true, data: [], items: [], sessions: [], environments: [] });
      }
      if (req.method === "GET" && url.pathname === "/v1/mcp_servers") {
        return json(res, mcpServersListPayload());
      }
      if (artifactService.handleFrameApi(req.method, url, req, res)) return;
      if (isTelemetryPath(url.pathname) || /^\/api\/eval(?:-authed)?\//.test(url.pathname) || url.pathname === "/api/directory/server-urls" ||
          /^\/api\/frame\//.test(url.pathname) || (req.method === "GET" && url.pathname === "/api/artifacts/mcp")) {
        return readBody(req, () => {
          if (isTelemetryPath(url.pathname)) {
            return json(res, {});
          }
          if (/^\/api\/eval(?:-authed)?\//.test(url.pathname)) {
            return json(res, evalFeaturesPayload());
          }
          if (url.pathname === "/api/directory/server-urls") {
            return json(res, { urls: ["https://claude.ai/api/artifacts/mcp"] });
          }
          if (req.method === "GET" && url.pathname === "/api/artifacts/mcp") {
            res.writeHead(405, { allow: "POST", "content-length": 0, "cache-control": "no-store" });
            return res.end();
          }
          if (/^\/api\/frame\/[^/]+$/.test(url.pathname)) {
            return json(res, { error: "not_found", message: "Frame not found" }, 404);
          }
          json(res, {});
        });
      }
      if (req.method === "GET" && url.pathname === "/api/directory/plugins") {
        return publicPluginDirectory(req, res, url);
      }
      if (/^\/api\/organizations\/[^/]+\/directory\/plugins$/.test(url.pathname)) {
        return json(res, EMPTY_PLUGIN_DIRECTORY, 200, corsHeadersForRequest(req));
      }
      if (/\/dxt\/(?:extensions|installable_extensions)$/.test(url.pathname)) {
        return json(res, { entries: [], total: 0 });
      }
      // 远端托管策略：本地空放行（不挡插件/连接器）。
      // CLI 比 Desktop 校验更严格，settings 响应必须包含 uuid/checksum/settings。
      // policy_limits → {restrictions:{},compliance_taints:[],defaults:{}}（BymwSUZ2 校验器）
      if (/^\/api\/claude_code\/settings/.test(url.pathname)) {
        const body = JSON.stringify({ uuid: ORG.uuid, settings: {}, content: { entries: {} }, checksum: "local-1" });
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(body),
          etag: '"local-1"',
          "cache-control": "no-store",
        });
        return res.end(body);
      }
      if (/^\/api\/claude_code\/policy_limits/.test(url.pathname)) {
        return json(res, POLICY_LIMITS);
      }
      if (/^\/api\/claude_code\/organizations\/[^/]+\/user_settings$/.test(url.pathname)) {
        return handleClaudeCodeUserSettings(req, res);
      }
      if (/^\/api\/claude_code\/organizations\/[^/]+\/plugins\/marketplaces$/.test(url.pathname)) {
        return json(res, { marketplaces: [DIRECTORY_MARKETPLACE] });
      }
      // token 计数：网关不一定实现，本地估算（对 base64 图片/PDF 按合理视觉 token 估算，避免截图撑爆窗口）
      if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
        return readBody(req, (raw) =>
          json(res, { input_tokens: estimateMessageTokens(raw), context_management: null }),
        );
      }
      if (req.method === "GET" && /^\/v1\/models/.test(url.pathname)) {
        return json(res, modelList(runtime));
      }
      // 用户自定义 API 网关（reclaude2api / ccbobi.com 等）：桌面端会多发 diagnostics
      // 等字段，严格 schema 的网关会 400。剥掉已知不兼容字段后转发到真 host。
      // 真正的模型调用：转发到本地 Anthropic 兼容网关（流式原样透传）
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        return readBody(req, (raw) => forwardGateway(req, res, url.pathname + url.search, raw));
      }
      if (codeProjects.handleRequest(req, res, url, url.pathname.replace(/\/+$/, ""))) return;
      if (remoteBridge?.handleBridgeApi(req, res, url, "https://api.anthropic.com")) return;
      // REMOTE_CONTROL_ENABLED=0 时本地承接 /v1/code/sessions/*，避免删会话或查桥接时泄漏到真 Anthropic 报 401。
      // LocalSessionManager 要求 404 错误体包含 sessionId 才认定为 settled 不再重试。
      if (!remoteBridge && /^\/v1\/code\/sessions(?:\/|$)/.test(url.pathname)) {
        const sessionMatch = url.pathname.match(/^\/v1\/code\/sessions\/([^/]+?)(?:\/(archive|bridge|worker\/events(?:\/stream)?))?\/?$/);
        if (!sessionMatch) {
          if (req.method === "GET") return json(res, { data: [], has_more: false, first_id: null, last_id: null });
          return readBody(req, () => json(res, { type: "error", error: { type: "not_found_error", message: "Remote control is disabled" } }, 404));
        }
        const [, sessionId, subAction] = sessionMatch;
        if (req.method === "DELETE" || (req.method === "POST" && subAction === "archive")) {
          return readBody(req, () => json(res, { ok: true, id: sessionId }));
        }
        return readBody(req, () => json(res, {
          type: "error",
          error: { type: "not_found_error", message: `Session ${sessionId} not found` },
        }, 404));
      }
      if (handleDesignApi(req, res, url.pathname.replace(/\/+$/, ""))) return;
      if (req.method === "GET" && url.pathname === "/v1/code/github/org-connection/installations-status") {
        return json(res, { installations: [], org_connection: null, connected: false, viewer: null });
      }
      if (req.method === "POST" && url.pathname === "/v1/code/mcp-config/prewarm") {
        return readBody(req, () => json(res, {}));
      }
      if (req.method === "GET" && url.pathname === "/v1/code/repository-trust") {
        return json(res, { repositories: [] });
      }
      if (/^\/v1\/code\/github\//.test(url.pathname)) return json(res, { installations: [] });
    }
    // 非主站域（downloads/assets-proxy 等）：统一走 proxyUpstream，
    // 保留原始主机、写穿缓存、UPSTREAM_MAP 可重定向到本地 fixture。
    return proxyUpstream(req, res, url);
  }

  if (url.pathname.startsWith("/edge-api/")) return mockEdgeApi(req, res, url);

  // i18n：复用仓库与本机录制词表，短 ID 和动态词表按各自契约返回。
  if (MODE !== "passthrough" && runtime.localization && url.pathname.startsWith("/i18n/")) {
    const hit = localI18n(url.pathname);
    if (hit) {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": hit.length,
        "cache-control": "no-store",
      });
      return res.end(hit);
    }
    return json(res, {});
  }

  // claude.ai 上的托管设置/policy 端点（同 api.anthropic.com 的 mock，schema 照解包校验器）
  if (MODE !== "passthrough" && /^\/api\/claude_code\/settings/.test(url.pathname)) {
    const body = JSON.stringify({ uuid: ORG.uuid, settings: {}, content: { entries: {} }, checksum: "local-1" });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      etag: '"local-1"',
      "cache-control": "no-store",
    });
    return res.end(body);
  }
  if (MODE !== "passthrough" && /^\/api\/claude_code\/policy_limits/.test(url.pathname)) {
    return json(res, POLICY_LIMITS);
  }
  if (MODE !== "passthrough" && handleBrowserExtensionPolicyCheck(req, res, url)) {
    return;
  }
  if (MODE !== "passthrough" && /^\/api\/claude_cli\/bootstrap/.test(url.pathname)) {
    return json(res, { client_data: {}, settings: {}, config: {}, enabled: true, environments: [], sessions: [], plugins: [], items: [], data: [] });
  }
  if (MODE !== "passthrough" && /^\/api\/claude_code\/organizations\/[^/]+\/user_settings$/.test(url.pathname)) {
    return handleClaudeCodeUserSettings(req, res);
  }
  if (MODE !== "passthrough" && /^\/api\/claude_code\/organizations\/[^/]+\/plugins\/marketplaces$/.test(url.pathname)) {
    return json(res, { marketplaces: [DIRECTORY_MARKETPLACE] });
  }
  if (MODE !== "passthrough" && /^\/api\/claude_code\//.test(url.pathname)) {
    const body = JSON.stringify({ uuid: ORG.uuid, settings: {}, content: { entries: {} }, checksum: "local-1" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), etag: '"local-1"', "cache-control": "no-store" });
    return res.end(body);
  }

  // 登录页外壳：直接回放录制到的 HTML（200，而不是上游的 302）。
  // 仅 mock 模式；demo 模式的 / 走下面的演示页。
  // / 和 /login 直接跳 /new：回登出态壳会让 app 跑登录/onboarding 流程（join/org-discovery）
  if (MODE === "mock" && ["/", "/login", "/app-unavailable-in-region"].includes(url.pathname)) {
    res.writeHead(302, { location: "/new", "content-length": 0 });
    return res.end();
  }
  // 不看 Accept：Claude 加载主界面 /epitaxy 时不带 text/html，按 isDocNav 判断会漏掉、落到线上兜底。
  if (
    MODE === "mock" && TEMPLATE_SHELL && isMainClaudeHost &&
    req.method === "GET" &&
    !path.extname(url.pathname) &&
    !/^\/(?:api|edge-api|v1|claudeai-rpc)(?:\/|$)/.test(url.pathname)
  ) {
    const shell = addExtensions(TEMPLATE_SHELL);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(shell),
      "cache-control": "no-store",
      ...(url.pathname === "/new" ? { "set-cookie": activeOrgCookies() } : {}),
    });
    return res.end(shell);
  }
  if (MODE === "mock" && url.pathname === "/new") {
    const key = crypto.createHash("sha1").update("claude.ai/login").digest("hex");
    const file = path.join(READ_CACHE, key);
    if (fs.existsSync(file)) {
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": body.length,
        "set-cookie": activeOrgCookies(),
      });
      return res.end(body);
    }
  }

  // ── claudeai-rpc：ConversationService 全部走 conversation-service.mjs ──
  if (url.pathname.startsWith("/claudeai-rpc/")) {
    const method = url.pathname.split("/").pop();
    return readBody(req, (rawBody) => {
      conversationService
        .handle(method, req, res, rawBody)
        .catch((e) => {
          log(`RPC ${method} error${runtime.managed ? "" : `: ${e.message}`}`);
          try {
            if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
            res.end(`rpc error: ${e.message}\n`);
          } catch {}
        });
    });
  }

  const isApi = url.pathname.startsWith("/api/") || url.pathname.startsWith("/v1/");
  if (isApi) {
    if (MODE === "demo" || MODE === "mock") return mockApi(req, res, url);
  }
  if (MODE === "demo" && (url.pathname === "/" || url.pathname === "/login")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(demoHtml);
  }
  if (url.pathname === "/manifest.json") {
    return json(res, { name: "Claude", short_name: "Claude", start_url: "/", display: "standalone", icons: [] });
  }

  // mock 模式：静态资源优先走本地缓存，避免被上游按地区 302
  if (MODE !== "passthrough" && !dataManaged && req.method === "GET") {
    const key = `${hostName}${url.pathname}${url.search}`;
    const cp = cachePathFor(key);
    const docNav = isDocNav(req, url);
    if (fs.existsSync(cp) && fs.existsSync(`${cp}.json`)) {
      try {
        const meta = JSON.parse(fs.readFileSync(`${cp}.json`, "utf8"));
        const cached = fs.readFileSync(cp);
        // 文档导航只允许真外壳通过；桩体/重定向（登出落地页）改走外壳兜底
        if (!docNav || (meta.status === 200 && cached.length >= 4096)) {
          const body = docNav && !meta.headers?.["content-encoding"] ? addExtensions(cached) : cached;
          res.writeHead(meta.status && meta.status < 400 ? 200 : meta.status, {
            ...meta.headers,
            "content-length": body.length,
            "cache-control": "no-store",
          });
          return res.end(body);
        }
      } catch {
        try { fs.unlinkSync(`${cp}.json`); } catch {}
        try { fs.unlinkSync(cp); } catch {}
      }
    }
    if (docNav) return serveDocShell(req, res, url);
  }

  // mock 模式：接口路径回 {}，HTML 路由回 SPA 外壳
  if (MODE === "mock" && !path.extname(url.pathname)) {
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/v1/")) return json(res, {});
    return serveDocShell(req, res, url);
  }
  if (MODE === "passthrough" || MODE === "mock") return proxyUpstream(req, res, url);
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found (demo mode)\n");
}

// 内层 HTTP server：处理解密后的请求（延长 keepAliveTimeout 避免 Chromium 每 5s 空闲重做 CONNECT+TLS 握手）
const inner = http.createServer((req, res) => handle(req, res, req.headers.host));
inner.keepAliveTimeout = 65_000;
inner.headersTimeout = 70_000;

let activeDictationWsConnections = 0;

function rejectUpgrade(socket, status, reason) {
  if (socket.destroyed) return;
  const body = Buffer.from(`${reason}\n`);
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n${body.toString("utf8")}`,
  );
}

function isClaudeHostname(value) {
  if (typeof value !== "string") return false;
  let parsed;
  try {
    parsed = new URL(`https://${value}`);
  } catch {
    return false;
  }
  return !parsed.username && !parsed.password &&
    (!parsed.port || parsed.port === "443") &&
    DICTATION_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
}

function dictationLanguage(requestUrl) {
  let parsed;
  try {
    parsed = new URL(requestUrl, "https://claude.ai");
  } catch {
    return null;
  }
  if (parsed.pathname !== DICTATION_WS_PATH || parsed.search.length > 2048) return null;
  const values = parsed.searchParams.getAll("language");
  if (values.length > 1) return null;
  const raw = (values[0] || "auto").trim().toLowerCase();
  const language = raw.split(/[-_]/, 1)[0];
  return ["auto", "zh", "en", "yue", "ja", "ko"].includes(language) ? language : null;
}

function readDictationReceipt() {
  const receiptPath = path.join(APP_STATE_DIR, "dictation-helper.json");
  try {
    if (!isPrivateFile(fs.lstatSync(receiptPath))) return null;
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    if (
      !Number.isInteger(receipt.port) || receipt.port < 1 || receipt.port > 65535 ||
      typeof receipt.token !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receipt.token)
    ) return null;
    return receipt;
  } catch {
    return null;
  }
}

function expectedWebSocketAccept(key) {
  return crypto.createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
}

function validWebSocketKey(key) {
  if (typeof key !== "string") return false;
  const decoded = Buffer.from(key, "base64");
  return decoded.length === 16 && decoded.toString("base64") === key;
}

function responseUpgradeHeaders(response) {
  let raw = `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage || ""}\r\n`;
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    raw += `${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`;
  }
  return `${raw}\r\n`;
}

function handleDictationUpgrade(req, clientSocket, head) {
  const language = dictationLanguage(req.url || "");
  if (language === null) return rejectUpgrade(clientSocket, "404 Not Found", "not found");
  if (MODE !== "mock" || !runtime.voiceInput) return rejectUpgrade(clientSocket, "503 Service Unavailable", "local dictation is unavailable");
  noteClient();
  if (!isClaudeHostname(req.headers.host)) return rejectUpgrade(clientSocket, "403 Forbidden", "forbidden");
  if (req.headers.origin) {
    let origin;
    try {
      origin = new URL(req.headers.origin);
    } catch {
      return rejectUpgrade(clientSocket, "403 Forbidden", "forbidden");
    }
    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      !DESKTOP_WEB_ORIGINS.has(origin.origin)
    ) {
      return rejectUpgrade(clientSocket, "403 Forbidden", "forbidden");
    }
  }
  const connection = String(req.headers.connection || "").toLowerCase().split(",").map((part) => part.trim());
  const key = req.headers["sec-websocket-key"];
  if (
    req.method !== "GET" ||
    String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
    !connection.includes("upgrade") ||
    req.headers["sec-websocket-version"] !== "13" ||
    !validWebSocketKey(key) ||
    head.length > 64 * 1024
  ) return rejectUpgrade(clientSocket, "400 Bad Request", "invalid websocket request");
  if (activeDictationWsConnections >= MAX_DICTATION_WS_CONNECTIONS) {
    return rejectUpgrade(clientSocket, "503 Service Unavailable", "local dictation is busy");
  }
  const receipt = readDictationReceipt();
  if (!receipt) return rejectUpgrade(clientSocket, "503 Service Unavailable", "local dictation is unavailable");

  activeDictationWsConnections += 1;
  let finished = false;
  let transferredBytes = head.length;
  let idleTimer;
  let durationTimer;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(idleTimer);
    clearTimeout(durationTimer);
    activeDictationWsConnections = Math.max(0, activeDictationWsConnections - 1);
  };
  const request = http.request({
    hostname: "127.0.0.1",
    port: receipt.port,
    method: "GET",
    path: `${DICTATION_HELPER_PATH}?language=${encodeURIComponent(language)}`,
    agent: false,
    headers: {
      host: `127.0.0.1:${receipt.port}`,
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": key,
      "sec-websocket-version": "13",
      "x-codex-plus-dictation-token": receipt.token,
    },
  });
  clientSocket.pause();
  clientSocket.once("close", () => {
    finish();
    request.destroy();
  });
  const fail = () => {
    finish();
    if (!clientSocket.destroyed) rejectUpgrade(clientSocket, "503 Service Unavailable", "local dictation is unavailable");
  };
  request.setTimeout(10000, () => request.destroy());
  request.on("upgrade", (response, helperSocket, helperHead) => {
    request.setTimeout(0);
    if (finished || clientSocket.destroyed) {
      helperSocket.destroy();
      return;
    }
    if (
      response.statusCode !== 101 ||
      String(response.headers.upgrade || "").toLowerCase() !== "websocket" ||
      response.headers["sec-websocket-accept"] !== expectedWebSocketAccept(key)
    ) {
      helperSocket.destroy();
      return fail();
    }
    const closeNow = () => {
      finish();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!helperSocket.destroyed) helperSocket.destroy();
    };
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(closeNow, MAX_DICTATION_WS_IDLE_MS);
      idleTimer.unref?.();
    };
    const accountBytes = (chunk) => {
      transferredBytes += chunk.length;
      if (transferredBytes > MAX_DICTATION_WS_BYTES) {
        closeNow();
        return;
      }
      resetIdleTimer();
    };
    transferredBytes += helperHead.length;
    if (transferredBytes > MAX_DICTATION_WS_BYTES) return closeNow();
    durationTimer = setTimeout(closeNow, MAX_DICTATION_WS_DURATION_MS);
    durationTimer.unref?.();
    resetIdleTimer();
    clientSocket.on("error", closeNow);
    helperSocket.on("error", closeNow);
    clientSocket.once("close", () => {
      finish();
      helperSocket.destroy();
    });
    clientSocket.once("finish", () => {
      finish();
      helperSocket.destroy();
    });
    helperSocket.once("close", () => {
      if (!helperSocket.readableEnded) return closeNow();
      if (!clientSocket.destroyed && !clientSocket.writableEnded) clientSocket.end();
    });
    clientSocket.on("data", accountBytes);
    helperSocket.on("data", accountBytes);
    clientSocket.write(responseUpgradeHeaders(response));
    if (helperHead.length) clientSocket.write(helperHead);
    if (head.length) helperSocket.write(head);
    clientSocket.pipe(helperSocket);
    helperSocket.pipe(clientSocket);
    clientSocket.resume();
  });
  request.on("response", (response) => {
    response.resume();
    fail();
  });
  request.on("error", fail);
  request.end();
}

inner.on("upgrade", (req, clientSocket, head) => {
  if (runtime.managed && isClaudeHostname(req.headers.host)) {
    const url = safeParseUrl(req.url || "/", `https://${req.headers.host || "claude.ai"}`);
    if (!url) {
      return rejectUpgrade(clientSocket, "400 Bad Request", "invalid url");
    }
    if (handleMagpieArtifactsUpgrade(req, clientSocket, head, url, { allowedOrigins: DESKTOP_WEB_ORIGINS })) {
      noteClient();
      return;
    }
  }
  handleDictationUpgrade(req, clientSocket, head);
});

function forwardHttpProxy(req, res, targetUrl) {
  noteClient();
  const port = Number(targetUrl.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return json(res, { error: "Invalid proxy target port" }, 400);
  }
  const normalizedHost = normalizeHostBare(targetUrl.hostname);
  // 防跨站浏览器向本机回环服务发起 CSRF 探测；顶层导航（无 Origin）仍允许本机预览。
  if (isLoopbackHost(normalizedHost) && req.headers.origin !== undefined) {
    return json(res, { error: "Loopback forward proxy origins are not allowed" }, 403);
  }
  if (MITM_HOSTS.test(normalizedHost)) {
    const canonicalHost = targetUrl.port ? `${normalizedHost}:${targetUrl.port}` : normalizedHost;
    res.writeHead(301, { location: `https://${canonicalHost}${targetUrl.pathname}${targetUrl.search}`, "content-length": 0 });
    return res.end();
  }
  const cleanHeaders = withoutHopByHop(req.headers);
  delete cleanHeaders["proxy-connection"];
  cleanHeaders.host = targetUrl.host;
  const useUpstreamProxy = Boolean(UPSTREAM_PROXY && !isLoopbackHost(normalizedHost) && !isLocalNetworkHost(normalizedHost));
  const reqOpts = useUpstreamProxy
    ? {
        host: UPSTREAM_PROXY.hostname.replace(/^\[|\]$/g, ""),
        port: Number(UPSTREAM_PROXY.port || 80),
        method: req.method,
        path: `${targetUrl.origin}${targetUrl.pathname}${targetUrl.search}`,
        timeout: 30_000,
        headers: { ...cleanHeaders, ...upstreamProxyAuth() },
      }
    : {
        hostname: targetUrl.hostname.replace(/^\[|\]$/g, ""),
        port,
        method: req.method,
        path: targetUrl.pathname + targetUrl.search,
        timeout: 30_000,
        headers: cleanHeaders,
      };
  const up = http.request(reqOpts, (upRes) => {
    // 收到上游响应头后解除空闲超时，避免长下载或 SSE 响应在 30s 被掐断。
    up.setTimeout(0);
    if (res.destroyed || res.headersSent) {
      upRes.resume();
      return;
    }
    res.writeHead(upRes.statusCode || 502, streamedResponseHeaders(upRes.headers));
    upRes.on("error", () => res.destroy());
    upRes.pipe(res);
  });
  const abortUp = () => { if (!res.writableEnded) up.destroy(); };
  req.once("aborted", abortUp);
  res.once("close", abortUp);
  up.on("timeout", () => up.destroy(new Error("HTTP proxy timeout")));
  up.on("error", () => {
    if (res.headersSent) return res.destroy();
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad Gateway\n");
  });
  req.pipe(up);
}

// 外层 HTTP server：CONNECT 做 TLS 终止；标准明文 HTTP 正向代理透传给外部站点/内网服务；
// 直连本机监听端口的请求（桌面 CLI 的 ANTHROPIC_BASE_URL 流量）剥掉不兼容字段后转给上游网关。
const outer = http.createServer((req, res) => {
  const isAbsoluteHttpProxy = /^http:\/\//i.test(req.url || "");
  const u = safeParseUrl(req.url, `http://${req.headers.host || "127.0.0.1"}`);
  if (!u) {
    res.writeHead(400, { "content-type": "text/plain" });
    return res.end("bad request\n");
  }
  const targetsOwnListener = isLoopbackHost(u.hostname) && Number(u.port || 80) === listeningPort;
  if (isAbsoluteHttpProxy && !targetsOwnListener) {
    return forwardHttpProxy(req, res, u);
  }
  // 连接器登录的回调是浏览器直接打开的，带不了本地凭据：凭的是登录开始时发出去的随机 state。
  if (req.method === "GET" && u.pathname === CONNECTOR_SIGN_IN_PATH) return connectorSignInCallback(res, u);
  if (runtime.managed && req.headers.origin !== undefined) return json(res, { error: "Browser origins are not allowed" }, 403);
  // 本地 1P Code Projects 的 hearthbot MCP 子进程回环 IPC（使用独立随机 ipcToken 鉴权，严禁浏览器 Origin 访问）。
  if (codeProjects.handleHearthbotIpc(req, res, u)) return;
  if (req.method === "GET" && u.pathname === "/__codex_claude_local/health") return json(res, health());
  // Claude Code CLI 启动时会向 ANTHROPIC_BASE_URL 发无鉴权 HEAD /api/hello 做连通探针，本机直接回 200。
  if (req.method === "HEAD" && u.pathname === "/api/hello") {
    res.writeHead(200, { "cache-control": "no-store" });
    return res.end();
  }
  if (runtime.managed) {
    const bearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice(7) : "";
    const supplied = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : bearer;
    const actual = Buffer.from(supplied);
    const expected = Buffer.from(runtime.key);
    const keyMatches = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    if (!keyMatches && !LOCAL_OAUTH_TOKENS.has(supplied)) {
      return json(res, { error: "Local gateway authorization required" }, 403);
    }
  }
  noteClient();
  const fwd = (body) => forwardGateway(req, res, u.pathname + u.search, body);
  if (req.method === "GET" && u.pathname === "/v1/models") return json(res, modelList(runtime));
  if (req.method === "POST" && u.pathname === "/v1/messages") {
    return readBody(req, fwd);
  }
  // Artifacts & Code Projects：CLI/Code 直连本机端口时也可使用（外层已过 Bearer 鉴权）。
  if (
    req.method === "POST" &&
    (u.pathname === "/api/artifacts/mcp" ||
      u.pathname === "/v1/code/mcp/ccr-artifacts" ||
      u.pathname === "/v1/mcp/mcpsrv_2cd180e1-ecb6-5156-82c8-41224ae6346e")
  ) {
    return serveArtifactsMcp(req, res, u, (u.hostname || "127.0.0.1").toLowerCase());
  }
  if (req.method === "GET" && u.pathname === "/v1/mcp_servers") {
    return json(res, mcpServersListPayload());
  }
  if ((req.method === "GET" || req.method === "HEAD") && u.pathname.startsWith("/__claude_local/artifacts")) {
    if (artifactService.handleLocalApi(req.method, u, req, res)) return;
    if (/^\/__claude_local\/artifacts\/[^/]+\/raw$/.test(u.pathname)) return json(res, { error: "not_found" }, 404);
  }
  if (artifactService.handleFrameApi(req.method, u, req, res)) return;
  if (codeProjects.handleRequest(req, res, u, u.pathname.replace(/\/+$/, ""))) return;
  if (req.method === "GET" && u.pathname === "/__codex_claude_local/remote") {
    const info = remoteBridge?.pairingInfo();
    return json(res, info ? { enabled: true, ...info } : { enabled: false });
  }
  if (remoteBridge?.handleBridgeApi(req, res, u, `http://127.0.0.1:${listeningPort}`)) return;
  if (isTelemetryPath(u.pathname)) {
    return readBody(req, () => json(res, {}));
  }
  if (/^\/api\/eval(?:-authed)?\//.test(u.pathname)) {
    return readBody(req, () => json(res, evalFeaturesPayload()));
  }
  // 会话 apiHost=127.0.0.1:8899 时，托管设置/policy 也会打到这里：本地 mock，别转 magpie
  if (/^\/api\/claude_cli\/bootstrap/.test(u.pathname)) {
    return json(res, { client_data: {}, settings: {}, config: {}, enabled: true, environments: [], sessions: [], plugins: [], items: [], data: [] });
  }
  if (u.pathname === "/api/directory/plugins" || /^\/api\/organizations\/[^/]+\/directory\/plugins$/.test(u.pathname)) {
    return json(res, EMPTY_PLUGIN_DIRECTORY);
  }
  if (/\/dxt\/(?:extensions|installable_extensions)$/.test(u.pathname)) {
    return json(res, { entries: [], total: 0 });
  }
  if (/^\/api\/claude_code\/policy_limits/.test(u.pathname)) {
    return json(res, POLICY_LIMITS);
  }
  if (handleBrowserExtensionPolicyCheck(req, res, u)) {
    return;
  }
  if (/^\/api\/claude_code\/organizations\/[^/]+\/user_settings$/.test(u.pathname)) {
    return handleClaudeCodeUserSettings(req, res);
  }
  if (/^\/api\/claude_code\/organizations\/[^/]+\/plugins\/marketplaces$/.test(u.pathname)) {
    return json(res, { marketplaces: [DIRECTORY_MARKETPLACE] });
  }
  if (/^\/api\/claude_code\//.test(u.pathname)) {
    const body = JSON.stringify({ uuid: ORG.uuid, settings: {}, content: { entries: {} }, checksum: "local-1" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), etag: '"local-1"', "cache-control": "no-store" });
    return res.end(body);
  }
  if (req.method === "POST" && u.pathname === "/v1/messages/count_tokens") {
    return readBody(req, (raw) => json(res, { input_tokens: estimateMessageTokens(raw), context_management: null }));
  }
  // 其余 HTTP 请求（GET/POST 等）原样转发 magpie
  return readBody(req, fwd);
});
outer.keepAliveTimeout = 65_000;
outer.headersTimeout = 70_000;

const MITM_HOSTS = runtime.managed
  ? /(^|\.)(claude\.ai|claude\.com|anthropic\.com|claudeusercontent\.com)$/i
  : /(^|\.)(claude\.ai|claude\.com|anthropic\.com|claudeusercontent\.com|ccbobi\.com)$/i;

const PASS_THROUGH_CONNECT_TIMEOUT_MS = 15_000;

// 非 claude 域名的 TCP 隧道。Claude 被 --proxy-server 指到本代理后，这些域名（统计、错误上报、
// 第三方 CDN 等）也都经过这里：
// - Claude 一侧关闭（含 RST）或任一侧出错：两侧立即一起关。只看上游出错会把上游连接一直留着。
// - 上游正常关闭：交给 pipe 把剩余数据写完再关 Claude 一侧，不截断。
// - 连不上的目标限时放弃；Claude 先放弃时同时取消还没连上的连接，不在后台继续连。
// - 配了出站代理时经它 CONNECT：系统代理对 Claude 已失效，直连在受限网络里连不上，越积越多。
function passThrough(clientSocket, host, port, head) {
  let upstream = null;
  let pending = null;
  let open = false;
  let done = false;
  const teardown = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    pending?.destroy();
    upstream?.destroy();
    clientSocket.destroy();
  };
  const timer = setTimeout(teardown, PASS_THROUGH_CONNECT_TIMEOUT_MS);
  clientSocket.once("close", teardown);
  // CONNECT 交过来的 socket 没人读，Claude 断开时这里收不到 FIN/RST。隧道建好前先读着：
  // 早到的数据暂存，建好后补发；Claude 在这期间关掉就立刻取消。
  const early = [];
  let earlyBytes = 0;
  const onEarlyData = (chunk) => {
    earlyBytes += chunk.length;
    if (earlyBytes > MAX_REQUEST_BODY_BYTES) return teardown();
    early.push(chunk);
  };
  const onEarlyEnd = () => teardown();
  clientSocket.on("data", onEarlyData);
  clientSocket.once("end", onEarlyEnd);
  const attach = (socket) => {
    upstream = socket;
    socket.on("error", teardown);
    socket.once("close", (hadError) => {
      if (hadError || !open) teardown();
    });
  };
  const established = (upstreamHead) => {
    if (done) return;
    open = true;
    clearTimeout(timer);
    clientSocket.off("data", onEarlyData);
    clientSocket.off("end", onEarlyEnd);
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (upstreamHead?.length) clientSocket.write(upstreamHead);
    if (head?.length) upstream.write(head);
    for (const chunk of early) upstream.write(chunk);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  };

  if (UPSTREAM_PROXY && !isLocalNetworkHost(host)) {
    const authority = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
    pending = http.request({
      host: UPSTREAM_PROXY.hostname,
      port: Number(UPSTREAM_PROXY.port || 80),
      method: "CONNECT",
      path: authority,
      headers: { host: authority, ...upstreamProxyAuth() },
    });
    pending.once("connect", (response, socket, upstreamHead) => {
      pending = null;
      attach(socket);
      if (response.statusCode !== 200) return teardown();
      established(upstreamHead);
    });
    pending.once("error", teardown);
    pending.end();
    return;
  }
  const dialHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  attach(net.connect(port, dialHost, () => established()));
}

function parseConnectAuthority(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  let host = "";
  let portStr = "443";
  if (text.startsWith("[")) {
    const closeIdx = text.indexOf("]");
    if (closeIdx <= 1) return null;
    host = text.slice(1, closeIdx);
    if (!net.isIPv6(host)) return null;
    const rest = text.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(":")) return null;
      portStr = rest.slice(1);
    }
  } else {
    const colonIdx = text.lastIndexOf(":");
    if (colonIdx > 0) {
      host = text.slice(0, colonIdx);
      portStr = text.slice(colonIdx + 1);
    } else {
      host = text;
    }
    if (!host || /[\s:\[\]@/?#]/.test(host)) return null;
  }
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

outer.on("connect", (req, clientSocket, head) => {
  noteClient();
  clientSocket.on("error", () => {});
  const parsed = parseConnectAuthority(req.url);
  if (!parsed) {
    clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  const { host, port } = parsed;
  // 非 claude 域名：TCP 直通，不终止 TLS（保证 CDN / 其他服务不受影响）
  if (!MITM_HOSTS.test(normalizeHostBare(host))) {
    log(`PASS-THROUGH CONNECT ${host}:${port}`);
    return passThrough(clientSocket, host, port, head);
  }
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  const tlsSocket = new tls.TLSSocket(clientSocket, {
    isServer: true,
    secureContext: ctx,
    requestCert: false,
  });
  tlsSocket.setNoDelay?.(true);
  tlsSocket.on("error", () => {});
  if (head?.length) tlsSocket.unshift(head);
  inner.emit("connection", tlsSocket);
});

const DISK_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DISK_CACHE_MAX_BYTES = 300 * 1024 * 1024;
const DISK_CACHE_TARGET_BYTES = 240 * 1024 * 1024;

async function evictStaleDiskCache(cacheDir) {
  if (!cacheDir) return;
  try {
    const entries = await fs.promises.readdir(cacheDir, { withFileTypes: true });
    const protectedKeys = new Set();
    for (const dirName of [".dictation-drain-backup", ".dictation-start-backup"]) {
      try {
        for (const name of await fs.promises.readdir(path.join(cacheDir, dirName))) {
          if (!name.startsWith(".")) protectedKeys.add(name.replace(/\.json$/, ""));
        }
      } catch {}
    }
    const items = [];
    let totalBytes = 0;
    const nowMs = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".") || entry.name.endsWith(".json")) continue;
      if (protectedKeys.has(entry.name)) continue;
      const filePath = path.join(cacheDir, entry.name);
      try {
        const st = await fs.promises.stat(filePath);
        totalBytes += st.size;
        items.push({ filePath, metaPath: `${filePath}.json`, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    // 迟滞淘汰：超过上限后一直清理直到回落到目标水位，避免刚好卡在上限线上频繁触发淘汰。
    let trimmingBudget = totalBytes > DISK_CACHE_MAX_BYTES;
    for (const item of items) {
      const expired = nowMs - item.mtimeMs > DISK_CACHE_MAX_AGE_MS;
      if (trimmingBudget && totalBytes <= DISK_CACHE_TARGET_BYTES) trimmingBudget = false;
      if (!expired && !trimmingBudget) break;
      try {
        await fs.promises.unlink(item.filePath);
        await fs.promises.unlink(item.metaPath).catch(() => {});
        totalBytes -= item.size;
      } catch {}
    }
  } catch {}
}

const DISK_CACHE_EVICT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const liveSessionSync = runtime.managed && process.env.CLAUDE_LOCAL_DISABLE_LIVE_SYNC !== "1"
  ? startLiveSessionSync({
      stateDir: READY_FILE ? path.dirname(READY_FILE) : here,
      isClientActive: () => lastClientMs > 0 && Date.now() - lastClientMs < 10 * 60_000,
    })
  : null;

const diskCacheEvictTimer = runtime.managed && CACHE_DIR
  ? setTimeout(() => { evictStaleDiskCache(CACHE_DIR).catch(() => {}); }, 15_000)
  : null;
diskCacheEvictTimer?.unref?.();
const diskCacheEvictInterval = runtime.managed && CACHE_DIR
  ? setInterval(() => { evictStaleDiskCache(CACHE_DIR).catch(() => {}); }, DISK_CACHE_EVICT_INTERVAL_MS)
  : null;
diskCacheEvictInterval?.unref?.();

outer.listen(PORT, "127.0.0.1", () => {
  listeningPort = outer.address().port;
  writeReady();
  console.log(`[${now()}] claude-local proxy: 127.0.0.1:${listeningPort}  mode=${MODE}`);
});

const clientSockets = new Set();
outer.on("connection", (socket) => {
  socket.setNoDelay?.(true);
  clientSockets.add(socket);
  socket.once("close", () => clientSockets.delete(socket));
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(readyWriteTimer);
  if (diskCacheEvictTimer) clearTimeout(diskCacheEvictTimer);
  if (diskCacheEvictInterval) clearInterval(diskCacheEvictInterval);
  liveSessionSync?.stop();
  codeProjects.shutdown();
  stateStore.flush();
  directAgent.destroy();
  tunnelAgent?.destroy();
  gatewayHttpAgent.destroy();
  gatewayHttpsAgent.destroy();
  gatewayTunnelAgent?.destroy();
  backendHost?.stopAll();
  frameAssets?.close();
  officialAssets?.close();
  remoteBridge?.close();
  outer.close(() => process.exit(0));
  for (const socket of clientSockets) socket.destroy();
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
if (runtime.managed) {
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}
