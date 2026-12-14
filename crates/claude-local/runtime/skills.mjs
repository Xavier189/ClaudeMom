// 录制版（1p）本地 Skills：读取已有本地技能 + 自定义 ZIP 上传 / 建改删 / 启停持久化 + .skill 下载打包。
//
// 桌面端 1p 模式不走本地 skill storage（usesLocalSkillStorage() === false），所有列表、下载与增删改都经
// `/api/organizations/<org>/skills/*` 以及「自定义 → Skills → 我的」所读的 `/library/mine?kind=skill`。
// 这里统一把三类来源并入同一套账号侧接口：
// 1. 托管技能（`<skillsRoot>/items/<id>/`）：用户通过「添加 Skill」上传 ZIP、简单创建/编辑/复制/重命名后的持久目录；
// 2. 用户本机 CLI 技能（`~/.claude/skills/<name>/SKILL.md`）：只读发现，启停/隐藏记在索引里，编辑时写时复制到托管目录；
// 3. 桌面端 `skills-plugin` 目录里外部工具（如 magpie）写入的非内置用户技能（跳过内置 anthropic 技能与本服务自身同步下去的条目）。
//
// 启用中的本地技能在 Cowork / SkillsPlugin 同步时会请求 `download-dot-skill-file?skill_id=...`，
// 这里按官方 `.skill` 规范实时打成 `<skill-name>/...` 结构的标准 ZIP 返回（保留 SKILL.md、scripts、templates 与可执行位）。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const MAX_ZIP_FILES = 2000;
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;
const LOCAL_MANAGED_PREFIX = "skill_local_";
const LOCAL_EXTERNAL_PREFIX = "skill_local_ext_";

const BUILTIN_ANTHROPIC_NAMES = new Set([
  "setup-claude",
  "setup-cowork",
  "consolidate-memory",
  "explain-usage",
]);

const RESERVED_SKILL_NAMES = new Set([
  "claude",
  "anthropic",
  "admin",
  "system",
  "default",
  "builtin",
]);

function normalizeSkillSlug(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/\.(?:zip|skill|md)$/i, "")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function isValidSkillName(name) {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (/[\\/\0<>:"|?*]/.test(trimmed)) return false;
  return !RESERVED_SKILL_NAMES.has(trimmed.toLowerCase());
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseYamlBool(val) {
  if (typeof val === "boolean") return val;
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "true" || s === "yes") return true;
  if (s === "false" || s === "no") return false;
  return null;
}

/**
 * 解析 SKILL.md 顶部的 YAML frontmatter（支持引号、折叠 `>` 与字面 `|` 多行块）。
 */
export function parseSkillMarkdown(text) {
  const raw = String(text ?? "");
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) {
    return {
      hasFrontmatter: false,
      name: "",
      description: "",
      userInvocable: true,
      disableModelInvocation: null,
      body: normalized.trim(),
      raw,
    };
  }
  const fmText = match[1];
  const body = normalized.slice(match[0].length);
  const fields = new Map();
  const lines = fmText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = /^([a-zA-Z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const rest = kv[2].trim();
    if (rest === "|" || rest === "|-" || rest === "|+" || rest === ">" || rest === ">-" || rest === ">+") {
      const folded = rest.startsWith(">");
      const block = [];
      let indent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim()) {
          block.push("");
          i++;
          continue;
        }
        const lead = /^([ \t]+)/.exec(next);
        if (!lead) break;
        if (indent === null) indent = lead[1].length;
        block.push(next.slice(Math.min(indent, lead[1].length)));
        i++;
      }
      while (block.length && block[block.length - 1] === "") block.pop();
      fields.set(key, folded ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n"));
    } else {
      fields.set(key, unquoteYamlScalar(rest));
    }
  }
  const userInvocableRaw = fields.has("user-invocable") ? fields.get("user-invocable") : fields.get("user_invocable");
  const disableModelRaw = fields.has("disable-model-invocation")
    ? fields.get("disable-model-invocation")
    : fields.get("disable_model_invocation");
  const userInvocable = parseYamlBool(userInvocableRaw);
  const disableModelInvocation = parseYamlBool(disableModelRaw);
  return {
    hasFrontmatter: true,
    name: String(fields.get("name") ?? "").trim(),
    description: String(fields.get("description") ?? "").trim(),
    userInvocable: userInvocable === null ? true : userInvocable,
    disableModelInvocation,
    body: body.replace(/^\n+/, ""),
    raw,
  };
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? ""));
}

export function formatSkillMarkdown({ name, description, instructions }) {
  const lines = [
    "---",
    `name: ${yamlQuote(name)}`,
    `description: ${yamlQuote(description ?? "")}`,
    "---",
    "",
    String(instructions ?? "").trimEnd(),
    "",
  ];
  return lines.join("\n");
}

function rewriteFrontmatterName(rawText, newName) {
  const normalized = String(rawText ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(\n|$)/.exec(normalized);
  if (!match) {
    return formatSkillMarkdown({ name: newName, description: "", instructions: normalized });
  }
  const fmLines = match[1].split("\n");
  let replaced = false;
  for (let i = 0; i < fmLines.length; i++) {
    if (/^name[ \t]*:/i.test(fmLines[i])) {
      fmLines[i] = `name: ${yamlQuote(newName)}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) fmLines.unshift(`name: ${yamlQuote(newName)}`);
  return `---\n${fmLines.join("\n")}\n---${match[2]}${normalized.slice(match[0].length)}`;
}

function isIgnoredArchivePath(entryPath) {
  const parts = entryPath.split("/").filter(Boolean);
  if (!parts.length) return true;
  if (parts[0] === "__MACOSX") return true;
  for (const part of parts) {
    if (part === ".DS_Store" || part === "Thumbs.db" || part.startsWith("._")) return true;
  }
  return false;
}

function sanitizeZipRelPath(rawName) {
  const unified = String(rawName ?? "").replace(/\\/g, "/");
  if (!unified || unified.includes("\0")) throw new Error("ZIP 条目路径无效");
  if (unified.startsWith("/") || /^[a-zA-Z]:/.test(unified)) {
    throw new Error(`ZIP 条目不允许绝对路径: ${unified}`);
  }
  const parts = unified.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error(`ZIP 条目不允许越界路径: ${unified}`);
  }
  return parts.join("/");
}

/**
 * 解析标准 ZIP（支持 Stored=0 与 Deflate=8），自动忽略 OS 元数据、校验路径越界与解压体积上限，
 * 并在所有条目共享同一顶层目录时剥离该目录前缀（与 Claude Desktop 的 HWc 一致）。
 */
export function parseZip(zip, options = {}) {
  const maxFiles = options.maxFiles ?? MAX_ZIP_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const buf = Buffer.isBuffer(zip) ? zip : Buffer.from(zip);
  const END = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  let end = -1;
  for (let at = buf.length - 22; at >= Math.max(0, buf.length - 22 - 0xffff); at--) {
    if (buf.readUInt32LE(at) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("上传的文件不是有效的 ZIP 压缩包");
  const count = buf.readUInt16LE(end + 10);
  if (count > maxFiles * 4) throw new Error("ZIP 条目数量超出上限");
  let at = buf.readUInt32LE(end + 16);
  const rawEntries = [];
  let totalBytes = 0;

  for (let index = 0; index < count; index++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL) {
      throw new Error("ZIP 中央目录损坏");
    }
    const method = buf.readUInt16LE(at + 10);
    const expectedCrc = buf.readUInt32LE(at + 16);
    const compressedSize = buf.readUInt32LE(at + 20);
    const uncompressedSize = buf.readUInt32LE(at + 24);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const externalAttrs = buf.readUInt32LE(at + 38);
    const localAt = buf.readUInt32LE(at + 42);
    const rawName = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;

    if (rawName.endsWith("/")) continue;
    const rel = sanitizeZipRelPath(rawName);
    if (!rel || isIgnoredArchivePath(rel)) continue;
    if (rawEntries.length >= maxFiles) throw new Error("ZIP 文件数量超出上限");
    if (uncompressedSize > maxTotalBytes || totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error("ZIP 解压后体积超出上限（32MB）");
    }
    if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== LOCAL) {
      throw new Error("ZIP 本地文件头损坏");
    }
    const localNameLen = buf.readUInt16LE(localAt + 26);
    const localExtraLen = buf.readUInt16LE(localAt + 28);
    const dataAt = localAt + 30 + localNameLen + localExtraLen;
    if (dataAt + compressedSize > buf.length) throw new Error("ZIP 数据区截断");
    const slice = buf.subarray(dataAt, dataAt + compressedSize);
    let data;
    if (method === 0) {
      data = Buffer.from(slice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(slice, { maxOutputLength: maxTotalBytes - totalBytes });
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})`);
    }
    if (zlib.crc32(data) !== expectedCrc) {
      throw new Error(`ZIP 文件校验失败: ${rel}`);
    }
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) throw new Error("ZIP 解压后体积超出上限（32MB）");
    const unixMode = (externalAttrs >>> 16) & 0o777;
    rawEntries.push({ path: rel, data, mode: unixMode || 0o644 });
  }

  let commonTopDir = "";
  if (rawEntries.length > 0 && rawEntries.every((entry) => entry.path.includes("/"))) {
    const firstDir = rawEntries[0].path.slice(0, rawEntries[0].path.indexOf("/"));
    const prefix = `${firstDir}/`;
    if (firstDir && rawEntries.every((entry) => entry.path.startsWith(prefix))) {
      commonTopDir = firstDir;
    }
  }
  const files = rawEntries.map((entry) => ({
    path: commonTopDir ? entry.path.slice(commonTopDir.length + 1) : entry.path,
    data: entry.data,
    mode: entry.mode,
  }));
  return { files, commonTopDir };
}

/**
 * 将一组内存文件打成标准 ZIP（UTF-8 文件名、Deflate 压缩、CRC32、保留 Unix 权限位）。
 */
export function buildZip(entries) {
  const END = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  const UTF8_FLAG = 0x0800;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(String(entry.name).replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = zlib.crc32(raw);
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const mode = ((entry.mode ?? 0o644) & 0o777) | 0o100000;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(payload.length >>> 0, 18);
    local.writeUInt32LE(raw.length >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(payload.length >>> 0, 20);
    central.writeUInt32LE(raw.length >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset >>> 0, 42);

    localParts.push(local, nameBuf, payload);
    centralParts.push(central, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(END, 0);
  tail.writeUInt16LE(0, 4);
  tail.writeUInt16LE(0, 6);
  tail.writeUInt16LE(entries.length, 8);
  tail.writeUInt16LE(entries.length, 10);
  tail.writeUInt32LE(centralSize >>> 0, 12);
  tail.writeUInt32LE(offset >>> 0, 16);
  tail.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, tail]);
}

/**
 * 解析 multipart/form-data，返回 { fields: Map<string, string>, files: Map<string, { filename, type, data }> }。
 */
export function parseMultipart(contentType, raw) {
  const match = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(String(contentType ?? ""));
  if (!match) return { fields: new Map(), files: new Map() };
  const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
  const sep = Buffer.from("\r\n\r\n");
  const fields = new Map();
  const files = new Map();
  let at = raw.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (raw[start] === 0x2d && raw[start + 1] === 0x2d) break; // -- closing
    const headerStart = raw[start] === 0x0d && raw[start + 1] === 0x0a ? start + 2 : start;
    const headerEnd = raw.indexOf(sep, headerStart);
    if (headerEnd < 0) break;
    const next = raw.indexOf(boundary, headerEnd + 4);
    if (next < 0) break;
    const headers = raw.subarray(headerStart, headerEnd).toString("utf8");
    let bodyEnd = next;
    if (bodyEnd >= 2 && raw[bodyEnd - 2] === 0x0d && raw[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    const body = raw.subarray(headerEnd + 4, bodyEnd);
    const nameMatch = /name="([^"]+)"/i.exec(headers);
    if (nameMatch) {
      const fieldName = nameMatch[1];
      const fileMatch = /filename="([^"]*)"/i.exec(headers);
      if (fileMatch) {
        const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
        files.set(fieldName, {
          filename: fileMatch[1],
          type: typeMatch?.[1]?.trim() ?? "application/octet-stream",
          data: Buffer.from(body),
        });
      } else {
        fields.set(fieldName, body.toString("utf8"));
      }
    }
    at = next;
  }
  return { fields, files };
}

function defaultDiscoverySources() {
  if (typeof process.env.CLAUDE_LOCAL_SKILLS_SOURCES === "string") {
    try {
      const parsed = JSON.parse(process.env.CLAUDE_LOCAL_SKILLS_SOURCES);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return [];
  }
  const home = os.homedir();
  const sources = [];
  if (home) {
    sources.push({ kind: "claude-home", path: path.join(home, ".claude", "skills") });
  }
  if (process.platform === "darwin" && home) {
    sources.push({
      kind: "skills-plugin",
      path: path.join(home, "Library", "Application Support", "Claude", "local-agent-mode-sessions", "skills-plugin"),
    });
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || (home ? path.join(home, "AppData", "Roaming") : "");
    if (appData) {
      sources.push({
        kind: "skills-plugin",
        path: path.join(appData, "Claude", "local-agent-mode-sessions", "skills-plugin"),
      });
    }
    const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
    if (localAppData) {
      const packagesDir = path.join(localAppData, "Packages");
      try {
        for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
          if (entry.isDirectory() && /^Claude_/i.test(entry.name)) {
            sources.push({
              kind: "skills-plugin",
              path: path.join(packagesDir, entry.name, "LocalCache", "Roaming", "Claude", "local-agent-mode-sessions", "skills-plugin"),
            });
          }
        }
      } catch {}
    }
  } else if (home) {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    sources.push({
      kind: "skills-plugin",
      path: path.join(xdg, "Claude", "local-agent-mode-sessions", "skills-plugin"),
    });
  }
  return sources;
}

function findSkillMdInDir(dirPath) {
  for (const candidate of ["SKILL.md", "skill.md"]) {
    const full = path.join(dirPath, candidate);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.size <= MAX_SKILL_MD_BYTES) return { path: full, stat };
    } catch {}
  }
  return null;
}

function collectDirectoryFiles(rootDir, prefixName, options = {}) {
  const maxFiles = options.maxFiles ?? MAX_ZIP_FILES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const realRoot = fs.realpathSync(rootDir);
  const visitedDirs = new Set([realRoot]);
  const entries = [];
  let totalBytes = 0;

  function walk(currentDir, relPrefix) {
    let items;
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.name === ".DS_Store" || item.name === "Thumbs.db" || item.name === "__MACOSX" || item.name === ".git" || item.name.startsWith("._")) {
        continue;
      }
      const full = path.join(currentDir, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      // 防止符号链接逃出技能目录或形成目录环
      let resolved;
      try {
        resolved = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) continue;
      if (stat.isDirectory()) {
        if (visitedDirs.has(resolved)) continue;
        visitedDirs.add(resolved);
        walk(full, rel);
      } else if (stat.isFile()) {
        if (entries.length >= maxFiles) throw skillLimitError("技能目录文件数量超出上限");
        if (totalBytes + stat.size > maxTotalBytes) throw skillLimitError("技能目录总大小超出上限（32MB）");
        const data = fs.readFileSync(full);
        totalBytes += data.length;
        if (totalBytes > maxTotalBytes) throw skillLimitError("技能目录总大小超出上限（32MB）");
        entries.push({
          name: `${prefixName}/${rel}`,
          data,
          mode: stat.mode & 0o777,
        });
      }
    }
  }

  walk(rootDir, "");
  return entries;
}

function writeAtomicJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function writeDirectoryFiles(targetDir, files) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of files) {
    const dest = path.join(targetDir, ...file.path.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.data);
    if (process.platform !== "win32" && typeof file.mode === "number" && (file.mode & 0o111)) {
      try {
        fs.chmodSync(dest, file.mode & 0o777);
      } catch {}
    }
  }
}

function copyDirectoryTree(srcDir, dstDir) {
  const entries = collectDirectoryFiles(srcDir, "__copy__");
  const files = entries.map((entry) => ({
    path: entry.name.slice("__copy__/".length),
    data: entry.data,
    mode: entry.mode,
  }));
  writeDirectoryFiles(dstDir, files);
}

function externalSkillId(sourceKind, name) {
  const hash = crypto.createHash("sha256").update(`${sourceKind}:${name.toLowerCase()}`).digest("hex").slice(0, 16);
  return `${LOCAL_EXTERNAL_PREFIX}${hash}`;
}

function newManagedSkillId() {
  return `${LOCAL_MANAGED_PREFIX}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function toApiSkillRecord(skill) {
  return {
    id: skill.id,
    name: skill.name,
    display_name: skill.display_name ?? skill.name,
    description: skill.description ?? "",
    hooks: null,
    creator_type: "user",
    created_at: skill.created_at,
    updated_at: skill.updated_at,
    enabled: Boolean(skill.enabled),
    partition_by: "account",
    is_public_provisioned: false,
    user_invocable: skill.user_invocable ?? true,
    disable_model_invocation: skill.disable_model_invocation ?? null,
    source: "user",
    backing_plugin_id: null,
    backing_plugin_head_version: null,
    skill_directory: null,
    is_shared: false,
    has_outgoing_shares: false,
    shared_via: null,
    owner: null,
    enable_count: null,
    content_scan: null,
    scan_requested: false,
    library_metrics: null,
    library_metrics_by_scope: null,
  };
}

function toLibraryMineItem(apiSkill) {
  return {
    id: apiSkill.id,
    name: apiSkill.name,
    display_name: apiSkill.display_name ?? apiSkill.name,
    description: apiSkill.description || null,
    presents_as: null,
    plugin: null,
    skill: { skill_id: apiSkill.id, partition_by: apiSkill.partition_by ?? "account" },
    provenance: {
      source: "personal",
      creator_type: apiSkill.creator_type ?? "user",
      author: null,
    },
    created_at: apiSkill.created_at ?? null,
    updated_at: apiSkill.updated_at ?? null,
    components: [
      {
        type: "skill",
        id: apiSkill.id,
        name: apiSkill.name,
        description: apiSkill.description || null,
        user_invocable: apiSkill.user_invocable ?? true,
      },
    ],
    categories: [],
    content_scan: null,
    viewer: {
      added: true,
      installed: {
        enabled: Boolean(apiSkill.enabled),
        installation_preference: null,
        can_toggle: true,
        can_remove: true,
        can_edit: true,
        shared_by_you: false,
      },
    },
  };
}

function skillLimitError(message) {
  const error = new Error(message);
  error.status = 413;
  error.code = "skill_too_large";
  return error;
}

function errorPayload(code, message) {
  return {
    type: "error",
    error: {
      type: "invalid_request_error",
      code,
      message,
    },
  };
}

/**
 * 录制版本地 Skills 服务：管理托管技能持久化、发现本机已有技能并处理 `/api/organizations/<org>/skills/*`。
 */
export function createSkillService({ stateDir, discoverySources, log = () => {} }) {
  const rootDir = stateDir;
  const itemsDir = path.join(rootDir, "items");
  const indexPath = path.join(rootDir, "index.json");

  function loadIndex() {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      return {
        managed: parsed?.managed && typeof parsed.managed === "object" ? parsed.managed : {},
        externalStates: parsed?.externalStates && typeof parsed.externalStates === "object" ? parsed.externalStates : {},
      };
    } catch {
      return { managed: {}, externalStates: {} };
    }
  }

  function saveIndex(index) {
    writeAtomicJson(indexPath, index);
  }

  function readSkillMetaFromDir(dirPath, fallbackName) {
    const md = findSkillMdInDir(dirPath);
    if (!md) return null;
    const content = fs.readFileSync(md.path, "utf8");
    const parsed = parseSkillMarkdown(content);
    const name = parsed.name || fallbackName;
    if (!isValidSkillName(name)) return null;
    const mtimeIso = md.stat.mtime.toISOString();
    return {
      name,
      description: parsed.description || "",
      user_invocable: parsed.userInvocable,
      disable_model_invocation: parsed.disableModelInvocation,
      updated_at: mtimeIso,
      created_at: md.stat.birthtime ? md.stat.birthtime.toISOString() : mtimeIso,
      dirPath,
    };
  }

  function scanClaudeHomeDir(baseDir, results) {
    let entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(baseDir, entry.name);
      try {
        if (!fs.statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      const meta = readSkillMetaFromDir(full, entry.name);
      if (!meta) continue;
      results.push({
        ...meta,
        id: externalSkillId("claude-home", meta.name),
        origin: "claude-home",
      });
    }
  }

  function scanSkillsPluginRoot(pluginRoot, results) {
    let accounts;
    try {
      accounts = fs.readdirSync(pluginRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const acc of accounts) {
      if (!acc.isDirectory() || acc.name.startsWith(".")) continue;
      const accDir = path.join(pluginRoot, acc.name);
      let orgs;
      try {
        orgs = fs.readdirSync(accDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const org of orgs) {
        if (!org.isDirectory() || org.name.startsWith(".")) continue;
        const orgDir = path.join(accDir, org.name);
        const skillsDir = path.join(orgDir, "skills");
        let manifestEntries = null;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(orgDir, "manifest.json"), "utf8"));
          if (Array.isArray(parsed?.skills)) manifestEntries = parsed.skills;
        } catch {}

        const manifestByName = new Map();
        if (manifestEntries) {
          for (const item of manifestEntries) {
            if (typeof item?.name === "string") {
              manifestByName.set(item.name.toLowerCase(), item);
            }
          }
        }

        let subdirs;
        try {
          subdirs = fs.readdirSync(skillsDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subdirs) {
          if (sub.name.startsWith(".")) continue;
          const full = path.join(skillsDir, sub.name);
          try {
            if (!fs.statSync(full).isDirectory()) continue;
          } catch {
            continue;
          }
          const manifestItem = manifestByName.get(sub.name.toLowerCase());
          // 跳过桌面端内置 anthropic 技能，以及本服务自身同步下去的 skill_local_* 条目（避免删除/停用后“幽灵复活”）。
          if (BUILTIN_ANTHROPIC_NAMES.has(sub.name.toLowerCase())) continue;
          if (manifestItem?.creatorType === "anthropic") continue;
          if (typeof manifestItem?.skillId === "string" && manifestItem.skillId.startsWith(LOCAL_MANAGED_PREFIX)) continue;

          const meta = readSkillMetaFromDir(full, sub.name);
          if (!meta) continue;
          if (BUILTIN_ANTHROPIC_NAMES.has(meta.name.toLowerCase())) continue;
          results.push({
            ...meta,
            description: meta.description || String(manifestItem?.description ?? ""),
            id: externalSkillId("skills-plugin", meta.name),
            origin: "skills-plugin",
            defaultEnabled: manifestItem ? manifestItem.enabled !== false : true,
          });
        }
      }
    }
  }

  /**
   * 汇总所有当前可见的本地技能（托管技能优先，其次 `~/.claude/skills`，再次 `skills-plugin` 里的外部用户技能）。
   */
  function resolveLocalSkills() {
    const index = loadIndex();
    const list = [];
    const seenNames = new Set();

    // 1. 托管技能（上传的 ZIP / 创建 / 编辑 / 复制 / 重命名）
    const managedValues = Object.values(index.managed).sort((a, b) =>
      String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""))
    );
    for (const item of managedValues) {
      const dirPath = path.join(itemsDir, item.id);
      if (!findSkillMdInDir(dirPath)) continue;
      seenNames.add(item.name.toLowerCase());
      list.push({
        ...item,
        dirPath,
        origin: "managed",
      });
    }

    // 2. 自动发现的外部本地技能
    const sources = typeof discoverySources === "function"
      ? discoverySources()
      : (discoverySources ?? defaultDiscoverySources());
    const discovered = [];
    for (const src of sources) {
      if (!src?.path) continue;
      if (src.kind === "skills-plugin") {
        scanSkillsPluginRoot(src.path, discovered);
      } else {
        scanClaudeHomeDir(src.path, discovered);
      }
    }
    for (const ext of discovered) {
      const key = ext.name.toLowerCase();
      if (seenNames.has(key)) continue;
      const state = index.externalStates[ext.id];
      if (state?.hidden) continue;
      seenNames.add(key);
      list.push({
        ...ext,
        enabled: state && typeof state.enabled === "boolean" ? state.enabled : (ext.defaultEnabled ?? true),
      });
    }

    return { list, index };
  }

  function findLocalSkill(skillIdOrName) {
    const { list } = resolveLocalSkills();
    return list.find((item) => item.id === skillIdOrName)
      ?? list.find((item) => item.name.toLowerCase() === String(skillIdOrName ?? "").toLowerCase())
      ?? null;
  }

  function listSkills(recordedSkills = []) {
    const { list } = resolveLocalSkills();
    const localApi = list.map(toApiSkillRecord);
    const localNames = new Set(localApi.map((s) => s.name.toLowerCase()));
    const recorded = Array.isArray(recordedSkills)
      ? recordedSkills
          .filter((skill) => skill && typeof skill.name === "string" && !localNames.has(skill.name.toLowerCase()))
          .map((skill) => ({ ...skill, enabled: false }))
      : [];
    return [...localApi, ...recorded];
  }

  function libraryMineItems({ q = "", source = "" } = {}) {
    const wanted = String(q ?? "").trim().toLowerCase();
    const src = String(source ?? "").trim().toLowerCase();
    if (src && src !== "personal" && src !== "user") return [];
    const { list } = resolveLocalSkills();
    return list
      .map(toApiSkillRecord)
      .filter((skill) => {
        if (!wanted) return true;
        return skill.name.toLowerCase().includes(wanted) || skill.description.toLowerCase().includes(wanted);
      })
      .map(toLibraryMineItem);
  }

  function downloadDotSkillZip(skillId) {
    const skill = findLocalSkill(skillId);
    if (!skill) return null;
    const entries = collectDirectoryFiles(skill.dirPath, skill.name);
    if (!entries.length) return null;
    return {
      filename: `${skill.name}.skill`,
      zip: buildZip(entries),
    };
  }

  function setEnabled(skillId, enabled) {
    const { list, index } = resolveLocalSkills();
    const target = list.find((item) => item.id === skillId);
    if (!target) return null;
    const now = new Date().toISOString();
    if (target.origin === "managed") {
      index.managed[target.id] = {
        ...index.managed[target.id],
        enabled: Boolean(enabled),
        updated_at: now,
      };
      saveIndex(index);
      return toApiSkillRecord(index.managed[target.id]);
    }
    index.externalStates[target.id] = {
      ...(index.externalStates[target.id] ?? {}),
      enabled: Boolean(enabled),
      hidden: false,
    };
    saveIndex(index);
    return toApiSkillRecord({ ...target, enabled: Boolean(enabled) });
  }

  function deleteSkill(skillId) {
    const { list, index } = resolveLocalSkills();
    const target = list.find((item) => item.id === skillId);
    if (!target) return false;
    if (target.origin === "managed") {
      delete index.managed[target.id];
      saveIndex(index);
      fs.rmSync(path.join(itemsDir, target.id), { recursive: true, force: true });
      log(`skill deleted (managed): ${target.name} (${target.id})`);
      return true;
    }
    index.externalStates[target.id] = {
      ...(index.externalStates[target.id] ?? {}),
      hidden: true,
      enabled: false,
    };
    saveIndex(index);
    log(`skill hidden (external): ${target.name} (${target.id})`);
    return true;
  }

  function promoteExternalToManaged(target, index, overrides = {}) {
    const id = newManagedSkillId();
    const dstDir = path.join(itemsDir, id);
    copyDirectoryTree(target.dirPath, dstDir);
    const now = new Date().toISOString();
    const record = {
      id,
      name: overrides.name ?? target.name,
      description: overrides.description ?? target.description,
      user_invocable: target.user_invocable ?? true,
      disable_model_invocation: target.disable_model_invocation ?? null,
      enabled: overrides.enabled ?? target.enabled,
      created_at: target.created_at ?? now,
      updated_at: now,
    };
    index.managed[id] = record;
    saveIndex(index);
    return { record, dirPath: dstDir };
  }

  function uploadSkill({ contentType, rawBody, searchParams }) {
    const { fields, files } = parseMultipart(contentType, rawBody);
    const filePart = files.get("file") ?? [...files.values()][0];
    if (!filePart || !filePart.data?.length) {
      return { status: 400, body: errorPayload("skill_upload_missing_file", "请上传包含 SKILL.md 的技能 ZIP 包") };
    }

    const param = (key) => searchParams.get(key) ?? fields.get(key) ?? "";
    const overwrite = param("overwrite") === "true";
    const wrap = param("wrap") === "true";
    const checkSkillName = param("check_skill_name").trim();
    const replacedSkillId = param("replaced_skill_id").trim();
    const enableOnReplace = param("enable_on_replace") === "true";
    const onlyIfContained = param("only_if_contained") === "true";

    let extractedFiles;
    let commonTopDir = "";
    const isZipMagic = filePart.data.length >= 4
      && filePart.data[0] === 0x50
      && filePart.data[1] === 0x4b
      && (filePart.data[2] === 0x03 || filePart.data[2] === 0x05);

    if (isZipMagic) {
      try {
        const parsed = parseZip(filePart.data);
        extractedFiles = parsed.files;
        commonTopDir = parsed.commonTopDir;
      } catch (error) {
        return {
          status: 400,
          body: {
            skill: null,
            validation_errors: [{ message: error.message, error_code: "skill_upload_invalid_zip" }],
          },
        };
      }
    } else if (wrap || /\.md$/i.test(filePart.filename)) {
      extractedFiles = [{ path: "SKILL.md", data: filePart.data, mode: 0o644 }];
    } else {
      return {
        status: 400,
        body: {
          skill: null,
          validation_errors: [{ message: "上传的文件必须是包含 SKILL.md 的 ZIP / .skill 压缩包", error_code: "skill_upload_invalid_zip" }],
        },
      };
    }

    const skillMdEntry = extractedFiles.find((file) => file.path === "SKILL.md")
      ?? extractedFiles.find((file) => file.path.toLowerCase() === "skill.md");
    if (!skillMdEntry) {
      return {
        status: 400,
        body: {
          skill: null,
          validation_errors: [{ message: "压缩包根目录缺少 SKILL.md", error_code: "skill_upload_missing_skill_md" }],
        },
      };
    }
    if (skillMdEntry.path !== "SKILL.md") {
      skillMdEntry.path = "SKILL.md";
    }
    if (skillMdEntry.data.length > MAX_SKILL_MD_BYTES) {
      return {
        status: 400,
        body: {
          skill: null,
          validation_errors: [{ message: "SKILL.md 体积超出上限", error_code: "skill_upload_too_large" }],
        },
      };
    }

    const parsedMd = parseSkillMarkdown(skillMdEntry.data.toString("utf8"));
    const skillName = parsedMd.name
      || normalizeSkillSlug(commonTopDir)
      || normalizeSkillSlug(filePart.filename);

    if (!isValidSkillName(skillName)) {
      return {
        status: 400,
        body: {
          skill: null,
          validation_errors: [{ message: `技能名称无效或为保留字: ${skillName || "(空)"}`, error_code: "skill_upload_name_invalid_characters" }],
        },
      };
    }

    if (checkSkillName && checkSkillName.toLowerCase() !== skillName.toLowerCase()) {
      return {
        status: 400,
        body: {
          skill: null,
          validation_errors: [{
            message: `Uploaded skill is "${skillName}" but Replace was for "${checkSkillName}"`,
            error_code: "upload_skill_name_mismatch",
          }],
        },
      };
    }

    const { list, index } = resolveLocalSkills();
    const existingById = replacedSkillId ? list.find((item) => item.id === replacedSkillId) : null;
    const existingByName = list.find((item) => item.name.toLowerCase() === skillName.toLowerCase());
    const targetToReplace = existingById ?? existingByName;

    if (targetToReplace && !overwrite && !replacedSkillId) {
      return {
        status: 409,
        body: errorPayload("upload_skill_already_exists", `Skill '${skillName}' already exists`),
      };
    }

    // 若 SKILL.md 缺少 frontmatter name，补上确保后续解析与 Cowork 挂载一致。
    if (!parsedMd.name) {
      skillMdEntry.data = Buffer.from(rewriteFrontmatterName(skillMdEntry.data.toString("utf8"), skillName), "utf8");
    }

    const now = new Date().toISOString();
    const id = targetToReplace?.origin === "managed" ? targetToReplace.id : newManagedSkillId();
    const dstDir = path.join(itemsDir, id);
    const stageDir = path.join(itemsDir, `.stage-${id}-${Date.now()}`);

    try {
      writeDirectoryFiles(stageDir, extractedFiles);
      fs.rmSync(dstDir, { recursive: true, force: true });
      fs.renameSync(stageDir, dstDir);
    } catch (error) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      return { status: 500, body: errorPayload("skill_upload_write_failed", error.message) };
    }

    const enabled = targetToReplace
      ? (enableOnReplace ? true : Boolean(targetToReplace.enabled))
      : true;
    const record = {
      id,
      name: skillName,
      description: parsedMd.description || "",
      user_invocable: parsedMd.userInvocable,
      disable_model_invocation: parsedMd.disableModelInvocation,
      enabled,
      created_at: targetToReplace?.created_at ?? now,
      updated_at: now,
    };
    index.managed[id] = record;
    saveIndex(index);
    log(`skill uploaded: ${skillName} (${id}, files=${extractedFiles.length})`);

    return {
      status: 200,
      body: {
        skill: toApiSkillRecord(record),
        validation_errors: [],
        scan_requested: false,
        ...(onlyIfContained ? { only_if_contained: true } : {}),
      },
    };
  }

  function createSimpleSkill(body) {
    const name = normalizeSkillSlug(body?.name ?? "");
    const description = String(body?.description ?? "").trim();
    const instructions = String(body?.instructions ?? "");
    if (!isValidSkillName(name)) {
      return { status: 400, body: errorPayload("skill_upload_name_invalid_characters", "技能名称无效") };
    }
    const { list, index } = resolveLocalSkills();
    if (list.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return { status: 409, body: errorPayload("upload_skill_already_exists", `Skill '${name}' already exists`) };
    }
    const now = new Date().toISOString();
    const id = newManagedSkillId();
    const dstDir = path.join(itemsDir, id);
    writeDirectoryFiles(dstDir, [
      { path: "SKILL.md", data: Buffer.from(formatSkillMarkdown({ name, description, instructions }), "utf8"), mode: 0o644 },
    ]);
    const record = {
      id,
      name,
      description,
      user_invocable: true,
      disable_model_invocation: null,
      enabled: true,
      created_at: now,
      updated_at: now,
    };
    index.managed[id] = record;
    saveIndex(index);
    log(`skill created: ${name} (${id})`);
    return { status: 200, body: toApiSkillRecord(record) };
  }

  function editSimpleSkill(body) {
    const skillId = String(body?.skill_id ?? "").trim();
    const { list, index } = resolveLocalSkills();
    const target = list.find((item) => item.id === skillId);
    if (!target) {
      return { status: 404, body: errorPayload("not_found", "未找到该本地技能") };
    }
    const description = typeof body?.description === "string" ? body.description.trim() : target.description;
    const instructions = typeof body?.instructions === "string" ? body.instructions : "";
    const now = new Date().toISOString();
    let record;
    let dirPath;
    if (target.origin === "managed") {
      dirPath = target.dirPath;
      record = {
        ...index.managed[target.id],
        description,
        updated_at: now,
      };
      index.managed[target.id] = record;
      saveIndex(index);
    } else {
      const promoted = promoteExternalToManaged(target, index, { description });
      record = promoted.record;
      dirPath = promoted.dirPath;
    }
    fs.writeFileSync(
      path.join(dirPath, "SKILL.md"),
      formatSkillMarkdown({ name: record.name, description, instructions }),
      "utf8"
    );
    log(`skill edited: ${record.name} (${record.id})`);
    return { status: 200, body: toApiSkillRecord(record) };
  }

  function renameSkill(body) {
    const skillId = String(body?.skill_id ?? "").trim();
    const newName = normalizeSkillSlug(body?.new_name ?? "");
    if (!isValidSkillName(newName)) {
      return { status: 400, body: errorPayload("skill_upload_name_invalid_characters", "新技能名称无效") };
    }
    const { list, index } = resolveLocalSkills();
    const target = list.find((item) => item.id === skillId);
    if (!target) {
      return { status: 404, body: errorPayload("not_found", "未找到该本地技能") };
    }
    if (target.name.toLowerCase() === newName.toLowerCase()) {
      return { status: 400, body: errorPayload("skill_rename_same_name", "新名称与当前名称相同") };
    }
    if (list.some((item) => item.id !== target.id && item.name.toLowerCase() === newName.toLowerCase())) {
      return { status: 409, body: errorPayload("upload_skill_already_exists", `Skill '${newName}' already exists`) };
    }
    const now = new Date().toISOString();
    let record;
    let dirPath;
    if (target.origin === "managed") {
      dirPath = target.dirPath;
      record = {
        ...index.managed[target.id],
        name: newName,
        updated_at: now,
      };
      index.managed[target.id] = record;
      saveIndex(index);
    } else {
      const promoted = promoteExternalToManaged(target, index, { name: newName });
      index.externalStates[target.id] = {
        ...(index.externalStates[target.id] ?? {}),
        hidden: true,
        enabled: false,
      };
      saveIndex(index);
      record = promoted.record;
      dirPath = promoted.dirPath;
    }
    const md = findSkillMdInDir(dirPath);
    if (md) {
      const rewritten = rewriteFrontmatterName(fs.readFileSync(md.path, "utf8"), newName);
      fs.writeFileSync(md.path, rewritten, "utf8");
    }
    log(`skill renamed: ${target.name} -> ${newName} (${record.id})`);
    return { status: 200, body: { skill: toApiSkillRecord(record), validation_errors: [] } };
  }

  function duplicateSkill(body) {
    const skillId = String(body?.skill_id ?? "").trim();
    const newName = normalizeSkillSlug(body?.new_name ?? "");
    if (!isValidSkillName(newName)) {
      return { status: 400, body: errorPayload("skill_upload_name_invalid_characters", "目标技能名称无效") };
    }
    const { list, index } = resolveLocalSkills();
    const target = list.find((item) => item.id === skillId);
    if (!target) {
      return { status: 404, body: errorPayload("not_found", "未找到源技能") };
    }
    if (list.some((item) => item.name.toLowerCase() === newName.toLowerCase())) {
      return { status: 409, body: errorPayload("upload_skill_already_exists", `Skill '${newName}' already exists`) };
    }
    const id = newManagedSkillId();
    const dstDir = path.join(itemsDir, id);
    copyDirectoryTree(target.dirPath, dstDir);
    const md = findSkillMdInDir(dstDir);
    if (md) {
      const rewritten = rewriteFrontmatterName(fs.readFileSync(md.path, "utf8"), newName);
      fs.writeFileSync(md.path, rewritten, "utf8");
    }
    const now = new Date().toISOString();
    const record = {
      id,
      name: newName,
      description: target.description,
      user_invocable: target.user_invocable ?? true,
      disable_model_invocation: target.disable_model_invocation ?? null,
      enabled: true,
      created_at: now,
      updated_at: now,
    };
    index.managed[id] = record;
    saveIndex(index);
    log(`skill duplicated: ${target.name} -> ${newName} (${id})`);
    return { status: 200, body: { skill: toApiSkillRecord(record), validation_errors: [] } };
  }

  function sendJson(res, data, status = 200) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(data));
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": body.length,
      "cache-control": "no-store",
    });
    res.end(body);
  }

  function sendSkillError(res, error, fallbackCode, fallbackMessage) {
    const status = error?.status === 413 ? 413 : 500;
    const code = status === 413 && typeof error?.code === "string" ? error.code : fallbackCode;
    const message = error?.message || fallbackMessage;
    log(`skill api error (${status} ${code}): ${message}`);
    sendJson(res, errorPayload(code, message), status);
  }

  function readRaw(req, maxBytes = MAX_ZIP_TOTAL_BYTES + 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let done = false;
      req.on("data", (chunk) => {
        if (done) return;
        total += chunk.length;
        if (total > maxBytes) {
          done = true;
          chunks.length = 0;
          req.resume();
          return reject(skillLimitError("上传体积超出上限"));
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!done) resolve(Buffer.concat(chunks));
      });
      req.on("error", (error) => {
        if (!done) {
          done = true;
          reject(error);
        }
      });
    });
  }

  function readJson(req) {
    return readRaw(req, 4 * 1024 * 1024).then((buf) => {
      if (!buf.length) return {};
      const parsed = JSON.parse(buf.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("无效请求体");
      }
      return parsed;
    });
  }

  function handleJsonPost(req, res, fallbackCode, fallbackMessage, handler) {
    readJson(req).then(
      (body) => {
        try {
          handler(body);
        } catch (error) {
          sendSkillError(res, error, fallbackCode, fallbackMessage);
        }
      },
      (error) => {
        if (error?.status === 413) {
          sendSkillError(res, error, fallbackCode, fallbackMessage);
          return;
        }
        sendJson(res, errorPayload("invalid_body", "无效请求体"), 400);
      }
    );
    return true;
  }

  /**
   * 拦截 `/api/organizations/<org>/skills/*`。已接管返回 true，未命中返回 false。
   */
  function handleSkillApi(req, res, url, route, { recordedSkills = [] } = {}) {
    const method = req.method || "GET";
    if (method === "GET" && route === "skills/list-skills") {
      try {
        sendJson(res, { skills: listSkills(recordedSkills) });
      } catch (error) {
        sendSkillError(res, error, "skill_list_failed", "读取本地技能列表失败");
      }
      return true;
    }
    if (method === "GET" && route === "skills/list-org-skills") {
      sendJson(res, { skills: [] });
      return true;
    }
    if (method === "GET" && route === "skills/download-dot-skill-file") {
      const skillId = url.searchParams.get("skill_id") ?? "";
      try {
        const packaged = downloadDotSkillZip(skillId);
        if (!packaged) {
          sendJson(res, {
            type: "error",
            error: { type: "not_found_error", message: "本地模式没有这个技能的内容" },
          }, 404);
          return true;
        }
        const rawFilename = String(packaged.filename || "skill.skill").replace(/["\r\n\\]/g, "_");
        const asciiFallback = rawFilename.replace(/[^\x20-\x7e]/g, "_").replace(/^_+(?=\.)/, "skill") || "skill.skill";
        const contentDisposition = asciiFallback === rawFilename
          ? `attachment; filename="${asciiFallback}"`
          : `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(rawFilename)}`;
        res.writeHead(200, {
          "content-type": "application/zip",
          "content-length": packaged.zip.length,
          "content-disposition": contentDisposition,
          "cache-control": "no-store",
        });
        res.end(packaged.zip);
      } catch (error) {
        sendSkillError(res, error, "skill_download_failed", "打包本地技能失败");
      }
      return true;
    }
    if (method === "POST" && route === "skills/upload-skill") {
      readRaw(req)
        .then((raw) => {
          const result = uploadSkill({
            contentType: req.headers["content-type"],
            rawBody: raw,
            searchParams: url.searchParams,
          });
          sendJson(res, result.body, result.status);
        })
        .catch((error) => {
          sendSkillError(res, error, "skill_upload_failed", "上传本地技能失败");
        });
      return true;
    }
    if (method === "POST" && (route === "skills/enable-skill" || route === "skills/disable-skill")) {
      const enable = route === "skills/enable-skill";
      return handleJsonPost(req, res, "skill_toggle_failed", "更新本地技能状态失败", (body) => {
        const updated = setEnabled(String(body?.skill_id ?? ""), enable);
        if (!updated) {
          sendJson(res, {
            type: "error",
            error: { type: "not_found_error", message: "本地模式没有这个技能的内容" },
          }, 404);
          return;
        }
        sendJson(res, { ok: true, skill: updated });
      });
    }
    if (method === "POST" && route === "skills/delete-skill") {
      return handleJsonPost(req, res, "skill_delete_failed", "删除本地技能失败", (body) => {
        const skillId = String(body?.skill_id ?? "");
        const deleted = deleteSkill(skillId);
        if (!deleted) {
          sendJson(res, {
            type: "error",
            error: { type: "not_found_error", message: "未找到该本地技能" },
          }, 404);
          return;
        }
        sendJson(res, { ok: true, deleted: true, skill_id: skillId });
      });
    }
    if (method === "POST" && route === "skills/create-simple-skill") {
      return handleJsonPost(req, res, "skill_create_failed", "创建本地技能失败", (body) => {
        const result = createSimpleSkill(body);
        sendJson(res, result.body, result.status);
      });
    }
    if (method === "POST" && route === "skills/edit-simple-skill") {
      return handleJsonPost(req, res, "skill_edit_failed", "编辑本地技能失败", (body) => {
        const result = editSimpleSkill(body);
        sendJson(res, result.body, result.status);
      });
    }
    if (method === "POST" && route === "skills/rename-skill") {
      return handleJsonPost(req, res, "skill_rename_failed", "重命名本地技能失败", (body) => {
        const result = renameSkill(body);
        sendJson(res, result.body, result.status);
      });
    }
    if (method === "POST" && route === "skills/duplicate-skill") {
      return handleJsonPost(req, res, "skill_duplicate_failed", "复制本地技能失败", (body) => {
        const result = duplicateSkill(body);
        sendJson(res, result.body, result.status);
      });
    }
    if ((method === "GET" && /^skills\/[^/]+\/scan-status$/.test(route))
      || (method === "POST" && /^skills\/[^/]+\/refresh-scan$/.test(route))) {
      sendJson(res, { scan: null, status: "clean", pending: null, servedVersion: null });
      return true;
    }
    return false;
  }

  return {
    listSkills,
    libraryMineItems,
    downloadDotSkillZip,
    uploadSkill,
    createSimpleSkill,
    editSimpleSkill,
    renameSkill,
    duplicateSkill,
    setEnabled,
    deleteSkill,
    handleSkillApi,
  };
}
