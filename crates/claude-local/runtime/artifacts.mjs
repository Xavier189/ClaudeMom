// Artifacts：本地 typed-artifact 存储、frame 页面/运行时、以及给模型的 artifact 工具。
//
// 官方 Claude Desktop 的 artifact 能力分三层：
//   1. 存储：<Claude>/typed-artifacts/<账号8位>/<组织8位>/<uuid>/{desktop.json,artifact.json,blobs/*}
//   2. 页面：/code/artifact/<uuid>（frame-shell.html）+ <uuid>.claudeusercontent.com/_f/<ver>/*
//   3. 工具：/api/artifacts/mcp 上的 claude-artifacts MCP（create_from_type / publish_version …）
//
// frame 运行时与类型应用优先直接从本机 Claude Desktop 的 app.asar（resources/frame/）只读加载，
// 并支持 <ClaudeMom 状态目录>/frame-runtime/ 作为可选本地覆写；仓库不分发任何官方资源。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 官方内置类型。slug 是类型 UUID，前端用 slug 建实例，不要写成 "design"。 */
const TYPES = {
  design: {
    slug: "bcd2878f-a88d-4094-a616-8e39d8a5fd8a",
    title: "Design",
    icon: "Palette",
    tint: "violet",
    icon_key: "palette",
    favicon: "\u{1F3A8}",
    description: "Design canvas for websites, landing pages, screens, UI mockups, wireframes, posters, visual social posts, visuals, ads, invites and digital media: live artboards laid out on a canvas.",
  },
  slides: {
    slug: "3e9dc3d6-8a10-4143-ac0b-5af4f2b03a61",
    title: "Slides",
    icon: "Slides",
    tint: "yellow",
    icon_key: "slides",
    favicon: "\u{1F4FD}\u{FE0F}",
    description: "Presentation decks: 16:9 or 4:3 slides to present, page through and download.",
  },
  docs: {
    slug: "c8f0b311-af6a-4d22-a07b-61eb818fc35d",
    title: "Docs",
    icon: "File",
    tint: "blue",
    icon_key: "file",
    favicon: "\u{1F4C4}",
    description: "Editable docs — documents, reports, plans, memos, briefs that people and Claude read and edit together.",
  },
  design_system: {
    slug: "23336be2-ea67-47fa-abc1-ead8c645a326",
    title: "Design System",
    icon: "Palette",
    tint: "violet",
    icon_key: "palette",
    favicon: "\u{1F3A8}",
    description: "Reusable design systems: colors, typography, spacing, tokens, and components applied across designs and slides.",
  },
};

const TYPE_BY_SLUG = new Map(Object.entries(TYPES).map(([name, type]) => [type.slug, { name, ...type }]));
const TYPE_ALIASES = new Map([
  ["design-system", "design_system"],
  ["designsystem", "design_system"],
  ["design system", "design_system"],
  ["design_systems", "design_system"],
  ["design-systems", "design_system"],
  ["design systems", "design_system"],
  ["1e573998-cfe9-4209-be31-18596f11217d", "design_system"], // staging slug
  ["pages", "docs"],
  ["doc", "docs"],
  ["e015270b-7cc2-40a9-b8eb-9fa85bd8d33d", "docs"], // staging slug
  ["18da19e7-3bf2-4717-b333-9fcd4dd08304", "design"], // staging slug
  ["5f2af361-2827-4891-afd7-5c5a0d5c7b66", "slides"], // staging slug
]);
const DEFAULT_TYPE = "design";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_ARTIFACT_VERSIONS = 256;
const MAX_ARTIFACT_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ARTIFACT_BLOB_BYTES = 256 * 1024 * 1024;
const MAX_ARTIFACT_FILES_PER_VERSION = 5_000;
const TYPE_DEFAULTS_FILE = "_type_defaults.json";
const NO_USER_DEFAULT_NOTE = "This user has chosen to have no default for this type.";

function typeOf(name) {
  return TYPES[name] ? { name, ...TYPES[name] } : { name: DEFAULT_TYPE, ...TYPES[DEFAULT_TYPE] };
}

function typeBySlug(slug, fallback = DEFAULT_TYPE) {
  const key = String(slug || "").trim().toLowerCase();
  if (TYPES[key]) return key;
  const hit = TYPE_BY_SLUG.get(key);
  if (hit) return hit.name;
  const alias = TYPE_ALIASES.get(key);
  return alias || fallback;
}

/** 短 id：官方 URL 里 22 位十六进制（uuid 去掉连字符的前 22 位）。 */
export function frameShortId(uuid) {
  return String(uuid).replace(/-/g, "").slice(0, 22);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58Uuid(value) {
  if (typeof value !== "string" || value.length < 16 || value.length > 24) return null;
  let num = 0n;
  for (const ch of value) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    num = num * 58n + BigInt(digit);
  }
  const hex = num.toString(16).padStart(32, "0");
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 由 uuid / hex 短 id / Base58 短 id（Claude Code 2.1.355 `/artifact/<base58>`）找回 store 里真实存在的目录名。
 * 只返回 names 里的值或 null，绝不回传调用方输入；前缀命中多于 1 项时视为歧义返回 null，
 * 避免短前缀误删/误改其他作品。
 */
export function resolveId(names, value) {
  const raw = String(value || "");
  if (!raw || /[\\/\x00-\x1f\x7f]/.test(raw) || raw.includes("..")) return null;
  if (names.includes(raw)) return raw;
  if (/^[0-9a-f-]+$/i.test(raw)) {
    const needle = raw.replace(/-/g, "").toLowerCase();
    if (needle.length < 8) return null;
    const matches = names.filter((name) => name.replace(/-/g, "").toLowerCase().startsWith(needle));
    return matches.length === 1 ? matches[0] : null;
  }
  const decoded = decodeBase58Uuid(raw);
  if (decoded) {
    const needle = decoded.toLowerCase();
    const hit = names.find((name) => name.toLowerCase() === needle);
    if (hit) return hit;
  }
  return null;
}

function typeIndexPath(typeName) {
  switch (typeName) {
    case "design":
      return "project/canvas.json";
    case "slides":
      return "project/deck.json";
    case "design_system":
      return "project/design-system.json";
    case "docs":
      return "project/index.md";
    default:
      return "project/index.html";
  }
}

function decodeDataUri(uri) {
  const match = String(uri || "").match(/^data:([^;,]*)(;base64)?,(.*)$/s);
  if (!match) return null;
  const contentType = match[1] ? match[1].trim() : "";
  const isBase64 = Boolean(match[2]);
  const payload = match[3] || "";
  try {
    const buffer = isBase64
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload), "utf8");
    if (buffer.length > MAX_BODY_BYTES) return null;
    return { buffer, contentType };
  } catch {
    return null;
  }
}

function normalizePublishFilesArg(filesArg) {
  if (Array.isArray(filesArg)) return { files: filesArg, extraRemove: [] };
  if (!filesArg || typeof filesArg !== "object") return { files: [], extraRemove: [] };
  const files = [];
  const extraRemove = [];
  for (const [key, val] of Object.entries(filesArg)) {
    if (val === null) {
      extraRemove.push(key);
    } else if (typeof val === "string") {
      files.push(path.isAbsolute(val) ? { as: key, path: val } : { as: key, content: val });
    } else if (val && typeof val === "object") {
      files.push({ as: key, ...val });
    }
  }
  return { files, extraRemove };
}

function readLocalPublishFile(diskPath) {
  if (typeof diskPath !== "string" || !path.isAbsolute(diskPath)) {
    throw new Error(`invalid local file path: ${diskPath}`);
  }
  let stat;
  try {
    stat = fs.statSync(diskPath);
  } catch (err) {
    throw new Error(`local file not readable: ${diskPath} (${err?.code || err?.message || "ENOENT"})`);
  }
  if (!stat.isFile()) {
    throw new Error(`local path is not a regular file: ${diskPath}`);
  }
  if (stat.size > MAX_BODY_BYTES) {
    throw new Error(`local file exceeds ${MAX_BODY_BYTES} bytes limit: ${diskPath}`);
  }
  return fs.readFileSync(diskPath);
}

/** 校验并规范相对路径：拒绝 ..、.、盘符、绝对路径、反斜杠、空段与控制字符。 */
function sanitizeRelPath(input) {
  const raw = String(input || "").replace(/^\/+/, "");
  if (!raw || /[\x00-\x1f\x7f\\]/.test(raw) || /^[a-zA-Z]:/.test(raw) || path.isAbsolute(raw)) {
    return null;
  }
  const parts = raw.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function safeDiskPath(baseDir, relPath) {
  if (!baseDir) return null;
  const clean = sanitizeRelPath(relPath);
  if (!clean) return null;
  const root = path.resolve(baseDir);
  const full = path.resolve(root, clean);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function bareMime(ct) {
  const raw = String(ct || "application/octet-stream").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9]{1,24}\/[a-z0-9.+-]{1,80}$/.test(raw) ? raw : "application/octet-stream";
}

function isTextContentType(ct) {
  const base = bareMime(ct);
  return (
    base.startsWith("text/") ||
    base === "application/json" ||
    base === "application/javascript" ||
    base === "application/xml" ||
    base === "image/svg+xml" ||
    base.endsWith("+json") ||
    base.endsWith("+xml")
  );
}

function resolveUploadEncoding(explicitEncoding, contentType, hasBytesField = false) {
  if (explicitEncoding === "base64" || hasBytesField) return "base64";
  if (explicitEncoding === "utf8" || explicitEncoding === "utf-8") return "utf8";
  if (contentType && !isTextContentType(contentType)) return "base64";
  return "utf8";
}

function blankBoardHtml() {
  return '<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body>\n<x-dc>\n  <helmet><style>html, body { margin: 0; height: 100%; } body { background: #ffffff; }</style></helmet>\n  <section class="stage" style="width:100%;height:100vh"></section>\n</x-dc>\n</body>\n</html>\n';
}

function blankCanvas(title, createdAt) {
  const board = "Artboard-1.dc.html";
  return {
    v: 3,
    attachments: {},
    boards: { [board]: { h: 600, title: "Artboard 1", w: 800, x: 0, y: 0 } },
    createdOnFiles: { at: createdAt || "2026-01-01T00:00:00.000Z", v: 1 },
    designSystems: [],
    launch: {},
    notes: {},
    order: [board],
    pages: [],
    title: title || "Design",
  };
}

function blankDesignSystemJson(title) {
  return {
    v: 1,
    title: title || "Design System",
    namespace: String(title || "design-system").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "design-system",
    tokens: "project/tokens.json",
  };
}

function blankDesignSystemTokens(title) {
  return {
    name: title || "Design System",
    color: {
      themes: [
        {
          id: "light",
          name: "Light",
          tokens: {
            background: "#faf9f5",
            surface: "#ffffff",
            text: "#1f1e1d",
            accent: "#b4472e",
          },
        },
      ],
    },
  };
}

const VIEWER_PRIMARY_RE = /^\/(?:code\/(?:artifact|frame)|artifact)\/([^/?#]+)\/?$/;
const VIEWER_TYPED_RE = /^\/(?:docs|slides|motion|sheets)\/([^/?#]+)\/?$/i;
const TRAILING_UUID_RE = /(?:^|-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TRAILING_SHORT_HEX_RE = /(?:^|-)([0-9a-f]{22})$/i;

/** 从 vanity-slug（如 `my-design-<uuid>`）、Base58 短 id 或裸 id 中剥离出真实候选 id。 */
function stripVanitySlug(segment) {
  const raw = String(segment || "").trim();
  if (!raw) return "";
  if (/^[0-9a-f-]+$/i.test(raw)) return raw;
  if (decodeBase58Uuid(raw)) return raw;
  const uuidMatch = TRAILING_UUID_RE.exec(raw);
  if (uuidMatch) return uuidMatch[1];
  const shortMatch = TRAILING_SHORT_HEX_RE.exec(raw);
  if (shortMatch) return shortMatch[1];
  return raw;
}

/** 从查看器路径（支持 /code/artifact/<id>、/code/frame/<id>、/artifact/<short|base58> 及类型路由、可选末尾斜杠与 vanity 前缀）提取候选 id。 */
export function extractViewerArtifactId(pathname, { allowTypedRoutes = false } = {}) {
  const cleanPath = String(pathname || "").split(/[?#]/, 1)[0];
  let match = VIEWER_PRIMARY_RE.exec(cleanPath);
  if (!match && allowTypedRoutes) match = VIEWER_TYPED_RE.exec(cleanPath);
  if (!match) return null;
  let segment = match[1];
  try {
    segment = decodeURIComponent(segment);
  } catch {
    return null;
  }
  const candidate = stripVanitySlug(segment);
  if (/^[0-9a-f-]{8,36}$/i.test(candidate)) return candidate;
  if (decodeBase58Uuid(candidate)) return candidate;
  return null;
}

/** 从 URL、cart_<uuid>、vanity slug、Base58 短 id 或裸 id 里提取候选标识，再交给 resolveId 做严格校验。 */
function normalizeIdCandidate(value) {
  let raw = String(value || "").trim();
  if (!raw) return "";
  const urlMatch = raw.match(/\/(?:code\/(?:artifact|frame)|artifact|docs|slides|motion|sheets)\/([^/?#]+)(?:\/?(?:[?#]|$))/i);
  if (urlMatch) raw = urlMatch[1];
  if (raw.toLowerCase().startsWith("cart_")) raw = raw.slice(5);
  return stripVanitySlug(raw);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 无外部依赖的标准 ZIP（STORE 模式，UTF-8 文件名），供本地作品导出下载。 */
export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const cleanName = sanitizeRelPath(entry.path);
    if (!cleanName) continue;
    const nameBuf = Buffer.from(cleanName, "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ""), "utf8");
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const count = centralParts.length / 2;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function contentDispositionAttachment(rawName, fallbackName = "artifact.zip") {
  const cleaned = String(rawName || "")
    .replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || fallbackName;
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/^[_.\s-]+|[_.\s-]+$/g, "") || fallbackName;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function mimeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

/**
 * @param {object} options
 * @param {string} options.artifactRoot  typed-artifacts 根（通常 <APPDATA>/Claude/typed-artifacts/<acct8>/<org8>）
 * @param {string} [options.frameRoot]   可选：用户自定义或录制的 frame 运行时根（<state>/frame-runtime）
 * @param {string} [options.origin]      对外 origin（默认 https://claude.ai）
 * @param {object} [options.officialAssets] 只读的 ion-dist.asar（取 frame-shell.html）
 * @param {object} [options.frameAssets]    只读的 app.asar resources/frame/（开箱即用的运行时与类型应用）
 * @param {{uuid?:string, name?:string, email?:string}} [options.localAccount] 本地身份（perm/user-resolve 用）
 * @param {(line: string) => void} [options.log]
 */
export function createArtifactService({
  artifactRoot,
  frameRoot = "",
  origin = "https://claude.ai",
  officialAssets = null,
  frameAssets = null,
  localAccount = null,
  localOrg = null,
  log = () => {},
}) {
  const LOCAL_ACCOUNT = {
    uuid: String(localAccount?.uuid || "00000000-0000-0000-0000-000000000000"),
    name: String(localAccount?.name || "You"),
    email: String(localAccount?.email || "you@local"),
  };
  const LOCAL_ORG_UUID = String(localOrg?.uuid || "11111111-1111-4111-8111-111111111111");
  const FRAME_ORIGINS = origin === "https://claude.ai" ? ["https://claude.ai", "https://claude.com"] : [origin];

  // 官方 Frame 能力描述符（对齐 app.asar frameLocalWorker.js ul 映射）。
  const CAPABILITY_DESCRIPTORS = {
    self: { carriesToken: true, policy: "none" },
    artifact: { carriesToken: true, policy: "none" },
    user: { carriesToken: true, policy: "none" },
    db: { carriesToken: true, policy: "none" },
    room: { carriesToken: false, policy: "none" },
    assets: { carriesToken: true, policy: "none" },
    sample: { carriesToken: true, policy: "prompt-at-first-use" },
    mcp: { carriesToken: true, policy: "prompt-at-first-use" },
    downloads: { carriesToken: false, policy: "per-use-confirm" },
    network: { carriesToken: false, policy: "none" },
    comments: { carriesToken: true, policy: "prompt-at-first-use" },
    embed: { carriesToken: false, policy: "none" },
    paste: { carriesToken: false, policy: "per-use-confirm" },
    dictation: { carriesToken: false, policy: "prompt-at-first-use" },
    call: { carriesToken: false, policy: "prompt-at-first-use" },
    tts: { carriesToken: false, policy: "none" },
    flags: { carriesToken: false, policy: "none" },
    ui: { carriesToken: false, policy: "none" },
  };

  function frameTokenMac(parts) {
    return crypto.createHash("sha256").update(parts.join("|")).digest("base64url").slice(0, 24);
  }

  function mintAssetToken(id, ver) {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const mac = frameTokenMac(["asset", id, ver, LOCAL_ORG_UUID, LOCAL_ACCOUNT.uuid, String(exp)]);
    return `${mac}.${LOCAL_ORG_UUID}.${LOCAL_ACCOUNT.uuid}.${exp}`;
  }

  function mintCapToken(id, cap) {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const mac = frameTokenMac(["c", "s", cap, id, LOCAL_ORG_UUID, LOCAL_ACCOUNT.uuid, String(exp)]);
    return `s.${mac}.${exp}`;
  }

  function mintConsentToken(id) {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const mac = frameTokenMac(["c", "", "consent", id, LOCAL_ORG_UUID, LOCAL_ACCOUNT.uuid, String(exp)]);
    return `${mac}.${exp}`;
  }

  function mintViewerToken(id) {
    return frameTokenMac(["viewer", id, LOCAL_ORG_UUID, LOCAL_ACCOUNT.uuid]);
  }

  function normalizeCapabilities(id, rawCaps) {
    const out = {};
    if (!rawCaps || typeof rawCaps !== "object") return out;
    for (const [name, rawVal] of Object.entries(rawCaps)) {
      // 已经归一化过的模板条目直接补 token 后保留。
      if (rawVal && typeof rawVal === "object" && "config" in rawVal && "policy" in rawVal) {
        const desc = CAPABILITY_DESCRIPTORS[name];
        const entry = { ...rawVal };
        if (desc?.carriesToken && !entry.token && !entry.optional) {
          entry.token = mintCapToken(id, name);
        }
        out[name] = entry;
        continue;
      }
      const desc = CAPABILITY_DESCRIPTORS[name];
      if (!desc) continue;
      const cfg = rawVal === true || rawVal == null || typeof rawVal !== "object" ? {} : { ...rawVal };
      let normalizedCfg = cfg;
      if (name === "db") {
        normalizedCfg = {
          poll: { visibleMs: 30_000, hiddenMs: 1_800_000 },
          limits: { maxStreams: 64, maxFilters: 10, maxLimit: 1000, maxDocuments: 10_000 },
          stream: false,
          offline: false,
          ...(Array.isArray(cfg.rules) ? { rules: cfg.rules } : {}),
        };
      } else if (name === "room") {
        normalizedCfg = {
          limits: { maxBytes: 4096, presenceHz: 30, keepaliveMs: 20_000, silenceMs: 150_000, maxPeers: 256 },
          ...(cfg.topics && typeof cfg.topics === "object" ? { topics: cfg.topics } : {}),
        };
      }
      const isComposerOnlyComments = name === "comments" && cfg.composer_only === true;
      const carriesToken = isComposerOnlyComments ? false : desc.carriesToken;
      const policy = isComposerOnlyComments ? "none" : desc.policy;
      out[name] = {
        config: normalizedCfg,
        policy,
        ...(carriesToken ? { token: mintCapToken(id, name) } : {}),
      };
    }
    return out;
  }

  let cachedRuntimeManifest = undefined;
  function readParsedRuntimeManifest() {
    if (cachedRuntimeManifest !== undefined) return cachedRuntimeManifest;
    const raw = frameAssets?.readRuntimeManifest?.();
    if (!raw?.body) {
      cachedRuntimeManifest = null;
      return null;
    }
    try {
      cachedRuntimeManifest = JSON.parse(raw.body.toString("utf8"));
    } catch {
      cachedRuntimeManifest = null;
    }
    return cachedRuntimeManifest;
  }

  const cachedKernelScripts = new Map();
  function readKernelScript(manifest, contract) {
    if (!manifest || typeof manifest !== "object") return "";
    const isLegacy01 = typeof contract === "string" && /^0\.1\./.test(contract);
    const kernelFile = (isLegacy01 && typeof manifest["kernel-0.1.x"] === "string")
      ? manifest["kernel-0.1.x"]
      : manifest.kernel;
    if (typeof kernelFile !== "string" || !/^[A-Za-z0-9._-]+\.js$/.test(kernelFile)) return "";
    if (cachedKernelScripts.has(kernelFile)) return cachedKernelScripts.get(kernelFile);
    const asset = frameAssets?.readRuntime?.(`_runtime/${kernelFile}`);
    let script = "";
    if (asset?.body?.length) {
      const code = asset.body.toString("utf8").trim();
      if (code && !/<\/script/i.test(code) && !code.includes("<!--")) {
        script = `<script>${code}</script>`;
      }
    }
    cachedKernelScripts.set(kernelFile, script);
    return script;
  }

  function buildFramePreambleScript(manifest, { contract = "", cred = null } = {}) {
    const payload = { v: 1 };
    if (cred) payload.cred = cred;
    if (typeof contract === "string" && /^\d+\.\d+\.\d+/.test(contract)) payload.contract = contract;
    payload.origins = FRAME_ORIGINS;
    if (manifest && typeof manifest === "object") {
      if (manifest.capabilities) payload.capabilities = manifest.capabilities;
      if (manifest.transforms) payload.transforms = manifest.transforms;
      if (manifest.comments) payload.comments = manifest.comments;
      if (manifest.translate) payload.translate = manifest.translate;
    }
    const serialized = JSON.stringify(payload)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026");
    if (!serialized || /<\/script/i.test(serialized) || serialized.includes("<!--")) {
      return '<script>window.__FRAME_PREAMBLE={"v":1}</script>';
    }
    return `<script>window.__FRAME_PREAMBLE=${serialized}</script>`;
  }

  /**
   * 为 /_f/<ver>/* 返回的类型 HTML（如 design/index.html、slides/index.html）注入
   * window.__FRAME_PREAMBLE 与内联 Frame Runtime Kernel（对齐官方 frameLocalWorker.js），
   * 使 window.claude.self / window.claude.hot 等能力在应用脚本执行前就绪。
   */
  function injectFrameRuntime(htmlBody, { contract = "", cred = "query" } = {}) {
    const html = Buffer.isBuffer(htmlBody) ? htmlBody.toString("utf8") : String(htmlBody || "");
    if (!html || html.includes("window.__FRAME_PREAMBLE")) return Buffer.from(html, "utf8");
    const manifest = readParsedRuntimeManifest();
    const preamble = buildFramePreambleScript(manifest, { contract, cred });
    const kernel = readKernelScript(manifest, contract);
    const injection = preamble + kernel;
    const headMatch = /<head\b[^>]*>/i.exec(html);
    if (headMatch) {
      const idx = headMatch.index + headMatch[0].length;
      return Buffer.from(html.slice(0, idx) + injection + html.slice(idx), "utf8");
    }
    const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
    if (doctypeMatch) {
      const idx = doctypeMatch.index + doctypeMatch[0].length;
      return Buffer.from(html.slice(0, idx) + injection + html.slice(idx), "utf8");
    }
    return Buffer.from(injection + html, "utf8");
  }

  // ── 存储 ───────────────────────────────────────────────────
  function storeRoot() {
    return artifactRoot;
  }

  function names() {
    try {
      return fs
        .readdirSync(artifactRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^[0-9a-f-]+$/i.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  function dirOf(id) {
    return path.join(artifactRoot, id);
  }

  function metaOf(id) {
    return readJson(path.join(dirOf(id), "desktop.json"), {});
  }

  function versionsOf(pathOrId) {
    const doc = readJson(path.isAbsolute(pathOrId) ? pathOrId : path.join(dirOf(pathOrId), "artifact.json"), {});
    return { doc, versions: Array.isArray(doc.versions) ? doc.versions : [] };
  }

  function blobPath(id, hash) {
    return path.join(dirOf(id), "blobs", hash);
  }

  function blobBytes(id) {
    const directory = path.join(dirOf(id), "blobs");
    let total = 0;
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const stat = fs.statSync(path.join(directory, entry.name));
        total += stat.size;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    return total;
  }

  function readBlob(id, entry) {
    try {
      return fs.readFileSync(blobPath(id, entry[1]));
    } catch {
      return null;
    }
  }

  function statBlob(id, entry) {
    const hash = typeof entry?.[1] === "string" ? entry[1] : "";
    if (!hash) return { sha256: "", size: 0 };
    try {
      const file = blobPath(id, hash);
      const st = fs.statSync(file);
      if (/^[0-9a-f]{64}$/i.test(hash)) {
        return { sha256: hash, size: st.size };
      }
      const buffer = fs.readFileSync(file);
      return { sha256: sha256(buffer), size: buffer.length };
    } catch {
      return { sha256: "", size: 0 };
    }
  }

  /** 一个作品的最新版本 */
  function latestOf(id) {
    const { doc, versions } = versionsOf(id);
    return { doc, versions, latest: versions[versions.length - 1] || null, first: versions[0] || null };
  }

  /** 官方 GET /api/frame/artifacts 的行形状。starred/last_viewed_at 持久化在 desktop.json。 */
  function rowOf(id) {
    try {
      const meta = metaOf(id);
      const { versions, latest, first } = latestOf(id);
      const isStandalone = meta.type === "html";
      const type = isStandalone ? null : typeOf(meta.type);
      const createdAt = first?.createdAt || null;
      const updatedAt = latest?.createdAt || createdAt;
      const title = meta.title || (type ? type.title : "Untitled");
      const slugSource = String(meta.slug || title || id).toLowerCase();
      const slug = slugSource.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || id;
      const hasFiles = Array.isArray(latest?.files) && latest.files.length > 0;
      return {
        id,
        uuid: id,
        slug,
        kind: "page",
        rel: "mine",
        owner_account: null,
        role: null,
        label: null,
        description: meta.description || (type ? type.description : ""),
        icon: meta.icon || (type ? type.icon : "FileCode"),
        tint: meta.tint || (type ? type.tint : "blue"),
        type_slug: type ? type.slug : null,
        type_title: type ? type.title : null,
        typeSlug: type ? type.slug : null,
        created_at: createdAt,
        updated_at: updatedAt,
        createdAt,
        updatedAt,
        thumbnail_url: null,
        thumbnail_dark_url: null,
        thumbnail_dark_urls: false,
        source: "chat",
        audience: "owner",
        starred: meta.starred === true,
        soft_deleted: false,
        empty: !hasFiles,
        renamable: true,
        removable: true,
        duplicable: true,
        duplicate_available: true,
        duplicate_notice: null,
        duplicate_disabled_reason: null,
        duplicate_disabled_type_title: null,
        view_count: 0,
        public_view_count: 0,
        last_edit: null,
        artifact_labels: [],
        artifact_label_defs: [],
        outside_organization: false,
        title,
        favicon: meta.favicon || (type ? type.favicon : "\u{1F310}"),
        icon_key: type ? type.icon_key : "file",
        open_url: `${origin}/code/artifact/${id}`,
        download_url: `${origin}/__claude_local/artifacts/${id}/download`,
        short_id: frameShortId(id),
        last_viewed_at: meta.last_viewed_at || updatedAt,
        sort_time: meta.last_viewed_at || updatedAt,
        versionCount: versions.length,
        hasFiles,
        can: ["move"],
      };
    } catch {
      return null;
    }
  }

  function listArtifacts() {
    const rows = names().map(rowOf).filter(Boolean);
    rows.sort((a, b) => String(b.sort_time || "").localeCompare(String(a.sort_time || "")));
    return rows;
  }

  /** desktop.json 局部更新（starred / last_viewed_at 等）。 */
  function patchMeta(id, patch) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) return null;
    const meta = { ...metaOf(id), ...patch };
    writeJson(path.join(dir, "desktop.json"), meta);
    return meta;
  }

  function setStarred(id, starred) {
    return patchMeta(id, { starred: starred === true }) !== null;
  }

  const VIEWED_TOUCH_THROTTLE_MS = 60_000;
  const lastViewedTouch = new Map();

  function touchViewed(id) {
    const nowMs = Date.now();
    const prev = lastViewedTouch.get(id) || 0;
    if (nowMs - prev < VIEWED_TOUCH_THROTTLE_MS) return;
    lastViewedTouch.set(id, nowMs);
    patchMeta(id, { last_viewed_at: new Date(nowMs).toISOString() });
  }

  /** 复制作品目录为新 uuid（duplicate）。 */
  function duplicateArtifact(id) {
    const src = dirOf(id);
    if (!fs.existsSync(src)) return null;
    const newId = crypto.randomUUID();
    const dest = dirOf(newId);
    fs.cpSync(src, dest, { recursive: true });
    const meta = metaOf(newId);
    const type = typeOf(meta.type);
    meta.title = `${meta.title || type.title} (copy)`;
    meta.createdTitle = meta.title;
    meta.duplicatedFrom = id;
    writeJson(path.join(dest, "desktop.json"), meta);
    log(`artifact duplicated ${id} -> ${newId}`);
    return { id: newId, url: `${origin}/code/artifact/${newId}` };
  }

  /** 新建一个独立 HTML 页面作品（供 Claude Code 内置 Artifact 工具 publish 使用）。 */
  function createStandaloneArtifact(title = "", extraMeta = {}) {
    const id = crypto.randomUUID();
    const dir = dirOf(id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "desktop.json"), {
      format: 1,
      type: "html",
      title: String(title || "Untitled"),
      createdTitle: String(title || "Untitled"),
      createdBySessionId: "",
      ...extraMeta,
    });
    writeJson(path.join(dir, "artifact.json"), {
      format: 1,
      versions: [{ ver: "v1", createdAt: new Date().toISOString(), entry: "publish", files: [] }],
    });
    log(`artifact created ${id} type=html`);
    return { id, url: `${origin}/code/artifact/${id}` };
  }

  /** 新建一个空作品，返回 uuid。 */
  function createArtifact(typeSlug, title = "", extraMeta = {}) {
    const type = typeBySlug(typeSlug);
    const id = crypto.randomUUID();
    const dir = dirOf(id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "desktop.json"), {
      format: 1,
      type,
      title: String(title || typeOf(type).title),
      createdTitle: String(title || typeOf(type).title),
      createdBySessionId: "",
      ...extraMeta,
    });
    writeJson(path.join(dir, "artifact.json"), {
      format: 1,
      versions: [{ ver: "v1", createdAt: new Date().toISOString(), entry: "publish", files: [] }],
    });
    log(`artifact created ${id} type=${type}`);
    return { id, url: `${origin}/code/artifact/${id}` };
  }

  /** 追加一个版本；支持内联 {path/as, content}、本机文件 {as, path: "/abs/..."}、data URI {as, uri} 或跨作品复制 {as/path, from_slug, from_path} */
  function publishVersion(id, files = [], { title, remove = [], mode = "patch" } = {}) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) throw new Error(`artifact not found: ${id}`);
    const meta = metaOf(id);
    const { doc, versions } = versionsOf(id);
    if (versions.length >= MAX_ARTIFACT_VERSIONS) {
      throw new Error(`artifact has reached the ${MAX_ARTIFACT_VERSIONS}-version limit`);
    }
    const existingNames = names();
    const entries = [];
    const inlineRemoved = [];
    const pendingBlobs = new Map();
    for (const file of files) {
      if (!file || typeof file !== "object") continue;
      if (file.content === null || file.remove === true) {
        const dropPath = sanitizeRelPath(file.as || file.path || file.name || "");
        if (dropPath) inlineRemoved.push(dropPath);
        continue;
      }
      const fromRef = file.from_slug || file.artifact || "";
      const fromPathRaw = file.from_path || "";
      if (fromRef && fromPathRaw) {
        const srcId = resolveId(existingNames, normalizeIdCandidate(fromRef));
        const cleanFrom = sanitizeRelPath(fromPathRaw);
        const destPath = sanitizeRelPath(file.as || file.path || file.name || cleanFrom || "");
        if (!srcId || !cleanFrom || !destPath) continue;
        const copied = readFileOf(srcId, cleanFrom);
        if (!copied) continue;
        const hash = sha256(copied);
        if (!pendingBlobs.has(hash) && !fs.existsSync(blobPath(id, hash))) pendingBlobs.set(hash, copied);
        entries.push([destPath, hash, file.content_type || file.contentType || mimeOf(destPath)]);
        continue;
      }
      const hasInline = file.content !== undefined || file.text !== undefined;
      if (typeof file.as === "string" && file.as.trim() && !hasInline) {
        const servedPath = sanitizeRelPath(file.as);
        if (!servedPath) continue;
        let buffer = null;
        let inferredType = "";
        if (typeof file.uri === "string" && file.uri.startsWith("data:")) {
          const decoded = decodeDataUri(file.uri);
          if (!decoded) throw new Error(`invalid data uri for ${servedPath}`);
          buffer = decoded.buffer;
          inferredType = decoded.contentType;
        } else if (typeof file.path === "string" && file.path.trim()) {
          buffer = readLocalPublishFile(file.path);
        } else {
          continue;
        }
        const hash = sha256(buffer);
        if (!pendingBlobs.has(hash) && !fs.existsSync(blobPath(id, hash))) pendingBlobs.set(hash, buffer);
        entries.push([servedPath, hash, file.content_type || file.contentType || inferredType || mimeOf(servedPath)]);
        continue;
      }
      const filePath = sanitizeRelPath(file.as || file.path || file.name || "");
      if (!filePath) continue;
      let buffer;
      if (Buffer.isBuffer(file.content)) {
        buffer = file.content;
      } else {
        const raw = String(file.content ?? file.text ?? "");
        buffer = file.encoding === "base64" ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
      }
      const hash = sha256(buffer);
      if (!pendingBlobs.has(hash) && !fs.existsSync(blobPath(id, hash))) pendingBlobs.set(hash, buffer);
      entries.push([filePath, hash, file.content_type || file.contentType || mimeOf(filePath)]);
    }
    if (entries.length > MAX_ARTIFACT_FILES_PER_VERSION) {
      throw new Error(`artifact version has reached the ${MAX_ARTIFACT_FILES_PER_VERSION}-file limit`);
    }
    const addedBlobBytes = [...pendingBlobs.values()].reduce((sum, buffer) => sum + buffer.length, 0);
    if (blobBytes(id) + addedBlobBytes > MAX_ARTIFACT_BLOB_BYTES) {
      throw new Error(`artifact has reached the ${MAX_ARTIFACT_BLOB_BYTES}-byte blob limit`);
    }
    const removed = new Set([...(Array.isArray(remove) ? remove : []), ...inlineRemoved].map(String));
    const previousFiles =
      mode === "replace"
        ? []
        : (versions[versions.length - 1]?.files || []).filter((entry) => !removed.has(String(entry[0])));
    const merged = new Map(previousFiles.map((entry) => [entry[0], entry]));
    for (const entry of entries) merged.set(entry[0], entry);
    const ver = `v${versions.length + 1}`;
    const nextVersion = { ver, createdAt: new Date().toISOString(), entry: "publish", files: [...merged.values()] };
    const nextDoc = { ...doc, versions: [...versions, nextVersion] };
    if (Buffer.byteLength(JSON.stringify(nextDoc), "utf8") > MAX_ARTIFACT_METADATA_BYTES) {
      throw new Error(`artifact has reached the ${MAX_ARTIFACT_METADATA_BYTES}-byte metadata limit`);
    }
    fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
    for (const [hash, buffer] of pendingBlobs) fs.writeFileSync(blobPath(id, hash), buffer);
    if (title) {
      meta.title = String(title);
      writeJson(path.join(dir, "desktop.json"), meta);
    }
    writeJson(path.join(dir, "artifact.json"), nextDoc);
    log(`artifact publish ${id} ${ver} files=${entries.length}`);
    return { id, ver, url: `${origin}/code/artifact/${id}`, files: entries.length };
  }

  function deleteArtifact(id) {
    const dir = dirOf(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    pruneDefaultsForArtifact(id);
    return true;
  }

  function readFileOf(id, filePath) {
    const { latest } = latestOf(id);
    const entry = (latest?.files || []).find((item) => item[0] === filePath);
    return entry ? readBlob(id, entry) : null;
  }

  // ── 类型默认项与置顶（Design System 等）────────────────────
  function typeDefaultsPath() {
    return path.join(artifactRoot, TYPE_DEFAULTS_FILE);
  }

  function readTypeDefaultsState() {
    const raw = readJson(typeDefaultsPath(), null);
    const orgDefaults = raw && typeof raw.orgDefaults === "object" && raw.orgDefaults ? { ...raw.orgDefaults } : {};
    const userDefaults = raw && typeof raw.userDefaults === "object" && raw.userDefaults ? { ...raw.userDefaults } : {};
    const pins = raw && typeof raw.pins === "object" && raw.pins ? { ...raw.pins } : {};
    return { orgDefaults, userDefaults, pins };
  }

  function writeTypeDefaultsState(state) {
    writeJson(typeDefaultsPath(), state);
  }

  function pruneDefaultsForArtifact(artifactId) {
    const target = String(artifactId || "").toLowerCase();
    if (!target) return;
    const state = readTypeDefaultsState();
    let dirty = false;
    for (const [slug, rec] of Object.entries(state.orgDefaults)) {
      if (String(rec?.artifactSlug || "").toLowerCase() === target) {
        delete state.orgDefaults[slug];
        dirty = true;
      }
    }
    for (const [slug, rec] of Object.entries(state.userDefaults)) {
      if (String(rec?.artifactSlug || "").toLowerCase() === target) {
        delete state.userDefaults[slug];
        dirty = true;
      }
    }
    for (const [slug, list] of Object.entries(state.pins)) {
      if (!Array.isArray(list)) continue;
      const next = list.filter((rec) => String(rec?.artifactSlug || "").toLowerCase() !== target);
      if (next.length !== list.length) {
        if (next.length) state.pins[slug] = next;
        else delete state.pins[slug];
        dirty = true;
      }
    }
    if (dirty) writeTypeDefaultsState(state);
  }

  function typeDefaultRecord(typeName, artifactId, updatedAt, { stale = false } = {}) {
    const type = typeOf(typeName);
    const row = rowOf(artifactId);
    if (!row) return null;
    return {
      type: { slug: type.slug, title: type.title },
      artifact: {
        slug: row.id,
        tagged_id: `cart_${row.id}`,
        title: row.title,
        read_mode: "org",
        owner: { kind: "account", account_uuid: LOCAL_ACCOUNT.uuid },
      },
      updated_at: updatedAt || row.updated_at || new Date().toISOString(),
      ...(stale ? { stale: true } : {}),
    };
  }

  /** GET /api/frame/types/defaults 的响应形状（见前端 c81a56751 解析器）。 */
  function getTypeDefaults() {
    const state = readTypeDefaultsState();
    const existing = names();
    const defaults = [];
    const pins = [];
    for (const [typeSlug, rec] of Object.entries(state.orgDefaults)) {
      const typeName = typeBySlug(typeSlug, null);
      const id = typeName ? resolveId(existing, normalizeIdCandidate(rec?.artifactSlug)) : null;
      if (!typeName || !id) continue;
      const item = typeDefaultRecord(typeName, id, rec?.updatedAt);
      if (item) defaults.push(item);
    }
    for (const [typeSlug, list] of Object.entries(state.pins)) {
      const typeName = typeBySlug(typeSlug, null);
      if (!typeName || !Array.isArray(list)) continue;
      for (const rec of list) {
        const id = resolveId(existing, normalizeIdCandidate(rec?.artifactSlug));
        if (!id) continue;
        const item = typeDefaultRecord(typeName, id, rec?.updatedAt, { stale: false });
        if (item) pins.push(item);
      }
    }
    return {
      defaults,
      pins,
      can_set: true,
      types: Object.values(TYPES).map((type) => ({ slug: type.slug, title: type.title })),
    };
  }

  function setOrgDefault(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const id = resolveId(names(), normalizeIdCandidate(artifactSlug));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const meta = metaOf(id);
    if (normalizedTypeName(meta) !== typeName) return { ok: false, status: 422, reason: "type_mismatch" };
    const typeSlug = typeOf(typeName).slug;
    const nowIso = new Date().toISOString();
    const state = readTypeDefaultsState();
    state.orgDefaults[typeSlug] = { artifactSlug: id, updatedAt: nowIso };
    const existingPins = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    if (!existingPins.some((entry) => entry.artifactSlug === id)) {
      state.pins[typeSlug] = [...existingPins, { artifactSlug: id, updatedAt: nowIso }];
    }
    writeTypeDefaultsState(state);
    return { ok: true, default: id };
  }

  function clearOrgDefault(typeSlugOrName, artifactSlug = "") {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, default_cleared: false };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    const current = state.orgDefaults[typeSlug];
    if (!current) return { ok: true, default_cleared: false };
    if (artifactSlug) {
      const targetId = resolveId(names(), normalizeIdCandidate(artifactSlug)) || normalizeIdCandidate(artifactSlug);
      if (String(current.artifactSlug).toLowerCase() !== String(targetId).toLowerCase()) {
        return { ok: true, default_cleared: false };
      }
    }
    delete state.orgDefaults[typeSlug];
    writeTypeDefaultsState(state);
    return { ok: true, default_cleared: true };
  }

  function setUserDefault(typeSlugOrName, artifactSlugOrNone) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    if (artifactSlugOrNone === null || artifactSlugOrNone === undefined || artifactSlugOrNone === "") {
      delete state.userDefaults[typeSlug];
      writeTypeDefaultsState(state);
      return { ok: true, default: null };
    }
    if (String(artifactSlugOrNone).trim().toLowerCase() === "none") {
      state.userDefaults[typeSlug] = { artifactSlug: "none", updatedAt: new Date().toISOString() };
      writeTypeDefaultsState(state);
      return { ok: true, default: "none" };
    }
    const id = resolveId(names(), normalizeIdCandidate(artifactSlugOrNone));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const meta = metaOf(id);
    if (normalizedTypeName(meta) !== typeName) return { ok: false, status: 422, reason: "type_mismatch" };
    state.userDefaults[typeSlug] = { artifactSlug: id, updatedAt: new Date().toISOString() };
    writeTypeDefaultsState(state);
    return { ok: true, default: id };
  }

  function setPin(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, reason: "type_not_found" };
    const id = resolveId(names(), normalizeIdCandidate(artifactSlug));
    if (!id) return { ok: false, status: 404, reason: "artifact_not_found" };
    const typeSlug = typeOf(typeName).slug;
    const state = readTypeDefaultsState();
    const list = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    if (!list.some((entry) => entry.artifactSlug === id)) {
      state.pins[typeSlug] = [...list, { artifactSlug: id, updatedAt: new Date().toISOString() }];
      writeTypeDefaultsState(state);
    }
    return { ok: true };
  }

  function removePin(typeSlugOrName, artifactSlug) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) return { ok: false, status: 404, pin_removed: false, default_cleared: false };
    const typeSlug = typeOf(typeName).slug;
    const targetId = resolveId(names(), normalizeIdCandidate(artifactSlug)) || normalizeIdCandidate(artifactSlug);
    const state = readTypeDefaultsState();
    const list = Array.isArray(state.pins[typeSlug]) ? state.pins[typeSlug] : [];
    const next = list.filter((entry) => String(entry.artifactSlug).toLowerCase() !== String(targetId).toLowerCase());
    const pinRemoved = next.length !== list.length;
    if (next.length) state.pins[typeSlug] = next;
    else delete state.pins[typeSlug];
    let defaultCleared = false;
    if (state.orgDefaults[typeSlug] && String(state.orgDefaults[typeSlug].artifactSlug).toLowerCase() === String(targetId).toLowerCase()) {
      delete state.orgDefaults[typeSlug];
      defaultCleared = true;
    }
    if (pinRemoved || defaultCleared) writeTypeDefaultsState(state);
    return { ok: true, pin_removed: pinRemoved, default_cleared: defaultCleared };
  }

  /** 某类型的全部实例及默认项/置顶状态（用于底部设计系统选择器、Claude Code list(type) 与 list_design_systems）。 */
  function listTypeInstances(typeSlugOrName, { limit = 200, search = "" } = {}) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) {
      return {
        instances: [],
        default: { effective: null, scope: null, org: null, user: null, user_none: false },
        org_default: null,
        user_default: null,
        defaults: null,
        pins: [],
        user_declined_default: false,
      };
    }
    const type = typeOf(typeName);
    const state = readTypeDefaultsState();
    const existing = names();
    const orgDefaultRaw = state.orgDefaults[type.slug]?.artifactSlug || null;
    const orgDefaultId = orgDefaultRaw ? resolveId(existing, normalizeIdCandidate(orgDefaultRaw)) : null;
    const userDefaultRaw = state.userDefaults[type.slug]?.artifactSlug || null;
    const userDeclined = userDefaultRaw === "none";
    const userDefaultId = userDefaultRaw && !userDeclined ? resolveId(existing, normalizeIdCandidate(userDefaultRaw)) : null;
    const pinSet = new Set(
      (Array.isArray(state.pins[type.slug]) ? state.pins[type.slug] : [])
        .map((entry) => resolveId(existing, normalizeIdCandidate(entry?.artifactSlug)))
        .filter(Boolean),
    );
    const effectiveDefaultId = userDefaultId || (!userDeclined ? orgDefaultId : null);
    const effectiveScope = userDefaultId ? "user" : (!userDeclined && orgDefaultId ? "org" : null);
    const needle = String(search || "").trim().toLowerCase();
    let rows = listArtifacts().filter((row) => row.type_slug.toLowerCase() === type.slug.toLowerCase());
    if (needle) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(needle));
    const instances = rows.map((row) => {
      const isUserDefault = row.id === userDefaultId;
      const isOrgDefault = row.id === orgDefaultId;
      const isEffectiveDefault = row.id === effectiveDefaultId;
      const rowDefaultScope = isUserDefault ? "user" : (isOrgDefault && !userDeclined ? "org" : undefined);
      const isPinned = pinSet.has(row.id);
      return {
        ...row,
        slug: row.id,
        name: row.title,
        url: row.open_url,
        owner: { kind: "account", account_uuid: LOCAL_ACCOUNT.uuid, email_address: LOCAL_ACCOUNT.email },
        audience: "owner",
        read_mode: "org",
        ...(rowDefaultScope ? { default: rowDefaultScope } : {}),
        is_default: isEffectiveDefault,
        is_org_default: isOrgDefault,
        is_user_default: isUserDefault,
        is_org_default_off: isOrgDefault && userDeclined,
        ...(isPinned ? { pinned: true } : {}),
      };
    });
    instances.sort(
      (a, b) =>
        Number(b.is_default) - Number(a.is_default) ||
        Number(b.is_org_default) - Number(a.is_org_default) ||
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        String(b.sort_time || "").localeCompare(String(a.sort_time || "")),
    );
    const capped = instances.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 500));
    return {
      instances: capped,
      default: {
        effective: effectiveDefaultId,
        scope: effectiveScope,
        org: orgDefaultId,
        user: userDefaultId,
        user_none: userDeclined,
      },
      org_default: orgDefaultId,
      user_default: userDefaultId,
      defaults: { org: orgDefaultId, user: userDefaultId },
      pins: [...pinSet],
      user_declined_default: userDeclined,
    };
  }

  // ── 文档 / 模板 / 内置 frame 运行时 ─────────────────────────
  function normalizedTypeName(meta) {
    return typeBySlug(meta?.type, DEFAULT_TYPE);
  }

  /** 本机 app.asar 不含 design_system 前端应用时，提供自包含的设计系统预览页。 */
  function designSystemViewerHtml(id) {
    const meta = metaOf(id);
    const { latest } = latestOf(id);
    const title = escapeHtml(meta.title || "Design System");
    const files = (latest?.files || []).filter((entry) => String(entry[0]).startsWith("project/"));
    const swatches = [];
    const tokensBuf = readFileOf(id, "project/tokens.json");
    if (tokensBuf) {
      try {
        const parsed = JSON.parse(tokensBuf.toString("utf8"));
        const walk = (obj, prefix = "") => {
          if (!obj || typeof obj !== "object") return;
          for (const [k, v] of Object.entries(obj)) {
            const label = prefix ? `${prefix}.${k}` : k;
            if (typeof v === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v.trim())) {
              swatches.push({ name: label, color: v.trim() });
            } else if (v && typeof v === "object") {
              walk(v, label);
            }
          }
        };
        walk(parsed);
      } catch {}
    }
    const tokensCssBuf = readFileOf(id, "project/tokens.css");
    if (!swatches.length && tokensCssBuf) {
      const css = tokensCssBuf.toString("utf8");
      for (const m of css.matchAll(/(--[a-z0-9_-]+)\s*:\s*(#[0-9a-f]{3,8})\b/gi)) {
        swatches.push({ name: m[1], color: m[2] });
        if (swatches.length >= 24) break;
      }
    }
    const swatchHtml = swatches.length
      ? `<section class="block"><h2>Colors &amp; Tokens</h2><div class="grid">${swatches
          .slice(0, 24)
          .map(
            (s) =>
              `<div class="swatch"><span class="chip" style="background:${escapeHtml(s.color)}"></span><div class="meta"><strong>${escapeHtml(s.name)}</strong><code>${escapeHtml(s.color)}</code></div></div>`,
          )
          .join("")}</div></section>`
      : "";
    const fileListHtml = files.length
      ? `<section class="block"><h2>Files (${files.length})</h2><ul>${files
          .map((entry) => `<li><code>${escapeHtml(entry[0])}</code></li>`)
          .join("")}</ul></section>`
      : `<section class="block"><p class="muted">暂无文件。可通过对话或 Artifacts MCP 发布 <code>project/tokens.json</code>、<code>project/tokens.css</code> 或组件文件。</p></section>`;
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;padding:32px 24px;background:#faf9f5;color:#1f1e1d;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
main{max-width:780px;margin:0 auto}h1{font-size:22px;margin:0 0 6px}.sub{opacity:.7;margin:0 0 24px;font-size:13px}.block{margin-top:20px;padding:18px;border:1px solid rgba(128,128,128,.22);border-radius:14px;background:color-mix(in srgb,currentColor 3%,transparent)}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;opacity:.7;margin:0 0 12px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}.swatch{display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px;border:1px solid rgba(128,128,128,.18)}
.chip{width:28px;height:28px;border-radius:8px;flex:none;border:1px solid rgba(128,128,128,.25)}.meta{min-width:0;display:flex;flex-direction:column}strong{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}code{font-size:11px;opacity:.78}ul{margin:0;padding-left:18px}.muted{opacity:.72;margin:0}
</style></head><body><main><h1>${title}</h1><p class="sub">Local Design System · <code>${escapeHtml(id)}</code></p>${swatchHtml}${fileListHtml}</main></body></html>`;
  }

  function templateFor(typeName) {
    const file = safeDiskPath(frameRoot, `templates/${typeName}.json`);
    return file ? readJson(file, null) : null;
  }

  function runtimeVersion(typeName) {
    const doc = templateFor(typeName);
    if (doc?.ver) return doc.ver;
    if (frameAssets?.readTypeManifest?.(typeName)) return `local-${typeName}`;
    if (typeName === "design_system") return "local-design_system";
    return "v1";
  }

  function latestContract() {
    const fromAsar = frameAssets?.readLatestContract?.();
    if (fromAsar) {
      const body = fromAsar.contract && typeof fromAsar.contract === "object" && !Array.isArray(fromAsar.contract)
        ? fromAsar.contract
        : {};
      return { ...body, version: fromAsar.version, contract: fromAsar.contract };
    }
    return { contract: null, version: null };
  }

  function frameManifest(ver, id, { includeSyntheticBlank = true } = {}) {
    const meta = metaOf(id);
    if (meta.type === "html") {
      const { latest } = latestOf(id);
      const files = {};
      for (const entry of latest?.files || []) {
        const { sha256: digest, size } = statBlob(id, entry);
        files[entry[0]] = { sha256: digest, size, contentType: bareMime(entry[2] || mimeOf(entry[0])) };
      }
      return { ver: ver || latest?.ver || "v1", files };
    }
    const typeName = normalizedTypeName(meta);
    const runtimeVer = runtimeVersion(typeName);
    const diskFile = safeDiskPath(frameRoot, `runtime/${runtimeVer}/_files.json`) ||
      safeDiskPath(frameRoot, `runtime/${ver}/_files.json`);
    let manifest = diskFile ? readJson(diskFile, null) : null;
    if (!manifest || typeof manifest !== "object") {
      const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
      if (asarFiles.length) {
        manifest = { ver, files: {} };
        for (const f of asarFiles) {
          manifest.files[f.path] = {
            sha256: f.sha256 || sha256(frameAssets?.readTypeFile?.(typeName, f.path)?.body || Buffer.alloc(0)),
            size: f.size,
            contentType: bareMime(f.contentType),
          };
        }
      } else if (typeName === "design_system") {
        const viewerBuf = Buffer.from(designSystemViewerHtml(id), "utf8");
        manifest = {
          ver,
          files: {
            "index.html": { sha256: sha256(viewerBuf), size: viewerBuf.length, contentType: "text/html" },
          },
        };
      } else {
        manifest = { ver, files: {} };
      }
    }
    manifest.ver = ver || manifest.ver || runtimeVer;
    if (!manifest.files || typeof manifest.files !== "object") manifest.files = {};
    for (const [k, entry] of Object.entries(manifest.files)) {
      if (k.startsWith("project/")) {
        delete manifest.files[k];
      } else if (entry && typeof entry === "object" && entry.contentType) {
        entry.contentType = bareMime(entry.contentType);
      }
    }
    const { latest, first } = latestOf(id);
    const ownEntries = latest?.files || [];
    for (const entry of ownEntries) {
      const { sha256: digest, size } = statBlob(id, entry);
      manifest.files[entry[0]] = {
        sha256: digest,
        size,
        contentType: bareMime(entry[2] || mimeOf(entry[0])),
      };
    }
    const project = ownEntries.filter((entry) => String(entry[0]).startsWith("project/"));
    // 空白 design / design_system：仅对浏览器查看器注入确定性占位文件，避免查看器白屏；
    // Claude Code（带 ?__frame_t= 令牌）读取真实已发布文件列表，防止首轮发布误报未读文件冲突。
    if (includeSyntheticBlank && !project.length && (!meta.type || meta.type === "design")) {
      for (const [name, buffer] of [
        ["project/canvas.json", Buffer.from(JSON.stringify(blankCanvas(meta.title, first?.createdAt)), "utf8")],
        ["project/Artboard-1.dc.html", Buffer.from(blankBoardHtml(), "utf8")],
      ]) {
        manifest.files[name] = {
          sha256: sha256(buffer),
          size: buffer.length,
          contentType: name.endsWith(".json") ? "application/json" : "text/html",
        };
      }
    }
    if (includeSyntheticBlank && !project.length && typeName === "design_system") {
      for (const [name, buffer] of [
        ["project/design-system.json", Buffer.from(JSON.stringify(blankDesignSystemJson(meta.title)), "utf8")],
        ["project/tokens.json", Buffer.from(JSON.stringify(blankDesignSystemTokens(meta.title)), "utf8")],
      ]) {
        manifest.files[name] = {
          sha256: sha256(buffer),
          size: buffer.length,
          contentType: "application/json",
        };
      }
    }
    return manifest;
  }

  /** 作品文档：优先模板覆写，缺省从本机 app.asar 类型清单装配，并补齐 assetToken 与能力令牌，防止 frame-shell 进入 tokenless 裁剪分支。 */
  function frameDocument(id) {
    const meta = metaOf(id);
    const isStandalone = meta.type === "html";
    const { latest, first, versions } = latestOf(id);
    const viewerToken = mintViewerToken(id);
    const comments = readJson(path.join(dirOf(id), "comments.json"), []);
    if (isStandalone) {
      const ver = latest?.ver || "v1";
      const contract = meta.contract || latestContract().version || "0.2.47";
      const rawCaps = meta.capabilities && typeof meta.capabilities === "object"
        ? meta.capabilities
        : { artifact: {}, db: {}, downloads: {}, user: { scopes: ["profile"] } };
      const capabilities = normalizeCapabilities(id, rawCaps);
      const files = (latest?.files || []).map((entry) => {
        const { sha256: digest, size } = statBlob(id, entry);
        return { path: entry[0], size, contentType: entry[2] || mimeOf(entry[0]), sha256: digest };
      });
      return {
        kind: "authed",
        id,
        ver,
        live: ver,
        liveEntry: latest?.entry || "publish",
        seq: versions.length || 1,
        typeInstance: false,
        assetToken: mintAssetToken(id, ver),
        contract,
        runtime: { contract, changes: [] },
        capabilities,
        readback: { contract, capabilities: rawCaps },
        outsideWriter: false,
        perm: { role: "owner", mode: "owner", users: [], version: 1 },
        author: { account_uuid: LOCAL_ACCOUNT.uuid, email: LOCAL_ACCOUNT.email },
        viewer: {
          id: viewerToken,
          owner: true,
          can_edit: true,
          account: LOCAL_ACCOUNT.uuid,
          profile: true,
          email: true,
          peers: true,
          token: viewerToken,
        },
        title: meta.title || "Untitled",
        favicon: meta.favicon || "\u{1F310}",
        icon: meta.icon || "FileCode",
        tint: meta.tint || "blue",
        viewerPath: `/artifact/${frameShortId(id)}`,
        download_url: `${origin}/__claude_local/artifacts/${id}/download`,
        hot: true,
        singleUser: true,
        sameOrg: true,
        permissionsEnabled: true,
        copyPageLinkEnabled: true,
        commentsEnabled: true,
        commentsArtifactLevelEnabled: true,
        commentSectionsEnabled: true,
        commentRegionsEnabled: true,
        ...(Array.isArray(comments) && comments.length > 0 ? {} : { commentsEmpty: true }),
        artifactFilesEnabled: true,
        publishPreconditions: true,
        downloadsExtendedTypes: true,
        consentToken: mintConsentToken(id),
        files,
        created_at: first?.createdAt || null,
        updated_at: latest?.createdAt || null,
      };
    }
    const typeName = normalizedTypeName(meta);
    const type = typeOf(typeName);
    const typeRelVer = runtimeVersion(typeName);
    const template = templateFor(typeName);
    const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
    const asarBaseFiles = (frameAssets?.listTypeFiles?.(typeName) || []).map((f) => ({
      path: f.path,
      size: f.size,
      contentType: bareMime(f.contentType),
      src: { slug: type.slug, ver: typeRelVer },
    }));
    const fallbackFiles =
      !template && !asarBaseFiles.length && typeName === "design_system"
        ? [{ path: "index.html", size: Buffer.byteLength(designSystemViewerHtml(id), "utf8"), contentType: "text/html", src: { slug: type.slug, ver: typeRelVer } }]
        : asarBaseFiles;
    const baseFiles = template?.files ? [...template.files] : fallbackFiles;
    const contract = template?.contract || template?.runtime?.contract || asarManifest?.contract || latestContract().version || "0.2.47";
    const rawCaps = { downloads: {}, ...(template?.capabilities || asarManifest?.capabilities || {}) };
    const capabilities = normalizeCapabilities(id, rawCaps);
    const activeVer = latest?.ver || template?.ver || typeRelVer;
    const typeLock = { slug: type.slug, target: null, current: typeRelVer, latest: typeRelVer };
    const doc = template
      ? { ...template }
      : {
          kind: "authed",
          ver: activeVer,
          typeInstance: true,
          contract,
          perm: { role: "owner", mode: "owner", users: [], version: 1 },
          files: baseFiles,
        };
    const projectFiles = ((latest?.files) || []).map((entry) => {
      const { sha256: digest, size } = statBlob(id, entry);
      return {
        path: entry[0],
        size,
        contentType: bareMime(entry[2] || mimeOf(entry[0])),
        sha256: digest,
      };
    });
    if (!doc.kind) doc.kind = "authed";
    doc.ver = activeVer;
    doc.assetToken = mintAssetToken(id, doc.ver);
    const hasWriteCap = Boolean((capabilities.artifact ?? capabilities.self)?.token);
    doc.contract = contract;
    doc.runtime = doc.runtime || { contract, changes: [] };
    doc.capabilities = capabilities;
    doc.readback = { contract, capabilities: rawCaps, type: typeLock };
    doc.outsideWriter = false;
    doc.perm = { role: "owner", mode: "owner", users: [], version: 1, ...(doc.perm || {}) };
    doc.author = doc.author || { account_uuid: LOCAL_ACCOUNT.uuid, email: LOCAL_ACCOUNT.email };
    doc.viewer = {
      id: viewerToken,
      owner: true,
      can_edit: true,
      account: LOCAL_ACCOUNT.uuid,
      profile: true,
      email: true,
      peers: true,
      token: viewerToken,
      ...(doc.viewer || {}),
    };
    doc.title = meta.title || type.title;
    doc.favicon = type.favicon;
    doc.icon = type.icon;
    doc.tint = type.tint;
    doc.typeTitle = type.title;
    doc.typeSlug = type.slug;
    doc.type = { ...(doc.type || {}), ...typeLock };
    doc.typeInstance = true;
    doc.viewerPath = `/artifact/${frameShortId(id)}`;
    doc.download_url = `${origin}/__claude_local/artifacts/${id}/download`;
    doc.id = id;
    doc.live = doc.ver;
    doc.liveEntry = latest?.entry || "publish";
    doc.seq = versions.length || 1;
    doc.hot = true;
    doc.singleUser = true;
    doc.sameOrg = true;
    doc.permissionsEnabled = true;
    doc.copyPageLinkEnabled = true;
    doc.commentsEnabled = true;
    doc.commentsArtifactLevelEnabled = true;
    doc.commentSectionsEnabled = true;
    doc.commentRegionsEnabled = true;
    if (!Array.isArray(comments) || comments.length === 0) doc.commentsEmpty = true;
    if (hasWriteCap) {
      doc.artifactFilesEnabled = true;
      doc.publishPreconditions = true;
    }
    if ("downloads" in capabilities) doc.downloadsExtendedTypes = true;
    if (!doc.consentToken) doc.consentToken = mintConsentToken(id);
    const ownPathSet = new Set(projectFiles.map((f) => f.path));
    doc.files = (doc.files || []).filter((file) => !String(file.path).startsWith("project/") && !ownPathSet.has(file.path)).concat(projectFiles);
    doc.created_at = first?.createdAt || doc.created_at || null;
    doc.updated_at = latest?.createdAt || doc.updated_at || null;
    return doc;
  }

  // ── 本地 db / blob / comments 持久化辅助 ────────────────────
  function readRawBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks));
      };
      req.on("data", (chunk) => {
        if (size < MAX_BODY_BYTES) {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      req.on("end", finish);
      req.on("error", finish);
    });
  }

  function dbFilePath(id) {
    return path.join(dirOf(id), "db.json");
  }

  function readDbStore(id) {
    const raw = readJson(dbFilePath(id), null);
    return raw && typeof raw === "object" && raw.docs && typeof raw.docs === "object" ? raw : { docs: {} };
  }

  function writeDbStore(id, store) {
    writeJson(dbFilePath(id), store);
  }

  function normalizeDbPath(rawPath) {
    const clean = String(rawPath || "").replace(/^\/+|\/+$/g, "");
    if (!clean || clean.includes("..") || /[\x00-\x1f\x7f\\]/.test(clean)) return null;
    return clean;
  }

  function matchesWhereClause(data, clause) {
    if (!clause || typeof clause !== "object") return true;
    const field = String(clause.field || "");
    if (!field) return true;
    let val = data;
    for (const seg of field.split(".")) {
      if (val && typeof val === "object" && Object.hasOwn(val, seg)) val = val[seg];
      else { val = undefined; break; }
    }
    const target = clause.value;
    switch (clause.op) {
      case "eq": case "==": return val === target;
      case "ne": case "!=": return val !== target;
      case "lt": case "<": return val != null && target != null && val < target;
      case "lte": case "<=": return val != null && target != null && val <= target;
      case "gt": case ">": return val != null && target != null && val > target;
      case "gte": case ">=": return val != null && target != null && val >= target;
      case "in": return Array.isArray(target) && target.includes(val);
      case "array-contains": return Array.isArray(val) && val.includes(target);
      default: return true;
    }
  }

  function runDbVerb(id, reqBody) {
    const store = readDbStore(id);
    const docs = store.docs;
    const verb = String(reqBody?.verb || "");
    const nowIso = new Date().toISOString();

    const applySingle = (op) => {
      const v = String(op?.verb || op?.op || "");
      const docPath = normalizeDbPath(op?.path);
      if (v === "get") {
        if (!docPath) return { exists: false };
        const entry = docs[docPath];
        return entry
          ? { exists: true, path: docPath, data: entry.data, version: entry.version, updatedAt: entry.updatedAt }
          : { exists: false, path: docPath };
      }
      if (v === "set" || v === "update") {
        if (!docPath) throw new Error("invalid path");
        const prev = docs[docPath];
        if (v === "update" && !prev) return { exists: false, path: docPath };
        const payload = op.data && typeof op.data === "object" && !Array.isArray(op.data) ? op.data : {};
        const nextData = v === "set" && op.replace === true
          ? payload
          : { ...(prev?.data && typeof prev.data === "object" ? prev.data : {}), ...payload };
        const nextVer = (Number(prev?.version) || 0) + 1;
        docs[docPath] = { data: nextData, version: nextVer, updatedAt: nowIso };
        return { exists: true, path: docPath, data: nextData, version: nextVer, updatedAt: nowIso };
      }
      if (v === "delete") {
        if (!docPath) return { deleted: false };
        const existed = Object.hasOwn(docs, docPath);
        delete docs[docPath];
        return { deleted: existed, path: docPath };
      }
      if (v === "acquire") {
        if (!docPath) throw new Error("invalid path");
        const nextData = op.data && typeof op.data === "object" ? op.data : {};
        const nextVer = (Number(docs[docPath]?.version) || 0) + 1;
        docs[docPath] = { data: { ...nextData, holder: op.holder || LOCAL_ACCOUNT.uuid }, version: nextVer, updatedAt: nowIso };
        return { acquired: true, path: docPath, version: nextVer, updatedAt: nowIso };
      }
      if (v === "list" || v === "query") {
        const col = normalizeDbPath(op.collection || "");
        const prefix = col ? `${col}/` : "";
        let rows = Object.entries(docs)
          .filter(([k]) => !prefix || k.startsWith(prefix))
          .map(([k, entry]) => ({ path: k, id: k.slice(prefix.length), data: entry.data, version: entry.version, updatedAt: entry.updatedAt }));
        if (v === "query" && Array.isArray(op.where)) {
          rows = rows.filter((row) => op.where.every((clause) => matchesWhereClause(row.data, clause)));
        }
        if (v === "query" && op.orderBy && typeof op.orderBy === "object" && op.orderBy.field) {
          const field = String(op.orderBy.field);
          const desc = String(op.orderBy.direction || "asc").toLowerCase() === "desc";
          rows.sort((a, b) => {
            const av = a.data?.[field];
            const bv = b.data?.[field];
            if (av === bv) return a.path.localeCompare(b.path);
            if (av == null) return 1;
            if (bv == null) return -1;
            return (av < bv ? -1 : 1) * (desc ? -1 : 1);
          });
        } else {
          rows.sort((a, b) => a.path.localeCompare(b.path));
        }
        const limit = Math.min(Math.max(Number(op.limit) || 100, 1), 1000);
        let start = 0;
        if (typeof op.cursor === "string" && op.cursor) {
          const idx = rows.findIndex((row) => row.path > op.cursor);
          start = idx >= 0 ? idx : rows.length;
        }
        const slice = rows.slice(start, start + limit);
        const nextCursor = start + limit < rows.length && slice.length ? slice.at(-1).path : "";
        return { docs: slice, nextCursor };
      }
      throw new Error(`unsupported db verb: ${v}`);
    };

    if (verb === "batch") {
      const ops = Array.isArray(reqBody.ops) ? reqBody.ops : [];
      const results = ops.map((op) => applySingle(op));
      writeDbStore(id, store);
      return { results };
    }
    const result = applySingle(reqBody);
    if (["set", "update", "delete", "acquire"].includes(verb)) {
      writeDbStore(id, store);
    }
    return result;
  }

  function stagedBlobsDir() {
    return path.join(artifactRoot, "_staged_blobs");
  }

  function stageBlob(id, buf) {
    const digest = sha256(buf);
    if (id && fs.existsSync(dirOf(id))) {
      fs.mkdirSync(path.join(dirOf(id), "blobs"), { recursive: true });
      fs.writeFileSync(blobPath(id, digest), buf);
    }
    const dir = stagedBlobsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, digest), buf);
    return digest;
  }

  function readStagedBlob(id, digest) {
    const clean = String(digest || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) return null;
    if (id) {
      const p1 = blobPath(id, clean);
      if (fs.existsSync(p1)) {
        try { return fs.readFileSync(p1); } catch {}
      }
    }
    const p2 = path.join(stagedBlobsDir(), clean);
    if (fs.existsSync(p2)) {
      try { return fs.readFileSync(p2); } catch {}
    }
    return null;
  }

  function builtinTypeDocument(typeName) {
    const type = typeOf(typeName);
    const ver = runtimeVersion(typeName);
    const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
    const contract = asarManifest?.contract || latestContract().version || "0.2.47";
    const files = (frameAssets?.listTypeFiles?.(typeName) || []).map((f) => ({
      path: f.path,
      size: f.size,
      contentType: f.contentType,
    }));
    const viewerToken = mintViewerToken(type.slug);
    return {
      kind: "authed",
      id: type.slug,
      ver,
      live: ver,
      liveEntry: "publish",
      seq: 1,
      typeInstance: false,
      assetToken: mintAssetToken(type.slug, ver),
      contract,
      runtime: { contract, changes: [] },
      capabilities: normalizeCapabilities(type.slug, asarManifest?.capabilities || {}),
      perm: { role: "reader", mode: "org", users: [], version: 1 },
      author: { account_uuid: LOCAL_ACCOUNT.uuid, email: LOCAL_ACCOUNT.email },
      viewer: {
        id: viewerToken,
        owner: false,
        can_edit: false,
        account: LOCAL_ACCOUNT.uuid,
        profile: true,
        email: false,
        peers: false,
        token: viewerToken,
      },
      title: type.title,
      favicon: type.favicon,
      icon: type.icon,
      tint: type.tint,
      viewerPath: `/code/artifact/${type.slug}`,
      hot: false,
      singleUser: true,
      sameOrg: true,
      artifactFilesEnabled: true,
      files,
    };
  }

  function uploadsDirOf(id) {
    return path.join(dirOf(id), "uploads");
  }

  function readUploadsIndex(id) {
    const raw = readJson(path.join(uploadsDirOf(id), "index.json"), {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function writeUploadsIndex(id, index) {
    writeJson(path.join(uploadsDirOf(id), "index.json"), index);
  }

  function uploadRecordToJson(blobId, entry) {
    return {
      id: blobId,
      opaque_id: blobId,
      url: `/_blob/${blobId}`,
      content_type: bareMime(entry.contentType || "application/octet-stream"),
      size_bytes: entry.size || 0,
      sha256: entry.sha256 || "",
      created_at: entry.createdAt || new Date().toISOString(),
    };
  }

  const createIdempotencyCache = new Map();
  const MAX_IDEMPOTENCY_CACHE = 256;

  // ── HTTP 小工具 ─────────────────────────────────────────────
  function send(res, status, type, body, extra = {}) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    res.writeHead(status, {
      "content-type": type,
      "content-length": buffer.length,
      "cache-control": "no-store",
      ...extra,
    });
    res.end(res.req?.method === "HEAD" ? undefined : buffer);
  }

  function json(res, value, status = 200) {
    send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
  }

  function sendSafeDiskFile(res, baseDir, relPath) {
    const file = safeDiskPath(baseDir, relPath);
    if (!file) return false;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return false;
      const body = fs.readFileSync(file);
      send(res, 200, mimeOf(file), body);
      return true;
    } catch {
      return false;
    }
  }

  function readBody(req, res) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      };
      req.on("data", (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          done = true;
          if (res && !res.headersSent) {
            const body = JSON.stringify({ error: "request body too large" });
            res.writeHead(413, {
              "content-type": "application/json; charset=utf-8",
              "content-length": Buffer.byteLength(body),
              "cache-control": "no-store",
              connection: "close",
            });
            res.end(body);
          }
          req.destroy?.();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => { if (!done) finish(); });
      req.on("error", () => { if (!done) finish(); });
    });
  }

  // ── /api/frame/*：列表、类型、文档、新建、管理面 ─────────────
  const RELS = new Set(["all", "favorited", "mine", "shared", "template"]);

  function metaAccount() {
    return { uuid: LOCAL_ACCOUNT.uuid, ...LOCAL_ACCOUNT };
  }

  /** 返回 true 表示已处理。 */
  function handleFrameApi(method, url, req, res) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (!p.startsWith("/api/frame/")) return false;
    const q = url.searchParams;

    if (p === "/api/frame/contract/latest") {
      json(res, latestContract());
      return true;
    }
    if (p === "/api/frame/telemetry" && method === "POST") {
      readBody(req, res).then(() => {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
      });
      return true;
    }
    if (p === "/api/frame/member-org" && method === "POST") {
      readBody(req, res).then(() => json(res, { ok: true }));
      return true;
    }
    if (method === "GET" && p === "/api/frame/create_options") {
      const items = Object.values(TYPES).map((type) => ({
        title: type.title,
        on_open: { create_artifact: { type: type.slug } },
      }));
      json(res, { menu: { items, more: [] } });
      return true;
    }
    if (method === "GET" && p === "/api/frame/types") {
      const scopesRaw = String(q.get("scopes") || "").trim();
      const scopeSet = scopesRaw
        ? new Set(scopesRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
        : null;
      const needle = String(q.get("q") || "").trim().toLowerCase();
      let rows = Object.entries(TYPES).map(([name, type], order) => ({
        slug: type.slug,
        title: type.title,
        favicon: type.favicon,
        icon: type.icon,
        tint: type.tint,
        icon_key: type.icon_key,
        description: type.description,
        listings: [{ scope: "anthropic", tier: "core" }],
        release: { version: runtimeVersion(name) },
        show_in_create_menus: true,
        connector_domains_withheld: [],
        new_menu: { order, above_more: true },
        name,
      }));
      if (scopeSet) {
        rows = rows.filter((row) => row.listings.some((l) => scopeSet.has(String(l.scope).toLowerCase())));
      }
      if (needle) {
        rows = rows.filter((row) =>
          String(row.title || "").toLowerCase().includes(needle) ||
          String(row.description || "").toLowerCase().includes(needle) ||
          String(row.name || "").toLowerCase().includes(needle),
        );
      }
      json(res, { types: rows });
      return true;
    }
    if (method === "GET" && p === "/api/frame/types/defaults") {
      json(res, getTypeDefaults());
      return true;
    }
    const safeDecode = (segment) => {
      try { return decodeURIComponent(segment); } catch { return null; }
    };
    const withBody = (reqObj, resObj, handler) => {
      readBody(reqObj)
        .then(handler)
        .catch((err) => {
          if (!resObj.headersSent && !resObj.destroyed) {
            json(resObj, { error: { type: "invalid_request_error", message: String(err?.message || "Invalid request") } }, 400);
          }
        });
    };
    if (method === "GET" && /^\/api\/frame\/types\/[^/]+$/.test(p)) {
      const slug = safeDecode(p.split("/")[4]);
      const typeName = slug ? typeBySlug(slug, null) : null;
      if (!typeName) return json(res, { error: { type: "not_found_error" } }, 404), true;
      const type = typeOf(typeName);
      const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
      const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
      const docFiles = listTypeDocFiles(typeName);
      const instructions = readTypeInstructions(typeName);
      const fileEntries = asarFiles.length
        ? asarFiles.map((f) => ({ path: f.path, size: f.size, content_type: bareMime(f.contentType) }))
        : docFiles.map((f) => ({ path: f }));
      json(res, {
        slug: type.slug,
        name: typeName,
        title: type.title,
        description: type.description,
        icon: type.icon,
        tint: type.tint,
        favicon: type.favicon,
        listings: [{ scope: "anthropic", tier: "core" }],
        release: { version: runtimeVersion(typeName) },
        contract: asarManifest?.contract || latestContract().version || "0.2.47",
        capabilities: asarManifest?.capabilities || {},
        creatable: true,
        content: { kept_in: "files", index: typeIndexPath(typeName) },
        files: fileEntries,
        file_paths: docFiles,
        has_instructions: Boolean(instructions),
        instructions,
      });
      return true;
    }
    const typeFileMatch = method === "GET" && p.match(/^\/api\/frame\/types\/([^/]+)\/files\/(.+)$/);
    if (typeFileMatch) {
      const slug = safeDecode(typeFileMatch[1]);
      const rel = safeDecode(typeFileMatch[2]);
      const typeName = slug ? typeBySlug(slug, null) : null;
      const cleanRel = rel ? sanitizeRelPath(rel) : null;
      if (!typeName || !cleanRel) return json(res, { error: { type: "not_found_error" } }, 404), true;
      const item = frameAssets?.readTypeFile?.(typeName, cleanRel);
      if (!item) return json(res, { error: { type: "not_found_error" } }, 404), true;
      if (!isTextContentType(item.contentType || mimeOf(cleanRel))) {
        return json(res, { error: { type: "unsupported_media_type", message: "Not a text file" } }, 415), true;
      }
      const text = Buffer.isBuffer(item.body) ? item.body.toString("utf8") : String(item.body || "");
      json(res, {
        path: cleanRel,
        text,
        chars: text.length,
        truncated: false,
      });
      return true;
    }
    if (method === "GET" && /^\/api\/frame\/types\/[^/]+\/instances$/.test(p)) {
      const slug = safeDecode(p.split("/")[4]);
      if (slug === null) return json(res, { error: { type: "invalid_request_error" } }, 400), true;
      const limit = Math.min(Math.max(Number(q.get("limit")) || 200, 1), 500);
      const search = q.get("q") || "";
      json(res, listTypeInstances(slug, { limit, search }));
      return true;
    }
    if (method === "POST" && /^\/api\/frame\/types\/[^/]+\/create$/.test(p)) {
      const slug = safeDecode(p.split("/")[4]);
      if (slug === null) return json(res, { error: { type: "invalid_request_error" } }, 400), true;
      const idempotencyKey = String(q.get("idempotency_key") || "").trim();
      withBody(req, res, (raw) => {
        let title = "";
        let sessionId = "";
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.title === "string") title = parsed.title;
          if (parsed && typeof parsed.session_id === "string") sessionId = parsed.session_id;
        } catch {}
        const typeName = typeBySlug(slug);
        const type = typeOf(typeName);
        const cacheKey = idempotencyKey ? `${typeName}:${idempotencyKey}` : "";
        if (cacheKey && createIdempotencyCache.has(cacheKey)) {
          const cached = createIdempotencyCache.get(cacheKey);
          if (cached && fs.existsSync(dirOf(cached.id))) {
            return json(res, { ...cached.payload, replayed: true });
          }
          createIdempotencyCache.delete(cacheKey);
        }
        const { id } = createArtifact(typeName, title, sessionId ? { createdBySessionId: sessionId } : {});
        const typeRelVer = runtimeVersion(typeName);
        const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
        const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
        const docFiles = listTypeDocFiles(typeName);
        const instructions = readTypeInstructions(typeName);
        const contract = asarManifest?.contract || latestContract().version || "0.2.47";
        const manifest = {};
        if (asarFiles.length) {
          for (const f of asarFiles) {
            manifest[f.path] = { src: { slug: type.slug } };
          }
        } else {
          manifest["index.html"] = { src: { slug: type.slug } };
        }
        const payload = {
          slug: id,
          id,
          uuid: id,
          ver: "v1",
          version: "v1",
          live: "v1",
          type_version: typeRelVer,
          title: title || type.title,
          favicon: type.favicon,
          contract,
          url: `${origin}/code/artifact/${id}`,
          type: {
            slug: type.slug,
            target: null,
            current: typeRelVer,
            latest: typeRelVer,
          },
          type_name: typeName,
          type_slug: type.slug,
          manifest,
          read: "owner",
          shared: "",
          content: { kept_in: "files", index: typeIndexPath(typeName) },
          files: docFiles,
          instructions,
        };
        if (cacheKey) {
          if (createIdempotencyCache.size >= MAX_IDEMPOTENCY_CACHE) {
            const oldest = createIdempotencyCache.keys().next().value;
            if (oldest !== undefined) createIdempotencyCache.delete(oldest);
          }
          createIdempotencyCache.set(cacheKey, { id, payload });
        }
        json(res, payload);
      });
      return true;
    }
    // Claude Code 2.1.355 内置 Artifact 工具发布与读取接口（/deploy/prepare、/deploy/direct、/upload、/read/:id、/db/agent）。
    if (method === "POST" && p === "/api/frame/deploy/prepare") {
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw || "{}") || {}; } catch {}
        const existingSlug = body.slug || body.id || "";
        let id = existingSlug ? resolveId(names(), normalizeIdCandidate(existingSlug)) : null;
        if (existingSlug && !id) return json(res, { error: { type: "not_found_error" } }, 404);
        if (!id) {
          const extra = typeof body.session_id === "string" && body.session_id ? { createdBySessionId: body.session_id } : {};
          id = createStandaloneArtifact(typeof body.title === "string" ? body.title : "", extra).id;
        }
        const { latest } = latestOf(id);
        const shas = Array.isArray(body.shas) ? body.shas.filter((s) => typeof s === "string") : [];
        const missing = shas.filter((sha) => !readStagedBlob(id, sha));
        json(res, {
          slug: id,
          id,
          uuid: id,
          version: latest?.ver || "v1",
          ver: latest?.ver || "v1",
          url: `${origin}/code/artifact/${id}`,
          missing,
        });
      });
      return true;
    }
    if (method === "POST" && p === "/api/frame/deploy/direct") {
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw || "{}") || {}; } catch {}
        const existingSlug = body.slug || body.id || "";
        let id = existingSlug ? resolveId(names(), normalizeIdCandidate(existingSlug)) : null;
        if (!id) {
          const extra = typeof body.session_id === "string" && body.session_id ? { createdBySessionId: body.session_id } : {};
          id = createStandaloneArtifact(typeof body.title === "string" ? body.title : "", extra).id;
        }
        const metaPatch = {};
        if (typeof body.title === "string" && body.title.trim()) metaPatch.title = body.title.trim();
        if (typeof body.description === "string") metaPatch.description = body.description;
        if (typeof body.icon === "string" && body.icon.trim()) metaPatch.icon = body.icon.trim();
        if (typeof body.favicon === "string" && body.favicon.trim()) metaPatch.favicon = body.favicon.trim();
        if (typeof body.contract === "string" && body.contract.trim()) metaPatch.contract = body.contract.trim();
        if (body.capabilities && typeof body.capabilities === "object" && !Array.isArray(body.capabilities)) {
          metaPatch.capabilities = body.capabilities;
        }
        if (Object.keys(metaPatch).length) patchMeta(id, metaPatch);

        const stagedFiles = [];
        const remove = Array.isArray(body.remove) ? [...body.remove] : [];
        if (typeof body.content === "string") {
          stagedFiles.push({ path: "index.html", content: body.content, content_type: "text/html; charset=utf-8" });
        }
        if (body.manifest && typeof body.manifest === "object" && !Array.isArray(body.manifest)) {
          for (const [relPath, entry] of Object.entries(body.manifest)) {
            const clean = sanitizeRelPath(relPath);
            if (!clean) continue;
            if (entry === null) {
              remove.push(clean);
              continue;
            }
            if (typeof entry === "string") {
              stagedFiles.push({ path: clean, content: entry, content_type: mimeOf(clean) });
              continue;
            }
            if (entry && typeof entry === "object") {
              const ct = entry.contentType || entry.content_type || mimeOf(clean);
              if (typeof entry.content === "string" || typeof entry.text === "string" || typeof entry.body === "string") {
                const encoding = resolveUploadEncoding(entry.encoding, ct, false);
                const rawContent = typeof entry.content === "string"
                  ? entry.content
                  : (typeof entry.text === "string" ? entry.text : entry.body);
                stagedFiles.push({ path: clean, content: rawContent, encoding, content_type: ct });
              } else if (typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/i.test(entry.sha256)) {
                const digest = entry.sha256.toLowerCase();
                const stagedBuf = readStagedBlob(id, digest);
                if (stagedBuf) {
                  stagedFiles.push({ path: clean, content: stagedBuf, content_type: ct });
                }
              }
            }
          }
        }
        if (body.files !== undefined) {
          const { files: extraFiles, extraRemove } = normalizePublishFilesArg(body.files);
          stagedFiles.push(...extraFiles);
          remove.push(...extraRemove);
        }
        const result = stagedFiles.length || remove.length
          ? publishVersion(id, stagedFiles, {
              title: metaPatch.title,
              remove,
              mode: body.mode === "replace" ? "replace" : "patch",
            })
          : { ver: latestOf(id).latest?.ver || "v1", files: (latestOf(id).latest?.files || []).length };
        const meta = metaOf(id);
        const { versions } = latestOf(id);
        const isStandalone = meta.type === "html";
        const typeName = isStandalone ? null : normalizedTypeName(meta);
        const asarManifest = typeName ? (frameAssets?.readTypeManifest?.(typeName) || null) : null;
        const contract = meta.contract || asarManifest?.contract || latestContract().version || "0.2.47";
        const capabilities = meta.capabilities && typeof meta.capabilities === "object"
          ? meta.capabilities
          : (asarManifest?.capabilities || {});
        json(res, {
          slug: id,
          id,
          uuid: id,
          version: result.ver,
          ver: result.ver,
          seq: versions.length || 1,
          url: `${origin}/code/artifact/${id}`,
          typeInstance: !isStandalone,
          contract,
          capabilities,
          read: "owner",
          shared: "",
          owned: true,
        });
      });
      return true;
    }
    if (method === "POST" && p === "/api/frame/upload") {
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw || "{}") || {}; } catch {}
        const targetSlug = body.slug || body.id || "";
        const id = targetSlug ? resolveId(names(), normalizeIdCandidate(targetSlug)) : null;
        if (Array.isArray(body.files)) {
          const existingNames = names();
          const outFiles = [];
          for (const item of body.files) {
            if (!item || typeof item !== "object") continue;
            if (item.from && typeof item.from === "object") {
              const srcSlug = resolveId(existingNames, normalizeIdCandidate(item.from.slug || item.from.artifact || ""));
              const srcPath = sanitizeRelPath(item.from.path || "");
              if (!srcSlug || !srcPath) {
                return json(res, { error: { type: "not_found_error", message: `source file not found: ${item.from.path || ""}` } }, 404);
              }
              const copied = readFileOf(srcSlug, srcPath);
              if (!copied) {
                return json(res, { error: { type: "not_found_error", message: `source file not found: ${srcPath}` } }, 404);
              }
              const digest = stageBlob(id, copied);
              outFiles.push({
                path: item.path || srcPath,
                sha256: digest,
                size: copied.length,
                contentType: bareMime(item.contentType || item.content_type || mimeOf(srcPath)),
              });
              continue;
            }
            const ct = item.contentType || item.content_type || (item.path ? mimeOf(item.path) : "application/octet-stream");
            const encoding = resolveUploadEncoding(item.encoding, ct, typeof item.bytes === "string");
            const rawStr = typeof item.content === "string"
              ? item.content
              : (typeof item.bytes === "string" ? item.bytes : (typeof item.text === "string" ? item.text : ""));
            const buf = Buffer.from(rawStr, encoding);
            const digest = stageBlob(id, buf);
            outFiles.push({
              ...(item.path ? { path: item.path } : {}),
              sha256: digest,
              size: buf.length,
              contentType: bareMime(ct),
            });
          }
          return json(res, { ok: true, files: outFiles, staged: true });
        }
        if (id && body.files !== undefined) {
          const { files, extraRemove } = normalizePublishFilesArg(body.files);
          const result = publishVersion(id, files, { remove: extraRemove, mode: body.mode === "replace" ? "replace" : "patch" });
          return json(res, { ok: true, slug: id, version: result.ver, ver: result.ver });
        }
        json(res, { ok: true, files: [], staged: true });
      });
      return true;
    }
    if (method === "GET" && p === "/api/frame/mcp/servers") {
      json(res, { consentMode: "server", servers: [] });
      return true;
    }
    if (method === "POST" && p === "/api/frame/mcp/call") {
      withBody(req, res, () => json(res, { error: { code: "server_not_connected", message: "Artifacts in local mode cannot use external connectors." } }, 404));
      return true;
    }
    const contentMatch = method === "GET" && p.match(/^\/api\/frame\/content\/([0-9A-Za-z_-]{8,64})\/(_f\/.+)$/);
    if (contentMatch) {
      const id = resolveId(names(), contentMatch[1]);
      if (!id) return json(res, { error: { type: "not_found_error" } }, 404), true;
      const syntheticUrl = new URL(`https://${id}.frame.claudeusercontent.com/${contentMatch[2]}${url.search}`);
      return handleFrameHost(req, res, syntheticUrl, `${id}.frame.claudeusercontent.com`);
    }
    const readBack = p.match(/^\/api\/frame\/read\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "GET" && readBack) {
      const id = resolveId(names(), readBack[1]);
      if (!id) return json(res, { error: { type: "not_found_error" } }, 404), true;
      const meta = metaOf(id);
      const { latest } = latestOf(id);
      const isStandalone = meta.type === "html";
      const typeName = isStandalone ? null : normalizedTypeName(meta);
      const type = typeName ? typeOf(typeName) : null;
      const typeRelVer = typeName ? runtimeVersion(typeName) : null;
      const asarManifest = typeName ? (frameAssets?.readTypeManifest?.(typeName) || null) : null;
      const contract = meta.contract || asarManifest?.contract || latestContract().version || "0.2.47";
      const capabilities = meta.capabilities && typeof meta.capabilities === "object"
        ? meta.capabilities
        : (asarManifest?.capabilities || {});
      const indexBuf = readFileOf(id, "index.html") || readFileOf(id, "project/index.html") || readFileOf(id, "project/canvas.json");
      const files = (latest?.files || []).map((entry) => {
        const st = statBlob(id, entry);
        return { path: entry[0], sha256: st.sha256, size: st.size, contentType: bareMime(entry[2] || mimeOf(entry[0])) };
      });
      json(res, {
        slug: id,
        id,
        ver: latest?.ver || "v1",
        version: latest?.ver || "v1",
        title: meta.title || (type ? type.title : "Untitled"),
        contract,
        capabilities,
        type: type ? { slug: type.slug, target: null, current: typeRelVer, latest: typeRelVer } : null,
        type_slug: type ? type.slug : null,
        typeInstance: !isStandalone,
        content: indexBuf ? indexBuf.toString("utf8") : "",
        files,
        owned: true,
        kind: "authed",
      });
      return true;
    }
    if (method === "POST" && p === "/api/frame/db/agent") {
      withBody(req, res, (raw) => {
        try {
          const parsed = JSON.parse(raw || "{}");
          const id = resolveId(names(), normalizeIdCandidate(parsed?.slug || parsed?.id || ""));
          if (!id) return json(res, { error: { type: "not_found_error" } }, 404);
          const args = parsed?.args && typeof parsed.args === "object" ? parsed.args : {};
          const result = runDbVerb(id, { verb: parsed.verb, ...args });
          json(res, result);
        } catch (err) {
          json(res, { error: { type: "invalid_request_error", message: String(err?.message || "Invalid agent DB call") } }, 400);
        }
      });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/default\/org$/.test(p)) {
      const typeSlug = safeDecode(p.split("/")[4]);
      if (typeSlug === null) return json(res, { error: { type: "invalid_request_error" } }, 400), true;
      if (method === "DELETE") {
        const result = clearOrgDefault(typeSlug, q.get("artifact") || "");
        json(res, result, result.ok ? 200 : result.status || 404);
        return true;
      }
      if (method === "PUT" || method === "POST") {
        withBody(req, res, (raw) => {
          let artifactSlug = "";
          try {
            const parsed = JSON.parse(raw);
            artifactSlug = parsed?.artifact_slug || parsed?.slug || parsed?.id || "";
          } catch {}
          if (!artifactSlug) return json(res, clearOrgDefault(typeSlug));
          const result = setOrgDefault(typeSlug, artifactSlug);
          json(res, result, result.ok ? 200 : result.status || 400);
        });
        return true;
      }
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/default\/user$/.test(p)) {
      const typeSlug = safeDecode(p.split("/")[4]);
      if (typeSlug === null) return json(res, { error: { type: "invalid_request_error" } }, 400), true;
      if (method === "DELETE") {
        const result = setUserDefault(typeSlug, null);
        json(res, { ok: result.ok, default_cleared: result.ok }, result.ok ? 200 : result.status || 404);
        return true;
      }
      if (method === "PUT" || method === "POST") {
        withBody(req, res, (raw) => {
          let artifactSlug = null;
          try {
            const parsed = JSON.parse(raw);
            artifactSlug = parsed?.artifact_slug ?? parsed?.slug ?? parsed?.id ?? null;
          } catch {}
          const result = setUserDefault(typeSlug, artifactSlug);
          json(res, result, result.ok ? 200 : result.status || 400);
        });
        return true;
      }
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/types\/[^/]+\/pins\/[^/]+$/.test(p)) {
      const parts = p.split("/");
      const typeSlug = safeDecode(parts[4]);
      const artifactSlug = safeDecode(parts[6]);
      if (typeSlug === null || artifactSlug === null) {
        return json(res, { error: { type: "invalid_request_error" } }, 400), true;
      }
      if (method === "DELETE") {
        const result = removePin(typeSlug, artifactSlug);
        json(res, result, result.ok ? 200 : result.status || 404);
      } else {
        const result = setPin(typeSlug, artifactSlug);
        json(res, result, result.ok ? 200 : result.status || 404);
      }
      return true;
    }
    if (method === "GET" && p === "/api/frame/invites/org/enabled") {
      json(res, { enabled: true, stop_leaves_folder: false });
      return true;
    }
    if (method === "GET" && p === "/api/frame/folders") {
      const rel = q.get("rel");
      if (rel === "favorited") return json(res, { folders: [] }), true;
      json(res, {
        folders: [],
        limits: { depth: 8, folders: 1000, children: 1000 },
        sharing: rel === "shared" ? undefined : { roles: [], paused: false, general: false, editors_can_share: true, editors_can_organize: true },
        access_update_sent: true,
      });
      return true;
    }
    if (p === "/api/frame/artifacts/by-session" && (method === "GET" || method === "POST")) {
      if (method === "GET") {
        json(res, { artifacts: listArtifacts(), next_page_token: null });
        return true;
      }
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw) || {}; } catch {}
        let rows = listArtifacts();
        if (Array.isArray(body.creating_sessions) && body.creating_sessions.length > 0) {
          const wanted = new Set(body.creating_sessions.map((s) => String(s || "").trim()).filter(Boolean));
          rows = rows.filter((row) => {
            const m = metaOf(row.id);
            const sid = String(m.createdBySessionId || m.session_id || "").trim();
            return sid && wanted.has(sid);
          });
        }
        const limit = Number(body.limit);
        if (Number.isFinite(limit) && limit > 0) {
          rows = rows.slice(0, Math.min(Math.trunc(limit), 500));
        }
        json(res, { artifacts: rows, next_page_token: null });
      });
      return true;
    }
    if (method === "GET" && p === "/api/frame/artifacts") {
      const rel = RELS.has(q.get("rel")) ? q.get("rel") : "mine";
      const search = (q.get("q") || "").toLowerCase();
      const type = q.get("type");
      const idsParam = q.get("ids");
      const limitParam = Number(q.get("limit"));
      const excludeEmpty = q.get("empty") === "exclude";
      const softDeleted = q.get("soft_deleted");
      let rows = listArtifacts();
      if (rel === "favorited") rows = rows.filter((row) => row.starred);
      else if (rel !== "all") rows = rows.filter((row) => row.rel === rel);
      if (idsParam) {
        const existing = names();
        const wantedIds = new Set(
          idsParam
            .split(",")
            .map((s) => resolveId(existing, normalizeIdCandidate(s)))
            .filter(Boolean)
            .map((id) => id.toLowerCase()),
        );
        rows = rows.filter((row) => wantedIds.has(String(row.id).toLowerCase()));
      }
      if (type) {
        const wanted = new Set(
          type
            .split(",")
            .map((s) => {
              const resolved = typeBySlug(s, null);
              return resolved ? typeOf(resolved).slug.toLowerCase() : s.trim().toLowerCase();
            })
            .filter(Boolean),
        );
        rows = rows.filter((row) => wanted.has(String(row.type_slug).toLowerCase()));
      }
      if (search) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(search));
      if (excludeEmpty) rows = rows.filter((row) => !row.empty);
      if (softDeleted === "false") rows = rows.filter((row) => !row.soft_deleted);
      if (Number.isFinite(limitParam) && limitParam > 0) {
        rows = rows.slice(0, Math.min(Math.trunc(limitParam), 500));
      }
      json(res, { artifacts: rows, withheld: { kinds: [] } });
      return true;
    }
    if (method === "GET" && p === "/api/frame/frames") {
      const rel = q.get("rel");
      const limit = Math.min(Math.max(Number(q.get("limit")) || 60, 1), 200);
      const search = (q.get("q") || "").toLowerCase();
      const type = q.get("type");
      let rows = listArtifacts();
      if (rel === "shared") rows = rows.filter((row) => row.rel === "shared");
      if (type) {
        const wanted = new Set(
          type
            .split(",")
            .map((s) => {
              const resolved = typeBySlug(s, null);
              return resolved ? typeOf(resolved).slug.toLowerCase() : s.trim().toLowerCase();
            })
            .filter(Boolean),
        );
        rows = rows.filter((row) => wanted.has(String(row.type_slug).toLowerCase()));
      }
      if (search) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(search));
      rows = rows.slice(0, limit).map((row) => ({ ...row, slug: row.id, plain_page: !row.type_slug }));
      json(res, { frames: rows, starsEnabled: true });
      return true;
    }
    if (method === "GET" && p === "/api/frame/frames/external") {
      const rows = listArtifacts().slice(0, 40).map((row) => ({
        id: row.id,
        title: row.title,
        icon: row.icon,
        tint: row.tint,
        type_slug: row.type_slug,
        type_title: row.type_title,
        created_at: row.created_at,
        updated_at: row.updated_at,
        rel: row.rel,
      }));
      json(res, { frames: rows });
      return true;
    }

    const notFound = () => json(res, { error: { type: "not_found_error" } }, 404);
    const versionsMatch = p.match(/^\/api\/frame\/versions\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "GET" && versionsMatch) {
      const id = resolveId(names(), versionsMatch[1]);
      if (!id) return notFound(), true;
      const { versions } = versionsOf(id);
      json(res, { versions });
      return true;
    }
    const retitle = p.match(/^\/api\/frame\/retitle\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "POST" && retitle) {
      const id = resolveId(names(), retitle[1]);
      if (!id) return notFound(), true;
      withBody(req, res, (raw) => {
        let title = null;
        try { title = JSON.parse(raw)?.title; } catch {}
        if (typeof title === "string" && title) patchMeta(id, { title });
        json(res, frameDocument(id));
      });
      return true;
    }
    const favorite = p.match(/^\/api\/frame\/favorite\/([0-9A-Za-z_-]{8,64})$/);
    if (favorite && (method === "POST" || method === "DELETE")) {
      const id = resolveId(names(), favorite[1]);
      if (!id) return notFound(), true;
      setStarred(id, method === "POST");
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return true;
    }
    const duplicate = p.match(/^\/api\/frame\/duplicate\/([0-9A-Za-z_-]{8,64})$/);
    if (method === "POST" && duplicate) {
      const id = resolveId(names(), duplicate[1]);
      const created = id ? duplicateArtifact(id) : null;
      if (!created) return notFound(), true;
      json(res, frameDocument(created.id));
      return true;
    }
    const frameId = p.match(/^\/api\/frame\/([0-9A-Za-z_-]{8,64})$/);
    if (frameId) {
      const id = resolveId(names(), frameId[1]);
      const exists = Boolean(id) && fs.existsSync(dirOf(id));
      if (method === "DELETE") {
        if (!exists) return notFound(), true;
        json(res, { ok: deleteArtifact(id) });
        return true;
      }
      if (method === "GET") {
        if (exists) {
          touchViewed(id);
          json(res, frameDocument(id));
          return true;
        }
        const builtinType = TYPE_BY_SLUG.get(String(frameId[1]).toLowerCase());
        if (builtinType) {
          json(res, builtinTypeDocument(builtinType.name));
          return true;
        }
        return notFound(), true;
      }
    }
    if (/^\/api\/frame\/perm\/[^/]+\/suggestions$/.test(p)) {
      json(res, { people: [] });
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/people$/.test(p) && method === "POST") {
      withBody(req, res, () => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/compartment$/.test(p) || /^\/api\/frame\/share-key\/[^/]+\/rotate$/.test(p)) {
      withBody(req, res, () => json(res, { share_key: crypto.randomUUID() }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+\/(listing|org)$/.test(p)) {
      withBody(req, res, () => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/perm\/[^/]+$/.test(p)) {
      if (method === "GET") {
        json(res, {
          owner: metaAccount(),
          access: "write",
          shared: false,
          general_access: "restricted",
          people: [],
          version: crypto.randomUUID(),
        });
      } else {
        withBody(req, res, () => json(res, { ok: true, version: crypto.randomUUID() }));
      }
      return true;
    }
    const commentsRoot = p.match(/^\/api\/frame\/comments\/([0-9A-Za-z_-]{8,64})$/);
    if (commentsRoot) {
      const id = resolveId(names(), commentsRoot[1]);
      if (!id) return notFound(), true;
      const commentsFile = path.join(dirOf(id), "comments.json");
      if (method === "GET") {
        const list = readJson(commentsFile, []);
        json(res, { comments: Array.isArray(list) ? list : [] });
        return true;
      }
      if (method === "POST") {
        withBody(req, res, (raw) => {
          let body = {};
          try { body = JSON.parse(raw) || {}; } catch {}
          const list = readJson(commentsFile, []);
          const comments = Array.isArray(list) ? list : [];
          const entry = {
            id: crypto.randomUUID(),
            author: metaAccount(),
            body: typeof body.body === "string" ? body.body : String(body.text || ""),
            anchor: body.anchor ?? null,
            resolved: false,
            replies: [],
            created_at: new Date().toISOString(),
          };
          comments.push(entry);
          writeJson(commentsFile, comments);
          json(res, { comment: entry, ok: true });
        });
        return true;
      }
    }
    if (/^\/api\/frame\/comments\/[^/]+\/(to-claude|reads|people)$/.test(p)) {
      if (method === "GET") json(res, { people: [] });
      else withBody(req, res, () => json(res, { ok: true }));
      return true;
    }
    const commentAction = p.match(/^\/api\/frame\/comments\/([0-9A-Za-z_-]{8,64})\/([^/]+)(?:\/(resolve|reply|reopen))?$/);
    if (commentAction && method !== "GET") {
      const id = resolveId(names(), commentAction[1]);
      if (!id) return notFound(), true;
      const commentId = commentAction[2];
      const action = commentAction[3] || "";
      const commentsFile = path.join(dirOf(id), "comments.json");
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw) || {}; } catch {}
        const list = readJson(commentsFile, []);
        const comments = Array.isArray(list) ? list : [];
        if (method === "DELETE" && !action) {
          writeJson(commentsFile, comments.filter((c) => c?.id !== commentId));
          return json(res, { ok: true });
        }
        const hit = comments.find((c) => c?.id === commentId);
        if (hit) {
          if (action === "resolve") hit.resolved = true;
          else if (action === "reopen") hit.resolved = false;
          else if (action === "reply") {
            hit.replies = Array.isArray(hit.replies) ? hit.replies : [];
            hit.replies.push({
              id: crypto.randomUUID(),
              author: metaAccount(),
              body: typeof body.body === "string" ? body.body : String(body.text || ""),
              created_at: new Date().toISOString(),
            });
          } else if (typeof body.body === "string") {
            hit.body = body.body;
          }
          writeJson(commentsFile, comments);
        }
        json(res, { ok: true, comment: hit || null });
      });
      return true;
    }
    if (/^\/api\/frame\/activity\/[^/]+$/.test(p) && method === "GET") {
      json(res, { views: 0, viewers: [], publicViews: 0, weekly: [], since: null, counted: false });
      return true;
    }
    if (/^\/api\/frame\/activity\/[^/]+\/viewers$/.test(p)) {
      json(res, { viewers: [] });
      return true;
    }
    if (/^\/api\/frame\/participants\/[^/]+$/.test(p)) {
      json(res, { people: [] });
      return true;
    }
    if (/^\/api\/frame\/access-requests\/[^/]+$/.test(p)) {
      json(res, { pending: [], guest_pending: [], guest_pending_incomplete: false });
      return true;
    }
    if (/^\/api\/frame\/access\/[^/]+$/.test(p)) {
      json(res, {});
      return true;
    }
    if (/^\/api\/frame\/agent-space-labels\/[^/]+$/.test(p)) {
      json(res, { labels: [] });
      return true;
    }
    if (/^\/api\/frame\/agent-space/.test(p) || /^\/api\/frame\/quiet-harbor\//.test(p) || /^\/api\/frame\/claim\//.test(p)) {
      if (p.includes("agent-space-resolve")) return json(res, { version: "" }), true;
      if (p.includes("quiet-harbor")) return json(res, { f02: "" }), true;
      json(res, { ok: true });
      return true;
    }
    if (/^\/api\/frame\/user\/resolve\//.test(p) && method === "POST") {
      withBody(req, res, () => json(res, { ok: true, accounts: {}, grants: {}, names: {}, viewer: LOCAL_ACCOUNT.uuid, guests: [] }));
      return true;
    }
    if (/^\/api\/frame\/user\/mint\//.test(p) && method === "POST") {
      withBody(req, res, () => json(res, { ok: true, status: 200, ids: {}, grants: {} }));
      return true;
    }
    if (p === "/api/frame/track" && method === "POST") {
      withBody(req, res, () => json(res, {}));
      return true;
    }
    const lookup = p.match(/^\/api\/frame\/artifact\/(lookup|search)\/([0-9A-Za-z_-]{8,64})$/);
    if (lookup && method === "POST") {
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw) || {}; } catch {}
        let rows = listArtifacts();
        if (lookup[1] === "lookup" && Array.isArray(body.ids)) {
          const wanted = new Set(body.ids.map((v) => String(v).toLowerCase()));
          rows = rows.filter((row) => wanted.has(String(row.id).toLowerCase()));
        } else if (lookup[1] === "search") {
          const needle = String(body.q || "").toLowerCase();
          if (needle) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(needle));
          if (body.type) rows = rows.filter((row) => String(row.type_slug).toLowerCase() === String(body.type).toLowerCase());
        }
        json(res, {
          hits: rows.slice(0, 50).map((row) => ({ id: row.id, title: row.title, type: row.type_slug })),
          entries: Object.fromEntries(rows.slice(0, 50).map((row) => [row.id, { title: row.title, type: row.type_slug }])),
          cursor: null,
        });
      });
      return true;
    }
    if (/^\/api\/frame\/consent\//.test(p) && method === "POST") {
      withBody(req, res, () => json(res, { ops: [{ kind: "comments", decision: "granted", seq: 1 }] }));
      return true;
    }
    const downloadByPrefix = p.match(/^\/api\/frame\/download\/([0-9A-Za-z_-]{8,64})$/);
    if ((method === "GET" || method === "HEAD") && downloadByPrefix) {
      const id = resolveId(names(), normalizeIdCandidate(downloadByPrefix[1]));
      if (!id) return notFound(), true;
      return handleDownload(req, res, url, id);
    }
    const downloadBySuffix = p.match(/^\/api\/frame\/([0-9A-Za-z_-]{8,64})\/download$/);
    if ((method === "GET" || method === "HEAD") && downloadBySuffix) {
      const id = resolveId(names(), normalizeIdCandidate(downloadBySuffix[1]));
      if (!id) return notFound(), true;
      return handleDownload(req, res, url, id);
    }
    const retitleThumb = p.match(/^\/api\/frame\/retitle\/([0-9A-Za-z_-]{8,64})\/thumbnail$/);
    if (retitleThumb && (method === "POST" || method === "PUT")) {
      withBody(req, res, () => json(res, { ok: true }));
      return true;
    }
    if (/^\/api\/frame\/agent-space-labels\/[^/]+$/.test(p)) {
      json(res, { labels: [] });
      return true;
    }
    if (/^\/api\/frame\/(?:control|report|compartment-claim)\/[^/]+$/.test(p)) {
      if (method === "GET") json(res, { ok: true });
      else withBody(req, res, () => json(res, { ok: true }));
      return true;
    }
    const dbCall = p.match(/^\/api\/frame\/db\/([0-9A-Za-z_-]{8,64})\/call$/);
    if (dbCall && method === "POST") {
      const id = resolveId(names(), dbCall[1]);
      if (!id) return notFound(), true;
      withBody(req, res, (raw) => {
        try {
          const parsed = JSON.parse(raw || "{}");
          const result = runDbVerb(id, parsed);
          json(res, result);
        } catch (err) {
          json(res, { error: { type: "invalid_request_error", message: String(err?.message || "Invalid DB call") } }, 400);
        }
      });
      return true;
    }
    const dbSub = p.match(/^\/api\/frame\/db\/([0-9A-Za-z_-]{8,64})\/subscribe$/);
    if (dbSub && method === "POST") {
      withBody(req, res, () => json(res, { error: { type: "unavailable", message: "db streaming disabled locally" } }, 503));
      return true;
    }
    const blobUpload = p.match(/^\/api\/frame\/blob\/([0-9A-Za-z_-]{8,64})\/(?:upload|agent-upload)$/);
    if (blobUpload && method === "POST") {
      const id = resolveId(names(), blobUpload[1]);
      if (!id) return notFound(), true;
      readRawBody(req).then((buf) => {
        if (!buf.length) return json(res, { error: { type: "invalid_request_error", message: "empty body" } }, 400);
        const contentType = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim() || "application/octet-stream";
        const blobId = crypto.randomBytes(16).toString("hex");
        const uploadsDir = uploadsDirOf(id);
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.writeFileSync(path.join(uploadsDir, blobId), buf);
        const index = readUploadsIndex(id);
        const entry = {
          contentType,
          size: buf.length,
          sha256: sha256(buf),
          createdAt: new Date().toISOString(),
        };
        index[blobId] = entry;
        writeUploadsIndex(id, index);
        json(res, { ...uploadRecordToJson(blobId, entry), opaque_id: blobId });
      }).catch((err) => {
        if (!res.headersSent && !res.destroyed) {
          json(res, { error: { type: "invalid_request_error", message: String(err?.message || "upload failed") } }, 400);
        }
      });
      return true;
    }
    const blobList = p.match(/^\/api\/frame\/blob\/([0-9A-Za-z_-]{8,64})\/(?:list|agent-list)$/);
    if (blobList && (method === "GET" || method === "POST")) {
      const id = resolveId(names(), blobList[1]);
      if (!id) return notFound(), true;
      const respondList = (body = {}) => {
        const index = readUploadsIndex(id);
        const entries = Object.entries(index)
          .sort((a, b) => String(a[1]?.createdAt || "").localeCompare(String(b[1]?.createdAt || "")) || a[0].localeCompare(b[0]));
        const totalBytes = entries.reduce((sum, [, e]) => sum + Number(e?.size || 0), 0);
        const limit = Math.min(Math.max(Number(body.limit || q.get("limit")) || 100, 1), 500);
        let start = 0;
        const after = typeof body.after === "string" ? body.after : (q.get("after") || "");
        if (after) {
          const idx = entries.findIndex(([k]) => k === after);
          start = idx >= 0 ? idx + 1 : 0;
        }
        const slice = entries.slice(start, start + limit);
        const nextAfter = start + limit < entries.length && slice.length ? slice.at(-1)[0] : null;
        json(res, {
          assets: slice.map(([blobId, entry]) => uploadRecordToJson(blobId, entry)),
          next_after: nextAfter,
          usage: { files: entries.length, bytes: totalBytes, max_files: 500, max_bytes: 500 * 1024 * 1024 },
        });
      };
      if (method === "GET") {
        respondList();
      } else {
        withBody(req, res, (raw) => {
          let body = {};
          try { body = JSON.parse(raw || "{}") || {}; } catch {}
          respondList(body);
        });
      }
      return true;
    }
    const blobCopy = p.match(/^\/api\/frame\/blob\/([0-9A-Za-z_-]{8,64})\/(?:copy|agent-copy)$/);
    if (blobCopy && method === "POST") {
      const id = resolveId(names(), blobCopy[1]);
      if (!id) return notFound(), true;
      withBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw || "{}") || {}; } catch {}
        const srcId = resolveId(names(), normalizeIdCandidate(body.from || ""));
        if (!srcId) return notFound();
        const srcIndex = readUploadsIndex(srcId);
        const dstIndex = readUploadsIndex(id);
        const dstDir = uploadsDirOf(id);
        fs.mkdirSync(dstDir, { recursive: true });
        const copied = [];
        for (const reqBlobId of Array.isArray(body.ids) ? body.ids : []) {
          const entry = srcIndex[reqBlobId];
          const srcFile = path.join(uploadsDirOf(srcId), String(reqBlobId));
          if (!entry || !fs.existsSync(srcFile)) continue;
          const newId = crypto.randomBytes(16).toString("hex");
          fs.copyFileSync(srcFile, path.join(dstDir, newId));
          dstIndex[newId] = { ...entry, createdAt: new Date().toISOString() };
          copied.push({ from: reqBlobId, ...uploadRecordToJson(newId, dstIndex[newId]) });
        }
        writeUploadsIndex(id, dstIndex);
        json(res, { ok: true, copied });
      });
      return true;
    }
    const blobDelete = p.match(/^\/api\/frame\/blob\/([0-9A-Za-z_-]{8,64})\/([0-9a-f]{16,64})\/(?:delete|agent-delete)$/);
    if (blobDelete && (method === "POST" || method === "DELETE")) {
      const id = resolveId(names(), blobDelete[1]);
      if (!id) return notFound(), true;
      const blobId = blobDelete[2];
      withBody(req, res, () => {
        const index = readUploadsIndex(id);
        const existed = Object.hasOwn(index, blobId);
        delete index[blobId];
        writeUploadsIndex(id, index);
        try { fs.rmSync(path.join(uploadsDirOf(id), blobId), { force: true }); } catch {}
        json(res, { ok: true, deleted: existed });
      });
      return true;
    }
    const self = p.match(/^\/api\/frame\/self\/([0-9A-Za-z_-]{8,64})$/);
    if (self && method === "POST") {
      const id = resolveId(names(), self[1]);
      if (!id) return notFound(), true;
      withBody(req, res, (raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return json(res, { error: { type: "invalid_request_error" } }, 400);
          }
          const prevLatest = latestOf(id).latest;
          const prevVer = prevLatest?.ver || "v1";
          if (parsed.mode === "patch" && parsed.manifest && typeof parsed.manifest === "object" && !Array.isArray(parsed.manifest)) {
            const files = [];
            const remove = [];
            const changed = [];
            for (const [relPath, entry] of Object.entries(parsed.manifest)) {
              const clean = sanitizeRelPath(relPath);
              if (!clean) continue;
              if (entry === null) {
                remove.push(clean);
                changed.push({ path: clean, sha256: null });
              } else if (typeof entry === "string") {
                const buf = Buffer.from(entry, "utf8");
                files.push({ path: clean, content: entry });
                changed.push({ path: clean, sha256: sha256(buf) });
              } else if (entry && typeof entry === "object") {
                const ct = entry.contentType || entry.content_type || mimeOf(clean);
                const encoding = resolveUploadEncoding(entry.encoding, ct, false);
                const rawContent = typeof entry.content === "string"
                  ? entry.content
                  : (typeof entry.text === "string" ? entry.text : (typeof entry.body === "string" ? entry.body : ""));
                const buf = Buffer.from(rawContent, encoding);
                files.push({
                  path: clean,
                  content: rawContent,
                  encoding,
                  content_type: ct,
                });
                changed.push({ path: clean, sha256: sha256(buf) });
              }
            }
            const published = publishVersion(id, files, { mode: "patch", remove });
            const nextLatest = latestOf(id).latest;
            const manifestOut = {};
            for (const item of nextLatest?.files || []) {
              const st = statBlob(id, item);
              manifestOut[item[0]] = { sha256: st.sha256, size: st.size };
            }
            return json(res, {
              ok: true,
              version: published.ver,
              appliedOver: prevVer,
              manifest: manifestOut,
              changed,
            });
          }
          if (typeof parsed.content === "string") {
            const published = publishVersion(id, [{ path: "index.html", content: parsed.content, content_type: "text/html; charset=utf-8" }], { mode: "patch" });
            return json(res, { ok: true, version: published.ver, appliedOver: prevVer });
          }
          const copy = { ...parsed };
          delete copy.baseVersion;
          delete copy.token;
          writeJson(path.join(dirOf(id), "state.json"), copy);
          json(res, { ok: true, version: prevVer });
        } catch (err) {
          json(res, { error: { type: "invalid_request_error", message: String(err?.message || "Invalid self save") } }, 400);
        }
      });
      return true;
    }
    return false;
  }

  // ── <uuid>.claudeusercontent.com / frame 运行时 ─────────────
  /**
   * artifact 内容子域 + 运行时资源。
   * 本地调试 raw 预览也只挂在这里，配 sandbox CSP 隔离主站。
   */
  function handleFrameHost(req, res, url, hostName) {
    const p = url.pathname;
    if (p === "/_warmup") return json(res, {}), true;

    const preview = p.match(/^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/raw$/);
    if (preview && (req.method === "GET" || req.method === "HEAD")) {
      const id = resolveId(names(), preview[1]);
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const html = previewHtml(id);
      if (!html) return send(res, 404, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><p>No preview for this artifact.</p>"), true;
      send(res, 200, "text/html; charset=utf-8", html, {
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      });
      return true;
    }
    const download = p.match(/^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/download$/);
    if (download && (req.method === "GET" || req.method === "HEAD")) {
      const id = resolveId(names(), normalizeIdCandidate(download[1]));
      if (!id) return json(res, { error: "not_found" }, 404), true;
      return handleDownload(req, res, url, id);
    }

    if (p === "/_t") {
      const reqOrigin = typeof req.headers?.origin === "string" ? req.headers.origin : "";
      const cors = FRAME_ORIGINS.includes(reqOrigin)
        ? {
            "access-control-allow-origin": reqOrigin,
            "access-control-allow-credentials": "true",
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "content-type",
            vary: "Origin",
          }
        : {};
      if (req.method === "OPTIONS") {
        res.writeHead(204, { ...cors, "cache-control": "no-store", "content-length": 0 });
        res.end();
        return true;
      }
      const finishTokenExchange = (params) => {
        const ver = params.get("v") || runtimeVersion(DEFAULT_TYPE) || "v1";
        const tok = params.get("__frame_t") || "";
        const setCookie = tok
          ? { "set-cookie": `__Host-frame-asset-${ver}=${tok}; Path=/; Max-Age=3600; Secure; HttpOnly; SameSite=None; Partitioned` }
          : {};
        if (params.get("__frame_renew") === "1" || req.method === "POST") {
          res.writeHead(204, { ...cors, ...setCookie, "cache-control": "no-store" });
          res.end();
          return;
        }
        res.writeHead(302, {
          ...cors,
          ...setCookie,
          location: `/_f/${encodeURIComponent(ver)}/`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        res.end();
      };
      if (req.method === "POST") {
        readBody(req).then((raw) => {
          const merged = new URLSearchParams(url.searchParams);
          for (const [k, v] of new URLSearchParams(raw)) merged.set(k, v);
          finishTokenExchange(merged);
        });
        return true;
      }
      finishTokenExchange(url.searchParams);
      return true;
    }

    if (p.startsWith("/_runtime/") || p.startsWith("/_cas/")) {
      const rel = p.slice(1);
      if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "shared"), rel)) return true;
      const fromAsar = frameAssets?.readRuntime?.(rel);
      if (fromAsar) return send(res, 200, fromAsar.contentType, fromAsar.body), true;
      // ion-dist 与 app.asar 不同 build 时 manifest.<hash>.json 文件名可能不同，自动映射到本机内置清单。
      if (/^\/_runtime\/manifest\.[0-9a-f]+\.json$/i.test(p)) {
        const manifest = frameAssets?.readRuntimeManifest?.();
        if (manifest) return send(res, 200, manifest.contentType, manifest.body), true;
      }
      return json(res, { error: "not_found" }, 404), true;
    }

    const hostFirst = String(hostName).split(".")[0];
    const id = resolveId(names(), hostFirst);
    const builtinHostType = !id ? TYPE_BY_SLUG.get(hostFirst.toLowerCase()) : null;

    const blobServe = /^\/_blob\/([0-9a-f]{16,64})$/.exec(p);
    if (blobServe && (req.method === "GET" || req.method === "HEAD")) {
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const blobId = blobServe[1];
      const index = readUploadsIndex(id);
      const entry = index[blobId];
      const filePath = path.join(uploadsDirOf(id), blobId);
      if (!entry || !fs.existsSync(filePath)) return json(res, { error: "not_found" }, 404), true;
      try {
        const body = fs.readFileSync(filePath);
        send(res, 200, entry.contentType || "application/octet-stream", body, {
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        });
        return true;
      } catch {
        return json(res, { error: "not_found" }, 404), true;
      }
    }

    const match = /^\/_f\/([^/]+)\/?(.*)$/.exec(p);
    if (match) {
      const ver = match[1];
      let rest = match[2] || "index.html";
      try {
        rest = decodeURIComponent(rest);
      } catch {
        return json(res, { error: "bad_request" }, 400), true;
      }
      const isSourceRequest = rest.startsWith("_src/");
      const targetRel = isSourceRequest ? rest.slice("_src/".length) : rest;
      if (!id && builtinHostType) {
        const typeName = builtinHostType.name;
        if (rest === "_files.json") {
          const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
          const files = {};
          for (const f of asarFiles) {
            files[f.path] = {
              sha256: f.sha256 || sha256(frameAssets?.readTypeFile?.(typeName, f.path)?.body || Buffer.alloc(0)),
              size: f.size,
              contentType: bareMime(f.contentType),
            };
          }
          return json(res, { ver, files }), true;
        }
        const typeFile = frameAssets?.readTypeFile?.(typeName, targetRel);
        if (typeFile) return send(res, 200, typeFile.contentType, typeFile.body), true;
        return json(res, { error: "not_found" }, 404), true;
      }
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const meta = metaOf(id);
      const typeName = normalizedTypeName(meta);
      const effective = runtimeVersion(typeName) || ver;
      const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
      const contract = asarManifest?.contract || latestContract().version || "0.2.47";
      const hasQueryToken = url.searchParams.has("__frame_t");
      const cred = hasQueryToken ? "query" : "cookie";
      const htmlHeaders = {
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
        "origin-agent-cluster": "?1",
        "referrer-policy": "no-referrer",
      };

      if (rest === "_files.json") {
        const manifest = frameManifest(ver, id, { includeSyntheticBlank: !hasQueryToken });
        if (manifest) return json(res, manifest), true;
        if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "runtime", effective), "_files.json")) return true;
        return json(res, { ver, files: {} }), true;
      }
      if (meta.type === "html") {
        const cleanStandalone = sanitizeRelPath(targetRel);
        if (!cleanStandalone) return json(res, { error: "not_found" }, 404), true;
        const ownBuf = readFileOf(id, cleanStandalone);
        if (!ownBuf) return json(res, { error: "not_found" }, 404), true;
        const ct = mimeOf(cleanStandalone);
        const isHtml = !isSourceRequest && /^text\/html\b/i.test(ct);
        const outBody = isHtml ? injectFrameRuntime(ownBuf, { contract: meta.contract || contract, cred }) : ownBuf;
        return send(res, 200, ct, outBody, isHtml ? htmlHeaders : {}), true;
      }
      if (targetRel.startsWith("project/")) {
        const clean = sanitizeRelPath(targetRel);
        if (!clean) return json(res, { error: "not_found" }, 404), true;
        const buffer = readFileOf(id, clean);
        if (buffer) return send(res, 200, mimeOf(clean), buffer), true;
        if (hasQueryToken) return json(res, { error: "not_found" }, 404), true;
        const { latest, first } = latestOf(id);
        const hasProject = ((latest?.files) || []).some((entry) => String(entry[0]).startsWith("project/"));
        if (!hasProject && typeName === "design") {
          if (clean === "project/canvas.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankCanvas(meta.title, first?.createdAt))), true;
          }
          if (clean === "project/Artboard-1.dc.html") {
            return send(res, 200, "text/html; charset=utf-8", blankBoardHtml()), true;
          }
        }
        if (!hasProject && typeName === "design_system") {
          if (clean === "project/design-system.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankDesignSystemJson(meta.title))), true;
          }
          if (clean === "project/tokens.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankDesignSystemTokens(meta.title))), true;
          }
        }
        return json(res, { error: "not_found" }, 404), true;
      }
      const cleanOwn = sanitizeRelPath(targetRel);
      if (cleanOwn) {
        const ownBuf = readFileOf(id, cleanOwn);
        if (ownBuf) {
          const ct = mimeOf(cleanOwn);
          const isHtml = !isSourceRequest && /^text\/html\b/i.test(ct);
          const outBody = isHtml ? injectFrameRuntime(ownBuf, { contract, cred }) : ownBuf;
          return send(res, 200, ct, outBody, isHtml ? htmlHeaders : {}), true;
        }
      }
      if (frameRoot) {
        const diskFile = safeDiskPath(path.join(frameRoot, "runtime", effective), targetRel);
        if (diskFile) {
          try {
            const stat = fs.lstatSync(diskFile);
            if (stat.isFile() && !stat.isSymbolicLink()) {
              const ct = mimeOf(diskFile);
              const rawBody = fs.readFileSync(diskFile);
              const isHtml = !isSourceRequest && /^text\/html\b/i.test(ct);
              const outBody = isHtml ? injectFrameRuntime(rawBody, { contract, cred }) : rawBody;
              send(res, 200, ct, outBody, isHtml ? htmlHeaders : {});
              return true;
            }
          } catch {}
        }
      }
      const typeFile = frameAssets?.readTypeFile?.(typeName, targetRel);
      if (typeFile) {
        const isHtml = !isSourceRequest && /^text\/html\b/i.test(typeFile.contentType);
        const outBody = isHtml ? injectFrameRuntime(typeFile.body, { contract, cred }) : typeFile.body;
        return send(res, 200, typeFile.contentType, outBody, isHtml ? htmlHeaders : {}), true;
      }
      if (typeName === "design_system" && targetRel === "index.html") {
        const rawHtml = designSystemViewerHtml(id);
        const outBody = isSourceRequest ? rawHtml : injectFrameRuntime(rawHtml, { contract, cred });
        return send(res, 200, "text/html; charset=utf-8", outBody, isSourceRequest ? {} : htmlHeaders), true;
      }
      return json(res, { error: "not_found" }, 404), true;
    }
    return json(res, { error: "not_found" }, 404), true;
  }

  // ── 本地导出 / 下载（ZIP、单文件、HTML） ───────────────────
  function collectExportFiles(id) {
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    const { latest, first } = latestOf(id);
    const files = [];
    for (const entry of latest?.files || []) {
      const clean = sanitizeRelPath(entry[0]);
      if (!clean) continue;
      const data = readBlob(id, entry);
      if (!data) continue;
      files.push({ path: clean, data, contentType: entry[2] || mimeOf(clean) });
    }
    if (!files.length) {
      if (typeName === "design") {
        files.push(
          { path: "project/canvas.json", data: Buffer.from(JSON.stringify(blankCanvas(meta.title, first?.createdAt), null, 2), "utf8"), contentType: "application/json; charset=utf-8" },
          { path: "project/Artboard-1.dc.html", data: Buffer.from(blankBoardHtml(), "utf8"), contentType: "text/html; charset=utf-8" },
        );
      } else if (typeName === "design_system") {
        files.push(
          { path: "project/design-system.json", data: Buffer.from(JSON.stringify(blankDesignSystemJson(meta.title), null, 2), "utf8"), contentType: "application/json; charset=utf-8" },
          { path: "project/tokens.json", data: Buffer.from(JSON.stringify(blankDesignSystemTokens(meta.title), null, 2), "utf8"), contentType: "application/json; charset=utf-8" },
        );
      }
    }
    return files;
  }

  function handleDownload(req, res, url, id) {
    const meta = metaOf(id);
    const title = String(meta.title || typeOf(meta.type).title || "artifact");
    const files = collectExportFiles(id);
    const requestedPath = url.searchParams.get("path");
    if (requestedPath) {
      const clean = sanitizeRelPath(requestedPath);
      if (!clean) return json(res, { error: "invalid_path" }, 400), true;
      const found = files.find((item) => item.path === clean);
      if (!found) return json(res, { error: "not_found" }, 404), true;
      send(res, 200, found.contentType || mimeOf(clean), found.data, {
        "content-disposition": contentDispositionAttachment(path.basename(clean), "file"),
        "x-content-type-options": "nosniff",
      });
      return true;
    }
    const format = String(url.searchParams.get("format") || "zip").toLowerCase();
    if (format === "html") {
      const htmlEntry = files.find((item) => item.path === "project/index.html")
        || files.find((item) => item.path === "index.html")
        || files.find((item) => /\.html?$/i.test(item.path) && item.path.startsWith("project/"))
        || files.find((item) => /\.html?$/i.test(item.path));
      const body = htmlEntry ? htmlEntry.data : previewHtml(id);
      if (!body) return json(res, { error: "not_found" }, 404), true;
      send(res, 200, "text/html; charset=utf-8", body, {
        "content-disposition": contentDispositionAttachment(`${title}.html`, "artifact.html"),
        "x-content-type-options": "nosniff",
      });
      return true;
    }
    const zip = buildZip(files);
    send(res, 200, "application/zip", zip, {
      "content-disposition": contentDispositionAttachment(`${title}.zip`, "artifact.zip"),
      "x-content-type-options": "nosniff",
    });
    return true;
  }

  function localFallbackViewerHtml(id) {
    const meta = metaOf(id);
    const title = escapeHtml(meta.title || typeOf(meta.type).title || "Artifact");
    const files = collectExportFiles(id);
    const rawUrl = `https://${id}.claudeusercontent.com/__claude_local/artifacts/${id}/raw`;
    const zipUrl = `/__claude_local/artifacts/${id}/download`;
    const fileItems = files
      .map((f) => {
        const href = `${zipUrl}?path=${encodeURIComponent(f.path)}`;
        return `<li><a href="${escapeHtml(href)}"><code>${escapeHtml(f.path)}</code></a> <span>(${f.data.length} B)</span></li>`;
      })
      .join("");
    return `<!doctype html><html lang="zh-CN" data-frame-uuid="${escapeHtml(id)}" data-frame-uchost="${escapeHtml(id)}.claudeusercontent.com"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;padding:24px;background:#faf9f5;color:#1f1e1d;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
main{max-width:960px;margin:0 auto}.bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
h1{font-size:18px;margin:0}.actions{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-block;padding:8px 14px;border-radius:10px;background:#b4472e;color:#fff;text-decoration:none;font-weight:600;font-size:13px}
.btn.sec{background:transparent;color:inherit;border:1px solid rgba(128,128,128,.35)}
iframe{width:100%;height:65vh;border:1px solid rgba(128,128,128,.25);border-radius:12px;background:#fff}
.files{margin-top:16px;padding:16px;border:1px solid rgba(128,128,128,.22);border-radius:12px}
.files h2{font-size:13px;margin:0 0 8px;opacity:.75}ul{margin:0;padding-left:18px}li{margin:4px 0}li a{color:inherit}
</style></head><body><main><div class="bar"><h1>${title}</h1><div class="actions"><a class="btn" href="${zipUrl}">下载全部文件 (.zip)</a><a class="btn sec" href="${zipUrl}?format=html">下载 HTML</a></div></div><iframe sandbox="allow-downloads" src="${escapeHtml(rawUrl)}" title="${title}"></iframe><section class="files"><h2>作品文件（${files.length}）</h2><ul>${fileItems || "<li>暂无文件</li>"}</ul></section></main></body></html>`;
  }

  /** 判断是否为本地作品查看器路径（含 /code/artifact/<id>、/code/frame/<id>、/artifact/<short|base58> 及命中的类型路由）。 */
  function isViewerPath(pathname) {
    if (extractViewerArtifactId(pathname, { allowTypedRoutes: false })) return true;
    const typed = extractViewerArtifactId(pathname, { allowTypedRoutes: true });
    return Boolean(typed && resolveId(names(), typed));
  }

  // ── 查看器外壳：/code/artifact/<uuid> / /artifact/<short> ───
  function serveViewerShell(req, res, url) {
    const candidate = extractViewerArtifactId(url.pathname, { allowTypedRoutes: true });
    if (!candidate) return false;
    const id = resolveId(names(), candidate);
    if (!id) {
      send(res, 404, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><p>Artifact not found</p>");
      return true;
    }
    const resource = officialAssets?.read?.("/frame-shell.html") || frameAssets?.readShell?.("frame-shell.html");
    if (!resource || !resource.body) {
      send(res, 200, "text/html; charset=utf-8", localFallbackViewerHtml(id), { "x-content-type-options": "nosniff" });
      return true;
    }
    const contentHost = `${id}.claudeusercontent.com`;
    const attrs = `data-frame-uuid="${id}" data-frame-uchost="${contentHost}"`;
    const embedded = req.headers["sec-fetch-dest"] === "iframe" && req.headers["sec-fetch-site"] === "same-origin";
    let html = Buffer.isBuffer(resource.body) ? resource.body.toString("utf8") : String(resource.body);
    const inject = (needle, replacement) => {
      const at = html.toLowerCase().indexOf(needle);
      if (at >= 0) html = html.slice(0, at) + replacement + html.slice(at + needle.length);
    };
    inject("<html", `<html ${attrs}${embedded ? " data-embedded" : ""}`);
    inject('<div id="frame-slot"', `<div id="frame-slot" ${attrs}`);
    send(res, 200, "text/html; charset=utf-8", html, { "x-content-type-options": "nosniff" });
    return true;
  }

  /** 当回落到 app.asar 的 resources/frame/shell/ 时，提供 /_shell/* 资源。 */
  function serveShellAsset(res, pathname) {
    if (!pathname.startsWith("/_shell/")) return false;
    const item = frameAssets?.readShell?.(pathname.slice("/_shell/".length));
    if (!item) return false;
    send(res, 200, item.contentType, item.body);
    return true;
  }

  // ── 本地 HTTP 接口 ────────────────────────────────────────
  function previewHtml(id) {
    const { latest } = latestOf(id);
    const files = latest?.files || [];
    const pick = files.find((entry) => entry[0] === "project/index.html") ||
      files.find((entry) => entry[0] === "index.html") ||
      files.find((entry) => /\.html?$/i.test(entry[0]) && String(entry[0]).startsWith("project/")) ||
      files.find((entry) => /\.html?$/i.test(entry[0]));
    const meta = metaOf(id);
    const raw = pick ? readBlob(id, pick) : null;
    if (raw && raw.toString("utf8", 0, Math.min(raw.length, 2000)).includes("<x-dc")) {
      return Buffer.from(previewBridge(id, meta), "utf8");
    }
    if (raw) return raw;
    if (normalizedTypeName(meta) === "design_system") return Buffer.from(designSystemViewerHtml(id), "utf8");
    if (!meta.type || meta.type === "design") return Buffer.from(blankBoardHtml(), "utf8");
    return null;
  }

  function previewBridge(id, meta) {
    const title = escapeHtml(meta.title || "Artifact");
    const url = `/code/artifact/${id}`;
    const downloadUrl = `/__claude_local/artifacts/${id}/download`;
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf9f5;color:#1f1e1d;
font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
.card{max-width:420px;padding:28px 26px;border:1px solid rgba(128,128,128,.25);border-radius:16px;background:color-mix(in srgb,currentColor 4%,transparent);text-align:center}
h1{font-size:16px;margin:0 0 6px}p{margin:0 0 18px;opacity:.75;font-size:13px}.actions{display:flex;justify-content:center;gap:10px;flex-wrap:wrap}
a{display:inline-block;padding:9px 16px;border-radius:10px;background:#b4472e;color:#fff;text-decoration:none;font-weight:600;font-size:13px}
a.sec{background:transparent;color:inherit;border:1px solid rgba(128,128,128,.35)}
</style></head><body><div class="card"><h1>${title}</h1><p>这是一个 design/slides 画板作品，需要 Claude 的 frame 运行时才能交互预览。</p><div class="actions"><a href="${url}" target="_blank" rel="noopener">在 Claude 中打开</a><a class="sec" href="${downloadUrl}">下载作品 (.zip)</a></div></div></body></html>`;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  /** 主站同源元数据与附件下载接口（不含内联 raw HTML，下载强制 attachment + nosniff）。 */
  function handleLocalApi(method, url, req, res) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (method !== "GET" && method !== "HEAD") return false;
    if (p === "/__claude_local/artifacts") {
      json(res, { artifacts: listArtifacts() });
      return true;
    }
    const match = /^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/(meta|download)$/.exec(p);
    if (match) {
      const id = resolveId(names(), normalizeIdCandidate(match[1]));
      if (!id) return json(res, { error: "not_found" }, 404), true;
      if (match[2] === "download") return handleDownload(req, res, url, id);
      json(res, rowOf(id) || { id });
      return true;
    }
    return false;
  }

  const MAX_DESCRIBE_FILE_CHARS = 40_000;

  function listTypeDocFiles(typeName) {
    const all = frameAssets?.listTypeFiles?.(typeName) || [];
    return all
      .map((entry) => (typeof entry === "string" ? entry : entry?.path))
      .filter((rel) => typeof rel === "string" && (rel === "SKILL.md" || (rel.startsWith("artifact-type/reference/") && /\.(?:md|txt|json|css)$/i.test(rel))));
  }

  function readTypeInstructions(typeName) {
    const skill = frameAssets?.readTypeFile?.(typeName, "SKILL.md");
    if (skill?.body?.length) {
      return skill.body.toString("utf8").slice(0, MAX_DESCRIBE_FILE_CHARS);
    }
    const fallbackByType = {
      design:
        "Design artifacts are typed frames kept in files under project/. Write project/canvas.json (v: 3, boards, order) and project/<board>.dc.html artboard files, then publish with publish_files (mode: \"patch\", base_version from the previous result).",
      slides:
        "Slides artifacts are typed frames kept in files under project/. Write project/deck.json and project/slide-*.html files, then publish with publish_files (mode: \"patch\", base_version from the previous result).",
      design_system:
        "Design System artifacts store project/design-system.json, project/tokens.json, project/tokens.css and component files under project/. Publish with publish_files (mode: \"patch\").",
      docs:
        "Docs artifacts keep content files under project/ (starting with project/index.md). Publish with publish_files (mode: \"patch\").",
    };
    return fallbackByType[typeName] || fallbackByType.design;
  }

  // ── /api/artifacts/mcp：claude-artifacts MCP ────────────────
  const TOOLS = [
    {
      name: "create_from_type",
      description:
        "Create a new artifact from a type (Design, Slides, Docs, or Design System). Pass the type's slug (UUID or name) and title. Returns the new artifact's slug, url, version (pass as base_version), and the type's authoring instructions.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "The type's slug (UUID, e.g. bcd2878f-a88d-4094-a616-8e39d8a5fd8a for Design)." },
          type_slug: { type: "string", description: "Alias for slug." },
          title: { type: "string", description: "The new artifact's title, in the user's words." },
        },
      },
    },
    {
      name: "describe_type",
      description:
        "Read an artifact type's authoring instructions (SKILL.md) and list its reference files, or pass file to read one of those reference files (up to 40000 characters).",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "The type's slug (UUID or name), as list_types returned it." },
          file: { type: "string", description: "Optional reference file path from the type's files list (e.g. artifact-type/reference/format.md)." },
        },
        required: ["slug"],
      },
    },
    {
      name: "publish_files",
      description:
        "Publish files to an artifact (creating one if slug is omitted). Pass slug, base_version (from create_from_type or your last publish), mode ('patch' default or 'replace'), and files: each entry has {as, path} (local absolute file path on disk), {as, content, encoding?} (inline content), or {as, from_slug, from_path} (copy from another artifact such as a design system). Write typed artifact content under project/.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "The artifact's slug. Omit to create a new artifact." },
          base_version: { type: "string", description: "The version this publish builds on (from create_from_type or last publish)." },
          title: { type: "string", description: "Browser-tab title." },
          mode: { type: "string", enum: ["patch", "replace"], description: "patch (default) merges named files; replace drops all other files." },
          contract: { type: "string" },
          icon: { type: "string" },
          label: { type: "string" },
          shared_live: { type: "string" },
          overwrite_unread: { type: "array", items: { type: "string" } },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                as: { type: "string", description: "Served path inside the artifact, e.g. project/canvas.json." },
                path: { type: "string", description: "Local absolute file path on disk (when paired with as) or served path (when paired with content)." },
                content: { type: "string", description: "Inline text or base64 file content." },
                content_type: { type: "string" },
                encoding: { type: "string" },
                uri: { type: "string" },
                from_slug: { type: "string" },
                from_path: { type: "string" },
              },
            },
          },
          remove: { type: "array", items: { type: "string" } },
        },
        required: ["files"],
      },
    },
    {
      name: "create_artifact",
      description: "Create an artifact of a type. Alias of create_from_type kept for older hosts.",
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string" }, title: { type: "string" } },
        required: ["slug"],
      },
    },
    {
      name: "publish_version",
      description: "Publish a new version of an artifact with files. Each file is {path, content, content_type?, encoding?} (text by default, base64 when encoding is 'base64'), {as, path} for a local disk file, or {path/as, from_slug, from_path} to copy a file from another artifact such as a design system. Use paths like project/index.html, project/canvas.json, project/tokens.json, or project/tokens.css.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string" },
          base_version: { type: "string" },
          mode: { type: "string", enum: ["patch", "replace"] },
          title: { type: "string" },
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                as: { type: "string" },
                path: { type: "string" },
                content: { type: "string" },
                content_type: { type: "string" },
                encoding: { type: "string" },
                uri: { type: "string" },
                from_slug: { type: "string" },
                from_path: { type: "string" },
              },
            },
          },
          remove: { type: "array", items: { type: "string" } },
        },
        required: ["slug", "files"],
      },
    },
    {
      name: "list_artifacts",
      description: "List the user's local artifacts. Optionally pass type (e.g. 'Design', 'Slides', 'Docs', 'Design System', or a type slug) to filter.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string" },
          limit: { type: "number" },
          shared_only: { type: "boolean" },
        },
      },
    },
    {
      name: "list_design_systems",
      description: "List local design systems, with the default design system first (marked with default: 'user' or 'org').",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "set_default_design_system",
      description: "Set or clear the default design system. Pass slug (artifact id, 'none' to opt out of org default, or null to clear) and optional scope ('user' or 'org').",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: ["string", "null"] },
          scope: { type: "string", enum: ["user", "org"] },
        },
      },
    },
    {
      name: "get_artifact",
      description: "Read one artifact's manifest (versions and files).",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "list_types",
      description: "List the artifact types available on this machine.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional search filter on type title/description." },
        },
      },
    },
    {
      name: "list_files",
      description: "List the files of an artifact's latest version.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "read_file",
      description: "Read one or more files of an artifact by path (pass path with optional 1-based offset/limit, or paths array).",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string" },
          path: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
          offset: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1 },
          max_bytes: { type: "integer", minimum: 1 },
        },
        required: ["slug"],
      },
    },
    {
      name: "delete_artifact",
      description: "Delete an artifact.",
      inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    },
    {
      name: "guide",
      description: "How to author artifacts here: design/slides/design_system artifacts are typed frames. Write project/ files and publish a version; keep each artifact self-contained.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];

  function toolResult(value, isError = false) {
    return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
  }

  function listDesignSystemsPayload() {
    const data = listTypeInstances("design_system");
    const artifacts = data.instances.map((row) => ({
      slug: row.id,
      title: row.title,
      url: row.open_url,
      type_slug: row.type_slug,
      updated_at: row.updated_at,
      ...(row.is_default ? { default: row.is_user_default ? "user" : "org" } : {}),
      is_org_default: row.is_org_default,
      is_user_default: row.is_user_default,
      pinned: Boolean(row.pinned),
    }));
    return {
      artifacts,
      ...(data.user_declined_default && artifacts.length > 0 ? { note: NO_USER_DEFAULT_NOTE } : {}),
    };
  }

  function callTool(name, args = {}) {
    const requireId = (key = "slug") => {
      const candidate = normalizeIdCandidate(args[key] || args.id || args.artifact_slug);
      const id = resolveId(names(), candidate);
      if (!id) throw new Error(`artifact not found: ${args[key] || args.id || args.artifact_slug || ""}`);
      return id;
    };
    switch (name) {
      case "create_from_type":
      case "create_artifact": {
        const typeSlug = args.slug || args.type_slug || args.type || "";
        const { id } = createArtifact(typeSlug, args.title || "");
        const meta = metaOf(id);
        const typeName = normalizedTypeName(meta);
        const type = typeOf(typeName);
        const instructions = readTypeInstructions(typeName);
        return toolResult({
          slug: id,
          url: `${origin}/code/artifact/${id}`,
          download_url: `${origin}/__claude_local/artifacts/${id}/download`,
          version: "v1",
          ver: "v1",
          title: meta.title || type.title,
          owned: true,
          type: typeName,
          type_slug: type.slug,
          content: { kept_in: "files", index: typeIndexPath(typeName) },
          files: listTypeDocFiles(typeName),
          ...(instructions ? { instructions } : {}),
        });
      }
      case "describe_type": {
        const typeName = typeBySlug(args.slug || args.type_slug || args.type || "", null);
        if (!typeName) return toolResult("type not found", true);
        const type = typeOf(typeName);
        const docFiles = listTypeDocFiles(typeName);
        if (typeof args.file === "string" && args.file.trim()) {
          const cleanFile = sanitizeRelPath(args.file);
          if (!cleanFile) return toolResult("invalid file path", true);
          const item = frameAssets?.readTypeFile?.(typeName, cleanFile);
          if (!item) return toolResult(`type file not found: ${cleanFile}`, true);
          const text = item.body.toString("utf8");
          return toolResult({
            slug: type.slug,
            type: typeName,
            file: cleanFile,
            content: text.slice(0, MAX_DESCRIBE_FILE_CHARS),
            truncated: text.length > MAX_DESCRIBE_FILE_CHARS,
          });
        }
        return toolResult({
          slug: type.slug,
          name: typeName,
          title: type.title,
          description: type.description,
          url: `${origin}/code/artifact/${type.slug}`,
          creatable: true,
          content: { kept_in: "files", index: typeIndexPath(typeName) },
          files: docFiles,
          instructions: readTypeInstructions(typeName),
        });
      }
      case "publish_version":
      case "edit_version":
      case "publish_files": {
        const hasSlug = Boolean(args.slug || args.id || args.artifact_slug);
        const id = hasSlug ? requireId() : createArtifact(DEFAULT_TYPE, args.title || "").id;
        const { files: normalizedFiles, extraRemove } = normalizePublishFilesArg(args.files);
        const result = publishVersion(id, normalizedFiles, {
          title: args.title,
          remove: [...(Array.isArray(args.remove) ? args.remove : []), ...extraRemove],
          mode: args.mode === "replace" ? "replace" : "patch",
        });
        const meta = metaOf(id);
        return toolResult({
          ...result,
          slug: id,
          download_url: `${origin}/__claude_local/artifacts/${id}/download`,
          version: result.ver,
          title: meta.title || typeOf(meta.type).title,
          owned: true,
        });
      }
      case "list_artifacts": {
        if (args.shared_only === true) return toolResult([]);
        if (args.type) {
          const resolvedType = typeBySlug(args.type, null);
          if (resolvedType === "design_system") return toolResult(listDesignSystemsPayload());
          if (!resolvedType) return toolResult([]);
          const targetSlug = typeOf(resolvedType).slug.toLowerCase();
          return toolResult(listArtifacts().filter((row) => row.type_slug.toLowerCase() === targetSlug));
        }
        const limit = Number(args.limit);
        const rows = listArtifacts();
        return toolResult(Number.isFinite(limit) && limit >= 1 ? rows.slice(0, Math.min(Math.floor(limit), 500)) : rows);
      }
      case "list_design_systems":
        return toolResult(listDesignSystemsPayload());
      case "set_default_design_system": {
        const scope = args.scope === "org" ? "org" : "user";
        const slug = args.slug ?? args.artifact_slug ?? null;
        const result =
          scope === "org"
            ? slug
              ? setOrgDefault("design_system", slug)
              : clearOrgDefault("design_system")
            : setUserDefault("design_system", slug);
        return toolResult(result, !result.ok);
      }
      case "list_types": {
        const needle = String(args.query || "").trim().toLowerCase();
        const rows = Object.entries(TYPES)
          .map(([typeName, type]) => ({
            name: typeName,
            ...type,
            url: `${origin}/code/artifact/${type.slug}`,
            creatable: true,
            content: { kept_in: "files", index: typeIndexPath(typeName) },
          }))
          .filter(
            (row) =>
              !needle ||
              [row.name, row.title, row.description, row.slug].some((field) => String(field).toLowerCase().includes(needle)),
          );
        return toolResult(rows);
      }
      case "get_artifact": {
        const id = requireId();
        const { doc, latest } = latestOf(id);
        const meta = metaOf(id);
        return toolResult({
          slug: id,
          url: `${origin}/code/artifact/${id}`,
          download_url: `${origin}/__claude_local/artifacts/${id}/download`,
          title: meta.title || typeOf(meta.type).title,
          owned: true,
          read: "owner",
          version: latest?.ver || "v1",
          ...doc,
        });
      }
      case "list_files": {
        const id = requireId();
        const { latest } = latestOf(id);
        return toolResult((latest?.files || []).map((entry) => ({ path: entry[0], content_type: entry[2] })));
      }
      case "read_file": {
        const id = requireId();
        if (Array.isArray(args.paths) && args.paths.length > 0) {
          const out = {};
          for (const rawPath of args.paths.slice(0, 32)) {
            const p = String(rawPath || "");
            const buf = readFileOf(id, p);
            out[p] = buf ? buf.toString("utf8") : null;
          }
          return toolResult({ slug: id, files: out });
        }
        const buffer = readFileOf(id, String(args.path || ""));
        if (!buffer) return toolResult("file not found", true);
        let text = buffer.toString("utf8");
        const offset = Number.isInteger(args.offset) && args.offset >= 1 ? args.offset : null;
        const limit = Number.isInteger(args.limit) && args.limit >= 1 ? args.limit : null;
        if (offset !== null || limit !== null) {
          const lines = text.split("\n");
          const start = (offset ?? 1) - 1;
          const end = limit !== null ? start + limit : lines.length;
          text = lines.slice(start, end).join("\n");
        }
        return toolResult(text);
      }
      case "delete_artifact": {
        const id = requireId();
        return toolResult({ ok: deleteArtifact(id) });
      }
      case "guide":
        return toolResult(
          "Artifacts on this machine are typed frames. create_from_type picks a type (Design/Slides/Docs/Design System); " +
          "list_design_systems lists available design systems (with the default marked); " +
          "publish_version sends the files of the new version (project/*) and can copy design system files via {path, from_slug, from_path}. " +
          "Design artifacts read project/canvas.json and project/<board>.dc.html; slides read project/deck.json and project/slide-*.html; " +
          "design systems store project/design-system.json, project/tokens.json, project/tokens.css and component files. " +
          "Keep everything self-contained, then tell the user what you built and that it opens in the Artifact panel.",
        );
      default:
        return toolResult(`unknown tool: ${name}`, true);
    }
  }

  /** JSON-RPC over HTTP（MCP streamable HTTP）。 */
  async function handleMcp(req, res) {
    const raw = await readBody(req, res);
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return json(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }), true;
    }
    const id = msg.id === undefined ? null : msg.id;
    const reply = (result) => json(res, { jsonrpc: "2.0", id, result }, 200);
    if (msg.method === "initialize") {
      reply({ protocolVersion: msg.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "claude-artifacts", version: "local" } });
      return true;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202, { "content-length": 0 });
      res.end();
      return true;
    }
    if (msg.method === "ping") {
      reply({});
      return true;
    }
    if (msg.method === "tools/list") {
      reply({ tools: TOOLS });
      return true;
    }
    if (msg.method === "tools/call") {
      try {
        reply(callTool(String(msg.params?.name || ""), msg.params?.arguments || {}));
      } catch (error) {
        reply(toolResult(String(error?.message || error), true));
      }
      return true;
    }
    json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
    return true;
  }

  /** 聊天链路给上游模型的 tools 数组（名字对齐官方 MCP 前缀）。 */
  function chatTools() {
    return TOOLS.filter((tool) =>
      [
        "create_from_type",
        "publish_version",
        "list_artifacts",
        "list_design_systems",
        "set_default_design_system",
        "list_types",
        "get_artifact",
        "list_files",
        "read_file",
        "delete_artifact",
      ].includes(tool.name),
    ).map((tool) => ({
      name: `mcp__claude-artifacts__${tool.name}`,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
  }

  /** 执行聊天里模型发起的 artifact 工具调用，返回 {ok, text, artifact?}。 */
  function runChatTool(name, input) {
    const bare = String(name || "").replace(/^mcp__claude-artifacts__/, "");
    if (bare === name) return { ok: false, text: `unknown tool: ${name}` };
    let result;
    try {
      result = callTool(bare, input || {});
    } catch (error) {
      result = toolResult(String(error?.message || error), true);
    }
    const text = result.content?.[0]?.text || "";
    let artifact = null;
    try {
      const value = JSON.parse(text);
      if (
        value &&
        value.slug &&
        bare !== "list_artifacts" &&
        bare !== "list_design_systems" &&
        bare !== "list_types" &&
        bare !== "set_default_design_system"
      ) {
        artifact = { id: value.slug, url: value.url || `${origin}/code/artifact/${value.slug}` };
      }
    } catch {}
    return { ok: !result.isError, text, artifact };
  }

  return {
    artifacts: {
      listArtifacts,
      listTypeInstances,
      getTypeDefaults,
      setOrgDefault,
      clearOrgDefault,
      setUserDefault,
      setPin,
      removePin,
      createArtifact,
      createStandaloneArtifact,
      publishVersion,
      readFileOf,
      deleteArtifact,
      duplicateArtifact,
      frameDocument,
      setStarred,
      touchViewed,
      patchMeta,
      types: TYPES,
    },
    handleFrameApi,
    handleFrameHost,
    handleLocalApi,
    isViewerPath,
    serveViewerShell,
    serveShellAsset,
    handleMcp,
    chatTools,
    runChatTool,
    latestContract,
    storeRoot,
  };
}
