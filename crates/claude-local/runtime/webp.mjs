import { readFileSync } from "node:fs";
import { Worker, parentPort, workerData } from "node:worker_threads";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const invalid = "OpenAI Responses: 无法读取 WebP 图片，请重新截图或改用 PNG、JPEG。";
const tooLarge = "OpenAI Responses: WebP 图片过大或过多，请缩小图片或减少截图数量。";
const unavailable = "OpenAI Responses: 无法加载本地 WebP 转换器，请重启 ClaudeMom 或改用 PNG、JPEG。";
let codec;

function convert(url, remainingPixels) {
  const source = url.slice(url.indexOf(",") + 1);
  if (source.length > MAX_BYTES) throw new Error(tooLarge);
  if (/[^a-z0-9+/=\t\r\n ]/i.test(source)) throw new Error(invalid);
  const bytes = Buffer.from(source, "base64");
  if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WEBP" || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    throw new Error(invalid);
  }
  try {
    codec ??= new WebAssembly.Module(readFileSync(new URL("./webp-codec.wasm", import.meta.url)));
  } catch {
    throw new Error(unavailable);
  }
  // Reuse compiled code only. Memory and image data belong to this instance.
  const wasm = new WebAssembly.Instance(codec).exports;
  let pixels;
  try {
    const ptr = wasm.reserve(bytes.length);
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    pixels = wasm.transcode(Math.min(MAX_PIXELS, remainingPixels));
  } catch {
    throw new Error(invalid);
  }
  if (pixels < 0) throw new Error(tooLarge);
  if (!pixels) throw new Error(invalid);
  const jpeg = Buffer.from(wasm.memory.buffer, wasm.output(), wasm.output_len());
  return { pixels, url: JPEG_PREFIX + jpeg.toString("base64") };
}

export function convertWebpUrls(urls) {
  if (urls.length > 512) throw new Error(tooLarge);
  const seen = new Map();
  let pixels = 4 * MAX_PIXELS;
  let bytes = MAX_BYTES;
  return urls.map((url) => {
    if (!seen.has(url)) {
      const result = convert(url, pixels);
      pixels -= result.pixels;
      seen.set(url, result.url);
    }
    const jpeg = seen.get(url);
    bytes -= jpeg.length;
    if (bytes < 0) throw new Error(tooLarge);
    return jpeg;
  });
}

// Only inline WebP data enters this worker. Keep large images off the proxy's
// event loop and do not carry over gateway credentials or command-line hooks.
if (parentPort && workerData?.task === "claude-local-webp") {
  try {
    parentPort.postMessage({ urls: convertWebpUrls(workerData.urls) });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
}

function runWorker(urls, signal) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task: "claude-local-webp", urls }, env: {}, execArgv: [],
  });
  const cancel = () => void worker.terminate();
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(cancel, 30_000);
  return new Promise((resolve, reject) => {
    worker.once("message", (result) => result.error ? reject(new Error(result.error)) : resolve(result.urls));
    worker.once("error", () => reject(new Error(unavailable)));
    worker.once("exit", () => reject(new Error(unavailable)));
  }).finally(() => {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    cancel();
  });
}

// Bound peak decoder memory across concurrent gateway requests.
let queue = Promise.resolve();
export function convertWebpInWorker(urls, signal) {
  const result = queue.then(() => runWorker(urls, signal));
  queue = result.then(() => {}, () => {});
  return result;
}
