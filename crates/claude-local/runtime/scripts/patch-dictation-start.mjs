#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cacheMetadata, cleanupTemporaryFiles, readMeta, writeAsset } from "./dictation-cache.mjs";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetRoot = "https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/";
const patchMarker = "/* codex-local-dictation-start-v1 */";
const resumeOriginal = 'r.state==="suspended"&&await r.resume()';
const resumeReplacement = 'r.state==="suspended"&&await __codexLocalDictationResume(r)';
const pendingOriginal = "XS(t);let a=++sk;try{WM();";
const pendingReplacement = 'XS(t);__codexLocalDictationNote("pending");let a=++sk;try{WM();';
const loadOriginal = "c=await Tl()";
const loadReplacement = "c=await __codexLocalDictationLoad(()=>Tl())";
const startOriginal = "await c.dictationSession.start(...e);let u=fD.getState()";
const startReplacement = "if(!await __codexLocalDictationStart(c.dictationSession,e,()=>a===sk&&eu))return;let u=fD.getState()";

const resumeRuntime = `
${patchMarker}
async function __codexLocalDictationResume(context){
  let timer;
  try{
    await Promise.race([
      Promise.resolve().then(()=>context.resume()),
      new Promise((_,reject)=>{timer=setTimeout(()=>{
        const error=new Error("Dictation audio context did not start in time");
        error.name="DictationAudioContextTimeout";
        reject(error);
      },5000);})
    ]);
  }catch(error){
    try{Promise.resolve(context.close()).catch(()=>{});}catch{}
    throw error;
  }finally{clearTimeout(timer);}
}
`;

const facadeRuntime = `
${patchMarker}
let __codexLocalDictationLastPhase=null;
function __codexLocalDictationNote(phase){
  const state=fD.getState();
  const snapshot={
    phase,status:state.status,waiting:state.startIsWaiting===true,
    draining:state.drainPending===true,finishing:state.finishingOwnerId!==null,
    connected:state.connectedAt!==null,at:Math.round(performance.now())
  };
  globalThis.__codexPlusLocalDictationStatus=snapshot;
  if(phase!==__codexLocalDictationLastPhase){
    __codexLocalDictationLastPhase=phase;
    console.info("[Claude Local Dictation]",snapshot);
  }
}
fD.subscribe(state=>{
  __codexLocalDictationNote(
    state.status==="error"?"error":
    state.status==="connecting"?(state.startIsWaiting?"pending":"connecting"):
    state.status==="recording"?"recording":
    state.finishingOwnerId!==null||state.drainPending?"finishing":"idle"
  );
});
async function __codexLocalDictationLoad(load){
  let timer;
  try{
    return await Promise.race([
      Promise.resolve().then(load),
      new Promise((_,reject)=>{timer=setTimeout(()=>{
        const error=new Error("Dictation machinery did not load in time");
        error.name="DictationLoadTimeout";
        reject(error);
      },15000);})
    ]);
  }finally{clearTimeout(timer);}
}
function __codexLocalDictationFailStart(session,reason){
  try{session.cancel(reason);}catch{}
  fD.getState().setError("无法启动听写，请重试。");
}
async function __codexLocalDictationStart(session,args,isCurrent){
  let timer;
  try{
    return await Promise.race([
      Promise.resolve().then(()=>session.start(...args)).then(()=>true),
      new Promise(resolve=>{timer=setTimeout(()=>{
        if(isCurrent()){
          __codexLocalDictationFailStart(session,"local_start_timeout");
        }
        resolve(false);
      },20000);})
    ]);
  }catch{
    if(isCurrent()){
      __codexLocalDictationFailStart(session,"local_start_error");
    }
    return false;
  }finally{clearTimeout(timer);}
}
`;

function count(source, value) {
  return source.split(value).length - 1;
}

function patchBundle(input, { anchors, replacements, runtime }) {
  const source = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
  if (anchors.some((anchor) => count(source, anchor) !== 1)) {
    throw new Error("Dictation startup asset does not match the expected client contract");
  }
  if (source.includes(patchMarker)) {
    if (
      count(source, patchMarker) !== 1 ||
      replacements.some(([original, replacement]) => count(source, original) !== 0 || count(source, replacement) !== 1) ||
      !source.endsWith(runtime)
    ) throw new Error("Dictation startup asset contains an unexpected existing patch");
    return Buffer.from(source);
  }
  let patched = source;
  for (const [original, replacement] of replacements) {
    if (count(patched, original) !== 1) throw new Error("Dictation startup asset has an ambiguous patch location");
    patched = patched.replace(original, replacement);
  }
  return Buffer.from(patched + runtime);
}

const recorderPatch = {
  anchors: ['async startWithStream(', "setupPcmCapture(){", 'this.scriptProcessorNode.onaudioprocess=e=>{'],
  replacements: [[resumeOriginal, resumeReplacement]],
  runtime: resumeRuntime,
};
const facadePatch = {
  anchors: [
    "async start(...e){let t=e[2],n=fD.getState()",
    'context:"voice machinery chunk load failed on dictation start()"',
    "a===sk&&(XS(null),fD.getState().startIsWaiting&&Vf.stop())",
  ],
  replacements: [
    [pendingOriginal, pendingReplacement],
    [loadOriginal, loadReplacement],
    [startOriginal, startReplacement],
  ],
  runtime: facadeRuntime,
};

function unpatchBundle(input, { anchors, replacements, runtime }) {
  const source = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
  if (!source.endsWith(runtime) || count(source, patchMarker) !== 1) {
    throw new Error("Dictation startup asset does not contain the expected patch");
  }
  let original = source.slice(0, source.length - runtime.length);
  if (anchors.some((anchor) => count(original, anchor) !== 1)) {
    throw new Error("Dictation startup asset patch is incomplete");
  }
  for (const [before, after] of replacements) {
    if (count(original, after) !== 1 || count(original, before) !== 0) {
      throw new Error("Dictation startup asset patch is ambiguous");
    }
    original = original.replace(after, before);
  }
  if (!patchBundle(original, { anchors, replacements, runtime }).equals(Buffer.from(source))) {
    throw new Error("Dictation startup asset patch cannot be reversed");
  }
  return Buffer.from(original, "utf8");
}

export function patchRecorderBundle(input) {
  return patchBundle(input, recorderPatch);
}

export function patchFacadeBundle(input) {
  return patchBundle(input, facadePatch);
}

const unpatchRecorderBundle = (input) => unpatchBundle(input, recorderPatch);
const unpatchFacadeBundle = (input) => unpatchBundle(input, facadePatch);

export const startupAssets = [
  { name: "cca745a7a-BZDG7lE7.js", patch: patchRecorderBundle, unpatch: unpatchRecorderBundle },
  { name: "shared-33-DE0321kK.js", patch: patchFacadeBundle, unpatch: unpatchFacadeBundle },
].map((asset) => ({
  ...asset,
  url: `${assetRoot}${asset.name}`,
  pathname: `/claude-ai/v2/assets/v1/${asset.name}`,
}));

export function isPatchedStartupAsset(pathname, input) {
  const asset = startupAssets.find((candidate) => candidate.pathname === pathname);
  if (!asset) return false;
  const body = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!body.includes(Buffer.from(patchMarker))) return false;
  try {
    return asset.patch(body).equals(body);
  } catch {
    return false;
  }
}

function pathsFor(cacheDir, asset) {
  const key = asset.url.replace(/^https:\/\//, "");
  const name = crypto.createHash("sha1").update(key).digest("hex");
  const backupDir = path.join(cacheDir, ".dictation-start-backup");
  return {
    key, body: path.join(cacheDir, name), meta: path.join(cacheDir, `${name}.json`),
    backupDir, backupBody: path.join(backupDir, name), backupMeta: path.join(backupDir, `${name}.json`),
  };
}

const simpleCacheMagic = Buffer.from("305c72a71b6dfbfc", "hex");
const simpleCacheEofMagic = Buffer.from("d8410d97456ffaf4", "hex");
const simpleCacheHeaderBytes = 24;
const simpleCacheEofBytes = 24;

export function extractElectronStartupAsset(bytes, asset) {
  if (bytes.length < simpleCacheHeaderBytes || !bytes.subarray(0, 8).equals(simpleCacheMagic)) return null;
  const keyLength = bytes.readUInt32LE(12);
  const start = simpleCacheHeaderBytes + keyLength;
  if (start > bytes.length) return null;
  // URL 也会出现在其他页面正文里，只认 Simple Cache 文件头声明的完整键。
  if (!bytes.subarray(simpleCacheHeaderBytes, start).equals(Buffer.from(`1/0/${asset.url}`))) return null;
  if (bytes.readUInt32LE(8) !== 5) throw new Error("Unsupported dictation startup Electron cache version");
  const footer = bytes.indexOf(simpleCacheEofMagic, start);
  const header = footer < 0 ? -1 : bytes.indexOf(Buffer.from("HTTP/1.1 200 OK\0"), footer + simpleCacheEofBytes);
  const length = header < 0 ? null : bytes.subarray(header).toString("latin1").match(/\0content-length: (\d+)\0/);
  if (!length || !Number.isSafeInteger(Number(length[1])) || start + Number(length[1]) !== footer) {
    throw new Error("Dictation startup asset has invalid Electron cache body bounds");
  }
  return bytes.subarray(start, footer);
}

function matchesSimpleCacheKey(filePath, expectedKey, headerBuf) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const need = simpleCacheHeaderBytes + expectedKey.length;
    const read = fs.readSync(fd, headerBuf, 0, need, 0);
    if (read < need) return false;
    if (!headerBuf.subarray(0, 8).equals(simpleCacheMagic)) return false;
    if (headerBuf.readUInt32LE(12) !== expectedKey.length) return false;
    return headerBuf.subarray(simpleCacheHeaderBytes, need).equals(expectedKey);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readElectronAsset(cacheDir, asset) {
  if (!fs.existsSync(cacheDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const matches = [];
  const expectedKey = Buffer.from(`1/0/${asset.url}`);
  // 先读 Simple Cache v5 文件头和键名比对，仅命中目标 URL 时才整文件读入，避免全目录数百 MB 读盘。
  const headerBuf = Buffer.allocUnsafe(simpleCacheHeaderBytes + expectedKey.length);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith("_0")) continue;
    const filePath = path.join(cacheDir, entry.name);
    if (!matchesSimpleCacheKey(filePath, expectedKey, headerBuf)) continue;
    let body;
    try {
      const bytes = fs.readFileSync(filePath);
      body = extractElectronStartupAsset(bytes, asset);
    } catch {
      // A partially written Electron cache entry can be ignored; fall back to
      // another valid entry or the download source.
      continue;
    }
    if (!body) continue;
    asset.patch(body);
    matches.push(body);
  }
  if (!matches.length) return null;
  if (matches.some((body) => !body.equals(matches[0]))) throw new Error("Multiple different dictation startup assets are cached");
  const body = matches[0];
  return { body, meta: cacheMetadata(asset.url.replace(/^https:\/\//, ""), body) };
}

function readCachedAsset(paths, asset, { backup }) {
  const bodyPath = backup ? paths.backupBody : paths.body;
  const metaPath = backup ? paths.backupMeta : paths.meta;
  if (!fs.existsSync(bodyPath)) return null;
  let body;
  try {
    body = fs.readFileSync(bodyPath);
  } catch {
    return null;
  }
  const marked = body.includes(Buffer.from(patchMarker));
  if (backup && marked) return null;
  let patched;
  let original = body;
  try {
    patched = asset.patch(body);
    if (marked) {
      if (!patched.equals(body)) return null;
      original = asset.unpatch(body);
    }
  } catch {
    return null;
  }
  const meta = readMeta(metaPath, paths.key, body);
  return {
    body,
    patched: marked ? body : patched,
    original,
    isPatched: marked,
    meta: meta ?? cacheMetadata(paths.key, original),
    metaValid: Boolean(meta),
  };
}

const defaultElectronCache = path.join(os.homedir(), "Library", "Application Support", "Claude", "Cache", "Cache_Data");

async function downloadAsset(asset, fetchAsset) {
  const response = await fetchAsset(asset.url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status !== 200) {
    throw new Error(`Dictation startup asset download failed: HTTP ${response.status}`);
  }
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 8 * 1024 * 1024) {
    throw new Error("Dictation startup asset download exceeds the size limit");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      throw new Error("Dictation startup asset download exceeds the size limit");
    }
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks, size);
  if (!body.length || body.length > 8 * 1024 * 1024) {
    throw new Error("Dictation startup asset download returned an invalid size");
  }
  const contentType = response.headers.get("content-type");
  if (!/^text\/javascript(?:;|$)|^application\/(?:javascript|ecmascript)(?:;|$)/i.test(contentType ?? "")) {
    throw new Error("Dictation startup asset download has an invalid content type");
  }
  return {
    body,
    meta: {
      status: 200,
      url: asset.url.replace(/^https:\/\//, ""),
      headers: {
        "content-type": contentType,
        "content-length": String(body.length),
        "cache-control": "no-store",
      },
    },
  };
}

async function sourceAsset({ electronCacheDir, fetchAsset, asset }) {
  const cached = readElectronAsset(electronCacheDir, asset);
  if (cached) return cached;
  return downloadAsset(asset, fetchAsset);
}

export async function applyStartupPatches({
  cacheDir = path.join(here, ".cache"),
  electronCacheDir = defaultElectronCache,
  fetchAsset = fetch,
} = {}) {
  // 先验证全部资源与备份，再写入，避免版本不匹配时留下部分补丁。
  const prepared = await Promise.all(startupAssets.map(async (asset) => {
    const paths = pathsFor(cacheDir, asset);
    const current = readCachedAsset(paths, asset, { backup: false });
    const backup = readCachedAsset(paths, asset, { backup: true });
    const source = backup ?? current ?? await sourceAsset({ electronCacheDir, fetchAsset, asset });
    // A valid patched local body can be reversed offline if the backup is missing.
    const original = source.original ?? source.body;
    const patched = source.patched ?? asset.patch(original);
    return { asset, paths, original, meta: source.meta, patched, current, backup };
  }));

  for (const { paths, original, meta, patched, current, backup } of prepared) {
    cleanupTemporaryFiles(paths.body);
    cleanupTemporaryFiles(paths.backupBody);
    if (!backup?.metaValid) writeAsset(paths.backupBody, paths.backupMeta, { body: original, meta });
    if (!current?.metaValid || !current.body.equals(patched)) {
      writeAsset(paths.body, paths.meta, { body: patched, meta });
    }
  }
  return prepared.map(({ asset, current, patched }) => ({
    asset: asset.name,
    status: current && current.isPatched && current.body.equals(patched) ? "already-patched" : "patched",
  }));
}

export function restoreStartupPatches({ cacheDir = path.join(here, ".cache") } = {}) {
  const prepared = startupAssets.map((asset) => {
    const paths = pathsFor(cacheDir, asset);
    const original = readCachedAsset(paths, asset, { backup: true });
    if (!original) throw new Error("Saved dictation startup asset is not the original version");
    asset.patch(original.body);
    return { paths, original };
  });
  for (const { paths, original } of prepared) {
    writeAsset(paths.body, paths.meta, { body: original.body, meta: original.meta });
  }
  return "restored";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !["--apply", "--restore"].includes(args[0])) throw new Error("Choose --apply or --restore");
    if (args[0] === "--apply" && process.env.CLAUDE_LOCAL_MODE !== "mock") {
      throw new Error("Applying dictation startup patches requires CLAUDE_LOCAL_MODE=mock");
    }
    const result = args[0] === "--apply" ? await applyStartupPatches() : restoreStartupPatches();
    console.log(`Claude local dictation startup assets: ${JSON.stringify(result)}`);
  } catch (error) {
    console.error(`Claude local dictation startup patch refused: ${error.message}`);
    process.exitCode = 1;
  }
}
