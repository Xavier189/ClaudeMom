#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cacheMetadata, cleanupTemporaryFiles, readMeta, writeAsset } from "./dictation-cache.mjs";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetUrl = "https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c342ae4ef-ROR3Yba4.js";
const assetKey = assetUrl.replace(/^https:\/\//, "");
const cacheName = crypto.createHash("sha1").update(assetKey).digest("hex");
const oldTimeout = "D=2e3";
const previousMockTimeout = "D=3e4";
const mockTimeout = "D=125e3";
const backupDirName = ".dictation-drain-backup";
const electronCacheDefault = path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "Claude",
  "Cache",
  "Cache_Data",
);

function occurrences(text, value) {
  return text.split(value).length - 1;
}

export function patchDictationBundle(input) {
  return patchState(input).patched;
}

function validateTargetBundle(source) {
  const isTarget = source.startsWith('import{ph as e}from"./preload-helper-')
    && source.includes('JSON.stringify({type:"CloseStream"})')
    && source.includes("c?A:D+l")
    && source.includes("A=6e4")
    && source.includes('i==="TranscriptEndpoint"');
  if (!isTarget) throw new Error("Cached dictation asset does not match the expected client contract");
}

function patchState(input) {
  const source = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
  validateTargetBundle(source);
  const versions = [oldTimeout, previousMockTimeout, mockTimeout];
  if (versions.reduce((sum, token) => sum + occurrences(source, token), 0) !== 1) {
    throw new Error("Cached dictation asset has an unexpected drain timeout");
  }
  const token = versions.find((value) => source.includes(value));
  return {
    kind: token === oldTimeout ? "original" : token === previousMockTimeout ? "previous" : "patched",
    body: Buffer.from(source),
    original: Buffer.from(source.replace(token, oldTimeout)),
    patched: Buffer.from(source.replace(token, mockTimeout)),
  };
}

export function extractElectronCacheAsset(entry, expectedUrl = assetUrl) {
  const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
  const url = Buffer.from(expectedUrl, "utf8");
  const urlOffset = bytes.indexOf(url);
  if (urlOffset < 0 || bytes.indexOf(url, urlOffset + url.length) >= 0) {
    throw new Error("Expected exactly one matching Electron cache URL");
  }

  const bodyStart = urlOffset + url.length;
  const responseHeaderStart = bytes.indexOf(Buffer.from("HTTP/1.1 200 OK\0", "ascii"), bodyStart);
  const contentLengthStart = responseHeaderStart < 0
    ? -1
    : bytes.indexOf(Buffer.from("content-length: ", "ascii"), responseHeaderStart);
  if (responseHeaderStart < 0 || contentLengthStart < 0) {
    throw new Error("Electron cache entry is missing an HTTP 200 response header");
  }

  const contentLengthEnd = bytes.indexOf(0, contentLengthStart);
  const lengthText = bytes.subarray(contentLengthStart + 16, contentLengthEnd).toString("ascii");
  if (contentLengthEnd < 0 || !/^\d+$/.test(lengthText)) {
    throw new Error("Electron cache entry has an invalid content length");
  }

  const contentLength = Number(lengthText);
  const bodyEnd = bodyStart + contentLength;
  if (!Number.isSafeInteger(contentLength) || bodyEnd > responseHeaderStart) {
    throw new Error("Electron cache body bounds are invalid");
  }
  const body = bytes.subarray(bodyStart, bodyEnd);
  patchDictationBundle(body);
  return Buffer.from(body);
}

function cachePaths(cacheDir) {
  const bodyPath = path.join(cacheDir, cacheName);
  return {
    bodyPath,
    metaPath: `${bodyPath}.json`,
    backupDir: path.join(cacheDir, backupDirName),
    backupBodyPath: path.join(cacheDir, backupDirName, cacheName),
    backupMetaPath: path.join(cacheDir, backupDirName, `${cacheName}.json`),
  };
}

function fileHeaderContainsUrl(filePath, urlBuf, probeBuf) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const read = fs.readSync(fd, probeBuf, 0, probeBuf.length, 0);
    return read >= urlBuf.length && probeBuf.subarray(0, read).includes(urlBuf);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function locateElectronAsset(cacheDir, expectedUrl = assetUrl) {
  if (!fs.existsSync(cacheDir)) return null;
  const matches = [];
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const urlBuf = Buffer.from(expectedUrl, "utf8");
  // Simple Cache 条目的 URL 键紧跟在 24 字节文件头之后：先探测头部再决定是否整文件读入，避免把数百 MB 缓存全读进内存。
  const probeBuf = Buffer.allocUnsafe(Math.max(1024, urlBuf.length + 256));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith("_0")) continue;
    const filePath = path.join(cacheDir, entry.name);
    if (!fileHeaderContainsUrl(filePath, urlBuf, probeBuf)) continue;
    try {
      const bytes = fs.readFileSync(filePath);
      if (!bytes.includes(urlBuf)) continue;
      matches.push(extractElectronCacheAsset(bytes, expectedUrl));
    } catch {
      // A partially written or incompatible Electron cache entry should not block
      // the download fallback; another valid entry or the network can supply it.
    }
  }
  if (matches.length === 0) return null;
  const first = matches[0];
  if (matches.some((body) => !body.equals(first))) {
    throw new Error("Multiple different versions of the dictation asset are cached");
  }
  return first;
}

async function downloadAsset(fetchAsset) {
  const response = await fetchAsset(assetUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status !== 200) {
    throw new Error(`Dictation drain asset download failed: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 8 * 1024 * 1024) {
    throw new Error("Dictation drain asset download exceeds the size limit");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new Error("Dictation drain asset download exceeds the size limit");
    }
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks, size);
  if (!body.length || body.length > 8 * 1024 * 1024) {
    throw new Error("Dictation drain asset download returned an invalid size");
  }
  const contentType = response.headers.get("content-type");
  if (!/^text\/javascript(?:;|$)|^application\/(?:javascript|ecmascript)(?:;|$)/i.test(contentType ?? "")) {
    throw new Error("Dictation drain asset download has an invalid content type");
  }
  patchDictationBundle(body);
  return {
    body,
    meta: {
      status: 200,
      headers: {
        "content-type": contentType,
        "content-length": String(body.length),
        "cache-control": "no-store",
      },
      url: assetKey,
    },
  };
}

function readCachedAsset(bodyPath, metaPath, backup = false) {
  let state;
  try {
    state = patchState(fs.readFileSync(bodyPath));
  } catch {
    return null;
  }
  if (backup && state.kind !== "original") return null;
  const meta = readMeta(metaPath, assetKey, state.body);
  return { ...state, meta: meta ?? cacheMetadata(assetKey, state.original), metaValid: Boolean(meta) };
}

async function loadOriginalAsset({ electronCacheDir, fetchAsset }) {
  const cached = locateElectronAsset(electronCacheDir);
  const source = cached ? { body: cached, meta: cacheMetadata(assetKey, cached) } : await downloadAsset(fetchAsset);
  return { ...patchState(source.body), meta: source.meta };
}

export async function applyPatch({
  cacheDir = path.join(here, ".cache"),
  electronCacheDir = electronCacheDefault,
  fetchAsset = fetch,
} = {}) {
  const paths = cachePaths(cacheDir);
  const local = readCachedAsset(paths.bodyPath, paths.metaPath);
  const backup = readCachedAsset(paths.backupBodyPath, paths.backupMetaPath, true);
  const { original, patched, meta } = backup ?? local ?? await loadOriginalAsset({ electronCacheDir, fetchAsset });
  cleanupTemporaryFiles(paths.bodyPath);
  cleanupTemporaryFiles(paths.backupBodyPath);
  if (!backup?.metaValid) writeAsset(paths.backupBodyPath, paths.backupMetaPath, { body: original, meta });
  if (!local?.metaValid || !local.body.equals(patched)) {
    writeAsset(paths.bodyPath, paths.metaPath, { body: patched, meta });
  }
  if (local?.kind === "previous") return "updated";
  return local?.body.equals(patched) ? "already-patched" : "patched";
}

export function restorePatch({ cacheDir = path.join(here, ".cache") } = {}) {
  const paths = cachePaths(cacheDir);
  const backup = readCachedAsset(paths.backupBodyPath, paths.backupMetaPath, true);
  if (!backup) throw new Error("No reversible dictation asset backup exists");
  writeAsset(paths.bodyPath, paths.metaPath, backup);
  return "restored";
}

function parseArgs(argv) {
  const options = { action: null, cacheDir: path.join(here, ".cache"), electronCacheDir: electronCacheDefault };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") options.action = "apply";
    else if (arg === "--restore") options.action = "restore";
    else if (arg === "--cache-dir") options.cacheDir = path.resolve(argv[++i] ?? "");
    else if (arg === "--electron-cache-dir") options.electronCacheDir = path.resolve(argv[++i] ?? "");
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.action) throw new Error("Choose --apply or --restore");
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.action === "apply" && process.env.CLAUDE_LOCAL_MODE !== "mock") {
      throw new Error("Applying the dictation asset patch requires CLAUDE_LOCAL_MODE=mock");
    }
    const result = options.action === "apply"
      ? await applyPatch(options)
      : restorePatch(options);
    console.log(`Claude local dictation asset: ${result}`);
  } catch (error) {
    console.error(`Claude local dictation asset patch refused: ${error.message}`);
    process.exitCode = 1;
  }
}
