import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// The cache is shared with the proxy and other app instances. Only collect
// abandoned writes for this exact asset and its metadata.
export function cleanupTemporaryFiles(bodyPath) {
  const directory = path.dirname(bodyPath);
  const prefix = path.basename(bodyPath);
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
    if (!/^(?:\.json)?\.tmp-\d+-[0-9a-f]{8}$/.test(entry.name.slice(prefix.length))) continue;
    const file = path.join(directory, entry.name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {
      // A concurrent preparation may have already removed it.
    }
  }
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function writeAsset(bodyPath, metaPath, { body, meta }) {
  const headers = { ...meta.headers, "content-length": String(body.length) };
  writeFileAtomic(bodyPath, body);
  writeFileAtomic(metaPath, `${JSON.stringify({ ...meta, headers })}\n`);
}

export function readMeta(file, key, body) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    if (meta?.status === 200 && meta.url === key && !meta.headers?.["content-encoding"] &&
        /^(?:text\/javascript|application\/(?:javascript|ecmascript))(?:;|$)/i.test(meta.headers?.["content-type"]) &&
        meta.headers["content-length"] === String(body.length)) return meta;
  } catch {}
  return null;
}

export function cacheMetadata(key, body) {
  return {
    status: 200, url: key,
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
    },
  };
}
