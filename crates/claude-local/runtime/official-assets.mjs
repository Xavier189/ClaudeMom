import fs from "node:fs";
import path from "node:path";

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_RESOURCE_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_ENTRIES = 100_000;
const PUBLIC_ROOTS = ["assets/", "audio/", "i18n/", "images/", "monaco-workers/"];
const PUBLIC_FILES = new Set([
  "client-shell-v1.html",
  "favicon-internal.ico",
  "favicon-staging.ico",
  "favicon.ico",
  "frame-connect.html",
  "frame-manage.html",
  "frame-shell.html",
  "index.html",
  "robots.txt",
  "scc.json",
  "third-party-notices.txt",
]);
const CONTENT_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".m4a", "audio/mp4"],
  [".md", "text/markdown; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".ogg", "audio/ogg"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".wav", "audio/wav"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

function readExactly(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, length - read, position + read);
    if (count === 0) throw new Error("Unexpected end of Claude Desktop ASAR");
    read += count;
  }
  return buffer;
}

function readAsar(resourcesDir) {
  const realResources = fs.realpathSync(resourcesDir);
  if (!fs.statSync(realResources).isDirectory()) throw new Error("Claude Desktop resources path is not a directory");
  const archivePath = path.join(realResources, "ion-dist.asar");
  const metadata = fs.lstatSync(archivePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 24 || metadata.size > MAX_ARCHIVE_BYTES) {
    throw new Error("Claude Desktop ion-dist.asar is not a supported regular file");
  }

  const fd = fs.openSync(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== metadata.size) throw new Error("Claude Desktop ion-dist.asar changed while opening");
    const prefix = readExactly(fd, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    const payloadStart = 8 + headerSize;
    if (
      headerSize < 8 ||
      headerSize > MAX_HEADER_BYTES ||
      payloadStart > stat.size ||
      jsonSize < 2 ||
      jsonSize > headerSize - 8 ||
      16 + jsonSize > payloadStart
    ) {
      throw new Error("Claude Desktop ion-dist.asar has an invalid header");
    }

    const header = JSON.parse(readExactly(fd, jsonSize, 16).toString("utf8"));
    if (!header || typeof header !== "object" || !header.files || typeof header.files !== "object") {
      throw new Error("Claude Desktop ion-dist.asar has no file table");
    }

    const entries = new Map();
    const walk = (directory, parent = "") => {
      for (const [name, entry] of Object.entries(directory)) {
        if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) ||
          !entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error("Claude Desktop ion-dist.asar has an invalid path entry");
        }
        const member = parent ? `${parent}/${name}` : name;
        if (entry.files !== undefined) {
          if (!entry.files || typeof entry.files !== "object" || Array.isArray(entry.files)) {
            throw new Error("Claude Desktop ion-dist.asar has an invalid directory entry");
          }
          walk(entry.files, member);
          continue;
        }
        if (entry.link !== undefined || entry.unpacked === true ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 ||
          typeof entry.offset !== "string" || !/^(0|[1-9][0-9]*)$/.test(entry.offset)) {
          throw new Error("Claude Desktop ion-dist.asar has an unsupported file entry");
        }
        const offset = Number(entry.offset);
        if (!Number.isSafeInteger(offset) || offset + entry.size > stat.size - payloadStart) {
          throw new Error("Claude Desktop ion-dist.asar has an out-of-bounds file entry");
        }
        entries.set(member, { offset: payloadStart + offset, size: entry.size });
      }
    };
    walk(header.files);

    const index = entries.get("index.html");
    if (!index || index.size > MAX_RESOURCE_BYTES) throw new Error("Claude Desktop ion-dist.asar has no usable web entry");
    const indexHtml = readExactly(fd, index.size, index.offset).toString("utf8");
    return {
      ...webEntry(entries, indexHtml),
      archivePath,
      readEntry: (entry) => readExactly(fd, entry.size, entry.offset),
      close: () => fs.closeSync(fd),
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function webEntry(entries, indexHtml) {
  const buildId = indexHtml.match(/<html\b[^>]*\bdata-build-id="([^"]+)"/i)?.[1];
  if (!buildId || buildId.length > 128) throw new Error("Claude Desktop web entry has no supported build identifier");
  const i18nLocales = [...entries.keys()]
    .map((member) => member.match(/^i18n\/([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*)\.json$/)?.[1])
    .filter(Boolean)
    .sort();
  return { entries, indexHtml, buildId, i18nLocales };
}

// 解包目录里的单个文件：打开前后都得是同一个普通文件（不跟符号链接，打开期间没被换掉）。
function readUnpackedFile(filePath, maxBytes) {
  const before = fs.lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("Claude Desktop ion-dist entry is not a regular file");
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new Error("Claude Desktop ion-dist entry changed while opening");
    }
    if (stat.size > maxBytes) throw new Error("Claude Desktop ion-dist entry is too large");
    return stat.size ? readExactly(fd, stat.size, 0) : Buffer.alloc(0);
  } finally {
    fs.closeSync(fd);
  }
}

// 部分 Claude 版本不打 ion-dist.asar，而是把前端解包成 resources/ion-dist/ 目录。
// 只登记白名单内的普通文件；符号链接、Windows 目录联接和其它特殊文件一律跳过。
function readUnpacked(realResources) {
  const rootPath = path.join(realResources, "ion-dist");
  const rootStat = fs.lstatSync(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Claude Desktop ion-dist is not a supported directory");
  }
  const entries = new Map();
  const walk = (directory, parent) => {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = dirent.name;
      if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) continue;
      const member = parent ? `${parent}/${name}` : name;
      const full = path.join(directory, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        // 根目录下只进白名单子目录（assets/ audio/ i18n/ images/）。
        if (parent || PUBLIC_ROOTS.includes(`${name}/`)) walk(full, member);
        continue;
      }
      if (!stat.isFile()) continue;
      if (!parent && !PUBLIC_FILES.has(name)) continue;
      if (entries.size >= MAX_UNPACKED_ENTRIES) throw new Error("Claude Desktop ion-dist has too many files");
      entries.set(member, { path: full, size: stat.size });
    }
  };
  walk(rootPath, "");

  const index = entries.get("index.html");
  if (!index || index.size > MAX_RESOURCE_BYTES) throw new Error("Claude Desktop ion-dist has no usable web entry");
  const indexHtml = readUnpackedFile(index.path, MAX_RESOURCE_BYTES).toString("utf8");
  return {
    ...webEntry(entries, indexHtml),
    archivePath: rootPath,
    readEntry: (entry) => readUnpackedFile(entry.path, MAX_RESOURCE_BYTES),
    close: () => {},
  };
}

function openArchive(resourcesDir) {
  const realResources = fs.realpathSync(resourcesDir);
  if (!fs.statSync(realResources).isDirectory()) throw new Error("Claude Desktop resources path is not a directory");
  // 有 asar 用 asar；没有时才退到解包目录（asar 存在但损坏照旧报错，不悄悄换来源）。
  if (fs.existsSync(path.join(realResources, "ion-dist.asar"))) return readAsar(realResources);
  if (fs.existsSync(path.join(realResources, "ion-dist"))) return readUnpacked(realResources);
  throw new Error(`Claude Desktop web resources not found: neither ion-dist.asar nor ion-dist/ in ${realResources}`);
}

function normalizeMember(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.includes("\0")) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded !== pathname || decoded.includes("\\") || decoded.includes("\0")) return null;
  const parts = decoded.split("/");
  if (parts[0] !== "" || parts.slice(1).some((part) => !part || part === "." || part === "..")) return null;
  const member = parts.slice(1).join("/");
  if (!PUBLIC_FILES.has(member) && !PUBLIC_ROOTS.some((root) => member.startsWith(root))) return null;
  return member;
}

const COWORK_PROMPT_ANCHOR = Buffer.from("`<application_details>\\nClaude is operating as an agent inside the Claude desktop app.");
const MAX_APP_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_PROMPT_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_STRING_CHUNK_BYTES = 1024 * 1024;
const MAX_PROMPT_INTERPOLATIONS = 32;
const TEMPLATE_ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "\\": "\\", "`": "`", "$": "$", "\n": "", "\r": "", "\r\n": "" };
const STRING_ESCAPES = { ...TEMPLATE_ESCAPES, "'": "'", '"': '"' };
const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[\w$]/;

function decodeEscape(token, braced, fixed, byte, table) {
  const hex = braced ?? fixed ?? byte;
  if (hex) {
    const codePoint = Number.parseInt(hex, 16);
    if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) return null;
    return String.fromCodePoint(codePoint);
  }
  const escaped = token.slice(1);
  return Object.hasOwn(table, escaped) ? table[escaped] : null;
}

function decodeJsStringLiteral(source, contentStart, quote) {
  const parts = [];
  const pattern = quote === "`"
    ? /`|\$\{|\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g
    : quote === '"'
      ? /"|\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g
      : /'|\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g;
  let position = contentStart;
  pattern.lastIndex = contentStart;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    parts.push(source.slice(position, match.index));
    const [token, braced, fixed, byte] = match;
    if (token === quote) return { value: parts.join(""), end: pattern.lastIndex };
    if (token === "${") return null;
    const decoded = decodeEscape(token, braced, fixed, byte, STRING_ESCAPES);
    if (decoded === null) return null;
    parts.push(decoded);
    position = pattern.lastIndex;
  }
  return null;
}

function skipJsTrivia(source, index) {
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl < 0 ? source.length : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 ? source.length : close + 2;
      continue;
    }
    break;
  }
  return i;
}

function readJsIdent(source, index) {
  if (index >= source.length || !IDENT_START.test(source[index])) return null;
  let end = index + 1;
  while (end < source.length && IDENT_PART.test(source[end])) end += 1;
  return { name: source.slice(index, end), end };
}

// 仅做静态词法读取，提取 Vite 拆分常量 chunk 中的纯字符串 `exports.<prop>`，不执行任何官方代码。
function parseStaticStringExports(source) {
  const locals = new Map();
  const exported = new Map();
  let i = 0;
  while (i < source.length) {
    i = skipJsTrivia(source, i);
    if (i >= source.length) break;
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const lit = decodeJsStringLiteral(source, i + 1, ch);
      i = lit ? lit.end : i + 1;
      continue;
    }
    const word = readJsIdent(source, i);
    if (!word) {
      i += 1;
      continue;
    }
    const standalone = i === 0 || (!IDENT_PART.test(source[i - 1]) && source[i - 1] !== ".");
    if (standalone && (word.name === "var" || word.name === "let" || word.name === "const")) {
      let cur = word.end;
      while (cur < source.length) {
        cur = skipJsTrivia(source, cur);
        const id = readJsIdent(source, cur);
        if (!id) break;
        cur = skipJsTrivia(source, id.end);
        if (source[cur] !== "=") break;
        cur = skipJsTrivia(source, cur + 1);
        const quote = source[cur];
        if (quote !== '"' && quote !== "'" && quote !== "`") break;
        const lit = decodeJsStringLiteral(source, cur + 1, quote);
        if (!lit) break;
        locals.set(id.name, lit.value);
        cur = skipJsTrivia(source, lit.end);
        if (source[cur] !== ",") break;
        cur += 1;
      }
      i = cur;
      continue;
    }
    if (standalone && word.name === "exports") {
      let cur = skipJsTrivia(source, word.end);
      if (source[cur] === ".") {
        const prop = readJsIdent(source, skipJsTrivia(source, cur + 1));
        if (prop) {
          cur = skipJsTrivia(source, prop.end);
          if (source[cur] === "=" && source[cur + 1] !== "=") {
            cur = skipJsTrivia(source, cur + 1);
            const quote = source[cur];
            if (quote === '"' || quote === "'" || quote === "`") {
              const lit = decodeJsStringLiteral(source, cur + 1, quote);
              if (lit) {
                exported.set(prop.name, lit.value);
                i = lit.end;
                continue;
              }
            } else {
              const rhs = readJsIdent(source, cur);
              if (rhs) {
                const after = skipJsTrivia(source, rhs.end);
                const next = source[after];
                if (locals.has(rhs.name) && (after >= source.length || next === ";" || next === "," || next === "}" || next === ")")) {
                  exported.set(prop.name, locals.get(rhs.name));
                }
                i = rhs.end;
                continue;
              }
            }
          }
        }
      }
    }
    i = word.end;
  }
  return exported;
}

function decodePromptLiteral(source, resolveInterpolation = null) {
  const parts = [];
  let totalLength = 0;
  let interpolations = 0;
  let position = 0;
  const pattern = /`|\$\{|\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const slice = source.slice(position, match.index);
    totalLength += slice.length;
    if (totalLength > MAX_PROMPT_BYTES) return "";
    parts.push(slice);
    const [token, braced, fixed, byte] = match;
    if (token === "`") return parts.join("").trim();
    if (token === "${") {
      if (!resolveInterpolation || interpolations >= MAX_PROMPT_INTERPOLATIONS) return "";
      const exprMatch = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\}/.exec(source.slice(pattern.lastIndex, pattern.lastIndex + 160));
      if (!exprMatch) return "";
      const resolved = resolveInterpolation(exprMatch[1], exprMatch[2]);
      if (typeof resolved !== "string") return "";
      totalLength += resolved.length;
      if (totalLength > MAX_PROMPT_BYTES) return "";
      parts.push(resolved);
      interpolations += 1;
      position = pattern.lastIndex + exprMatch[0].length;
      pattern.lastIndex = position;
      continue;
    }
    const decoded = decodeEscape(token, braced, fixed, byte, TEMPLATE_ESCAPES);
    if (decoded === null) return "";
    totalLength += decoded.length;
    if (totalLength > MAX_PROMPT_BYTES) return "";
    parts.push(decoded);
    position = pattern.lastIndex;
  }
  return "";
}

function readPackedAsarMember(descriptor, stat, payloadStart, entry, maxBytes) {
  if (!entry || typeof entry !== "object" || entry.files !== undefined ||
    entry.link !== undefined || entry.unpacked === true ||
    !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxBytes ||
    typeof entry.offset !== "string" || !/^(0|[1-9][0-9]*)$/.test(entry.offset)) {
    return null;
  }
  const offset = Number(entry.offset);
  if (!Number.isSafeInteger(offset) || offset + entry.size > stat.size - payloadStart) return null;
  return entry.size ? readExactly(descriptor, entry.size, payloadStart + offset) : Buffer.alloc(0);
}

// Claude Desktop 19.x 将 DESKTOP_3P_BASE_PROMPT 拆入 `.vite/build/*.js` chunk，并插入同目录纯字符串导出（如 `${t.n}`）。
// 返回 string 表示已在 `.vite/build/` 命中锚点（不可解析插值时 fail-closed 返回 ""）；返回 null 时退回原始字节扫描。
function loadCoworkPromptFromAsarChunks(descriptor, stat) {
  if (stat.size < 24) return null;
  let header;
  let payloadStart;
  try {
    const prefix = readExactly(descriptor, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    payloadStart = 8 + headerSize;
    if (
      headerSize < 8 ||
      headerSize > MAX_HEADER_BYTES ||
      payloadStart > stat.size ||
      jsonSize < 2 ||
      jsonSize > headerSize - 8 ||
      16 + jsonSize > payloadStart
    ) {
      return null;
    }
    header = JSON.parse(readExactly(descriptor, jsonSize, 16).toString("utf8"));
  } catch {
    return null;
  }
  const buildFiles = header?.files?.[".vite"]?.files?.build?.files;
  if (!buildFiles || typeof buildFiles !== "object" || Array.isArray(buildFiles)) return null;

  for (const [name, entry] of Object.entries(buildFiles)) {
    if (!/\.c?js$/.test(name) || /[/\\\0]/.test(name)) continue;
    const buffer = readPackedAsarMember(descriptor, stat, payloadStart, entry, MAX_PROMPT_CHUNK_BYTES);
    if (!buffer || buffer.length < COWORK_PROMPT_ANCHOR.length) continue;
    const anchor = buffer.indexOf(COWORK_PROMPT_ANCHOR);
    if (anchor < 0) continue;

    const preamble = buffer.subarray(0, anchor).toString("utf8");
    const requires = new Map();
    const requirePattern = /(?<![\w$.])(?:(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']\.\/([^"'/\\]+\.c?js)["']\s*\)/g;
    for (const match of preamble.matchAll(requirePattern)) {
      requires.set(match[1], match[2]);
    }
    const exportCache = new Map();
    const resolveInterpolation = (moduleIdent, propName) => {
      const sibling = requires.get(moduleIdent);
      if (!sibling || !Object.hasOwn(buildFiles, sibling)) return null;
      let exportsMap = exportCache.get(sibling);
      if (exportsMap === undefined) {
        const siblingBuffer = readPackedAsarMember(descriptor, stat, payloadStart, buildFiles[sibling], MAX_STRING_CHUNK_BYTES);
        exportsMap = siblingBuffer ? parseStaticStringExports(siblingBuffer.toString("utf8")) : null;
        exportCache.set(sibling, exportsMap);
      }
      return exportsMap?.has(propName) ? exportsMap.get(propName) : null;
    };
    const literalSlice = buffer.subarray(anchor + 1, Math.min(buffer.length, anchor + 1 + MAX_PROMPT_BYTES)).toString("utf8");
    return decodePromptLiteral(literalSlice, resolveInterpolation);
  }
  return null;
}

/**
 * 官方桌面端在原生 3P bootstrap 里通过 system_prompts.cowork_system_prompt 下发 Cowork
 * 的系统提示词。这里从本机 app.asar 里读出同一份文本，避免在开源仓库里重新分发官方文本。
 * 找不到时返回空串，由调用方决定如何兜底。
 */
export function loadCoworkSystemPrompt(resourcesDir, overrideFile) {
  if (overrideFile) {
    try {
      const prompt = readUnpackedFile(overrideFile, MAX_PROMPT_BYTES).toString("utf8").trim();
      if (prompt) return prompt;
    } catch {}
  }
  if (!resourcesDir) return "";
  try {
    const archivePath = path.join(fs.realpathSync(resourcesDir), "app.asar");
    const metadata = fs.lstatSync(archivePath);
    if (!metadata.isFile() || metadata.size > MAX_APP_ARCHIVE_BYTES) return "";
    const descriptor = fs.openSync(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size !== metadata.size || stat.dev !== metadata.dev || stat.ino !== metadata.ino) return "";
      const fromChunks = loadCoworkPromptFromAsarChunks(descriptor, stat);
      if (fromChunks !== null) return fromChunks;
      const chunkSize = 1024 * 1024;
      for (let start = 0; start + COWORK_PROMPT_ANCHOR.length <= stat.size; start += chunkSize - COWORK_PROMPT_ANCHOR.length + 1) {
        const buffer = readExactly(descriptor, Math.min(chunkSize, stat.size - start), start);
        const anchor = buffer.indexOf(COWORK_PROMPT_ANCHOR);
        if (anchor < 0) continue;
        const position = start + anchor + 1;
        return decodePromptLiteral(readExactly(descriptor, Math.min(MAX_PROMPT_BYTES, stat.size - position), position).toString("utf8"));
      }
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {}
  return "";
}

export function createOfficialAssets(resourcesDir) {
  if (!resourcesDir) return null;
  const archive = openArchive(resourcesDir);
  let closed = false;
  return {
    archivePath: archive.archivePath,
    buildId: archive.buildId,
    indexHtml: archive.indexHtml,
    i18nLocales: archive.i18nLocales,
    has(pathname) {
      if (closed) return false;
      const member = normalizeMember(pathname);
      if (!member) return false;
      const entry = archive.entries.get(member);
      return Boolean(entry && entry.size <= MAX_RESOURCE_BYTES);
    },
    read(pathname) {
      if (closed) return null;
      const member = normalizeMember(pathname);
      if (!member) return null;
      const entry = archive.entries.get(member);
      if (!entry || entry.size > MAX_RESOURCE_BYTES) return null;
      let body;
      try {
        body = archive.readEntry(entry);
      } catch {
        // 解包目录的文件可能在 Claude 更新时被删或被换：按缺失处理，不让代理崩。
        return null;
      }
      return {
        body,
        contentType: CONTENT_TYPES.get(path.extname(member).toLowerCase()) ?? "application/octet-stream",
        isHtml: member.endsWith(".html"),
        member,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      archive.close();
    },
  };
}

function normalizeRelative(subpath) {
  if (typeof subpath !== "string" || subpath.includes("\0")) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(subpath);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return null;
  const trimmed = decoded.replace(/^\/+/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function compareSemver(a, b) {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 从本机 Claude Desktop 的 `app.asar` 里直接读取官方内置的 `resources/frame/`
 * （frame 运行时 `_runtime/*`、viewer shell、以及 design/slides 类型应用）。
 * 这样普通用户装完即用，无需另行录制 `frame-runtime/`，仓库也不分发官方文件。
 * 找不到或不含 `resources/frame/` 时返回 null。
 */
export function createFrameAssets(resourcesDir) {
  if (!resourcesDir) return null;
  let realResources;
  try {
    realResources = fs.realpathSync(resourcesDir);
    if (!fs.statSync(realResources).isDirectory()) return null;
  } catch {
    return null;
  }
  const archivePath = path.join(realResources, "app.asar");
  let metadata;
  try {
    metadata = fs.lstatSync(archivePath);
  } catch {
    return null;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 24 || metadata.size > MAX_ARCHIVE_BYTES) {
    return null;
  }

  let fd;
  try {
    fd = fs.openSync(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== metadata.size || stat.dev !== metadata.dev || stat.ino !== metadata.ino) {
      fs.closeSync(fd);
      return null;
    }
    const prefix = readExactly(fd, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    const payloadStart = 8 + headerSize;
    if (
      headerSize < 8 ||
      headerSize > MAX_HEADER_BYTES ||
      payloadStart > stat.size ||
      jsonSize < 2 ||
      jsonSize > headerSize - 8 ||
      16 + jsonSize > payloadStart
    ) {
      fs.closeSync(fd);
      return null;
    }
    const header = JSON.parse(readExactly(fd, jsonSize, 16).toString("utf8"));
    const frameNode = header?.files?.resources?.files?.frame;
    if (!frameNode || typeof frameNode !== "object" || !frameNode.files || typeof frameNode.files !== "object") {
      fs.closeSync(fd);
      return null;
    }

    const entries = new Map();
    const walk = (directory, parent = "") => {
      for (const [name, entry] of Object.entries(directory)) {
        if (!name || name === "." || name === ".." || /[/\\\0]/.test(name) ||
          !entry || typeof entry !== "object" || Array.isArray(entry)) {
          continue;
        }
        const member = parent ? `${parent}/${name}` : name;
        if (entry.files !== undefined) {
          if (entry.files && typeof entry.files === "object" && !Array.isArray(entry.files)) {
            walk(entry.files, member);
          }
          continue;
        }
        if (entry.link !== undefined || entry.unpacked === true ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 ||
          typeof entry.offset !== "string" || !/^(0|[1-9][0-9]*)$/.test(entry.offset)) {
          continue;
        }
        const offset = Number(entry.offset);
        if (!Number.isSafeInteger(offset) || offset + entry.size > stat.size - payloadStart) continue;
        entries.set(member, { offset: payloadStart + offset, size: entry.size });
      }
    };
    walk(frameNode.files);
    if (!entries.size) {
      fs.closeSync(fd);
      return null;
    }

    let runtimeManifestKey = null;
    const contractVersions = [];
    for (const key of entries.keys()) {
      if (!runtimeManifestKey && /^runtime\/_runtime\/manifest\.[0-9a-f]+\.json$/i.test(key)) {
        runtimeManifestKey = key;
      }
      const cm = key.match(/^runtime\/contracts\/([^/]+)\/index\.json$/);
      if (cm) contractVersions.push(cm[1]);
    }
    contractVersions.sort(compareSemver);
    const latestContractVersion = contractVersions.length ? contractVersions[contractVersions.length - 1] : null;

    let closed = false;
    const readMember = (member) => {
      if (closed || !member) return null;
      const entry = entries.get(member);
      if (!entry || entry.size > MAX_RESOURCE_BYTES) return null;
      try {
        const body = entry.size ? readExactly(fd, entry.size, entry.offset) : Buffer.alloc(0);
        return {
          body,
          contentType: CONTENT_TYPES.get(path.extname(member).toLowerCase()) ?? "application/octet-stream",
          member,
        };
      } catch {
        return null;
      }
    };

    const typeManifestCache = new Map();
    const typeFilesCache = new Map();

    return {
      archivePath,
      read(subpath) {
        const norm = normalizeRelative(subpath);
        return norm ? readMember(norm) : null;
      },
      readRuntime(subpath) {
        const norm = normalizeRelative(subpath);
        return norm ? readMember(`runtime/${norm}`) : null;
      },
      readRuntimeManifest() {
        if (!runtimeManifestKey) return null;
        const item = readMember(runtimeManifestKey);
        return item ? { ...item, name: path.basename(runtimeManifestKey) } : null;
      },
      readLatestContract() {
        if (!latestContractVersion) return null;
        const item = readMember(`runtime/contracts/${latestContractVersion}/index.json`);
        if (!item) return null;
        try {
          return { version: latestContractVersion, contract: JSON.parse(item.body.toString("utf8")) };
        } catch {
          return null;
        }
      },
      readShell(subpath) {
        const norm = normalizeRelative(subpath);
        return norm ? readMember(`shell/${norm}`) : null;
      },
      readTypeManifest(typeName) {
        const key = String(typeName || "").trim().toLowerCase();
        if (!/^[a-z0-9_-]+$/.test(key)) return null;
        if (typeManifestCache.has(key)) return typeManifestCache.get(key);
        const item = readMember(`types/${key}.artifact.json`);
        let parsed = null;
        if (item) {
          try { parsed = JSON.parse(item.body.toString("utf8")); } catch {}
        }
        typeManifestCache.set(key, parsed);
        return parsed;
      },
      readTypeFile(typeName, subpath) {
        const key = String(typeName || "").trim().toLowerCase();
        const norm = normalizeRelative(subpath);
        if (!/^[a-z0-9_-]+$/.test(key) || !norm) return null;
        return readMember(`types/${key}/${norm}`);
      },
      listTypeFiles(typeName) {
        const key = String(typeName || "").trim().toLowerCase();
        if (!/^[a-z0-9_-]+$/.test(key)) return [];
        if (typeFilesCache.has(key)) return typeFilesCache.get(key);
        const prefix = `types/${key}/`;
        const files = [];
        for (const [member, entry] of entries) {
          if (member.startsWith(prefix)) {
            files.push({
              path: member.slice(prefix.length),
              size: entry.size,
              contentType: CONTENT_TYPES.get(path.extname(member).toLowerCase()) ?? "application/octet-stream",
            });
          }
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        typeFilesCache.set(key, files);
        return files;
      },
      close() {
        if (closed) return;
        closed = true;
        try { fs.closeSync(fd); } catch {}
      },
    };
  } catch {
    try { fs.closeSync(fd); } catch {}
    return null;
  }
}
