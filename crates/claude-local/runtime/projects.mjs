// 项目（Projects）：Claude 账号侧的项目后端，由本地服务顶上。
//
// 登录官方账号时，项目、项目知识和项目里的对话都记在 Anthropic 那边；对话时服务端把项目指令和知识拼进提示词。
// 本地没有账号，这里自己记项目，知识正文和上传的文件放在状态文件旁边的目录里（没有状态文件时只在内存里），
// 发给上游时把指令和知识放进 system，图片和 PDF 放在第一条用户消息前面。
//
// 不做的：知识检索（RAG，客户端按上下文窗口自己算容量）、Google Drive / GitHub 同步、多人共享。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveProjectByKey } from "./code-projects.mjs";

// 客户端自己也拦 30 MB（31457280）以上的文件。
const MAX_UPLOAD_BYTES = 31457280;
const MAX_DOC_CHARS = 8 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 64 * 1024 * 1024;
const MAX_KNOWLEDGE_BYTES = 128 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === "string" && uuidPattern.test(value);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value, max) => typeof value === "string" && value.length <= max;
const isDate = (value) => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
const now = () => new Date().toISOString();

const PERMISSIONS = [
  "chat_project:view", "chat_project:chat:view", "chat_project:chat:create",
  "chat_project:knowledge:view", "chat_project:knowledge:edit", "chat_project:settings:edit",
  "chat_project:members:manage", "chat_project:owner:manage", "chat_project:delete",
];

/** 状态文件里的一个项目是否完整。知识正文和文件内容不在这里，在文件目录里。 */
export function validProject(project) {
  return isRecord(project) && isUuid(project.uuid) && isText(project.name, 1024) &&
    isText(project.description, 65536) && isText(project.prompt_template, 1024 * 1024) &&
    typeof project.is_private === "boolean" && typeof project.is_starred === "boolean" &&
    isDate(project.created_at) && isDate(project.updated_at) &&
    (project.archived_at === null || isDate(project.archived_at)) &&
    isRecord(project.settings) &&
    Array.isArray(project.docs) && project.docs.length <= 5000 && project.docs.every((doc) =>
      isRecord(doc) && isUuid(doc.uuid) && isText(doc.file_name, 1024) &&
      Number.isSafeInteger(doc.content_length) && isDate(doc.created_at)) &&
    Array.isArray(project.files) && project.files.length <= 5000 && project.files.every((file) =>
      isRecord(file) && isUuid(file.file_uuid) && isText(file.file_name, 1024) &&
      ["image", "document"].includes(file.file_kind) && isText(file.mime, 256) &&
      Number.isSafeInteger(file.size) && isDate(file.created_at));
}

/** 知识正文和上传文件的存放处：有目录就落盘，没有就在内存里。 */
export function createBlobStore(dir) {
  const memory = new Map();
  const file = (id) => {
    if (!isUuid(id)) throw new Error("Invalid blob id");
    return path.join(dir, id);
  };
  return {
    put(id, data) {
      if (!dir) return void memory.set(id, Buffer.from(data));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file(id)}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, data, { mode: 0o600 });
      fs.renameSync(temporary, file(id));
    },
    get(id) {
      if (!dir) return memory.get(id) ?? null;
      try { return fs.readFileSync(file(id)); } catch { return null; }
    },
    remove(id) {
      if (!dir) return void memory.delete(id);
      try { fs.rmSync(file(id), { force: true }); } catch {}
    },
  };
}

// ── 文件解析 ─────────────────────────────────────────────────

/** multipart/form-data 里名为 `field` 的那一项：{ filename, type, data }。 */
function multipartFile(contentType, raw, field = "file") {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || "");
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  let at = raw.indexOf(boundary);
  while (at >= 0) {
    const start = at + boundary.length;
    if (raw.toString("latin1", start, start + 2) === "--") return null;
    const headEnd = raw.indexOf("\r\n\r\n", start);
    if (headEnd < 0) return null;
    const next = raw.indexOf(boundary, headEnd + 4);
    if (next < 0) return null;
    const head = raw.toString("utf8", start, headEnd);
    const name = /content-disposition:[^\r\n]*;\s*name="([^"]*)"/i.exec(head)?.[1];
    if (name === field) {
      const encoded = /filename\*=(?:UTF-8|utf-8)''([^;\r\n]+)/.exec(head)?.[1];
      let filename = /filename="([^"]*)"/i.exec(head)?.[1] ?? "file";
      if (encoded) {
        try { filename = decodeURIComponent(encoded); } catch {}
      }
      const type = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim().toLowerCase() || "application/octet-stream";
      return { filename: path.basename(filename.replace(/\\/g, "/")) || "file", type, data: raw.subarray(headEnd + 4, next - 2) };
    }
    at = next;
  }
  return null;
}

/** zip 里的条目：名字 → 解压后的内容（只认存储和 deflate）。 */
function zipEntries(zip) {
  const END = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === END) { end = at; break; }
  }
  if (end < 0) throw new Error("not a zip archive");
  const entries = new Map();
  let total = 0;
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== CENTRAL) throw new Error("zip central directory is damaged");
    const method = zip.readUInt16LE(at + 10);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const localAt = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (localAt + 30 > zip.length || zip.readUInt32LE(localAt) !== LOCAL) throw new Error("zip entry is damaged");
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const data = zip.subarray(dataAt, dataAt + compressedSize);
    total += size;
    if (total > MAX_UNZIPPED_BYTES) throw new Error("zip is too large");
    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, zlib.inflateRawSync(data, { maxOutputLength: size + 1024 }));
  }
  return entries;
}

const xmlText = (value) => value
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&amp;/g, "&");

function docxText(entries) {
  const xml = entries.get("word/document.xml")?.toString("utf8");
  if (!xml) return "";
  return xmlText(xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br\/>|<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n").trim();
}

function pptxText(entries) {
  const slides = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(/\d+/.exec(a.slice(10))[0]) - Number(/\d+/.exec(b.slice(10))[0]));
  return slides.map((name, index) => {
    const xml = entries.get(name).toString("utf8");
    const paragraphs = xml.split(/<\/a:p>/).map((part) =>
      [...part.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => xmlText(m[1])).join("")).filter(Boolean);
    return `## Slide ${index + 1}\n${paragraphs.join("\n")}`;
  }).join("\n\n").trim();
}

function xlsxText(entries) {
  const shared = [...(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join("")));
  const sheets = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
  return sheets.map((name, index) => {
    const xml = entries.get(name).toString("utf8");
    const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
      [...row[1].matchAll(/<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((cell) => {
        const type = /\st="([^"]+)"/.exec(cell[1])?.[1];
        const body = cell[2] ?? "";
        if (type === "inlineStr") return xmlText([...body.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join(""));
        const value = /<v>([^<]*)<\/v>/.exec(body)?.[1] ?? "";
        return type === "s" ? shared[Number(value)] ?? "" : xmlText(value);
      }).join("\t"));
    return `## Sheet ${index + 1}\n${rows.join("\n")}`;
  }).join("\n\n").trim();
}

/** 能当文本读的文件：UTF-8 解得开、没有 NUL。 */
function plainText(data) {
  const text = data.toString("utf8");
  if (text.includes("\u0000") || (text.match(/\uFFFD/g)?.length ?? 0) > text.length / 100) return null;
  return text.replace(/^\uFEFF/, "");
}

/** 文档转文本（convert_document 用）。认不出的返回 null。 */
function extractText(filename, data) {
  const extension = path.extname(filename).toLowerCase();
  try {
    if (extension === ".docx") return docxText(zipEntries(data));
    if (extension === ".pptx") return pptxText(zipEntries(data));
    if (extension === ".xlsx") return xlsxText(zipEntries(data));
  } catch {
    return null;
  }
  if (extension === ".pdf" || data.subarray(0, 5).toString("latin1") === "%PDF-") return null;
  return plainText(data);
}

/** 上传文件的种类（按文件头认）：图片或 PDF，别的返回 null。 */
function uploadKind(data) {
  const head = data.subarray(0, 12);
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mime: "image/png" };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: "image", mime: "image/jpeg" };
  if (head.toString("latin1", 0, 6) === "GIF87a" || head.toString("latin1", 0, 6) === "GIF89a") return { kind: "image", mime: "image/gif" };
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return { kind: "image", mime: "image/webp" };
  if (head.toString("latin1", 0, 5) === "%PDF-") return { kind: "document", mime: "application/pdf" };
  return null;
}

/** 图片的宽高（PNG / JPEG / GIF / WebP），读不出返回 null。 */
function imageSize(data) {
  try {
    if (data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    if (data.toString("latin1", 0, 3) === "GIF") return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
    if (data.toString("latin1", 0, 4) === "RIFF") {
      const chunk = data.toString("latin1", 12, 16);
      if (chunk === "VP8X") return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
      if (chunk === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = data.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (data[0] === 0xff && data[1] === 0xd8) {
      let at = 2;
      while (at + 9 < data.length) {
        if (data[at] !== 0xff) return null;
        const marker = data[at + 1];
        const length = data.readUInt16BE(at + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
        }
        at += 2 + length;
      }
    }
  } catch {}
  return null;
}

const pdfPages = (data) => Math.max(1, data.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g)?.length ?? 0);

// ── 拼进提示词 ───────────────────────────────────────────────

const escapeXml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 把项目上下文放进一次 /v1/messages 请求：指令和文本知识进 system（带缓存标记，知识大时省钱），
 * 图片和 PDF 放在第一条用户消息的前面。没有项目上下文时原样返回。
 */
export function withProjectContext(payload, context) {
  if (!context) return payload;
  const next = { ...payload };
  if (context.system) next.system = [{ type: "text", text: context.system, cache_control: { type: "ephemeral" } }];
  if (context.blocks.length && next.messages?.length && next.messages[0].role === "user") {
    const [first, ...rest] = next.messages;
    const content = typeof first.content === "string" ? [{ type: "text", text: first.content }] : first.content;
    next.messages = [{ ...first, content: [...context.blocks, ...content] }, ...rest];
  }
  return next;
}

// ── 确认框文案 ───────────────────────────────────────────────

// 删除、归档项目的确认框正文及 Code Projects 空态引导文案是服务端按账号下发的 gated 文案
// （bootstrap.gated_messages，键是 `secret:<id>`）；缺失时确认按钮会灰掉或引导页只剩图标。
const PROJECT_MESSAGES = {
  "zh-Hans": {
    "secret:1lztl35": "项目会被永久删除，连同它的知识和里面的所有对话。此操作无法撤销。",
    "secret:1rdcf6l": "这 {count} 个项目会被永久删除，连同它们的知识和里面的所有对话。此操作无法撤销。",
    "secret:nwsiqa": "归档后项目不再出现在项目列表里，可以在<link>已归档的项目</link>里找到并恢复。",
    "secret:1q9omgc": "归档后这 {count} 个项目不再出现在项目列表里，可以在<link>已归档的项目</link>里找到并恢复。",
    "secret:1j4im34": "把同一件事的对话、线程与文件放进一个项目",
    "secret:170h4fe": "在一个项目里统筹多个并行任务、共享记忆与工作区目录，无需每次重复说明背景。",
    "secret:6a01jg": "在项目主频道下发目标，由总控按需拆出并行子线程执行",
    "secret:1tkv8u6": "每个线程都能共享你的项目指令、文件与历史记忆",
    "secret:c923ep": "支持在本地<link>项目工作区</link>中读写文件并隔离并行改动",
    "secret:fupbv2": "直接在你的电脑上调用本地 Claude Code 与工具链运行",
    "secret:1qn2xe8": "开始使用",
    "secret:s786n9": "帮我重构认证模块，并补齐单元测试",
    "secret:cg2851": "好的，我先在独立线程检查现有鉴权流程，再并行补齐测试。",
    "secret:1aw1isg": "接口改造和回归用例都已通过验证",
    "secret:12d694n": "已拆出并行子线程推进，完成后我会在这里汇总结果。",
    "secret:1k15453": "重构认证模块",
    "secret:vxder7": "正在运行单元测试…",
    "secret:30gnrj": "项目指令、共享记忆与上传文件统一保存在本机项目目录",
    "secret:10wcmwn": "并行子线程可按需开启独立 Git Worktree，互不干扰",
    "secret:16q244x": "本地 Claude Code 直接读写工作区，并支持工具权限实时审批",
    "secret:umrqhi": "可在项目设置中随时切换或解绑本地工作区目录",
    "secret:1aeazh9": "了解会话如何运行",
    "secret:1uk6w29": "创建一个项目，集中管理相关对话、子线程与共享记忆。",
    "secret:2qxvgk": "没有找到匹配的项目",
    "secret:1slwabl": "其他项目",
    "secret:77s58e": "无法加载团队项目",
    "secret:1cpsxcm": "暂无团队项目",
    "secret:9jdukb": "选择本地文件夹",
    "secret:1ir0n1i": "由 Claude 协助配置",
    "secret:1p6r9dk": "正在加载项目选项…",
    "secret:sh5ig1": "创建项目失败，请重试。",
    "secret:1l1pcz5": "创建后即可在项目主频道直接发起任务。",
    // 项目主页顶栏菜单、标签页与建议项（c0c958594 / c10f0af0c / c1eb82bb7）
    "secret:z7vmxw": "定时任务",
    "secret:4jsg13": "定时任务",
    "secret:cm1y3n": "自定义视图",
    "secret:cqbyla": "自定义视图",
    "secret:194ar8g": "已保存视图",
    "secret:13l5kaf": "新建视图",
    "secret:1qfygcy": "移入项目",
    "secret:10lzdv7": "移入项目",
    "secret:14euohk": "复制到项目",
    "secret:h49p5d": "复制到项目",
    "secret:uqcagv": "正在移入项目…",
    "secret:16mfrro": "自定义视图",
    "secret:e3u2i": "讨论串",
    "secret:p4xbi6": "提及",
    "secret:1kkymau": "文件",
    "secret:8qedb0": "PR",
    "secret:1co4f0r": "动态",
    "secret:b520p8": "使用情况",
    "secret:bl396q": "上下文",
    "secret:cd8phx": "帮我关联本机代码仓库",
    "secret:uep55v": "请查看当前项目配置与本机工作区目录，帮我检查并关联合适的本地代码仓库，并汇总项目结构。",
    "secret:1akm4le": "帮我规划「{projectName}」的推进方案",
    "secret:pakbiu": "请帮我为「{projectName}」制定执行计划：先向我确认核心目标，然后拆分 2 到 4 个可并行推进的子线程方案，待我确认后启动第一个。",
    "secret:qs5ubc": "解答代码库相关问题",
    "secret:1f2jyn4": "请先快速梳理这个项目代码库的整体结构与近期状态，并解答我的后续问题。",
    "secret:1b70a7e": "协助处理待办问题与改动收尾",
    // 项目设置：高级（暂停 / 重启 / 归档 / 删除，供 He() 解锁按钮与文案）
    "secret:lc4wm2": "重启项目总控",
    "secret:1e2mpij": "重启本项目的本地总控会话，清空当前运行上下文。",
    "secret:11cftez": "重启本项目的本地总控会话，清空当前运行上下文。",
    "secret:16j167q": "Claude 将在几秒内重新连接，正在进行中的回复会被中断。",
    "secret:4ejzyu": "这将回收并重启当前项目的本地总控会话。进行中的回复会被中断，历史消息和记忆会保留。",
    "secret:1trwpes": "重启项目总控？",
    "secret:1j8zl8h": "暂停项目",
    "secret:1rfqwsy": "暂停后不再触发新的总控回复或定时任务，随时可以恢复。",
    "secret:d8uot2": "暂停后不再触发新的总控回复或定时任务，随时可以恢复。",
    "secret:105c144": "暂停后不再触发新的总控回复或定时任务，随时可以恢复。",
    "secret:nhkfdk": "归档后项目会从侧边栏隐藏，但对话、记忆和文件都会保留，随时可以恢复。",
    "secret:1yy3be9": "取消归档后项目将重新出现在项目列表中。",
    "secret:vcojen": "永久删除此项目及其所有线程、记忆与上传文件。此操作无法撤销。",
    "secret:1p00ghn": "永久删除此项目及其所有知识和对话。此操作无法撤销。",
    "secret:ij85zc": "项目总控已重启",
    "secret:1ppunti": "重启过于频繁，请稍后再试。",
    "secret:q7vl94": "重启项目总控失败，请重试。",
    "secret:mx8l4l": "允许项目协作消息",
    "secret:zif8w9": "允许项目协作消息",
    "secret:kfm2pp": "允许项目总控与子线程之间自动同步进度通知和上下文消息。",
    "secret:n13k3s": "已保存项目消息设置",
    "secret:xyxbo4": "保存项目消息设置失败，请重试。",
    "secret:1kfrq0w": "保存项目消息设置失败，请重试。",
    "secret:10ppbym": "禁用模型自动回退",
    "secret:1vyn5ue": "开启后仅使用所选模型，不自动切换至备用模型。",
    "secret:10tkaxt": "已保存模型回退设置",
    "secret:k9052t": "限制自动继续",
    "secret:1lpfwag": "限制自动继续",
    "secret:hhohdp": "限制项目总控在无人介入时自动连续执行的次数，避免长时间循环调用。",
    "secret:qeyoar": "保存自动继续限制失败，请重试。",
    "secret:1eeybbu": "保存自动继续限制失败，请重试。",
    // 项目文件面板（Library）
    "secret:shibax": "名称",
    "secret:1fgik71": "所有者",
    "secret:shbxlo": "修改时间",
    "secret:shlohb": "大小",
    "secret:shgkaq": "类型",
    "secret:udb4qq": "全部文件",
    "secret:piftgs": "搜索结果",
    "secret:1mnvcff": "Artifacts",
    "secret:r9w8dy": "云端文件",
    "secret:4mgwvz": "链接",
    "secret:h83wg2": "项目文件",
    "secret:3wifl6": "全部文件",
    "secret:ofqgst": "已置顶",
    "secret:aeutr7": "文件夹",
    "secret:75wgvt": "项目指令",
    "secret:15x8fdh": "项目记忆",
    "secret:y6tf7u": "文件夹",
    "secret:1sfsxs": "项目文件库",
    "secret:bi77ay": "上传文档、规范或素材，所有线程和总控都能直接引用并协作修改。",
    "secret:4ioydv": "此文件夹为空",
    "secret:q17u29": "暂无文件",
    "secret:1vacssr": "，拖拽或点击“上传”添加文件。",
    "secret:sofngc": "收起",
    "secret:1e9o1m1": "展开",
    "secret:i73uyv": "无法加载项目文件",
    "secret:wumsda": "重试",
    "secret:1c6g4vj": "添加到文件夹",
    "secret:15gjvyr": "移动到文件夹",
    "secret:1k8xkyi": "移出文件夹",
    "secret:dptasb": "移除",
    "secret:7ju2sl": "移除",
    "secret:11g2jq1": "已添加",
    "secret:wjz3nd": "在对话中提及",
    "secret:ij3p6y": "删除文件夹？",
    "secret:1o5vmgg": "确定永久删除文件夹「{name}」及其内容？此操作无法撤销。",
    "secret:y4cd3c": "确定永久删除「{name}」？此操作无法撤销。",
    "secret:1ozf9j": "确定永久删除这 {count} 个项目文件？此操作无法撤销。",
    "secret:e5t0et": "类型",
    "secret:ryae3v": "全部类型",
    "secret:1umwhrx": "全部 ({count})",
    "secret:cr514e": "产出 ({count})",
    "secret:12lm6z7": "文件 ({count})",
    "secret:14awuem": "图片",
    "secret:1sz25xe": "文件",
    "secret:csts3n": "链接",
    "secret:1ps6tyd": "筛选与显示选项",
    "secret:pz6erd": "筛选：{type}",
    "secret:1psbpq8": "类型",
    "secret:1q69ze8": "视图",
    "secret:1psavdw": "排序",
    "secret:1ps39jg": "网格",
    "secret:1wepxjo": "图标",
    "secret:1ps6a1w": "列表",
    "secret:gkiqk8": "按名称",
    "secret:gkccuz": "按修改时间",
    "secret:1rvmcjw": "网格视图",
    "secret:1qf1gyc": "图标视图",
    "secret:1rvpd2c": "列表视图",
    "secret:1qgnawe": "切换布局",
    "secret:x92bcc": "搜索文件…",
    "secret:1ujnvzw": "按分组筛选",
    "secret:m7kbm": "添加为自定义视图",
    "secret:rghb9p": "移除自定义视图",
    "secret:opvc4p": "取消固定视图",
    "secret:o5rq1w": "将此页面从项目视图中移除",
    "secret:1xju0jj": "取消置顶",
    "secret:1mm0wmw": "置顶",
    "secret:177w6qy": "「{name}」的更多操作",
    "secret:12omxh5": "{caption} · {date}",
    "secret:1o6sd6r": "查看「{name}」的关联对话",
    // 项目定时任务面板（Routines）
    "secret:sltv4b": "未命名定时任务",
    "secret:1bn43ky": "未命名定时任务",
    // 项目讨论串状态分组与详情（Threads status headers & badges）
    "secret:f618ie": "活跃",
    "secret:1v9tdeq": "运行中",
    "secret:5mn94d": "需要处理",
    "secret:14w8shz": "待评审",
    "secret:156q03s": "合并中",
    "secret:15ndq9n": "稍后提醒",
    "secret:82zr67": "等待他人",
    "secret:utc96i": "已解决",
    "secret:342bl6": "等待确认",
    "secret:da2zpb": "执行失败",
    "secret:wu9pad": "处理中",
    "secret:f68hc8": "待办",
    "secret:f5y9s4": "已完成",
    "secret:h8v3y3": "活跃",
    "secret:g4051r": "运行中",
    "secret:42kzab": "需要你处理",
    "secret:ui89m0": "需要处理",
    "secret:1a4akai": "待评审",
    "secret:1p20tpx": "合并中",
    "secret:8wae2m": "等待他人",
    "secret:cz39yh": "拉取请求",
    "secret:lp9te4": "Artifacts",
    "secret:12c5hfh": "产出文件",
    "secret:5e42qn": "静默",
    "secret:195wzn1": "已完成",
    "secret:yi4q6s": "未分组",
    "secret:3hs1wz": "线程生命周期设置",
    "secret:sqwzf6": "项目总控",
    "secret:1pow5vb": "未命名讨论串",
    "secret:1bvjcip": "暂无定时任务",
    "secret:f2dg69": "暂无定时任务",
    "secret:1p4232p": "还没有定时任务。在项目对话里告诉 Claude 按周期自动执行（例如每天汇总变更或运行测试），它会自动创建并显示在这里。",
    "secret:11mkbcl": "暂无进行中的定时任务",
    "secret:31f2pq": "暂无进行中的定时任务",
    "secret:a7nze9": "无法加载定时任务",
    "secret:1pspnt4": "无法加载定时任务",
    "secret:1bg785f": "更新定时任务状态失败，请重试。",
    "secret:14pdm3e": "更新定时任务状态失败，请重试。",
    "secret:1g0ub1o": "仅自己可见",
    "secret:1pc5ucl": "仅在你的本机运行的定时任务",
    "secret:ufr90c": "项目共享",
    "secret:1xt5gqd": "项目内自动触发的定时任务",
    "secret:mcau0q": "仅自己",
    "secret:4j8h7p": "已完成",
    "secret:5ypbdy": "已自动停用",
    "secret:ot5ri1": "已挂起",
    "secret:16bvono": "已暂停",
    "secret:1r9btqz": "今天 {time}",
    "secret:103d8kr": "明天 {time}",
    "secret:69b2md": "{date} {time}",
    "secret:1u81a49": "上次运行成功 · {when}",
    "secret:11l7noj": "上次运行失败 · {when}",
    "secret:yh4een": "执行计划",
    "secret:wpm16g": "编辑计划",
    // 项目自定义视图面板（Custom Views）
    "secret:1tlzgkl": "还没有自定义视图",
    "secret:qio1k": "让 Claude 制作一个",
    "secret:mu6yzs": "更新视图",
    "secret:1onjuzb": "视图选项",
    "secret:1cqd1ox": "复制链接",
    // 项目设置：资源（代码库与本地环境）、使用情况、记忆与通用
    "secret:xqli40": "代码仓库",
    "secret:46a1e5": "连接本机 Git 仓库或任意本地文件夹（搜索框支持直接输入本机路径，如 ~/Desktop/），供项目总控和并行线程直接读取与修改。",
    "secret:bmowcx": "选择新线程默认运行的本机 Claude Code 环境。",
    "secret:hmsvuv": "选择新线程默认运行的本机 Claude Code 环境。",
    "secret:1xrp4jz": "添加代码库或本地目录",
    "secret:mc5l6f": "关联本机 Git 仓库或任意本地文件夹作为项目工作区",
    "secret:1ii3h2": "移除代码库",
    "secret:1brths": "取消此代码库与当前项目的关联",
    "secret:1u8iwxa": "已关联代码库 {repository}",
    "secret:1axkzri": "已移除代码库 {repository}",
    "secret:ma4h87": "所选运行环境不可用，请重新选择本机环境。",
    "secret:1ir753g": "暂无项目用量记录。发起总控对话或子线程任务后，这里将汇总线程数与 Token 消耗。",
    "secret:1e7xjzw": "无法加载项目使用情况，请稍后重试。",
    "secret:8nt7sf": "已完成线程",
    "secret:1loli5g": "拉取请求",
    "secret:bhjlyi": "产物",
    "secret:1m422gw": "项目文件",
    "secret:1kwdyon": "累计运行时间",
    "secret:u5shx0": "部分统计尚未完全同步",
    "secret:j8yzm6": "另有 {tokens} tokens 未在列表中展开",
    "secret:15ldq00": "部分线程的用量尚未统计完成",
    "secret:5lvy4m": "有 {count} 个线程尚未拉取用量",
    "secret:1ow8drp": "总计来自服务端汇总统计",
    "secret:9mf0yw": "总计基于当前已加载线程估算",
    "secret:qs4bih": "用量统计包含缓存读写与输出 tokens",
    "secret:una542": "仅展示最近的部分线程记录",
    "secret:1dycwj3": "运行时间按本机执行时长汇总",
    "secret:1bhalqf": "访问权限",
    "secret:brx8rs": "自动模式",
    "secret:1mqvrgq": "标签",
    "secret:x04lxd": "私密对话",
    "secret:15btboq": "个人记忆",
  },
  "en-US": {
    "secret:1lztl35": "This permanently deletes the project, its knowledge and all of its chats. This can’t be undone.",
    "secret:1rdcf6l": "This permanently deletes {count} projects, their knowledge and all of their chats. This can’t be undone.",
    "secret:nwsiqa": "Archived projects are hidden from your project list. You can find and restore them in <link>archived projects</link>.",
    "secret:1q9omgc": "These {count} projects will be hidden from your project list. You can find and restore them in <link>archived projects</link>.",
    "secret:1j4im34": "Keep related threads, files, and work in one project",
    "secret:170h4fe": "Coordinate parallel tasks, shared memory, and workspace folders in one place without repeating context.",
    "secret:6a01jg": "Coordinate work from the main channel and spin up focused threads as needed",
    "secret:1tkv8u6": "Every thread knows your instructions, files, and shared project memory",
    "secret:c923ep": "Work across your <link>project workspace</link> with shared files and isolated threads",
    "secret:fupbv2": "Runs directly on your computer with local Claude Code and project tools",
    "secret:1qn2xe8": "Get started",
    "secret:s786n9": "Refactor the auth module and add unit tests",
    "secret:cg2851": "I’ll inspect the auth flow in a thread and add tests in parallel.",
    "secret:1aw1isg": "Refactor and regression tests are all passing",
    "secret:12d694n": "I’ve spun up a parallel thread and will summarize once it finishes.",
    "secret:1k15453": "Refactor auth module",
    "secret:vxder7": "Running unit tests…",
    "secret:30gnrj": "Project instructions, shared memory, and uploaded files stay organized locally",
    "secret:10wcmwn": "Parallel threads can run in isolated Git worktrees without conflicts",
    "secret:16q244x": "Local Claude Code reads and edits your workspace with live permission prompts",
    "secret:umrqhi": "Change or disconnect the local workspace folder anytime in project settings",
    "secret:1aeazh9": "Learn how sessions run",
    "secret:1uk6w29": "Create a project to keep related chats, threads, and shared memory together.",
    "secret:2qxvgk": "No matching projects",
    "secret:1slwabl": "Other projects",
    "secret:77s58e": "Couldn’t load team projects",
    "secret:1cpsxcm": "No team projects yet",
    "secret:9jdukb": "Choose local folder",
    "secret:1ir0n1i": "Set up with Claude",
    "secret:1p6r9dk": "Loading project options…",
    "secret:sh5ig1": "Couldn’t create project. Please try again.",
    "secret:1l1pcz5": "Start messaging this project as soon as it’s created.",
    // Workspace header menu, tabs, and suggestions
    "secret:z7vmxw": "Routines",
    "secret:4jsg13": "Scheduled tasks",
    "secret:cm1y3n": "Custom views",
    "secret:cqbyla": "Custom view",
    "secret:194ar8g": "Saved view",
    "secret:13l5kaf": "New view",
    "secret:1qfygcy": "Move to project",
    "secret:10lzdv7": "Move to project",
    "secret:14euohk": "Copy to project",
    "secret:h49p5d": "Copy to project",
    "secret:uqcagv": "Moving to project…",
    "secret:16mfrro": "For you",
    "secret:e3u2i": "Threads",
    "secret:p4xbi6": "Mentions",
    "secret:1kkymau": "Files",
    "secret:8qedb0": "Pull requests",
    "secret:1co4f0r": "Activity",
    "secret:b520p8": "Usage",
    "secret:bl396q": "Context",
    "secret:cd8phx": "Help me link a local repository",
    "secret:uep55v": "Inspect this project's workspace configuration and help me link the right local repository and summarize its structure.",
    "secret:1akm4le": "Help me work out a plan for {projectName}",
    "secret:pakbiu": "Help me work out a plan for {projectName}. Ask me one question: what am I trying to accomplish. Then draft a short plan of two to four threads and start the first one when I say go.",
    "secret:qs5ubc": "Answer questions about the codebase",
    "secret:1f2jyn4": "Answer any questions I may have about our codebase and give me a brief overview of what is in there.",
    "secret:1b70a7e": "Help finish pending changes and issues",
    // Settings: Advanced (Pause / Restart / Archive / Delete)
    "secret:lc4wm2": "Restart project coordinator",
    "secret:1e2mpij": "Restart the local coordinator session and start with a fresh runtime context.",
    "secret:11cftez": "Restart the local coordinator session and start with a fresh runtime context.",
    "secret:16j167q": "Claude will reconnect in a few seconds, but any reply in progress will be interrupted.",
    "secret:4ejzyu": "This recycles the local coordinator session for this project. Any turn in progress will be interrupted; messages and memory are preserved.",
    "secret:1trwpes": "Restart project coordinator?",
    "secret:1j8zl8h": "Pause project",
    "secret:1rfqwsy": "Pausing stops new replies and scheduled routines until you resume.",
    "secret:d8uot2": "Pausing stops new replies and scheduled routines until you resume.",
    "secret:105c144": "Pausing stops new replies and scheduled routines until you resume.",
    "secret:nhkfdk": "Archived projects are hidden from your sidebar, while threads, memory, and files are preserved.",
    "secret:1yy3be9": "Unarchiving restores this project to your active project list.",
    "secret:vcojen": "Permanently deletes this project, its threads, shared memory, and uploaded files. This can’t be undone.",
    "secret:1p00ghn": "Permanently deletes this project, its knowledge, and all chats. This can’t be undone.",
    "secret:ij85zc": "Project coordinator restarted",
    "secret:1ppunti": "Restarted too recently. Please wait a moment.",
    "secret:q7vl94": "Couldn’t restart the project coordinator. Please try again.",
    "secret:mx8l4l": "Allow project messaging",
    "secret:zif8w9": "Allow project messaging",
    "secret:kfm2pp": "Allow the project coordinator and threads to exchange progress updates and context.",
    "secret:n13k3s": "Project messaging setting saved",
    "secret:xyxbo4": "Couldn’t save project messaging setting. Please try again.",
    "secret:1kfrq0w": "Couldn’t save project messaging setting. Please try again.",
    "secret:10ppbym": "Disable model fallback",
    "secret:1vyn5ue": "Keep using the selected model instead of falling back automatically.",
    "secret:10tkaxt": "Model fallback setting saved",
    "secret:k9052t": "Limit auto-continue",
    "secret:1lpfwag": "Limit auto-continue",
    "secret:hhohdp": "Limit how many times the project coordinator automatically continues without your input.",
    "secret:qeyoar": "Couldn’t save auto-continue limit. Please try again.",
    "secret:1eeybbu": "Couldn’t save auto-continue limit. Please try again.",
    // Project Files panel (Library)
    "secret:shibax": "Name",
    "secret:1fgik71": "Owner",
    "secret:shbxlo": "Modified",
    "secret:shlohb": "Size",
    "secret:shgkaq": "Kind",
    "secret:udb4qq": "All files",
    "secret:piftgs": "Search results",
    "secret:1mnvcff": "Artifacts",
    "secret:r9w8dy": "Drive",
    "secret:4mgwvz": "Links",
    "secret:h83wg2": "Project files",
    "secret:3wifl6": "All files",
    "secret:ofqgst": "Pinned",
    "secret:aeutr7": "Folders",
    "secret:75wgvt": "Instructions",
    "secret:15x8fdh": "Memory",
    "secret:y6tf7u": "Folder",
    "secret:1sfsxs": "Project files",
    "secret:bi77ay": "Upload docs, specs, or assets so the coordinator and every thread can read and edit them.",
    "secret:4ioydv": "This folder is empty",
    "secret:q17u29": "No files yet",
    "secret:1vacssr": " — drag and drop or click Upload to add files.",
    "secret:sofngc": "Collapse",
    "secret:1e9o1m1": "Expand",
    "secret:i73uyv": "Couldn’t load project files",
    "secret:wumsda": "Retry",
    "secret:1c6g4vj": "Add to folder",
    "secret:15gjvyr": "Move to folder",
    "secret:1k8xkyi": "Remove from folder",
    "secret:dptasb": "Remove",
    "secret:7ju2sl": "Remove",
    "secret:11g2jq1": "Added",
    "secret:wjz3nd": "Mention in chat",
    "secret:ij3p6y": "Delete folder?",
    "secret:1o5vmgg": "Permanently delete folder “{name}” and its contents? This can’t be undone.",
    "secret:y4cd3c": "Permanently delete “{name}”? This can’t be undone.",
    "secret:1ozf9j": "Permanently delete these {count} files? This can’t be undone.",
    "secret:e5t0et": "Type",
    "secret:ryae3v": "All types",
    "secret:1umwhrx": "All ({count})",
    "secret:cr514e": "Outputs ({count})",
    "secret:12lm6z7": "Files ({count})",
    "secret:14awuem": "Images",
    "secret:1sz25xe": "Files",
    "secret:csts3n": "Links",
    "secret:1ps6tyd": "Filter and view options",
    "secret:pz6erd": "Filtered by {type}",
    "secret:1psbpq8": "Type",
    "secret:1q69ze8": "View",
    "secret:1psavdw": "Sort",
    "secret:1ps39jg": "Grid",
    "secret:1wepxjo": "Icons",
    "secret:1ps6a1w": "List",
    "secret:gkiqk8": "Name",
    "secret:gkccuz": "Modified",
    "secret:1rvmcjw": "Grid view",
    "secret:1qf1gyc": "Icon view",
    "secret:1rvpd2c": "List view",
    "secret:1qgnawe": "Layout",
    "secret:x92bcc": "Search files…",
    "secret:1ujnvzw": "Filter by group",
    "secret:m7kbm": "Add as custom view",
    "secret:rghb9p": "Remove custom view",
    "secret:opvc4p": "Unpin view",
    "secret:o5rq1w": "Remove this page from project views",
    "secret:1xju0jj": "Unpin",
    "secret:1mm0wmw": "Pin",
    "secret:177w6qy": "More actions for {name}",
    "secret:12omxh5": "{caption} · {date}",
    "secret:1o6sd6r": "Open source thread for {name}",
    // Project Routines panel
    "secret:sltv4b": "Untitled routine",
    "secret:1bn43ky": "Untitled routine",
    // Project Threads status headers & badges
    "secret:f618ie": "Active",
    "secret:1v9tdeq": "Working",
    "secret:5mn94d": "Needs attention",
    "secret:14w8shz": "In review",
    "secret:156q03s": "Landing",
    "secret:15ndq9n": "Remind later",
    "secret:82zr67": "Waiting on others",
    "secret:utc96i": "Resolved",
    "secret:342bl6": "Needs input",
    "secret:da2zpb": "Failed",
    "secret:wu9pad": "In progress",
    "secret:f68hc8": "To do",
    "secret:f5y9s4": "Done",
    "secret:h8v3y3": "Active",
    "secret:g4051r": "Working",
    "secret:42kzab": "Needs you",
    "secret:ui89m0": "Needs attention",
    "secret:1a4akai": "In review",
    "secret:1p20tpx": "Landing",
    "secret:8wae2m": "Waiting on others",
    "secret:cz39yh": "Pull requests",
    "secret:lp9te4": "Artifacts",
    "secret:12c5hfh": "Outputs",
    "secret:5e42qn": "Quiet",
    "secret:195wzn1": "Done",
    "secret:yi4q6s": "Ungrouped",
    "secret:3hs1wz": "Thread lifecycle",
    "secret:sqwzf6": "Coordinator",
    "secret:1pow5vb": "Untitled",
    "secret:1bvjcip": "No routines yet",
    "secret:f2dg69": "No routines yet",
    "secret:1p4232p": "No routines yet. Ask Claude in this project to run a recurring task on a schedule and it will appear here.",
    "secret:11mkbcl": "No active routines",
    "secret:31f2pq": "No active routines",
    "secret:a7nze9": "Couldn’t load routines",
    "secret:1pspnt4": "Couldn’t load routines",
    "secret:1bg785f": "Couldn’t update routine status. Please try again.",
    "secret:14pdm3e": "Couldn’t update routine status. Please try again.",
    "secret:1g0ub1o": "Only you",
    "secret:1pc5ucl": "Routines running locally on your computer",
    "secret:ufr90c": "Project",
    "secret:1xt5gqd": "Routines shared across this project",
    "secret:mcau0q": "Only you",
    "secret:4j8h7p": "Completed",
    "secret:5ypbdy": "Auto-disabled",
    "secret:ot5ri1": "On hold",
    "secret:16bvono": "Paused",
    "secret:1r9btqz": "Today at {time}",
    "secret:103d8kr": "Tomorrow at {time}",
    "secret:69b2md": "{date} at {time}",
    "secret:1u81a49": "Last run succeeded · {when}",
    "secret:11l7noj": "Last run failed · {when}",
    "secret:yh4een": "Schedule",
    "secret:wpm16g": "Edit schedule",
    // Project Custom Views panel
    "secret:1tlzgkl": "No custom views yet",
    "secret:qio1k": "Ask Claude to make one",
    "secret:mu6yzs": "Update view",
    "secret:1onjuzb": "View options",
    "secret:1cqd1ox": "Copy link",
    // Settings: Sources, Usage, Memory, General
    "secret:xqli40": "Repositories",
    "secret:46a1e5": "Connect local Git repositories or any local folder (type a local path such as ~/Desktop/ in search) for the coordinator and threads to read and edit.",
    "secret:bmowcx": "Choose the default local Claude Code environment for new threads.",
    "secret:hmsvuv": "Choose the default local Claude Code environment for new threads.",
    "secret:1xrp4jz": "Add repository or folder",
    "secret:mc5l6f": "Link a local Git repository or folder as this project's workspace",
    "secret:1ii3h2": "Remove repository",
    "secret:1brths": "Unlink this repository from the project",
    "secret:1u8iwxa": "Added repository {repository}",
    "secret:1axkzri": "Removed repository {repository}",
    "secret:ma4h87": "Selected environment is unavailable. Choose your local environment.",
    "secret:1ir753g": "No project usage yet. Start a conversation or thread to see thread counts and token usage here.",
    "secret:1e7xjzw": "Couldn’t load project usage. Please try again.",
    "secret:8nt7sf": "Threads done",
    "secret:1loli5g": "Pull requests",
    "secret:bhjlyi": "Artifacts",
    "secret:1m422gw": "Project files",
    "secret:1kwdyon": "Running time",
    "secret:u5shx0": "Some usage figures are still updating",
    "secret:j8yzm6": "{tokens} additional tokens not listed individually",
    "secret:15ldq00": "Some thread usage is still loading",
    "secret:5lvy4m": "{count} threads have not reported usage yet",
    "secret:1ow8drp": "Totals aggregated from server metrics",
    "secret:9mf0yw": "Totals estimated from loaded threads",
    "secret:qs4bih": "Token totals include cache read/write and output tokens",
    "secret:una542": "Showing the most recent threads",
    "secret:1dycwj3": "Running time reflects local execution duration",
    "secret:1bhalqf": "Access",
    "secret:brx8rs": "Auto mode",
    "secret:1mqvrgq": "Tags",
    "secret:x04lxd": "Private chat",
    "secret:15btboq": "Personal memory",
  },
};

/** 给 bootstrap 的 gated_messages 补上官方缺失词条与项目文案（已有的不动；打包格式的不动）。 */
export function withProjectMessages(gated, officialGatedMessages = null) {
  if (!isRecord(gated) || gated.packed || !isRecord(gated.messages)) return gated;
  const official = isRecord(officialGatedMessages) ? officialGatedMessages : null;
  const extra = PROJECT_MESSAGES[gated.locale === "zh-Hans" ? "zh-Hans" : "en-US"];
  return { ...gated, messages: { ...(official ?? {}), ...extra, ...gated.messages } };
}

// ── 接口 ─────────────────────────────────────────────────────

/**
 * `projects`：uuid → 项目，由调用方持久化（改动后调 `changed`）。
 * `blobs`：createBlobStore 的结果。`account`：{ uuid, name, email }。
 * `conversations()`：全部本地会话（带 project_uuid）；`conversationRecord(conv)`：会话的 REST 形状；
 * `removeConversation(uuid)`：删掉一个会话。
 * `json` / `readBody` / `decodeJsonBody`：proxy 的响应和读请求体的工具。
 */
export function createProjectApi({ projects, blobs, account, changed, conversations, conversationRecord, removeConversation, json, readBody, decodeJsonBody }) {
  const creator = () => ({ uuid: account.uuid, full_name: account.name, email_address: account.email });
  // 会话级上传文件（Chat / Cowork / Wiggle 经 /upload、/cowork/attachments、/wiggle/upload-file 上传的图片、PDF 或文档）：
  // 限 256 条、64 MiB 总容量、2 小时 TTL，文件内容复用 blobs 存储，供 preview/thumbnail/document/contents 与对话多模态块读取。
  const MAX_SESSION_UPLOADS = 256;
  const MAX_SESSION_UPLOAD_TOTAL_BYTES = 64 * 1024 * 1024;
  const MAX_SESSION_UPLOAD_AGE_MS = 2 * 60 * 60 * 1000;
  const ALLOWED_UPLOAD_ORIGINS = new Set([
    "https://claude.ai",
    "https://www.claude.ai",
    "https://claude.com",
    "https://www.claude.com",
  ]);
  const sessionUploads = new Map();
  // 仅在内存中按消息对象关联附件引用与内联文本，不写入 conversation-state.json 避免磁盘膨胀或残留裸 UUID。
  const messageAttachments = new WeakMap();
  const MAX_REQUEST_ATTACHMENT_BYTES = 32 * 1024 * 1024;
  let sessionUploadBytes = 0;

  function isAllowedUploadOrigin(req) {
    const fetchSite = typeof req.headers?.["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";
    if (fetchSite === "cross-site") return false;
    const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim().toLowerCase() : "";
    if (origin && !ALLOWED_UPLOAD_ORIGINS.has(origin)) return false;
    if (req.headers?.authorization || req.headers?.["x-api-key"]) return false;
    return true;
  }

  function evictExpiredUploads(nowMs = Date.now()) {
    for (const [id, entry] of sessionUploads) {
      if (nowMs - (entry.usedAt || 0) >= MAX_SESSION_UPLOAD_AGE_MS) {
        sessionUploads.delete(id);
        sessionUploadBytes = Math.max(0, sessionUploadBytes - (entry.size || 0));
        blobs.remove(id);
      }
    }
  }

  function rememberUpload(file) {
    const nowMs = Date.now();
    evictExpiredUploads(nowMs);
    file.usedAt = nowMs;
    sessionUploads.set(file.file_uuid, file);
    sessionUploadBytes += file.size || 0;
    while (sessionUploads.size > MAX_SESSION_UPLOADS || (sessionUploadBytes > MAX_SESSION_UPLOAD_TOTAL_BYTES && sessionUploads.size > 1)) {
      const oldestKey = sessionUploads.keys().next().value;
      if (!oldestKey) break;
      const oldest = sessionUploads.get(oldestKey);
      sessionUploads.delete(oldestKey);
      sessionUploadBytes = Math.max(0, sessionUploadBytes - (oldest?.size || 0));
      blobs.remove(oldestKey);
    }
  }

  function forgetConversation(convUuid) {
    if (!convUuid) return;
    for (const [id, entry] of sessionUploads) {
      if (entry.conversation_uuid === convUuid) {
        sessionUploads.delete(id);
        sessionUploadBytes = Math.max(0, sessionUploadBytes - (entry.size || 0));
        blobs.remove(id);
      }
    }
  }

  function findStoredFile(fileUuid) {
    evictExpiredUploads();
    const uploaded = sessionUploads.get(fileUuid);
    if (uploaded) {
      uploaded.usedAt = Date.now();
      return uploaded;
    }
    for (const project of projects.values()) {
      const file = project.files.find((entry) => entry.file_uuid === fileUuid);
      if (file) return file;
      const doc = project.docs.find((entry) => entry.uuid === fileUuid);
      if (doc) {
        return {
          file_uuid: doc.uuid,
          file_name: doc.file_name,
          file_kind: "document",
          mime: "text/plain; charset=utf-8",
          size: doc.content_length,
          created_at: doc.created_at,
          isTextDoc: true,
        };
      }
    }
    return null;
  }

  function docRecord(doc, { content = false } = {}) {
    return {
      uuid: doc.uuid,
      file_name: doc.file_name,
      content_length: doc.content_length,
      estimated_token_count: Math.ceil(doc.content_length / 4),
      created_at: doc.created_at,
      ...(content ? { content: blobs.get(doc.uuid)?.toString("utf8") ?? "" } : {}),
    };
  }

  function fileRecord(org, file) {
    const base = `/api/${org}/files/${file.file_uuid}`;
    const record = {
      file_uuid: file.file_uuid,
      uuid: file.file_uuid,
      file_name: file.file_name,
      file_kind: file.file_kind,
      created_at: file.created_at,
      size_bytes: file.size,
      success: true,
    };
    if (file.file_kind === "image") {
      const asset = (variant) => ({
        url: `${base}/${variant}`, file_variant: variant, primary_color: "ffffff",
        image_width: file.width ?? 0, image_height: file.height ?? 0,
      });
      return {
        ...record, thumbnail_url: `${base}/thumbnail`, preview_url: `${base}/preview`,
        thumbnail_asset: asset("thumbnail"), preview_asset: asset("preview"),
      };
    }
    return {
      ...record,
      document_asset: { url: `${base}/document`, file_variant: "document", page_count: file.page_count ?? 1 },
    };
  }

  function projectRecord(project) {
    return {
      uuid: project.uuid,
      name: project.name,
      description: project.description,
      prompt_template: project.prompt_template,
      is_private: project.is_private,
      is_starred: project.is_starred,
      is_starter_project: false,
      is_harmony_project: false,
      type: project.type ?? null,
      subtype: project.subtype ?? null,
      creator: creator(),
      created_at: project.created_at,
      updated_at: project.updated_at,
      archived_at: project.archived_at,
      archiver: project.archived_at ? creator() : null,
      settings: project.settings,
      permissions: PERMISSIONS,
      has_sync_sources: false,
      memory_general_enabled: project.memory_general_enabled ?? true,
      docs_count: project.docs.length,
      files_count: project.files.length,
    };
  }

  const lastActivity = (project) => conversations()
    .filter((conv) => conv.project_uuid === project.uuid)
    .reduce((latest, conv) => (conv.updated_at > latest ? conv.updated_at : latest), project.updated_at);

  /** 按列表接口的查询参数筛选、排序、分页。 */
  function listed(params) {
    let rows = [...projects.values()];
    const uuids = params.getAll("uuids");
    if (uuids.length) rows = rows.filter((project) => uuids.includes(project.uuid));
    const archived = params.get("is_archived");
    if (archived === "true") rows = rows.filter((project) => project.archived_at);
    else if (!uuids.length) rows = rows.filter((project) => !project.archived_at);
    if (params.get("starred") === "true") rows = rows.filter((project) => project.is_starred);
    if (params.get("starred") === "false") rows = rows.filter((project) => !project.is_starred);
    const type = params.get("type");
    if (type) rows = rows.filter((project) => (project.type ?? "") === type);
    // 只有自己一个人：「别人分享给我」「组织共享」这些都是空的。
    const filter = params.get("filter") ?? params.get("creator_filter");
    if (filter && /shared_with_me|not_creator|shared_with_org/.test(filter)) rows = [];
    const query = (params.get("searchQuery") ?? params.get("search") ?? "").trim().toLowerCase();
    if (query) rows = rows.filter((project) => `${project.name}\n${project.description}`.toLowerCase().includes(query));
    const order = params.get("order_by") ?? "latest_activity";
    const key = order === "created_at" ? (project) => project.created_at
      : order === "name" ? null : lastActivity;
    rows.sort(key ? (a, b) => key(b).localeCompare(key(a)) : (a, b) => a.name.localeCompare(b.name));
    const total = rows.length;
    const offset = Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0);
    const limit = Math.min(1000, Math.max(1, Number.parseInt(params.get("limit") ?? "1000", 10) || 1000));
    const page = rows.slice(offset, offset + limit).map(projectRecord);
    return { page, total, offset, limit, has_more: offset + limit < total };
  }

  // 和 validProject 的上限一致：超了的话下次启动整份状态会被当成损坏。
  function update(project, body) {
    if (typeof body.name === "string" && body.name.trim()) project.name = body.name.trim().slice(0, 1024);
    if (typeof body.description === "string") project.description = body.description.slice(0, 65536);
    if (typeof body.prompt_template === "string") project.prompt_template = body.prompt_template.slice(0, 1024 * 1024);
    for (const key of ["is_private", "is_starred", "memory_general_enabled"]) {
      if (typeof body[key] === "boolean") project[key] = body[key];
    }
    if (typeof body.is_archived === "boolean") project.archived_at = body.is_archived ? now() : null;
    if (body.archived_at === null) project.archived_at = null;
    if (isRecord(body.settings)) project.settings = { ...project.settings, ...body.settings };
    project.updated_at = now();
  }

  function addDoc(project, fileName, content) {
    const doc = {
      uuid: crypto.randomUUID(),
      file_name: String(fileName || "untitled.txt").slice(0, 1024),
      content_length: content.length,
      created_at: now(),
    };
    blobs.put(doc.uuid, Buffer.from(content, "utf8"));
    project.docs.unshift(doc);
    project.updated_at = now();
    return doc;
  }

  function knowledgeBytes(project) {
    return project.docs.reduce((sum, doc) => sum + doc.content_length, 0) +
      project.files.reduce((sum, file) => sum + file.size, 0);
  }

  function removeKnowledge(project, ids) {
    const gone = new Set(ids);
    for (const doc of project.docs) if (gone.has(doc.uuid)) blobs.remove(doc.uuid);
    for (const file of project.files) if (gone.has(file.file_uuid)) blobs.remove(file.file_uuid);
    project.docs = project.docs.filter((doc) => !gone.has(doc.uuid));
    project.files = project.files.filter((file) => !gone.has(file.file_uuid));
    project.updated_at = now();
  }

  function deleteProject(project) {
    removeKnowledge(project, [...project.docs.map((doc) => doc.uuid), ...project.files.map((file) => file.file_uuid)]);
    for (const conv of conversations()) {
      if (conv.project_uuid === project.uuid) {
        forgetConversation(conv.uuid);
        removeConversation(conv.uuid);
      }
    }
    projects.delete(project.uuid);
  }

  const notFound = (res) => json(res, {
    type: "error", error: { type: "not_found_error", message: "Project not found", details: { error_code: "project_not_found" } },
  }, 404);

  const idsFrom = (body) => [body.doc_uuids, body.file_uuids, body.uuids, body.document_uuids]
    .find(Array.isArray)?.filter((id) => typeof id === "string") ?? [];

  /** 读上传的文件，超过上限就回 413。 */
  function readUpload(req, res, done) {
    const chunks = [];
    let size = 0;
    let refused = false;
    req.on("data", (chunk) => {
      if (refused) return;
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES + 64 * 1024) {
        refused = true;
        json(res, { type: "error", error: { type: "invalid_request_error", message: "File too large", details: { error_code: "file_too_large" } } }, 413);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (refused) return;
      const file = multipartFile(req.headers["content-type"], Buffer.concat(chunks));
      if (!file) return json(res, { type: "error", error: { type: "invalid_request_error", message: "No file in the upload" } }, 400);
      done(file);
    });
  }

  const unsupported = (res) => json(res, {
    type: "error",
    error: { type: "invalid_request_error", message: "Could not extract text from this file", details: { error_code: "extraction_failed" } },
  }, 422);

  /** 处理了返回 true。`p` 是去掉末尾斜杠的路径。 */
  function handle(req, res, url, p) {
    const method = req.method;
    const orgRoute = /^\/api\/organizations\/([^/]+)\/(.+)$/.exec(p);
    const fileRoute = /^\/api\/(?:organizations\/)?([^/]+)\/files\/([0-9a-f-]{36})\/(preview|thumbnail|document|contents)$/.exec(p);
    const sessionUploadRoute = /^\/api\/(?:organizations\/)?([^/]+)\/upload$/.exec(p);
    const coworkAttachmentRoute = /^\/api\/organizations\/([^/]+)\/cowork\/attachments$/.exec(p);
    const wiggleUploadRoute = /^\/api\/organizations\/([^/]+)\/conversations\/([0-9a-f-]{36})\/wiggle\/upload-file$/.exec(p);

    // 远程文件系统 / 按磁盘路径下载与删除接口在本地模式下明确返回 501，不落入 200 {} 兜底。
    if (/^\/api\/organizations\/[^/]+\/(?:(?:conversations\/[^/]+\/)?files\/prepare-upload|conversations\/[^/]+\/wiggle\/(?:download-files?|delete-file))$/.test(p)) {
      json(res, {
        type: "error",
        error: { type: "invalid_request_error", message: "本地模式不支持远程文件系统或按路径访问文件。" },
      }, 501);
      return true;
    }

    // Chat / Cowork / Wiggle 会话级文件上传（图片、PDF、Office/文本文件）。
    if ((sessionUploadRoute || coworkAttachmentRoute || wiggleUploadRoute) && method === "POST") {
      if (!isAllowedUploadOrigin(req)) {
        json(res, { type: "error", error: { type: "invalid_request_error", message: "Forbidden upload origin" } }, 403);
        return true;
      }
      if (url.searchParams.has("path")) {
        json(res, { type: "error", error: { type: "invalid_request_error", message: "Path-based uploads are not supported" } }, 400);
        return true;
      }
      const org = (sessionUploadRoute || coworkAttachmentRoute || wiggleUploadRoute)[1];
      const queryConv = url.searchParams.get("chat_conversation_uuid");
      const convUuid = wiggleUploadRoute?.[2] || (isUuid(queryConv) ? queryConv : null);
      readUpload(req, res, (upload) => {
        if (!upload.data.length) {
          return json(res, { type: "error", error: { type: "invalid_request_error", message: "Uploaded file is empty" } }, 400);
        }
        const cleanedBase = path.posix.basename(upload.filename.replace(/\\/g, "/").replace(/[\x00-\x1f\x7f]/g, "")).slice(0, 255);
        const safeName = (!cleanedBase || cleanedBase === "." || cleanedBase === "..") ? "file" : cleanedBase;
        const wiggleExtra = wiggleUploadRoute ? { path: `/mnt/user-data/uploads/${safeName}` } : {};
        const kind = uploadKind(upload.data);
        const fileUuid = crypto.randomUUID();
        if (kind) {
          const file = {
            file_uuid: fileUuid,
            file_name: safeName,
            file_kind: kind.kind,
            mime: kind.mime,
            size: upload.data.length,
            created_at: now(),
            conversation_uuid: convUuid,
            cowork: Boolean(coworkAttachmentRoute || wiggleUploadRoute),
            ...(kind.kind === "image" ? imageSize(upload.data) ?? {} : { page_count: pdfPages(upload.data) }),
          };
          blobs.put(fileUuid, upload.data);
          rememberUpload(file);
          return json(res, { ...fileRecord(org, file), ...wiggleExtra });
        }
        const extracted = extractText(safeName, upload.data);
        const file = {
          file_uuid: fileUuid,
          file_name: safeName,
          file_kind: "document",
          mime: upload.type || (extracted !== null ? "text/plain; charset=utf-8" : "application/octet-stream"),
          size: upload.data.length,
          created_at: now(),
          conversation_uuid: convUuid,
          cowork: Boolean(coworkAttachmentRoute || wiggleUploadRoute),
          ...(extracted !== null ? { extracted_content: extracted.slice(0, MAX_DOC_CHARS) } : {}),
        };
        blobs.put(fileUuid, upload.data);
        rememberUpload(file);
        json(res, {
          ...fileRecord(org, file),
          ...wiggleExtra,
          ...(file.extracted_content !== undefined ? { extracted_content: file.extracted_content } : {}),
        });
      });
      return true;
    }

    // 项目文件与会话上传文件的内容（缩略图、预览、Cowork / ProjectSync 的 /contents 原始字节下载）。
    if (fileRoute && method === "GET") {
      if (!isAllowedUploadOrigin(req)) {
        json(res, { type: "error", error: { type: "invalid_request_error", message: "Forbidden file origin" } }, 403);
        return true;
      }
      if (url.searchParams.has("path")) {
        json(res, { type: "error", error: { type: "invalid_request_error", message: "Invalid file query" } }, 400);
        return true;
      }
      const file = findStoredFile(fileRoute[2]);
      if (file) {
        const requestedConv = url.searchParams.get("chat_conversation_uuid");
        if (requestedConv && file.conversation_uuid && requestedConv !== file.conversation_uuid) {
          notFound(res);
          return true;
        }
        const data = blobs.get(file.file_uuid);
        if (data) {
          const headers = {
            "content-type": file.mime || "application/octet-stream",
            "content-length": data.length,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
          };
          if (fileRoute[3] === "contents") {
            headers["x-served-file-size"] = String(data.length);
          }
          res.writeHead(200, headers);
          res.end(data);
          return true;
        }
      }
      notFound(res);
      return true;
    }
    if (!orgRoute) return false;
    const [, org, route] = orgRoute;

    if (method === "POST" && route === "convert_document") {
      readUpload(req, res, (file) => {
        const text = extractText(file.filename, file.data);
        if (!text) return unsupported(res);
        json(res, { file_name: file.filename, file_size: file.data.length, file_type: file.type, extracted_content: text.slice(0, MAX_DOC_CHARS) });
      });
      return true;
    }

    // 把会话移进 / 移出项目（新路径 chat_conversations/move_many 与旧路径 projects/move_conversations 共用）。
    if (method === "POST" && (route === "chat_conversations/move_many" || route === "projects/move_conversations")) {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        const target = typeof body.project_uuid === "string" && body.project_uuid ? body.project_uuid : null;
        const targetProject = target !== null ? resolveProjectByKey(projects, target) : null;
        if (target !== null && !targetProject) return notFound(res);
        const resolvedTarget = targetProject ? targetProject.uuid : null;
        const ids = new Set(Array.isArray(body.conversation_uuids) ? body.conversation_uuids : []);
        const moved = [];
        for (const conv of conversations()) {
          if (!ids.has(conv.uuid)) continue;
          conv.project_uuid = resolvedTarget;
          moved.push(conv.uuid);
        }
        changed();
        json(res, { moved, failed: [...ids].filter((id) => !moved.includes(id)).map((uuid) => ({ uuid, reason: "not_found" })) });
      });
      return true;
    }

    if (route === "projects/request_haystack" && method === "POST") {
      return readBody(req, () => json(res, {})), true;
    }

    if (route === "projects/count" && method === "GET") {
      json(res, { count: [...projects.values()].filter((project) => !project.archived_at).length });
      return true;
    }
    if (route === "projects" || route === "projects_v2") {
      if (method === "POST" && route === "projects") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
          }
          const at = now();
          const project = {
            uuid: crypto.randomUUID(),
            name,
            description: "",
            prompt_template: "",
            is_private: body.is_private !== false,
            is_starred: body.is_starred === true,
            type: typeof body.type === "string" ? body.type.slice(0, 64) : null,
            subtype: typeof body.subtype === "string" ? body.subtype.slice(0, 64) : null,
            created_at: at,
            updated_at: at,
            archived_at: null,
            settings: {},
            docs: [],
            files: [],
          };
          update(project, { description: body.description, prompt_template: body.prompt_template });
          projects.set(project.uuid, project);
          changed();
          json(res, projectRecord(project), 201);
        });
        return true;
      }
      if (method !== "GET") return false;
      const list = listed(url.searchParams);
      if (route === "projects_v2") {
        json(res, {
          data: list.page,
          pagination: { has_more: list.has_more, limit: list.limit, offset: list.offset, total: list.total },
          has_archived: [...projects.values()].some((project) => project.archived_at),
        });
      } else if (url.searchParams.get("with_own_projects") === "true") {
        json(res, { starred: list.page.filter((project) => project.is_starred), own: list.page });
      } else {
        json(res, list.page);
      }
      return true;
    }

    const match = /^projects\/([^/]+)(?:\/(.+))?$/.exec(route);
    if (!match) return false;
    const project = resolveProjectByKey(projects, match[1]);
    const sub = match[2] ?? "";
    if (!project) {
      // 不认识的项目：列表类回空页，别的回 404。
      if (method === "GET" && /^conversations(_v2)?$/.test(sub)) {
        json(res, sub === "conversations" ? [] : { data: [], pagination: { has_more: false, limit: 30, offset: 0, total: 0 } });
      } else {
        notFound(res);
      }
      return true;
    }

    if (sub === "") {
      if (method === "GET") return json(res, projectRecord(project)), true;
      if (method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          update(project, decodeJsonBody(req, raw));
          changed();
          json(res, projectRecord(project));
        });
        return true;
      }
      if (method === "DELETE") {
        deleteProject(project);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      return false;
    }

    if (sub === "conversations" || sub === "conversations_v2") {
      const rows = conversations()
        .filter((conv) => conv.project_uuid === project.uuid)
        .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
        .map(conversationRecord);
      if (sub === "conversations") return json(res, rows), true;
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
      const limit = Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "30", 10) || 30);
      json(res, {
        data: rows.slice(offset, offset + limit),
        pagination: { has_more: offset + limit < rows.length, limit, offset, total: rows.length },
      });
      return true;
    }

    if (sub === "docs") {
      if (method === "GET") {
        const compact = url.searchParams.get("compact") === "true";
        return json(res, project.docs.map((doc) => docRecord(doc, { content: !compact }))), true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (typeof body.content !== "string" || body.content.length > MAX_DOC_CHARS) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Document content is required" } }, 400);
          }
          if (project.docs.length >= 5000 || knowledgeBytes(project) + body.content.length > MAX_KNOWLEDGE_BYTES) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project knowledge limit reached" } }, 413);
          }
          const doc = addDoc(project, body.file_name, body.content);
          changed();
          json(res, docRecord(doc, { content: true }), 201);
        });
        return true;
      }
      return false;
    }
    if ((sub === "docs/delete_many" || sub === "files/delete_many") && method === "POST") {
      readBody(req, (raw) => {
        const ids = idsFrom(decodeJsonBody(req, raw));
        removeKnowledge(project, ids);
        changed();
        json(res, { deleted: ids, failed: [] });
      });
      return true;
    }
    const docMatch = /^docs\/([0-9a-f-]{36})$/.exec(sub);
    if (docMatch) {
      const doc = project.docs.find((entry) => entry.uuid === docMatch[1]);
      if (!doc) return notFound(res), true;
      if (method === "GET") return json(res, docRecord(doc, { content: true })), true;
      if (method === "DELETE") {
        removeKnowledge(project, [doc.uuid]);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      if (method === "PUT" || method === "PATCH") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          if (typeof body.file_name === "string" && body.file_name.trim()) doc.file_name = body.file_name.trim().slice(0, 1024);
          if (typeof body.content === "string" && body.content.length <= MAX_DOC_CHARS) {
            const nextSize = knowledgeBytes(project) - doc.content_length + body.content.length;
            if (nextSize > MAX_KNOWLEDGE_BYTES) {
              return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project knowledge limit reached" } }, 413);
            }
            blobs.put(doc.uuid, Buffer.from(body.content, "utf8"));
            doc.content_length = body.content.length;
          }
          project.updated_at = now();
          changed();
          json(res, docRecord(doc, { content: true }));
        });
        return true;
      }
      return false;
    }

    if (sub === "files" && method === "GET") return json(res, project.files.map((file) => fileRecord(org, file))), true;
    const fileMatch = /^files\/([0-9a-f-]{36})$/.exec(sub);
    if (fileMatch) {
      const file = project.files.find((entry) => entry.file_uuid === fileMatch[1]);
      if (!file) return notFound(res), true;
      if (method === "GET") return json(res, fileRecord(org, file)), true;
      if (method === "DELETE") {
        removeKnowledge(project, [file.file_uuid]);
        changed();
        res.writeHead(204, { "content-length": 0 });
        res.end();
        return true;
      }
      return false;
    }
    if (sub === "upload" && method === "POST") {
      readUpload(req, res, (upload) => {
        // 客户端只把图片和 PDF 传到这里：Office 文档走 convert_document，纯文本自己读了按文档提交。
        const kind = uploadKind(upload.data);
        if (!kind) {
          return json(res, {
            type: "error", error: { type: "invalid_request_error", message: "Only images and PDF files can be uploaded", details: { error_code: "invalid_file_type" } },
          }, 400);
        }
        if (project.files.length >= 5000 || knowledgeBytes(project) + upload.data.length > MAX_KNOWLEDGE_BYTES) {
          return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project knowledge limit reached" } }, 413);
        }
        const file = {
          file_uuid: crypto.randomUUID(),
          file_name: upload.filename.slice(0, 1024),
          file_kind: kind.kind,
          mime: kind.mime,
          size: upload.data.length,
          created_at: now(),
          ...(kind.kind === "image" ? imageSize(upload.data) ?? {} : { page_count: pdfPages(upload.data) }),
        };
        blobs.put(file.file_uuid, upload.data);
        project.files.unshift(file);
        project.updated_at = now();
        changed();
        json(res, fileRecord(org, file));
      });
      return true;
    }

    if (method === "GET" && (sub === "syncs" || sub === "sync")) return json(res, []), true;
    if (method === "POST" && sub === "sync") return json(res, { type: "error", error: { type: "invalid_request_error", message: "本地模式不支持同步来源" } }, 400), true;
    if (method === "GET" && sub === "kb/stats") {
      const size = project.docs.reduce((sum, doc) => sum + doc.content_length, 0);
      return json(res, { knowledge_size: size, use_project_knowledge_search: false }), true;
    }
    if (sub === "settings") {
      if (method === "GET") return json(res, project.settings), true;
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        if (isRecord(body)) project.settings = { ...project.settings, ...body };
        project.updated_at = now();
        changed();
        json(res, project.settings);
      });
      return true;
    }
    // 只有自己一个人：成员就是自己，权限全开。
    if (method === "GET" && sub === "accounts") {
      return json(res, [{ account: creator(), role: "owner", created_at: project.created_at }]), true;
    }
    if (method === "GET" && sub === "permissions") return json(res, { permissions: PERMISSIONS }), true;
    if (method === "GET" && sub === "roles") {
      return json(res, { account_assignments: [], group_assignments: [], org_role_assignments: {}, org_assignment: null }), true;
    }
    if (method === "GET" && sub === "activity_v2") {
      return json(res, { data: [], pagination: { has_more: false, limit: 30, offset: 0, total: 0 } }), true;
    }
    if (method === "POST" && sub === "report") return readBody(req, () => json(res, { ok: true })), true;
    return false;
  }

  /** Code 面板 6.x 的 channel 行形状（与本地 project 存储共用同一份实体）。 */
  function channelView(project) {
    return {
      id: project.uuid,
      channel_id: project.uuid,
      name: project.name,
      visibility: project.is_private ? "private" : "public",
      is_private: project.is_private !== false,
      topic: project.description || "",
      icon: project.settings?.channel_icon ?? null,
      color: project.settings?.channel_color ?? null,
      archived: Boolean(project.archived_at),
      is_archived: Boolean(project.archived_at),
      created_at: project.created_at,
      updated_at: project.updated_at,
      creator: creator(),
      created_by_account_id: account.uuid,
      caller_relations: ["owner"],
      caller_through_group: false,
      // 侧栏与详情页通过 members 判断当前账号是否已加入该 channel。
      members: [{ account_id: account.uuid, role: "owner", through_group: false }],
      members_truncated: false,
      member_count: 1,
      group_count: 0,
      context_sources: [],
      unavailable_actions: [],
      space_id: null,
      has_unread: false,
      unread_count: 0,
    };
  }

  /**
   * Code 面板（6.x）的 Projects 接口 `/v1/code/channels*`。
   * 与 Chat Projects 共用同一份 `projects` 存储和 `deleteProject` 清理逻辑，
   * 不会出现双份存储或删项目残留知识文件 / 悬空会话引用的问题。
   */
  function handleChannels(req, res, url, p) {
    const match = /^\/v1\/code\/channels(?:\/([^/]+))?(\/.*)?$/.exec(p);
    if (!match) return false;
    const method = req.method;
    let id = null;
    if (match[1]) {
      try {
        id = decodeURIComponent(match[1]);
      } catch {
        return notFound(res), true;
      }
    }
    const sub = match[2] || "";

    if (!id) {
      if (method === "GET") {
        const includeArchived = url.searchParams.get("include_archived") === "true";
        const rows = [...projects.values()]
          .filter((project) => includeArchived || !project.archived_at)
          .sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)))
          .map(channelView);
        json(res, { channels: rows, data: rows, items: rows, has_more: false, next_cursor: null });
        return true;
      }
      if (method === "POST") {
        readBody(req, (raw) => {
          const body = decodeJsonBody(req, raw);
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
          }
          const at = now();
          const settings = {};
          if (typeof body.icon === "string" && body.icon.length <= 64) settings.channel_icon = body.icon;
          if (typeof body.color === "string" && body.color.length <= 64) settings.channel_color = body.color;
          const project = {
            uuid: crypto.randomUUID(),
            name,
            description: "",
            prompt_template: "",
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
          update(project, { description: typeof body.topic === "string" ? body.topic : body.description });
          projects.set(project.uuid, project);
          changed();
          json(res, { channel: channelView(project) }, 201);
        });
        return true;
      }
      return false;
    }

    const project = projects.get(id);
    if (sub === "/config") return json(res, { channel_id: id, default_environment_id: null }), true;
    if (sub === "/remote-control-preapproval") return json(res, { folders: [], paths: [] }), true;
    if (sub === "/threads" || sub === "/timeline") {
      return json(res, { data: [], items: [], threads: [], has_more: false, next_cursor: null }), true;
    }
    if (!project) return notFound(res), true;

    if (sub === "/archive" || sub === "/unarchive") {
      if (method === "POST") {
        readBody(req, () => {
          project.archived_at = sub === "/archive" ? now() : null;
          if (sub === "/archive") project.is_starred = false;
          project.updated_at = now();
          changed();
          json(res, { channel: channelView(project) });
        });
        return true;
      }
      return false;
    }
    if (sub) return false;

    if (method === "GET") {
      const view = channelView(project);
      return json(res, { ...view, channel: view }), true;
    }
    if (method === "PATCH" || method === "PUT") {
      readBody(req, (raw) => {
        const body = decodeJsonBody(req, raw);
        if (body.name !== undefined) {
          const name = typeof body.name === "string" ? body.name.trim().slice(0, 1024) : "";
          if (!name) {
            return json(res, { type: "error", error: { type: "invalid_request_error", message: "Project name is required" } }, 400);
          }
          project.name = name;
        }
        const description = typeof body.topic === "string" ? body.topic : body.description;
        const patch = {
          ...(typeof description === "string" ? { description } : {}),
          ...(body.visibility !== undefined ? { is_private: body.visibility !== "public" } : {}),
        };
        if (body.icon !== undefined) {
          project.settings = { ...project.settings, channel_icon: typeof body.icon === "string" ? body.icon.slice(0, 64) : null };
        }
        if (body.color !== undefined) {
          project.settings = { ...project.settings, channel_color: typeof body.color === "string" ? body.color.slice(0, 64) : null };
        }
        update(project, patch);
        changed();
        json(res, { channel: channelView(project) });
      });
      return true;
    }
    if (method === "DELETE") {
      deleteProject(project);
      changed();
      res.writeHead(204, { "content-length": 0 });
      res.end();
      return true;
    }
    return false;
  }

  /**
   * 一个项目要带给模型的上下文：{ system, blocks }。项目不存在、什么都没有时返回 null。
   * 文本知识按添加顺序（最早的在前）拼成 documents，指令放在最后。
   */
  function context(projectUuid) {
    const project = projectUuid ? resolveProjectByKey(projects, projectUuid) : null;
    if (!project) return null;
    const parts = [];
    const docs = [...project.docs].reverse()
      .map((doc) => ({ doc, content: blobs.get(doc.uuid)?.toString("utf8") }))
      .filter((entry) => entry.content);
    if (docs.length) {
      parts.push(
        "The user has added the following documents to the project knowledge. Use them when they are relevant.",
        `<documents>\n${docs.map(({ doc, content }, index) =>
          `<document index="${index + 1}">\n<source>${escapeXml(doc.file_name)}</source>\n<document_content>\n${content}\n</document_content>\n</document>`).join("\n")}\n</documents>`,
      );
    }
    if (project.prompt_template.trim()) {
      parts.push(`The user has set the following instructions for this project. Follow them.\n<project_instructions>\n${project.prompt_template.trim()}\n</project_instructions>`);
    }
    const blocks = [];
    for (const file of [...project.files].reverse()) {
      const data = blobs.get(file.file_uuid);
      if (!data) continue;
      const source = { type: "base64", media_type: file.mime, data: data.toString("base64") };
      blocks.push(file.file_kind === "image"
        ? { type: "image", source }
        : { type: "document", source, title: file.file_name });
    }
    if (!parts.length && !blocks.length) return null;
    return { system: parts.length ? `Project: ${project.name}\n\n${parts.join("\n\n")}` : "", blocks };
  }

  function cleanAttachmentName(rawName, fallback = "attachment.txt") {
    const cleaned = path.posix.basename(String(rawName || "").replace(/\\/g, "/").replace(/[\x00-\x1f\x7f]/g, "")).slice(0, 255);
    return (!cleaned || cleaned === "." || cleaned === "..") ? fallback : cleaned;
  }

  function isSuspiciousRefPath(obj) {
    if (!obj || typeof obj !== "object") return false;
    if (obj.file_path || obj.url) return true;
    if (obj.path !== undefined) {
      return typeof obj.path !== "string" || !obj.path.startsWith("/mnt/user-data/uploads/");
    }
    return false;
  }

  function collectAttachments(fileRefs, inlineAttachments = [], convUuid = null, { bindConversation = false } = {}) {
    const fileUuids = [];
    const inline = [];
    const seen = new Set();
    const acceptUuidRef = (ref) => {
      if (fileUuids.length >= 20 || isSuspiciousRefPath(ref)) return;
      const uuid = typeof ref === "string"
        ? ref
        : (typeof ref?.file_uuid === "string" ? ref.file_uuid : (typeof ref?.uuid === "string" ? ref.uuid : ""));
      if (!isUuid(uuid) || seen.has(uuid)) return;
      const file = findStoredFile(uuid);
      if (!file) return;
      if (convUuid && file.conversation_uuid && file.conversation_uuid !== convUuid) return;
      if (bindConversation && convUuid && sessionUploads.has(file.file_uuid) && !file.conversation_uuid) {
        file.conversation_uuid = convUuid;
      }
      seen.add(uuid);
      fileUuids.push(file.file_uuid);
    };
    if (Array.isArray(fileRefs)) {
      for (const ref of fileRefs.slice(0, 20)) acceptUuidRef(ref);
    }
    if (Array.isArray(inlineAttachments)) {
      for (const item of inlineAttachments.slice(0, 20)) {
        if (!item || typeof item !== "object") continue;
        if (item.file_uuid || item.uuid) {
          acceptUuidRef(item);
        } else if (inline.length < 20 && !item.path && !item.file_path && !item.url &&
            typeof item.extracted_content === "string" && item.extracted_content && !item.extracted_content.includes("\0")) {
          const extracted = item.extracted_content.slice(0, MAX_DOC_CHARS);
          inline.push({
            file_name: cleanAttachmentName(item.file_name, "attachment.txt"),
            file_size: Buffer.byteLength(extracted, "utf8"),
            file_type: typeof item.file_type === "string" && item.file_type.length <= 128 ? item.file_type : "text/plain",
            extracted_content: extracted,
          });
        }
      }
    }
    return { fileUuids, inline };
  }

  function blocksFromCollected({ fileUuids, inline }, convUuid = null, budget = null) {
    const blocks = [];
    const canConsume = (byteLen) => {
      if (!budget) return true;
      if (budget.bytes > 0 && budget.bytes + byteLen > budget.limit) return false;
      budget.bytes += byteLen;
      return true;
    };
    for (const uuid of fileUuids) {
      const file = findStoredFile(uuid);
      if (!file) continue;
      if (convUuid && file.conversation_uuid && file.conversation_uuid !== convUuid) continue;
      if (file.file_kind === "image" || file.mime === "application/pdf") {
        const data = blobs.get(file.file_uuid);
        if (!data || !canConsume(data.length)) continue;
        const source = { type: "base64", media_type: file.mime, data: data.toString("base64") };
        blocks.push(file.file_kind === "image"
          ? { type: "image", source }
          : { type: "document", source, title: file.file_name });
      } else {
        const text = typeof file.extracted_content === "string"
          ? file.extracted_content
          : (file.isTextDoc ? blobs.get(file.file_uuid)?.toString("utf8") : null);
        if (text && canConsume(Buffer.byteLength(text, "utf8"))) {
          blocks.push({
            type: "text",
            text: `<attachment name="${escapeXml(file.file_name)}">\n${text}\n</attachment>`,
          });
        }
      }
    }
    for (const item of inline) {
      if (!canConsume(item.file_size)) continue;
      blocks.push({
        type: "text",
        text: `<attachment name="${escapeXml(item.file_name)}">\n${item.extracted_content}\n</attachment>`,
      });
    }
    return blocks;
  }

  /** 将 REST /completion 首轮附件关联到内存消息对象，供多轮追问与重开会话读取（不落盘）。 */
  function rememberMessageAttachments(message, fileRefs, inlineAttachments = [], convUuid = null) {
    if (!message || typeof message !== "object" || messageAttachments.has(message)) return;
    const collected = collectAttachments(fileRefs, inlineAttachments, convUuid, { bindConversation: true });
    if (collected.fileUuids.length || collected.inline.length) {
      messageAttachments.set(message, collected);
    }
  }

  /** 为已记录的消息生成 Anthropic 多模态内容块（可选跨轮共享字节预算）。 */
  function blocksForMessage(message, convUuid = null, budget = null) {
    const entry = message && typeof message === "object" ? messageAttachments.get(message) : null;
    if (!entry) return [];
    return blocksFromCollected(entry, convUuid, budget);
  }

  /** 为 GET /chat_conversations/:id 展开标准文件与内联附件元数据，确保前端渲染缩略图且无裸字符串崩溃风险。 */
  function describeMessageAttachments(message, orgUuid, convUuid = null) {
    const entry = message && typeof message === "object" ? messageAttachments.get(message) : null;
    if (!entry) return null;
    const records = [];
    for (const uuid of entry.fileUuids) {
      const file = findStoredFile(uuid);
      if (!file) continue;
      if (convUuid && file.conversation_uuid && file.conversation_uuid !== convUuid) continue;
      records.push(fileRecord(orgUuid, file));
    }
    return {
      files: records,
      files_v2: records,
      attachments: entry.inline.map((item) => ({ ...item })),
    };
  }

  /** 将 REST /completion 携带的 file_uuid 与内联文本 attachments 转为 Anthropic 多模态内容块。 */
  function blocksForFiles(fileRefs, inlineAttachments = [], convUuid = null, budget = null) {
    return blocksFromCollected(collectAttachments(fileRefs, inlineAttachments, convUuid), convUuid, budget);
  }

  /** 供本地 Code Projects 读取通过 `/api/:org/upload?store_as_is=true` 暂存的输入框附件字节。 */
  function readSessionUpload(fileUuid) {
    if (typeof fileUuid !== "string" || !fileUuid.trim()) return null;
    const file = findStoredFile(fileUuid.trim());
    if (!file) return null;
    const data = blobs.get(file.file_uuid);
    if (!data && typeof file.extracted_content !== "string") return null;
    return {
      fileUuid: file.file_uuid,
      filename: file.file_name || "attachment",
      mimeType: file.mime || "application/octet-stream",
      data: data || Buffer.from(file.extracted_content, "utf8"),
      text: typeof file.extracted_content === "string" ? file.extracted_content : null,
    };
  }

  return {
    handle,
    handleChannels,
    context,
    blocksForFiles,
    rememberMessageAttachments,
    blocksForMessage,
    describeMessageAttachments,
    readSessionUpload,
    createAttachmentBudget: () => ({ bytes: 0, limit: MAX_REQUEST_ATTACHMENT_BYTES }),
    forgetConversation,
    has: (uuid) => Boolean(resolveProjectByKey(projects, uuid)),
    resolve: (id) => resolveProjectByKey(projects, id),
    remove: deleteProject,
  };
}
