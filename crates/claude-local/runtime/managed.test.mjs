import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { all, asBool, asInt, asMsg, asStr, decode, frame, get, ld, vi } from "./rpc.mjs";
import { createOfficialAssets, loadCoworkSystemPrompt, loadGatedMessages } from "./official-assets.mjs";
import { createGatewayStreamParser, createStateStore, dropUnroutedModels, estimateMessageTokens, gatewayBetaHeader, gatewayBody, gatewayHttpError, isLocalNetworkHost, isPrivateFile, gatewayModel, gatewayTarget, localSessionKey, mergePoolModels, modelLabel, modelSelectors, modelWindow, normalizeCurrentUserAccess, opencodeSessionHeaders, planProfile, requestSessionId, runtimeConfig, withConversationCache } from "./runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const testCaDir = process.env.CLAUDE_LOCAL_TEST_CA_DIR || path.join(here, "ca");
const modelIds = ["alpha/claude-opus-4-6", "beta/gpt-6", "gamma/grok-4", "alpha/shared", "beta/shared"];
const modelWindows = {
  [modelIds[0]]: 1_000_000, [modelIds[1]]: 1_100_000, [modelIds[2]]: 256_000,
  [modelIds[3]]: 128_000, [modelIds[4]]: 512_000,
};
let root;
let gateway;
let gatewayPort;
let service;
const received = [];

function writeAsar(resourcesDir, members, archiveName = "ion-dist.asar") {
  const tree = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [member, source] of Object.entries(members)) {
    const parts = member.split("/");
    let directory = tree.files;
    for (const part of parts.slice(0, -1)) {
      directory[part] ??= { files: {} };
      directory = directory[part].files;
    }
    if (source && typeof source === "object" && !Buffer.isBuffer(source) && source.unpacked) {
      directory[parts.at(-1)] = { size: source.size ?? 0, unpacked: true };
      continue;
    }
    const body = Buffer.from(source);
    directory[parts.at(-1)] = { size: body.length, offset: String(offset) };
    bodies.push(body);
    offset += body.length;
  }
  const json = Buffer.from(JSON.stringify(tree));
  const paddedJsonSize = Math.ceil(json.length / 4) * 4;
  const headerSize = 8 + paddedJsonSize;
  const payloadStart = 8 + headerSize;
  const prefix = Buffer.alloc(payloadStart);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(4 + paddedJsonSize, 8);
  prefix.writeUInt32LE(json.length, 12);
  json.copy(prefix, 16);
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, archiveName), Buffer.concat([prefix, ...bodies]));
}

async function request(instance, pathname, { host, body, type = "application/json", method = body === undefined ? "GET" : "POST", extraHeaders = {}, auth = true, signal } = {}) {
  const raw = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const headers = {
    ...(raw ? { "content-type": type, "content-length": raw.length } : {}),
    ...(!host && auth && pathname !== "/__codex_claude_local/health" ? { authorization: "Bearer test-local-gateway-token" } : {}),
    ...extraHeaders,
  };
  let agent;
  if (host) {
    const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: `${host}:443` });
    connect.end();
    const [response, socket] = await once(connect, "connect");
    assert.equal(response.statusCode, 200);
    const secure = tls.connect({ socket, servername: host, ca: fs.readFileSync(path.join(testCaDir, "ca.pem")) });
    await once(secure, "secureConnect");
    agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => secure;
  }
  try {
    return await new Promise((resolve, reject) => {
      const req = (host ? https : http).request({
        hostname: host || "127.0.0.1", port: host ? 443 : instance.port,
        path: pathname, method, headers, signal, ...(agent ? { agent } : {}),
      }, (res) => {
        const chunks = [];
        res.on("error", reject);
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          resolve({
            status: res.statusCode, bytes,
            headers: res.headers,
            json: String(res.headers["content-type"]).includes("json") ? JSON.parse(bytes.toString("utf8")) : null,
          });
        });
      });
      req.on("error", (error) => reject(new Error(`${method} ${pathname}: ${error.message}\n${service?.output?.() ?? ""}`)));
      req.end(raw);
    });
  } finally {
    agent?.destroy();
  }
}

async function start(extra = {}, runtimeDir = path.join(root, "runtime")) {
  const instanceId = `managed-test-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const ready = extra.CLAUDE_LOCAL_READY_FILE ?? path.join(root, `ready-${instanceId}.json`);
  const child = spawn(process.execPath, [path.join(runtimeDir, "proxy.mjs"), "--port", "0", "--mode", "mock", "--log", "0", "--ca", testCaDir], {
    env: {
      ...process.env,
      CLAUDE_LOCAL_MANAGED: "1",
      CLAUDE_LOCAL_DESKTOP_RESOURCES: path.join(root, "desktop-resources"),
      CLAUDE_LOCAL_READY_FILE: ready,
      CLAUDE_LOCAL_INSTANCE_ID: instanceId,
      CLAUDE_LOCAL_STATE_FILE: path.join(root, "state.json"),
      CLAUDE_LOCAL_ARTIFACT_ROOT: path.join(root, "artifacts"),
      CLAUDE_LOCAL_FRAME_ROOT: path.join(root, "frame-runtime"),
      CLAUDE_LOCAL_SKILLS_ROOT: path.join(root, "skills"),
      CLAUDE_LOCAL_SKILLS_SOURCES: "[]",
      CLAUDE_LOCAL_CACHE_DIR: path.join(root, "cache"),
      CLAUDE_LOCAL_WEB_I18N_DIR: path.join(root, "catalogs"),
      CLAUDE_LOCAL_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}/gw/desktop`,
      CLAUDE_LOCAL_GATEWAY_KEY: "test-local-gateway-token",
      CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0],
      CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
      CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify(modelWindows),
      CLAUDE_LOCAL_LOCALIZATION: "1",
      CLAUDE_LOCAL_VOICE_INPUT: "0",
      CLAUDE_LOCAL_DISABLE_LIVE_SYNC: "1",
      CLAUDE_LOCAL_COMPUTER_USE: "0",
      CLAUDE_LOCAL_BACKGROUND_MODE: "0",
      ...extra,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
  for (let count = 0; count < 500; count++) {
    if (child.exitCode !== null) throw new Error(`Managed fixture exited: ${output}`);
    try {
      const receipt = JSON.parse(fs.readFileSync(ready, "utf8"));
      if (receipt.instanceId === instanceId) {
        assert.equal(receipt.pid, child.pid);
        assert.ok(receipt.port > 0);
        return { ...receipt, readyFile: ready, child, closed, output: () => output };
      }
    } catch {}
    await delay(10);
  }
  child.kill("SIGTERM");
  await closed;
  throw new Error(`Managed fixture did not become ready: ${output}`);
}

async function stop(instance, signal = false) {
  if (!instance || instance.child.exitCode !== null) return;
  if (signal) instance.child.kill("SIGTERM");
  else instance.child.stdin.end();
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Managed fixture did not exit\n${instance.output()}`)), 5000);
  });
  try {
    const result = await Promise.race([instance.closed, timedOut]);
    assert.equal(result[0], 0);
  } catch (error) {
    if (instance.child.exitCode === null) {
      instance.child.kill("SIGKILL");
      await Promise.race([instance.closed, delay(1000)]);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function closeServer(server) {
  if (!server) return;
  server.closeAllConnections?.();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

const header = (conv) => ld(1, Buffer.concat([ld(1, Buffer.concat([ld(1, "test-session"), vi(2, 1)])), ld(2, conv)]));
const send = (conv, prompt, model) => Buffer.concat([
  header(conv),
  ld(2, Buffer.concat([
    ld(1, `user-${crypto.randomUUID()}`), ld(2, `assistant-${crypto.randomUUID()}`), ld(3, prompt),
    ...(model ? [ld(7, ld(2, model))] : []),
  ])),
]);

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-managed-"));
  writeAsar(path.join(root, "desktop-resources"), {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><link rel="preload" href="/assets/v1/main.js"><script>window.fixtureAppStarted = true;</script><script type="module" src="/assets/v1/main.js"></script></head><body><div id="root"></div></body></html>',
    "frame-shell.html": '<!doctype html><html><head><meta charset="UTF-8"></head><body><div id="frame-slot"></div></body></html>',
    "assets/v1/main.js": "export const localOfficialAsset = true;",
    "i18n/en-US.json": JSON.stringify({ greeting: "Hello" }),
    "i18n/dynamic/en-US.json": JSON.stringify({ dynamic: "Hello" }),
    "i18n/frame-shell/en-US.json": JSON.stringify({ frameShellTitle: "Artifacts" }),
    "images/icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    "audio/tone.mp3": Buffer.from([0x49, 0x44, 0x33]),
  });
  fs.mkdirSync(path.join(root, "runtime", "scripts"), { recursive: true });
  for (const file of ["proxy.mjs", "conversation-service.mjs", "rpc.mjs", "runtime.mjs", "gateway.mjs", "responses.mjs", "webp.mjs", "webp-codec.wasm", "official-assets.mjs", "extensions.mjs", "page-api.mjs", "ext-backend.mjs", "ext-backend-runner.mjs", "plugins.mjs", "connectors.mjs", "projects.mjs", "code-projects.mjs", "hearthbot-mcp.mjs", "memory.mjs", "magpie-artifacts.mjs", "session-handoff.mjs", "skills.mjs", "artifacts.mjs", "remote-bridge.mjs", "remote-ui.html", "scripts/dictation-cache.mjs", "scripts/patch-dictation-start.mjs"]) {
    fs.copyFileSync(path.join(here, file), path.join(root, "runtime", file));
  }
  fs.copyFileSync(
    path.join(here, "../assets/localization/page-shim.js"),
    path.join(root, "runtime", "page-shim.js"),
  );
  fs.mkdirSync(path.join(root, "runtime", "mock", "api"), { recursive: true });
  fs.writeFileSync(path.join(root, "runtime", "mock", "bootstrap.json"), JSON.stringify({ privateFixture: "must-not-leak" }));
  fs.writeFileSync(path.join(root, "runtime", "mock", "api", "account_profile.json"), JSON.stringify({ privateFixture: "must-not-leak" }));
  fs.mkdirSync(path.join(root, "catalogs"), { recursive: true });
  fs.writeFileSync(path.join(root, "catalogs", "zh-Hans.json"), JSON.stringify({ message: "translated" }));
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  fs.writeFileSync(path.join(root, "cache", "private-recorded.json"), JSON.stringify({ url: "claude.ai/edge-api/bootstrap", status: 200 }));
  fs.writeFileSync(path.join(root, "cache", "private-recorded"), JSON.stringify({ privateFixture: "must-not-leak" }));
  const oldLoginKey = crypto.createHash("sha1").update("claude.ai/login").digest("hex");
  fs.writeFileSync(path.join(root, "cache", oldLoginKey), "<html>stale private login shell</html>");
  fs.writeFileSync(path.join(root, "cache", `${oldLoginKey}.json`), JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: "claude.ai/login" }));
  gateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    received.push({ path: req.url, headers: req.headers, raw, body: raw ? JSON.parse(raw) : null });
    // 用最后一条用户消息挑选上游的「坏」行为，模拟各家网关不规范的回法。
    const last = raw ? JSON.parse(raw).messages?.at(-1)?.content : null;
    if (last === "case:http-401") {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
    }
    if (last === "case:stream-error") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
    }
    if (last === "case:crlf") {
      // CRLF 分隔、`\r` 和 `\n` 落在两个包里、中文字符被拆开、最后不发 message_stop。
      const text = Buffer.from('event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"换行"}}\r\n\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":" ok"}}\r\n\r\n');
      const split = text.indexOf("换") + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(text.subarray(0, split));
      res.write(text.subarray(split, text.indexOf("\r\n\r\n") + 1));
      return res.end(text.subarray(text.indexOf("\r\n\r\n") + 1));
    }
    if (last === "case:json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "whole json reply" }] }));
    }
    if (last === "case:thinking") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先分析约束"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"最终回答"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n');
      return res.end('data: {"type":"message_stop"}\n\n');
    }
    if (last === "case:slow-stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"执行中..."}}\n\n');
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.end('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n\ndata: {"type":"message_stop"}\n\n');
        }
      }, 15000);
      req.on("close", () => clearTimeout(timer));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"gateway reply"}}\n\ndata: {"type":"message_stop"}\n\n');
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  gatewayPort = gateway.address().port;
  service = await start();
});

after(async () => {
  try {
    await stop(service);
  } finally {
    http.globalAgent.destroy();
    await closeServer(gateway);
  }
});

test("managed startup retries a temporarily locked ready file before any client connects", async () => {
  const hook = path.join(root, "lock-ready.cjs");
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.env.CLAUDE_LOCAL_READY_FILE) {
        fs.renameSync = rename;
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      }
      return rename(from, to);
    };
  `);
  const instance = await start({ NODE_OPTIONS: `--require=${JSON.stringify(hook)}` });
  try {
    const health = await request(instance, "/__codex_claude_local/health");
    assert.equal(health.json.instanceId, instance.instanceId);
    assert.match(instance.output(), /EPERM/);
    assert.doesNotMatch(instance.output(), /test-local-gateway-token/);
  } finally {
    await stop(instance);
  }
});

test("installed templates skip cache enumeration while explicit recordings retain cached translations", async () => {
  const runtimeDir = path.join(root, "cache-test-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  const cache = path.join(runtimeDir, ".cache");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "locale.json"), JSON.stringify({ url: "claude.ai/i18n/s/zh-Hans.json?v=1", status: 200 }));
  fs.writeFileSync(path.join(cache, "locale"), JSON.stringify({ message: "recorded" }));
  const hook = path.join(root, "track-cache.cjs");
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const list = fs.readdirSync;
    fs.readdirSync = (dir, ...args) => {
      if (require('node:path').basename(dir) === '.cache') fs.writeFileSync(dir + '.scanned', '1');
      return list(dir, ...args);
    };
  `);
  for (const explicit of [false, true]) {
    const instance = await start({
      NODE_OPTIONS: `--require=${JSON.stringify(hook)}`,
      CLAUDE_LOCAL_CACHE_DIR: cache,
      CLAUDE_LOCAL_RECORDED_DIR: explicit ? runtimeDir : "",
    }, runtimeDir);
    try {
      assert.equal(fs.existsSync(`${cache}.scanned`), explicit);
      const catalog = await request(instance, "/i18n/s/zh-Hans.json", { host: "claude.ai" });
      assert.equal(catalog.json.message, explicit ? "recorded" : "translated");
    } finally {
      await stop(instance);
    }
  }
});

test("managed readiness reports an assigned port and health polling is not client traffic", async () => {
  const first = await request(service, "/__codex_claude_local/health");
  const second = await request(service, "/__codex_claude_local/health");
  assert.equal(first.json.instanceId, service.instanceId);
  assert.equal(first.json.pid, service.child.pid);
  assert.equal(first.json.port, service.port);
  assert.equal(first.json.lastClientAt, null);
  assert.equal(second.json.lastClientAt, null);
  assert.equal(Object.hasOwn(first.json, "token"), false);
  if (process.platform !== "win32") assert.equal(fs.statSync(service.readyFile).mode & 0o777, 0o600);
  await request(service, "/api/bootstrap", { host: "claude.ai" });
  const active = await request(service, "/__codex_claude_local/health");
  assert.equal(typeof active.json.lastClientAt, "string");
});

test("fresh managed profile serves the installed official shell and bounded ASAR resources", async () => {
  const resources = createOfficialAssets(path.join(root, "desktop-resources"));
  assert.equal(resources.buildId, "fixture-build");
  assert.deepEqual(resources.i18nLocales, ["en-US"]);
  assert.equal(resources.read("/assets/%2e%2e%2fi18n/s/zh-Hans.json"), null);
  assert.equal(resources.read("/assets%2fv1/main.js"), null);
  resources.close();

  const shell = await request(service, "/new", { host: "claude.ai" });
  assert.equal(shell.status, 200);
  const shellHtml = shell.bytes.toString("utf8");
  assert.match(shellHtml, /data-build-id="fixture-build"/);
  assert.doesNotMatch(shellHtml, /stale private login shell/);
  assert.match(shellHtml, /<meta name="i18n-catalogs" data-i18n-catalogs="en-US:local\.local,zh-Hans:local\.local">/);
  // 前端按 locale:基础.动态 两段解析版本号（三段会整张表解析失败，界面退回英文）。
  const catalogs = shellHtml.match(/data-i18n-catalogs="([^"]+)"/)[1].split(",");
  assert.ok(catalogs.every((entry) => /^([\w-]+):([\w-]+)\.([\w-]+)$/.test(entry)), catalogs.join(","));
  const shimIndex = shellHtml.indexOf('<script src="/__codex_plus/claude-localization.js"></script>');
  const firstAppScript = shellHtml.indexOf("<script>");
  assert.ok(shellHtml.indexOf('name="i18n-catalogs"') < firstAppScript);
  assert.ok(shimIndex > shellHtml.indexOf('<meta charset="UTF-8">'));
  assert.ok(shimIndex < firstAppScript);
  assert.equal(shell.headers["content-security-policy"], undefined);

  const shim = await request(service, "/__codex_plus/claude-localization.js", { host: "claude.ai" });
  assert.equal(shim.status, 200);
  assert.equal(shim.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(shim.headers["x-content-type-options"], "nosniff");
  assert.equal(shim.headers["cache-control"], "no-store");
  assert.deepEqual(shim.bytes, fs.readFileSync(path.join(root, "runtime", "page-shim.js")));
  assert.match(shim.bytes.toString("utf8"), /spa:locale/);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", {
    host: "claude.ai", method: "HEAD",
  })).status, 200);
  assert.equal((await request(service, "/__codex_plus/other.js", { host: "claude.ai" })).status, 404);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", {
    host: "claude.ai", method: "POST", body: {},
  })).status, 404);

  const route = await request(service, "/settings/general", { host: "claude.ai" });
  assert.equal(route.status, 200);
  const routeHtml = route.bytes.toString("utf8");
  assert.match(routeHtml, /data-build-id="fixture-build"/);
  assert.equal([...routeHtml.matchAll(/<script src="\/__codex_plus\/claude-localization\.js"><\/script>/g)].length, 1);
  const customize = await request(service, "/customize/skills/yours", { host: "claude.ai" });
  assert.equal(customize.status, 200);
  assert.doesNotMatch(customize.bytes.toString("utf8"), /__claudemom\/cli-skills|claudemom-cli-skills/);

  for (const [host, pathname] of [
    ["claude.ai", "/i18n/zh-Hans.json?v=1.1"],
    ["claude.ai", "/i18n/dynamic/zh-Hans.json?v=1.1"],
    ["assets-proxy.anthropic.com", "/claude-ai/v2/i18n/zh-Hans.json?v=1.1"],
    ["assets-proxy.anthropic.com", "/claude-ai/v2/i18n/dynamic/zh-Hans.json?v=1.1"],
  ]) {
    const catalog = await request(service, pathname, { host });
    assert.equal(catalog.status, 200, `${host}${pathname}: ${catalog.bytes.toString("utf8").slice(0, 160)}`);
    assert.deepEqual(catalog.json, host === "claude.ai" && pathname.includes("/dynamic/")
      || host === "assets-proxy.anthropic.com" && pathname.includes("/dynamic/")
      ? {}
      : { message: "translated" });
    assert.equal(host === "assets-proxy.anthropic.com" ? catalog.headers["access-control-allow-origin"] : undefined,
      host === "assets-proxy.anthropic.com" ? "*" : undefined);
  }

  const asset = await request(service, "/assets/v1/main.js", { host: "claude.ai" });
  assert.equal(asset.status, 200);
  assert.equal(asset.bytes.toString("utf8"), "export const localOfficialAsset = true;");
  assert.match(asset.bytes.toString("utf8"), /localOfficialAsset/);
  const cdnAsset = await request(service, "/claude-ai/v2/assets/v1/main.js", { host: "assets-proxy.anthropic.com" });
  assert.equal(cdnAsset.status, 200);
  assert.equal(cdnAsset.bytes.toString("utf8"), asset.bytes.toString("utf8"));
  const missing = await request(service, "/assets/v1/missing.js", { host: "claude.ai" });
  assert.equal(missing.status, 404);

  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.gated_imports_build_id, "fixture-build");
});

test("installed template fetches the first shell through the configured upstream proxy, then replays it", async () => {
  // 后端 install_assets 会写入内嵌模板（mock/.codex-plus-template）：模板数据配线上外壳写穿缓存。
  // 受限地区直连 claude.ai 会被 302，首次抓外壳要经后端传入的出站代理（CONNECT 隧道）。
  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  upstreamProxy.unref();
  const runtimeDir = path.join(root, "template-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  const env = {
    CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  };
  const fresh = await start(env, runtimeDir);
  try {
    const shell = await request(fresh, "/settings/general", { host: "claude.ai" });
    assert.notEqual(shell.status, 200, "代理拒绝时不能假装拿到了外壳");
    assert.deepEqual(connects, ["claude.ai:443"], "首次外壳经出站代理去 claude.ai");
  } finally {
    await stop(fresh);
  }

  // 录制（或已写穿）的外壳在场时直接回放，不再联网。
  connects.length = 0;
  const shellKey = crypto.createHash("sha1").update("claude.ai/epitaxy").digest("hex");
  fs.mkdirSync(path.join(runtimeDir, ".cache"), { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, ".cache", shellKey), `<html data-build-id="recorded">${"x".repeat(5000)}</html>`);
  fs.writeFileSync(path.join(runtimeDir, ".cache", `${shellKey}.json`), JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: "claude.ai/epitaxy" }));
  const recorded = await start(env, runtimeDir);
  try {
    const shell = await request(recorded, "/settings/general", { host: "claude.ai" });
    assert.equal(shell.status, 200);
    assert.match(shell.bytes.toString("utf8"), /data-build-id="recorded"/);
    assert.deepEqual(connects, []);
  } finally {
    await stop(recorded);
    upstreamProxy.close();
  }
});

test("outbound CONNECT TLS failures leave the managed proxy healthy", async () => {
  const sockets = new Set();
  let failure = "invalid";
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (_req, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("data", () => {
      if (failure === "invalid") socket.end("invalid TLS response");
      else socket.destroy();
    });
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  let instance;
  try {
    instance = await start({
      CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
    });
    for (failure of ["invalid", "closed"]) {
      const response = await request(instance, `/tls-${failure}.bin`, { host: "downloads.claude.ai" });
      assert.equal(response.status, 502);
      const health = await request(instance, "/__codex_claude_local/health");
      assert.equal(health.status, 200);
      assert.equal(health.json.pid, instance.child.pid);
      assert.equal(instance.child.exitCode, null, instance.output());
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    try {
      await stop(instance);
    } finally {
      await closeServer(upstreamProxy);
    }
  }
});

test("cancelling an upstream request closes pending CONNECT and TLS sockets", async () => {
  const upstreamProxy = http.createServer();
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  let socket;
  try {
    for (const phase of ["connect", "tls"]) {
      const connected = once(upstreamProxy, "connect");
      const controller = new AbortController();
      const response = request(instance, `/pending-${phase}.bin`, { host: "downloads.claude.ai", signal: controller.signal });
      [, socket] = await connected;
      socket.on("error", () => {});
      socket.once("end", () => socket.end());
      const closed = once(socket, "close").then(() => true);
      if (phase === "tls") {
        const handshake = once(socket, "data");
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        await handshake;
      }
      socket.resume();
      controller.abort();
      await assert.rejects(response, /aborted/);
      assert.equal(await Promise.race([closed, delay(1000).then(() => false)]), true, `cancelled ${phase} socket must close\n${instance.output()}`);
      assert.equal((await request(instance, "/__codex_claude_local/health")).status, 200);
    }
  } finally {
    socket?.destroy();
    try {
      await stop(instance);
    } finally {
      await closeServer(upstreamProxy);
    }
  }
});

test("an upstream CONNECT timeout closes its socket and leaves health available", async () => {
  const upstreamProxy = http.createServer();
  const connected = once(upstreamProxy, "connect");
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  let socket;
  try {
    const response = request(instance, "/connect-timeout.bin", { host: "downloads.claude.ai" });
    [, socket] = await connected;
    socket.on("error", () => {});
    socket.once("end", () => socket.end());
    socket.resume();
    const closed = once(socket, "close").then(() => true);
    const result = await response;
    assert.equal(result.status, 502);
    assert.match(result.bytes.toString("utf8"), /upstream proxy timeout/);
    assert.equal(await Promise.race([closed, delay(1000).then(() => false)]), true);
    assert.equal((await request(instance, "/__codex_claude_local/health")).status, 200);
  } finally {
    socket?.destroy();
    try {
      await stop(instance);
    } finally {
      await closeServer(upstreamProxy);
    }
  }
});

test("installed templates come in recorded versions and the chosen one is used, newest by default", async () => {
  const runtimeDir = path.join(root, "versioned-template-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  const mock = path.join(runtimeDir, "mock");
  fs.rmSync(mock, { recursive: true, force: true });
  fs.mkdirSync(mock, { recursive: true });
  fs.writeFileSync(path.join(mock, ".codex-plus-template"), "");
  for (const [build, time] of [["older-build", 1794046356], ["newer-build", 1794603257]]) {
    fs.mkdirSync(path.join(mock, build, "api"), { recursive: true });
    fs.writeFileSync(path.join(mock, build, "bootstrap.json"), JSON.stringify({ gated_imports_build_id: build, gated_imports: {} }));
    fs.writeFileSync(path.join(mock, build, "shell.html"),
      `<!doctype html><html data-build-id="${build}" data-build-timestamp="${time}"><head></head><body>${build} ${"s".repeat(5000)}</body></html>`);
  }
  const served = async (extra) => {
    const instance = await start({ CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"), ...extra }, runtimeDir);
    try {
      const bootstrap = (await request(instance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
      const shell = (await request(instance, "/new", { host: "claude.ai", extraHeaders: { accept: "text/html" } })).bytes.toString("utf8");
      return { bootstrap: bootstrap.gated_imports_build_id, shell: shell.match(/data-build-id="([^"]+)"/)?.[1] };
    } finally {
      await stop(instance);
    }
  };
  assert.deepEqual(await served({}), { bootstrap: "newer-build", shell: "newer-build" }, "没选时用最新的");
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "older-build" }), { bootstrap: "older-build", shell: "older-build" });
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "retired-build" }), { bootstrap: "newer-build", shell: "newer-build" }, "选的版本下架了就用最新的");
  assert.deepEqual(await served({ CLAUDE_LOCAL_TEMPLATE: "../older-build" }), { bootstrap: "newer-build", shell: "newer-build" }, "只认版本目录名");
});

test("free-tier recorded templates unlock merged pool models and matched native models across all selectors", async () => {
  const runtimeDir = path.join(root, "unlocked-template-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  const mock = path.join(runtimeDir, "mock");
  fs.rmSync(mock, { recursive: true, force: true });
  fs.mkdirSync(mock, { recursive: true });
  fs.writeFileSync(path.join(mock, ".codex-plus-template"), "");
  fs.cpSync(path.join(here, "mock-templates", "a4ced7f85b"), path.join(mock, "a4ced7f85b"), { recursive: true });
  const pool = ["alpha/claude-opus-4-6", "claude-opus-4-6"];
  const instance = await start({
    CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"),
    CLAUDE_LOCAL_GATEWAY_MODEL: pool[0],
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(pool),
  }, runtimeDir);
  try {
    const bootstrap = (await request(instance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
    for (const surface of ["chat", "code", "cc", "ccr", "ccd", "cowork"]) {
      const selector = bootstrap.model_selector_config.find((entry) => entry.id === surface);
      assert.ok(selector, surface);
      assert.deepEqual(selector.models.map((entry) => entry.id).sort(), [...pool].sort(), surface);
      for (const entry of selector.models) {
        assert.equal(entry.disabled, false, `${surface}:${entry.id}.disabled`);
        assert.equal(entry.disabled_reason, null, `${surface}:${entry.id}.disabled_reason`);
        for (const forbidden of [
          "selection_notice",
          "badge",
          "tooltip",
          "notice",
          "notice_text",
          "inactive",
          "min_claude_code_version",
          "required_plan",
        ]) {
          assert.equal(entry[forbidden], undefined, `${surface}:${entry.id}.${forbidden}`);
        }
      }
    }
    for (const available of bootstrap.claude_ai_available_models.models) {
      assert.equal(available.minimum_tier, "free", available.model_id);
    }
  } finally {
    await stop(instance);
  }
});

test("installed template with its own shell never serves an online or cached shell of another build", async () => {
  // 新用户没有缓存时会从 claude.ai 拉到当前线上版本，与按旧版本录制的模板对不上（界面错乱、Code 页卡住）。
  // 模板自带同一次录制的外壳时，主站页面导航一律用它；已经缓存了线上新版本的老用户也恢复。
  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const runtimeDir = path.join(root, "template-shell-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "shell.html"), `<!doctype html><html data-build-id="template-build"><head></head><body>${"t".repeat(5000)}</body></html>`);
  // 缓存里已经有线上新版本的外壳（之前没有模板外壳时写穿的）。
  const cacheDir = path.join(runtimeDir, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const key of ["claude.ai/epitaxy", "claude.ai/login"]) {
    const file = path.join(cacheDir, crypto.createHash("sha1").update(key).digest("hex"));
    fs.writeFileSync(file, `<html data-build-id="online-build">${"o".repeat(5000)}</html>`);
    fs.writeFileSync(`${file}.json`, JSON.stringify({ status: 200, headers: { "content-type": "text/html" }, url: key }));
  }
  const instance = await start({
    CLAUDE_LOCAL_CACHE_DIR: cacheDir,
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  }, runtimeDir);
  try {
    for (const pathname of ["/new", "/epitaxy", "/settings/general", "/chat/abc"]) {
      // Claude 加载主界面 /epitaxy 时 Accept 不带 text/html：两种都要用模板外壳。
      for (const accept of ["text/html", "*/*"]) {
        const shell = await request(instance, pathname, { host: "claude.ai", extraHeaders: { accept } });
        assert.equal(shell.status, 200, `${pathname} (${accept})`);
        assert.match(shell.bytes.toString("utf8"), /data-build-id="template-build"/, `${pathname} (${accept})`);
      }
    }
    const root302 = await request(instance, "/", { host: "claude.ai", extraHeaders: { accept: "text/html" } });
    assert.equal(root302.status, 302);
    // 接口请求不受影响。
    const bootstrap = await request(instance, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(bootstrap.status, 200);
    assert.ok(bootstrap.json);
    assert.deepEqual(connects, [], "模板自带外壳时不去线上抓");
  } finally {
    try {
      await stop(instance);
    } finally {
      await closeServer(upstreamProxy);
    }
  }
});

test("upstream fetches share a bounded, reused connection pool through the upstream proxy", async () => {
  // 首次启动要补拉上千个资源：之前每个请求单独 CONNECT 一条隧道，代理软件里刷出上千条 node 连接。
  const tlsServer = https.createServer({
    key: fs.readFileSync(path.join(testCaDir, "server.key")),
    cert: fs.readFileSync(path.join(testCaDir, "server.crt")),
  }, async (req, res) => {
    await delay(20);
    res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
    res.end(`// ${req.url}`);
  });
  tlsServer.listen(0, "127.0.0.1");
  await once(tlsServer, "listening");
  const connects = [];
  const tunnelSockets = new Set();
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket, head) => {
    connects.push(req.url);
    tunnelSockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => tunnelSockets.delete(socket));
    const target = net.connect(tlsServer.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_CACHE_DIR: path.join(root, "pool-cache"),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
    NODE_EXTRA_CA_CERTS: path.join(testCaDir, "ca.pem"),
  });
  try {
    // 本机资源包里没有的 CDN 资源会转发上游。
    const fetchAsset = (name) => request(instance, `/claude-ai/v2/assets/v1/${name}.js`, { host: "assets-proxy.anthropic.com" });
    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => fetchAsset(`burst-${i}`)));
    for (const [i, response] of burst.entries()) {
      assert.equal(response.status, 200);
      assert.equal(response.bytes.toString("utf8"), `// /claude-ai/v2/assets/v1/burst-${i}.js`);
    }
    assert.ok(connects.length <= 16, `60 个并发请求开了 ${connects.length} 条隧道，应不超过 16`);
    assert.ok(connects.every((target) => target === "assets-proxy.anthropic.com:443"));
    const opened = connects.length;
    for (let i = 0; i < 40; i++) assert.equal((await fetchAsset(`later-${i}`)).status, 200);
    assert.equal(connects.length, opened, "之后的请求复用已有连接，不再新开隧道");
    // 同一条复用的连接上跑过几十个请求，不能每次都往 socket 上叠监听器（#16 看到过这个警告）。
    assert.equal(instance.output().includes("MaxListenersExceededWarning"), false, instance.output());
  } finally {
    for (const socket of tunnelSockets) socket.destroy();
    try {
      await stop(instance);
    } finally {
      await Promise.all([closeServer(upstreamProxy), closeServer(tlsServer)]);
    }
  }
});

test("loadCoworkSystemPrompt extracts the cowork prompt from app.asar", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-app-"));
  try {
    fs.writeFileSync(path.join(dir, "app.asar"), [
      ' '.repeat(1024 * 1024 - 24),
      'var t = `<application_details>\\nClaude is operating as an agent inside the Claude desktop app.\\nUse \\`file tools\\`.\\nLiteral: \\\\n and \\${text}. \\u2192 \\u{1F600}\\n</application_details>`;',
      "module.exports = t;",
    ].join("\n"));
    assert.equal(
      loadCoworkSystemPrompt(dir),
      [
        "<application_details>",
        "Claude is operating as an agent inside the Claude desktop app.",
        "Use `file tools`.",
        "Literal: \\n and ${text}. → 😀",
        "</application_details>",
      ].join("\n"),
    );

    // Claude Desktop 19.x splits constant string fragments into a sibling Vite chunk under .vite/build/
    writeAsar(dir, {
      ".vite/build/index.chunk-strings.js": [
        '(function(exports){"use strict";try{var e=typeof window<"u"?window:globalThis}catch{}',
        'var e="First \\"quoted\\" note.",t=`Second line\\nwith \\`tick\\`.`;exports.n=e,exports.t=t;',
        "})(exports);",
      ].join(""),
      ".vite/build/index.chunk-prompt.js": [
        '(function(exports,require){"use strict";const e=require("./index.chunk-helper.js"),t=require("./index.chunk-strings.js");',
        'var r=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app.\\n\\n${t.n}\\n\\n${t.t}\\n</application_details>`;',
        "})(exports,require);",
      ].join(""),
    }, "app.asar");
    assert.equal(
      loadCoworkSystemPrompt(dir),
      [
        "<application_details>",
        "Claude is operating as an agent inside the Claude desktop app.",
        "",
        'First "quoted" note.',
        "",
        "Second line",
        "with `tick`.",
        "</application_details>",
      ].join("\n"),
    );

    // Claude Desktop 20.3155.1: same-file static bindings (${Ao}, ${Oo}, ${ko}) + cross-chunk array.map().join() CDN allowlist (${t.F6t})
    writeAsar(dir, {
      ".vite/build/index.chunk-shared.js": [
        '(function(exports){"use strict";',
        'var Mm={chart:"https://cdn.example/chart.js",gridCss:"https://cdn.example/grid.css"};',
        'var Ox={url:Mm.chart,sri:"sha384-abc",hint:"Chart.js"};',
        'var g0r=[Ox],_0r=[{url:Mm.gridCss,sri:"sha384-def",hint:"Grid CSS"}];',
        'var S0r=`Only these libraries:\\n`+[...g0r.map((e=>`  <script src="${e.url}" integrity="${e.sri}"><\\/script> \\u2014 ${e.hint}`)),..._0r.map((e=>`  <link href="${e.url}" integrity="${e.sri}"> \\u2014 ${e.hint}`))].join(`\\n`)+`\\n`;',
        'exports.F6t=S0r;',
        "})(exports);",
      ].join(""),
      ".vite/build/index.chunk-prompt.js": [
        '(function(exports,require){"use strict";const e=require("./index.chunk-helper.js"),t=require("./index.chunk-shared.js");',
        'var Oo="Local storage note.",ko="PDF note.",Ao=`Third-party docs.`,jo=e.r({DESKTOP_3P_BASE_PROMPT:()=>No}),No=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app.\\n${Ao}\\n${Oo}\\n${t.F6t}${ko}\\n</application_details>`;',
        "})(exports,require);",
      ].join(""),
    }, "app.asar");
    assert.equal(
      loadCoworkSystemPrompt(dir),
      [
        "<application_details>",
        "Claude is operating as an agent inside the Claude desktop app.",
        "Third-party docs.",
        "Local storage note.",
        "Only these libraries:",
        '  <script src="https://cdn.example/chart.js" integrity="sha384-abc"></script> — Chart.js',
        '  <link href="https://cdn.example/grid.css" integrity="sha384-def"> — Grid CSS',
        "PDF note.",
        "</application_details>",
      ].join("\n"),
    );

    // Unresolvable export, missing local binding, dynamic expression, and parent traversal fail closed
    for (const badPrompt of [
      'const t=require("./index.chunk-strings.js");var r=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app. ${t.missing}`;',
      'var r=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app. ${missingLocal}`;',
      'const t=require("../outside.js");var r=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app. ${t.n}`;',
      'var r=`<application_details>\\nClaude is operating as an agent inside the Claude desktop app. ${process.env.HOME}`;',
    ]) {
      writeAsar(dir, {
        "outside.js": 'exports.n="escape";',
        ".vite/build/index.chunk-strings.js": 'var e="ok";exports.n=e;',
        ".vite/build/index.chunk-prompt.js": badPrompt,
      }, "app.asar");
      assert.equal(loadCoworkSystemPrompt(dir), "");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCoworkSystemPrompt returns an empty string when the prompt is unavailable", () => {
  assert.equal(loadCoworkSystemPrompt(""), "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-app-"));
  try {
    assert.equal(loadCoworkSystemPrompt(dir), "");
    fs.writeFileSync(path.join(dir, "app.asar"), "no prompt here");
    assert.equal(loadCoworkSystemPrompt(dir), "");
    const prefix = '`<application_details>\\nClaude is operating as an agent inside the Claude desktop app.';
    for (const tail of ["unfinished", "${dynamic}`", "x".repeat(256 * 1024) + "`"]) {
      fs.writeFileSync(path.join(dir, "app.asar"), prefix + tail);
      assert.equal(loadCoworkSystemPrompt(dir), "");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadGatedMessages statically extracts secret:* messages from app.asar without executing code", () => {
  assert.deepEqual(loadGatedMessages(""), {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-gated-"));
  try {
    assert.deepEqual(loadGatedMessages(dir), {});
    writeAsar(dir, {
      ".vite/build/index.chunk-gated.js": [
        '(function(exports){"use strict";',
        'var e={"secret:1tkv8u6":"Every thread knows your instructions\\u2019 context","secret:demo_1":\'Line 1\\n"quoted"\'};',
        'exports.gatedMessagesFor=async function(){throw new Error("must not execute");};',
        "})(exports);",
      ].join(""),
    }, "app.asar");
    assert.deepEqual(loadGatedMessages(dir), {
      "secret:1tkv8u6": "Every thread knows your instructions’ context",
      "secret:demo_1": 'Line 1\n"quoted"',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unpacked ion-dist directory is served when the Claude build ships no ASAR", async () => {
  // 部分 Claude 版本把前端解包成 resources/ion-dist/，没有 ion-dist.asar（issue #5）。
  const resourcesDir = path.join(root, "unpacked-resources");
  const dist = path.join(resourcesDir, "ion-dist");
  fs.mkdirSync(path.join(dist, "assets", "v1"), { recursive: true });
  fs.mkdirSync(path.join(dist, "i18n", "dynamic"), { recursive: true });
  fs.mkdirSync(path.join(dist, "private"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), '<!doctype html><html data-build-id="unpacked-build"><head></head><body></body></html>');
  fs.writeFileSync(path.join(dist, "assets", "v1", "main.js"), "export const unpacked = true;");
  fs.writeFileSync(path.join(dist, "i18n", "en-US.json"), "{}");
  fs.writeFileSync(path.join(dist, "i18n", "dynamic", "en-US.json"), "{}");
  fs.writeFileSync(path.join(dist, "secret.txt"), "must-not-leak");
  fs.writeFileSync(path.join(dist, "private", "x.js"), "must-not-leak");
  let linked = false;
  try {
    fs.symlinkSync(path.join(dist, "secret.txt"), path.join(dist, "assets", "v1", "link.js"));
    linked = true;
  } catch { /* Windows 无权限建符号链接时跳过这一项 */ }

  const resources = createOfficialAssets(resourcesDir);
  try {
    assert.equal(resources.buildId, "unpacked-build");
    assert.deepEqual(resources.i18nLocales, ["en-US"]);
    assert.equal(resources.archivePath, fs.realpathSync(dist));
    const asset = resources.read("/assets/v1/main.js");
    assert.equal(asset.body.toString("utf8"), "export const unpacked = true;");
    assert.equal(asset.contentType, "text/javascript; charset=utf-8");
    assert.equal(resources.read("/index.html").isHtml, true);
    assert.equal(resources.read("/secret.txt"), null);
    assert.equal(resources.read("/private/x.js"), null);
    assert.equal(resources.read("/assets/%2e%2e%2fsecret.txt"), null);
    assert.equal(resources.read("/assets/../secret.txt"), null);
    if (linked) assert.equal(resources.read("/assets/v1/link.js"), null);
    // 运行中被删掉的文件按缺失处理，不抛错。
    fs.rmSync(path.join(dist, "assets", "v1", "main.js"));
    assert.equal(resources.read("/assets/v1/main.js"), null);
  } finally {
    resources.close();
  }

  // asar 与目录都在时以 asar 为准；两者都没有时报出清楚的错误。
  const both = path.join(root, "both-resources");
  fs.cpSync(resourcesDir, both, { recursive: true, verbatimSymlinks: true });
  fs.copyFileSync(path.join(root, "desktop-resources", "ion-dist.asar"), path.join(both, "ion-dist.asar"));
  const preferred = createOfficialAssets(both);
  assert.equal(preferred.buildId, "fixture-build");
  preferred.close();
  const empty = path.join(root, "empty-resources");
  fs.mkdirSync(empty, { recursive: true });
  assert.throws(() => createOfficialAssets(empty), /neither ion-dist\.asar nor ion-dist/);

  // 整个托管代理用解包目录也能起来，并回官方外壳。
  fs.writeFileSync(path.join(dist, "assets", "v1", "main.js"), "export const unpacked = true;");
  const instance = await start({ CLAUDE_LOCAL_DESKTOP_RESOURCES: resourcesDir });
  try {
    const shell = await request(instance, "/new", { host: "claude.ai" });
    assert.equal(shell.status, 200);
    assert.match(shell.bytes.toString("utf8"), /data-build-id="unpacked-build"/);
    const asset = await request(instance, "/assets/v1/main.js", { host: "claude.ai" });
    assert.equal(asset.bytes.toString("utf8"), "export const unpacked = true;");
  } finally {
    await stop(instance);
  }
});

test("installed template turns on Cowork and uses the classic home unless the new home is chosen", async () => {
  // 录制模板里 yukon_silver（574905726）是 false，新版 Claude 只显示 Chat / Code（issue #4）。
  const runtimeDir = path.join(root, "cowork-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "bootstrap.json"), JSON.stringify({
    system_prompts: { other_prompt: { on: false } },
    org_growthbook: {
      hashing_algorithm: "djb2",
      features: {
        "574905726": { defaultValue: false },
        "577907085": { defaultValue: true },
        "3829528001": { defaultValue: false },
        // claude_ai_hub_web_delivery：录制账号在新主页实验组里，新主页藏掉了「Chat | Cowork」切换。
        "2436273311": { defaultValue: true },
        // project_image：项目知识收不收图片。
        "3346981045": { defaultValue: false },
      },
    },
    gated_messages: { messages: { "secret:e9pmrg": "Use account memory" }, gates: [], locale: "en-US" },
    gated_imports_build_id: "fixture-build",
    gated_imports: {
      claude_ai_hub_web_delivery: { hash: "hub", css: [], preload: [] },
      cardinal: { hash: "cardinal", css: [], preload: [] },
    },
  }));
  const env = { CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache") };
  const features = async (extra) => {
    const instance = await start({ ...env, ...extra }, runtimeDir);
    try {
      const bootstrap = (await request(instance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
      const prompts = await request(instance, "/api/bootstrap/local/system_prompts", { host: "claude.ai" });
      assert.equal(prompts.status, 200);
      assert.deepEqual(prompts.json, bootstrap.system_prompts);
      return bootstrap;
    } finally {
      await stop(instance);
    }
  };
  const on = await features({});
  assert.deepEqual(on.system_prompts.other_prompt, { on: false });
  assert.ok(on.system_prompts.cowork_system_prompt.value.prompt.length > 0);
  assert.deepEqual(on.org_growthbook.features["574905726"], { defaultValue: true });
  assert.deepEqual(on.org_growthbook.features["577907085"], { defaultValue: true }, "其它功能保持模板原值");
  assert.equal(on.org_growthbook.hashing_algorithm, "djb2");
  for (const id of ["3829528001", "1253327512"]) {
    assert.deepEqual(on.org_growthbook.features[id], { defaultValue: true });
  }
  // 默认经典主页：合并式主页的开关和按 gated_imports 下发的代码都要去掉，「对话 | Cowork」切换才会出现。
  assert.deepEqual(on.org_growthbook.features["2436273311"], { defaultValue: false });
  assert.deepEqual(Object.keys(on.gated_imports), ["cardinal"]);
  // 项目：知识里能传图片；删除、归档确认框有正文（没有时确认按钮是灰的），模板原有的文案不动。
  assert.deepEqual(on.org_growthbook.features["3346981045"], { defaultValue: true });
  assert.match(on.gated_messages.messages["secret:1lztl35"], /permanently deletes the project/);
  assert.match(on.gated_messages.messages["secret:nwsiqa"], /<link>archived projects<\/link>/);
  assert.equal(on.gated_messages.messages["secret:e9pmrg"], "Use account memory");
  const off = await features({ CLAUDE_LOCAL_COWORK: "0" });
  assert.deepEqual(off.system_prompts, { other_prompt: { on: false } });
  assert.deepEqual(off.org_growthbook.features["574905726"], { defaultValue: false });
  assert.deepEqual(off.org_growthbook.features["2436273311"], { defaultValue: false }, "主页样式和 Cowork 开关互不相干");
  // 设置里选了合并式主页：两处都按模板原样。
  const hub = await features({ CLAUDE_LOCAL_HUB_HOME: "1" });
  assert.deepEqual(hub.org_growthbook.features["574905726"], { defaultValue: true });
  assert.deepEqual(hub.org_growthbook.features["2436273311"], { defaultValue: true });
  assert.deepEqual(Object.keys(hub.gated_imports).sort(), ["cardinal", "claude_ai_hub_web_delivery"]);
});

// 经本地代理 CONNECT 一条隧道，返回已收到 200 的 socket。
async function tunnel(instance, target) {
  const socket = net.connect(instance.port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Bearer test-local-gateway-token\r\n\r\n`);
  const [first] = await once(socket, "data");
  assert.match(first.toString("latin1"), /^HTTP\/1\.1 200 /);
  return socket;
}

function readAll(socket) {
  return new Promise((resolve) => {
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("close", () => resolve(Buffer.concat(chunks)));
  });
}

async function waitFor(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(message);
}

test("invalid CONNECT ports fail only that request and leave the managed proxy reachable", async () => {
  const instance = await start();
  try {
    for (const target of ["localhost:65536", "localhost:bad", "localhost:0"]) {
      const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: target });
      connect.end();
      const [response, socket] = await once(connect, "connect");
      socket.destroy();
      assert.equal(response.statusCode, 400);
    }
    const invalid = await request(instance, "/", { host: "claude.ai", extraHeaders: { host: "claude.ai:bad" } });
    assert.equal(invalid.status, 400);
    assert.equal((await request(instance, "/__codex_claude_local/health")).status, 200);
  } finally {
    await stop(instance);
  }
});

test("managed outer gateway routes require the local gateway token while Electron MITM inner routes stay cookie-compatible", async () => {
  const instance = await start();
  try {
    for (const pathname of ["/v1/models", "/api/bootstrap"]) {
      const unauthorizedOuter = await request(instance, pathname, { auth: false });
      assert.equal(unauthorizedOuter.status, 403, `outer ${pathname} must require local gateway token`);
    }
    const authorizedOuter = await request(instance, "/v1/models");
    assert.equal(authorizedOuter.status, 200);
    // Electron Claude.app 渲染进程经 MITM HTTPS 访问 claude.ai/api/* 时只携带 Cookie，不发网关 Bearer Token
    const innerBootstrap = await request(instance, "/api/bootstrap", { host: "claude.ai", auth: false });
    assert.equal(innerBootstrap.status, 200);
  } finally {
    await stop(instance);
  }
});

test("pass-through tunnels close both sides and never leave upstream sockets behind", async () => {
  // Claude 的非 claude 域名都经这里直通；之前 Claude 一侧 RST 断开时上游连接一直留着，越积越多。
  const open = new Set();
  const upstream = net.createServer((socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => open.delete(socket));
    socket.on("data", (chunk) => {
      // 收到 "bye" 时先发一大段再正常关闭：Claude 一侧必须完整收到，不能被截断。
      if (chunk.toString().includes("bye")) socket.end(Buffer.alloc(4 * 1024 * 1024, 0x61));
      else socket.write(chunk);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const target = `127.0.0.1:${upstream.address().port}`;
  try {
    for (let i = 0; i < 20; i++) (await tunnel(service, target)).resetAndDestroy();
    await waitFor(() => open.size === 0, `Claude 一侧 RST 后上游仍开着 ${open.size} 条`);

    for (let i = 0; i < 20; i++) (await tunnel(service, target)).end();
    await waitFor(() => open.size === 0, `Claude 一侧正常关闭后上游仍开着 ${open.size} 条`);

    const echo = await tunnel(service, target);
    echo.write("ping");
    assert.equal((await once(echo, "data"))[0].toString(), "ping");
    const rest = readAll(echo);
    echo.write("bye");
    assert.equal((await rest).length, 4 * 1024 * 1024);
    await waitFor(() => open.size === 0, "上游正常关闭后连接没有回收");
  } finally {
    for (const socket of open) socket.destroy();
    upstream.close();
  }
});

test("pass-through tunnels use the configured upstream proxy and abort when Claude gives up", async () => {
  // Claude 被 --proxy-server 指到本代理后系统代理对它失效；直通也要经后端传入的出站代理。
  const connects = [];
  const held = new Set();
  const sockets = new Set();
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket) => {
    connects.push(req.url);
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    // http.Server 默认 allowHalfOpen=true，CONNECT socket 收到对端 FIN 时必须主动结束写端。
    socket.once("end", () => socket.end());
    if (req.url.startsWith("slow.test")) {
      // 模拟连不上的目标：一直不回 CONNECT。
      // connect 事件交出的 socket 默认没人读，要 resume 才收得到对端关闭；
      // HTTP server 的 socket 允许半关，对端关闭只触发 end。
      held.add(socket);
      socket.once("end", () => held.delete(socket));
      socket.once("close", () => held.delete(socket));
      socket.resume();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({ CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}` });
  try {
    const socket = await tunnel(instance, "example.test:443");
    socket.write("hello");
    assert.equal((await once(socket, "data"))[0].toString(), "hello");
    socket.destroy();
    const ipv6 = await tunnel(instance, "[2001:db8::1]:8443");
    ipv6.destroy();
    assert.deepEqual(connects, ["example.test:443", "[2001:db8::1]:8443"]);

    // Claude 等不及先关掉：本代理要同时取消发往出站代理的那条，不在后台继续等。
    const pending = net.connect(instance.port, "127.0.0.1");
    pending.on("error", () => {});
    await once(pending, "connect");
    pending.write("CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n");
    await waitFor(() => held.size === 1, "没有发出 CONNECT");
    pending.destroy();
    await waitFor(() => held.size === 0, "Claude 放弃后发往出站代理的连接没有取消");
  } finally {
    for (const socket of sockets) socket.destroy();
    try {
      await stop(instance);
    } finally {
      await closeServer(upstreamProxy);
    }
  }
});

test("invalid CONNECT targets and Host headers fail only that request and leave the managed proxy reachable", async () => {
  const instance = await start();
  try {
    for (const target of ["localhost:65536", "localhost:bad", "localhost:0", "[not-an-ip]:443"]) {
      const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: target });
      connect.end();
      const [response, socket] = await once(connect, "connect");
      socket.destroy();
      assert.equal(response.statusCode, 400, `CONNECT ${target} should return 400`);
    }
    const invalid = await request(instance, "/", { host: "claude.ai", extraHeaders: { host: "claude.ai:bad" } });
    assert.equal(invalid.status, 400);
    assert.equal((await request(instance, "/__codex_claude_local/health")).status, 200);
  } finally {
    await stop(instance);
  }
});

test("Desktop OAuth on the main site preserves redirect state and scope across hosts (#64)", async () => {
  // Desktop 19 从主窗口域发起授权，可能在另一域换票，两端必须共享授权码与 scope。
  for (const [host, tokenHost] of [["claude.ai", "api.anthropic.com"], ["claude.com", "claude.com"]]) {
    const endpoint = "/v1/oauth/org-1/authorize";
    const probe = await request(service, endpoint, { host });
    assert.equal(probe.status, 200);
    assert.equal(probe.json.session_stale_for_elevated_grant, false);

    const state = `state-${host}`;
    const scope = "user:profile user:inference user:sessions:claude_code";
    const auth = await request(service, endpoint, {
      host,
      body: { redirect_uri: "claude://oauth/callback?client=desktop", state, scope },
    });
    assert.equal(auth.status, 200);
    const redirect = new URL(auth.json.redirect_uri);
    assert.equal(redirect.searchParams.get("client"), "desktop");
    assert.ok(auth.json.code);
    assert.equal(redirect.searchParams.get("code"), auth.json.code);
    assert.equal(redirect.searchParams.get("state"), state);
    assert.equal(auth.json.state, state);

    const token = await request(service, "/v1/oauth/token", {
      host: tokenHost,
      body: { grant_type: "authorization_code", code: auth.json.code },
    });
    assert.equal(token.status, 200);
    assert.equal(token.json.scope, `${scope} user:mcp_servers`);
    assert.ok(token.json.access_token && token.json.refresh_token);

    // 签发的本地 OAuth access_token 同样可直接通过外层 127.0.0.1 代理鉴权（供 Code 子进程使用）
    const outerModels = await request(service, "/v1/models", {
      auth: false,
      extraHeaders: { authorization: `Bearer ${token.json.access_token}` },
    });
    assert.equal(outerModels.status, 200);
    const outerDenied = await request(service, "/v1/models", {
      auth: false,
      extraHeaders: { authorization: "Bearer claude-local-access-unissued" },
    });
    assert.equal(outerDenied.status, 403);

    const revoke = await request(service, "/v1/oauth/token/revoke", {
      host,
      body: { token: token.json.access_token },
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual(revoke.json, {});
    const afterRevoke = await request(service, "/v1/models", {
      auth: false,
      extraHeaders: { authorization: `Bearer ${token.json.access_token}` },
    });
    assert.equal(afterRevoke.status, 403);
  }
  const refresh = await request(service, "/v1/oauth/token", {
    host: "claude.ai",
    body: { grant_type: "refresh_token" },
  });
  assert.equal(refresh.status, 200);
  assert.ok(refresh.json.scope.includes("user:sessions:claude_code"));
  assert.ok(refresh.json.created_at > 0);
});

test("clean managed runtime uses synthetic bootstrap and configured catalogs without private recordings", async () => {
  for (const pathname of ["/edge-api/bootstrap", "/api/bootstrap", "/api/bootstrap/local/app_start"]) {
    const result = await request(service, pathname, { host: "claude.ai" });
    assert.equal(result.status, 200);
    assert.equal(result.json.privateFixture, undefined);
    assert.equal(result.json.account.email_address, "local@claude.local");
    assert.equal(result.json.locale, "zh-Hans");
    assert.deepEqual(result.json.gated_imports, {});
    for (const id of ["3829528001", "1253327512"]) {
      assert.deepEqual(result.json.org_growthbook.features[id], { defaultValue: true });
    }
    assert.deepEqual(result.json.current_user_access.features, [
      { feature: "cobalt_plinth", status: "available" },
      { feature: "cobalt_plinth_juniper", status: "available" },
      { feature: "cobalt_plinth_bramble", status: "available" },
      { feature: "cobalt_plinth_gorse", status: "available" },
      { feature: "cobalt_plinth_fescue", status: "available" },
      { feature: "cobalt_plinth_org_sharing", status: "available" },
      { feature: "omelette", status: "available" },
      { feature: "wiggle", status: "available" },
      { feature: "mcp_artifacts", status: "available" },
      { feature: "cowork_browser_pane", status: "available" },
      { feature: "claude_browser_extension", status: "blocked_by_entitlement" },
    ]);
    assert.equal(result.json.activeOrganization.settings.cobalt_plinth_bramble_enabled, true);
    assert.equal(result.json.activeOrganization.settings.cobalt_plinth_gorse_enabled, true);
    assert.equal(result.json.activeOrganization.settings.cobalt_plinth_presence_enabled, undefined);
    assert.equal(result.json.activeOrganization.uuid, result.json.resolved_org_uuid);
    assert.equal(result.json.activeOrganization.uuid, result.json.account.organization_uuid);
    assert.equal(result.json.account.memberships[0].organization.uuid, result.json.activeOrganization.uuid);
    assert.equal(result.json.account.memberships[0].status, "active");
    assert.equal(result.json.account.memberships[0].organization.capabilities.includes("chat"), true);
    assert.equal(result.json.account.workspace_memberships.length, 1);
    assert.equal(result.json.user.memberships[0].organization.uuid, result.json.activeOrganization.uuid);
    assert.ok(result.headers["set-cookie"].some((cookie) => cookie.startsWith(`lastActiveOrg=${result.json.activeOrganization.uuid};`)));
    assert.deepEqual(result.json.model_selector_config.find((entry) => entry.id === "chat").models.map((model) => model.id), modelIds);
    assert.ok(result.json.model_selector_config[0].models.every((model) => model.capabilities.mm_images === true && model.capabilities.mm_pdf === true));
  }
  const profile = await request(service, "/api/account_profile", { host: "claude.ai" });
  assert.equal(profile.json.privateFixture, undefined);
  assert.equal(profile.json.conversation_preferences, null);
  assert.equal(profile.json.display_name, "Local User");
  assert.equal(profile.json.full_name, "Local User");
  assert.equal(profile.json.organization_uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(profile.json.membership.organization.uuid, profile.json.organization_uuid);
  assert.ok(profile.headers["set-cookie"].some((cookie) => cookie.startsWith(`lastActiveOrg=${profile.json.organization_uuid};`)));
  const catalog = await request(service, "/i18n/s/zh-Hans.json", { host: "claude.ai" });
  assert.deepEqual(catalog.json, { message: "translated" });
  const chromeLocaleCatalog = await request(service, "/i18n/s/zh-CN.json", { host: "claude.ai" });
  assert.deepEqual(chromeLocaleCatalog.json, { message: "translated" });
  const defaultLocaleCatalog = await request(service, "/i18n/s/en-US.json", { host: "claude.ai" });
  assert.deepEqual(defaultLocaleCatalog.json, { message: "translated" });
});

test("organization detail never resets the active-org cookie (Desktop re-checks the allowlist on every change)", async () => {
  // Desktop 主进程监听 lastActiveOrg cookie，一变就请求 /api/organizations/<id> 查插件白名单；
  // 这个接口再下发 cookie 就是死循环（实测 1600+ 次/秒，主进程卡死、窗口点不动）。
  const detail = await request(service, "/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab", { host: "claude.ai" });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(detail.headers["set-cookie"], undefined);
  // 活动组织仍由 bootstrap 入口设置。
  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.ok(String(bootstrap.headers["set-cookie"]).includes("lastActiveOrg="));
});

test("managed organization discovery stays on the already joined local organization", async () => {
  const discoverable = await request(service, "/api/organizations/discoverable", { host: "claude.ai" });
  assert.equal(discoverable.status, 200);
  assert.deepEqual(discoverable.json.organizations, []);
  assert.deepEqual(discoverable.json.data, []);
  assert.deepEqual(discoverable.json.items, []);
  assert.ok(discoverable.headers["set-cookie"].some((cookie) => cookie.startsWith("lastActiveOrg=e0e877d3-8475-44a1-a501-4fc431b085ab;")));

  const joined = await request(service, "/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab/join", {
    host: "claude.ai", method: "POST", body: {},
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.joined, true);
  assert.equal(joined.json.is_member, true);
  assert.equal(joined.json.membership.organization.uuid, "e0e877d3-8475-44a1-a501-4fc431b085ab");
  assert.equal(joined.json.membership.status, "active");
});

test("managed feature flags are independently reflected without granting system permissions", async () => {
  const result = await request(service, "/api/desktop/features", { host: "claude.ai" });
  assert.deepEqual(result.json.features["1291166712"].value, { enabled: false, appScopedEnabled: false });
  assert.equal(result.json.chicagoEnabled, undefined);
  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.feature_flags.computer_use, false);
  assert.equal(bootstrap.json.account.capabilities.includes("computer_use"), false);
});

test("managed usage returns the frontend limits contract without invented subscription usage", async () => {
  const usage = await request(service, "/api/organizations/local/usage?skip_spend=1", { host: "claude.ai" });
  assert.equal(usage.status, 200);
  assert.deepEqual(usage.json.limits, []);
  assert.equal(usage.json.five_hour, null);
  assert.equal(usage.json.extra_usage.used_credits, null);
  assert.equal(usage.json.windows, undefined);
  const bootstrap = await request(service, "/edge-api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.served_copy["web.plan_name.max_20x"], "Codex++ 本地网关");
});

test("managed model selector responses include per-model runtime windows", async () => {
  for (const host of ["claude.ai", "api.anthropic.com"]) {
    for (const surface of ["cc", "ccd", "ccr"]) {
      for (const prefix of ["/api", "/api/organizations/local"]) {
        const result = await request(service, `${prefix}/model_selector/${surface}`, { host });
        assert.equal(result.status, 200);
        const [config] = result.json.model_selector_config;
        assert.equal(config.id, surface);
        assert.deepEqual(config.models.map((entry) => [entry.id, entry.context_window]), Object.entries(modelWindows));
        assert.deepEqual(config.models.map((entry) => [entry.id, entry.runtime.max_input_tokens]), Object.entries(modelWindows));
      }
    }
  }
});

test("model window metadata validates configured values", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "alpha/claude-opus-4-6",
    CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify({ "alpha/claude-opus-4-6": 1_000_000 }),
  });
  assert.equal(modelWindow(config, "alpha/claude-opus-4-6"), 1_000_000);
  assert.equal(modelWindow(config, "unknown"), 200_000);
  assert.equal(modelWindow(config, "ALPHA/claude-opus-4-6"), 1_000_000);
  assert.equal(modelWindow(config, "claude-opus-4-6"), 1_000_000, "裸模型名也能命中带前缀的声明");
  for (const value of ["[]", '{"m":0}', '{"m":-1}', '{"m":"1100000"}', '{"m":1.1}']) {
    assert.throws(() => runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: value }), /model windows/);
  }
});

test("selected model falls back to the gateway default window instead of 200k", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "jojocodemax/gpt-6.1-sol",
    CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(["jojocodemax/gpt-6.1-sol", "chatgpt/gpt-6.1-terra"]),
    CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS: JSON.stringify({}),
    CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW: "1100000",
  });
  assert.equal(config.defaultWindow, 1_100_000);
  assert.equal(modelWindow(config, "jojocodemax/gpt-6.1-sol"), 1_100_000, "选中的模型用网关窗口");
  assert.equal(modelWindow(config, "chatgpt/gpt-6.1-terra"), 200_000, "没声明的其它模型仍按 200k 兜底");
  // 写坏了就当没给：不因为一个环境变量让启动失败
  for (const value of ["", "abc", "0", "-1", "1.5"]) {
    const broken = runtimeConfig({
      CLAUDE_LOCAL_MANAGED: "1",
      CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
      CLAUDE_LOCAL_GATEWAY_MODEL: "jojocodemax/gpt-6.1-sol",
      CLAUDE_LOCAL_GATEWAY_KEY: "test",
      CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW: value,
    });
    assert.equal(broken.defaultWindow, 200_000);
  }
});

test("gateway forwarding preserves the configured root, authentication and selected provider/model", async () => {
  for (const host of [undefined, "api.anthropic.com"]) {
    const result = await request(service, "/v1/messages?choice=1", {
      host,
      extraHeaders: { "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14" },
      body: { model: modelIds[2], messages: [{ role: "user", content: "test prompt" }], diagnostics: {}, metadata: { diagnostics: {}, user_id: "preserved" } },
    });
    assert.equal(result.status, 200);
    const call = received.at(-1);
    assert.equal(call.path, "/gw/desktop/v1/messages?choice=1");
    assert.equal(call.headers.authorization, "Bearer test-local-gateway-token");
    assert.equal(call.headers["x-api-key"], "test-local-gateway-token");
    assert.equal(call.headers["anthropic-beta"], "claude-code-20250219,interleaved-thinking-2025-05-14");
    assert.equal(call.body.model, modelIds[2]);
    assert.equal(call.body.diagnostics, undefined);
    assert.deepEqual(call.body.metadata, { user_id: "preserved" });
  }
  const result = await request(service, "/v1/models");
  assert.deepEqual(result.json.data.map((entry) => entry.id), modelIds);
});

test("billing header blocks are stripped before forwarding so differing cch yields byte-identical upstream bodies (#72)", async () => {
  const staticBlock = { type: "text", text: "You are a helpful coding assistant.", cache_control: { type: "ephemeral" } };
  const userText = "x-anthropic-billing-header: cc_version=2.1.355; cch=keep-user-message;";
  for (const [host, headerName] of [[undefined, "x-anthropic-billing-header"], ["api.anthropic.com", "x-anthropic-billing-hdr"]]) {
    const first = await request(service, "/v1/messages", {
      host,
      body: {
        model: modelIds[0],
        system: [
          { type: "text", text: `${headerName}: cc_version=2.1.355.abc; cc_entrypoint=cli; cch=11111;` },
          staticBlock,
        ],
        messages: [{ role: "user", content: userText }],
      },
    });
    const second = await request(service, "/v1/messages", {
      host,
      body: {
        model: modelIds[0],
        system: [
          { type: "text", text: `${headerName}: cc_version=2.1.355.abc; cc_entrypoint=cli; cch=22222;` },
          staticBlock,
        ],
        messages: [{ role: "user", content: userText }],
      },
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const [call1, call2] = received.slice(-2);
    assert.equal(call1.raw, call2.raw, `upstream bodies must be byte-identical (${headerName})`);
    assert.deepEqual(call1.body.system, [staticBlock]);
    assert.equal(call1.body.messages[0].content, userText);
  }

  // 上游使用官方 Anthropic OAuth 令牌时保留计费归因块。
  const oauthInst = await start({ CLAUDE_LOCAL_GATEWAY_KEY: "sk-ant-oat01-real-oauth" });
  try {
    const billingBlock = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355.abc; cch=99999;" };
    const oauthRes = await request(oauthInst, "/v1/messages", {
      extraHeaders: { authorization: "Bearer sk-ant-oat01-real-oauth" },
      body: { model: modelIds[0], system: [billingBlock, staticBlock], messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(oauthRes.status, 200);
    assert.deepEqual(received.at(-1).body.system, [billingBlock, staticBlock]);
  } finally {
    await stop(oauthInst);
  }
});

test("Desktop OAuth on the main site preserves redirect state and scope across hosts (#64)", async () => {
  // Desktop 19 从主窗口所在域发起授权，可能在另一域换票。
  for (const [host, tokenHost] of [["claude.ai", "api.anthropic.com"], ["claude.com", "claude.com"]]) {
    const endpoint = "/v1/oauth/local/authorize";
    const probe = await request(service, endpoint, { host });
    assert.equal(probe.json.session_stale_for_elevated_grant, false);
    const state = "a+b & c";
    const scope = "user:profile user:inference";
    const auth = await request(service, endpoint, {
      host, body: { redirect_uri: "claude://oauth/callback?client=desktop", state, scope },
    });
    const redirect = new URL(auth.json.redirect_uri);
    assert.equal(redirect.searchParams.get("client"), "desktop");
    assert.ok(auth.json.code);
    assert.equal(redirect.searchParams.get("code"), auth.json.code);
    assert.equal(redirect.searchParams.get("state"), state);
    assert.equal(auth.json.state, state);
    const token = await request(service, "/v1/oauth/token", {
      host: tokenHost, body: { grant_type: "authorization_code", code: auth.json.code },
    });
    assert.ok(token.json.scope.includes(scope));
    assert.ok(token.json.scope.includes("user:mcp_servers"));
    assert.ok(token.json.access_token && token.json.refresh_token);
    const revoke = await request(service, "/v1/oauth/token/revoke", { host, body: { token: token.json.access_token } });
    assert.deepEqual(revoke.json, {});
  }
  const refresh = await request(service, "/v1/oauth/token", {
    host: "claude.ai", body: { grant_type: "refresh_token" },
  });
  assert.ok(refresh.json.scope.includes("user:sessions:claude_code"));
  assert.ok(refresh.json.created_at > 0);
});
test("Code OAuth beta header is stripped for API keys and local sessionKey encodes the local account UUID (#45)", async () => {
  assert.equal(gatewayBetaHeader("oauth-2025-04-20", "sk-ant-api03-test"), undefined);
  assert.equal(
    gatewayBetaHeader("claude-code-20250219, oauth-2025-04-20, effort-2025-11-24", "sk-relay-key"),
    "claude-code-20250219,effort-2025-11-24",
  );
  assert.equal(
    gatewayBetaHeader("claude-code-20250219,oauth-2025-04-20", "sk-ant-oat01-real-oauth"),
    "claude-code-20250219,oauth-2025-04-20",
  );

  // 验证 Desktop 6.x 的 Qk(sessionKey) 算法能从 sk-ant-sid02- 前缀准确还原 ACCOUNT.uuid
  const accountUuid = "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54";
  const sid = localSessionKey(accountUuid);
  assert.ok(sid.startsWith("sk-ant-sid02-"));
  const decodedHex = Buffer.from(sid.slice(13, 35), "base64url").toString("hex");
  const decodedUuid = `${decodedHex.slice(0, 8)}-${decodedHex.slice(8, 12)}-${decodedHex.slice(12, 16)}-${decodedHex.slice(16, 20)}-${decodedHex.slice(20)}`;
  assert.equal(decodedUuid, accountUuid);

  const bootstrap = await request(service, "/api/bootstrap", { host: "claude.ai" });
  const cookies = bootstrap.headers["set-cookie"] ?? [];
  const sessionCookie = cookies.find((cookie) => cookie.startsWith("sessionKey="));
  const orgCookie = cookies.find((cookie) => cookie.startsWith("lastActiveOrg="));
  assert.ok(sessionCookie?.includes(`sessionKey=${sid};`), `expected encoded sessionKey, got ${sessionCookie}`);
  assert.ok(sessionCookie?.includes("Max-Age=34560000") && sessionCookie?.includes("HttpOnly") && sessionCookie?.includes("Secure"));
  assert.ok(orgCookie?.includes("Max-Age=34560000"));

  // api.anthropic.com OAuth 换票链与 CLI bootstrap 均在本地完成，不泄露假令牌到真官方
  const scope = "user:inference user:profile user:sessions:claude_code";
  const auth = await request(service, "/v1/oauth/e0e877d3-8475-44a1-a501-4fc431b085ab/authorize", {
    host: "api.anthropic.com",
    method: "POST",
    body: { redirect_uri: "https://console.anthropic.com/oauth/code/callback", scope, state: "st1" },
  });
  assert.equal(auth.status, 200);
  assert.ok(auth.json.code);

  const exchanged = await request(service, "/v1/oauth/token", {
    host: "api.anthropic.com",
    method: "POST",
    body: { grant_type: "authorization_code", code: auth.json.code },
  });
  assert.equal(exchanged.status, 200);
  assert.equal(exchanged.json.scope, `${scope} user:mcp_servers`);
  assert.ok(exchanged.json.access_token.startsWith("local-access-"));

  const oauthProfile = await request(service, "/api/oauth/profile", { host: "api.anthropic.com" });
  assert.equal(oauthProfile.status, 200);
  assert.equal(oauthProfile.json.account.uuid, accountUuid);
  assert.equal(oauthProfile.json.organization.organization_type, "claude_max");
  assert.equal(oauthProfile.json.organization.rate_limit_tier, "default_claude_max_20x");

  const oauthAccount = await request(service, "/api/oauth/account", { host: "api.anthropic.com" });
  assert.equal(oauthAccount.status, 200);
  assert.equal(oauthAccount.json.account.uuid, accountUuid);

  const revoke = await request(service, "/v1/oauth/token/revoke", {
    host: "api.anthropic.com",
    method: "POST",
    body: { token: exchanged.json.access_token },
  });
  assert.equal(revoke.status, 200);

  const cliBootstrap = await request(service, "/api/claude_cli/bootstrap", { host: "api.anthropic.com" });
  assert.equal(cliBootstrap.status, 200);
  assert.equal(cliBootstrap.json.enabled, true);
});

test("remote HTTPS gateway requests route through the configured upstream proxy", async () => {
  const gatewayCalls = [];
  const tlsGateway = https.createServer({
    key: fs.readFileSync(path.join(testCaDir, "server.key")),
    cert: fs.readFileSync(path.join(testCaDir, "server.crt")),
  }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      gatewayCalls.push({ path: req.url, auth: req.headers.authorization, model: parsed.model, stream: Boolean(parsed.stream) });
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "via-proxy" } })}\n\n`
          + `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_proxy", content: [{ type: "text", text: "ok-via-proxy" }] }));
    });
  });
  tlsGateway.listen(0, "127.0.0.1");
  await once(tlsGateway, "listening");

  const connects = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, socket, head) => {
    connects.push(req.url);
    socket.on("error", () => {});
    const target = net.connect(tlsGateway.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");

  let instance;
  try {
    instance = await start({
      CLAUDE_LOCAL_GATEWAY_URL: "https://gateway.anthropic.com",
      CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
      NODE_EXTRA_CA_CERTS: path.join(testCaDir, "ca.pem"),
    });
    // 1. CLI / Desktop forwardGateway (/v1/messages)
    const forwarded = await request(instance, "/v1/messages", {
      body: { model: modelIds[0], messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.json.content[0].text, "ok-via-proxy");

    // 2. RPC ConversationService (anthropicStream)
    const rpc = await request(instance, "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/SendAndSettle", {
      host: "claude.ai",
      body: send("b0b0b0b0-b1b1-42c2-83d3-e4e4e4e4e4e4", "hello rpc", modelIds[0]),
      type: "application/proto",
    });
    assert.equal(rpc.status, 200);

    assert.ok(connects.length >= 1, "远程 HTTPS 网关必须经出站代理 CONNECT 隧道");
    assert.ok(connects.every((target) => target === "gateway.anthropic.com:443"), `unexpected CONNECT targets: ${connects.join(", ")}`);
    assert.equal(gatewayCalls.length, 2);
    assert.equal(gatewayCalls[0].auth, "Bearer test-local-gateway-token");
    assert.equal(gatewayCalls[1].stream, true);
  } finally {
    if (instance) await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
    tlsGateway.closeAllConnections();
    tlsGateway.close();
  }
});

test("plain-http remote gateways are asked through the upstream proxy with the full address", async () => {
  const seen = [];
  const upstreamProxy = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_plain", content: [{ type: "text", text: "ok-via-forward-proxy" }] }));
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");
  const instance = await start({
    CLAUDE_LOCAL_GATEWAY_URL: "http://gateway.example.com",
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  try {
    const forwarded = await request(instance, "/v1/messages", {
      body: { model: modelIds[0], messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(forwarded.status, 200);
    assert.equal(forwarded.json.content[0].text, "ok-via-forward-proxy");
    assert.deepEqual(seen, [{
      url: "http://gateway.example.com/v1/messages", host: "gateway.example.com", auth: "Bearer test-local-gateway-token",
    }]);
  } finally {
    await stop(instance);
    upstreamProxy.closeAllConnections();
    upstreamProxy.close();
  }
});

test("gateways on this machine or the local network are never sent to the upstream proxy", () => {
  // 出站代理是按「怎么连 claude.ai」选的，系统代理的例外名单没带过来：这些地址一律直连。
  for (const host of [
    "localhost", "127.0.0.1", "[::1]", "::1", "10.0.0.8", "172.16.3.4", "172.31.255.1", "192.168.1.20", "169.254.10.1",
    "nas", "gateway.local", "[fd12:3456::1]", "[fe80::1]",
  ]) assert.equal(isLocalNetworkHost(host), true, host);
  for (const host of [
    "api.example.com", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.1.1", "11.0.0.1", "[2001:db8::1]", "local.example.com",
  ]) assert.equal(isLocalNetworkHost(host), false, host);
});

test("managed loopback routes reject cross-site and unauthenticated requests before attaching gateway credentials", async () => {
  const before = received.length;
  for (const options of [
    { auth: false },
    { extraHeaders: { authorization: "Bearer invalid" } },
    { extraHeaders: { origin: "https://untrusted.example" } },
    { extraHeaders: { origin: "null" } },
  ]) {
    const response = await request(service, "/v1/messages", { ...options, body: { model: modelIds[1], messages: [] } });
    assert.equal(response.status, 403);
  }
  assert.equal(received.length, before);
  const health = await request(service, "/__codex_claude_local/health", { extraHeaders: { origin: "null" } });
  assert.equal(health.status, 403);
});

test("RPC sends preserve model choice, switching, complete history and restart state", async () => {
  const conv = "a0a0a0a0-b1b1-42c2-83d3-e4e4e4e4e4e4";
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host: "claude.ai", body, type: "application/proto",
  });
  await rpc("SendAndSettle", send(conv, "first test", modelIds[1]));
  assert.equal(received.at(-1).body.model, modelIds[1]);
  const switchModel = Buffer.concat([header(conv), ld(27, ld(1, ld(2, modelIds[2])))]);
  await rpc("PerformAction", switchModel);
  await rpc("SendAndSettle", send(conv, "second test"));
  assert.equal(received.at(-1).body.model, modelIds[2]);
  assert.deepEqual(received.at(-1).body.messages, [
    { role: "user", content: "first test" },
    { role: "assistant", content: "gateway reply" },
    { role: "user", content: "second test" },
  ]);
  await request(service, "/api/organizations/local/notification/preferences", {
    host: "claude.ai", method: "PATCH",
    body: { preferences: { feature_preference: { complete: { enable_email: false } } } },
  });
  await stop(service);
  const saved = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  assert.equal(saved.conversations[0].turns[0].model, modelIds[1]);
  assert.equal(saved.conversations[0].model, modelIds[2]);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(root, "state.json")).mode & 0o777, 0o600);
  service = await start();
  await rpc("SendAndSettle", send(conv, "third test"));
  assert.equal(received.at(-1).body.model, modelIds[2]);
  assert.equal(received.at(-1).body.messages.length, 5);
  const prefs = await request(service, "/api/organizations/local/notification/preferences", { host: "claude.ai" });
  assert.equal(prefs.json.preferences.feature_preference.complete.enable_email, false);
  assert.equal(service.output().includes("first test"), false);
  assert.equal(service.output().includes("test-local-gateway-token"), false);
});

function parseGateway(chunks) {
  const result = { text: "", stop: 0, error: null };
  const parser = createGatewayStreamParser({
    text: (text) => { result.text += text; },
    stop: () => { result.stop++; },
    error: (message) => { result.error = message; },
  });
  for (const chunk of chunks) parser.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  parser.end();
  return result;
}

test("gateway stream parser tolerates CRLF, split characters, [DONE] and missing message_stop", () => {
  const body = Buffer.from('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\r\n\r\ndata: [DONE]\r\n\r\n');
  const cut = body.indexOf("你") + 1;
  const crlf = body.indexOf("\r\n\r\n") + 1;
  assert.deepEqual(parseGateway([body.subarray(0, cut), body.subarray(cut, crlf), body.subarray(crlf)]), { text: "你好", stop: 1, error: null });
  assert.deepEqual(parseGateway(['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"a"}}\n\n', 'data: {"type":"message_stop"}\n\n']), { text: "a", stop: 1, error: null });
  // 一个事件多行 data
  assert.deepEqual(parseGateway(['data: {"type":"content_block_delta",\ndata: "delta":{"type":"text_delta","text":"b"}}\n\n']), { text: "b", stop: 1, error: null });
});

test("gateway stream parser reports upstream errors instead of ending silently", () => {
  assert.deepEqual(parseGateway(['event: error\ndata: {"type":"error","error":{"message":"Overloaded"}}\n\n']), { text: "", stop: 0, error: "上游返回错误：Overloaded" });
  assert.deepEqual(parseGateway([]), { text: "", stop: 0, error: "上游没有返回任何内容" });
  assert.deepEqual(parseGateway(['event: ping\ndata: {"type":"ping"}\n\n']), { text: "", stop: 0, error: "上游没有返回任何内容" });
  // 无视 stream:true、直接回整段 JSON 的网关
  assert.deepEqual(parseGateway(['{"type":"message","content":[{"type":"text","text":"whole"}]}']), { text: "whole", stop: 1, error: null });
  assert.deepEqual(parseGateway(['{"error":{"message":"model not found"}}']), { text: "", stop: 0, error: "上游返回错误：model not found" });
  assert.equal(parseGateway(["<html>bad gateway</html>"]).error, "上游返回的不是流式回复：<html>bad gateway</html>");
  assert.equal(gatewayHttpError(401, Buffer.from('{"type":"error","error":{"message":"invalid x-api-key"}}')), "上游返回 HTTP 401：invalid x-api-key");
  assert.equal(gatewayHttpError(502, Buffer.from("  <h1>Bad\n Gateway</h1> ")), "上游返回 HTTP 502：<h1>Bad Gateway</h1>");
  assert.equal(gatewayHttpError(500, Buffer.alloc(0)), "上游返回 HTTP 500");
});

function sseEvents(bytes) {
  return bytes.toString("utf8").split("\n\n").filter(Boolean).map((block) => {
    const event = block.match(/^event: (.+)$/m)?.[1];
    const data = block.match(/^data: (.+)$/m)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
}

test("credential files are private by POSIX mode and owner, and by file type alone on Windows", () => {
  const file = (mode, uid = 501, { link = false, regular = true } = {}) => ({
    mode, uid, isFile: () => regular, isSymbolicLink: () => link,
  });
  assert.equal(isPrivateFile(file(0o100600), { platform: "darwin", uid: 501 }), true);
  assert.equal(isPrivateFile(file(0o100644), { platform: "darwin", uid: 501 }), false);
  assert.equal(isPrivateFile(file(0o100600, 0), { platform: "darwin", uid: 501 }), false);
  // Windows：lstat 的 mode 恒为 0o666、uid 为 0，以前按 POSIX 校验必然失败，听写 503。
  assert.equal(isPrivateFile(file(0o100666, 0), { platform: "win32", uid: undefined }), true);
  assert.equal(isPrivateFile(file(0o100666, 0, { link: true }), { platform: "win32", uid: undefined }), false);
  assert.equal(isPrivateFile(file(0o40666, 0, { regular: false }), { platform: "win32", uid: undefined }), false);
});

test("Cowork BFF lists keep the shapes Claude validates", async () => {
  const servers = await request(service, "/api/directory/servers?limit=5000&visibility=public", { host: "claude.ai" });
  assert.deepEqual(servers.json, { servers: [], next_cursor: null });
  const tasks = await request(service, "/api/organizations/local/activation/cowork/tasks", { host: "claude.ai" });
  assert.deepEqual(tasks.json, { tasks: [] });
});

test("REST completions show the upstream's error in the reply and end the stream properly", async () => {
  const completion = async (conv, prompt) => {
    const result = await request(service, `/api/organizations/local/chat_conversations/${conv}/completion`, {
      host: "claude.ai",
      body: { prompt, turn_message_uuids: { human_message_uuid: crypto.randomUUID(), assistant_message_uuid: crypto.randomUUID() } },
    });
    assert.equal(result.status, 200);
    const events = sseEvents(result.bytes);
    assert.equal(events.at(-1).event, "message_stop", "流必须正常收尾，否则 Claude 显示「连接已中断」");
    return events.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta.text).join("");
  };
  assert.equal(await completion(crypto.randomUUID(), "case:http-401"), "[网关错误：上游返回 HTTP 401：invalid x-api-key]");
  assert.equal(await completion(crypto.randomUUID(), "case:stream-error"), "[网关错误：上游返回错误：Overloaded]");
  assert.equal(await completion(crypto.randomUUID(), "case:json"), "whole json reply");
  const conv = crypto.randomUUID();
  assert.equal(await completion(conv, "case:crlf"), "换行 ok");
  assert.equal(received.at(-1).body.max_tokens, 16384);
  // 会话详情带上消息和叶子节点（#16）
  const detail = await request(service, `/api/organizations/local/chat_conversations/${conv}`, { host: "claude.ai" });
  assert.deepEqual(detail.json.chat_messages.map((m) => [m.sender, m.text]), [["human", "case:crlf"], ["assistant", "换行 ok"]]);
  assert.equal(detail.json.current_leaf_message_uuid, detail.json.chat_messages[1].uuid);
  assert.equal(service.output().includes("invalid x-api-key"), false, "受管模式不把上游错误细节写进日志");
});

test("Responses upstream serves Code, REST Chat and title requests through the managed proxy", async () => {
  const seen = [];
  const responses = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push({ path: req.url, body, auth: req.headers.authorization, anthropicKey: req.headers["x-api-key"] });
    const output = { id: "resp_fixture", status: "completed", model: "gpt-fixture", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Responses fixture OK" }] }], usage: { input_tokens: 3, output_tokens: 4 } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(output));
  });
  responses.listen(0, "127.0.0.1");
  await once(responses, "listening");
  let instance;
  try {
    instance = await start({
      CLAUDE_LOCAL_GATEWAY_URL: `http://127.0.0.1:${responses.address().port}/v1`,
      CLAUDE_LOCAL_GATEWAY_API_FORMAT: "openai_responses",
      CLAUDE_LOCAL_GATEWAY_MODEL: "gpt-fixture",
      CLAUDE_LOCAL_GATEWAY_MODELS: '["gpt-fixture"]',
    });
    const code = await request(instance, "/v1/messages", { body: { model: "claude-opus-4-8", max_tokens: 64, messages: [{ role: "user", content: "code fixture" }] } });
    assert.equal(code.status, 200);
    assert.equal(code.json.content[0].text, "Responses fixture OK");
    const chat = await request(instance, `/api/organizations/local/chat_conversations/${crypto.randomUUID()}/completion`, { host: "claude.ai", body: { prompt: "chat fixture" } });
    assert.equal(chat.status, 200);
    assert.match(chat.bytes.toString(), /Responses fixture OK/);
    assert.equal(sseEvents(chat.bytes).at(-1).event, "message_stop");
    const title = await request(instance, `/api/organizations/local/chat_conversations/${crypto.randomUUID()}/title`, { host: "claude.ai", body: { message_content: "title fixture" } });
    assert.equal(title.json.title, "Responses fixture OK");
    assert.ok(seen.length >= 3);
    for (const call of seen) {
      assert.equal(call.path, "/v1/responses");
      assert.equal(call.body.model, "gpt-fixture");
      assert.equal(call.body.store, false);
      assert.equal(call.auth, "Bearer test-local-gateway-token");
      assert.equal(call.anthropicKey, undefined);
    }
  } finally {
    await stop(instance);
    responses.closeAllConnections();
    await new Promise((resolve) => responses.close(resolve));
  }
});

test("REST chats reopen with the last selected model and use it for the next reply", async () => {
  const base = `/api/organizations/local/chat_conversations/${crypto.randomUUID()}`;
  const host = "claude.ai";
  await request(service, `${base}/completion`, { host, body: { prompt: "first turn" } });
  assert.equal(received.at(-1).body.model, modelIds[0]);
  await request(service, `${base}/completion`, { host, body: { prompt: "switch model", model: modelIds[2] } });
  assert.equal(received.at(-1).body.model, modelIds[2]);

  await stop(service);
  service = await start();
  const detail = (await request(service, base, { host })).json;
  assert.equal(detail.model, modelIds[2]);
  assert.equal(detail.chat_messages.length, 4);
  await request(service, `${base}/completion`, { host, body: { prompt: "continue" } });
  assert.equal(received.at(-1).body.model, modelIds[2]);
});

test("REST completions accept compressed request bodies and conversations can be renamed and deleted", async () => {
  const conv = crypto.randomUUID();
  const base = `/api/organizations/local/chat_conversations/${conv}`;
  for (const [encoding, encode] of [["gzip", zlib.gzipSync], ["br", zlib.brotliCompressSync], ["deflate", zlib.deflateSync]]) {
    const body = Buffer.from(JSON.stringify({
      prompt: "压缩过的提问",
      turn_message_uuids: { human_message_uuid: crypto.randomUUID(), assistant_message_uuid: crypto.randomUUID() },
    }));
    await request(service, `${base}/completion`, { host: "claude.ai", body: encode(body), extraHeaders: { "content-encoding": encoding } });
    assert.equal(received.at(-1).body.messages.at(-1).content, "压缩过的提问", `${encoding} 请求体要先解压`);
  }
  // 首条用户消息兜底命名
  assert.equal((await request(service, base, { host: "claude.ai" })).json.name, "压缩过的提问");
  const renamed = await request(service, base, { host: "claude.ai", method: "PATCH", body: { name: "  新名字  " } });
  assert.equal(renamed.json.name, "新名字");
  const deleted = await request(service, base, { host: "claude.ai", method: "DELETE" });
  assert.equal(deleted.status, 204);
  const list = await request(service, "/api/organizations/local/chat_conversations", { host: "claude.ai" });
  assert.equal(list.json.some((c) => c.uuid === conv), false);
});

test("REST conversation details preserve turns and leaf across proxy restart", async () => {
  const base = "/api/organizations/local/chat_conversations";
  const created = await request(service, base, { host: "claude.ai", body: {} });
  assert.equal(created.status, 201);
  const detailPath = `${base}/${created.json.uuid}`;
  const human = crypto.randomUUID(), assistant = crypto.randomUUID();
  await request(service, `${detailPath}/completion`, {
    host: "claude.ai",
    body: {
      prompt: "REST 持久化测试", model: modelIds[1],
      turn_message_uuids: { human_message_uuid: human, assistant_message_uuid: assistant },
    },
  });
  const nextHuman = crypto.randomUUID(), nextAssistant = crypto.randomUUID();
  await request(service, `${detailPath}/completion`, {
    host: "claude.ai",
    body: {
      prompt: "second turn", model: modelIds[1], parent_message_uuid: assistant,
      turn_message_uuids: { human_message_uuid: nextHuman, assistant_message_uuid: nextAssistant },
    },
  });
  const verify = async () => {
    const detail = await request(service, detailPath, { host: "claude.ai" });
    assert.deepEqual(detail.json.chat_messages.map((m) => [m.uuid, m.sender, m.text]), [
      [human, "human", "REST 持久化测试"], [assistant, "assistant", "gateway reply"],
      [nextHuman, "human", "second turn"], [nextAssistant, "assistant", "gateway reply"],
    ]);
    assert.equal(detail.json.current_leaf_message_uuid, nextAssistant);
    assert.equal(detail.json.model, modelIds[1]);
    assert.equal(detail.json.chat_messages[1].parent_message_uuid, human);
    assert.equal(detail.json.chat_messages[2].parent_message_uuid, assistant);
  };
  await verify();
  await stop(service);
  service = await start();
  await verify();
});

test("RPC replies carry the upstream's HTTP error and RPC conversations open with their messages", async () => {
  const conv = "c0c0c0c0-d1d1-42e2-83f3-a4a4a4a4a4a4";
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host: "claude.ai", body, type: "application/proto",
  });
  await rpc("SendAndSettle", send(conv, "case:http-401"));
  const detail = await request(service, `/api/organizations/local/chat_conversations/${conv}`, { host: "claude.ai" });
  const messages = detail.json.chat_messages;
  assert.deepEqual(messages.map((m) => m.sender), ["human", "assistant"]);
  for (const message of messages) {
    for (const field of ["files", "files_v2", "attachments", "sync_sources"]) assert.deepEqual(message[field], [], field);
  }
  assert.equal(messages[0].text, "case:http-401");
  assert.match(messages[1].text, /\[网关错误：上游返回 HTTP 401：invalid x-api-key\]$/);
  assert.equal(messages[1].parent_message_uuid, messages[0].uuid);
  assert.equal(detail.json.current_leaf_message_uuid, messages[1].uuid);
  const list = await request(service, "/api/organizations/local/chat_conversations", { host: "claude.ai" });
  assert.equal(list.json.find((c) => c.uuid === conv).chat_messages, undefined, "会话列表不带消息");
});

test("projects keep their instructions and knowledge, hand them to the model in their chats, and survive a restart", async () => {
  const host = "claude.ai";
  const org = "/api/organizations/local";
  const created = await request(service, `${org}/projects`, {
    host, body: { name: "  小说  ", description: "写一本小说", is_private: true, is_starred: true },
  });
  assert.equal(created.status, 201);
  const project = created.json;
  assert.equal(project.name, "小说");
  assert.equal(project.prompt_template, "");
  assert.equal(project.archived_at, null);
  assert.equal(typeof project.creator.uuid, "string");
  assert.ok(project.permissions.includes("chat_project:chat:create"));
  const base = `${org}/projects/${project.uuid}`;

  // 两种列表都看得到；v1 是数组，v2 是分页。
  assert.deepEqual((await request(service, `${org}/projects?include_harmony_projects=true&limit=30`, { host })).json.map((p) => p.uuid), [project.uuid]);
  const page = (await request(service, `${org}/projects_v2?limit=30&offset=0&filter=is_creator&order_by=latest_activity&is_archived=false`, { host })).json;
  assert.deepEqual(page.data.map((p) => p.uuid), [project.uuid]);
  assert.equal(page.pagination.has_more, false);
  assert.equal((await request(service, `${org}/projects/count`, { host })).json.count, 1);

  const updated = await request(service, base, { host, method: "PUT", body: { prompt_template: "Always answer in haiku." } });
  assert.equal(updated.json.prompt_template, "Always answer in haiku.");
  const doc = await request(service, `${base}/docs`, { host, body: { file_name: "world.md", content: "The capital is Zed." } });
  assert.equal(doc.status, 201);
  assert.equal(doc.json.content, "The capital is Zed.");
  assert.equal((await request(service, `${base}/docs?compact=true`, { host })).json[0].content, undefined);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const boundary = `----test${crypto.randomUUID()}`;
  const uploaded = await request(service, `${base}/upload`, {
    host, type: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="map.png"\r\nContent-Type: image/png\r\n\r\n`),
      png, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  assert.equal(uploaded.json.file_kind, "image");
  assert.equal(uploaded.json.preview_asset.image_width, 1);
  const preview = await request(service, uploaded.json.preview_url, { host });
  assert.deepEqual(preview.bytes, png);

  // REST 建的会话带着项目，回复时项目的指令、文档和图片都发给模型。
  const conv = (await request(service, `${org}/chat_conversations`, { host, body: { project_uuid: project.uuid } })).json;
  assert.equal(conv.project_uuid, project.uuid);
  await request(service, `${org}/chat_conversations/${conv.uuid}/completion`, { host, body: { prompt: "首都在哪？" } });
  const sent = received.at(-1).body;
  assert.match(sent.system[0].text, /Always answer in haiku\./);
  assert.match(sent.system[0].text, /<source>world\.md<\/source>[\s\S]*The capital is Zed\./);
  assert.deepEqual(sent.system[0].cache_control, { type: "ephemeral" });
  assert.equal(sent.messages[0].content[0].type, "image");
  assert.equal(sent.messages[0].content[0].source.data, png.toString("base64"));
  assert.deepEqual(sent.messages[0].content.at(-1), { type: "text", text: "首都在哪？" });
  assert.deepEqual((await request(service, `${base}/conversations_v2?limit=30&offset=0`, { host })).json.data.map((c) => c.uuid), [conv.uuid]);

  // RPC：第一条消息带着项目 id（SendMessage 第 9 号字段）。
  const rpcConv = crypto.randomUUID();
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host, body, type: "application/proto",
  });
  await rpc("SendAndSettle", Buffer.concat([
    header(rpcConv),
    ld(2, Buffer.concat([ld(1, `user-${crypto.randomUUID()}`), ld(2, `assistant-${crypto.randomUUID()}`), ld(3, "RPC 提问"), ld(9, project.uuid)])),
  ]));
  assert.match(received.at(-1).body.system[0].text, /Always answer in haiku\./);
  const listed = decode((await rpc("ListConversations", ld(4, project.uuid))).bytes).map((field) => asMsg(field));
  assert.deepEqual(listed.map((c) => asStr(get(c, 1))).sort(), [conv.uuid, rpcConv].sort());
  assert.ok(listed.every((c) => asStr(get(c, 14)) === project.uuid));
  // 不在项目里的对话不带 system。
  await request(service, `${org}/chat_conversations/${crypto.randomUUID()}/completion`, { host, body: { prompt: "普通对话" } });
  assert.equal(received.at(-1).body.system, undefined);
  // 网页版不先建会话：第一条消息的 create_conversation_params 里带着项目。
  const inline = crypto.randomUUID();
  await request(service, `${org}/chat_conversations/${inline}/completion`, {
    host, body: { prompt: "网页版的第一条", create_conversation_params: { project_uuid: project.uuid, name: "" } },
  });
  assert.match(received.at(-1).body.system[0].text, /Always answer in haiku\./);
  assert.equal((await request(service, `${org}/chat_conversations/${inline}`, { host })).json.project.name, "小说");

  await stop(service);
  service = await start();
  assert.equal((await request(service, base, { host })).json.prompt_template, "Always answer in haiku.");
  assert.equal((await request(service, `${base}/docs`, { host })).json[0].content, "The capital is Zed.");
  assert.equal((await request(service, `${base}/files`, { host })).json[0].file_uuid, uploaded.json.file_uuid);
  await request(service, `${org}/chat_conversations/${conv.uuid}/completion`, { host, body: { prompt: "再问一次" } });
  assert.match(received.at(-1).body.system[0].text, /The capital is Zed\./);

  // 归档后默认列表里没有，按归档筛选才有。
  await request(service, base, { host, method: "PUT", body: { is_archived: true, is_starred: false } });
  assert.deepEqual((await request(service, `${org}/projects_v2?is_archived=false`, { host })).json.data, []);
  assert.equal((await request(service, `${org}/projects_v2?is_archived=true`, { host })).json.data[0].uuid, project.uuid);

  // 移出项目的对话不再带项目上下文。
  const moved = await request(service, `${org}/chat_conversations/move_many`, { host, body: { conversation_uuids: [rpcConv], project_uuid: null } });
  assert.deepEqual(moved.json.moved, [rpcConv]);
  assert.equal((await request(service, `${org}/chat_conversations/${rpcConv}`, { host })).json.project_uuid, null);

  // 删除项目：知识文件和项目里的对话一起删掉。
  const files = path.join(root, "project-files");
  assert.equal(fs.readdirSync(files).length, 2);
  assert.equal((await request(service, base, { host, method: "DELETE" })).status, 204);
  assert.equal((await request(service, base, { host })).status, 404);
  assert.deepEqual(fs.readdirSync(files), []);
  const remaining = (await request(service, `${org}/chat_conversations`, { host })).json.map((c) => c.uuid);
  assert.equal(remaining.includes(conv.uuid), false);
  assert.equal(remaining.includes(rpcConv), true);
});

test("installed template lists its example skills as disabled so Claude does not download them", async () => {
  // 技能内容只在 Anthropic 服务器上，本地装不上；标成已启用会让每次同步都失败（#16）。
  const runtimeDir = path.join(root, "skills-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(runtimeDir, "mock", "api", "skills.json"), JSON.stringify({
    skills: [{ id: "morning", name: "morning", enabled: true }, { id: "learn", name: "learn", enabled: false }],
  }));
  const instance = await start({ CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache") }, runtimeDir);
  try {
    const list = await request(instance, "/api/organizations/local/skills/list-skills", { host: "claude.ai" });
    assert.deepEqual(list.json.skills, [{ id: "morning", name: "morning", enabled: false }, { id: "learn", name: "learn", enabled: false }]);
    const download = await request(instance, "/api/organizations/local/skills/download-dot-skill-file?skill_id=morning&entrypoint=local-agent", { host: "claude.ai" });
    assert.equal(download.status, 404);
    assert.equal(download.json.error.type, "not_found_error");
  } finally {
    await stop(instance);
  }
});

test("1p recorded mode exposes local skills, serves .skill zips, and persists uploaded skill ZIPs across restarts", async () => {
  const { buildZip, parseZip } = await import("./skills.mjs");
  const skillsRoot = path.join(root, "skills-e2e-store");
  const claudeHomeSkills = path.join(root, "skills-e2e-home");
  const skillsPluginRoot = path.join(root, "skills-e2e-plugin");

  // 1. 预置 ~/.claude/skills 里的本地技能
  fs.mkdirSync(path.join(claudeHomeSkills, "code-review", "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHomeSkills, "code-review", "SKILL.md"),
    "---\nname: code-review\ndescription: Local CLI review skill\n---\n\nAlways review diffs carefully.\n"
  );
  fs.writeFileSync(path.join(claudeHomeSkills, "code-review", "scripts", "lint.sh"), "#!/bin/sh\necho ok\n");

  // 2. 预置 skills-plugin 里 magpie 同步的用户技能与桌面端内置技能（内置应被跳过）
  const pluginOrg = path.join(skillsPluginRoot, "acc-1", "org-1");
  fs.mkdirSync(path.join(pluginOrg, "skills", "magpie-helper"), { recursive: true });
  fs.mkdirSync(path.join(pluginOrg, "skills", "setup-claude"), { recursive: true });
  fs.writeFileSync(path.join(pluginOrg, "manifest.json"), JSON.stringify({
    skills: [
      { skillId: "magpie-1", name: "magpie-helper", creatorType: "user", enabled: true },
      { skillId: "setup-claude", name: "setup-claude", creatorType: "anthropic", enabled: true },
    ],
  }));
  fs.writeFileSync(
    path.join(pluginOrg, "skills", "magpie-helper", "SKILL.md"),
    "---\nname: magpie-helper\ndescription: Synced by magpie\n---\n\nMagpie body.\n"
  );
  fs.writeFileSync(
    path.join(pluginOrg, "skills", "setup-claude", "SKILL.md"),
    "---\nname: setup-claude\ndescription: Builtin\n---\n\nBuiltin.\n"
  );

  const env = {
    CLAUDE_LOCAL_SKILLS_ROOT: skillsRoot,
    CLAUDE_LOCAL_SKILLS_SOURCES: JSON.stringify([
      { kind: "claude-home", path: claudeHomeSkills },
      { kind: "skills-plugin", path: skillsPluginRoot },
    ]),
  };

  let uploadedId = "";
  const first = await start(env);
  try {
    // 列表与「自定义 → Skills → 我的」均可见本机已有技能且不含内置 setup-claude
    const list = await request(first, "/api/organizations/local/skills/list-skills?include_wiggle_skills=true&entrypoint=local-agent", { host: "claude.ai" });
    assert.equal(list.status, 200);
    const names = list.json.skills.map((s) => s.name).sort();
    assert.deepEqual(names, ["code-review", "magpie-helper"]);
    const codeReview = list.json.skills.find((s) => s.name === "code-review");
    assert.equal(codeReview.enabled, true);
    assert.equal(codeReview.creator_type, "user");

    const mine = await request(first, "/api/organizations/local/library/mine?kind=skill", { host: "claude.ai" });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.json.items.map((item) => item.name).sort(), ["code-review", "magpie-helper"]);
    assert.equal(mine.json.items[0].viewer.installed.can_toggle, true);

    // 下载 .skill 包给 Cowork 挂载
    const dl = await request(first, `/api/organizations/local/skills/download-dot-skill-file?skill_id=${encodeURIComponent(codeReview.id)}&entrypoint=local-agent`, { host: "claude.ai" });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers["content-type"], "application/zip");
    const unpacked = parseZip(dl.bytes);
    assert.equal(unpacked.commonTopDir, "code-review");
    assert.ok(unpacked.files.some((f) => f.path === "SKILL.md"));
    assert.ok(unpacked.files.some((f) => f.path === "scripts/lint.sh" && f.data.toString("utf8").includes("echo ok")));

    // 通过「添加 Skill」上传自定义技能 ZIP（保留 SKILL.md、脚本与模板）
    const zipBuf = buildZip([
      { name: "deploy-pack/SKILL.md", data: Buffer.from("---\nname: deploy-pack\ndescription: Custom deploy pack\n---\n\nRun deploy script.\n") },
      { name: "deploy-pack/scripts/deploy.sh", data: Buffer.from("#!/bin/sh\necho deploy\n"), mode: 0o755 },
      { name: "deploy-pack/templates/release.md", data: Buffer.from("# Release {{version}}\n") },
    ]);
    const boundary = "----ClaudeMomSkillBoundary";
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="deploy-pack.zip"\r\nContent-Type: application/zip\r\n\r\n`),
      zipBuf,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await request(first, "/api/organizations/local/skills/upload-skill?overwrite=false&only_if_contained=true", {
      host: "claude.ai",
      method: "POST",
      type: `multipart/form-data; boundary=${boundary}`,
      body: multipartBody,
    });
    assert.equal(up.status, 200);
    assert.deepEqual(up.json.validation_errors, []);
    assert.equal(up.json.only_if_contained, true);
    assert.equal(up.json.skill.name, "deploy-pack");
    assert.equal(up.json.skill.enabled, true);
    uploadedId = up.json.skill.id;

    // 关闭 code-review 开关，验证持久化
    const dis = await request(first, "/api/organizations/local/skills/disable-skill", {
      host: "claude.ai",
      method: "POST",
      body: { skill_id: codeReview.id },
    });
    assert.equal(dis.status, 200);
    assert.equal(dis.json.skill.enabled, false);
  } finally {
    await stop(first);
  }

  // 重启本地服务后，上传的 ZIP 技能（含脚本和模板）与启停状态均保留
  const second = await start(env);
  try {
    const list2 = await request(second, "/api/organizations/local/skills/list-skills", { host: "claude.ai" });
    assert.equal(list2.status, 200);
    const deploy = list2.json.skills.find((s) => s.id === uploadedId);
    const review = list2.json.skills.find((s) => s.name === "code-review");
    assert.ok(deploy, "uploaded skill must survive restart");
    assert.equal(deploy.enabled, true);
    assert.equal(review.enabled, false, "disabled toggle must survive restart");

    const dl2 = await request(second, `/api/organizations/local/skills/download-dot-skill-file?skill_id=${encodeURIComponent(uploadedId)}`, { host: "claude.ai" });
    assert.equal(dl2.status, 200);
    const parsed2 = parseZip(dl2.bytes);
    assert.deepEqual(
      parsed2.files.map((f) => f.path).sort(),
      ["SKILL.md", "scripts/deploy.sh", "templates/release.md"]
    );
  } finally {
    await stop(second);
  }
});
test("enabled extension packages are injected into the page shell and served same-origin", async () => {
  const resources = path.join(root, "desktop-resources-nonce");
  writeAsar(resources, {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><script nonce="abc+/=">window.fixtureAppStarted = true;</script></head><body></body></html>',
  });
  const writeExtension = (dir, manifest, files = {}) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), body);
    }
  };
  const builtin = path.join(root, "extensions-builtin");
  const user = path.join(root, "extensions");
  const state = path.join(root, "extensions.json");
  writeExtension(path.join(builtin, "pet"), { id: "pet", name: "Pet", version: "1.0.0", scripts: ["pet.js"] }, { "pet.js": "window.pet = 1;" });
  // 同 id 以内置为准。
  writeExtension(path.join(user, "pet"), { id: "pet", name: "Fake", version: "9.0.0", scripts: ["pet.js"] }, { "pet.js": "window.fake = 1;" });
  writeExtension(path.join(user, "theme"), {
    id: "theme", name: "Theme", version: "0.2.0-beta.1", styles: ["css/theme.css"], scripts: ["a.js", "b.js", "link.js"],
  }, { "css/theme.css": "body { color: red; }", "a.js": "window.a = 1;", "b.js": "window.b = 1;", "secret.js": "unlisted" });
  fs.writeFileSync(path.join(root, "outside.js"), "outside");
  fs.symlinkSync(path.join(root, "outside.js"), path.join(user, "theme", "link.js"));
  writeExtension(path.join(user, "broken"), { id: "other", name: "Broken", version: "1.0.0", scripts: ["x.js"] }, { "x.js": "bad" });
  writeExtension(path.join(user, "off"), { id: "off", name: "Off", version: "1.0.0", scripts: ["off.js"] }, { "off.js": "off" });
  fs.writeFileSync(state, JSON.stringify({ enabled: ["theme", "pet", "broken", "Bad ID", 3] }));

  const shellOf = async (instance) => (await request(instance, "/new", { host: "claude.ai" })).bytes.toString("utf8");
  const get = (instance, pathname, options = {}) => request(instance, pathname, { host: "claude.ai", ...options });
  const instance = await start({
    CLAUDE_LOCAL_DESKTOP_RESOURCES: resources,
    CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR: builtin,
    CLAUDE_LOCAL_EXTENSIONS_DIR: user,
    CLAUDE_LOCAL_EXTENSIONS_STATE: state,
  });
  try {
    const html = await shellOf(instance);
    const n = ' nonce="abc+/="';
    const tags = `<script src="/__codex_plus/ext/pet/pet.js"${n}></script>` +
      `<link rel="stylesheet" href="/__codex_plus/ext/theme/css/theme.css"${n}>` +
      `<script src="/__codex_plus/ext/theme/a.js"${n}></script>` +
      `<script src="/__codex_plus/ext/theme/b.js"${n}></script>` +
      `<script src="/__codex_plus/ext/theme/link.js"${n}></script>`;
    // 按 id 排序、每个扩展先样式后脚本；在本地化 shim 之后、官方脚本之前。清单不合法和没启用的不注入。
    assert.ok(html.includes(`<script src="/__codex_plus/claude-localization.js"></script>${tags}<script${n}>`), html);
    assert.equal([...html.matchAll(/__codex_plus\/ext\//g)].length, 5);

    const js = await get(instance, "/__codex_plus/ext/theme/a.js");
    assert.equal(js.status, 200);
    assert.equal(js.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(js.headers["cache-control"], "no-store");
    assert.equal(js.bytes.toString("utf8"), "window.a = 1;");
    assert.equal((await get(instance, "/__codex_plus/ext/theme/css/theme.css")).headers["content-type"], "text/css; charset=utf-8");
    assert.equal((await get(instance, "/__codex_plus/ext/pet/pet.js")).bytes.toString("utf8"), "window.pet = 1;");
    for (const pathname of [
      "/__codex_plus/ext/theme/secret.js", "/__codex_plus/ext/theme/link.js", "/__codex_plus/ext/theme/manifest.json",
      "/__codex_plus/ext/theme/..%2f..%2foutside.js", "/__codex_plus/ext/theme/%2e%2e/%2e%2e/outside.js",
      "/__codex_plus/ext/off/off.js", "/__codex_plus/ext/broken/x.js", "/__codex_plus/ext/theme", "/__codex_plus/ext/",
    ]) {
      assert.equal((await get(instance, pathname)).status, 404, pathname);
    }
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js", { method: "POST", body: {} })).status, 404);

    // 开关和文件都是每次请求现读，不用重启。
    fs.writeFileSync(path.join(user, "theme", "a.js"), "window.a = 2;");
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js")).bytes.toString("utf8"), "window.a = 2;");
    fs.writeFileSync(state, JSON.stringify({ enabled: ["pet"] }));
    assert.doesNotMatch(await shellOf(instance), /__codex_plus\/ext\/theme\//);
    assert.equal((await get(instance, "/__codex_plus/ext/theme/a.js")).status, 404);
    fs.writeFileSync(state, "not json");
    assert.doesNotMatch(await shellOf(instance), /__codex_plus\/ext\//);
  } finally {
    await stop(instance);
  }
});

// 计划样本由 Rust 测试生成（src/extensions/plan.rs 的 the_plan_matches_the_fixture_the_node_tests_use），两边对同一份形状。
function writePagePlan(planFile, packageRoot, { mode = 0o600, mutate = (plan) => plan } = {}) {
  const text = fs.readFileSync(path.join(here, "fixtures", "page-plan.json"), "utf8")
    .split("<ROOT>").join(JSON.stringify(packageRoot).slice(1, -1))
    .split("<RUNTIME>").join("window.fixtureRuntime = true;");
  fs.writeFileSync(planFile, JSON.stringify(mutate(JSON.parse(text))), { mode });
  fs.chmodSync(planFile, mode);
}

test("codexpp packages get the page runtime, one script each, and a guarded way to call their backend", async () => {
  const resources = path.join(root, "desktop-resources-codexpp");
  writeAsar(resources, {
    "index.html": '<!doctype html><html data-build-id="fixture-build"><head><meta charset="UTF-8"><script nonce="n1">window.fixtureAppStarted = true;</script></head><body></body></html>',
  });
  const home = path.join(root, "codexpp-home");
  const dir = path.join(home, "extensions", "demo");
  fs.mkdirSync(path.join(dir, "css"), { recursive: true });
  fs.writeFileSync(path.join(dir, "codexpp.json"), "{}");
  // 文件夹里有 codexpp.json：即使同时放了 manifest.json 并启用，也不走旧格式那条注入。
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", scripts: ["main.js"] }));
  fs.writeFileSync(path.join(dir, "main.js"), "window.demoRan = 1;");
  fs.writeFileSync(path.join(dir, "css", "a.css"), "body { color: red; }");
  fs.writeFileSync(path.join(dir, "backend.mjs"), `
    export default function create(ctx) {
      let count = 0;
      return {
        status: (params) => ({ count: ++count, params, host: ctx.host, extension: ctx.extension, cwd: process.cwd(), leaked: Object.keys(process.env).filter((name) => /^(CLAUDE_LOCAL_|CODEX_PLUS_)/.test(name)) }),
        config: () => ctx.config,
        fail: () => { throw new Error("boom"); },
        tick: () => { ctx.emit("tick", { n: 1 }); return true; },
        hidden: () => "not declared",
      };
    }`);
  const state = path.join(home, "extensions.json");
  fs.writeFileSync(state, JSON.stringify({ enabled: ["demo"] }));
  const planFile = path.join(home, "page-plan.json");
  const statusFile = path.join(home, "page-status.json");
  writePagePlan(planFile, home);

  const instance = await start({
    CLAUDE_LOCAL_DESKTOP_RESOURCES: resources,
    CLAUDE_LOCAL_EXTENSIONS_DIR: path.join(home, "extensions"),
    CLAUDE_LOCAL_EXTENSIONS_STATE: state,
    CLAUDE_LOCAL_PAGE_PLAN: planFile,
    CLAUDE_LOCAL_PAGE_STATUS: statusFile,
  });
  const sameOrigin = { "sec-fetch-site": "same-origin" };
  const get = (pathname, extraHeaders = sameOrigin) => request(instance, pathname, { host: "claude.ai", extraHeaders });
  const shellOf = async () => (await request(instance, "/new", { host: "claude.ai" })).bytes.toString("utf8");
  try {
    const html = await shellOf();
    assert.ok(html.includes(
      '<script src="/__codex_plus/rt/runtime.js" nonce="n1" defer></script><script src="/__codex_plus/pkg/l-demo.js" nonce="n1" defer></script><script nonce="n1">',
    ), html);
    assert.doesNotMatch(html, /__codex_plus\/ext\/demo\//);
    assert.equal((await get("/__codex_plus/ext/demo/main.js")).status, 404);

    // 运行时带着令牌：只给同源请求，占位符换成本次启动的令牌。
    const runtimeScript = await get("/__codex_plus/rt/runtime.js");
    assert.equal(runtimeScript.status, 200);
    assert.equal(runtimeScript.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(runtimeScript.headers["cache-control"], "no-store");
    const source = runtimeScript.bytes.toString("utf8");
    assert.doesNotMatch(source, /__CODEXPP_PAGE_TOKEN__/);
    assert.ok(source.endsWith("window.fixtureRuntime = true;"));
    const boot = JSON.parse(/^window\.__codexPlusClaudeBoot = (.*);$/m.exec(source)[1]);
    assert.match(boot.token, /^[0-9a-f]{64}$/);
    assert.deepEqual(boot.packages, [{ key: "local:demo", name: "Demo", slug: "l-demo" }]);
    for (const headers of [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      assert.equal((await get("/__codex_plus/rt/runtime.js", headers)).status, 404);
      assert.equal((await get("/__codex_plus/pkg/l-demo.js", headers)).status, 404);
    }

    // 包脚本：样式变成字符串字面量，脚本现读；密钥不在里面。
    const packageScript = (await get("/__codex_plus/pkg/l-demo.js")).bytes.toString("utf8");
    assert.ok(packageScript.includes('runtime.addStyle(meta.key, "css/a.css", "body { color: red; }");'), packageScript);
    assert.ok(packageScript.includes("window.demoRan = 1;"));
    assert.doesNotMatch(packageScript, /sk-fixture/);
    assert.doesNotThrow(() => new Function(packageScript));
    fs.writeFileSync(path.join(dir, "main.js"), "window.demoRan = 2;");
    assert.ok((await get("/__codex_plus/pkg/l-demo.js")).bytes.toString("utf8").includes("window.demoRan = 2;"));
    for (const pathname of ["/__codex_plus/pkg/l-other.js", "/__codex_plus/pkg/l-demo", "/__codex_plus/pkg/..%2fl-demo.js", "/__codex_plus/rt/other.js"]) {
      assert.equal((await get(pathname)).status, 404, pathname);
    }

    // 页面接口第一层：同源、来源、令牌、JSON、POST，缺一个都不行。
    const good = { ...sameOrigin, origin: "https://claude.ai", "x-codex-plus-ext": boot.token };
    const api = (op, body, extraHeaders = good, options = {}) =>
      request(instance, `/__codex_plus/api/v1/${op}`, { host: "claude.ai", body, extraHeaders, ...options });
    const call = { key: "local:demo", method: "status", params: { a: 1 } };
    for (const [label, headers, status] of [
      ["没有令牌", { ...good, "x-codex-plus-ext": "" }, 403],
      ["令牌不对", { ...good, "x-codex-plus-ext": "0".repeat(64) }, 403],
      ["跨站", { ...good, "sec-fetch-site": "cross-site" }, 403],
      ["别的来源", { ...good, origin: "https://evil.example" }, 403],
      ["没有来源", { ...sameOrigin, "x-codex-plus-ext": boot.token }, 403],
    ]) {
      const refused = await api("call", call, headers);
      assert.equal(refused.status, status, label);
      assert.equal(refused.json.ok, false, label);
    }
    assert.equal((await api("call", call, good, { type: "text/plain" })).status, 415);
    assert.equal((await api("call", undefined, good, { method: "GET" })).status, 405);
    assert.equal((await api("nope", call)).status, 404);
    assert.equal((await api("call", Buffer.from("{bad"))).status, 400);
    assert.equal((await api("call", { ...call, params: "x".repeat(1024 * 1024) })).status, 413);
    assert.equal(fs.existsSync(path.join(home, "extension-data")), false, "被拒的调用不该把后台拉起来");

    // 第二层：只有启用中的包、声明过的方法和路由。
    assert.equal((await api("call", { ...call, key: "local:other" })).json.code, "not_enabled");
    for (const method of ["hidden", "__proto__", "constructor", ""]) {
      const refused = await api("call", { ...call, method });
      assert.deepEqual([refused.status, refused.json.code], [403, "unsupported"], method);
    }
    const first = await api("call", call);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(first.json.result.params, { a: 1 });
    assert.deepEqual([first.json.result.count, first.json.result.host, first.json.result.extension], [1, "claudeDesktop", "demo"]);
    assert.equal(fs.realpathSync(first.json.result.cwd), fs.realpathSync(path.join(home, "extension-data", "demo")));
    assert.deepEqual(first.json.result.leaked, [], "后台进程拿不到本地服务的环境变量（里面有上游的 Key）");
    assert.equal((await api("call", call)).json.result.count, 2, "后台常驻，两次调用是同一个实例");
    assert.deepEqual((await api("call", { key: "local:demo", method: "config" })).json.result, { minutes: 5, token: "sk-fixture" });
    const failed = await api("call", { key: "local:demo", method: "fail" });
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /boom/);

    // 事件：从队尾开始订阅，之后长轮询取走新事件。
    const latest = await api("events", { key: "local:demo", since: "latest" });
    assert.deepEqual([latest.json.result.events.length, latest.json.result.running], [0, true]);
    assert.equal((await api("call", { key: "local:demo", method: "tick" })).json.result, true);
    const events = await api("events", { key: "local:demo", since: latest.json.result.next, waitMs: 2000 });
    assert.deepEqual(events.json.result.events.map((item) => [item.event, item.payload]), [["tick", { n: 1 }]]);
    assert.deepEqual((await api("stop", { key: "local:demo" })).json.result, { stopped: false });

    // 路由：要既在 Claude 开放的路由里，又在清单 permissions.routes 里。
    assert.equal((await api("route", { key: "local:demo", route: "/backend/status" })).json.result.host, "claudeDesktop");
    assert.equal((await api("route", { key: "local:demo", route: "/usage/history" })).json.code, "unsupported");
    assert.equal((await api("route", { key: "local:demo", route: "/diagnostics/log" })).json.code, "unsupported");
    assert.equal((await api("config", { key: "local:demo", values: {} })).json.code, "unsupported");

    // 页面回报的加载结果落盘，只留认识的字段。
    const saved = await api("status", { scripts: { "local:demo": { status: "failed", error: "x".repeat(9000), unsupported: ["registerSlot:a", 3], extra: 1 } }, mounts: { rail: "ok", bad: {} } });
    assert.equal(saved.status, 200);
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    assert.deepEqual(Object.keys(status.scripts["local:demo"]).sort(), ["error", "loadedAt", "status", "unsupported"]);
    assert.equal(status.scripts["local:demo"].error.length, 4000);
    assert.deepEqual([status.scripts["local:demo"].unsupported, status.mounts], [["registerSlot:a"], { rail: "ok" }]);

    // 计划变了不用重启：停用后页面上什么都不加，脚本和接口都关上，后台随下一次回报停掉。
    writePagePlan(planFile, home, { mutate: (plan) => ({ ...plan, runtime: null, packages: [] }) });
    assert.doesNotMatch(await shellOf(), /__codex_plus\/(rt|pkg)\//);
    assert.equal((await get("/__codex_plus/rt/runtime.js")).status, 404);
    assert.equal((await api("call", call)).json.code, "not_enabled");
    await api("status", { scripts: {} });
    writePagePlan(planFile, home);
    assert.equal((await api("call", call)).json.result.count, 1, "停用再启用后是新的后台实例");

    // 别人也能读的计划文件不认（里面有给后台的配置）。
    if (process.platform !== "win32") {
      writePagePlan(planFile, home, { mode: 0o644 });
      assert.doesNotMatch(await shellOf(), /__codex_plus\/(rt|pkg)\//);
    }
  } finally {
    await stop(instance);
  }
});

test("with an external host the backend calls are forwarded instead of spawning a backend here", async () => {
  const home = path.join(root, "codexpp-forward");
  fs.mkdirSync(path.join(home, "extensions", "demo"), { recursive: true });
  const planFile = path.join(home, "page-plan.json");
  writePagePlan(planFile, home);
  const seen = [];
  const hostToken = crypto.randomUUID();
  const externalHost = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ url: req.url, token: req.headers["x-codex-plus-claude-ext"], body });
      const reply = body.method === "fail" ? { ok: false, error: "host says no", code: "unsupported" } : { ok: true, result: { from: "host", op: req.url } };
      res.writeHead(reply.ok ? 200 : 403, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  externalHost.listen(0, "127.0.0.1");
  await once(externalHost, "listening");
  const receipt = path.join(home, "claude-ext-host.json");
  fs.writeFileSync(receipt, JSON.stringify({ port: externalHost.address().port, token: hostToken }), { mode: 0o600 });
  const instance = await start({ CLAUDE_LOCAL_PAGE_PLAN: planFile, CLAUDE_LOCAL_EXT_HOST_RECEIPT: receipt });
  try {
    const source = (await request(instance, "/__codex_plus/rt/runtime.js", { host: "claude.ai", extraHeaders: { "sec-fetch-site": "same-origin" } })).bytes.toString("utf8");
    const token = JSON.parse(/^window\.__codexPlusClaudeBoot = (.*);$/m.exec(source)[1]).token;
    const api = (op, body) => request(instance, `/__codex_plus/api/v1/${op}`, {
      host: "claude.ai", body, extraHeaders: { "sec-fetch-site": "same-origin", origin: "https://claude.ai", "x-codex-plus-ext": token },
    });
    const called = await api("call", { key: "local:demo", method: "status", params: { a: 1 }, instance: "page-1" });
    assert.deepEqual(called.json, { ok: true, result: { from: "host", op: "/claude-ext/v1/call" } });
    assert.deepEqual(seen[0], { url: "/claude-ext/v1/call", token: hostToken, body: { key: "local:demo", method: "status", params: { a: 1 }, instance: "page-1" } });
    assert.equal(fs.existsSync(path.join(home, "extension-data")), false);
    assert.equal((await api("events", { key: "local:demo", since: 3, waitMs: 0 })).json.result.op, "/claude-ext/v1/events");
    assert.equal((await api("config", { key: "local:demo", values: { minutes: 1 } })).json.result.op, "/claude-ext/v1/config");
    const refused = await api("call", { key: "local:demo", method: "fail" });
    assert.deepEqual([refused.status, refused.json.error, refused.json.code], [403, "host says no", "unsupported"]);
    // 声明约束仍在本地先查一遍：没声明的方法到不了托管方。
    const before = seen.length;
    assert.equal((await api("call", { key: "local:demo", method: "hidden" })).status, 403);
    assert.equal(seen.length, before);
    // 托管方不在线：给出明确的原因，不会卡住。
    fs.rmSync(receipt);
    const offline = await api("call", { key: "local:demo", method: "status" });
    assert.deepEqual([offline.status, offline.json.code], [503, "host_offline"]);
    assert.match(offline.json.error, /Codex\+\+/);
  } finally {
    await stop(instance);
    externalHost.close();
  }
});

test("managed SIGTERM and stdin closure flush state and release the listener", async () => {
  await stop(service, true);
  await assert.rejects(request(service, "/__codex_claude_local/health"));
  service = await start({
    CLAUDE_LOCAL_COMPUTER_USE: "1", CLAUDE_LOCAL_BACKGROUND_MODE: "0", CLAUDE_LOCAL_FORCE_BACKGROUND_MODE: "1",
    CLAUDE_LOCAL_LOCALIZATION: "0",
  });
  const flags = await request(service, "/api/desktop/features", { host: "claude.ai" });
  assert.deepEqual(flags.json.features["1291166712"].value, { enabled: true, appScopedEnabled: false });
  // 强制后台模式：把 macOS 版本上限抬高，新系统上不再判为「暂不支持」。
  assert.deepEqual(flags.json.features["1346958739"].value, { major: 99, minor: 9999 });
  const bootstrap = await request(service, "/edge-api/bootstrap", { host: "claude.ai" });
  assert.equal(bootstrap.json.locale, "en-US");
  const shell = await request(service, "/new", { host: "claude.ai" });
  assert.doesNotMatch(shell.bytes.toString("utf8"), /__codex_plus\/claude-localization\.js/);
  assert.doesNotMatch(shell.bytes.toString("utf8"), /name="i18n-catalogs"/);
  assert.equal((await request(service, "/__codex_plus/claude-localization.js", { host: "claude.ai" })).status, 404);
});

test("state loader validates contracts, preserves corrupt files and settles interrupted turns", () => {
  const invalid = path.join(root, "invalid.json");
  fs.writeFileSync(invalid, JSON.stringify({ version: 1, conversations: [{}], notifications: [] }));
  const original = fs.readFileSync(invalid);
  const warnings = [];
  const store = createStateStore(invalid, new Map(), new Map(), (message) => warnings.push(message));
  store.flush();
  assert.deepEqual(fs.readFileSync(invalid), original);
  assert.equal(warnings.length, 1);
  const oversized = path.join(root, "oversized.json");
  const fd = fs.openSync(oversized, "w", 0o600);
  fs.ftruncateSync(fd, 32 * 1024 * 1024 + 1);
  fs.closeSync(fd);
  const oversizedWarnings = [];
  createStateStore(oversized, new Map(), new Map(), (message) => oversizedWarnings.push(message));
  assert.equal(oversizedWarnings.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  state.conversations[0].turns[0].complete = false;
  fs.writeFileSync(path.join(root, "interrupted.json"), JSON.stringify(state));
  const conversations = new Map();
  createStateStore(path.join(root, "interrupted.json"), conversations, new Map());
  assert.equal(conversations.values().next().value.turns[0].stopReason, "interrupted");
  assert.equal(conversations.values().next().value.turns[0].complete, true);
});

test("installed plugins survive a restart and state without them still loads", () => {
  const file = path.join(root, "plugins-state.json");
  const plugin = {
    id: "plugin_fixture01", manifest_name: "demo-manifest",
    source: { type: "directory", repository: { url: "https://github.com/acme/tools", reviewed_commit: "0".repeat(40) } },
  };
  createStateStore(file, new Map(), new Map(), undefined, new Map([[plugin.id, plugin]])).flush();
  const restored = new Map();
  createStateStore(file, new Map(), new Map(), undefined, restored);
  assert.deepEqual([...restored], [[plugin.id, plugin]]);

  // 0.1.9 及以前的状态文件没有 plugins。
  const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
  delete legacy.plugins;
  fs.writeFileSync(file, JSON.stringify(legacy));
  const warnings = [];
  createStateStore(file, new Map(), new Map(), (message) => warnings.push(message), new Map());
  assert.deepEqual(warnings, []);

  // 记录里没有能下载的源码位置：整份状态按损坏处理，不带着装不了的插件跑。
  fs.writeFileSync(file, JSON.stringify({ ...legacy, plugins: [{ id: "plugin_fixture01", manifest_name: "demo-manifest" }] }));
  createStateStore(file, new Map(), new Map(), (message) => warnings.push(message), new Map());
  assert.equal(warnings.length, 1);
});

test("gateway contracts keep duplicate model names distinct and old sessions use the default", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_SMALL_MODEL: modelIds[2],
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
  });
  assert.equal(gatewayTarget(config, "/v1/messages?x=1").href, "https://localhost/gw/test/v1/messages?x=1");
  assert.equal(gatewayModel(config, modelIds[3]), modelIds[3]);
  assert.equal(gatewayModel(config, modelIds[4]), modelIds[4]);
  assert.equal(gatewayModel(config, undefined), modelIds[0]);
  assert.equal(gatewayModel(config, "claude-native-default"), modelIds[0]);
  assert.equal(gatewayModel(config, "claude-haiku-4-5"), modelIds[2]);
});

test("OpenCode Go upstreams get a stable x-opencode-session and other upstreams get nothing", () => {
  const opencode = new URL("https://opencode.ai/zen/go/v1/messages");
  assert.deepEqual(opencodeSessionHeaders(new URL("https://api.deepseek.com/anthropic/v1/messages"), () => "s1"), {});
  assert.deepEqual(opencodeSessionHeaders(opencode, () => "conv-1"), { "x-opencode-session": "conv-1" });
  const fallback = opencodeSessionHeaders(opencode)["x-opencode-session"];
  assert.match(fallback, /^[0-9a-f-]{36}$/);
  assert.equal(opencodeSessionHeaders(new URL("https://api.opencode.ai/v1"), () => "")["x-opencode-session"], fallback);
  assert.equal(opencodeSessionHeaders(opencode, () => "bad\r\nvalue")["x-opencode-session"], fallback);

  const id = "11111111-2222-4333-8444-555555555555";
  const body = (metadata) => Buffer.from(JSON.stringify({ model: "m", metadata }));
  assert.equal(requestSessionId({ "x-claude-code-session-id": id }, body({})), id);
  assert.equal(requestSessionId({}, body({ session_id: id })), id);
  assert.equal(requestSessionId({}, body({ user_id: `user_abc_account_x_session_${id}` })), id);
  assert.equal(requestSessionId({}, body({ user_id: JSON.stringify({ device_id: "d", session_id: id }) })), id);
  assert.equal(requestSessionId({}, body({ user_id: "local-test" })), "");
  assert.equal(requestSessionId({}, Buffer.from("not json")), "");
});

test("gateway aliases preserve the configured ID and only resolve unique window or namespace matches", () => {
  const opus = "relay.anthropic.claude-opus[1m]";
  const models = [opus, "relay/sonnet[128k]", "alpha/shared", "beta/shared", "shared[1m]",
    "alpha/duplicate", "beta.duplicate[128k]", "relay/preview[beta]", "alpha/sized[128k]", "beta/sized[1m]"];
  for (const pool of [models, [...models].reverse()]) {
    const config = { managed: true, model: "default", smallModel: "small", models: pool };
    for (const [requested, expected] of [
      [opus, opus], ["relay.anthropic.claude-opus", opus], ["claude-opus", opus],
      ["sonnet", "relay/sonnet[128k]"], ["shared", "shared[1m]"], ["alpha/shared", "alpha/shared"],
      ["sized[1m]", "beta/sized[1m]"], ["sized[32k]", "default"], ["sized", "default"],
      ["duplicate", "default"], ["preview", "default"], ["nus", "default"], ["claude-haiku-4", "small"],
    ]) {
      assert.equal(gatewayModel(config, requested), expected, requested);
    }
    const payload = gatewayBody(config, Buffer.from(JSON.stringify({ model: "claude-opus", messages: [] })));
    assert.equal(JSON.parse(payload).model, opus);
    assert.equal(gatewayModel({ ...config, managed: false }, "duplicate"), "duplicate");
  }
});

test("gatewayBody strips billing headers narrowly for non-OAuth keys and preserves cache_control semantics (#72)", () => {
  const apiConfig = { managed: true, model: "deepseek-chat", smallModel: "deepseek-chat", models: ["deepseek-chat"], key: "sk-ant-api03-test" };
  const oauthConfig = { ...apiConfig, key: "sk-ant-oat01-real-oauth" };
  const run = (config, body) => gatewayBody(config, Buffer.from(JSON.stringify(body)));

  // 数组形式：两种拼写均剔除，仅 cch 不同时序列化结果逐字节一致。
  for (const headerName of ["x-anthropic-billing-header", "x-anthropic-billing-hdr"]) {
    const promptBlock = { type: "text", text: "System prompt", cache_control: { type: "ephemeral" } };
    const buf1 = run(apiConfig, {
      model: "deepseek-chat",
      system: [{ type: "text", text: `${headerName}: cc_version=2.1.355; cch=aaaa1;` }, promptBlock],
      messages: [{ role: "user", content: "hi" }],
    });
    const buf2 = run(apiConfig, {
      model: "deepseek-chat",
      system: [{ type: "text", text: `${headerName}: cc_version=2.1.355; cch=bbbb2;` }, promptBlock],
      messages: [{ role: "user", content: "hi" }],
    });
    assert.deepEqual(buf1, buf2);
    assert.deepEqual(JSON.parse(buf1).system, [promptBlock]);
  }

  // 剔除后数组变空时省略 system 字段，避免发送空数组被上游拒收。
  const emptyAfterStrip = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [{ type: "text", text: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=12345;" }],
    messages: [{ role: "user", content: "hi" }],
  }));
  assert.equal("system" in emptyAfterStrip, false);

  // 字符串形式：首行后还有正文时只删首行与紧邻空行；只有计费行时省略 system。
  assert.equal(
    JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;\n\nReal system prompt",
      messages: [],
    })).system,
    "Real system prompt",
  );
  assert.equal(
    JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=11111;\r\nLine 1\r\nLine 2",
      messages: [],
    })).system,
    "Line 1\r\nLine 2",
  );
  assert.equal(
    "system" in JSON.parse(run(apiConfig, {
      model: "deepseek-chat",
      system: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;\n",
      messages: [],
    })),
    false,
  );

  // 窄匹配：用户消息、非开头的普通系统文本、缺冒号或相似前缀均不改动。
  const untouchedMessages = [
    { role: "user", content: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;" },
    { role: "user", content: [{ type: "text", text: "x-anthropic-billing-hdr: cch=22222;" }] },
  ];
  const untouchedSystem = [
    { type: "text", text: "Never emit x-anthropic-billing-header: cch=11111; in replies." },
    { type: "text", text: "Intro line\nx-anthropic-billing-hdr: cch=22222;" },
    { type: "text", text: "x-anthropic-billing-header without colon" },
    { type: "text", text: "x-anthropic-billing-headers: different-name" },
  ];
  const narrow = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: untouchedSystem,
    messages: untouchedMessages,
  }));
  assert.deepEqual(narrow.system, untouchedSystem);
  assert.deepEqual(narrow.messages, untouchedMessages);

  // 以头名开头但不是归因格式的说明文字整段保留；裸 \r 换行后的正文不丢。
  for (const [system, expected] of [
    ["x-anthropic-billing-header: never forward this header.", "x-anthropic-billing-header: never forward this header."],
    ["x-anthropic-billing-header: cch=1; You are helpful.", "x-anthropic-billing-header: cch=1; You are helpful."],
    ["x-anthropic-billing-header: cc_version=2.1.355; cch=1;\rLine 1\nLine 2", "Line 1\nLine 2"],
  ]) {
    assert.equal(JSON.parse(run(apiConfig, { model: "deepseek-chat", system, messages: [] })).system, expected);
    assert.deepEqual(
      JSON.parse(run(apiConfig, { model: "deepseek-chat", system: [{ type: "text", text: system }], messages: [] })).system,
      [{ type: "text", text: expected }],
    );
  }

  // 删掉的块即使带 cache_control，也不改动其余块的断点。
  const leadingCc = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cch=1;", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Plain block" },
      { type: "text", text: "Cached block", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [],
  }));
  assert.deepEqual(leadingCc.system, [
    { type: "text", text: "Plain block" },
    { type: "text", text: "Cached block", cache_control: { type: "ephemeral", ttl: "1h" } },
  ]);
  // 同块首行后带正文时保留块及其 cache_control。
  const inlineBlock = JSON.parse(run(apiConfig, {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cch=1;\n\nKeep me", cache_control: { type: "ephemeral" } },
    ],
    messages: [],
  }));
  assert.deepEqual(inlineBlock.system, [
    { type: "text", text: "Keep me", cache_control: { type: "ephemeral" } },
  ]);

  // 官方 Anthropic OAuth 令牌（sk-ant-oat...）：数组与字符串均原样保留。
  const oauthArrayBody = {
    model: "deepseek-chat",
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355; cch=11111;" },
      { type: "text", text: "System prompt" },
    ],
    messages: [],
  };
  assert.deepEqual(JSON.parse(run(oauthConfig, oauthArrayBody)).system, oauthArrayBody.system);
  const oauthStringBody = {
    model: "deepseek-chat",
    system: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=11111;\n\nSystem prompt",
    messages: [],
  };
  assert.equal(JSON.parse(run(oauthConfig, oauthStringBody)).system, oauthStringBody.system);
});

test("native bootstrap models without a provider are dropped from every picker list", () => {
  const base = {
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
  };
  // 默认开；显式写 0 才关
  assert.equal(runtimeConfig(base).hideUnroutedModels, true);
  assert.equal(runtimeConfig({ ...base, CLAUDE_LOCAL_HIDE_UNROUTED_MODELS: "0" }).hideUnroutedModels, false);

  const config = runtimeConfig(base);
  const org = () => ({ claude_ai_bootstrap_models_config: [{ model: "claude-opus-5-5" }, { model: modelIds[1] }] });
  const growthbookModels = [{ model_id: "claude-sonnet-5-5" }];
  const bootstrap = {
    activeOrganization: org(),
    account: { memberships: [{ organization: org() }, {}] },
    claude_ai_available_models: { models: [{ model_id: "claude-haiku-5-5" }, { model_id: modelIds[0] }] },
    model_selector_config: [
      { id: "chat", models: [{ id: "claude-fable-5-1" }, { id: modelIds[2] }, { id: "beta/shared" }] },
      { id: "empty" },
    ],
    org_growthbook: { features: { list: { defaultValue: { models: growthbookModels } } } },
  };
  dropUnroutedModels(bootstrap, config);
  assert.deepEqual(bootstrap.activeOrganization.claude_ai_bootstrap_models_config.map((m) => m.model), [modelIds[1]]);
  assert.deepEqual(bootstrap.account.memberships[0].organization.claude_ai_bootstrap_models_config.map((m) => m.model), [modelIds[1]]);
  assert.deepEqual(bootstrap.claude_ai_available_models.models.map((m) => m.model_id), [modelIds[0]]);
  assert.deepEqual(bootstrap.model_selector_config[0].models.map((m) => m.id), [modelIds[2], "beta/shared"]);
  assert.equal(bootstrap.model_selector_config[1].models, undefined);
  // growthbook 不动
  assert.deepEqual(bootstrap.org_growthbook.features.list.defaultValue.models, growthbookModels);
});

test("provider models do not inherit the recorded template's plan gates", () => {
  const ids = ["DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"];
  const config = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: ids[0], CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(ids),
    // 保留模板里的原生模型，同时验证已有池内条目也会去掉限制
    CLAUDE_LOCAL_HIDE_UNROUTED_MODELS: "0",
    CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: JSON.stringify({
      [ids[0]]: { name: "DeepSeek V4.1 Flash", description: "DeepSeek" },
      [ids[1]]: { name: "DeepSeek V4 Pro", description: "DeepSeek" },
    }),
  });
  // 录制模板的第一项：Pro 机型，选择器靠这些字段显示「Pro」徽章和「升级」按钮。
  const native = {
    id: "claude-fable-5-2", name: "Fable 5.2",
    disabled: true,
    disabled_reason: { type: "upgrade_required", required_plan: "pro" },
    selection_notice: { cta: { copy: "升级", intent: "upgrade" } },
    badge: { message: "Pro、Max 或 Ultra" },
    notice: { text: "Fable 消耗限额更快" },
    notice_text: "Fable 消耗限额更快",
    tooltip: { content: "包含在 Max 和 Ultra 套餐中" },
    min_claude_code_version: "2.1.290",
  };
  const bootstrap = {
    activeOrganization: {
      claude_ai_bootstrap_models_config: [
        { ...native, model: native.id, inactive: true },
        { model: ids[1], inactive: true, notice_text: "旧模型", hard_limit: 1 },
      ],
    },
    claude_ai_available_models: { models: [] },
    model_selector_config: [{
      id: "chat",
      models: [{ ...native }, { id: ids[1], disabled: true, disabled_reason: { type: "upgrade_required" } }],
    }],
    model_selector_state: [{ id: "chat", model: "claude-fable-5-2" }],
  };
  mergePoolModels(bootstrap, config);

  const selector = bootstrap.model_selector_config[0].models;
  const flash = selector.find((m) => m.id === ids[0]);
  assert.equal(flash.name, "DeepSeek V4.1 Flash");
  assert.equal(flash.description, "DeepSeek");
  assert.equal(flash.disabled, false);
  assert.equal(flash.disabled_reason, null);
  for (const key of ["badge", "selection_notice", "notice", "notice_text", "tooltip", "inactive", "min_claude_code_version"]) {
    assert.equal(key in flash, false, `injected model must not carry ${key}`);
  }
  // 已经在选择器里、且路由得到的条目同样去掉限制
  const pro = selector.find((m) => m.id === ids[1]);
  assert.equal(pro.disabled, false);
  assert.equal(pro.disabled_reason, null);
  assert.equal("selection_notice" in pro, false);
  // 路由不到的原生模型保留录制时的限制
  assert.equal(selector.find((m) => m.id === "claude-fable-5-2").disabled, true);

  const cfg = bootstrap.activeOrganization.claude_ai_bootstrap_models_config;
  assert.deepEqual(cfg.map((m) => m.model), ["claude-fable-5-2", ids[1], ids[0]]);
  for (const entry of cfg.filter((m) => ids.includes(m.model))) {
    assert.equal("inactive" in entry, false);
    assert.equal("notice_text" in entry, false);
  }
  assert.deepEqual(bootstrap.claude_ai_available_models.models, ids.map((id) => ({ model_id: id, minimum_tier: "free" })));
  assert.equal(bootstrap.model_selector_state[0].model, ids[0]);
  assert.deepEqual(bootstrap.model_selector_state[0].thinking_by_model.map((m) => m.id), ids);
});

test("recorded data dir opts managed mode into the PoC data path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-recorded-"));
  const env = {
    CLAUDE_LOCAL_MANAGED: "1", CLAUDE_LOCAL_GATEWAY_URL: "https://localhost/gw/test/",
    CLAUDE_LOCAL_GATEWAY_MODEL: "claude-test", CLAUDE_LOCAL_GATEWAY_KEY: "test",
    CLAUDE_LOCAL_RECORDED_DIR: dir,
  };
  // 未就绪（缺 .cache 和 mock/bootstrap.json）时保持合成数据路径
  assert.equal(runtimeConfig(env).recordedDir, null);
  fs.mkdirSync(path.join(dir, ".cache"));
  assert.equal(runtimeConfig(env).recordedDir, null);
  fs.mkdirSync(path.join(dir, "mock"));
  fs.writeFileSync(path.join(dir, "mock", "bootstrap.json"), "{}");
  assert.equal(runtimeConfig(env).recordedDir, dir);
  // 非托管模式下忽略该变量
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_RECORDED_DIR: dir }).recordedDir, null);
  // 未提供时同样保持合成数据路径
  delete env.CLAUDE_LOCAL_RECORDED_DIR;
  assert.equal(runtimeConfig(env).recordedDir, null);
});

test("runtime config parses display name and plan with safe defaults", () => {
  assert.equal(runtimeConfig({}).displayName, "Local User");
  assert.equal(runtimeConfig({}).plan, "ultra");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "  张三  " }).displayName, "张三");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "a\nb\t" }).displayName, "ab");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: "x".repeat(80) }).displayName.length, 64);
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_DISPLAY_NAME: " \t\n " }).displayName, "Local User");
  assert.equal(runtimeConfig({}).email, "local@claude.local");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_EMAIL: "  me@example.com  " }).email, "me@example.com");
  for (const bad of ["", "no-at", "@b.c", "a@", "a b@c.d", "a@b\nc", `${"a".repeat(260)}@b.c`]) {
    assert.equal(runtimeConfig({ CLAUDE_LOCAL_EMAIL: bad }).email, "local@claude.local", bad);
  }
  for (const [raw, expected] of [["free", "free"], ["pro", "pro"], ["max", "max"], ["ultra", "ultra"], ["vip", "ultra"], ["", "ultra"]]) {
    assert.equal(runtimeConfig({ CLAUDE_LOCAL_PLAN: raw }).plan, expected, raw);
  }
});

test("plan profile covers all four tiers", () => {
  assert.equal(planProfile("free").plan, "free");
  assert.equal(planProfile("free").rateLimitTier, "default_claude_ai");
  assert.deepEqual(planProfile("pro").capabilities, ["claude_pro"]);
  assert.equal(planProfile("max").rateLimitTier, "default_claude_max_5x");
  assert.equal(planProfile("ultra").rateLimitTier, "default_claude_max_20x");
  assert.equal(planProfile("ultra").label, "Ultra");
  assert.equal(planProfile("nope").label, "Ultra");
});

test("runtime config parses model names and bad data falls back", () => {
  assert.deepEqual(runtimeConfig({}).modelNames, {});
  const ok = runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"jojo/gpt-6.1-sol":{"name":"gpt-6.1-sol","description":"Jojo Codemax"}}' });
  assert.equal(ok.modelNames["jojo/gpt-6.1-sol"].name, "gpt-6.1-sol");
  assert.deepEqual(runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: "not json" }).modelNames, {});
  assert.deepEqual(runtimeConfig({ CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"a/b":{"name":5}}' }).modelNames, {});
});

test("model selectors use friendly names and fall back to ids", () => {
  const config = runtimeConfig({
    CLAUDE_LOCAL_GATEWAY_MODEL: "jojo/gpt-6.1-sol",
    CLAUDE_LOCAL_GATEWAY_MODELS: '["jojo/gpt-6.1-sol","other/raw-model"]',
    CLAUDE_LOCAL_GATEWAY_MODEL_NAMES: '{"jojo/gpt-6.1-sol":{"name":"gpt-6.1-sol","description":"Jojo Codemax"}}',
  });
  const models = modelSelectors(config).model_selector_config[0].models;
  const named = models.find((model) => model.id === "jojo/gpt-6.1-sol");
  assert.equal(named.name, "gpt-6.1-sol");
  assert.equal(named.short_name, "gpt-6.1-sol");
  assert.equal(named.description, "Jojo Codemax");
  assert.deepEqual(modelLabel(config, "jojo/gpt-6.1-sol"), { name: "gpt-6.1-sol", description: "Jojo Codemax" });
  assert.deepEqual(modelLabel(config, "other/raw-model"), { name: "other/raw-model", description: "" });
  const raw = models.find((model) => model.id === "other/raw-model");
  assert.equal(raw.name, "other/raw-model");
  assert.equal(raw.description, "");
});

test("free-tier recorded templates unlock local user access features and v6 desktop gates", async () => {
  const runtimeDir = path.join(root, "v6-access-runtime");
  fs.cpSync(path.join(root, "runtime"), runtimeDir, { recursive: true });
  const mock = path.join(runtimeDir, "mock");
  fs.rmSync(mock, { recursive: true, force: true });
  fs.mkdirSync(mock, { recursive: true });
  fs.writeFileSync(path.join(mock, ".codex-plus-template"), "");
  fs.cpSync(path.join(here, "mock-templates", "a4ced7f85b"), path.join(mock, "a4ced7f85b"), { recursive: true });

  const statusOf = (features, key) => features.find((entry) => entry.feature === key)?.status;

  const defaultInstance = await start({
    CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"),
    CLAUDE_LOCAL_COWORK: "1",
    CLAUDE_LOCAL_COMPUTER_USE: "1",
  }, runtimeDir);
  try {
    const bootstrap = (await request(defaultInstance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
    const access = (await request(defaultInstance, "/api/bootstrap/local/current_user_access", { host: "claude.ai" })).json;
    for (const features of [bootstrap.current_user_access.features, access.features]) {
      for (const localFeature of ["cowork", "cowork_browser_pane", "browser_data_import", "cowork_watch_record", "work_across_apps", "omelette", "computer_use", "cobalt_plinth", "cobalt_plinth_juniper", "cobalt_plinth_bramble", "cobalt_plinth_gorse", "cobalt_plinth_fescue", "cobalt_plinth_org_sharing", "wiggle", "mcp_artifacts"]) {
        assert.equal(statusOf(features, localFeature), "available", localFeature);
      }
      for (const cloudOnly of ["claude_code_fast_mode", "claude_code_remote_control", "cowork_remote_control", "claude_code_routines", "claude_code_security"]) {
        assert.equal(statusOf(features, cloudOnly), "blocked_by_org_tier", cloudOnly);
      }
      assert.equal(statusOf(features, "cobalt_plinth_presence"), "blocked_by_platform", "cobalt_plinth_presence");
    }
    for (const id of [
      "520984675", "1709592054", "151700879", "1106965831", "1235690166", "3507975928",
      "3774822426", "2240312754", "2563246907",
      "4112513247", "1658632017", "1868684740", "3625719812", "3460532425", "3353525254", "2227402241", "2811031977",
    ]) {
      assert.deepEqual(bootstrap.org_growthbook.features[id], { defaultValue: true }, `web growthbook ${id}`);
    }
    assert.deepEqual(bootstrap.org_growthbook.features["2431502897"], { defaultValue: "inherit" }, "cowork_subagent_model=inherit");
    assert.deepEqual(bootstrap.org_growthbook.features["3007887412"], { defaultValue: false }, "cowork_referrals=false");
    assert.deepEqual(bootstrap.org_growthbook.features["1044983804"], { defaultValue: false }, "cowork_upsell_banner=false");
    // Code Projects 正向门控放行，且严禁打开 ptarmigan / ccr_hearth_read_only / 4038433745 只读/禁建开关
    assert.deepEqual(bootstrap.org_growthbook.features["942840715"], { defaultValue: true }, "amber_tributary_heron=true");
    assert.deepEqual(bootstrap.org_growthbook.features["3671534883"], { defaultValue: true }, "amber_tributary_osprey=true");
    assert.deepEqual(bootstrap.org_growthbook.features["2109083149"], { defaultValue: true }, "amber_tributary_wren=true");
    const javaHash = (name) => {
      let h = 0;
      for (const ch of name) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
      return String(h >>> 0);
    };
    assert.deepEqual(bootstrap.org_growthbook.features[javaHash("amber_tributary_osprey_archive")], { defaultValue: true }, "amber_tributary_osprey_archive=true");
    assert.deepEqual(bootstrap.org_growthbook.features[javaHash("amber_tributary_osprey_worker_restart")], { defaultValue: true }, "amber_tributary_osprey_worker_restart=true");
    assert.deepEqual(bootstrap.org_growthbook.features[javaHash("claude_ai_jalapenos")], { defaultValue: true }, "claude_ai_jalapenos=true");
    assert.deepEqual(bootstrap.org_growthbook.features["2573255674"], { defaultValue: false }, "amber_tributary_ptarmigan=false");
    assert.deepEqual(bootstrap.org_growthbook.features["3573003813"], { defaultValue: false }, "ccr_hearth_read_only=false");
    assert.deepEqual(bootstrap.org_growthbook.features["4038433745"], { defaultValue: false }, "createHeld_4038433745=false");
    const desktop = (await request(defaultInstance, "/api/desktop/features", { host: "claude.ai" })).json.features;
    for (const id of [
      "17519066", "1037176078", "2885273120", "3990395613", "2464731750", "1856403889", "3868149774", "4137635339", "2404871234", "2506458905", "373905672",
      "2115990222", "3618796552",
      "2486083521", "36693946", "2461748452",
      "4219913589", "2812812313", "1463346175",
      "3596818853", "34744562",
      "613003975", "510851244",
      "714014285", "66187241",
      "478602036", "1192160640", "2487484738",
      "2371478310", "857846362",
      "162211072", "2120747855",
      "2751228931", "874605702",
      "859980972", "2694715967", "1986102547",
      "1992087837", "3419386423",
      "2537760906", "2094727775",
      "3946462706", "4113347374",
      "275616732", "2572195078", "45599298",
      "3094990371", "2844393040", "2238464035",
      "123929380", "245679952", "286376943", "1696890383", "2940196192", "3444158716", "3377630395",
    ]) {
      assert.equal(desktop[id].on, true, id);
      assert.equal(desktop[id].value, true, id);
    }
    assert.deepEqual(desktop["1763140627"].value, { glideMaxMs: 250, restMs: 50, hoverAndScrollWait: false, jumpAfterIdleS: 300 });
    assert.equal(desktop["1978029737"].value.coworkNativeFilePreview, true);
    assert.equal(desktop["1978029737"].value.pluginsSkipBackgroundSyncWhenEmpty, true);
    assert.equal(desktop["1978029737"].value.pluginsSkipQuickSyncWhenEmpty, true);
    assert.equal(desktop["1978029737"].value.pluginsRendererSyncQuickWhenFresh, true);
    assert.equal(desktop["3300773012"].value.scheduledTaskMacLateTimerWakeEnabled, true);
    assert.deepEqual(desktop["1648655587"].value, { perTask: 1, global: 3 });
    // 4293378213（shouldAnnounceBridgeComputerUse）依赖云端 wss://bridge.claudeusercontent.com，无账号托管模式必须关闭防 401 重连风暴
    assert.equal(desktop["4293378213"].on, false, "4293378213 cloud bridge disabled in managed mode");
    assert.equal(desktop["4293378213"].value, false, "4293378213 value false in managed mode");
    // 严禁下发 pageCodeCacheOffLatched（1817273986）、反向 killswitch（574954405 / 2341459129 / 1919449147 / 3908142173 / 3630423708）、自动更新门控、拒答改模型（1703762832）与 19.56994.1 已退役门控
    for (const forbidden of [
      "1817273986", "574954405", "2341459129", "1919449147", "3908142173", "3630423708",
      "3366735351", "3023518717", "3691521536", "1460276729", "476513332", "1131777852", "3721802999", "1703762832", "2543758118",
      "1018455323", "1328180239", "2085122811", "2787100454", "2821875191", "3035426859", "3322959098", "3892734450", "939257113", "959099749",
    ]) {
      assert.equal(desktop[forbidden], undefined, `forbidden or retired gate ${forbidden} must stay omitted`);
    }
  } finally {
    await stop(defaultInstance);
  }

  const disabledInstance = await start({
    CLAUDE_LOCAL_CACHE_DIR: path.join(runtimeDir, ".cache"),
    CLAUDE_LOCAL_COWORK: "0",
    CLAUDE_LOCAL_COMPUTER_USE: "0",
  }, runtimeDir);
  try {
    const bootstrap = (await request(disabledInstance, "/edge-api/bootstrap", { host: "claude.ai" })).json;
    const features = bootstrap.current_user_access.features;
    assert.equal(statusOf(features, "cowork"), "blocked_by_org_tier");
    assert.equal(statusOf(features, "cowork_browser_pane"), "blocked_by_org_tier");
    assert.equal(statusOf(features, "computer_use"), "blocked_by_org_tier");
    assert.equal(statusOf(features, "work_across_apps"), "available");
    assert.equal(bootstrap.account.capabilities.includes("cowork"), false);
    for (const id of ["520984675", "1709592054", "3774822426", "2240312754", "2563246907"]) {
      assert.deepEqual(bootstrap.org_growthbook.features[id], { defaultValue: true }, `web code ${id} stays on`);
    }
    for (const id of ["4112513247", "1658632017", "1868684740", "3625719812", "3460532425", "3353525254", "2227402241", "2811031977"]) {
      assert.deepEqual(bootstrap.org_growthbook.features[id], { defaultValue: false }, `web cowork ${id} follows cowork=0`);
    }
    const desktop = (await request(disabledInstance, "/api/desktop/features", { host: "claude.ai" })).json.features;
    for (const id of [
      "17519066", "1037176078", "2885273120", "3990395613", "2464731750", "1856403889", "3868149774", "4137635339", "2404871234", "2506458905", "373905672", "1763140627",
      "4293378213", "2486083521", "36693946", "2461748452",
      "123929380", "245679952", "286376943", "1696890383", "2940196192", "3444158716", "3377630395",
    ]) {
      assert.equal(desktop[id].on, false, id);
      assert.equal(desktop[id].value, false, id);
    }
    for (const id of ["4219913589", "2812812313", "1463346175", "3596818853", "34744562", "2371478310", "3094990371", "2844393040", "2238464035", "874605702", "859980972", "2694715967", "1986102547", "2115990222", "3618796552"]) {
      assert.equal(desktop[id].on, true, `${id} stays on when cowork/computerUse=0`);
      assert.equal(desktop[id].value, true, `${id} stays true when cowork/computerUse=0`);
    }
  } finally {
    await stop(disabledInstance);
  }

  // 无模板的合成空表不会被凭空注入条目
  assert.deepEqual(normalizeCurrentUserAccess({ features: [] }, runtimeConfig({})).features, []);
  // 云端 bridge 远程控制门控（dramatic_shrimp / marble_heron）在无账号本地模式下必须屏蔽，防止 wss://bridge.claudeusercontent.com 401 重连风暴
  const blockedBridge = normalizeCurrentUserAccess({
    features: [
      { feature: "dramatic_shrimp", status: "available" },
      { feature: "marble_heron", status: "available" },
      { feature: "cobalt_plinth", status: "available" },
      { feature: "cobalt_plinth_presence", status: "available" },
      { feature: "cowork", status: "blocked_by_org_tier" },
    ],
  }, runtimeConfig({ CLAUDE_LOCAL_COWORK: "1" })).features;
  assert.equal(statusOf(blockedBridge, "dramatic_shrimp"), "blocked_by_platform");
  assert.equal(statusOf(blockedBridge, "marble_heron"), "blocked_by_platform");
  assert.equal(statusOf(blockedBridge, "cobalt_plinth"), "available");
  assert.equal(statusOf(blockedBridge, "cobalt_plinth_presence"), "blocked_by_platform");
  assert.equal(statusOf(blockedBridge, "cowork"), "available");
});

test("gateway stream parser separates thinking deltas from answer text in SSE and JSON", () => {
  const events = { thinking: "", thinkingStops: 0, text: "", stop: 0, error: null };
  const parser = createGatewayStreamParser({
    thinking: (chunk) => { events.thinking += chunk; },
    thinkingStop: () => { events.thinkingStops += 1; },
    text: (chunk) => { events.text += chunk; },
    stop: () => { events.stop += 1; },
    error: (message) => { events.error = message; },
  });
  parser.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n');
  parser.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1; "}}\n\n');
  parser.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 2"}}\n\n');
  parser.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
  parser.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"final"}}\n\n');
  parser.write('data: {"type":"message_stop"}\n\n');
  parser.end();
  assert.deepEqual(events, { thinking: "step 1; step 2", thinkingStops: 1, text: "final", stop: 1, error: null });

  const jsonEvents = { thinking: "", thinkingStops: 0, text: "", stop: 0, error: null };
  const jsonParser = createGatewayStreamParser({
    thinking: (chunk) => { jsonEvents.thinking += chunk; },
    thinkingStop: () => { jsonEvents.thinkingStops += 1; },
    text: (chunk) => { jsonEvents.text += chunk; },
    stop: () => { jsonEvents.stop += 1; },
    error: (message) => { jsonEvents.error = message; },
  });
  jsonParser.write(JSON.stringify({
    type: "message",
    content: [{ type: "thinking", thinking: "reason" }, { type: "text", text: "answer" }],
  }));
  jsonParser.end();
  assert.deepEqual(jsonEvents, { thinking: "reason", thinkingStops: 1, text: "answer", stop: 1, error: null });
});

test("REST completions emit thinking blocks before text deltas when upstream thinks", async () => {
  const conv = crypto.randomUUID();
  const result = await request(service, `/api/organizations/local/chat_conversations/${conv}/completion`, {
    host: "claude.ai",
    body: { prompt: "case:thinking", turn_message_uuids: { human_message_uuid: crypto.randomUUID(), assistant_message_uuid: crypto.randomUUID() } },
  });
  assert.equal(result.status, 200);
  const events = sseEvents(result.bytes);
  assert.equal(events.at(-1).event, "message_stop");
  const deltas = events.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta);
  assert.deepEqual(deltas, [
    { type: "thinking_delta", thinking: "先分析约束" },
    { type: "text_delta", text: "最终回答" },
  ]);
});

async function openRpcTimeline(instance, convId) {
  const connect = http.request({ host: "127.0.0.1", port: instance.port, method: "CONNECT", path: "claude.ai:443" });
  connect.end();
  const [connRes, socket] = await once(connect, "connect");
  assert.equal(connRes.statusCode, 200);
  const secure = tls.connect({ socket, servername: "claude.ai", ca: fs.readFileSync(path.join(testCaDir, "ca.pem")) });
  await once(secure, "secureConnect");
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = () => secure;

  const body = frame(ld(1, convId));
  const req = https.request({
    hostname: "claude.ai",
    port: 443,
    path: "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline",
    method: "POST",
    agent,
    headers: {
      "content-type": "application/connect+proto",
      "connect-protocol-version": "1",
      "content-length": body.length,
    },
  });
  req.end(body);
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 200);

  let buf = Buffer.alloc(0);
  const frames = [];
  let waiter = null;
  res.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      const flag = buf[0];
      const payload = buf.subarray(5, 5 + len);
      buf = buf.subarray(5 + len);
      if (!(flag & 0x02)) {
        frames.push(decode(payload));
        const resolve = waiter;
        waiter = null;
        resolve?.();
      }
    }
  });
  const nextFrame = async (timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!frames.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Timed out waiting for StreamTimeline frame");
      await Promise.race([
        new Promise((resolve) => { waiter = resolve; }),
        delay(remaining),
      ]);
    }
    return frames.shift();
  };
  return {
    nextFrame,
    close: () => {
      try { req.destroy(); } catch {}
      try { agent.destroy(); } catch {}
    },
  };
}

test("RPC timelines settle authoritative state with replaceAllState, stream thinking blocks, and expose interrupt_allowed until stopped", async () => {
  const convId = crypto.randomUUID();
  const rpc = (name, body) => request(service, `/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/${name}`, {
    host: "claude.ai", body, type: "application/proto",
  });

  const timeline = await openRpcTimeline(service, convId);
  try {
    const firstResp = await timeline.nextFrame();
    const firstStreamEvent = asMsg(get(firstResp, 1));
    const firstUpdate = asMsg(get(firstStreamEvent, 1));
    assert.equal(asBool(get(firstUpdate, 1)), true, "StreamTimeline 首次更新必须设置 replace_all_state 以解锁会话面板与输入框状态");

    // 触发慢流，确认执行期间 conversation.interrupt_allowed === true 且能中止
    await rpc("PerformAction", send(convId, "case:slow-stream"));
    let runningConv = null;
    for (let i = 0; i < 8; i++) {
      const resp = await timeline.nextFrame();
      const ev = asMsg(get(resp, 1));
      const upd = get(ev, 1) ? asMsg(get(ev, 1)) : null;
      const convMsg = upd ? get(upd, 2) : null;
      if (convMsg) {
        const parsed = asMsg(convMsg);
        if (asInt(get(parsed, 3)) === 2) {
          runningConv = parsed;
          break;
        }
      }
    }
    assert.ok(runningConv, "执行中必须推送 status=RUNNING 的会话快照");
    assert.equal(asBool(get(runningConv, 52)), true, "执行中必须开启 interrupt_allowed");
    assert.ok(asStr(get(runningConv, 23)), "status_user_message_id 必须下发");
    assert.ok(asStr(get(runningConv, 24)), "status_assistant_message_id 必须下发");

    const stopResp = await rpc("PerformAction", Buffer.concat([header(convId), ld(3, Buffer.alloc(0))]));
    const stopAck = asMsg(get(decode(stopResp.bytes), 1));
    assert.equal(asInt(get(stopAck, 4)), 1, "stop_generation 应返回 TURN_CANCELED effect");

    let stoppedConv = null;
    for (let i = 0; i < 8; i++) {
      const resp = await timeline.nextFrame();
      const ev = asMsg(get(resp, 1));
      const upd = get(ev, 1) ? asMsg(get(ev, 1)) : null;
      const convMsg = upd ? get(upd, 2) : null;
      if (convMsg) {
        const parsed = asMsg(convMsg);
        if (asInt(get(parsed, 3)) === 1) {
          stoppedConv = parsed;
          break;
        }
      }
    }
    assert.ok(stoppedConv, "停止后必须回落到 IDLE 快照");
    assert.equal(asBool(get(stoppedConv, 52)), false, "停止后 interrupt_allowed 必须复位为 false");
  } finally {
    timeline.close();
  }

  // 验证 SendAndSettle + ReadConversation 输出 replace_all_state 以及 thinking 块 + answer 块
  const thoughtConv = crypto.randomUUID();
  const settled = await rpc("SendAndSettle", send(thoughtConv, "case:thinking"));
  const settledUpdate = asMsg(get(decode(settled.bytes), 1));
  assert.equal(asBool(get(settledUpdate, 1)), true);
  const readResp = await rpc("ReadConversation", ld(1, thoughtConv));
  const readUpdate = asMsg(get(decode(readResp.bytes), 2));
  assert.equal(asBool(get(readUpdate, 1)), true);
  const blocks = all(readUpdate, 5).map((f) => asMsg(f));
  const thinkingBlock = blocks.find((b) => asStr(get(b, 1))?.startsWith("tblk_"));
  assert.ok(thinkingBlock, "思考内容应作为独立 plain ContentBlock 返回");
  assert.equal(asStr(get(thinkingBlock, 9)), "先分析约束");
  assert.equal(asInt(get(asMsg(get(thinkingBlock, 10)), 1)), 1, "thinking block 必须使用 STYLE_PLAIN");
  const answerBlock = blocks.find((b) => asStr(get(b, 1))?.startsWith("cblk_") && asStr(get(b, 9)) === "最终回答");
  assert.ok(answerBlock, "最终回答 ContentBlock 应紧随其后");
  assert.equal(asInt(get(answerBlock, 3)), 1);
});

test("account, profile, avatar, memory, and settings persist across proxy restart", async () => {
  const isoDir = fs.mkdtempSync(path.join(root, "persist-"));
  const badState = path.join(isoDir, "bad-state.json");
  fs.writeFileSync(badState, JSON.stringify({
    version: 1,
    conversations: [],
    notifications: [],
    localSettings: { account: "not-a-record" },
  }));
  const warnings = [];
  createStateStore(badState, new Map(), new Map(), (msg) => warnings.push(msg), new Map(), new Map(), new Map(), { account: {} });
  assert.equal(warnings.length, 1);

  // 旧版残留的已废弃顶层键（如 marketplaces）应被静默忽略，不影响已知设置加载与后续落盘。
  const legacyState = path.join(isoDir, "legacy-state.json");
  fs.writeFileSync(legacyState, JSON.stringify({
    version: 1,
    conversations: [],
    notifications: [],
    localSettings: { account: { display_name: "Legacy" }, marketplaces: {} },
  }));
  const legacyWarnings = [];
  const legacySettings = {
    account: {}, accountSettings: {}, accountProfile: {}, orgSettings: {},
    memorySettings: {}, reflectionsSettings: {}, coworkSettings: {}, userSettings: {}, memoryData: {},
  };
  const legacyStore = createStateStore(
    legacyState,
    new Map(),
    new Map(),
    (msg) => legacyWarnings.push(msg),
    new Map(),
    new Map(),
    new Map(),
    legacySettings,
  );
  assert.deepEqual(legacyWarnings, []);
  assert.equal(legacySettings.account.display_name, "Legacy");
  legacyStore.flush();
  const flushedLegacy = JSON.parse(fs.readFileSync(legacyState, "utf8"));
  assert.equal(flushedLegacy.localSettings.marketplaces, undefined);

  const isoEnv = {
    CLAUDE_LOCAL_STATE_FILE: path.join(isoDir, "state.json"),
  };
  let instance = await start(isoEnv);
  try {
    const initialAccount = await request(instance, "/api/account", { host: "claude.ai" });
    assert.equal(initialAccount.status, 200);
    assert.equal(initialAccount.json.uuid, "c46bd1eb-fbbf-4e5a-9bb3-5ebe8521eb54");

    const updatedAccount = await request(instance, "/api/account", {
      host: "claude.ai",
      method: "PUT",
      body: { full_name: "Alice Doe", display_name: "Alice" },
    });
    assert.equal(updatedAccount.status, 200);
    assert.equal(updatedAccount.json.full_name, "Alice Doe");
    assert.equal(updatedAccount.json.display_name, "Alice");

    const patchedSettings = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { theme: "dark", enabled_mcp_tools: { tool_a: true, tool_b: false } },
    });
    assert.equal(patchedSettings.status, 200);
    assert.equal(patchedSettings.json.settings.theme, "dark");
    assert.deepEqual(patchedSettings.json.settings.enabled_mcp_tools, { tool_a: true, tool_b: false });

    const updatedProfile = await request(instance, "/api/account_profile", {
      host: "claude.ai",
      method: "PUT",
      body: { work_function: "engineering", conversation_preferences: "Be concise" },
    });
    assert.equal(updatedProfile.status, 200);
    assert.equal(updatedProfile.json.work_function, "engineering");
    assert.equal(updatedProfile.json.conversation_preferences, "Be concise");

    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
    const boundary = "----ClaudeMomTestBoundary";
    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="avatar.png"\r\nContent-Type: image/png\r\n\r\n`),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const avatarRes = await request(instance, "/api/account_avatar_image", {
      host: "claude.ai",
      method: "POST",
      type: `multipart/form-data; boundary=${boundary}`,
      body: multipart,
    });
    assert.equal(avatarRes.status, 200);
    assert.match(avatarRes.json.avatar_image_url, /^data:image\/png;base64,/);
    assert.equal(avatarRes.json.display_avatar.url, avatarRes.json.avatar_image_url);

    const memory = await request(instance, "/api/organizations/local/memory", { host: "claude.ai" });
    assert.equal(memory.status, 200);
    assert.equal(typeof memory.json.memory, "string");
    assert.ok(memory.json.controls === null || Array.isArray(memory.json.controls));
    assert.ok("updated_at" in memory.json);

    await request(instance, "/api/organizations/local/memory/controls", {
      host: "claude.ai",
      method: "PUT",
      body: { controls: ["Keep answers concise"] },
    });
    await request(instance, "/api/organizations/local/memory/settings", {
      host: "claude.ai",
      body: { enabled_saffron: true, enabled_melange: true },
    });
    await request(instance, "/api/organizations/local/reflections/settings", {
      host: "claude.ai",
      method: "PUT",
      body: { time_alert_daily_minutes: 45 },
    });
    await request(instance, "/api/organizations/local/cowork_settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { cowork_enabled: true },
    });
    const codeSettings = await request(instance, "/api/claude_code/organizations/local/user_settings", {
      host: "claude.ai",
      method: "PUT",
      body: { entries: { compact_mode: { value: true } } },
    });
    assert.equal(codeSettings.status, 200);
    assert.deepEqual(codeSettings.json.content.entries.compact_mode, { value: true });

    await stop(instance);
    instance = await start(isoEnv);

    const accAfter = await request(instance, "/api/account", { host: "claude.ai" });
    assert.equal(accAfter.json.full_name, "Alice Doe");
    assert.equal(accAfter.json.display_name, "Alice");
    assert.equal(accAfter.json.settings.theme, "dark");
    assert.deepEqual(accAfter.json.settings.enabled_mcp_tools, { tool_a: true, tool_b: false });

    const bootAfter = await request(instance, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(bootAfter.json.account.full_name, "Alice Doe");
    assert.equal(bootAfter.json.account.display_name, "Alice");
    assert.equal(bootAfter.json.account.settings.theme, "dark");

    const profAfter = await request(instance, "/api/account_profile", { host: "claude.ai" });
    assert.equal(profAfter.json.full_name, "Alice Doe");
    assert.equal(profAfter.json.display_name, "Alice");
    assert.equal(profAfter.json.work_function, "engineering");
    assert.equal(profAfter.json.conversation_preferences, "Be concise");
    assert.match(profAfter.json.avatar_image_url, /^data:image\/png;base64,/);

    assert.equal((await request(instance, "/api/organizations/local/memory/settings", { host: "claude.ai" })).json.enabled_saffron, true);
    assert.deepEqual((await request(instance, "/api/organizations/local/memory", { host: "claude.ai" })).json.controls, ["Keep answers concise"]);
    assert.equal((await request(instance, "/api/organizations/local/reflections/settings", { host: "claude.ai" })).json.time_alert_daily_minutes, 45);
    assert.equal((await request(instance, "/api/organizations/local/cowork_settings", { host: "claude.ai" })).json.cowork_enabled, true);
    assert.deepEqual((await request(instance, "/api/claude_code/organizations/local/user_settings", { host: "claude.ai" })).json.content.entries.compact_mode, { value: true });

    const clearedAvatar = await request(instance, "/api/account_avatar_image", { host: "claude.ai", method: "DELETE" });
    assert.equal(clearedAvatar.status, 200);
    assert.equal(clearedAvatar.json.avatar_image_url, null);
    assert.equal(clearedAvatar.json.display_avatar, null);
  } finally {
    await stop(instance);
  }
});

test("cowork_sysprompt_map, Desktop CORS preflight, and combined plugins+localSettings persistence work together", async () => {
  const combinedState = path.join(root, "combined-plugins-settings-state.json");
  const plugin = {
    id: "plugin_fixture02",
    manifest_name: "demo-combined",
    source: { type: "directory", repository: { url: "https://github.com/acme/tools", reviewed_commit: "1".repeat(40) } },
  };
  const savedLocalSettings = {
    account: { full_name: "Combined User", display_name: "Combined" },
    accountSettings: {},
    accountProfile: {},
    orgSettings: {},
    memorySettings: {},
    reflectionsSettings: {},
    coworkSettings: {},
    userSettings: {},
    memoryData: {},
  };
  const connector = {
    uuid: "22222222-3333-4444-8555-666666666666",
    name: "Fixture MCP",
    url: "https://mcp.example.com/sse",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  createStateStore(
    combinedState,
    new Map(),
    new Map(),
    undefined,
    new Map([[plugin.id, plugin]]),
    new Map([[connector.uuid, connector]]),
    new Map(),
    savedLocalSettings,
  ).flush();
  const restoredPlugins = new Map();
  const restoredConnectors = new Map();
  const restoredSettings = {
    account: {},
    accountSettings: {},
    accountProfile: {},
    orgSettings: {},
    memorySettings: {},
    reflectionsSettings: {},
    coworkSettings: {},
    userSettings: {},
    memoryData: {},
  };
  createStateStore(combinedState, new Map(), new Map(), undefined, restoredPlugins, restoredConnectors, new Map(), restoredSettings);
  assert.deepEqual([...restoredPlugins], [[plugin.id, plugin]]);
  assert.deepEqual([...restoredConnectors], [[connector.uuid, connector]]);
  assert.equal(restoredSettings.account.full_name, "Combined User");

  // Managed mode must route remote_servers_with_connection to connectorApi instead of static apiMap fallback.
  const createdConnector = await request(service, "/api/organizations/local/mcp/remote_servers", {
    host: "claude.ai",
    body: { name: "Managed MCP", url: "https://mcp.example.com/managed" },
  });
  assert.equal(createdConnector.status, 200);
  try {
    const listedConnectors = await request(service, "/api/organizations/local/mcp/remote_servers_with_connection", {
      host: "claude.ai",
    });
    assert.equal(listedConnectors.status, 200);
    assert.ok(
      listedConnectors.json.some((item) => item.uuid === createdConnector.json.uuid && item.name === "Managed MCP"),
      "managed mode remote_servers_with_connection must include added connectors",
    );
  } finally {
    await request(service, `/api/organizations/local/mcp/remote_servers/${createdConnector.json.uuid}`, {
      host: "claude.ai",
      method: "DELETE",
    });
  }

  const boot = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(boot.status, 200);
  assert.deepEqual(boot.json.cowork_sysprompt_map, {});

  const sysMap = await request(service, "/api/bootstrap/local/cowork_sysprompt_map", { host: "claude.ai" });
  assert.equal(sysMap.status, 200);
  assert.deepEqual(sysMap.json, {});

  const preflight = await request(service, "/api/directory/plugins?limit=10", {
    host: "api.anthropic.com",
    method: "OPTIONS",
    extraHeaders: {
      origin: "https://claude.ai",
      "access-control-request-method": "GET",
      "access-control-request-headers": "anthropic-beta, x-organization-uuid",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "https://claude.ai");
  assert.equal(preflight.headers["access-control-allow-credentials"], "true");
  assert.equal(preflight.headers["access-control-allow-headers"], "anthropic-beta, x-organization-uuid");

  const orgDirTrusted = await request(service, "/api/organizations/local/directory/plugins?limit=10", {
    host: "api.anthropic.com",
    extraHeaders: { origin: "https://claude.ai" },
  });
  assert.equal(orgDirTrusted.status, 200);
  assert.equal(orgDirTrusted.headers["access-control-allow-origin"], "https://claude.ai");
  assert.equal(orgDirTrusted.headers["access-control-allow-credentials"], "true");

  const orgDirUntrusted = await request(service, "/api/organizations/local/directory/plugins?limit=10", {
    host: "api.anthropic.com",
    extraHeaders: { origin: "https://untrusted.example" },
  });
  assert.equal(orgDirUntrusted.status, 200);
  assert.equal(orgDirUntrusted.headers["access-control-allow-origin"], undefined);

  const ghe = await request(service, "/api/organizations/local/marketplaces/ghe-hostnames", { host: "claude.ai" });
  assert.equal(ghe.status, 200);
  assert.deepEqual(ghe.json, { hostnames: [] });

  const gitlab = await request(service, "/api/organizations/local/marketplaces/gitlab-hostnames", { host: "claude.ai" });
  assert.equal(gitlab.status, 200);
  assert.deepEqual(gitlab.json, { hostnames: [] });

  const accountList = await request(service, "/api/organizations/local/plugins/account-list-plugins", { host: "claude.ai" });
  assert.equal(accountList.status, 200);
  assert.deepEqual(accountList.json, { plugins: [], has_more: false });

  const ccMarketplaces = await request(service, "/api/claude_code/organizations/local/plugins/marketplaces", {
    host: "claude.ai",
  });
  assert.equal(ccMarketplaces.status, 200);
  assert.equal(ccMarketplaces.json.marketplaces[0].name, "anthropic-plugin-directory");
});

test("local Melange memory edits, persists across restart, injects into chats, and auto-extracts", async () => {
  const isoDir = path.join(root, "melange-memory-iso");
  fs.mkdirSync(isoDir, { recursive: true });
  const stateFile = path.join(isoDir, "conversations.json");
  const seenChatPayloads = [];
  const mockGateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.stream === false) {
      const prompt = String(body.messages?.[0]?.content || "");
      let jsonReply = { actions: [], reply: "无需更新", rejected: null };
      if (prompt.includes("极简风格")) {
        jsonReply = {
          actions: [{
            op: "write",
            path: "preferences/style.md",
            name: "回答风格",
            description: "偏好极简风格",
            body: "- 回答保持极简风格",
          }],
        };
      } else if (prompt.includes("星主")) {
        jsonReply = {
          actions: [{
            op: "write",
            path: "preferences/addressing.md",
            name: "称呼偏好",
            description: "称呼用户为星主✨",
            body: "- 称呼用户为「星主✨」",
          }],
          reply: "已记住称呼你为星主✨。",
          rejected: null,
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        id: "msg_mem",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: JSON.stringify(jsonReply) }],
      }));
    }
    seenChatPayloads.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好的，星主✨"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise((resolve) => mockGateway.listen(0, "127.0.0.1", resolve));
  const gwUrl = `http://127.0.0.1:${mockGateway.address().port}`;

  let instance = await start({ CLAUDE_LOCAL_STATE_FILE: stateFile, CLAUDE_LOCAL_GATEWAY_URL: gwUrl });
  try {
    // 1. 设置页手动提交记忆（SSE）
    const editRes = await request(instance, "/api/organizations/local/melange/edit", {
      host: "claude.ai",
      method: "POST",
      body: { instruction: "我喜欢你称呼我为 星主✨" },
    });
    assert.equal(editRes.status, 200);
    assert.match(editRes.headers["content-type"], /text\/event-stream/);
    const sseText = editRes.bytes.toString("utf8");
    assert.match(sseText, /event: melange_edit_result/);
    assert.match(sseText, /preferences\/addressing\.md/);

    // 2. list / read 校验前端所需字段
    const listed = await request(instance, "/api/organizations/local/melange/list", {
      host: "claude.ai",
      method: "POST",
      body: {},
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.data.length, 1);
    assert.equal(listed.json.data[0].path, "preferences/addressing.md");
    assert.ok(listed.json.data[0].memory_id);
    assert.ok(listed.json.data[0].version);

    const readDoc = await request(instance, "/api/organizations/local/melange/read", {
      host: "claude.ai",
      method: "POST",
      body: { path: "preferences/addressing.md" },
    });
    assert.equal(readDoc.status, 200);
    assert.equal(readDoc.json.parsed.name, "称呼偏好");
    assert.match(readDoc.json.parsed.body, /星主✨/);
    assert.equal(typeof readDoc.json.stored, "string");

    // 3. 敏感话题开关持久化
    const putConsent = await request(instance, "/v1/privacy-consents", {
      host: "claude.ai",
      method: "PUT",
      body: { consent_type: "memory.sensitive_info", consent_decision: "CONSENT_DECISION_OPT_IN" },
    });
    assert.equal(putConsent.status, 200);
    assert.equal(putConsent.json.consent_decision, "CONSENT_DECISION_OPT_IN");

    // 4. 普通对话自动注入 <user_memory>，并在对话结束后自动提炼新记忆
    const convUuid = crypto.randomUUID();
    const chatRes = await request(instance, `/api/organizations/local/chat_conversations/${convUuid}/completion`, {
      host: "claude.ai",
      method: "POST",
      body: { prompt: "以后回答请保持极简风格" },
    });
    assert.equal(chatRes.status, 200);
    assert.equal(seenChatPayloads.length, 1);
    assert.match(seenChatPayloads[0].system[0].text, /<user_memory>/);
    assert.match(seenChatPayloads[0].system[0].text, /星主✨/);

    // 等待后台自动记忆提炼完成
    for (let i = 0; i < 30; i++) {
      const check = await request(instance, "/api/organizations/local/melange/list", {
        host: "claude.ai",
        method: "POST",
        body: {},
      });
      if (check.json.data.some((item) => item.path === "preferences/style.md")) break;
      await delay(50);
    }
    const writeStatus = await request(instance, `/api/organizations/local/melange/write_status/${convUuid}`, {
      host: "claude.ai",
    });
    assert.equal(writeStatus.status, 200);
    assert.ok(writeStatus.json.entries.some((e) => e.path === "preferences/style.md"));

    // 5. 重启代理后，Markdown 记忆与敏感话题开关均完整保留
    await stop(instance);
    instance = await start({ CLAUDE_LOCAL_STATE_FILE: stateFile, CLAUDE_LOCAL_GATEWAY_URL: gwUrl });

    const listedAfter = await request(instance, "/api/organizations/local/melange/list", {
      host: "claude.ai",
      method: "POST",
      body: {},
    });
    assert.deepEqual(
      listedAfter.json.data.map((i) => i.path).sort(),
      ["preferences/addressing.md", "preferences/style.md"],
    );
    const consentAfter = await request(instance, "/v1/privacy-consents/check", {
      host: "claude.ai",
      method: "POST",
      body: { consent_type: "memory.sensitive_info" },
    });
    assert.equal(consentAfter.status, 200);
    assert.equal(consentAfter.json.consent_decision, "CONSENT_DECISION_OPT_IN");

    // 6. 删除记忆文件
    const delRes = await request(instance, "/api/organizations/local/melange/delete", {
      host: "claude.ai",
      method: "POST",
      body: { path: "preferences/style.md" },
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
  } catch (err) {
    console.error("MELANGE TEST PROXY OUTPUT:", instance?.output?.());
    throw err;
  } finally {
    await closeServer(mockGateway);
    await stop(instance).catch(() => {});
  }
});

test("built-in browser PreviewBlocklist policy endpoints return valid category0 responses across hosts", async () => {
  const instance = await start();
  try {
    for (const host of ["claude.ai", "api.claude.ai", "api.anthropic.com"]) {
      const domainInfo = await request(
        instance,
        "/api/web/domain_info/browser_extension?domain=docs.example.com",
        { host },
      );
      assert.equal(domainInfo.status, 200, `${host} domain_info`);
      assert.deepEqual(domainInfo.json, {
        domain: "docs.example.com",
        category: "category0",
        org_policy: null,
      });

      const urlHash = await request(
        instance,
        "/api/web/url_hash_check/browser_extension?anonymous=1",
        { host, method: "POST", body: { url: "https://docs.example.com/guide" } },
      );
      assert.equal(urlHash.status, 200, `${host} url_hash_check`);
      assert.deepEqual(urlHash.json, {
        domain: "docs.example.com",
        category: "category0",
        org_policy: null,
      });
    }

    const directDomain = await request(
      instance,
      "/api/web/domain_info/browser_extension?domain=internal.example.local",
    );
    assert.equal(directDomain.status, 200);
    assert.deepEqual(directDomain.json, {
      domain: "internal.example.local",
      category: "category0",
      org_policy: null,
    });

    const directUrlHash = await request(
      instance,
      "/api/web/url_hash_check/browser_extension",
      { method: "POST", body: { url: "https://internal.example.local/wiki" } },
    );
    assert.equal(directUrlHash.status, 200);
    assert.deepEqual(directUrlHash.json, {
      domain: "internal.example.local",
      category: "category0",
      org_policy: null,
    });
  } finally {
    await stop(instance);
  }
});

test("Claude 18.35363 compat: serves monaco-workers, acks session_deletions, and persists banner/flag dismissals", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-local-compat-18-"));
  const resDir = path.join(dir, "resources");
  const stateFile = path.join(dir, "conversations.json");
  fs.mkdirSync(resDir, { recursive: true });
  writeAsar(resDir, {
    "index.html": '<!doctype html><html data-build-id="compat-18"><head></head><body>ok</body></html>',
    "monaco-workers/editor.worker.js": "self.onmessage=()=>{};//editor",
    "monaco-workers/json.worker.js": "self.onmessage=()=>{};//json",
  });
  // 预置一份被旧版遗留 dismissed_claudeai_banners_delta 污染的状态文件，验证启动即自愈
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 1,
    conversations: [],
    notifications: [],
    localSettings: {
      accountSettings: {
        dismissed_claudeai_banners: [
          { banner_id: "old_banner", dismissed_at: "2026-11-22T00:00:00.000Z" },
        ],
        dismissed_claudeai_banners_delta: {
          add: [{ banner_id: "stale_delta_banner", dismissed_at: "2026-11-26T00:00:00.000Z" }],
          remove: [],
        },
      },
    },
  }));

  const env = {
    CLAUDE_LOCAL_DESKTOP_RESOURCES: resDir,
    CLAUDE_LOCAL_STATE_FILE: stateFile,
  };
  let instance = await start(env);
  try {
    // 1. monaco-workers 通过主站与 CDN 都能从本机 ASAR 命中
    const workerMain = await request(instance, "/monaco-workers/editor.worker.js", { host: "claude.ai" });
    assert.equal(workerMain.status, 200);
    assert.equal(workerMain.bytes.toString("utf8"), "self.onmessage=()=>{};//editor");
    const workerCdn = await request(instance, "/claude-ai/v2/monaco-workers/json.worker.js", { host: "assets-proxy.anthropic.com" });
    assert.equal(workerCdn.status, 200);
    assert.equal(workerCdn.bytes.toString("utf8"), "self.onmessage=()=>{};//json");

    // 2. cowork / code session_deletions 回显 request_id 确认 ack
    const delId1 = crypto.randomUUID();
    const delCowork = await request(instance, "/api/account/cowork/session_deletions", {
      host: "claude.ai",
      method: "POST",
      body: { request_id: delId1, session_id: "local_test", deleted_at: new Date().toISOString(), inference_log_ids: [] },
    });
    assert.equal(delCowork.status, 200);
    assert.equal(delCowork.json.request_id, delId1);

    const delId2 = crypto.randomUUID();
    const delCode = await request(instance, "/api/account/claude_code_desktop/session_deletions", {
      host: "claude.ai",
      method: "POST",
      body: { request_id: delId2, session_id: "local_code", deleted_at: new Date().toISOString(), inference_log_ids: [] },
    });
    assert.equal(delCode.status, 200);
    assert.equal(delCode.json.request_id, delId2);

    // 3. dismissed_claudeai_banners_delta 合并生效且绝不回传 delta（否则前端抛 UnconfirmedBannerDismissalError）
    const patchRes = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: {
        dismissed_claudeai_banners_delta: {
          add: [{ banner_id: "browser_tools_nux", dismissed_at: "2026-12-04T01:00:00.000Z" }],
          remove: ["old_banner"],
        },
      },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.settings.dismissed_claudeai_banners_delta, undefined);
    const ids = patchRes.json.settings.dismissed_claudeai_banners.map((b) => b.banner_id);
    assert.deepEqual(ids.sort(), ["browser_tools_nux", "stale_delta_banner"]);

    // 4. /api/banners dismiss 与 views/increment + /flags/:type/dismiss 持久化
    const dismissRes = await request(instance, "/api/banners/noble_quasar_4_abc/dismiss", {
      host: "claude.ai",
      method: "POST",
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(typeof dismissRes.json.dismissed_at, "string");

    const view1 = await request(instance, "/api/banners/clever_sunbeam_seen/views/increment", {
      host: "claude.ai",
      method: "POST",
    });
    const view2 = await request(instance, "/api/banners/clever_sunbeam_seen/views/increment", {
      host: "claude.ai",
      method: "POST",
    });
    assert.equal(view1.json.views, 1);
    assert.equal(view2.json.views, 2);

    const flagRes = await request(instance, "/api/organizations/local/flags/browser_tools_intro/dismiss", {
      host: "claude.ai",
      method: "POST",
    });
    assert.equal(flagRes.status, 200);
    assert.equal(flagRes.json.dismissed, true);
  } finally {
    await stop(instance);
  }

  // 5. 重启代理后，全部 banner / delta / flag 关闭记录依然持久化保留
  instance = await start(env);
  try {
    const banners = await request(instance, "/api/banners", { host: "claude.ai" });
    assert.equal(banners.status, 200);
    assert.equal(typeof banners.json.noble_quasar_4_abc?.dismissed_at, "string");
    assert.equal(banners.json.clever_sunbeam_seen?.views, 2);

    const accountSettings = await request(instance, "/api/account/settings", { host: "claude.ai" });
    assert.equal(accountSettings.status, 200);
    assert.equal(accountSettings.json.dismissed_claudeai_banners_delta, undefined);
    const persistedIds = accountSettings.json.dismissed_claudeai_banners.map((b) => b.banner_id).sort();
    assert.deepEqual(persistedIds, ["browser_tools_nux", "stale_delta_banner"]);
  } finally {
    await stop(instance);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gatewayBody zero-copy fast path, withConversationCache breakpoints, and modelSelectors effort tiers", () => {
  const cfg = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "http://127.0.0.1:3425",
    CLAUDE_LOCAL_GATEWAY_KEY: "test-key",
    CLAUDE_LOCAL_GATEWAY_MODEL: "alpha/claude-opus-4-6",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(["alpha/claude-opus-4-6"]),
  });
  assert.equal(cfg.chatMaxTokens, 16384);

  // 1. 无需改写且不含 diagnostics 时，原样零拷贝返回输入 Buffer
  const cleanBuf = Buffer.from(JSON.stringify({ model: "alpha/claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }));
  assert.equal(gatewayBody(cfg, cleanBuf), cleanBuf);
  const dirtyBuf = Buffer.from(JSON.stringify({ model: "alpha/claude-opus-4-6", diagnostics: { a: 1 }, messages: [] }));
  const cleaned = JSON.parse(gatewayBody(cfg, dirtyBuf).toString("utf8"));
  assert.equal(cleaned.diagnostics, undefined);

  // 2. withConversationCache：短历史不改动，长多轮历史在倒数第二条加 ephemeral 缓存断点
  const shortPayload = {
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "next" },
    ],
  };
  assert.equal(withConversationCache(shortPayload), shortPayload);
  const longText = "x".repeat(1200);
  const longPayload = {
    messages: [
      { role: "user", content: longText },
      { role: "assistant", content: "detailed answer" },
      { role: "user", content: "follow up" },
    ],
  };
  const cached = withConversationCache(longPayload);
  assert.deepEqual(cached.messages[1].content, [
    { type: "text", text: "detailed answer", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(cached.messages[2].content, "follow up");

  // 3. modelSelectors 暴露完整 effort 挡位（low / medium / high / xhigh / max）
  const sel = modelSelectors(cfg);
  const effortIds = sel.model_selector_config[0].models[0].thinking.effort_options.map((o) => o.id);
  assert.deepEqual(effortIds, ["low", "medium", "high", "xhigh", "max"]);
});

test("Code Projects (/v1/code/channels) share projects.mjs storage, filter sessions, and clean blobs/conversations on DELETE", async () => {
  // 空名称必须 400
  const invalid = await request(service, "/v1/code/channels", {
    host: "claude.ai",
    body: { name: "   " },
  });
  assert.equal(invalid.status, 400);

  // 通过 /v1/code/channels 创建项目，返回规范 chan_01<22位Base58> ID，同时在 /api/organizations/:org/projects/:id 可见
  const created = await request(service, "/v1/code/channels", {
    host: "claude.ai",
    body: { name: "Code Space", topic: "Workspace notes", icon: "Folder", color: "blue" },
  });
  assert.equal(created.status, 201);
  const channelId = created.json.channel.id;
  const projectUuid = created.json.channel.uuid;
  assert.match(channelId, /^chan_01[1-9A-HJ-NP-Za-km-z]{22}$/);
  assert.match(projectUuid, /^[0-9a-f-]{36}$/);
  assert.equal(created.json.channel.name, "Code Space");
  assert.equal(created.json.channel.icon, "Folder");
  assert.equal(created.json.channel.color, "blue");

  const projectView = await request(service, `/api/organizations/local/projects/${channelId}`, { host: "claude.ai" });
  assert.equal(projectView.status, 200);
  assert.equal(projectView.json.uuid, projectUuid);
  assert.equal(projectView.json.name, "Code Space");
  assert.equal(projectView.json.description, "Workspace notes");

  // 挂一份知识文档和一条会话（经 chat_project_id 传 chan_ ID），并在 /v1/code/sessions?chat_project_id= 下可见
  const docRes = await request(service, `/api/organizations/local/projects/${channelId}/docs`, {
    host: "claude.ai",
    body: { file_name: "spec.md", content: "Project spec body" },
  });
  assert.equal(docRes.status, 201);
  const blobDir = path.join(root, "project-files");
  assert.ok(fs.readdirSync(blobDir).length >= 1);

  const convRes = await request(service, "/api/organizations/local/chat_conversations", {
    host: "claude.ai",
    body: { name: "Channel Task", chat_project_id: channelId },
  });
  assert.equal(convRes.status, 201);
  assert.equal(convRes.json.project_uuid, projectUuid);
  assert.equal(convRes.json.chat_project_id, projectUuid);

  const sessions = await request(service, `/v1/code/sessions?chat_project_id=${channelId}`, { host: "claude.ai" });
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.sessions.length, 1);
  assert.equal(sessions.json.sessions[0].id, convRes.json.uuid);

  // bootstrap gated_messages 补齐 Code Projects 空态、高级设置、顶栏菜单与资源提示文案，且绝不误开 ptarmigan/read_only 拦截开关
  const bs = await request(service, "/api/bootstrap", { host: "claude.ai" });
  assert.equal(bs.status, 200);
  for (const key of [
    "secret:1j4im34", "secret:6a01jg", "secret:1tkv8u6", "secret:c923ep", "secret:fupbv2",
    "secret:30gnrj", "secret:10wcmwn", "secret:16q244x", "secret:1aeazh9",
    "secret:1k15453", "secret:vxder7",
    "secret:lc4wm2", "secret:1e2mpij", "secret:11cftez", "secret:1trwpes",
    "secret:1j8zl8h", "secret:1rfqwsy", "secret:nhkfdk", "secret:vcojen",
    "secret:z7vmxw", "secret:cm1y3n", "secret:cqbyla", "secret:13l5kaf",
  ]) {
    assert.ok(bs.json.gated_messages?.messages?.[key], `missing ${key}`);
  }
  const javaHash = (name) => {
    let h = 0;
    for (const ch of name) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
    return String(h >>> 0);
  };
  const gbFeatures = bs.json.org_growthbook?.features || {};
  assert.notEqual(gbFeatures[javaHash("amber_tributary_ptarmigan")]?.defaultValue, true);
  assert.notEqual(gbFeatures[javaHash("ccr_hearth_read_only")]?.defaultValue, true);
  assert.notEqual(gbFeatures["4038433745"]?.defaultValue, true);

  // 本地仓库认证/环境/记忆/重启接口均经 proxy 正常路由
  assert.ok(created.json.channel.caller_relations.includes("owner"));
  assert.equal(created.json.channel.disabled_by_plan, false);
  const ghAuth = await request(service, "/api/organizations/local/sync/github/auth", { host: "claude.ai" });
  assert.equal(ghAuth.status, 200);
  assert.equal(ghAuth.json.is_authenticated, true);
  const reposList = await request(service, "/api/organizations/local/code/repos?page=1&per_page=100", { host: "claude.ai" });
  assert.equal(reposList.status, 200);
  assert.equal(typeof reposList.json.is_complete, "boolean");
  assert.equal(reposList.json.has_more, !reposList.json.is_complete);
  assert.equal(Array.isArray(reposList.json.repos), true);
  assert.equal(reposList.json.is_complete, reposList.json.repos.length >= (reposList.json.pagination?.total ?? reposList.json.repos.length));
  for (const item of reposList.json.repos) {
    assert.equal(typeof item.repo?.owner?.login, "string");
    assert.equal(typeof item.repo?.name, "string");
    assert.equal(item.status?.app_installed, true);
  }
  const reposSearch = await request(service, "/api/organizations/local/code/repos/search?q=nonexistent-zz", { host: "claude.ai" });
  assert.equal(reposSearch.status, 200);
  assert.equal(Array.isArray(reposSearch.json), true);
  const memberDisp = await request(service, "/api/organizations/local/members/display_info", { host: "claude.ai" });
  assert.equal(memberDisp.status, 200);
  assert.equal(Array.isArray(memberDisp.json.data), true);
  const privEnvs = await request(service, "/v1/environment_providers/private/organizations/local/environments?limit=100", { host: "claude.ai" });
  assert.equal(privEnvs.status, 200);
  assert.ok(privEnvs.json.environments.some((e) => e.environment_id === "env_this_computer" && e.kind === "byoc"));
  const memList = await request(service, `/v1/code/memory/channel/${channelId}/memories?limit=100`, { host: "claude.ai" });
  assert.equal(memList.status, 200);
  assert.equal(Object.hasOwn(memList.json, "next_page"), false);
  const restarted = await request(service, `/v1/code/channels/${channelId}/worker/restart`, { host: "claude.ai", body: {} });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.json.recycled, true);

  // 归档 / 取消归档
  const archived = await request(service, `/v1/code/channels/${channelId}/archive`, { host: "claude.ai", body: {} });
  assert.equal(archived.status, 200);
  assert.equal(archived.json.channel.archived, true);
  const unarchived = await request(service, `/v1/code/channels/${channelId}/unarchive`, { host: "claude.ai", body: {} });
  assert.equal(unarchived.status, 200);
  assert.equal(unarchived.json.channel.archived, false);

  // 删除 channel 必须走 deleteProject，清理知识库 blob 与关联会话
  const deleted = await request(service, `/v1/code/channels/${channelId}`, { host: "claude.ai", method: "DELETE" });
  assert.equal(deleted.status, 204);

  const afterSessions = await request(service, `/v1/code/sessions?chat_project_id=${channelId}`, { host: "claude.ai" });
  assert.equal(afterSessions.json.sessions.length, 0);
  assert.equal(
    (await request(service, `/api/organizations/local/projects/${channelId}`, { host: "claude.ai" })).status,
    404,
  );
  assert.equal(fs.readdirSync(blobDir).length, 0);
});

test("Artifacts proxy enforces MCP origin/subdomain auth, raw preview isolation, and serves viewer shell", async () => {
  // 内容子域调 MCP -> 404
  const fromContentHost = await request(service, "/api/artifacts/mcp", {
    host: "demo.claudeusercontent.com",
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  assert.equal(fromContentHost.status, 404);

  // 外部浏览器 Origin 调 MCP -> 403
  const fromForeignOrigin = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://evil.example" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  assert.equal(fromForeignOrigin.status, 403);

  // Streamable HTTP MCP 探测：GET /api/artifacts/mcp 应返回 405 + Allow: POST（避免被客户端误当 SSE 长连接挂起）
  const getMcpApi = await request(service, "/api/artifacts/mcp", { host: "api.anthropic.com" });
  assert.equal(getMcpApi.status, 405);
  assert.equal(getMcpApi.headers.allow, "POST");
  const getMcpWeb = await request(service, "/api/artifacts/mcp", { host: "claude.ai" });
  assert.equal(getMcpWeb.status, 405);
  assert.equal(getMcpWeb.headers.allow, "POST");

  // 主站同源调 MCP -> 200 创建 + 发布作品
  const created = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_from_type", arguments: { type_slug: "design", title: "Local Card" } },
    },
  });
  assert.equal(created.status, 200);
  const { slug } = JSON.parse(created.json.result.content[0].text);

  await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "publish_version",
        arguments: { slug, files: [{ path: "project/index.html", content: "<!doctype html><h1>Card</h1>" }] },
      },
    },
  });

  // 本地 Typed Frame Artifacts 统一通过 /api/frame/artifacts 暴露；旧版 /user_artifacts 必须保持空表，
  // 否则上传文件选择器会把不含 preview 的 Typed Frame 行当成 legacy chat snippet 导致 r.preview.replace 崩溃。
  const frameList = await request(service, "/api/frame/artifacts?rel=all&limit=100", { host: "claude.ai" });
  assert.equal(frameList.status, 200);
  assert.ok(frameList.json.artifacts.some((row) => row.id === slug && row.kind === "page"));
  const legacyList = await request(service, "/api/organizations/local/user_artifacts", { host: "claude.ai" });
  assert.equal(legacyList.status, 200);
  assert.deepEqual(legacyList.json, { artifacts: [] });
  const count = await request(service, "/api/organizations/local/user_artifacts/count", { host: "claude.ai" });
  assert.equal(count.status, 200);
  assert.deepEqual(count.json, { count: 0 });

  // Cowork BFF 契约与缺失缩略图 404 回归
  const filethumb = await request(service, `/api/frame/filethumb/${slug}?org=local`, { host: "claude.ai" });
  assert.equal(filethumb.status, 404);
  const safetyFlags = await request(service, "/api/organizations/local/cowork/safety_flags/batch", {
    host: "claude.ai",
    body: { message_ids: ["m1"] },
  });
  assert.equal(safetyFlags.status, 200);
  assert.deepEqual(safetyFlags.json, { flags_by_message_id: {} });
  const coworkSessions = await request(service, "/api/organizations/local/cowork/sessions", { host: "claude.ai" });
  assert.equal(coworkSessions.status, 200);
  assert.deepEqual(coworkSessions.json.sessions, []);
  const scheduledTasks = await request(service, "/api/organizations/local/cowork/scheduled_tasks", { host: "claude.ai" });
  assert.equal(scheduledTasks.status, 200);
  assert.deepEqual(scheduledTasks.json.triggers, []);
  assert.deepEqual(scheduledTasks.json.tasks, []);

  // raw 预览在主站必须 404，在内容子域返回 200 + sandbox CSP
  const rawMain = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: "claude.ai" });
  assert.equal(rawMain.status, 404);
  const rawSub = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: `${slug}.claudeusercontent.com` });
  assert.equal(rawSub.status, 200);
  assert.match(rawSub.headers["content-security-policy"], /^sandbox;/);

  // 查看器外壳注入 data-frame-uuid 与 data-frame-uchost
  const viewer = await request(service, `/code/artifact/${slug}?product=viewer`, { host: "claude.ai" });
  assert.equal(viewer.status, 200);
  assert.match(viewer.bytes.toString("utf8"), new RegExp(`data-frame-uuid="${slug}"`));
  assert.match(viewer.bytes.toString("utf8"), new RegExp(`data-frame-uchost="${slug}\\.claudeusercontent\\.com"`));
});

test("managed proxy serves Design System endpoints, org code_artifacts, and /v1/design stubs", async () => {
  const DS_SLUG = "23336be2-ea67-47fa-abc1-ead8c645a326";

  // 1. 通过官方 Design System 类型 slug 创建并查询实例列表与组织默认
  const created = await request(service, `/api/frame/types/${DS_SLUG}/create?org=local`, {
    host: "claude.ai",
    body: { title: "Managed Brand System" },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.type_slug, DS_SLUG);
  const dsId = created.json.id;

  const setDefault = await request(service, `/api/frame/types/${DS_SLUG}/default/org?org=local`, {
    host: "claude.ai",
    method: "PUT",
    body: { artifact_slug: dsId },
  });
  assert.equal(setDefault.status, 200);
  assert.equal(setDefault.json.default, dsId);

  const defaults = await request(service, "/api/frame/types/defaults?org=local", { host: "claude.ai" });
  assert.equal(defaults.status, 200);
  assert.equal(defaults.json.can_set, true);
  assert.ok(defaults.json.defaults.some((entry) => entry.artifact.slug === dsId && entry.type.slug === DS_SLUG));

  const instances = await request(service, `/api/frame/types/${DS_SLUG}/instances?org=local`, { host: "claude.ai" });
  assert.equal(instances.status, 200);
  assert.equal(instances.json.default.effective, dsId);
  assert.equal(instances.json.default.scope, "org");
  assert.ok(instances.json.instances.some((row) => row.slug === dsId && row.default === "org" && row.is_default === true));

  // 2. 管理页 /api/organizations/:org/code_artifacts 返回设计系统并支持删除
  const codeArtifacts = await request(service, `/api/organizations/local/code_artifacts?type=${DS_SLUG}`, { host: "claude.ai" });
  assert.equal(codeArtifacts.status, 200);
  assert.ok(codeArtifacts.json.data.some((row) => row.slug === dsId && row.id === `cart_${dsId}`));

  // 3. /v1/design/* 兼容桩在 claude.ai 与 api.anthropic.com 上均返回有效响应
  for (const host of ["claude.ai", "api.anthropic.com"]) {
    const gate = await request(service, "/v1/design/move-gate", { host });
    assert.equal(gate.status, 200);
    assert.equal(gate.json.gate, "not_offered");
    const projects = await request(service, "/v1/design/projects?filter=mine&page_size=1", { host });
    assert.equal(projects.status, 200);
    assert.deepEqual(projects.json.projects, []);
  }

  // 清理测试设计系统
  const del = await request(service, `/api/organizations/local/code_artifacts/cart_${dsId}`, {
    host: "claude.ai",
    method: "DELETE",
  });
  assert.equal(del.status, 200);
  assert.equal(del.json.ok, true);
});

test("Remote Control bridge enables opt-in mobile server, exposes pairing info, and routes Desktop bridge APIs", async () => {
  // 默认实例未开启 CLAUDE_LOCAL_REMOTE_CONTROL：/__codex_claude_local/remote 回 enabled: false
  const disabled = await request(service, "/__codex_claude_local/remote");
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);

  // 开启 CLAUDE_LOCAL_REMOTE_CONTROL=1 启动独立受管实例
  const remoteInst = await start({
    CLAUDE_LOCAL_REMOTE_CONTROL: "1",
    CLAUDE_LOCAL_REMOTE_PORT: "0",
    CLAUDE_LOCAL_REMOTE_POLL_MS: "300",
    CLAUDE_LOCAL_STATE_FILE: path.join(root, "state-remote.json"),
  });
  try {
    // 开启后 bootstrap 与 desktop/features 自动放开 Remote Control 与 Cowork Dispatch 开关
    const boot = await request(remoteInst, "/api/bootstrap", { host: "claude.ai" });
    assert.equal(boot.status, 200);
    const featNames = boot.json.current_user_access.features.map((f) => f.feature);
    assert.ok(featNames.includes("claude_code_remote_control"));
    assert.ok(featNames.includes("cowork_remote_control"));
    const desktopFeats = await request(remoteInst, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(desktopFeats.status, 200);
    assert.equal(desktopFeats.json.features["2216414644"]?.value, true);
    assert.equal(desktopFeats.json.features["939257113"], undefined);

    // /api/eval* 与遥测接口在 claude.ai、api.anthropic.com 与明文 127.0.0.1 三条路径上均本地拦截且返回 tengu_ccr_bridge
    const upstreamBefore = received.length;
    for (const opts of [{ host: "claude.ai" }, { host: "api.anthropic.com" }, {}]) {
      for (const evalPath of ["/api/eval/sdk-test", "/api/eval-authed/sdk-test"]) {
        const ev = await request(remoteInst, evalPath, { ...opts, body: { attributes: {} } });
        assert.equal(ev.status, 200, `${opts.host || "127.0.0.1"} ${evalPath}`);
        assert.equal(ev.json.features?.tengu_ccr_bridge?.defaultValue, true, `${opts.host || "127.0.0.1"} ${evalPath}`);
      }
      for (const telPath of ["/api/event_logging/batch", "/api/v2/rum"]) {
        const tel = await request(remoteInst, telPath, { ...opts, body: { events: [] } });
        assert.equal(tel.status, 200, `${opts.host || "127.0.0.1"} ${telPath}`);
        assert.deepEqual(tel.json, {});
      }
    }
    assert.equal(received.length, upstreamBefore, "eval and telemetry requests must never forward upstream");

    // /__codex_claude_local/remote 返回配对码和本地端口
    const info = await request(remoteInst, "/__codex_claude_local/remote");
    assert.equal(info.status, 200);
    assert.equal(info.json.enabled, true);
    assert.ok(info.json.port > 0);
    assert.ok(info.json.pairCode);

    // Desktop 走 api.anthropic.com 注册环境
    const reg = await request(remoteInst, "/v1/environments/bridge", {
      host: "api.anthropic.com",
      body: { machine_name: "Test-Mac", directory: "/tmp/demo" },
    });
    assert.equal(reg.status, 200);
    const envId = reg.json.environment_id;
    assert.match(envId, /^env_[0-9a-f]+$/);

    // 手机通过配对码登录并在该环境发起任务，Desktop 经 api.anthropic.com work/poll 收到任务
    const mobilePort = info.json.port;
    const pairRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ code: info.json.pairCode });
      const req = http.request({
        hostname: "127.0.0.1",
        port: mobilePort,
        path: "/api/remote/pair",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, cookie: res.headers["set-cookie"][0].split(";")[0] }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(pairRes.status, 200);

    const pollP = request(remoteInst, `/v1/environments/${envId}/work/poll`, {
      host: "api.anthropic.com",
      extraHeaders: { "x-environment-secret": reg.json.environment_secret },
    });
    const createRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ environmentId: envId, title: "Mobile Task", prompt: "hello desktop" });
      const req = http.request({
        hostname: "127.0.0.1",
        port: mobilePort,
        path: "/api/remote/sessions",
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), cookie: pairRes.cookie },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal(createRes.status, 201);

    const polled = await pollP;
    assert.equal(polled.status, 200);
    assert.equal(polled.json.data.id, createRes.json.session.id);
  } finally {
    await stop(remoteInst);
  }
});

test("magpie-artifacts extension suppresses Chat frame tool bloat dynamically and disabled remote-control skips bridge interception", async () => {
  // 默认未开启 CLAUDE_LOCAL_REMOTE_CONTROL 时，remoteBridge 不初始化也不拦截 /v1/environments/bridge
  const bridgeWhenOff = await request(service, "/v1/environments/bridge", {
    host: "claude.ai",
    body: { machine_name: "Off-Mac", directory: "/tmp/off" },
  });
  assert.equal(bridgeWhenOff.status, 200);
  assert.equal(bridgeWhenOff.json.environment_id, undefined);

  const extRoot = path.join(root, "chat-frame-gate-ext");
  const builtinDir = path.join(extRoot, "builtin");
  const magpieDir = path.join(builtinDir, "magpie-artifacts");
  fs.mkdirSync(magpieDir, { recursive: true });
  fs.writeFileSync(path.join(magpieDir, "manifest.json"), JSON.stringify({
    id: "magpie-artifacts",
    name: "Magpie Artifacts",
    version: "1.0.0",
    scripts: ["magpie-artifacts.js"],
  }));
  fs.writeFileSync(path.join(magpieDir, "magpie-artifacts.js"), "window.__magpieFixture = true;");
  const extState = path.join(extRoot, "extensions.json");
  fs.writeFileSync(extState, JSON.stringify({ enabled: ["magpie-artifacts"] }));

  const inst = await start({
    CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR: builtinDir,
    CLAUDE_LOCAL_EXTENSIONS_DIR: path.join(extRoot, "user"),
    CLAUDE_LOCAL_EXTENSIONS_STATE: extState,
    CLAUDE_LOCAL_STATE_FILE: path.join(extRoot, "state.json"),
  });
  try {
    const rpc = (convId, prompt) => request(inst, "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/SendAndSettle", {
      host: "claude.ai",
      body: send(convId, prompt, modelIds[0]),
      type: "application/proto",
    });

    // 1. 启用 magpie-artifacts 时：Chat 请求不注入 7 个上游 mcp__claude-artifacts__* 工具与 ARTIFACT_SYSTEM
    const beforeCount = received.length;
    const res1 = await rpc("c1c1c1c1-1111-4111-8111-111111111111", "plain question");
    assert.equal(res1.status, 200);
    assert.equal(received.length, beforeCount + 1);
    const req1 = received.at(-1).body;
    assert.equal(req1.tools, undefined);
    assert.doesNotMatch(JSON.stringify(req1.system ?? ""), /mcp__claude-artifacts__/);

    // 2. 运行中停用 magpie-artifacts（无需重启）：自动接棒开启上游 Chat Frame Artifacts 工具
    fs.writeFileSync(extState, JSON.stringify({ enabled: [] }));
    const res2 = await rpc("c2c2c2c2-2222-4222-8222-222222222222", "build a page");
    assert.equal(res2.status, 200);
    const req2 = received.at(-1).body;
    assert.ok(Array.isArray(req2.tools) && req2.tools.some((t) => t.name === "mcp__claude-artifacts__create_from_type"));
    assert.match(JSON.stringify(req2.system ?? ""), /mcp__claude-artifacts__create_from_type/);
  } finally {
    await stop(inst);
  }
});

test("managed desktop features unlock Quick Write, Watch Record, Simulator, ArtifactApps, BuiltinBrowser, and SideSessions while excluding cloud/dead flags", async () => {
  const inst = await start({
    CLAUDE_LOCAL_GATEWAY_MODEL: "provider/custom-model",
    CLAUDE_LOCAL_COMPUTER_USE: "1",
    CLAUDE_LOCAL_WATCH_RECORD: "1",
    CLAUDE_LOCAL_QUICK_WRITE: "1",
    CLAUDE_LOCAL_SIMULATOR: "1",
    CLAUDE_LOCAL_ARTIFACT_APPS: "1",
  });
  try {
    const res = await request(inst, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(res.status, 200);
    const f = res.json.features;
    // Watch & Record + mic narration
    assert.equal(f["1291166712"].value.enabled, true);
    assert.equal(f["1291166712"].value.watchRecordEnabled, true);
    assert.equal(f["1291166712"].value.watchRecordOutputMode, "trajectory");
    assert.equal(f["2661075028"].value, true);
    // Quick Write (sableOtter): model with "/" falls back to regex-valid model name; dead unrelated 1366886390 is omitted
    assert.equal(f["982984741"].value.enabled, true);
    assert.match(f["982984741"].value.model, /^[a-z0-9.-]{1,64}$/);
    assert.equal(f["1366886390"], undefined);
    // Simulator (iOS + Android + logs/clipboard/editor/inspector/previews/grpc + build cache)
    for (const id of [
      "3577536076", "1403324732", "3608536666", "2852146080", "1110694084",
      "2784298314", "596004596", "705531665", "1304447983",
      "2088149064", "3824145208", "2476640756", "2948282628", "1566248881",
    ]) {
      assert.equal(f[id].value, true, `simulator flag ${id} should be on`);
    }
    assert.equal(f["596112014"].value, "packages", "iOS simulator build cache should default to packages");
    assert.equal(f["1129419822"], undefined, "retired gate 1129419822 stays omitted");
    assert.equal(f["510851244"].value, true, "async gitStatus.listNewFiles gate 510851244 stays on");
    for (const retired of ["1412563253", "1606357865", "2036470228", "3050791174", "3531779070", "3613815716", "4209944320", "846970509", "950465585", "3935945585", "114137935", "3182074789", "1328180239", "3322959098", "3892734450"]) {
      assert.equal(f[retired], undefined, `retired gate ${retired} stays omitted`);
    }
    // ArtifactApps tiers 1-3
    for (const id of ["2701212339", "3983690295", "3574866070"]) {
      assert.equal(f[id].value, true, `artifactApps flag ${id} should be on`);
    }
    // Built-in browser defaults on with 19.56994.1 official + fork local flags, excluding cloud-only 1951152674 and retired gates
    for (const id of ["17519066", "82412199", "519660009", "1037176078", "1856403889", "2885273120", "3990395613", "3424452980", "2464731750", "3868149774", "4137635339", "2404871234", "2506458905", "373905672"]) {
      assert.equal(f[id].value, true, `builtinBrowser flag ${id} should default on`);
    }
    assert.deepEqual(f["1763140627"].value, { glideMaxMs: 250, restMs: 50, hoverAndScrollWait: false, jumpAfterIdleS: 300 });
    assert.equal(f["1978029737"].value.coworkNativeFilePreview, true, "native file preview stays on");
    assert.equal(f["1310399734"], undefined, "retired browser gate 1310399734 stays omitted");
    assert.equal(f["3584135426"], undefined, "retired perf gate 3584135426 stays omitted");
    assert.equal(f["1951152674"], undefined, "remote cloud browser gate 1951152674 stays omitted");
    // Side sessions default on (including btwChildSessions/jollyOrigami 857846362)
    assert.equal(f["2371478310"].value, true);
    assert.equal(f["134538538"].value, true);
    assert.equal(f["857846362"].value, true);
  } finally {
    await stop(inst);
  }

  // Independent opt-out of BuiltinBrowser and SideSessions while Cowork stays enabled
  const optOut = await start({
    CLAUDE_LOCAL_COWORK: "1",
    CLAUDE_LOCAL_BUILTIN_BROWSER: "0",
    CLAUDE_LOCAL_SIDE_SESSIONS: "0",
  });
  try {
    const f = (await request(optOut, "/api/desktop/features", { host: "claude.ai" })).json.features;
    for (const id of ["17519066", "82412199", "519660009", "1037176078", "1856403889", "2885273120", "3990395613", "3424452980", "2464731750", "3868149774", "4137635339", "2404871234", "2506458905", "373905672", "1763140627", "2371478310", "134538538", "857846362"]) {
      assert.equal(f[id].value, false, `flag ${id} should disable independently`);
      assert.equal(f[id].on, false, `flag ${id} on should be false`);
    }
    const access = normalizeCurrentUserAccess({
      features: [
        { feature: "cowork", status: "blocked_by_org_tier" },
        { feature: "cowork_browser_pane", status: "blocked_by_org_tier" },
        { feature: "browser_data_import", status: "blocked_by_org_tier" },
      ],
    }, runtimeConfig({ CLAUDE_LOCAL_COWORK: "1", CLAUDE_LOCAL_BUILTIN_BROWSER: "0" }));
    assert.equal(access.features.find((e) => e.feature === "cowork").status, "available");
    assert.equal(access.features.find((e) => e.feature === "cowork_browser_pane").status, "blocked_by_org_tier");
    assert.equal(access.features.find((e) => e.feature === "browser_data_import").status, "available");
    const liveAccess = (await request(optOut, "/api/bootstrap/local/current_user_access", { host: "claude.ai" })).json;
    const browserEntry = liveAccess.features?.find((e) => e.feature === "cowork_browser_pane");
    if (browserEntry) assert.equal(browserEntry.status, "blocked_by_org_tier");
    const bootstrap = (await request(optOut, "/edge-api/bootstrap", { host: "claude.ai" })).json;
    if (bootstrap.org_growthbook?.features?.["4112513247"]) {
      assert.deepEqual(bootstrap.org_growthbook.features["4112513247"], { defaultValue: false });
      assert.deepEqual(bootstrap.org_growthbook.features["1658632017"], { defaultValue: true });
    }
  } finally {
    await stop(optOut);
  }
});

test("managed proxy hotfixes legacy Cowork local-files @ mention provider for both sessions and Chorus unified home", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cowork-mention-patch-"));
  const cacheDir = path.join(tmpDir, ".cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const sharedPath = "/claude-ai/v2/assets/v1/shared-9-TestHash01.js";
  const vendorPath = "/claude-ai/v2/assets/v1/vendor-frame-TestHash01.js";
  const legacyChunk = [
    `const wI=p=>p.split("/").pop();`,
    `const MR=(function(e){let{getSelectedFolders:t,getSessionId:n,fileSystemBridge:r,onDelete:i,renderIcon:a,renderIconToHtml:o}=e;if(!r||!r.listFilesInFolder)return null;let s=new Map;return{id:"local-files",fetchOptions:async e=>{let i=n();if(!i)return[];let c=t();if(c.length===0)return[];let l=e.toLowerCase(),u=[],d=await Promise.allSettled(c.map(async e=>{try{return{folderPath:e,files:await r.listFilesInFolder(i,e)}}catch{return{folderPath:e,files:[]}}}));for(let e of d){if(e.status==="rejected")continue;let{folderPath:t,files:n}=e.value,r=wI(t);for(let e of n)if(!(l&&!e.name.toLowerCase().includes(l))){if(u.length>=10)break;u.push({id:e.path,label:e.name,category:r,providerId:"local-files"})}if(u.length>=10)break}return u},onDelete:i}});`,
    `function runNN($,nA,ma,kj,AP,yT,cv,t){`,
    `const J1=(c,s,a)=>c[s]!==a,J2=(c,s,a,b)=>c[s]!==a||c[s+1]!==b,Z1=(c,s,v,a)=>(c[s]=a,v),I2=(c,s,v,a,b)=>(c[s]=a,c[s+1]=b,c[s+2]=v),K1=(c,s,a,v)=>(c[s]=a,c[s+1]=v),K2=(c,s,a,b,v)=>(c[s]=a,c[s+1]=b,c[s+2]=v);`,
    `let{isAgentNewRoute:r,localSessionId:i,coworkComposerScope:a}=nA();`,
    `let d=ma(),f=kj,p=J1($,10,r)||J2($,11,d.considerEnabledForNonUI,i)?I2($,11,Z1($,10,()=>d.considerEnabledForNonUI?i||(r?"local_session_new":null):null,r),d.considerEnabledForNonUI,i):$[13],m=J1($,14,t)?K1($,14,t,e=>{t?.(e,"local-files")}):$[15],h=yT,g=cv,_;bb0:{if(!d.considerEnabledForNonUI){_=null;break bb0}if(a){_=null;break bb0}_=J2($,16,p,m)?K2($,16,p,m,MR({getSelectedFolders:f,getSessionId:p,fileSystemBridge:AP,onDelete:m,renderIcon:h,renderIconToHtml:g})):$[18]}return _;}`,
  ].join("");
  const writeCached = (pathname, body) => {
    const key = `assets-proxy.anthropic.com${pathname}`;
    const cp = path.join(cacheDir, crypto.createHash("sha1").update(key).digest("hex"));
    fs.writeFileSync(cp, body);
    fs.writeFileSync(`${cp}.json`, JSON.stringify({
      status: 200,
      url: key,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "public, max-age=1209600, immutable",
        etag: '"orig-etag"',
        "last-modified": "Mon, 16 Nov 2026 18:30:29 GMT",
        "use-as-dictionary": 'match="/claude-ai/v2/assets/v1/shared-9-*.js"',
        "access-control-allow-origin": "*",
      },
    }));
  };
  writeCached(sharedPath, legacyChunk);
  writeCached(vendorPath, "export const ok = 1;");

  try {
    const inst = await start({ CLAUDE_LOCAL_CACHE_DIR: cacheDir, CLAUDE_LOCAL_COWORK: "1" });
    try {
    const res = await request(inst, sharedPath, { host: "assets-proxy.anthropic.com" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers.etag, undefined);
    assert.equal(res.headers["last-modified"], undefined);
    assert.equal(res.headers["use-as-dictionary"], undefined);
    const resText = res.bytes.toString("utf8");
    assert.match(resText, /LocalAgentModeSessions\?\.getSession\?/);
    assert.match(resText, /r\|\|Boolean\(a\)/);
    assert.equal(resText.includes("if(a){_=null;break bb0}"), false, "Chorus unified home local-files guard should be removed");

    // 二次请求走内存 LRU 仍返回热修版与 no-store
    const second = await request(inst, sharedPath, { host: "assets-proxy.anthropic.com" });
    assert.equal(second.status, 200);
    assert.equal(second.headers["cache-control"], "no-store");
    assert.equal(second.bytes.toString("utf8"), resText);

    // 实际执行热修后的 MR + runNN：覆盖已有会话与 Chorus 统一首页（含对话→Cowork 切换缓存失效）
    const factory = new Function(`${resText}\nreturn { MR, runNN };`);
    const { MR, runNN } = factory();
    const prevBridge = globalThis["claude.web"];
    const getSessionCalls = [];
    const listCalls = [];
    const mockSessions = {
      local_session_abc: ["/workspace/JDS"],
      local_session_new: ["/workspace/DraftJDS"],
    };
    globalThis["claude.web"] = {
      LocalAgentModeSessions: {
        async getSession(sid, opts) {
          getSessionCalls.push({ sid, opts });
          return { sessionId: sid, userSelectedFolders: mockSessions[sid] ?? [] };
        },
      },
    };
    const fsBridge = {
      async listFilesInFolder(sid, folder) {
        listCalls.push({ sid, folder });
        return [{ name: sid === "local_session_new" ? "draft.md" : "report.pdf", path: `${folder}/${sid === "local_session_new" ? "draft.md" : "report.pdf"}`, isDirectory: false }];
      },
    };
    try {
      const provider = MR({
        getSelectedFolders: () => ["/workspace/OtherDefault"],
        getSessionId: () => "local_session_abc",
        fileSystemBridge: fsBridge,
        onDelete: () => {},
        renderIcon: () => null,
        renderIconToHtml: () => "",
      });
      const options = await provider.fetchOptions("rep");
      assert.deepEqual(getSessionCalls, [{ sid: "local_session_abc", opts: { metadataOnly: true } }]);
      assert.deepEqual(listCalls, [{ sid: "local_session_abc", folder: "/workspace/JDS" }]);
      assert.deepEqual(options, [{ id: "/workspace/JDS/report.pdf", label: "report.pdf", category: "JDS", providerId: "local-files" }]);

      // 模拟 Chorus 统一首页：先在对话模式渲染（coworkComposerScope=undefined），再切到 Cowork 模式（coworkComposerScope={selectedFolders}）
      getSessionCalls.length = 0;
      listCalls.length = 0;
      const memoCache = new Array(24).fill(Symbol("empty"));
      const onDelete = () => {};
      const chatHomeProvider = runNN(
        memoCache,
        () => ({ isAgentNewRoute: false, localSessionId: null, coworkComposerScope: undefined }),
        () => ({ considerEnabledForNonUI: true }),
        () => [],
        fsBridge,
        () => null,
        () => "",
        onDelete,
      );
      assert.deepEqual(await chatHomeProvider.fetchOptions(""), [], "Chat tab home has no sessionId and returns empty");
      assert.deepEqual(getSessionCalls, []);

      const coworkHomeProvider = runNN(
        memoCache,
        () => ({ isAgentNewRoute: false, localSessionId: null, coworkComposerScope: { selectedFolders: ["/workspace/DraftJDS"], supportsWindowMentions: true } }),
        () => ({ considerEnabledForNonUI: true }),
        () => [],
        fsBridge,
        () => null,
        () => "",
        onDelete,
      );
      assert.ok(coworkHomeProvider, "Chorus unified home Cowork mode must mount local-files provider");
      const draftOptions = await coworkHomeProvider.fetchOptions("");
      assert.deepEqual(getSessionCalls, [{ sid: "local_session_new", opts: { metadataOnly: true } }]);
      assert.deepEqual(listCalls, [{ sid: "local_session_new", folder: "/workspace/DraftJDS" }]);
      assert.deepEqual(draftOptions, [{ id: "/workspace/DraftJDS/draft.md", label: "draft.md", category: "DraftJDS", providerId: "local-files" }]);
    } finally {
      if (prevBridge === undefined) delete globalThis["claude.web"];
      else globalThis["claude.web"] = prevBridge;
    }

      // 非匹配静态资源不受影响，仍走 immutable 缓存
      const vendor = await request(inst, vendorPath, { host: "assets-proxy.anthropic.com" });
      assert.equal(vendor.status, 200);
      assert.equal(vendor.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(vendor.bytes.toString("utf8"), "export const ok = 1;");
    } finally {
      await stop(inst);
    }

    // cowork=0 时不改写 shared-9 资源，保持原样 immutable
    const offInst = await start({ CLAUDE_LOCAL_CACHE_DIR: cacheDir, CLAUDE_LOCAL_COWORK: "0" });
    try {
      const res = await request(offInst, sharedPath, { host: "assets-proxy.anthropic.com" });
      assert.equal(res.status, 200);
      assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(res.bytes.toString("utf8"), legacyChunk);
    } finally {
      await stop(offInst);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("managed proxy persists Experiences coachmark/spotlight dismissals across proxy restarts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-experiences-persist-"));
  const stateFile = path.join(tmpDir, "state.json");
  const templateDir = path.join(tmpDir, "poc");
  const mockApiDir = path.join(templateDir, "mock", "api");
  fs.mkdirSync(path.join(templateDir, ".cache"), { recursive: true });
  fs.mkdirSync(mockApiDir, { recursive: true });
  fs.copyFileSync(
    path.join(here, "mock-templates", "a4ced7f85b", "bootstrap.json"),
    path.join(templateDir, "mock", "bootstrap.json"),
  );
  fs.copyFileSync(
    path.join(here, "mock-templates", "a4ced7f85b", "api", "experiences.json"),
    path.join(mockApiDir, "experiences.json"),
  );

  const env = {
    CLAUDE_LOCAL_RECORDED_DIR: templateDir,
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_COWORK: "1",
  };
  try {
    const first = await start(env);
    let browserId;
    let artifactsId;
    let editableDocId;
    let rcOnboardingId;
    try {
      const initial = await request(first, "/api/organizations/local/experiences/claude_web", { host: "claude.ai" });
      assert.equal(initial.status, 200);
      const browserExp = initial.json.experiences.find((e) => e.key === "coachmark-epitaxy-preview-browser");
      const artifactsExp = initial.json.experiences.find((e) => e.key === "wiggle-egress");
      const editableDocExp = initial.json.experiences.find((e) => e.key === "coachmark-editable-doc");
      const rcOnboardingExp = initial.json.experiences.find((e) => e.key === "coachmark-rc-onboarding");
      assert.ok(browserExp?.id, "recorded browser coachmark should exist initially");
      assert.ok(artifactsExp?.id, "recorded artifacts spotlight should exist initially");
      assert.ok(editableDocExp?.id && editableDocExp.content?.legacyNuxId, "recorded editable-doc coachmark with legacyNuxId should exist initially");
      assert.ok(rcOnboardingExp?.id && rcOnboardingExp.content?.legacyNuxId, "recorded rc-onboarding coachmark with legacyNuxId should exist initially");
      browserId = browserExp.id;
      artifactsId = artifactsExp.id;
      editableDocId = editableDocExp.id;
      rcOnboardingId = rcOnboardingExp.id;

      // 仅 shown 不应永久隐藏
      const shownRes = await request(first, "/api/organizations/local/experiences/track", {
        host: "claude.ai",
        method: "POST",
        body: { experience_uuid: browserId, action: "shown" },
      });
      assert.equal(shownRes.status, 200);
      assert.deepEqual(shownRes.json, { success: true });
      const afterShown = await request(first, "/api/organizations/local/experiences/claude_web", { host: "claude.ai" });
      assert.ok(afterShown.json.experiences.some((e) => e.id === browserId), "shown alone keeps experience visible");

      // dismissed 与 actioned 持久化并立即从列表与 deeplink 过滤
      const dismissRes = await request(first, "/api/organizations/local/experiences/track", {
        host: "claude.ai",
        method: "POST",
        body: { experience_uuid: browserId, action: "dismissed" },
      });
      assert.equal(dismissRes.status, 200);
      assert.deepEqual(dismissRes.json, { success: true });

      const actionRes = await request(first, "/api/organizations/local/experiences/action", {
        host: "claude.ai",
        method: "POST",
        body: { experience_uuid: artifactsId, action: "actioned" },
      });
      assert.equal(actionRes.status, 200);
      assert.deepEqual(actionRes.json, { success: true });

      // legacyNuxId 通过 dismissed_claudeai_banners_delta 或 /api/banners/:id/dismiss 关闭后也联动过滤
      const legacyDeltaRes = await request(first, "/api/account/settings", {
        host: "claude.ai",
        method: "PATCH",
        body: {
          dismissed_claudeai_banners_delta: {
            add: [{ banner_id: editableDocExp.content.legacyNuxId, dismissed_at: new Date().toISOString() }],
          },
        },
      });
      assert.equal(legacyDeltaRes.status, 200);

      const legacyBannerRes = await request(
        first,
        `/api/banners/${encodeURIComponent(rcOnboardingExp.content.legacyNuxId)}/dismiss`,
        { host: "claude.ai", method: "POST" },
      );
      assert.equal(legacyBannerRes.status, 200);

      const afterDismiss = await request(first, "/api/organizations/local/experiences/claude_web", { host: "claude.ai" });
      assert.equal(afterDismiss.json.experiences.some((e) => e.id === browserId), false);
      assert.equal(afterDismiss.json.experiences.some((e) => e.id === artifactsId), false);
      assert.equal(afterDismiss.json.experiences.some((e) => e.id === editableDocId), false);
      assert.equal(afterDismiss.json.experiences.some((e) => e.id === rcOnboardingId), false);

      const deeplinkGone = await request(first, "/api/organizations/local/experiences/claude_web/deeplink/wiggle-egress", { host: "claude.ai" });
      assert.equal(deeplinkGone.status, 200);
      assert.deepEqual(deeplinkGone.json, {});

      const deeplinkActive = await request(first, "/api/organizations/local/experiences/claude_web/deeplink/coachmark-cowork-browser", { host: "claude.ai" });
      assert.equal(deeplinkActive.status, 200);
      assert.equal(deeplinkActive.json.key, "coachmark-cowork-browser");
    } finally {
      await stop(first);
    }

    // 重启代理后，已关闭与已操作的引导提示不再重弹
    const restarted = await start(env);
    try {
      const afterRestart = await request(restarted, "/api/organizations/local/experiences/claude_web", { host: "claude.ai" });
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.json.experiences.some((e) => e.id === browserId), false, "dismissed browser coachmark stays hidden after restart");
      assert.equal(afterRestart.json.experiences.some((e) => e.id === artifactsId), false, "actioned artifacts spotlight stays hidden after restart");
      assert.equal(afterRestart.json.experiences.some((e) => e.id === editableDocId), false, "legacyNuxId account banner stays hidden after restart");
      assert.equal(afterRestart.json.experiences.some((e) => e.id === rcOnboardingId), false, "legacyNuxId /api/banners dismiss stays hidden after restart");
      assert.ok(afterRestart.json.experiences.length > 0, "unrelated experiences remain intact");
    } finally {
      await stop(restarted);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("outer HTTP forward proxy forwards plain http:// without gateway credentials, redirects MITM hosts, and guards loopback CSRF", async () => {
  const seenHeaders = [];
  const plainServer = http.createServer((req, res) => {
    seenHeaders.push({
      url: req.url,
      host: req.headers.host,
      apiKey: req.headers["x-api-key"],
      auth: req.headers.authorization,
      hop: req.headers["x-hop"],
      proxyAuth: req.headers["proxy-authorization"],
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`plain-ok:${req.url}`);
  });
  plainServer.listen(0, "127.0.0.1");
  await once(plainServer, "listening");
  const plainPort = plainServer.address().port;

  // 构造一个模拟外部站点代理请求：请求行用绝对 http:// URL 经 outer 端口转发。
  const sendRawProxyReq = (port, targetHref, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: targetHref,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

  const upstreamSeen = [];
  const mockUpstreamProxy = http.createServer((req, res) => {
    upstreamSeen.push({
      url: req.url,
      host: req.headers.host,
      hop: req.headers["x-hop"],
      proxyAuth: req.headers["proxy-authorization"],
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("via-upstream-proxy");
  });
  mockUpstreamProxy.listen(0, "127.0.0.1");
  await once(mockUpstreamProxy, "listening");

  const withUpProxy = await start({
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${mockUpstreamProxy.address().port}`,
  });

  try {
    // 1. 无 Origin 的明文 http:// 转发（如 Built-in Browser 顶层导航或 Cowork VM）允许直连，剥离逐跳头且绝不附加本地网关密钥
    const ok = await sendRawProxyReq(service.port, `http://127.0.0.1:${plainPort}/hello?x=1`, {
      Host: `127.0.0.1:${plainPort}`,
      Connection: "close, x-hop",
      "x-hop": "drop-me",
      "proxy-authorization": "Basic leak",
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "plain-ok:/hello?x=1");
    assert.equal(seenHeaders[0].apiKey, undefined);
    assert.equal(seenHeaders[0].auth, undefined);
    assert.equal(seenHeaders[0].hop, undefined);
    assert.equal(seenHeaders[0].proxyAuth, undefined);

    // 2. 携带 Origin 探测本机其他回环端口（含尾点、*.localhost、127.x 与 IPv4-mapped IPv6）必须被 403 拦截
    for (const host of ["127.0.0.1", "localhost.", "sub.localhost.", "127.0.0.2", "[::ffff:127.0.0.1]"]) {
      const csrf = await sendRawProxyReq(service.port, `http://${host}:${plainPort}/secret`, {
        Host: `${host}:${plainPort}`,
        Origin: "https://evil.example",
      });
      assert.equal(csrf.status, 403, `loopback CSRF must be blocked for ${host}`);
    }

    // 3. 明文 http://claude.ai 与带尾点 http://claude.ai. 均重定向升级到规范 https://claude.ai
    for (const host of ["claude.ai", "claude.ai."]) {
      const redirect = await sendRawProxyReq(service.port, `http://${host}/new?tab=1`, { Host: host });
      assert.equal(redirect.status, 301, host);
      assert.equal(redirect.headers.location, "https://claude.ai/new?tab=1", host);
    }

    // 4. 目标就是本地代理自身端口时（含尾点与 IPv4-mapped IPv6 变体）仍执行网关鉴权，不能被正向代理分支绕过
    for (const host of ["127.0.0.1", "localhost.", "a.localhost.", "[::ffff:127.0.0.1]"]) {
      const ownPort = await sendRawProxyReq(service.port, `http://${host}:${service.port}/v1/models`, { Host: `${host}:${service.port}` });
      assert.equal(ownPort.status, 403, `own-port auth bypass must be blocked for ${host}`);
    }

    // 5. 经上游代理转发外部明文 http:// 时，必须剥离 URL 中的 user:pass@ 凭据、#hash 锚点及逐跳头
    const proxied = await sendRawProxyReq(withUpProxy.port, "http://user:secret@example.test/hello?a=1#part", {
      Host: "example.test",
      Connection: "close, x-hop",
      "x-hop": "drop-me",
    });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.body, "via-upstream-proxy");
    assert.deepEqual(upstreamSeen, [{
      url: "http://example.test/hello?a=1",
      host: "example.test",
      hop: undefined,
      proxyAuth: undefined,
    }]);

    // 6. 配了上游代理时，回环变体（如 localhost.）仍按本机直连、不经上游代理泄露
    const directLoopback = await sendRawProxyReq(withUpProxy.port, `http://127.0.0.1:${plainPort}/direct-check`, {
      Host: `127.0.0.1:${plainPort}`,
    });
    assert.equal(directLoopback.status, 200);
    assert.equal(directLoopback.body, "plain-ok:/direct-check");
    assert.equal(upstreamSeen.length, 1);
  } finally {
    await stop(withUpProxy);
    await closeServer(mockUpstreamProxy);
    await closeServer(plainServer);
  }
});

test("count_tokens estimates multimodal base64 images/PDFs realistically and gatewayBody fast-path swaps model in place", async () => {
  const bigBase64Png = "A".repeat(2_000_000);
  const imageBody = {
    model: modelIds[0],
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "Describe this screenshot" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: bigBase64Png } },
      ],
    }],
  };
  const estimatedImg = estimateMessageTokens(Buffer.from(JSON.stringify(imageBody)));
  assert.ok(estimatedImg >= 1600 && estimatedImg < 2500, `expected ~1600-2500 tokens, got ${estimatedImg}`);

  // 经 MITM api.anthropic.com（带 :443 端口）和 outer 直连都应走同一精确估算
  const viaMitm = await request(service, "/v1/messages/count_tokens", {
    host: "api.anthropic.com",
    extraHeaders: { host: "api.anthropic.com:443" },
    body: imageBody,
  });
  assert.equal(viaMitm.status, 200);
  assert.ok(viaMitm.json.input_tokens >= 1600 && viaMitm.json.input_tokens < 2500);

  const viaOuter = await fetch(`http://127.0.0.1:${service.port}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test-local-gateway-token" },
    body: JSON.stringify(imageBody),
  });
  assert.equal(viaOuter.status, 200);
  const outerJson = await viaOuter.json();
  assert.ok(outerJson.input_tokens >= 1600 && outerJson.input_tokens < 2500);

  // gatewayBody fast-path 对 >64KB 请求原地切片替换 model 字段，无需整包 JSON.parse/stringify
  const cfg = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "http://127.0.0.1:3425",
    CLAUDE_LOCAL_GATEWAY_KEY: "test-key",
    CLAUDE_LOCAL_GATEWAY_MODEL: "alpha/claude-opus-4-6",
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(["alpha/claude-opus-4-6"]),
  });
  const bigReqBuf = Buffer.from(JSON.stringify({
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "测试中文前缀 " + "x".repeat(80 * 1024) }],
  }));
  const rewritten = gatewayBody(cfg, bigReqBuf);
  const parsed = JSON.parse(rewritten.toString("utf8"));
  assert.equal(parsed.model, "alpha/claude-opus-4-6");
  assert.equal(parsed.messages[0].content.length, "测试中文前缀 ".length + 80 * 1024);
});

test("Host: api.anthropic.com:443 stays local and /v1/code/sessions settles with session-id 404 when remote control is off", async () => {
  const modelsRes = await request(service, "/v1/models", {
    host: "api.anthropic.com",
    extraHeaders: { host: "api.anthropic.com:443" },
  });
  assert.equal(modelsRes.status, 200);
  assert.deepEqual(modelsRes.json.data.map((m) => m.id), modelIds);

  const sid = "sha256_deadbeef1234";
  const getSession = await request(service, `/v1/code/sessions/${sid}`, {
    host: "api.anthropic.com",
    extraHeaders: { host: "api.anthropic.com:443" },
  });
  assert.equal(getSession.status, 404);
  assert.ok(getSession.json.error.message.includes(sid), "404 error body must name session id so Desktop settles without 401 retry");

  const delSession = await request(service, `/v1/code/sessions/${sid}`, {
    host: "api.anthropic.com",
    method: "DELETE",
  });
  assert.equal(delSession.status, 200);
  assert.equal(delSession.json.ok, true);

  const listSessions = await request(service, "/v1/code/sessions", { host: "api.anthropic.com" });
  assert.equal(listSessions.status, 200);
  assert.deepEqual(listSessions.json.data, []);
});

test("Cowork web_fetch returns structured links/text, enforces SSRF guard, and remote_devices supports PATCH", async () => {
  const webFixture = http.createServer((req, res) => {
    if (req.url === "/redirect-local") {
      res.writeHead(302, { location: "http://127.0.0.1:9999/internal" });
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Doc &amp; Guide</title><style>body{color:red}</style></head>
      <body><h1>Hello Cowork</h1><script>evil()</script><p>Body text</p>
      <a href="/next">Next</a><a href="https://example.org/ext">Ext</a><a href="javascript:void(0)">Skip</a></body></html>`);
  });
  webFixture.listen(0, "127.0.0.1");
  await once(webFixture, "listening");
  const webPort = webFixture.address().port;

  const instance = await start({
    CLAUDE_LOCAL_UPSTREAM_MAP: JSON.stringify({ "docs.example.test": `http://127.0.0.1:${webPort}` }),
  });
  try {
    // 1. 合法网页抓取返回 { url, destination_url, title, content_type, text, links }
    const fetched = await request(instance, "/api/organizations/local/cowork/web_fetch", {
      host: "claude.ai",
      body: { url: "http://docs.example.test/start" },
    });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.title, "Doc & Guide");
    assert.equal(fetched.json.content_type, "text/html");
    assert.ok(fetched.json.text.includes("Hello Cowork"));
    assert.ok(!fetched.json.text.includes("evil()"));
    assert.deepEqual(fetched.json.links, ["http://docs.example.test/next", "https://example.org/ext"]);

    // 2. 直连本机 / 内网地址被 SSRF 防护拦截
    const ssrf = await request(instance, "/api/organizations/local/cowork/web_fetch", {
      host: "claude.ai",
      body: { url: "http://127.0.0.1:8080/secret" },
    });
    assert.equal(ssrf.status, 400);

    // 3. 302 跳转到回环地址同样在重定向跳上被拦截
    const redirectSsrf = await request(instance, "/api/organizations/local/cowork/web_fetch", {
      host: "claude.ai",
      body: { url: "http://docs.example.test/redirect-local" },
    });
    assert.equal(redirectSsrf.status, 400);

    // 4. PATCH /cowork/remote_devices/:id 更新已注册设备
    const created = await request(instance, "/api/organizations/local/cowork/remote_devices", {
      host: "claude.ai",
      body: { name: "MacBook", public_key: "pk_1" },
    });
    assert.equal(created.status, 200);
    const patched = await request(instance, `/api/organizations/local/cowork/remote_devices/${created.json.id}`, {
      host: "claude.ai",
      method: "PATCH",
      body: { name: "MacBook Pro" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.id, created.json.id);
    assert.equal(patched.json.name, "MacBook Pro");
    assert.equal(patched.json.k, "pk_1");
  } finally {
    await stop(instance);
    await closeServer(webFixture);
  }
});

test("model_selector surfaces preserve effort_and_mode, persist PATCH state, and cover new Desktop surfaces", async () => {
  const cfg = runtimeConfig({
    CLAUDE_LOCAL_MANAGED: "1",
    CLAUDE_LOCAL_GATEWAY_URL: "http://127.0.0.1:3425",
    CLAUDE_LOCAL_GATEWAY_KEY: "test-key",
    CLAUDE_LOCAL_GATEWAY_MODEL: modelIds[0],
    CLAUDE_LOCAL_GATEWAY_MODELS: JSON.stringify(modelIds),
  });
  const boot = {
    model_selector_config: [{ id: "cowork", models: [{ id: "claude-sonnet-5-5", section: "more", capabilities: { mm_images: true, mm_pdf: true } }] }],
    model_selector_state: [{ id: "cowork", model: "claude-sonnet-5-5", thinking: { type: "effort_and_mode", effort: "high", mode: "auto" } }],
  };
  mergePoolModels(boot, cfg);
  assert.equal(boot.model_selector_config[0].models.find((m) => m.id === modelIds[0]).section, "main");
  assert.deepEqual(boot.model_selector_state[0].thinking, { type: "effort_and_mode", effort: "high", mode: "auto" });
  assert.deepEqual(boot.model_selector_state[0].thinking_by_model[0].thinking, { type: "effort_and_mode", effort: "high", mode: "auto" });

  // 新增 surface（code_projects_coordinator / chrome 等）均返回可用模型列表
  for (const surface of ["code_projects_coordinator", "code_projects_threads", "chrome", "voice"]) {
    const res = await request(service, `/api/model_selector/${surface}`, { host: "claude.ai" });
    assert.equal(res.status, 200);
    assert.equal(res.json.model_selector_config[0]?.id, surface);
  }

  // PATCH model_selector_state/:surface 持久化并在 bootstrap 与 GET model_selector 中生效
  const patchRes = await request(service, "/api/organizations/local/model_selector_state/cowork", {
    host: "claude.ai",
    method: "PATCH",
    body: { model: modelIds[1], thinking: { type: "effort", effort: "high" } },
  });
  assert.equal(patchRes.status, 200);
  const afterSel = await request(service, "/api/model_selector/cowork", { host: "claude.ai" });
  assert.equal(afterSel.json.model_selector_state[0].model, modelIds[1]);
  assert.equal(afterSel.json.model_selector_state[0].thinking.effort, "high");
  // 恢复默认避免影响后续共享 service 用例
  await request(service, "/api/organizations/local/model_selector_state/cowork", {
    host: "claude.ai",
    method: "PATCH",
    body: { model: modelIds[0], thinking: { type: "effort", effort: "medium" } },
  });
});

test("session upload (/api/:org/upload), /files/:uuid/contents, and REST /completion multimodal + history pairing", async () => {
  // 1x1 valid PNG bytes
  const pngBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const boundary = "----ClaudeMomTestBoundary77";
  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="shot.png"\r\nContent-Type: image/png\r\n\r\n`),
    pngBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const uploadRes = await request(service, "/api/e0e877d3-8475-44a1-a501-4fc431b085ab/upload", {
    host: "claude.ai",
    method: "POST",
    body: multipartBody,
    extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(uploadRes.status, 200);
  assert.equal(uploadRes.json.file_kind, "image");
  const fileUuid = uploadRes.json.file_uuid;
  assert.ok(fileUuid);

  // /files/:uuid/contents 返回原始字节 + x-served-file-size，不存在的 UUID 返回 404（绝不返回 200 {}）
  const contentsRes = await request(service, `/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab/files/${fileUuid}/contents`, {
    host: "claude.ai",
  });
  assert.equal(contentsRes.status, 200);
  assert.equal(contentsRes.headers["x-served-file-size"], String(pngBytes.length));
  assert.deepEqual(contentsRes.bytes, pngBytes);

  const missingContents = await request(service, `/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab/files/${crypto.randomUUID()}/contents`, {
    host: "claude.ai",
  });
  assert.equal(missingContents.status, 404);

  // REST /completion 携带已上传的 files 时把 image base64 块真正发给网关
  const convId = crypto.randomUUID();
  const beforeLen = received.length;
  const compRes = await request(service, `/api/organizations/local/chat_conversations/${convId}/completion`, {
    host: "claude.ai",
    body: { prompt: "看看这张图", files: [fileUuid], model: modelIds[0] },
  });
  assert.equal(compRes.status, 200);
  const gwCall = received[beforeLen];
  assert.ok(gwCall, "gateway should receive completion request");
  const firstContent = gwCall.body.messages.at(-1).content;
  assert.ok(Array.isArray(firstContent));
  assert.equal(firstContent[0].type, "image");
  assert.equal(firstContent[0].source.data, pngBytes.toString("base64"));
  assert.equal(firstContent[1].text, "看看这张图");
});

test("Cowork/Wiggle upload routes enforce origin/path guards, conversation scoping, 501 remote-file routes, and inline attachments", async () => {
  const orgId = "e0e877d3-8475-44a1-a501-4fc431b085ab";
  const convA = crypto.randomUUID();
  const convB = crypto.randomUUID();
  const boundary = "----ClaudeMomCoworkBoundary99";
  const makeMultipart = (filename, contentType, payload) => Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8"),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  // 1. Cowork 附件上传 + 安全响应头验证
  const coworkRes = await request(service, `/api/organizations/${orgId}/cowork/attachments`, {
    host: "claude.ai",
    method: "POST",
    body: makeMultipart("../../secret/notes.txt", "text/plain", "hello cowork notes"),
    extraHeaders: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      origin: "https://claude.ai",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(coworkRes.status, 200);
  assert.equal(coworkRes.json.file_name, "notes.txt", "traversal prefix must be stripped");
  assert.equal(coworkRes.json.extracted_content, "hello cowork notes");

  const coworkContents = await request(service, `/api/organizations/${orgId}/files/${coworkRes.json.file_uuid}/contents`, {
    host: "claude.ai",
  });
  assert.equal(coworkContents.status, 200);
  assert.equal(coworkContents.headers["x-content-type-options"], "nosniff");
  assert.equal(coworkContents.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal(coworkContents.headers["cache-control"], "private, no-store");
  assert.equal(coworkContents.headers["x-served-file-size"], String(Buffer.byteLength("hello cowork notes")));

  // 2. Wiggle 会话绑定上传（返回 path 兼容主进程 uploadFileToWiggle）与跨会话隔离 + 删除清理
  const wiggleRes = await request(service, `/api/organizations/${orgId}/conversations/${convA}/wiggle/upload-file`, {
    host: "claude.ai",
    method: "POST",
    body: makeMultipart("report.md", "text/markdown", "# Weekly Report"),
    extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(wiggleRes.status, 200);
  assert.equal(wiggleRes.json.path, "/mnt/user-data/uploads/report.md");
  const wiggleUuid = wiggleRes.json.file_uuid;

  const wrongConvContents = await request(service, `/api/organizations/${orgId}/files/${wiggleUuid}/contents?chat_conversation_uuid=${convB}`, {
    host: "claude.ai",
  });
  assert.equal(wrongConvContents.status, 404, "conversation-scoped upload must reject mismatched chat_conversation_uuid");

  const rightConvContents = await request(service, `/api/organizations/${orgId}/files/${wiggleUuid}/contents?chat_conversation_uuid=${convA}`, {
    host: "claude.ai",
  });
  assert.equal(rightConvContents.status, 200);
  assert.equal(rightConvContents.bytes.toString("utf8"), "# Weekly Report");

  // 3. 跨源 / sandboxed Origin: null / Authorization / ?path= / 空文件拒绝
  for (const extraHeaders of [
    { origin: "https://evil.example" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { authorization: "Bearer leaked-token" },
  ]) {
    const blocked = await request(service, `/api/organizations/${orgId}/cowork/attachments`, {
      host: "claude.ai",
      method: "POST",
      body: makeMultipart("a.txt", "text/plain", "x"),
      extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}`, ...extraHeaders },
    });
    assert.equal(blocked.status, 403, `upload must reject ${JSON.stringify(extraHeaders)}`);
    const blockedGet = await request(service, `/api/organizations/${orgId}/files/${wiggleUuid}/contents`, {
      host: "claude.ai",
      extraHeaders,
    });
    assert.equal(blockedGet.status, 403, `contents must reject ${JSON.stringify(extraHeaders)}`);
  }

  const pathQueryUpload = await request(service, `/api/organizations/${orgId}/cowork/attachments?path=/etc/passwd`, {
    host: "claude.ai",
    method: "POST",
    body: makeMultipart("a.txt", "text/plain", "x"),
    extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(pathQueryUpload.status, 400);

  const pathQueryGet = await request(service, `/api/organizations/${orgId}/files/${wiggleUuid}/contents?path=/etc/passwd`, {
    host: "claude.ai",
  });
  assert.equal(pathQueryGet.status, 400);

  const emptyUpload = await request(service, `/api/organizations/${orgId}/cowork/attachments`, {
    host: "claude.ai",
    method: "POST",
    body: makeMultipart("empty.txt", "text/plain", ""),
    extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(emptyUpload.status, 400);

  // 4. 不支持的远程文件系统 / Files API 明确返回 501
  for (const [host, pathname, method] of [
    ["claude.ai", `/api/organizations/${orgId}/files/prepare-upload`, "POST"],
    ["claude.ai", `/api/organizations/${orgId}/conversations/${convA}/files/prepare-upload`, "POST"],
    ["claude.ai", `/api/organizations/${orgId}/conversations/${convA}/wiggle/download-file`, "POST"],
    ["claude.ai", `/api/organizations/${orgId}/conversations/${convA}/wiggle/delete-file`, "POST"],
    ["claude.ai", "/v1/files", "GET"],
    ["api.anthropic.com", "/v1/files/file_123", "GET"],
    ["api.anthropic.com", "/v1/filestore/upload", "POST"],
  ]) {
    const res501 = await request(service, pathname, { host, method, body: method === "POST" ? {} : undefined });
    assert.equal(res501.status, 501, `${host}${pathname} should return 501`);
  }

  // 5. REST /completion 携带内联 attachments 与跨会话/路径走私防护
  const beforeLen = received.length;
  const compB = await request(service, `/api/organizations/${orgId}/chat_conversations/${convB}/completion`, {
    host: "claude.ai",
    body: {
      prompt: "总结附件",
      model: modelIds[0],
      files: [wiggleUuid, { file_uuid: coworkRes.json.file_uuid, path: "/etc/passwd" }],
      attachments: [
        { file_name: "snippet.txt", extracted_content: "inline safe text" },
        { file_name: "spoof.txt", path: "/etc/passwd", extracted_content: "must ignore" },
      ],
    },
  });
  assert.equal(compB.status, 200);
  const gwCall = received[beforeLen];
  const userBlocks = gwCall.body.messages.at(-1).content;
  assert.ok(Array.isArray(userBlocks));
  assert.equal(userBlocks.length, 2, "only safe inline attachment + prompt should reach gateway");
  assert.match(userBlocks[0].text, /<attachment name="snippet\.txt">\ninline safe text\n<\/attachment>/);
  assert.equal(userBlocks[1].text, "总结附件");

  // 6. 删除会话时释放该会话绑定的上传文件
  const delConv = await request(service, `/api/organizations/${orgId}/chat_conversations/${convA}`, {
    host: "claude.ai",
    method: "DELETE",
  });
  assert.equal(delConv.status, 204);
  const afterDel = await request(service, `/api/organizations/${orgId}/files/${wiggleUuid}/contents`, {
    host: "claude.ai",
  });
  assert.equal(afterDel.status, 404, "deleting conversation should purge its uploaded files");
});

test("REST Chat preserves uploaded files and inline attachments across follow-up turns and expands file records on reopen", async () => {
  const orgId = "e0e877d3-8475-44a1-a501-4fc431b085ab";
  const pngBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const boundary = "----ClaudeMomMultiTurnBoundary88";
  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chart.png"\r\nContent-Type: image/png\r\n\r\n`),
    pngBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const uploadRes = await request(service, `/api/${orgId}/upload`, {
    host: "claude.ai",
    method: "POST",
    body: multipartBody,
    extraHeaders: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(uploadRes.status, 200);
  const fileUuid = uploadRes.json.file_uuid;

  // 第 1 轮：携带上传图片 + 内联文本附件
  const convId = crypto.randomUUID();
  const turn1 = await request(service, `/api/organizations/${orgId}/chat_conversations/${convId}/completion`, {
    host: "claude.ai",
    body: {
      prompt: "先看图和说明",
      files: [fileUuid],
      attachments: [{ file_name: "notes.txt", extracted_content: "第一轮附带的要点" }],
      model: modelIds[0],
    },
  });
  assert.equal(turn1.status, 200);

  // 第 2 轮：纯文本追问不重传 files/attachments，网关仍应收到第 1 轮的图片和内联附件
  const beforeTurn2 = received.length;
  const turn2 = await request(service, `/api/organizations/${orgId}/chat_conversations/${convId}/completion`, {
    host: "claude.ai",
    body: { prompt: "刚才那张图右上角是什么？", model: modelIds[0] },
  });
  assert.equal(turn2.status, 200);
  const gwTurn2 = received[beforeTurn2];
  assert.ok(gwTurn2, "turn 2 should reach gateway");
  assert.equal(gwTurn2.body.messages.length, 3, "turn 2 must carry user1 + assistant1 + user2");
  const turn1Content = gwTurn2.body.messages[0].content;
  assert.ok(Array.isArray(turn1Content), "turn 1 history message must retain multimodal blocks");
  assert.equal(turn1Content[0].type, "image");
  assert.equal(turn1Content[0].source.data, pngBytes.toString("base64"));
  assert.match(turn1Content[1].text, /<attachment name="notes\.txt">\n第一轮附带的要点\n<\/attachment>/);
  assert.equal(turn1Content[2].text, "先看图和说明");
  assert.equal(gwTurn2.body.messages[2].content, "刚才那张图右上角是什么？");

  // 重开会话：chat_messages[0].files / files_v2 展开为标准文件记录对象（含 file_name / preview_url），绝非裸 UUID 字符串
  const reopened = await request(service, `/api/organizations/${orgId}/chat_conversations/${convId}`, {
    host: "claude.ai",
  });
  assert.equal(reopened.status, 200);
  const msg0 = reopened.json.chat_messages[0];
  assert.equal(msg0.files.length, 1);
  assert.equal(msg0.files_v2.length, 1);
  assert.equal(msg0.files[0].file_uuid, fileUuid);
  assert.equal(msg0.files[0].file_name, "chart.png");
  assert.equal(msg0.files[0].file_kind, "image");
  assert.equal(typeof msg0.files[0].file_name.trim(), "string");
  assert.equal(msg0.attachments.length, 1);
  assert.equal(msg0.attachments[0].file_name, "notes.txt");
  assert.equal(msg0.attachments[0].extracted_content, "第一轮附带的要点");

  const previewRes = await request(service, msg0.files[0].preview_url, { host: "claude.ai" });
  assert.equal(previewRes.status, 200);
  assert.deepEqual(previewRes.bytes, pngBytes);

  // 已绑定到 convId 的上传文件不允许被其他会话跨会话引用
  const otherConv = crypto.randomUUID();
  const beforeOther = received.length;
  const otherRes = await request(service, `/api/organizations/${orgId}/chat_conversations/${otherConv}/completion`, {
    host: "claude.ai",
    body: { prompt: "尝试偷读别的会话图片", files: [fileUuid], model: modelIds[0] },
  });
  assert.equal(otherRes.status, 200);
  assert.equal(received[beforeOther].body.messages.at(-1).content, "尝试偷读别的会话图片");

  // 删除原会话后，绑定在该会话上的上传文件被一并清理
  const delRes = await request(service, `/api/organizations/${orgId}/chat_conversations/${convId}`, {
    host: "claude.ai",
    method: "DELETE",
  });
  assert.equal(delRes.status, 204);
  const afterDel = await request(service, `/api/organizations/${orgId}/files/${fileUuid}/contents`, {
    host: "claude.ai",
  });
  assert.equal(afterDel.status, 404);
});

test("managed mode exposes Claude Code 2.1.355 native Artifact eval gates, MCP discovery, cowork browser_pane_enabled, and PR #73 billing header stripping", async () => {
  // 1) /api/eval/* returns official Artifact gates even without remote control enabled
  for (const opts of [{ host: "claude.ai" }, { host: "api.anthropic.com" }, {}]) {
    const ev = await request(service, "/api/eval/sdk-native-art", { ...opts, body: { attributes: {} } });
    assert.equal(ev.status, 200);
    for (const flag of [
      "tengu_cobalt_plinth_damson",
      "tengu_cobalt_plinth_lovage",
      "tengu_cobalt_plinth_dataviz",
      "tengu_cobalt_plinth_burnet",
      "tengu_cobalt_plinth_alder",
      "tengu_cobalt_plinth_willow",
    ]) {
      assert.equal(ev.json.features?.[flag]?.defaultValue, true, `${flag} enabled`);
    }
  }

  // 2) /v1/mcp_servers & /api/directory/server-urls & CCR artifacts MCP routes
  const mcpList = await request(service, "/v1/mcp_servers", { host: "api.anthropic.com" });
  assert.equal(mcpList.status, 200);
  assert.ok(Array.isArray(mcpList.json.data));
  const dirUrls = await request(service, "/api/directory/server-urls", { host: "api.anthropic.com" });
  assert.equal(dirUrls.status, 200);
  assert.ok(Array.isArray(dirUrls.json?.urls) && dirUrls.json.urls.includes("https://claude.ai/api/artifacts/mcp"));
  const oauthProfile = await request(service, "/api/oauth/profile", { host: "api.anthropic.com" });
  assert.equal(oauthProfile.status, 200);
  assert.equal(oauthProfile.json?.account?.email, "local@claude.local");
  const ccrGet = await request(service, "/v1/code/mcp/ccr-artifacts", { host: "api.anthropic.com" });
  assert.equal(ccrGet.status, 405);

  // 3) cowork_settings defaults browser_pane_enabled=true when cowork+builtinBrowser are enabled
  const cwSettings = await request(service, "/api/organizations/e0e877d3-8475-44a1-a501-4fc431b085ab/cowork_settings", {
    host: "claude.ai",
  });
  assert.equal(cwSettings.status, 200);
  assert.equal(cwSettings.json.browser_pane_enabled, true);

  // 4) PR #73: strip x-anthropic-billing-header from third-party gateway /v1/messages (including >32KB fast-path payloads!)
  const beforeCount = received.length;
  const bigPrompt = "A".repeat(40 * 1024);
  const billingRes = await request(service, "/v1/messages", {
    body: {
      model: modelIds[0],
      max_tokens: 64,
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355; cch=9f8e7;" },
        { type: "text", text: "Stable system prompt" },
      ],
      messages: [{ role: "user", content: bigPrompt }],
    },
  });
  assert.equal(billingRes.status, 200);
  const forwarded = received[beforeCount];
  assert.ok(forwarded, "large /v1/messages should reach gateway");
  assert.equal(forwarded.body.system.length, 1);
  assert.equal(forwarded.body.system[0].text, "Stable system prompt");
  assert.equal(JSON.stringify(forwarded.body.system).includes("anthropic-billing"), false);
});

test("Claude 20.3155.1 & upstream #3941/#3932: top-level viewer + frame-shell i18n, Cowork egress allowlist persistence & org isolation, and browser handoff/project gates", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-egress-viewer-"));
  const stateFile = path.join(dir, "state.json");
  const artifactRoot = path.join(dir, "typed-artifacts");
  const orgId = "e0e877d3-8475-44a1-a501-4fc431b085ab";
  const env = {
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_ARTIFACT_ROOT: artifactRoot,
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
  };
  let instance = await start(env);
  try {
    // 1) 20.3155.1 builtinBrowser gates (3824484105 handoff + 3091959505 project threads)
    const featuresRes = await request(instance, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(featuresRes.status, 200);
    assert.equal(featuresRes.json.features["3824484105"]?.value, true);
    assert.equal(featuresRes.json.features["3091959505"]?.value, true);

    // 2) #3941: top-level /code/artifact/<id> (no product=viewer / iframe), vanity slug, /i18n/frame-shell/*, and download
    const mcpCreate = await request(instance, "/api/artifacts/mcp", {
      host: "claude.ai",
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_from_type", arguments: { slug: "design", title: "Top Level Demo" } },
      },
    });
    assert.equal(mcpCreate.status, 200);
    const created = JSON.parse(mcpCreate.json.result.content[0].text);
    assert.equal(created.download_url, `https://claude.ai/__claude_local/artifacts/${created.slug}/download`);

    const topViewer = await request(instance, `/code/artifact/demo-${created.slug}/`, { host: "claude.ai" });
    assert.equal(topViewer.status, 200);
    assert.match(topViewer.bytes.toString("utf8"), new RegExp(`data-frame-uuid="${created.slug}"`));

    const frameShellI18n = await request(instance, "/i18n/frame-shell/en-US.json", { host: "claude.ai" });
    assert.equal(frameShellI18n.status, 200);
    assert.deepEqual(frameShellI18n.json, { frameShellTitle: "Artifacts" });

    const zipRes = await request(instance, `/__claude_local/artifacts/${created.slug}/download`, { host: "claude.ai" });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers["content-type"], "application/zip");
    assert.equal(zipRes.bytes.readUInt32LE(0), 0x04034b50);

    // 3) #3932: Cowork egress defaults, bootstrap access, gzip PATCH delta, *.. rejection, bad payload 400
    const boot = await request(instance, "/api/bootstrap", { host: "claude.ai" });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.current_user_access.code_execution_network_egress_enabled, true);
    assert.equal(boot.json.current_user_access.code_execution_network_egress_template, "package_managers");
    assert.equal(boot.json.current_user_access.code_execution_network_egress_settable, "switch");
    assert.equal(boot.json.account.settings.enabled_wiggle_egress, true);

    const defaultHosts = await request(instance, `/api/organizations/${orgId}/code_execution/egress_hosts`, { host: "claude.ai" });
    assert.equal(defaultHosts.status, 200);
    assert.ok(defaultHosts.json.allowed_hosts.includes("registry.npmjs.org"));
    assert.ok(defaultHosts.json.allowed_hosts.includes("pypi.org"));

    // Invalid JSON / corrupt gzip on /api/account/settings must return 400
    const badJson = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: Buffer.from("{bad-json"),
      type: "application/json",
    });
    assert.equal(badJson.status, 400);
    const badGzip = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: Buffer.from("not-valid-gzip"),
      type: "application/json",
      extraHeaders: { "content-encoding": "gzip" },
    });
    assert.equal(badGzip.status, 400);

    // Gzipped PATCH with delta add + invalid double-dot wildcard (*..bad.example) rejected
    const gzAdd = zlib.gzipSync(Buffer.from(JSON.stringify({
      wiggle_egress_hosts_template: "custom",
      wiggle_egress_allowed_hosts_delta: {
        add: ["https://Api.Example.com/v1", "*.trusted.example", "*..bad.example", "not a host"],
      },
    })));
    const patchAdd = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: gzAdd,
      type: "application/json",
      extraHeaders: { "content-encoding": "gzip" },
    });
    assert.equal(patchAdd.status, 200);
    assert.equal(patchAdd.json.settings.wiggle_egress_allowed_hosts_delta, undefined, "delta must not echo back");
    assert.equal(patchAdd.json.settings.wiggle_egress_hosts_template, "custom");
    assert.deepEqual(patchAdd.json.settings.wiggle_egress_allowed_hosts, ["api.example.com", "*.trusted.example"]);

    const customHosts = await request(instance, `/api/organizations/${orgId}/code_execution/egress_hosts`, { host: "claude.ai" });
    assert.deepEqual(customHosts.json.allowed_hosts, ["api.example.com", "*.trusted.example"]);

    // PUT /api/organizations/:org isolates org metadata (name/uuid never pollute account settings) and omits Set-Cookie
    const orgPut = await request(instance, `/api/organizations/${orgId}`, {
      host: "claude.ai",
      method: "PUT",
      body: {
        name: "Local Renamed",
        uuid: "00000000-0000-0000-0000-000000000000",
        settings: {
          wiggle_egress_allowed_hosts_delta: { add: ["docs.internal.example"], remove: ["api.example.com"] },
        },
      },
    });
    assert.equal(orgPut.status, 200);
    assert.equal(orgPut.headers["set-cookie"], undefined, "PUT /api/organizations/:org must not send Set-Cookie");
    assert.deepEqual(orgPut.json.settings.wiggle_egress_allowed_hosts, ["*.trusted.example", "docs.internal.example"]);

    const acctAfterOrg = await request(instance, "/api/account/settings", { host: "claude.ai" });
    assert.equal(acctAfterOrg.json.name, undefined, "org name must not leak into account settings");
    assert.equal(acctAfterOrg.json.uuid, undefined, "org uuid must not leak into account settings");
    assert.deepEqual(acctAfterOrg.json.wiggle_egress_allowed_hosts, ["*.trusted.example", "docs.internal.example"]);

    // full_egress -> ["*"], disabled -> []
    const fullRes = await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_hosts_template: "full_egress" },
    });
    assert.equal(fullRes.status, 200);
    assert.deepEqual(
      (await request(instance, `/api/organizations/${orgId}/code_execution/egress_hosts`, { host: "claude.ai" })).json.allowed_hosts,
      ["*"],
    );
    await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { enabled_wiggle_egress: false, wiggle_egress_hosts_template: "custom" },
    });
    assert.deepEqual(
      (await request(instance, `/api/organizations/${orgId}/code_execution/egress_hosts`, { host: "claude.ai" })).json.allowed_hosts,
      [],
    );
    // Re-enable for restart persistence assertion
    await request(instance, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { enabled_wiggle_egress: true },
    });
  } finally {
    await stop(instance);
  }

  // 4) Restart persistence + CLAUDE_LOCAL_BUILTIN_BROWSER=0 disables 3824484105 & 3091959505
  instance = await start({ ...env, CLAUDE_LOCAL_BUILTIN_BROWSER: "0" });
  try {
    const persisted = await request(instance, `/api/organizations/${orgId}/code_execution/egress_hosts`, { host: "claude.ai" });
    assert.equal(persisted.status, 200);
    assert.deepEqual(persisted.json.allowed_hosts, ["*.trusted.example", "docs.internal.example"]);

    const featuresOff = await request(instance, "/api/desktop/features", { host: "claude.ai" });
    assert.equal(featuresOff.json.features["3824484105"]?.value, false);
    assert.equal(featuresOff.json.features["3091959505"]?.value, false);
  } finally {
    await stop(instance);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("builtinBrowser unlocks web flag, cowork_settings, site blocklist check, disables claude-in-chrome, and proxies plain HTTP (#71)", async () => {
  const upstreamSeen = [];
  const upstreamProxy = http.createServer((req, res) => {
    upstreamSeen.push({ method: req.method, url: req.url, host: req.headers.host, hop: req.headers["x-hop"] });
    if (req.url === "http://example.test/broken") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": 100 });
      res.write("partial");
      return setTimeout(() => res.destroy(), 50);
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("plain-http-proxied");
  });
  upstreamProxy.listen(0, "127.0.0.1");
  await once(upstreamProxy, "listening");

  // 官方匿名安全检查接口的替身：记录请求，按网址给出不同结果。
  const siteChecks = [];
  const siteCheck = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { url: address, ...levels } = JSON.parse(Buffer.concat(chunks));
    siteChecks.push({ path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie, address, levels });
    if (address.includes("down.test")) return res.writeHead(503).end("{}");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(address.includes("odd.test") ? {} : { category: address.includes("blocked.test") ? "category2" : "category0", org_policy: null }));
  });
  siteCheck.listen(0, "127.0.0.1");
  await once(siteCheck, "listening");

  const inst = await start({
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
    CLAUDE_LOCAL_UPSTREAM_MAP: JSON.stringify({ "releases.claude.com": `http://127.0.0.1:${siteCheck.address().port}` }),
    CLAUDE_LOCAL_UPSTREAM_PROXY: `http://127.0.0.1:${upstreamProxy.address().port}`,
  });
  // 同时验证录制模板里 4112513247=false 与 blocked_by_org_tier 会被覆盖。
  const tplDir = path.join(root, "builtin-browser-template");
  fs.cpSync(path.join(root, "runtime"), tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "mock", ".codex-plus-template"), "");
  fs.writeFileSync(path.join(tplDir, "mock", "bootstrap.json"), JSON.stringify({
    org_growthbook: { hashing_algorithm: "djb2", features: { "4112513247": { defaultValue: false } } },
    current_user_access: {
      features: [
        { feature: "cowork_browser_pane", status: "blocked_by_org_tier" },
        { feature: "claude_browser_extension", status: "available" },
      ],
    },
  }));
  const tplInst = await start({
    CLAUDE_LOCAL_BUILTIN_BROWSER: "1",
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    // 托管模式与录制模板模式均放行 web 开关、cowork_browser_pane、cowork_settings 并停用 claude-in-chrome。
    for (const [label, target] of [["managed", inst], ["template", tplInst]]) {
      const boot = await request(target, "/edge-api/bootstrap", { host: "claude.ai" });
      assert.equal(boot.status, 200, label);
      assert.deepEqual(boot.json.org_growthbook.features["4112513247"], { defaultValue: true }, `${label} web flag 4112513247`);
      const byName = new Map(boot.json.current_user_access.features.map((item) => [item.feature, item.status]));
      assert.equal(byName.get("cowork_browser_pane"), "available", `${label} cowork_browser_pane`);
      assert.equal(byName.get("claude_browser_extension"), "blocked_by_entitlement", `${label} claude_browser_extension`);

      const access = await request(target, "/api/bootstrap/local/current_user_access", { host: "claude.ai" });
      assert.equal(access.status, 200, label);
      const accessMap = new Map(access.json.features.map((item) => [item.feature, item.status]));
      assert.equal(accessMap.get("cowork_browser_pane"), "available", `${label} access cowork_browser_pane`);
      assert.equal(accessMap.get("claude_browser_extension"), "blocked_by_entitlement", `${label} access claude_browser_extension`);

      const settings = await request(target, "/api/organizations/local/cowork_settings", { host: "claude.ai" });
      assert.equal(settings.status, 200, label);
      assert.equal(settings.json.browser_pane_enabled, true, `${label} cowork_settings`);
    }

    // 本分支离线策略检查直接返回合法 category0（避免无外网或受限网络下触发 Policy check temporarily unavailable）
    const check = (address) => request(inst, "/api/web/url_hash_check/browser_extension", {
      host: "claude.ai", extraHeaders: { authorization: "Bearer local-token", cookie: "sessionKey=local" },
      body: { url: address, max_supported_category: 4, max_policy_tier: 1 },
    });
    const safe = await check("https://user:secret@www.baidu.com/s?wd=test#part");
    assert.equal(safe.status, 200);
    assert.equal(safe.json.category, "category0");
    const byDomain = await request(inst, "/api/web/domain_info/browser_extension?domain=example.com&max_supported_category=4&max_policy_tier=1", { host: "claude.ai" });
    assert.equal(byDomain.status, 200);
    assert.equal(byDomain.json.domain, "example.com");
    assert.equal(byDomain.json.category, "category0");

    // 外层代理的明文 HTTP 转发：非 claude 域的绝对 URL 经代理放行并清理 Connection 指定的逐跳头；
    // 带浏览器 Origin 访问回环目标被拒绝，claude 域自动 301 升级到 HTTPS。
    const rawHttp = (reqPath, hostHeader, extra = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: inst.port,
        path: reqPath,
        method: "GET",
        headers: { host: hostHeader, ...extra },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end();
    });

    const proxied = await rawHttp("http://user:secret@example.test/hello?a=1#part", "example.test", { connection: "close, x-hop", "x-hop": "1" });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.text, "plain-http-proxied");
    assert.deepEqual(upstreamSeen, [{ method: "GET", url: "http://example.test/hello?a=1", host: "example.test", hop: undefined }]);

    // 对方中途断开时只能断开，不能往网页内容里补写错误文字。
    await assert.rejects(rawHttp("http://example.test/broken", "example.test"));

    const blockedCrossOriginLoopback = await rawHttp("http://127.0.0.1:9999/v1/models", "127.0.0.1:9999", { origin: "https://evil.example" });
    assert.equal(blockedCrossOriginLoopback.status, 403);
    const redirectedClaude = await rawHttp("http://claude.ai/api/bootstrap", "claude.ai");
    assert.equal(redirectedClaude.status, 301);
    assert.equal(redirectedClaude.headers.location, "https://claude.ai/api/bootstrap");
  } finally {
    await stop(tplInst);
    await stop(inst);
    for (const server of [upstreamProxy, siteCheck]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("Artifacts Design top-level /code/artifact/<uuid> opens viewer shell and supports local download (#3941)", async () => {
  const created = await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 3941,
      method: "tools/call",
      params: { name: "create_from_type", arguments: { type_slug: "design", title: "Landing Page" } },
    },
  });
  assert.equal(created.status, 200);
  const { slug, download_url } = JSON.parse(created.json.result.content[0].text);
  assert.equal(download_url, `https://claude.ai/__claude_local/artifacts/${slug}/download`);

  await request(service, "/api/artifacts/mcp", {
    host: "claude.ai",
    extraHeaders: { origin: "https://claude.ai" },
    body: {
      jsonrpc: "2.0",
      id: 3942,
      method: "tools/call",
      params: {
        name: "publish_version",
        arguments: {
          slug,
          files: [
            { path: "project/canvas.json", content: JSON.stringify({ title: "Landing Page", order: ["Artboard-1.dc.html"] }) },
            { path: "project/Artboard-1.dc.html", content: "<!doctype html><h1>Design Preview</h1>" },
          ],
        },
      },
    },
  });

  // 顶层 WebContentsView / 侧栏 Design 直接打开 /code/artifact/<uuid>（无 product=viewer、非 iframe、带 ?surface=code 或 vanity 前缀）
  for (const pathname of [
    `/code/artifact/${slug}`,
    `/code/artifact/${slug}/`,
    `/code/artifact/${slug}?surface=code`,
    `/code/artifact/landing-page-${slug}?org=local`,
  ]) {
    const view = await request(service, pathname, {
      host: "claude.ai",
      extraHeaders: { "sec-fetch-dest": "document" },
    });
    assert.equal(view.status, 200, pathname);
    assert.match(view.bytes.toString("utf8"), new RegExp(`data-frame-uuid="${slug}"`), pathname);
    assert.match(view.bytes.toString("utf8"), new RegExp(`data-frame-uchost="${slug}\\.claudeusercontent\\.com"`), pathname);
  }

  // frame-shell 请求 /i18n/frame-shell/* 不因本地词表未命中而崩掉连接
  const shellI18n = await request(service, "/i18n/frame-shell/sign-in-headline.woff2", { host: "claude.ai" });
  assert.ok([200, 404].includes(shellI18n.status), `unexpected status ${shellI18n.status}`);

  // 主站与内容子域均提供本地 ZIP/单文件/HTML 下载（强制 attachment，不影响主站 raw 404 隔离）
  const zipMain = await request(service, `/__claude_local/artifacts/${slug}/download`, { host: "claude.ai" });
  assert.equal(zipMain.status, 200);
  assert.equal(zipMain.headers["content-type"], "application/zip");
  assert.match(zipMain.headers["content-disposition"], /^attachment;/);
  assert.equal(zipMain.bytes.readUInt32LE(0), 0x04034b50);
  assert.ok(zipMain.bytes.includes(Buffer.from("Design Preview")));

  const fileMain = await request(service, `/__claude_local/artifacts/${slug}/download?path=project/Artboard-1.dc.html`, { host: "claude.ai" });
  assert.equal(fileMain.status, 200);
  assert.match(fileMain.bytes.toString("utf8"), /Design Preview/);

  const zipFrameApi = await request(service, `/api/frame/${slug}/download`, { host: "claude.ai" });
  assert.equal(zipFrameApi.status, 200);
  assert.equal(zipFrameApi.headers["content-type"], "application/zip");

  const zipSub = await request(service, `/__claude_local/artifacts/${slug}/download`, { host: `${slug}.claudeusercontent.com` });
  assert.equal(zipSub.status, 200);
  assert.equal(zipSub.headers["content-type"], "application/zip");

  // 主站 raw 仍保持 404 隔离
  const rawMain = await request(service, `/__claude_local/artifacts/${slug}/raw`, { host: "claude.ai" });
  assert.equal(rawMain.status, 404);
});

test("Cowork sandbox network egress defaults to package_managers, supports allowlist CRUD, and persists across restarts (#3932)", async () => {
  const stateFile = path.join(root, "egress-state.json");
  const tplDir = path.join(root, "egress-template");
  fs.cpSync(path.join(root, "runtime"), tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "mock", ".codex-plus-template"), "");
  // 模拟录制模板里旧的关闭状态与 null 字段，验证会被实时本地出站设置覆盖。
  fs.writeFileSync(path.join(tplDir, "mock", "bootstrap.json"), JSON.stringify({
    account: {
      settings: {
        enabled_wiggle_egress: null,
        wiggle_egress_allowed_hosts: null,
        wiggle_egress_hosts_template: null,
      },
    },
    current_user_access: {
      features: [],
      code_execution_network_egress_enabled: false,
      code_execution_network_egress_template: "package_managers",
      code_execution_network_egress_settable: "disabled",
    },
  }));

  let inst = await start({
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    // 1. 默认开启 package_managers，覆盖录制模板里的 false / null
    const boot1 = await request(inst, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(boot1.status, 200);
    assert.equal(boot1.json.account.settings.enabled_wiggle_egress, true);
    assert.equal(boot1.json.account.settings.wiggle_egress_hosts_template, "package_managers");
    assert.deepEqual(boot1.json.account.settings.wiggle_egress_allowed_hosts, []);
    assert.equal(boot1.json.organization.settings.enabled_wiggle_egress, true);
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_enabled, true);
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_template, "package_managers");
    assert.equal(boot1.json.current_user_access.code_execution_network_egress_settable, "switch");

    const hosts1 = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.equal(hosts1.status, 200);
    assert.ok(hosts1.json.allowed_hosts.includes("registry.npmjs.org"));
    assert.ok(hosts1.json.allowed_hosts.includes("pypi.org"));

    // 2. 通过 PATCH /api/account/settings 的 delta 添加自定义域名（含协议前缀规范化、拒绝 *.. 非法格式、支持 gzip）
    const addRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      extraHeaders: { "content-encoding": "gzip" },
      body: zlib.gzipSync(JSON.stringify({
        wiggle_egress_allowed_hosts_delta: { add: ["fuyao.aicubes.cn", "https://npm.internal.test/pkg", "*..bad.example"] },
      })),
    });
    assert.equal(addRes.status, 200);
    assert.deepEqual(addRes.json.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn", "npm.internal.test"]);

    const hosts2 = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.ok(hosts2.json.allowed_hosts.includes("fuyao.aicubes.cn"));
    assert.ok(hosts2.json.allowed_hosts.includes("npm.internal.test"));
    assert.ok(hosts2.json.allowed_hosts.includes("registry.npmjs.org"));

    // 3. 删除单个域名、切换 full_egress / custom 模板
    const removeRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_allowed_hosts_delta: { remove: ["npm.internal.test"] } },
    });
    assert.equal(removeRes.status, 200);
    assert.deepEqual(removeRes.json.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn"]);

    const fullRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_hosts_template: "full_egress" },
    });
    assert.equal(fullRes.status, 200);
    const hostsFull = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsFull.json.allowed_hosts, ["*"]);
    const accessFull = await request(inst, "/api/bootstrap/local/current_user_access", { host: "claude.ai" });
    assert.equal(accessFull.json.code_execution_network_egress_enabled, true);
    assert.equal(accessFull.json.code_execution_network_egress_template, "full_egress");

    const customRes = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { wiggle_egress_hosts_template: "custom" },
    });
    assert.equal(customRes.status, 200);
    const hostsCustom = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsCustom.json.allowed_hosts, ["fuyao.aicubes.cn"]);

    // 4. PUT /api/organizations/:org 带顶层 name/uuid + settings 时仅应用 settings、不污染 ACCOUNT.settings，且绝不回写 Set-Cookie
    const orgDisable = await request(inst, "/api/organizations/local", {
      host: "claude.ai",
      method: "PUT",
      body: { name: "Local", uuid: "org-temp-id", settings: { enabled_wiggle_egress: false } },
    });
    assert.equal(orgDisable.status, 200);
    assert.equal(orgDisable.headers["set-cookie"], undefined);
    assert.equal(orgDisable.json.settings.enabled_wiggle_egress, false);
    const acctSettingsAfterOrgPut = await request(inst, "/api/account/settings", { host: "claude.ai" });
    assert.equal(acctSettingsAfterOrgPut.status, 200);
    assert.equal(Object.hasOwn(acctSettingsAfterOrgPut.json, "name"), false);
    assert.equal(Object.hasOwn(acctSettingsAfterOrgPut.json, "uuid"), false);
    const hostsOff = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.deepEqual(hostsOff.json.allowed_hosts, []);

    // 恢复为开启 + package_managers + fuyao.aicubes.cn，并校验非法 JSON 不破坏持久化状态
    await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: { enabled_wiggle_egress: true, wiggle_egress_hosts_template: "package_managers" },
    });
    const badPatch = await request(inst, "/api/account/settings", {
      host: "claude.ai",
      method: "PATCH",
      body: "{not-json",
    });
    assert.equal(badPatch.status, 400);
  } finally {
    await stop(inst);
  }

  // 5. 重启代理后，白名单域名与模板设置从 stateFile 恢复
  inst = await start({
    CLAUDE_LOCAL_STATE_FILE: stateFile,
    CLAUDE_LOCAL_CACHE_DIR: path.join(tplDir, ".cache"),
  }, tplDir);
  try {
    const bootAfter = await request(inst, "/edge-api/bootstrap", { host: "claude.ai" });
    assert.equal(bootAfter.status, 200);
    assert.equal(bootAfter.json.account.settings.enabled_wiggle_egress, true);
    assert.equal(bootAfter.json.account.settings.wiggle_egress_hosts_template, "package_managers");
    assert.deepEqual(bootAfter.json.account.settings.wiggle_egress_allowed_hosts, ["fuyao.aicubes.cn"]);
    const hostsAfter = await request(inst, "/api/organizations/local/code_execution/egress_hosts", { host: "claude.ai" });
    assert.ok(hostsAfter.json.allowed_hosts.includes("fuyao.aicubes.cn"));
    assert.ok(hostsAfter.json.allowed_hosts.includes("registry.npmjs.org"));
  } finally {
    await stop(inst);
  }
});
