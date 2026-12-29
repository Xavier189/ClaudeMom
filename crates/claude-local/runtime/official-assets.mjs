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
const MAX_STRING_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_PROMPT_INTERPOLATIONS = 32;
const MAX_STATIC_EVAL_DEPTH = 24;
const MAX_STATIC_ARRAY_ITEMS = 64;
const TEMPLATE_ESCAPES = {
  n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v",
  "\\": "\\", "`": "`", "$": "$", "/": "/", "'": "'", '"': '"',
  "\n": "", "\r": "", "\r\n": "",
};
const STRING_ESCAPES = { ...TEMPLATE_ESCAPES };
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

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 在 chunk 中按词法边界定位 `<name>=` 声明右值起始偏移（排除属性访问 `.name=`、对象字面量、比较 `==` 与非法前导）。
function findBindingValuePositions(source, identName) {
  const positions = [];
  const re = new RegExp(`(?<![\\w$.])(?:(?:var|let|const)\\s+|[,;]\\s*)${escapeRegExp(identName)}\\s*=(?!=)`, "g");
  let m;
  while ((m = re.exec(source)) !== null) {
    positions.push(m.index + m[0].length);
  }
  return positions;
}

function decodeJsTemplateWithScope(source, contentStart, resolveExpr) {
  const parts = [];
  let totalLength = 0;
  let position = contentStart;
  const pattern = /`|\$\{|\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[\s\S])/g;
  pattern.lastIndex = contentStart;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const slice = source.slice(position, match.index);
    totalLength += slice.length;
    if (totalLength > MAX_PROMPT_BYTES) return null;
    parts.push(slice);
    const [token, braced, fixed, byte] = match;
    if (token === "`") return { value: parts.join(""), end: pattern.lastIndex };
    if (token === "${") {
      const exprMatch = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\}/.exec(source.slice(pattern.lastIndex, pattern.lastIndex + 160));
      if (!exprMatch) return null;
      const resolved = resolveExpr(exprMatch[1], exprMatch[2] ?? null);
      if (typeof resolved !== "string") return null;
      totalLength += resolved.length;
      if (totalLength > MAX_PROMPT_BYTES) return null;
      parts.push(resolved);
      position = pattern.lastIndex + exprMatch[0].length;
      pattern.lastIndex = position;
      continue;
    }
    const decoded = decodeEscape(token, braced, fixed, byte, TEMPLATE_ESCAPES);
    if (decoded === null) return null;
    totalLength += decoded.length;
    if (totalLength > MAX_PROMPT_BYTES) return null;
    parts.push(decoded);
    position = pattern.lastIndex;
  }
  return null;
}

// 仅做静态词法求值，解析 Vite chunk 中的本地绑定或 `exports.<prop>`（支持纯字符串、常量对象/数组及 `[...arr.map(e=>`...`)].join(sep)` 拼接），
// 不执行任何官方代码，遇到任何非静态语法或未知绑定一律返回 null（fail-closed）。
function createStaticChunkResolver(source, { preferLast = false } = {}) {
  const valueCache = new Map();
  const inProgress = new Set();

  function resolveScopedLookup(ident, prop, scope, depth) {
    if (scope && Object.hasOwn(scope, ident)) {
      const target = scope[ident];
      if (prop === null) return typeof target === "string" ? target : null;
      return target && typeof target === "object" && typeof target[prop] === "string" ? target[prop] : null;
    }
    const resolved = resolveBinding(ident, depth + 1);
    if (resolved === null) return null;
    if (prop === null) return typeof resolved === "string" ? resolved : null;
    return resolved && typeof resolved === "object" && !Array.isArray(resolved) && typeof resolved[prop] === "string"
      ? resolved[prop]
      : null;
  }

  function parseObjectLiteral(index, depth) {
    if (depth > MAX_STATIC_EVAL_DEPTH || source[index] !== "{") return null;
    let cur = index + 1;
    const obj = Object.create(null);
    let count = 0;
    while (cur < source.length) {
      cur = skipJsTrivia(source, cur);
      if (source[cur] === "}") return { value: obj, end: cur + 1 };
      if (count >= MAX_STATIC_ARRAY_ITEMS) return null;
      let key;
      const ch = source[cur];
      if (ch === '"' || ch === "'") {
        const lit = decodeJsStringLiteral(source, cur + 1, ch);
        if (!lit) return null;
        key = lit.value;
        cur = lit.end;
      } else {
        const id = readJsIdent(source, cur);
        if (!id) return null;
        key = id.name;
        cur = id.end;
      }
      if (key === "__proto__" || key === "constructor" || key === "prototype") return null;
      cur = skipJsTrivia(source, cur);
      if (source[cur] !== ":") return null;
      const val = parseStaticValue(skipJsTrivia(source, cur + 1), null, depth + 1);
      if (!val) return null;
      obj[key] = val.value;
      count += 1;
      cur = skipJsTrivia(source, val.end);
      if (source[cur] === ",") {
        cur += 1;
        continue;
      }
      if (source[cur] === "}") return { value: obj, end: cur + 1 };
      return null;
    }
    return null;
  }

  function parseMapCall(arrValue, dotPos, depth) {
    let cur = skipJsTrivia(source, dotPos + 1);
    const method = readJsIdent(source, cur);
    if (!method || method.name !== "map") return null;
    cur = skipJsTrivia(source, method.end);
    if (source[cur] !== "(") return null;
    cur = skipJsTrivia(source, cur + 1);
    let wrappedParens = 0;
    while (source[cur] === "(") {
      wrappedParens += 1;
      cur = skipJsTrivia(source, cur + 1);
    }
    const param = readJsIdent(source, cur);
    if (!param) return null;
    cur = skipJsTrivia(source, param.end);
    if (source[cur] === ")" && wrappedParens > 0) {
      wrappedParens -= 1;
      cur = skipJsTrivia(source, cur + 1);
    }
    if (source[cur] !== "=" || source[cur + 1] !== ">") return null;
    const bodyStart = skipJsTrivia(source, cur + 2);
    const out = [];
    let bodyEnd = -1;
    for (const item of arrValue) {
      const scope = Object.create(null);
      scope[param.name] = item;
      const evaluated = parseStaticStringExpr(bodyStart, scope, depth + 1);
      if (!evaluated) return null;
      out.push(evaluated.value);
      bodyEnd = evaluated.end;
    }
    if (bodyEnd < 0) {
      const probe = parseStaticStringExpr(bodyStart, Object.create(null), depth + 1);
      if (!probe) return null;
      bodyEnd = probe.end;
    }
    cur = skipJsTrivia(source, bodyEnd);
    while (wrappedParens > 0) {
      if (source[cur] !== ")") return null;
      wrappedParens -= 1;
      cur = skipJsTrivia(source, cur + 1);
    }
    if (source[cur] !== ")") return null;
    return { value: out, end: cur + 1 };
  }

  function parseArrayLiteral(index, scope, depth) {
    if (depth > MAX_STATIC_EVAL_DEPTH || source[index] !== "[") return null;
    let cur = index + 1;
    const arr = [];
    while (cur < source.length) {
      cur = skipJsTrivia(source, cur);
      if (source[cur] === "]") return { value: arr, end: cur + 1 };
      if (arr.length >= MAX_STATIC_ARRAY_ITEMS) return null;
      if (source[cur] === "." && source[cur + 1] === "." && source[cur + 2] === ".") {
        cur = skipJsTrivia(source, cur + 3);
        const spreadVal = parseStaticValue(cur, scope, depth + 1);
        if (!spreadVal || !Array.isArray(spreadVal.value)) return null;
        if (arr.length + spreadVal.value.length > MAX_STATIC_ARRAY_ITEMS) return null;
        arr.push(...spreadVal.value);
        cur = spreadVal.end;
      } else {
        const item = parseStaticValue(cur, scope, depth + 1);
        if (!item) return null;
        arr.push(item.value);
        cur = item.end;
      }
      cur = skipJsTrivia(source, cur);
      if (source[cur] === ",") {
        cur += 1;
        continue;
      }
      if (source[cur] === "]") return { value: arr, end: cur + 1 };
      return null;
    }
    return null;
  }

  function parseStaticValue(index, scope, depth) {
    if (depth > MAX_STATIC_EVAL_DEPTH) return null;
    let cur = skipJsTrivia(source, index);
    if (cur >= source.length) return null;
    const ch = source[cur];
    if (ch === '"' || ch === "'") {
      return decodeJsStringLiteral(source, cur + 1, ch);
    }
    if (ch === "`") {
      return decodeJsTemplateWithScope(source, cur + 1, (id, prop) => resolveScopedLookup(id, prop, scope, depth));
    }
    if (ch === "{") {
      return parseObjectLiteral(cur, depth + 1);
    }
    if (ch === "[") {
      const arr = parseArrayLiteral(cur, scope, depth + 1);
      if (!arr) return null;
      let next = skipJsTrivia(source, arr.end);
      if (source[next] === ".") {
        const method = readJsIdent(source, skipJsTrivia(source, next + 1));
        if (method && method.name === "join") {
          let argPos = skipJsTrivia(source, method.end);
          if (source[argPos] !== "(") return null;
          argPos = skipJsTrivia(source, argPos + 1);
          let sep = ",";
          if (source[argPos] !== ")") {
            const sepVal = parseStaticStringExpr(argPos, scope, depth + 1);
            if (!sepVal) return null;
            sep = sepVal.value;
            argPos = skipJsTrivia(source, sepVal.end);
            if (source[argPos] !== ")") return null;
          }
          if (!arr.value.every((entry) => typeof entry === "string")) return null;
          return { value: arr.value.join(sep), end: argPos + 1 };
        }
      }
      return arr;
    }
    const id = readJsIdent(source, cur);
    if (!id) return null;
    cur = skipJsTrivia(source, id.end);
    if (source[cur] === ".") {
      const prop = readJsIdent(source, skipJsTrivia(source, cur + 1));
      if (!prop) return null;
      if (prop.name === "map") {
        const arrValue = resolveBinding(id.name, depth + 1);
        if (!Array.isArray(arrValue)) return null;
        return parseMapCall(arrValue, cur, depth + 1);
      }
      const val = resolveScopedLookup(id.name, prop.name, scope, depth);
      return val === null ? null : { value: val, end: prop.end };
    }
    const val = scope && Object.hasOwn(scope, id.name) ? scope[id.name] : resolveBinding(id.name, depth + 1);
    return val === null ? null : { value: val, end: id.end };
  }

  function parseStaticStringExpr(index, scope, depth) {
    const first = parseStaticValue(index, scope, depth);
    if (!first || typeof first.value !== "string") return null;
    let combined = first.value;
    let cur = first.end;
    let parts = 1;
    while (parts < 32) {
      const next = skipJsTrivia(source, cur);
      if (source[next] !== "+") break;
      const rhs = parseStaticValue(next + 1, scope, depth + 1);
      if (!rhs || typeof rhs.value !== "string") return null;
      combined += rhs.value;
      if (combined.length > MAX_PROMPT_BYTES) return null;
      cur = rhs.end;
      parts += 1;
    }
    return { value: combined, end: cur };
  }

  function resolveBinding(identName, depth = 0) {
    if (depth > MAX_STATIC_EVAL_DEPTH) return null;
    if (valueCache.has(identName)) return valueCache.get(identName);
    if (inProgress.has(identName)) return null;
    inProgress.add(identName);
    let result = null;
    try {
      const positions = findBindingValuePositions(source, identName);
      if (preferLast) positions.reverse();
      for (const pos of positions) {
        const parsed = parseStaticStringExpr(pos, null, depth + 1) ?? parseStaticValue(pos, null, depth + 1);
        if (!parsed) continue;
        const after = skipJsTrivia(source, parsed.end);
        const nextCh = source[after];
        if (after >= source.length || nextCh === ";" || nextCh === "," || nextCh === "}" || nextCh === ")" || nextCh === "\n") {
          result = parsed.value;
          break;
        }
      }
    } finally {
      inProgress.delete(identName);
    }
    valueCache.set(identName, result);
    return result;
  }

  function resolveExport(propName) {
    const re = new RegExp(`(?<![\\w$.])exports\\.${escapeRegExp(propName)}\\s*=(?!=)`, "g");
    let m;
    while ((m = re.exec(source)) !== null) {
      const valStart = skipJsTrivia(source, m.index + m[0].length);
      const parsed = parseStaticStringExpr(valStart, null, 0);
      if (!parsed) continue;
      const after = skipJsTrivia(source, parsed.end);
      const nextCh = source[after];
      if (after >= source.length || nextCh === ";" || nextCh === "," || nextCh === "}" || nextCh === ")" || nextCh === "\n") {
        return parsed.value;
      }
    }
    return null;
  }

  function resolveString(identName) {
    const val = resolveBinding(identName, 0);
    return typeof val === "string" ? val : null;
  }

  return { resolveExport, resolveString };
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
      const rest = source.slice(pattern.lastIndex, pattern.lastIndex + 160);
      const memberMatch = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\}/.exec(rest);
      const localMatch = memberMatch ? null : /^([A-Za-z_$][\w$]*)\}/.exec(rest);
      if (!memberMatch && !localMatch) return "";
      const resolved = memberMatch
        ? resolveInterpolation(memberMatch[1], memberMatch[2])
        : resolveInterpolation(null, localMatch[1]);
      if (typeof resolved !== "string") return "";
      totalLength += resolved.length;
      if (totalLength > MAX_PROMPT_BYTES) return "";
      parts.push(resolved);
      interpolations += 1;
      position = pattern.lastIndex + (memberMatch ? memberMatch[0].length : localMatch[0].length);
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
    const localResolver = createStaticChunkResolver(preamble, { preferLast: true });
    const requires = new Map();
    const requirePattern = /(?<![\w$.])(?:(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']\.\/([^"'/\\]+\.c?js)["']\s*\)/g;
    for (const match of preamble.matchAll(requirePattern)) {
      requires.set(match[1], match[2]);
    }
    const resolverCache = new Map();
    const resolveInterpolation = (moduleIdent, propName) => {
      if (moduleIdent === null) {
        return localResolver.resolveString(propName);
      }
      const sibling = requires.get(moduleIdent);
      if (!sibling || !Object.hasOwn(buildFiles, sibling)) return null;
      let resolver = resolverCache.get(sibling);
      if (resolver === undefined) {
        const siblingBuffer = readPackedAsarMember(descriptor, stat, payloadStart, buildFiles[sibling], MAX_STRING_CHUNK_BYTES);
        resolver = siblingBuffer ? createStaticChunkResolver(siblingBuffer.toString("utf8")) : null;
        resolverCache.set(sibling, resolver);
      }
      return resolver ? resolver.resolveExport(propName) : null;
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

const GATED_MESSAGES_ANCHOR = Buffer.from("exports.gatedMessagesFor");
const MAX_GATED_MESSAGES_COUNT = 8192;

function extractGatedMessagesFromChunk(source) {
  const out = {};
  let count = 0;
  const re = /(["'])(secret:[A-Za-z0-9_-]{1,64})\1\s*:\s*(["'])/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    if (count >= MAX_GATED_MESSAGES_COUNT) break;
    const key = match[2];
    const valueQuote = match[3];
    const decoded = decodeJsStringLiteral(source, re.lastIndex, valueQuote);
    if (!decoded) continue;
    if (!Object.hasOwn(out, key)) {
      out[key] = decoded.value;
      count += 1;
    }
    re.lastIndex = decoded.end;
  }
  return out;
}

function loadGatedMessagesFromAsarChunks(descriptor, stat) {
  if (stat.size < 24) return {};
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
      return {};
    }
    header = JSON.parse(readExactly(descriptor, jsonSize, 16).toString("utf8"));
  } catch {
    return {};
  }
  const buildFiles = header?.files?.[".vite"]?.files?.build?.files;
  if (!buildFiles || typeof buildFiles !== "object" || Array.isArray(buildFiles)) return {};

  for (const [name, entry] of Object.entries(buildFiles)) {
    if (!/\.c?js$/.test(name) || /[/\\\0]/.test(name)) continue;
    const buffer = readPackedAsarMember(descriptor, stat, payloadStart, entry, MAX_STRING_CHUNK_BYTES);
    if (!buffer || buffer.length < GATED_MESSAGES_ANCHOR.length) continue;
    if (buffer.indexOf(GATED_MESSAGES_ANCHOR) < 0) continue;
    return extractGatedMessagesFromChunk(buffer.toString("utf8"));
  }
  return {};
}

/**
 * 从本机 Claude Desktop 的 `app.asar` 中静态提取官方内置的 `secret:*` gated_messages
 * 词表（仅做字面量解析、不执行官方代码），用于补齐录制模板缺失的 Code Projects 等页面文案，
 * 同时避免在开源仓库中重新分发官方字符串。
 */
export function loadGatedMessages(resourcesDir) {
  if (!resourcesDir) return {};
  try {
    const archivePath = path.join(fs.realpathSync(resourcesDir), "app.asar");
    const metadata = fs.lstatSync(archivePath);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_APP_ARCHIVE_BYTES) return {};
    const descriptor = fs.openSync(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size !== metadata.size || stat.dev !== metadata.dev || stat.ino !== metadata.ino) return {};
      return loadGatedMessagesFromAsarChunks(descriptor, stat);
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {}
  return {};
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

function buildFrameAssetReader(archivePath, entries, readRawEntry, closeFn) {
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
      const body = readRawEntry(entry);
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
      closeFn();
    },
  };
}

/** 回退读取解包目录形式的 resources/frame/（例如部分桌面构建把 frame 解包到磁盘目录）。 */
function readUnpackedFrameDir(frameDir) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(frameDir);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  const entries = new Map();
  const walk = (directory, parent = "") => {
    for (const dirent of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = dirent.name;
      if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) continue;
      const member = parent ? `${parent}/${name}` : name;
      const full = path.join(directory, name);
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, member);
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_RESOURCE_BYTES) continue;
      if (entries.size >= MAX_UNPACKED_ENTRIES) return;
      entries.set(member, { path: full, size: stat.size });
    }
  };
  try {
    walk(frameDir);
  } catch {
    return null;
  }
  if (!entries.size) return null;
  return buildFrameAssetReader(
    frameDir,
    entries,
    (entry) => readUnpackedFile(entry.path, MAX_RESOURCE_BYTES),
    () => {},
  );
}

/**
 * 从本机 Claude Desktop 的 `app.asar`（含 `app.asar.unpacked`）或解包的 `resources/frame/`
 * 读取官方内置的 `resources/frame/`（frame 运行时 `_runtime/*`、viewer shell、以及 design/slides 类型应用）。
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
  const unpackedFrameRoot = path.join(realResources, "app.asar.unpacked", "resources", "frame");
  const fallbackFrameDirs = [
    path.join(realResources, "frame"),
    unpackedFrameRoot,
  ];
  const tryFallbackDirs = () => {
    for (const dir of fallbackFrameDirs) {
      const reader = readUnpackedFrameDir(dir);
      if (reader) return reader;
    }
    return null;
  };
  let metadata;
  try {
    metadata = fs.lstatSync(archivePath);
  } catch {
    return tryFallbackDirs();
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 24 || metadata.size > MAX_ARCHIVE_BYTES) {
    return tryFallbackDirs();
  }

  let fd;
  try {
    fd = fs.openSync(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return tryFallbackDirs();
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== metadata.size || stat.dev !== metadata.dev || stat.ino !== metadata.ino) {
      fs.closeSync(fd);
      return tryFallbackDirs();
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
      return tryFallbackDirs();
    }
    const header = JSON.parse(readExactly(fd, jsonSize, 16).toString("utf8"));
    const frameNode = header?.files?.resources?.files?.frame;
    if (!frameNode || typeof frameNode !== "object" || !frameNode.files || typeof frameNode.files !== "object") {
      fs.closeSync(fd);
      return tryFallbackDirs();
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
        if (entry.link !== undefined || !Number.isSafeInteger(entry.size) || entry.size < 0) {
          continue;
        }
        if (entry.unpacked === true) {
          const full = path.resolve(unpackedFrameRoot, member);
          const root = path.resolve(unpackedFrameRoot);
          if (full.startsWith(root + path.sep)) {
            entries.set(member, { path: full, size: entry.size });
          }
          continue;
        }
        if (typeof entry.offset !== "string" || !/^(0|[1-9][0-9]*)$/.test(entry.offset)) {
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
      return tryFallbackDirs();
    }

    return buildFrameAssetReader(
      archivePath,
      entries,
      (entry) => entry.path
        ? readUnpackedFile(entry.path, MAX_RESOURCE_BYTES)
        : (entry.size ? readExactly(fd, entry.size, entry.offset) : Buffer.alloc(0)),
      () => {
        try { fs.closeSync(fd); } catch {}
      },
    );
  } catch {
    try { fs.closeSync(fd); } catch {}
    return tryFallbackDirs();
  }
}
