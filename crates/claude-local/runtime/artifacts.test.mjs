import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";
import { createArtifactService, frameShortId, resolveId } from "./artifacts.mjs";
import { createFrameAssets } from "./official-assets.mjs";

const tempDirs = [];
function makeTempDir(prefix = "claude-artifacts-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function writeAsarFile(targetPath, members) {
  const tree = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [member, source] of Object.entries(members)) {
    const body = Buffer.from(source);
    const parts = member.split("/");
    let dir = tree.files;
    for (const part of parts.slice(0, -1)) {
      dir[part] ??= { files: {} };
      dir = dir[part].files;
    }
    dir[parts.at(-1)] = { size: body.length, offset: String(offset) };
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
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.concat([prefix, ...bodies]));
}

function mockRes() {
  const state = { status: 0, headers: {}, chunks: [] };
  const done = new Promise((resolve) => {
    state.resolve = resolve;
  });
  const res = {
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk) {
      if (chunk !== undefined) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const body = Buffer.concat(state.chunks);
      state.resolve({
        status: state.status,
        headers: state.headers,
        body,
        text: body.toString("utf8"),
        json: String(state.headers["content-type"] || "").includes("json") ? JSON.parse(body.toString("utf8")) : null,
      });
    },
  };
  return { res, done };
}

function mockReq(method, urlStr, { body = null, headers = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = urlStr;
  req.headers = headers;
  queueMicrotask(() => {
    if (body !== null) req.emit("data", Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

test("resolveId accepts exact and unique >=8-hex prefix, rejects traversal and ambiguous prefixes", () => {
  const names = [
    "11111111-aaaa-4000-8000-000000000001",
    "11111111-bbbb-4000-8000-000000000002",
    "22222222-cccc-4000-8000-000000000003",
  ];
  assert.equal(resolveId(names, names[0]), names[0]);
  assert.equal(resolveId(names, frameShortId(names[2])), names[2]);
  assert.equal(resolveId(names, "22222222"), names[2]);
  assert.equal(resolveId(names, "11111111aaaa"), names[0]);
  // 歧义前缀（命中两个作品）必须拒绝，不能误删其他作品。
  assert.equal(resolveId(names, "11111111"), null);
  // 过短与路径穿越必须拒绝。
  assert.equal(resolveId(names, "2222222"), null);
  assert.equal(resolveId(names, "../22222222-cccc-4000-8000-000000000003"), null);
  assert.equal(resolveId(names, "../../etc/passwd"), null);
});

test("artifact CRUD, path traversal blocking in publishVersion, and /api/frame/* management endpoints", async () => {
  const root = makeTempDir();
  const svc = createArtifactService({ artifactRoot: path.join(root, "artifacts") });

  const created = svc.artifacts.createArtifact("design", "Landing Page");
  assert.match(created.id, /^[0-9a-f-]{36}$/);

  // publishVersion 必须丢弃所有穿越、绝对路径、反斜杠与控制字符路径。
  const published = svc.artifacts.publishVersion(created.id, [
    { path: "project/index.html", content: "<!doctype html><h1>Hello</h1>" },
    { path: "../escape.txt", content: "bad" },
    { path: "project/../../escape2.txt", content: "bad" },
    { path: "C:\\Windows\\evil.txt", content: "bad" },
    { path: "project\\slash.txt", content: "bad" },
    { path: "project/bad\x00name.txt", content: "bad" },
  ]);
  assert.equal(published.files, 1);
  assert.equal(published.ver, "v2");

  // 列表 / 重命名 / 收藏 / 复制 / 删除
  const callApi = async (method, urlPath, body = null) => {
    const { res, done } = mockRes();
    const req = mockReq(method, urlPath, { body });
    const handled = svc.handleFrameApi(method, new URL(urlPath, "https://claude.ai"), req, res);
    assert.equal(handled, true);
    return done;
  };

  const types = await callApi("GET", "/api/frame/types");
  assert.equal(types.status, 200);
  assert.deepEqual(types.json.types.map((t) => t.name), ["design", "slides", "docs", "design_system"]);

  const retitled = await callApi("POST", `/api/frame/retitle/${created.id}`, { title: "Renamed Hero" });
  assert.equal(retitled.status, 200);
  assert.equal(retitled.json.title, "Renamed Hero");

  const starred = await callApi("POST", `/api/frame/favorite/${created.id}`);
  assert.equal(starred.status, 204);

  const favList = await callApi("GET", "/api/frame/artifacts?rel=favorited");
  assert.equal(favList.json.artifacts.length, 1);
  assert.equal(favList.json.artifacts[0].starred, true);

  const dup = await callApi("POST", `/api/frame/duplicate/${created.id}`);
  assert.equal(dup.status, 200);
  assert.notEqual(dup.json.id, created.id);
  assert.equal(dup.json.title, "Renamed Hero (copy)");

  const del = await callApi("DELETE", `/api/frame/${dup.json.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.json.ok, true);

  const missing = await callApi("GET", `/api/frame/${dup.json.id}`);
  assert.equal(missing.status, 404);
});

test("createFrameAssets loads runtime, manifest fallback, type app, and shell directly from app.asar", async () => {
  const root = makeTempDir();
  const resourcesDir = path.join(root, "resources");
  writeAsarFile(path.join(resourcesDir, "app.asar"), {
    "resources/frame/runtime/_runtime/manifest.abc12345.json": JSON.stringify({ kernel: "kernel.test.js" }),
    "resources/frame/runtime/_runtime/kernel.test.js": "export const kernelReady = true;",
    "resources/frame/runtime/contracts/0.2.95/index.json": JSON.stringify({ capabilities: ["artifact"] }),
    "resources/frame/runtime/contracts/0.2.96/index.json": JSON.stringify({ capabilities: ["artifact", "db"] }),
    "resources/frame/shell/frame-shell.html": '<!doctype html><html><head></head><body><div id="frame-slot"></div></body></html>',
    "resources/frame/shell/frame-shell.js": "console.log('shell');",
    "resources/frame/types/design.artifact.json": JSON.stringify({
      key: "design",
      contract: "0.2.47",
      capabilities: { artifact: {}, db: {} },
      artifact: { prod: { slug: "bcd2878f-a88d-4094-a616-8e39d8a5fd8a" } },
    }),
    "resources/frame/types/design/index.html": "<!doctype html><title>Design Runtime</title>",
    "resources/frame/types/design/artifact-type/app.js": "export const designApp = true;",
  });

  const frameAssets = createFrameAssets(resourcesDir);
  assert.ok(frameAssets);
  try {
    assert.equal(frameAssets.readLatestContract().version, "0.2.96");
    assert.equal(frameAssets.readTypeFile("design", "../slides/index.html"), null);

    const svc = createArtifactService({
      artifactRoot: path.join(root, "artifacts"),
      frameAssets,
    });
    const { id } = svc.artifacts.createArtifact("design", "Asar Design");
    svc.artifacts.publishVersion(id, [{ path: "project/index.html", content: "<h1>Hi</h1>" }]);

    // frameDocument 在没有录制 frame-runtime/ 目录时也能直接装配完整文档
    const doc = svc.artifacts.frameDocument(id);
    assert.equal(doc.kind, "authed");
    assert.equal(doc.ver, "local-design");
    assert.equal(doc.contract, "0.2.47");
    assert.ok(doc.files.some((f) => f.path === "index.html"));
    assert.ok(doc.files.some((f) => f.path === "project/index.html"));

    // frame-shell.html 请求了不同 build 的 manifest hash 时，自动映射到 app.asar 内置 manifest
    const host = `${id}.claudeusercontent.com`;
    const askHost = async (pathname) => {
      const { res, done } = mockRes();
      const req = mockReq("GET", pathname);
      svc.handleFrameHost(req, res, new URL(`https://${host}${pathname}`), host);
      return done;
    };

    const manifest = await askHost("/_runtime/manifest.deadbeef99999999.json");
    assert.equal(manifest.status, 200);
    assert.equal(manifest.json.kernel, "kernel.test.js");

    const kernel = await askHost("/_runtime/kernel.test.js");
    assert.equal(kernel.status, 200);
    assert.match(kernel.text, /kernelReady/);

    const typeIndex = await askHost("/_f/local-design/");
    assert.equal(typeIndex.status, 200);
    assert.match(typeIndex.text, /Design Runtime/);

    const filesJson = await askHost("/_f/local-design/_files.json");
    assert.equal(filesJson.status, 200);
    assert.ok(filesJson.json.files["artifact-type/app.js"]);
    assert.ok(filesJson.json.files["project/index.html"]);

    const rawPreview = await askHost(`/__claude_local/artifacts/${id}/raw`);
    assert.equal(rawPreview.status, 200);
    assert.match(rawPreview.headers["content-security-policy"], /^sandbox;/);
    assert.equal(rawPreview.headers["x-content-type-options"], "nosniff");

    // viewer shell 回落到 frameAssets.readShell("frame-shell.html")
    const { res: shellRes, done: shellDone } = mockRes();
    svc.serveViewerShell(
      mockReq("GET", `/code/artifact/${id}`, { headers: { "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" } }),
      shellRes,
      new URL(`https://claude.ai/code/artifact/${id}`),
    );
    const shell = await shellDone;
    assert.equal(shell.status, 200);
    assert.match(shell.text, new RegExp(`data-frame-uuid="${id}"`));
    assert.match(shell.text, new RegExp(`data-frame-uchost="${host}"`));
    assert.match(shell.text, /data-embedded/);
  } finally {
    frameAssets.close();
  }
});

test("MCP JSON-RPC handles initialize, tools/list, tools/call, and rejects traversal/ambiguous slugs", async () => {
  const root = makeTempDir();
  const svc = createArtifactService({ artifactRoot: path.join(root, "artifacts") });

  const rpc = async (payload) => {
    const { res, done } = mockRes();
    await svc.handleMcp(mockReq("POST", "/api/artifacts/mcp", { body: payload }), res);
    return done;
  };

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, "claude-artifacts");

  const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.ok(listed.json.result.tools.some((t) => t.name === "create_from_type"));

  const created = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "create_from_type", arguments: { type_slug: "slides", title: "Q4 Deck" } },
  });
  const createdData = JSON.parse(created.json.result.content[0].text);
  assert.equal(createdData.type, "slides");

  const pub = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "publish_version",
      arguments: { slug: createdData.slug, files: [{ path: "project/deck.json", content: '{"slides":[]}' }] },
    },
  });
  assert.equal(pub.json.result.isError, undefined);

  const read = await rpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "read_file", arguments: { slug: createdData.slug, path: "project/deck.json" } },
  });
  assert.equal(read.json.result.content[0].text, '{"slides":[]}');

  const badSlug = await rpc({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "delete_artifact", arguments: { slug: "../outside" } },
  });
  assert.equal(badSlug.json.result.isError, true);
  assert.match(badSlug.json.result.content[0].text, /artifact not found/);
});

test("Design System lifecycle: create, instances, org/user defaults, pins, viewer, copy-from-ds, and MCP tools", async () => {
  const root = makeTempDir();
  const svc = createArtifactService({
    artifactRoot: path.join(root, "artifacts"),
    localAccount: { uuid: "11111111-2222-4333-8444-555555555555", name: "Tester", email: "tester@local" },
  });
  const DS_SLUG = "23336be2-ea67-47fa-abc1-ead8c645a326";

  const callApi = async (method, urlPath, body = null) => {
    const { res, done } = mockRes();
    const req = mockReq(method, urlPath, { body });
    const handled = svc.handleFrameApi(method, new URL(urlPath, "https://claude.ai"), req, res);
    assert.equal(handled, true);
    return done;
  };

  // 通过官方 Design System slug 新建两个设计系统
  const created1 = await callApi("POST", `/api/frame/types/${DS_SLUG}/create?org=local`, { title: "Brand Alpha" });
  assert.equal(created1.status, 200);
  assert.equal(created1.json.type_slug, DS_SLUG);
  const ds1 = created1.json.id;

  const created2 = await callApi("POST", "/api/frame/types/design-system/create?org=local", { title: "Brand Beta" });
  assert.equal(created2.status, 200);
  assert.equal(created2.json.type_slug, DS_SLUG);
  const ds2 = created2.json.id;

  svc.artifacts.publishVersion(ds1, [
    { path: "project/tokens.json", content: JSON.stringify({ colors: { primary: "#b4472e", bg: "#faf9f5" } }) },
    { path: "project/tokens.css", content: ":root { --primary: #b4472e; }" },
  ]);

  // 设 ds1 为组织默认：应落盘到 _type_defaults.json，且不影响 listArtifacts 数量
  const setOrg = await callApi("PUT", `/api/frame/types/${DS_SLUG}/default/org?org=local`, { artifact_slug: ds1 });
  assert.equal(setOrg.status, 200);
  assert.equal(setOrg.json.default, ds1);
  assert.equal(svc.artifacts.listArtifacts().length, 2);

  // /api/frame/types/defaults 返回符合前端 c81a56751 解析器的结构
  const defaultsRes = await callApi("GET", "/api/frame/types/defaults?org=local");
  assert.equal(defaultsRes.status, 200);
  assert.equal(defaultsRes.json.can_set, true);
  assert.equal(defaultsRes.json.defaults.length, 1);
  assert.equal(defaultsRes.json.defaults[0].type.slug, DS_SLUG);
  assert.equal(defaultsRes.json.defaults[0].artifact.slug, ds1);
  assert.equal(defaultsRes.json.defaults[0].artifact.tagged_id, `cart_${ds1}`);
  assert.equal(defaultsRes.json.pins.length, 1);

  // /api/frame/types/<ds>/instances 默认项排在首位且带完整状态
  const inst1 = await callApi("GET", `/api/frame/types/${DS_SLUG}/instances?org=local`);
  assert.equal(inst1.status, 200);
  assert.equal(inst1.json.instances.length, 2);
  assert.equal(inst1.json.default, ds1);
  assert.equal(inst1.json.org_default, ds1);
  assert.equal(inst1.json.instances[0].slug, ds1);
  assert.equal(inst1.json.instances[0].is_default, true);
  assert.equal(inst1.json.instances[0].is_org_default, true);

  // 用户单独选 ds2 为个人默认，优先级高于组织默认
  const setUser = await callApi("PUT", `/api/frame/types/${DS_SLUG}/default/user?org=local`, { artifact_slug: ds2 });
  assert.equal(setUser.status, 200);
  const inst2 = await callApi("GET", `/api/frame/types/${DS_SLUG}/instances?org=local`);
  assert.equal(inst2.json.default, ds2);
  assert.equal(inst2.json.instances[0].slug, ds2);
  assert.equal(inst2.json.instances[0].is_user_default, true);

  // 用户显式选择 "none" 关闭组织默认：MCP list_design_systems 应返回 note 且无默认项
  await callApi("PUT", `/api/frame/types/${DS_SLUG}/default/user?org=local`, { artifact_slug: "none" });
  const rpc = async (payload) => {
    const { res, done } = mockRes();
    await svc.handleMcp(mockReq("POST", "/api/artifacts/mcp", { body: payload }), res);
    return done;
  };
  const listedNone = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "list_design_systems", arguments: {} } });
  const listedNoneBody = JSON.parse(listedNone.json.result.content[0].text);
  assert.equal(listedNoneBody.artifacts.length, 2);
  assert.equal(listedNoneBody.artifacts.some((a) => a.default), false);
  assert.match(listedNoneBody.note, /no default for this type/);

  // 清除用户偏好后恢复组织默认 ds1
  await callApi("DELETE", `/api/frame/types/${DS_SLUG}/default/user?org=local`);
  const listedOrg = await rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_artifacts", arguments: { type: "Design System" } } });
  const listedOrgBody = JSON.parse(listedOrg.json.result.content[0].text);
  assert.equal(listedOrgBody.artifacts[0].slug, ds1);
  assert.equal(listedOrgBody.artifacts[0].default, "org");

  // publish_version 支持从 Design System 复制文件到 Design 画板
  const designCreated = svc.artifacts.createArtifact("design", "Hero With Brand");
  const copiedPub = svc.artifacts.publishVersion(designCreated.id, [
    { path: "project/ds/alpha/tokens.json", from_slug: ds1, from_path: "project/tokens.json" },
  ]);
  assert.equal(copiedPub.files, 1);
  const readCopied = await rpc({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "read_file", arguments: { slug: designCreated.id, path: "project/ds/alpha/tokens.json" } },
  });
  assert.match(readCopied.json.result.content[0].text, /#b4472e/);

  // GET /api/frame/artifacts?ids=cart_<ds1>&rel=all 支持按 ids 精确查回
  const byIds = await callApi("GET", `/api/frame/artifacts?ids=cart_${ds1}&rel=all`);
  assert.equal(byIds.status, 200);
  assert.deepEqual(byIds.json.artifacts.map((a) => a.id), [ds1]);

  // Design System 查看器与 raw 预览在没有 app.asar 专属 bundle 时仍可正常渲染色板
  const host = `${ds1}.claudeusercontent.com`;
  const askHost = async (pathname) => {
    const { res, done } = mockRes();
    svc.handleFrameHost(mockReq("GET", pathname), res, new URL(`https://${host}${pathname}`), host);
    return done;
  };
  const viewer = await askHost("/_f/local-design_system/index.html");
  assert.equal(viewer.status, 200);
  assert.match(viewer.text, /Brand Alpha/);
  assert.match(viewer.text, /#b4472e/);
  const filesManifest = await askHost("/_f/local-design_system/_files.json");
  assert.equal(filesManifest.status, 200);
  assert.ok(filesManifest.json.files["project/tokens.json"]);

  // 取消置顶 ds1 时同步清除组织默认并返回 default_cleared: true
  const unpin = await callApi("DELETE", `/api/frame/types/${DS_SLUG}/pins/${ds1}?org=local`);
  assert.equal(unpin.status, 200);
  assert.equal(unpin.json.pin_removed, true);
  assert.equal(unpin.json.default_cleared, true);

  // 删除作品时自动清理残留默认项
  await callApi("PUT", `/api/frame/types/${DS_SLUG}/default/org?org=local`, { artifact_slug: ds2 });
  assert.equal(svc.artifacts.deleteArtifact(ds2), true);
  const afterDelete = await callApi("GET", "/api/frame/types/defaults?org=local");
  assert.deepEqual(afterDelete.json.defaults, []);
});
