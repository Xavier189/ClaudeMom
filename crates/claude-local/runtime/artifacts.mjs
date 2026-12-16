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

/**
 * 由 uuid / 短 id（忽略连字符、唯一前缀匹配）找回 store 里真实存在的目录名。
 * 只返回 names 里的值或 null，绝不回传调用方输入；前缀命中多于 1 项时视为歧义返回 null，
 * 避免短前缀误删/误改其他作品。
 */
export function resolveId(names, value) {
  const raw = String(value || "");
  if (!raw || !/^[0-9a-f-]+$/i.test(raw)) return null;
  if (names.includes(raw)) return raw;
  const needle = raw.replace(/-/g, "").toLowerCase();
  if (needle.length < 8) return null;
  const matches = names.filter((name) => name.replace(/-/g, "").toLowerCase().startsWith(needle));
  return matches.length === 1 ? matches[0] : null;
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

function blankBoardHtml() {
  return '<!doctype html>\n<html>\n<head><meta charset="utf-8"></head>\n<body>\n<x-dc>\n  <helmet><style>html, body { margin: 0; height: 100%; } body { background: #ffffff; }</style></helmet>\n  <section class="stage" style="width:100%;height:100vh"></section>\n</x-dc>\n</body>\n</html>\n';
}

function blankCanvas(title) {
  const board = "Artboard-1.dc.html";
  return {
    v: 3,
    attachments: {},
    boards: { [board]: { h: 600, title: "Artboard 1", w: 800, x: 0, y: 0 } },
    createdOnFiles: { at: new Date().toISOString(), v: 1 },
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

/** 从 URL、cart_<uuid> 或裸 id 里提取候选标识，再交给 resolveId 做严格校验。 */
function normalizeIdCandidate(value) {
  let raw = String(value || "").trim();
  if (!raw) return "";
  const urlMatch = raw.match(/\/(?:code\/(?:artifact|frame)|artifact)\/([0-9A-Za-z_-]{8,64})(?:[/?#]|$)/i);
  if (urlMatch) raw = urlMatch[1];
  if (raw.toLowerCase().startsWith("cart_")) raw = raw.slice(5);
  return raw;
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
  log = () => {},
}) {
  const LOCAL_ACCOUNT = {
    uuid: String(localAccount?.uuid || "00000000-0000-0000-0000-000000000000"),
    name: String(localAccount?.name || "You"),
    email: String(localAccount?.email || "you@local"),
  };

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
      const type = typeOf(meta.type);
      const createdAt = first?.createdAt || null;
      const updatedAt = latest?.createdAt || createdAt;
      const title = meta.title || type.title;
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
        description: type.description,
        icon: type.icon,
        tint: type.tint,
        type_slug: type.slug,
        type_title: type.title,
        typeSlug: type.slug,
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
        favicon: type.favicon,
        icon_key: type.icon_key,
        open_url: `${origin}/code/artifact/${id}`,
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

  /** 新建一个空作品，返回 uuid。 */
  function createArtifact(typeSlug, title = "") {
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
    if (title) {
      meta.title = String(title);
      writeJson(path.join(dir, "desktop.json"), meta);
    }
    fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
    const existingNames = names();
    const entries = [];
    const inlineRemoved = [];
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
        fs.writeFileSync(blobPath(id, hash), copied);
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
        fs.writeFileSync(blobPath(id, hash), buffer);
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
      fs.writeFileSync(blobPath(id, hash), buffer);
      entries.push([filePath, hash, file.content_type || file.contentType || mimeOf(filePath)]);
    }
    const { doc, versions } = versionsOf(id);
    const removed = new Set([...(Array.isArray(remove) ? remove : []), ...inlineRemoved].map(String));
    const previousFiles =
      mode === "replace"
        ? []
        : (versions[versions.length - 1]?.files || []).filter((entry) => !removed.has(String(entry[0])));
    const merged = new Map(previousFiles.map((entry) => [entry[0], entry]));
    for (const entry of entries) merged.set(entry[0], entry);
    const ver = `v${versions.length + 1}`;
    versions.push({ ver, createdAt: new Date().toISOString(), entry: "publish", files: [...merged.values()] });
    doc.versions = versions;
    writeJson(path.join(dir, "artifact.json"), doc);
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

  /** 某类型的全部实例及默认项/置顶状态（用于底部设计系统选择器与 list_design_systems）。 */
  function listTypeInstances(typeSlugOrName, { limit = 200, search = "" } = {}) {
    const typeName = typeBySlug(typeSlugOrName, null);
    if (!typeName) {
      return { instances: [], default: null, org_default: null, user_default: null, defaults: null, pins: [], user_declined_default: false };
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
    const needle = String(search || "").trim().toLowerCase();
    let rows = listArtifacts().filter((row) => row.type_slug.toLowerCase() === type.slug.toLowerCase());
    if (needle) rows = rows.filter((row) => String(row.title || "").toLowerCase().includes(needle));
    const instances = rows.map((row) => ({
      ...row,
      slug: row.id,
      name: row.title,
      url: row.open_url,
      owner: { kind: "account", account_uuid: LOCAL_ACCOUNT.uuid, email_address: LOCAL_ACCOUNT.email },
      read_mode: "org",
      is_default: row.id === effectiveDefaultId,
      is_org_default: row.id === orgDefaultId,
      is_user_default: row.id === userDefaultId,
      is_org_default_off: row.id === orgDefaultId && userDeclined,
      pinned: pinSet.has(row.id),
    }));
    instances.sort(
      (a, b) =>
        Number(b.is_default) - Number(a.is_default) ||
        Number(b.is_org_default) - Number(a.is_org_default) ||
        Number(b.pinned) - Number(a.pinned) ||
        String(b.sort_time || "").localeCompare(String(a.sort_time || "")),
    );
    const capped = instances.slice(0, Math.min(Math.max(Number(limit) || 200, 1), 500));
    return {
      instances: capped,
      default: effectiveDefaultId,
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
    if (fromAsar) return fromAsar;
    return { contract: null, version: null };
  }

  function frameManifest(ver, id) {
    const diskFile = safeDiskPath(frameRoot, `runtime/${ver}/_files.json`);
    let manifest = diskFile ? readJson(diskFile, null) : null;
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    if (!manifest || typeof manifest !== "object") {
      const asarFiles = frameAssets?.listTypeFiles?.(typeName) || [];
      if (asarFiles.length) {
        manifest = { files: {} };
        for (const f of asarFiles) {
          manifest.files[f.path] = {
            size: f.size,
            contentType: f.contentType,
          };
        }
      } else if (typeName === "design_system") {
        const viewerBuf = Buffer.from(designSystemViewerHtml(id), "utf8");
        manifest = {
          files: {
            "index.html": { sha256: sha256(viewerBuf), size: viewerBuf.length, contentType: "text/html; charset=utf-8" },
          },
        };
      } else {
        return null;
      }
    }
    if (!manifest.files || typeof manifest.files !== "object") manifest.files = {};
    for (const key of Object.keys(manifest.files)) {
      if (key.startsWith("project/")) delete manifest.files[key];
    }
    const { latest } = latestOf(id);
    const project = ((latest?.files) || []).filter((entry) => String(entry[0]).startsWith("project/"));
    for (const entry of project) {
      const { sha256: digest, size } = statBlob(id, entry);
      manifest.files[entry[0]] = {
        sha256: digest,
        size,
        contentType: entry[2] || mimeOf(entry[0]),
      };
    }
    // 空白 design：提供最小画布，避免查看器白屏。
    if (!project.length && (!meta.type || meta.type === "design")) {
      for (const [name, buffer] of [
        ["project/canvas.json", Buffer.from(JSON.stringify(blankCanvas(meta.title)), "utf8")],
        ["project/Artboard-1.dc.html", Buffer.from(blankBoardHtml(), "utf8")],
      ]) {
        manifest.files[name] = {
          sha256: sha256(buffer),
          size: buffer.length,
          contentType: name.endsWith(".json") ? "application/json" : "text/html",
        };
      }
    }
    // 空白 design_system：提供最小 tokens/metadata 文件。
    if (!project.length && typeName === "design_system") {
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

  /** 作品文档：优先模板覆写，缺省从本机 app.asar 类型清单装配，保证无录制文件也可直接运行。 */
  function frameDocument(id) {
    const meta = metaOf(id);
    const typeName = normalizedTypeName(meta);
    const type = typeOf(typeName);
    const template = templateFor(typeName);
    const asarManifest = frameAssets?.readTypeManifest?.(typeName) || null;
    const asarBaseFiles = (frameAssets?.listTypeFiles?.(typeName) || []).map((f) => ({
      path: f.path,
      size: f.size,
      contentType: f.contentType,
    }));
    const fallbackFiles =
      !template && !asarBaseFiles.length && typeName === "design_system"
        ? [{ path: "index.html", size: Buffer.byteLength(designSystemViewerHtml(id), "utf8"), contentType: "text/html; charset=utf-8" }]
        : asarBaseFiles;
    const baseFiles = template?.files ? [...template.files] : fallbackFiles;
    const doc = template
      ? { ...template }
      : {
          kind: "authed",
          ver: runtimeVersion(typeName),
          typeInstance: true,
          contract: asarManifest?.contract || latestContract().version || "0.2.47",
          capabilities: asarManifest?.capabilities || {},
          perm: { role: "owner" },
          files: baseFiles,
        };
    const { latest, first } = latestOf(id);
    const projectFiles = ((latest?.files) || []).map((entry) => {
      const { sha256: digest, size } = statBlob(id, entry);
      return {
        path: entry[0],
        size,
        contentType: entry[2] || mimeOf(entry[0]),
        sha256: digest,
      };
    });
    if (!doc.kind) doc.kind = "authed";
    if (!doc.ver) doc.ver = runtimeVersion(typeName);
    doc.title = meta.title || type.title;
    doc.favicon = type.favicon;
    doc.icon = type.icon;
    doc.tint = type.tint;
    doc.typeTitle = type.title;
    doc.typeSlug = type.slug;
    doc.type = { ...(doc.type || {}), slug: type.slug };
    doc.viewerPath = `/artifact/${frameShortId(id)}`;
    doc.id = id;
    doc.files = (doc.files || []).filter((file) => !String(file.path).startsWith("project/")).concat(projectFiles);
    doc.created_at = first?.createdAt || doc.created_at || null;
    doc.updated_at = latest?.createdAt || doc.updated_at || null;
    return doc;
  }

  // ── HTTP 小工具 ─────────────────────────────────────────────
  function send(res, status, type, body, extra = {}) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    res.writeHead(status, {
      "content-type": type,
      "content-length": buffer.length,
      "cache-control": "no-store",
      ...extra,
    });
    res.end(buffer);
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

  function readBody(req) {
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
        if (size < MAX_BODY_BYTES) {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      req.on("end", finish);
      req.on("error", finish);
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
      readBody(req).then(() => {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
      });
      return true;
    }
    if (p === "/api/frame/member-org" && method === "POST") {
      readBody(req).then(() => json(res, { ok: true }));
      return true;
    }
    if (method === "GET" && p === "/api/frame/types") {
      json(res, {
        types: Object.entries(TYPES).map(([name, type]) => ({
          slug: type.slug,
          title: type.title,
          favicon: type.favicon,
          icon: type.icon,
          tint: type.tint,
          icon_key: type.icon_key,
          description: type.description,
          show_in_create_menus: true,
          name,
        })),
      });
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
      withBody(req, res, (raw) => {
        let title = "";
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.title === "string") title = parsed.title;
        } catch {}
        const typeName = typeBySlug(slug);
        const { id } = createArtifact(typeName, title);
        json(res, { slug: id, id, url: `${origin}/code/artifact/${id}`, type_slug: typeOf(typeName).slug });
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
    if (method === "GET" && p === "/api/frame/artifacts/by-session") {
      json(res, { artifacts: listArtifacts() });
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
      rows = rows.slice(0, limit).map((row) => ({ ...row, slug: row.id }));
      json(res, { frames: rows });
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
        if (!exists) return notFound(), true;
        touchViewed(id);
        json(res, frameDocument(id));
        return true;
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
    if (/^\/api\/frame\/comments\/[^/]+$/.test(p) && method === "GET") {
      json(res, { comments: [] });
      return true;
    }
    if (/^\/api\/frame\/comments\/[^/]+\/(to-claude|reads|people)$/.test(p)) {
      if (method === "GET") json(res, { people: [] });
      else withBody(req, res, () => json(res, { ok: true }));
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
        json(res, { hits: rows.slice(0, 50).map((row) => ({ id: row.id, title: row.title, type: row.type_slug })), cursor: null });
      });
      return true;
    }
    if (/^\/api\/frame\/consent\//.test(p) && method === "POST") {
      withBody(req, res, () => json(res, { ops: [{ kind: "comments", decision: "granted", seq: 1 }] }));
      return true;
    }
    const self = p.match(/^\/api\/frame\/self\/([0-9A-Za-z_-]{8,64})$/);
    if (self && method === "POST") {
      const id = resolveId(names(), self[1]);
      if (!id) return notFound(), true;
      withBody(req, res, (raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8"));
          if (parsed && typeof parsed === "object") {
            delete parsed.baseVersion;
            delete parsed.token;
            writeJson(path.join(dirOf(id), "state.json"), parsed);
          }
          json(res, { ok: true });
        } catch {
          json(res, { error: { type: "invalid_request_error" } }, 400);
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

    if (p === "/_t") {
      if (url.searchParams.get("__frame_renew") === "1") {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        return true;
      }
      const ver = url.searchParams.get("v") || runtimeVersion(DEFAULT_TYPE) || "v1";
      res.writeHead(302, { location: `/_f/${encodeURIComponent(ver)}/`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end();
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

    const id = resolveId(names(), String(hostName).split(".")[0]);

    const match = /^\/_f\/([^/]+)\/?(.*)$/.exec(p);
    if (match) {
      const ver = match[1];
      let rest = match[2] || "index.html";
      try {
        rest = decodeURIComponent(rest);
      } catch {
        return json(res, { error: "bad_request" }, 400), true;
      }
      if (!id) return json(res, { error: "not_found" }, 404), true;
      const meta = metaOf(id);
      const typeName = normalizedTypeName(meta);
      const effective = runtimeVersion(typeName) || ver;

      if (rest === "_files.json") {
        const manifest = frameManifest(effective, id);
        if (manifest) return json(res, manifest), true;
        if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "runtime", effective), "_files.json")) return true;
        return json(res, { files: {} }), true;
      }
      if (rest.startsWith("project/")) {
        const clean = sanitizeRelPath(rest);
        if (!clean) return json(res, { error: "not_found" }, 404), true;
        const buffer = readFileOf(id, clean);
        if (buffer) return send(res, 200, mimeOf(clean), buffer), true;
        const { latest } = latestOf(id);
        const hasProject = ((latest?.files) || []).some((entry) => String(entry[0]).startsWith("project/"));
        if (!hasProject && typeName === "design") {
          if (clean === "project/canvas.json") {
            return send(res, 200, "application/json; charset=utf-8", JSON.stringify(blankCanvas(meta.title))), true;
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
      if (frameRoot && sendSafeDiskFile(res, path.join(frameRoot, "runtime", effective), rest)) return true;
      const typeFile = frameAssets?.readTypeFile?.(typeName, rest);
      if (typeFile) return send(res, 200, typeFile.contentType, typeFile.body), true;
      if (typeName === "design_system" && rest === "index.html") {
        return send(res, 200, "text/html; charset=utf-8", designSystemViewerHtml(id)), true;
      }
      return json(res, { error: "not_found" }, 404), true;
    }
    return json(res, { error: "not_found" }, 404), true;
  }

  // ── 查看器外壳：/code/artifact/<uuid> / /artifact/<short> ───
  function serveViewerShell(req, res, url) {
    const match = /^\/(?:code\/(?:artifact|frame)|artifact)\/([0-9A-Za-z_-]{8,36})$/.exec(url.pathname);
    if (!match) return false;
    const id = resolveId(names(), match[1]);
    if (!id) {
      send(res, 404, "text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><p>Artifact not found</p>");
      return true;
    }
    const resource = officialAssets?.read?.("/frame-shell.html") || frameAssets?.readShell?.("frame-shell.html");
    if (!resource || !resource.body) {
      send(res, 503, "text/plain; charset=utf-8", "frame shell unavailable");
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
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf9f5;color:#1f1e1d;
font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}@media(prefers-color-scheme:dark){body{background:#1c1b19;color:#f0ece4}}
.card{max-width:420px;padding:28px 26px;border:1px solid rgba(128,128,128,.25);border-radius:16px;background:color-mix(in srgb,currentColor 4%,transparent);text-align:center}
h1{font-size:16px;margin:0 0 6px}p{margin:0 0 18px;opacity:.75;font-size:13px}
a{display:inline-block;padding:9px 16px;border-radius:10px;background:#b4472e;color:#fff;text-decoration:none;font-weight:600;font-size:13px}
</style></head><body><div class="card"><h1>${title}</h1><p>这是一个 design/slides 画板作品，需要 Claude 的 frame 运行时才能交互预览。</p><a href="${url}" target="_blank" rel="noopener">在 Claude 中打开</a></div></body></html>`;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  /** 主站同源元数据接口（不含 raw HTML）。 */
  function handleLocalApi(method, url, req, res) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (method !== "GET" && method !== "HEAD") return false;
    if (p === "/__claude_local/artifacts") {
      json(res, { artifacts: listArtifacts() });
      return true;
    }
    const match = /^\/__claude_local\/artifacts\/([0-9A-Za-z_-]{8,64})\/(meta)$/.exec(p);
    if (match) {
      const id = resolveId(names(), match[1]);
      if (!id) return json(res, { error: "not_found" }, 404), true;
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
      pinned: row.pinned,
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
    const raw = await readBody(req);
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
      publishVersion,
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
    serveViewerShell,
    serveShellAsset,
    handleMcp,
    chatTools,
    runChatTool,
    latestContract,
    storeRoot,
  };
}
