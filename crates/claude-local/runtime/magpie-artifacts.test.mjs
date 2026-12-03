import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAGPIE_ARTIFACTS_PREFIX,
  handleMagpieArtifactsRequest,
  isLoopbackHost,
  normalizeArtifactEntry,
  parseLoopbackAddr,
  resolveMagpieAddr,
} from "./magpie-artifacts.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function makeFakeMagpieCli(dir, stateFile) {
  const scriptPath = path.join(dir, "fake-magpie.mjs");
  const wrapperPath = path.join(dir, "fake-magpie");
  fs.writeFileSync(scriptPath, `
import fs from "node:fs";
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
if (args[0] === "artifacts" && args[1] === "--json") {
  process.stdout.write(JSON.stringify(state.artifacts));
  process.exit(0);
}
if (args[0] === "artifacts" && args[1] === "share") {
  const id = args[2];
  const item = state.artifacts.find((a) => a.id === id);
  if (!item) { process.stderr.write("not found"); process.exit(1); }
  item.share = { url: "https://usemagpie.ai/a/share-" + id, active: true };
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write("Shared: https://usemagpie.ai/a/share-" + id + "\\n");
  process.exit(0);
}
if (args[0] === "artifacts" && args[1] === "unshare") {
  const id = args[2];
  const item = state.artifacts.find((a) => a.id === id);
  if (!item) { process.stderr.write("not found"); process.exit(1); }
  delete item.share;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write("Unshared\\n");
  process.exit(0);
}
if (args[0] === "artifacts" && args[1] === "open") {
  state.opened.push(args[2]);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write("Opened " + args[2] + "\\n");
  process.exit(0);
}
if (args[0] === "artifacts" && args[1] === "delete") {
  const id = args[2];
  state.artifacts = state.artifacts.filter((a) => a.id !== id);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write("Deleted " + id + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected args: " + args.join(" "));
process.exit(2);
`, "utf8");
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return wrapperPath;
}

test("parseLoopbackAddr enforces loopback-only targets", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("10.0.0.5"), false);
  assert.equal(isLoopbackHost("example.com"), false);

  assert.deepEqual(parseLoopbackAddr("127.0.0.1:4321"), {
    host: "127.0.0.1",
    port: 4321,
    origin: "http://127.0.0.1:4321",
  });
  assert.deepEqual(parseLoopbackAddr("http://localhost:8888/extra"), {
    host: "localhost",
    port: 8888,
    origin: "http://localhost:8888",
  });
  assert.deepEqual(parseLoopbackAddr("[::1]:3425"), {
    host: "::1",
    port: 3425,
    origin: "http://[::1]:3425",
  });
  // 非回环或非法端口一律退回默认 127.0.0.1:3425，防 SSRF
  assert.equal(parseLoopbackAddr("10.0.0.1:8080").origin, "http://127.0.0.1:3425");
  assert.equal(parseLoopbackAddr("evil.example:443").origin, "http://127.0.0.1:3425");
  assert.equal(parseLoopbackAddr("127.0.0.1:99999").origin, "http://127.0.0.1:3425");
});

test("resolveMagpieAddr reads gateway.json from config dir", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-addr-"));
  try {
    fs.writeFileSync(path.join(tmp, "gateway.json"), JSON.stringify({ addr: "127.0.0.1:4567" }));
    const resolved = resolveMagpieAddr({ CLAUDE_LOCAL_MAGPIE_CONFIG_DIR: tmp });
    assert.equal(resolved.origin, "http://127.0.0.1:4567");

    const overridden = resolveMagpieAddr({
      CLAUDE_LOCAL_MAGPIE_CONFIG_DIR: tmp,
      CLAUDE_LOCAL_MAGPIE_ADDR: "localhost:5678",
    });
    assert.equal(overridden.origin, "http://localhost:5678");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("normalizeArtifactEntry sorts versions descending and builds proxy URLs", () => {
  const entry = normalizeArtifactEntry({
    id: "abc123456789",
    title: "架构脉络图",
    description: "核心链路总览",
    updated: "2026-12-01T10:00:00Z",
    versions: [
      { n: 1, at: "2026-12-01T08:00:00Z", agent: "Claude Code" },
      { n: 3, at: "2026-12-01T10:00:00Z", agent: "Antigravity" },
      { n: 2, at: "2026-12-01T09:00:00Z", agent: "Codex" },
    ],
  }, "http://127.0.0.1:3425");
  assert.equal(entry.latestVersion, 3);
  assert.equal(entry.versionCount, 3);
  assert.equal(entry.agent, "Antigravity");
  assert.equal(entry.proxyUrl, `${MAGPIE_ARTIFACTS_PREFIX}a/abc123456789/`);
  assert.deepEqual(entry.versions.map((v) => v.n), [3, 2, 1]);
  assert.equal(entry.versions[0].proxyUrl, `${MAGPIE_ARTIFACTS_PREFIX}a/abc123456789@3/`);
  assert.equal(normalizeArtifactEntry({ id: "../bad" }, "http://127.0.0.1:3425"), null);
});

test("handleMagpieArtifactsRequest proxies HTML/assets and serves CLI management APIs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-"));
  const stateFile = path.join(tmp, "state.json");
  const artifactId = "inv3yl7tpxe5fx5edsyo63nn6a";

  // Mock Magpie 本地 HTTP 服务
  const upstreamRequests = [];
  const magpieServer = http.createServer((req, res) => {
    upstreamRequests.push({ method: req.method, url: req.url });
    if (req.url === "/a/__probe_ping__/") {
      res.writeHead(404);
      return res.end();
    }
    if (req.url === `/a/${artifactId}/` || req.url === `/a/${artifactId}@1/`) {
      const origin = `http://127.0.0.1:${magpieServer.address().port}`;
      const html = `<!doctype html><html><head><title>Demo</title></head><body><a href="${origin}/a/${artifactId}@1/">v1</a><img src="/_blob/img001.png"></body></html>`;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "sandbox allow-scripts; frame-ancestors 'none'",
        "x-frame-options": "DENY",
      });
      return res.end(html);
    }
    if (req.url === `/a/${artifactId}/redirect`) {
      res.writeHead(302, { location: `/a/${artifactId}/` });
      return res.end();
    }
    if (req.url === "/_blob/img001.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    if (req.url === `/a/${artifactId}/_api/db`) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ rows: 2 }));
    }
    res.writeHead(404);
    res.end("not found");
  });

  const magpie = await listen(magpieServer);
  fs.writeFileSync(stateFile, JSON.stringify({
    opened: [],
    artifacts: [{
      id: artifactId,
      title: "联调时序图",
      description: "上下游链路可视化",
      updated: "2026-12-02T08:00:00Z",
      url: `${magpie.origin}/a/${artifactId}/`,
      versions: [
        { n: 1, at: "2026-12-02T07:00:00Z", agent: "Claude Code", url: `${magpie.origin}/a/${artifactId}@1/` },
        { n: 2, at: "2026-12-02T08:00:00Z", agent: "Claude Code", url: `${magpie.origin}/a/${artifactId}@2/` },
      ],
    }],
  }));
  const fakeBin = makeFakeMagpieCli(tmp, stateFile);
  const env = {
    ...process.env,
    CLAUDE_LOCAL_MAGPIE_BIN: fakeBin,
    CLAUDE_LOCAL_MAGPIE_ADDR: `127.0.0.1:${magpie.port}`,
  };

  // Mock ClaudeMom 本地代理前端入口
  const bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "https://claude.ai");
    if (handleMagpieArtifactsRequest(req, res, url, { env })) return;
    res.writeHead(418, { "content-type": "text/plain" });
    res.end("fallthrough");
  });
  const bridge = await listen(bridgeServer);

  try {
    // 1. 不相关路径放行
    const passthrough = await fetch(`${bridge.origin}/new`);
    assert.equal(passthrough.status, 418);

    // 2. api/list 返回完整列表与运行状态
    const listRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/list`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.magpieInstalled, true);
    assert.equal(listJson.magpieRunning, true);
    assert.equal(listJson.artifacts.length, 1);
    assert.equal(listJson.artifacts[0].latestVersion, 2);
    assert.equal(listJson.artifacts[0].shared, false);

    // 3. 同源 HTML 反代：重写本地链接、移除 frame-ancestors 与 x-frame-options、保留 sandbox
    const pageRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}a/${artifactId}/`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get("x-frame-options"), null);
    assert.equal(pageRes.headers.get("content-security-policy"), "sandbox allow-scripts");
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes(`href="${MAGPIE_ARTIFACTS_PREFIX}a/${artifactId}@1/"`));

    // 4. 重定向 Location 改写为同源代理前缀
    const redirRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}a/${artifactId}/redirect`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `${MAGPIE_ARTIFACTS_PREFIX}a/${artifactId}/`);

    // 5. /_blob/ 资源透传 & Origin: null 沙箱子请求透传
    const blobRes = await fetch(`${bridge.origin}/_blob/img001.png`);
    assert.equal(blobRes.status, 200);
    assert.equal(blobRes.headers.get("content-type"), "image/png");

    const dbRes = await fetch(`${bridge.origin}/a/${artifactId}/_api/db`, {
      headers: { origin: "null" },
    });
    assert.equal(dbRes.status, 200);
    assert.deepEqual(await dbRes.json(), { rows: 2 });

    // 6. 非法 ID / 路径穿越拦截（含 percent-encoded %2e%2e）
    const badPath = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}a/${artifactId}/%2e%2e/secret`);
    assert.equal(badPath.status, 400);
    const badRef = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}a/bad!id/`);
    assert.equal(badRef.status, 400);

    // 7. share / unshare / open / delete 管理接口
    const shareRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/share`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: artifactId }),
    });
    const shareJson = await shareRes.json();
    assert.equal(shareJson.ok, true);
    assert.equal(shareJson.shareUrl, `https://usemagpie.ai/a/share-${artifactId}`);
    assert.equal(shareJson.artifact.shared, true);

    const openRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: artifactId, version: 1 }),
    });
    assert.equal((await openRes.json()).ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).opened, [`${artifactId}@1`]);

    const unshareRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/unshare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: artifactId }),
    });
    const unshareJson = await unshareRes.json();
    assert.equal(unshareJson.ok, true);
    assert.equal(unshareJson.artifact.shared, false);

    const delRes = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: artifactId }),
    });
    assert.equal((await delRes.json()).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).artifacts.length, 0);

    // 8. 非法 ID POST 拒绝
    const badPost = await fetch(`${bridge.origin}${MAGPIE_ARTIFACTS_PREFIX}api/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "../etc" }),
    });
    assert.equal(badPost.status, 400);
  } finally {
    await close(bridge.server);
    await close(magpie.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("magpie-artifacts extension script supports Claude Desktop v6 dframe sidebar and hydration recovery", () => {
  const extDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../assets/extensions/magpie-artifacts");
  const script = fs.readFileSync(path.join(extDir, "magpie-artifacts.js"), "utf8");
  const styles = fs.readFileSync(path.join(extDir, "magpie-artifacts.css"), "utf8");

  for (const token of [
    ".dframe-sidebar",
    "[data-nav-list]",
    '[data-nav-item="customize"]',
    "[data-row-nav]",
    "/epitaxy/apps",
    "ensureMounted",
    "setInterval(ensureMounted",
    "findRightSidePane",
    "[data-side-pane-box]",
    "[data-drawer-tabs-frame]",
    "[data-preview-focus-sentinel]",
    "--cm-ma-right-pane-w",
    "safeHash",
  ]) {
    assert.ok(script.includes(token), `magpie-artifacts.js should contain ${token}`);
  }
  assert.ok(styles.includes("--df-row-h"), "magpie-artifacts.css should adopt dframe sidebar row tokens");
  assert.ok(
    styles.includes("inset-inline-end: var(--cm-ma-right-pane-w, 0px)"),
    "magpie-artifacts.css should offset drawer/workspace from right side pane",
  );
});
