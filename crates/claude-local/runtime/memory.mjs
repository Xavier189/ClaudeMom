// 本地文件式记忆（Melange）：把用户偏好与长期上下文存为本地 Markdown 文件，
// 实现官方前端的 /melange/* 读写/编辑/导入导出契约，并在对话时注入与自动提炼。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MEMORY_CATEGORIES = ["preferences", "topics", "areas", "projects", "people"];
const ROOT_PROFILE_FILES = new Set(["profile.md", "summary.md"]);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_PROMPT_CHARS = 16000;
const MAX_AUTO_PROMPT_CHARS = 4000;
const INDEX_FILE = ".index.json";
const AUTO_MEMORY_CUE_RE = /(?:记住|别忘|不要忘|忘记|忘掉|称呼|叫我|我是|我在|我的|喜欢|偏好|习惯|以后|总是|不要用|别用|请用|默认用|擅长|负责|项目是|名字|职业|目标)|\b(?:remember|don'?t forget|forget|call me|my name|i am|i'm|i work|i prefer|i like|i dislike|i hate|always|never use|please use|from now on|preference|my role|my project|my team)\b/i;

export function looksMemoryWorthy(prompt) {
  const text = String(prompt ?? "").trim();
  if (text.length < 4) return false;
  return AUTO_MEMORY_CUE_RE.test(text);
}

function nowIso() {
  return new Date().toISOString();
}

function hashContent(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

/** 校验并规范化记忆相对路径，防止越界与非法字符。 */
export function normalizeMemoryPath(raw) {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
  if (!cleaned || cleaned.length > 160 || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > 3) return null;
  for (const part of parts) {
    if (part === "." || part === ".." || part.startsWith(".")) return null;
    if (!/^[\p{L}\p{N}._\- ]+$/u.test(part)) return null;
  }
  const last = parts[parts.length - 1];
  if (!last.toLowerCase().endsWith(".md")) {
    parts[parts.length - 1] = `${last}.md`;
  }
  if (parts.length === 1) {
    const lower = parts[0].toLowerCase();
    if (!ROOT_PROFILE_FILES.has(lower)) {
      return `preferences/${parts[0]}`;
    }
    return lower;
  }
  const top = parts[0].toLowerCase();
  if (MEMORY_CATEGORIES.includes(top)) {
    parts[0] = top;
    return parts.join("/");
  }
  return `topics/${parts.join("-")}`;
}

export function categoryOfPath(relPath) {
  const parts = String(relPath || "").split("/").filter(Boolean);
  if (parts.length === 1 && ROOT_PROFILE_FILES.has(parts[0].toLowerCase())) return "profile";
  const top = parts[0]?.toLowerCase() || "";
  return MEMORY_CATEGORIES.includes(top) ? top : "other";
}

function titleFromPath(relPath) {
  const base = path.posix.basename(String(relPath || ""), ".md");
  return base.replace(/[-_]+/g, " ").trim() || "Memory";
}

function unquoteYaml(value) {
  const trimmed = String(value ?? "").trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      if (trimmed.startsWith('"')) return JSON.parse(trimmed);
    } catch {}
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function quoteYaml(value) {
  const text = String(value ?? "").replace(/\r?\n/g, " ").trim();
  if (!text) return '""';
  if (/[:#[\]{}&*!|>'"%@`]|^\s|\s$/.test(text)) return JSON.stringify(text);
  return text;
}

/** 解析 Markdown frontmatter（name / description）与正文。 */
export function parseMemoryMarkdown(raw, relPath = "") {
  const text = String(raw ?? "").replace(/\r\n/g, "\n");
  let name = "";
  let description = "";
  let body = text;
  const fm = text.match(/^---\n([\s\S]*?)\n---(?:\n+|$)/);
  if (fm) {
    for (const line of fm[1].split("\n")) {
      const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      if (m[1] === "name") name = unquoteYaml(m[2]);
      if (m[1] === "description") description = unquoteYaml(m[2]);
    }
    body = text.slice(fm[0].length);
  }
  body = body.trim();
  if (!name) {
    const heading = body.match(/^#\s+(.+)$/m);
    name = heading ? heading[1].trim() : titleFromPath(relPath);
  }
  if (!description) {
    const firstLine = body
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
      .find(Boolean);
    description = (firstLine || name).slice(0, 140);
  }
  return { name, description, body };
}

export function formatMemoryMarkdown({ name, description, body }, relPath = "") {
  const cleanName = String(name || titleFromPath(relPath)).replace(/\r?\n/g, " ").trim() || titleFromPath(relPath);
  const cleanBody = String(body ?? "").replace(/\r\n/g, "\n").trim();
  const fallbackDesc = cleanBody
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .find(Boolean) || cleanName;
  const cleanDesc = String(description || fallbackDesc).replace(/\r?\n/g, " ").trim().slice(0, 140);
  return `---\nname: ${quoteYaml(cleanName)}\ndescription: ${quoteYaml(cleanDesc)}\n---\n\n${cleanBody}\n`;
}

/**
 * 本地记忆文件仓库：有 dir 时以真实 Markdown 文件落盘（<dir>/<path>），无 dir 时存内存。
 * 每次 list / read 都会与磁盘对齐，用户在外部编辑或删除 .md 文件也能生效。
 */
export function createMemoryStore(dir = "") {
  const rootDir = dir ? path.resolve(dir) : "";
  const memFiles = new Map();
  let index = {};

  function indexPath() {
    return path.join(rootDir, INDEX_FILE);
  }

  function loadIndex() {
    if (!rootDir) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath(), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) index = parsed;
    } catch {
      index = {};
    }
  }

  function saveIndex() {
    if (!rootDir) return;
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const tmp = `${indexPath()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, indexPath());
  }

  function diskPath(relPath) {
    const full = path.resolve(rootDir, relPath);
    if (!full.startsWith(rootDir + path.sep)) throw new Error("Invalid memory path");
    return full;
  }

  function walkMarkdown(currentDir, prefix = "", out = []) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walkMarkdown(full, rel, out);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const normalized = normalizeMemoryPath(rel);
        if (normalized === rel) out.push({ rel, full });
      }
    }
    return out;
  }

  function buildMeta(relPath, content, updatedAt) {
    const parsed = parseMemoryMarkdown(content, relPath);
    const existing = index[relPath];
    const version = hashContent(content);
    const memoryId = existing?.memory_id || crypto.randomUUID();
    const ts = existing && existing.version === version && existing.updated_at ? existing.updated_at : (updatedAt || nowIso());
    const projectUuid = existing?.project_uuid ?? null;
    const indexChanged = !existing ||
      existing.memory_id !== memoryId ||
      existing.version !== version ||
      existing.updated_at !== ts ||
      (existing.project_uuid ?? null) !== projectUuid;
    if (indexChanged) {
      index[relPath] = {
        memory_id: memoryId,
        version,
        updated_at: ts,
        project_uuid: projectUuid,
      };
    }
    return {
      indexChanged,
      parsed,
      meta: {
        path: relPath,
        memory_id: memoryId,
        version,
        updated_at: ts,
        description: parsed.description,
        category_id: categoryOfPath(relPath),
        project_uuid: projectUuid,
      },
    };
  }

  loadIndex();

  function listEntries() {
    if (!rootDir) {
      return [...memFiles.entries()]
        .map(([relPath, entry]) => {
          const built = buildMeta(relPath, entry.content, entry.updated_at);
          return { meta: built.meta, parsed: built.parsed };
        })
        .sort((a, b) => String(b.meta.updated_at).localeCompare(String(a.meta.updated_at)));
    }
    loadIndex();
    const found = walkMarkdown(rootDir);
    const seen = new Set();
    const items = [];
    let dirty = false;
    for (const { rel, full } of found) {
      try {
        const stat = fs.statSync(full);
        if (stat.size > MAX_FILE_BYTES) continue;
        const content = fs.readFileSync(full, "utf8");
        seen.add(rel);
        const built = buildMeta(rel, content, stat.mtime.toISOString());
        if (built.indexChanged) dirty = true;
        items.push({ meta: built.meta, parsed: built.parsed });
      } catch {}
    }
    for (const key of Object.keys(index)) {
      if (!seen.has(key)) {
        delete index[key];
        dirty = true;
      }
    }
    if (dirty) {
      try { saveIndex(); } catch {}
    }
    return items.sort((a, b) => String(b.meta.updated_at).localeCompare(String(a.meta.updated_at)));
  }

  function list() {
    return listEntries().map((entry) => entry.meta);
  }

  function read(rawPath) {
    const relPath = normalizeMemoryPath(rawPath);
    if (!relPath) return null;
    let content = null;
    let updatedAt = null;
    if (!rootDir) {
      const entry = memFiles.get(relPath);
      if (!entry) return null;
      content = entry.content;
      updatedAt = entry.updated_at;
    } else {
      loadIndex();
      const full = diskPath(relPath);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
        content = fs.readFileSync(full, "utf8");
        updatedAt = stat.mtime.toISOString();
      } catch {
        return null;
      }
    }
    const { meta, indexChanged } = buildMeta(relPath, content, updatedAt);
    if (rootDir && indexChanged) {
      try { saveIndex(); } catch {}
    }
    const parsed = parseMemoryMarkdown(content, relPath);
    return { ...meta, content, parsed };
  }

  function write(rawPath, input) {
    const relPath = normalizeMemoryPath(rawPath);
    if (!relPath) throw new Error(`Invalid memory path: ${rawPath}`);
    const content = typeof input === "string"
      ? input
      : formatMemoryMarkdown(input, relPath);
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new Error("Memory file exceeds size limit");
    }
    const ts = nowIso();
    if (!rootDir) {
      memFiles.set(relPath, { content, updated_at: ts });
    } else {
      loadIndex();
      const full = diskPath(relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
      const tmp = `${full}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, content, { mode: 0o600 });
      fs.renameSync(tmp, full);
    }
    const { meta } = buildMeta(relPath, content, ts);
    index[relPath] = { ...index[relPath], updated_at: ts };
    meta.updated_at = ts;
    if (rootDir) saveIndex();
    return { ...meta, content, parsed: parseMemoryMarkdown(content, relPath) };
  }

  function remove(rawPath, { ifVersion } = {}) {
    const relPath = normalizeMemoryPath(rawPath);
    if (!relPath) return { status: "not_found" };
    const existing = read(relPath);
    if (!existing) return { status: "not_found" };
    if (ifVersion && existing.version !== ifVersion) {
      return { status: "conflict", current: existing };
    }
    if (!rootDir) {
      memFiles.delete(relPath);
    } else {
      const full = diskPath(relPath);
      try { fs.rmSync(full, { force: true }); } catch {}
    }
    delete index[relPath];
    if (rootDir) {
      try { saveIndex(); } catch {}
    }
    return { status: "deleted", path: relPath };
  }

  function clear() {
    const items = list();
    for (const item of items) {
      remove(item.path);
    }
    index = {};
    if (rootDir && fs.existsSync(indexPath())) {
      try { fs.rmSync(indexPath(), { force: true }); } catch {}
    }
    return items.length;
  }

  function promptContext(maxChars = MAX_PROMPT_CHARS) {
    const entries = listEntries();
    if (!entries.length) return "";
    const sections = [];
    let total = 0;
    for (const { meta, parsed } of entries) {
      if (!parsed.body) continue;
      const block = `### ${meta.path} (${parsed.name})\n${parsed.body}`;
      if (total + block.length > maxChars && sections.length > 0) break;
      sections.push(block);
      total += block.length + 2;
    }
    if (!sections.length) return "";
    return [
      "<user_memory>",
      "以下是保存在本机的用户记忆（长期偏好、背景与事实）。请自然地遵循其中的称呼、风格偏好和相关事实，无需刻意提及记忆系统本身。",
      "",
      sections.join("\n\n"),
      "</user_memory>",
    ].join("\n");
  }

  return { list, read, write, remove, clear, promptContext, rootDir };
}

/** 把记忆块合并到 /v1/messages 请求的 system 中，保留已有的项目指令或字符串 system。 */
export function withMemoryContext(payload, memoryText) {
  if (!memoryText || typeof memoryText !== "string") return payload;
  const block = { type: "text", text: memoryText, cache_control: { type: "ephemeral" } };
  const next = { ...payload };
  if (!next.system) {
    next.system = [block];
  } else if (typeof next.system === "string") {
    next.system = [{ type: "text", text: next.system }, block];
  } else if (Array.isArray(next.system)) {
    next.system = [...next.system, block];
  }
  return next;
}

/** 从模型输出里尽量提取 JSON 对象（兼容 ```json 代码块与前后多余文字）。 */
export function extractJsonObject(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(candidate.slice(first, last + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function summarizeExistingMemories(store, focusPath = null, maxChars = 10000) {
  const items = store.list();
  if (!items.length) return "(目前还没有任何记忆文件)";
  const lines = [];
  let used = 0;
  const ordered = focusPath
    ? [...items.filter((i) => i.path === focusPath), ...items.filter((i) => i.path !== focusPath)]
    : items;
  for (const item of ordered) {
    const doc = store.read(item.path);
    if (!doc) continue;
    const entry = `FILE: ${doc.path}\nname: ${doc.parsed.name}\ndescription: ${doc.parsed.description}\nbody:\n${doc.parsed.body}\n---`;
    if (used + entry.length > maxChars && lines.length > 0) {
      lines.push(`FILE: ${doc.path} (summary: ${doc.description})`);
      continue;
    }
    lines.push(entry);
    used += entry.length;
  }
  return lines.join("\n");
}

function applyActions(store, actions) {
  const written = [];
  const deleted = [];
  if (!Array.isArray(actions)) return { written, deleted };
  for (const action of actions.slice(0, 12)) {
    if (!action || typeof action !== "object") continue;
    const op = action.op;
    const relPath = normalizeMemoryPath(action.path);
    if (!relPath) continue;
    if (op === "delete") {
      const res = store.remove(relPath);
      if (res.status === "deleted" && !deleted.includes(relPath)) deleted.push(relPath);
    } else if (op === "write" && typeof action.body === "string" && action.body.trim()) {
      store.write(relPath, {
        name: typeof action.name === "string" ? action.name : undefined,
        description: typeof action.description === "string" ? action.description : undefined,
        body: action.body,
      });
      if (!written.includes(relPath)) written.push(relPath);
    }
  }
  return { written, deleted };
}

function fallbackManualSave(store, instruction, scopePath) {
  const targetPath = normalizeMemoryPath(scopePath || "preferences/general.md") || "preferences/general.md";
  const existing = store.read(targetPath);
  const line = `- ${instruction.trim()}`;
  const prevBody = existing?.parsed?.body?.trim() || "";
  const body = prevBody ? `${prevBody}\n${line}` : line;
  const name = existing?.parsed?.name || (targetPath === "preferences/general.md" ? "个人偏好" : titleFromPath(targetPath));
  store.write(targetPath, { name, description: instruction.trim().slice(0, 120), body });
  return {
    written: [targetPath],
    deleted: [],
    rejected: null,
    reply: `已保存到记忆文件 ${targetPath}。`,
  };
}

/**
 * 执行设置页手动编辑（/melange/edit）或外部导入：调用上游模型整理文件并写盘；
 * 上游不可用时自动降级为直接落盘到 preferences/general.md（或当前指定文件）。
 */
export async function runMemoryEdit({
  instruction,
  scopePath = null,
  model = null,
  sensitiveAllowed = false,
  store,
  complete,
}) {
  const text = String(instruction ?? "").trim();
  if (!text) return { written: [], deleted: [], rejected: null, reply: "" };

  const existingSummary = summarizeExistingMemories(store, scopePath);
  const system = [
    "你是本地记忆管理员，负责把用户的记忆编辑指令整理成结构化的 Markdown 记忆文件。",
    "可用目录分类：preferences/（个人称呼、偏好、沟通风格）、topics/（兴趣与领域主题）、areas/（工作/生活领域）、projects/（项目上下文）、people/（人物关系），或根目录 profile.md。",
    sensitiveAllowed
      ? "用户已允许记录敏感话题（如健康、宗教信仰等）。"
      : "用户未开启敏感话题记忆：如果整条指令仅涉及健康状况、宗教信仰、政治立场等敏感隐私，请返回 {\"actions\":[],\"reply\":\"未保存涉及敏感话题的记忆。\",\"rejected\":\"sensitive\"}。",
    "输出要求：只返回一个合法 JSON 对象，不要输出任何额外解释：",
    '{"actions":[{"op":"write","path":"preferences/communication.md","name":"称呼与沟通偏好","description":"简短摘要","body":"完整更新后的 Markdown 正文（合并原有内容，不要丢失未要求删除的条目）"},{"op":"delete","path":"..."}],"reply":"一句简短中文确认","rejected":null}',
    "规则：",
    "1. 写入（write）时，body 必须包含该文件更新后的完整正文（如果修改已有文件，保留原有无关条目）。",
    "2. 如果用户要求忘记/删除某条记忆，如果文件删空则用 op:\"delete\"，否则用 op:\"write\" 写回剩余条目。",
    "3. 优先复用已有同主题文件路径，避免碎片化建太多小文件。",
  ].join("\n");

  const user = [
    scopePath ? `当前聚焦文件：${scopePath}` : "当前范围：全部记忆文件",
    "",
    "现有记忆文件：",
    existingSummary,
    "",
    `用户指令：\n${text.slice(0, 4000)}`,
  ].join("\n");

  if (typeof complete === "function") {
    try {
      const raw = await complete({ system, user, model, maxTokens: 2048 });
      const parsed = extractJsonObject(raw);
      if (parsed) {
        if (parsed.rejected === "sensitive") {
          return {
            written: [],
            deleted: [],
            rejected: "sensitive",
            reply: typeof parsed.reply === "string" ? parsed.reply : "未保存涉及敏感话题的记忆。",
          };
        }
        const { written, deleted } = applyActions(store, parsed.actions);
        if (written.length > 0 || deleted.length > 0 || (Array.isArray(parsed.actions) && parsed.actions.length === 0 && typeof parsed.reply === "string" && parsed.reply.trim())) {
          return {
            written,
            deleted,
            rejected: typeof parsed.rejected === "string" ? parsed.rejected : null,
            reply: typeof parsed.reply === "string" ? parsed.reply : "记忆已更新。",
          };
        }
      }
    } catch {}
  }

  return fallbackManualSave(store, text, scopePath);
}

/**
 * 对话完成后的后台自动记忆提炼：只有当用户表达了长期偏好、身份/称呼、
 * 持续性规则或明确要求记住/忘记某事时才写入本地 Markdown 记忆。
 */
export async function runAutoMemoryExtraction({
  conversationId,
  prompt,
  reply,
  model = null,
  sensitiveAllowed = false,
  store,
  complete,
}) {
  const userText = String(prompt ?? "").trim();
  if (userText.length < 4 || typeof complete !== "function") {
    return { written: [], deleted: [] };
  }
  const existingSummary = summarizeExistingMemories(store, null, 6000);
  const system = [
    "你是后台自动记忆提炼器。阅读刚结束的一轮用户与助手对话，判断用户是否透露了值得长期跨会话记住的个人信息。",
    "仅在出现以下情况时才写入或更新记忆：",
    "- 用户的称呼、身份、职业、角色或长期背景",
    "- 用户的明确偏好、回答风格要求、语言习惯或工作流偏好",
    "- 长期项目背景、常用技术栈或重要人物关系",
    "- 用户明确说「记住…」「以后都…」「别再…」「忘记…」",
    "以下情况**不要**写入记忆（直接返回 {\"actions\":[]}）：一次性问答、临时代码调试细节、普通闲聊、或已有记忆中已经完整记录的内容。",
    sensitiveAllowed
      ? "用户已允许记录敏感话题。"
      : "用户未开启敏感话题记忆：不要保存健康状况、宗教信仰、政治立场等敏感隐私。",
    "只返回一个合法 JSON 对象：",
    '{"actions":[{"op":"write","path":"preferences/communication.md","name":"称呼与偏好","description":"简短摘要","body":"合并后的完整 Markdown 正文"},{"op":"delete","path":"..."}]}',
    "如果没有需要新增或修改的记忆，必须返回 {\"actions\":[]}。",
  ].join("\n");

  const user = [
    "现有记忆文件：",
    existingSummary,
    "",
    `本轮用户输入：\n${userText.slice(0, MAX_AUTO_PROMPT_CHARS)}`,
    "",
    `本轮助手回复摘要：\n${String(reply ?? "").trim().slice(0, 1500)}`,
  ].join("\n");

  try {
    const raw = await complete({ system, user, model, maxTokens: 1024 });
    const parsed = extractJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.actions) || parsed.actions.length === 0) {
      return { written: [], deleted: [] };
    }
    return applyActions(store, parsed.actions);
  } catch {
    return { written: [], deleted: [] };
  }
}

/** 创建挂载到 proxy.mjs 的 /api/organizations/:org/melange/* 处理器与自动记忆调度器。 */
export function createMemoryApi({
  store,
  complete,
  isEnabled = () => true,
  isSensitiveAllowed = () => false,
  log = () => {},
  readBody,
  decodeJsonBody,
  json,
}) {
  const writeStatusByConv = new Map();
  let lastImportStatus = {
    status: null,
    created: 0,
    appended: 0,
    rejected: 0,
    raw_hash: null,
    ts: null,
    error_reason: null,
  };
  let extractQueue = Promise.resolve();

  function recordConvWrites(conversationId, written, deleted) {
    if (!conversationId || (!written.length && !deleted.length)) return;
    const entries = writeStatusByConv.get(conversationId) || [];
    const ts = nowIso();
    for (const p of written) {
      entries.push({ op: "write", path: p, status: "written", updated_at: ts, tool_use_id: crypto.randomUUID() });
    }
    for (const p of deleted) {
      entries.push({ op: "delete", path: p, status: "deleted", updated_at: ts, tool_use_id: crypto.randomUUID() });
    }
    writeStatusByConv.set(conversationId, entries.slice(-40));
  }

  function runSerialized(task) {
    const next = extractQueue.then(task, task);
    extractQueue = next.catch(() => {});
    return next;
  }

  /** 对话结束后异步调度自动记忆提炼（串行化，不阻塞主对话，不抛未捕获异常）。 */
  function scheduleAutoExtract({ conversationId, prompt, reply, model }) {
    if (!isEnabled()) return;
    const text = String(prompt ?? "").trim();
    if (!looksMemoryWorthy(text)) return;
    return runSerialized(async () => {
      const res = await runAutoMemoryExtraction({
        conversationId,
        prompt: text,
        reply,
        model,
        sensitiveAllowed: isSensitiveAllowed(),
        store,
        complete,
      });
      if (res.written.length || res.deleted.length) {
        recordConvWrites(conversationId, res.written, res.deleted);
        log("memory.auto", { conversationId, written: res.written, deleted: res.deleted });
      }
    }).catch(() => {});
  }

  function sendSse(res, event, data) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function handle(req, res, url) {
    const p = url.pathname;
    const method = req.method;
    const m = p.match(/^\/api\/organizations\/[^/]+\/melange\/(.+)$/);
    if (!m) return false;
    const sub = m[1];

    if (sub === "list" && (method === "POST" || method === "GET")) {
      readBody(req, () => json(res, { data: store.list() }));
      return true;
    }

    if (sub === "read" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw) || {};
        const doc = store.read(body.path);
        if (!doc) {
          return json(res, { type: "error", error: { type: "not_found_error", message: "Memory file not found" } }, 404);
        }
        const includeRaw = body.include_raw !== false;
        return json(res, {
          path: doc.path,
          memory_id: doc.memory_id,
          version: doc.version,
          updated_at: doc.updated_at,
          content: doc.content,
          parsed: doc.parsed,
          ...(includeRaw ? { stored: doc.content, write_sources: [] } : {}),
        });
      });
      return true;
    }

    if (sub === "delete" && method === "POST") {
      readBody(req, (raw) => {
        runSerialized(() => {
          const body = decodeJsonBody(req, raw) || {};
          const result = store.remove(body.path, { ifVersion: body.if_version });
          if (result.status === "not_found") {
            return json(res, { type: "error", error: { type: "not_found_error", message: "Memory file not found" } }, 404);
          }
          if (result.status === "conflict") {
            return json(res, {
              type: "error",
              error: { type: "conflict_error", code: "memory_file_changed", message: "Memory file changed" },
            }, 409);
          }
          return json(res, { deleted: true, path: result.path });
        }).catch((err) => {
          if (!res.headersSent) {
            json(res, { type: "error", error: { type: "api_error", message: String(err?.message || err || "Memory delete failed") } }, 500);
          }
        });
      });
      return true;
    }

    if (sub === "edit" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw) || {};
        const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
        if (!instruction) {
          return json(res, { type: "error", error: { type: "invalid_request_error", message: "Missing instruction" } }, 400);
        }
        if (instruction.length > 2000) {
          return json(res, {
            type: "error",
            error: { type: "invalid_request_error", code: "instruction_too_long", message: "Instruction too long" },
          }, 400);
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        sendSse(res, "message_start", {
          type: "message_start",
          message: { id: `msg_${crypto.randomUUID().slice(0, 12)}`, type: "message", role: "assistant", content: [] },
        });
        runSerialized(() => runMemoryEdit({
          instruction,
          scopePath: typeof body.path === "string" ? body.path : null,
          model: typeof body.model === "string" ? body.model : null,
          sensitiveAllowed: isSensitiveAllowed(),
          store,
          complete,
        }))
          .then((result) => {
            if (result.reply) {
              sendSse(res, "content_block_start", {
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" },
              });
              sendSse(res, "content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: result.reply },
              });
              sendSse(res, "content_block_stop", { type: "content_block_stop", index: 0 });
            }
            sendSse(res, "melange_edit_result", {
              written: result.written,
              deleted: result.deleted,
              rejected: result.rejected ?? null,
            });
            sendSse(res, "message_stop", { type: "message_stop" });
            if (!res.writableEnded) res.end();
          })
          .catch((err) => {
            sendSse(res, "error", {
              type: "error",
              error: { type: "api_error", message: String(err?.message || err || "Memory edit failed") },
            });
            if (!res.writableEnded) res.end();
          });
      });
      return true;
    }

    if (sub === "import_external" && method === "POST") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw) || {};
        const importedText = String(body.content ?? body.text ?? body.raw ?? body.memory ?? "").trim();
        if (!importedText) {
          return json(res, { type: "error", error: { type: "invalid_request_error", message: "Empty import content" } }, 400);
        }
        runSerialized(async () => {
          const beforePaths = new Set(store.list().map((i) => i.path));
          const resEdit = await runMemoryEdit({
            instruction: `请将以下从其他 AI 导入的用户记忆整理并保存到合适的记忆文件中：\n\n${importedText.slice(0, 12000)}`,
            sensitiveAllowed: isSensitiveAllowed(),
            store,
            complete,
          });
          const created = resEdit.written.filter((w) => !beforePaths.has(w)).length;
          const appended = resEdit.written.filter((w) => beforePaths.has(w)).length;
          lastImportStatus = {
            status: "completed",
            created,
            appended,
            rejected: resEdit.rejected ? 1 : 0,
            raw_hash: hashContent(importedText),
            ts: nowIso(),
            error_reason: null,
          };
          if (!res.headersSent) json(res, lastImportStatus);
        }).catch((err) => {
          const reason = String(err?.message || err || "Memory import failed");
          lastImportStatus = {
            status: "failed",
            created: 0,
            appended: 0,
            rejected: 0,
            raw_hash: hashContent(importedText),
            ts: nowIso(),
            error_reason: reason,
          };
          if (!res.headersSent) {
            json(res, { type: "error", error: { type: "api_error", message: reason } }, 500);
          }
        });
      });
      return true;
    }

    if (sub === "import_external/status" && method === "GET") {
      json(res, lastImportStatus);
      return true;
    }

    if (sub === "switch_import/status" && method === "GET") {
      json(res, { status: null });
      return true;
    }

    const writeStatusMatch = sub.match(/^write_status\/([^/]+)$/);
    if (writeStatusMatch && method === "GET") {
      const convId = writeStatusMatch[1];
      json(res, { entries: writeStatusByConv.get(convId) || [] });
      return true;
    }

    if (sub === "sensitive_cleanup") {
      json(res, { state: "none", cleanup_id: null });
      return true;
    }

    return false;
  }

  return {
    handle,
    scheduleAutoExtract,
    waitIdle: () => extractQueue,
    promptContext: () => (isEnabled() ? store.promptContext() : ""),
    clear: () => {
      writeStatusByConv.clear();
      return store.clear();
    },
  };
}
