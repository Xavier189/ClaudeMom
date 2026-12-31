import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, test } from "node:test";
import { buildZip, createArtifactService, extractViewerArtifactId, frameShortId, resolveId } from "./artifacts.mjs";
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

test("publishVersion enforces version and request-body limits before committing state", async () => {
  const root = makeTempDir();
  const svc = createArtifactService({ artifactRoot: path.join(root, "artifacts") });
  const { id } = svc.artifacts.createArtifact("docs", "Quota test");

  for (let i = 0; i < 255; i += 1) svc.artifacts.publishVersion(id, []);
  assert.throws(() => svc.artifacts.publishVersion(id, []), /version limit/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "artifacts", id, "artifact.json"), "utf8")).versions.length, 256);

  const { res, done } = mockRes();
  const request = mockReq("POST", "/api/frame/telemetry", { body: Buffer.alloc(32 * 1024 * 1024 + 1) });
  assert.equal(svc.handleFrameApi("POST", new URL("https://claude.ai/api/frame/telemetry"), request, res), true);
  const result = await done;
  assert.equal(result.status, 413);
  assert.match(result.text, /request body too large/);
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

    // frameDocument 在没有录制 frame-runtime/ 目录时也能直接装配完整文档，且 ver 与最新版本 v2 对齐
    const doc = svc.artifacts.frameDocument(id);
    assert.equal(doc.kind, "authed");
    assert.equal(doc.ver, "v2");
    assert.equal(doc.contract, "0.2.47");
    assert.equal(doc.type.slug, "bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
    assert.equal(doc.type.current, "local-design");
    assert.equal(doc.readback.contract, "0.2.47");
    assert.equal(doc.readback.type.current, "local-design");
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

  // /api/frame/types/<ds>/instances 默认项排在首位且符合官方 default 对象与行级 default 协议
  const inst1 = await callApi("GET", `/api/frame/types/${DS_SLUG}/instances?org=local`);
  assert.equal(inst1.status, 200);
  assert.equal(inst1.json.instances.length, 2);
  assert.equal(inst1.json.default.effective, ds1);
  assert.equal(inst1.json.default.scope, "org");
  assert.equal(inst1.json.default.org, ds1);
  assert.equal(inst1.json.default.user, null);
  assert.equal(inst1.json.default.user_none, false);
  assert.equal(inst1.json.org_default, ds1);
  assert.equal(inst1.json.instances[0].slug, ds1);
  assert.equal(inst1.json.instances[0].default, "org");
  assert.equal(inst1.json.instances[0].pinned, true);
  assert.equal(inst1.json.instances[0].is_default, true);
  assert.equal(inst1.json.instances[0].is_org_default, true);

  // 用户单独选 ds2 为个人默认，优先级高于组织默认
  const setUser = await callApi("PUT", `/api/frame/types/${DS_SLUG}/default/user?org=local`, { artifact_slug: ds2 });
  assert.equal(setUser.status, 200);
  const inst2 = await callApi("GET", `/api/frame/types/${DS_SLUG}/instances?org=local`);
  assert.equal(inst2.json.default.effective, ds2);
  assert.equal(inst2.json.default.scope, "user");
  assert.equal(inst2.json.instances[0].slug, ds2);
  assert.equal(inst2.json.instances[0].default, "user");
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

test("MCP aligns with Claude Code 2.1.345 native protocol: describe_type, create_from_type(slug), publish_files disk/data-uri/dict/mode, batch read_file", async () => {
  const root = makeTempDir();
  const mockFrameAssets = {
    listTypeFiles(typeName) {
      if (typeName === "design") {
        return [
          { path: "SKILL.md" },
          { path: "artifact-type/reference/format.md" },
          { path: "artifact-type/reference/tokens.md" },
        ];
      }
      return [];
    },
    readTypeFile(typeName, relPath) {
      if (typeName === "design" && relPath === "SKILL.md") {
        return { body: Buffer.from("# Design Skill\nWrite project/canvas.json and artboards.", "utf8") };
      }
      if (typeName === "design" && relPath === "artifact-type/reference/format.md") {
        return { body: Buffer.from("# Canvas Format\nBoard coordinates & schema.", "utf8") };
      }
      return null;
    },
  };
  const svc = createArtifactService({
    artifactRoot: path.join(root, "artifacts"),
    frameAssets: mockFrameAssets,
  });

  const rpc = async (payload) => {
    const { res, done } = mockRes();
    await svc.handleMcp(mockReq("POST", "/api/artifacts/mcp", { body: payload }), res);
    return done;
  };

  // tools/list 暴露 describe_type 与 publish_files
  const toolsRes = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const toolNames = toolsRes.json.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("describe_type"));
  assert.ok(toolNames.includes("publish_files"));

  // list_types 支持 query 过滤
  const filteredTypes = await rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "list_types", arguments: { query: "Design System" } },
  });
  const typesList = JSON.parse(filteredTypes.json.result.content[0].text);
  assert.equal(typesList.length, 1);
  assert.equal(typesList[0].name, "design_system");

  // create_from_type 接受官方 UUID slug，返回 url/version/owned/content.index/instructions/files
  const DESIGN_SLUG = "bcd2878f-a88d-4094-a616-8e39d8a5fd8a";
  const created = await rpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "create_from_type", arguments: { slug: DESIGN_SLUG, title: "Mock Workbench" } },
  });
  assert.equal(created.json.result.isError, undefined);
  const createdBody = JSON.parse(created.json.result.content[0].text);
  assert.equal(createdBody.type, "design");
  assert.equal(createdBody.type_slug, DESIGN_SLUG);
  assert.equal(createdBody.version, "v1");
  assert.equal(createdBody.owned, true);
  assert.equal(createdBody.url, `https://claude.ai/code/artifact/${createdBody.slug}`);
  assert.equal(createdBody.content.index, "project/canvas.json");
  assert.match(createdBody.instructions, /Design Skill/);
  assert.ok(createdBody.files.includes("artifact-type/reference/format.md"));

  // describe_type 无 file 返回 SKILL.md，带 file 返回对应参考文档，拒绝越权路径
  const descDefault = await rpc({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "describe_type", arguments: { slug: DESIGN_SLUG } },
  });
  const descDefaultBody = JSON.parse(descDefault.json.result.content[0].text);
  assert.match(descDefaultBody.instructions, /Design Skill/);

  const descRef = await rpc({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "describe_type", arguments: { slug: DESIGN_SLUG, file: "artifact-type/reference/format.md" } },
  });
  const descRefBody = JSON.parse(descRef.json.result.content[0].text);
  assert.match(descRefBody.content, /Canvas Format/);
  assert.equal(descRefBody.truncated, false);

  const descTraversal = await rpc({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "describe_type", arguments: { slug: DESIGN_SLUG, file: "../../etc/passwd" } },
  });
  assert.equal(descTraversal.json.result.isError, true);

  // publish_files 支持本机磁盘路径 { as, path }、data URI，以及拒绝越权 as 路径
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const canvasFile = path.join(workDir, "canvas.json");
  const boardFile = path.join(workDir, "Artboard-1.dc.html");
  fs.writeFileSync(canvasFile, JSON.stringify({ order: ["Artboard-1"], boards: { "Artboard-1": { file: "project/Artboard-1.dc.html" } } }));
  fs.writeFileSync(boardFile, "line1\nline2\nline3\nline4\n");

  const pub1 = await rpc({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: {
        slug: createdBody.slug,
        mode: "patch",
        files: [
          { as: "project/canvas.json", path: canvasFile },
          { as: "project/Artboard-1.dc.html", path: boardFile },
          { as: "project/icon.txt", uri: "data:text/plain;base64,SGVsbG8=" },
          { as: "../escape.txt", path: canvasFile },
        ],
      },
    },
  });
  assert.equal(pub1.json.result.isError, undefined);
  const pub1Body = JSON.parse(pub1.json.result.content[0].text);
  assert.equal(pub1Body.version, "v2");
  assert.equal(pub1Body.files, 3);
  assert.equal(pub1Body.owned, true);

  // 缺失磁盘路径应报错而不是静默忽略
  const pubMissing = await rpc({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: {
        slug: createdBody.slug,
        files: [{ as: "project/missing.html", path: path.join(workDir, "does-not-exist.html") }],
      },
    },
  });
  assert.equal(pubMissing.json.result.isError, true);
  assert.match(pubMissing.json.result.content[0].text, /not readable/);

  // read_file 支持批量 paths 与单文件 1-based offset/limit
  const batchRead = await rpc({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "read_file",
      arguments: { slug: createdBody.slug, paths: ["project/Artboard-1.dc.html", "project/icon.txt"] },
    },
  });
  const batchData = JSON.parse(batchRead.json.result.content[0].text);
  assert.equal(batchData.files["project/Artboard-1.dc.html"], "line1\nline2\nline3\nline4\n");
  assert.equal(batchData.files["project/icon.txt"], "Hello");

  const slicedBoard = await rpc({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "read_file", arguments: { slug: createdBody.slug, path: "project/Artboard-1.dc.html", offset: 2, limit: 2 } },
  });
  assert.equal(slicedBoard.json.result.content[0].text, "line2\nline3");

  // publish_files 支持字典形式及 null 删除 + mode: "replace"
  const pubDict = await rpc({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: {
        slug: createdBody.slug,
        files: { "project/icon.txt": null, "project/note.txt": "updated" },
      },
    },
  });
  assert.equal(pubDict.json.result.isError, undefined);
  const afterDict = await rpc({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "get_artifact", arguments: { slug: createdBody.slug } },
  });
  const afterDictBody = JSON.parse(afterDict.json.result.content[0].text);
  assert.equal(afterDictBody.owned, true);
  assert.equal(afterDictBody.read, "owner");
  const afterDictFiles = afterDictBody.versions[afterDictBody.versions.length - 1].files.map((e) => e[0]);
  assert.ok(afterDictFiles.includes("project/canvas.json"));
  assert.ok(afterDictFiles.includes("project/note.txt"));
  assert.ok(!afterDictFiles.includes("project/icon.txt"));

  const pubReplace = await rpc({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: {
        slug: createdBody.slug,
        mode: "replace",
        files: [{ as: "project/canvas.json", path: canvasFile }],
      },
    },
  });
  assert.equal(pubReplace.json.result.isError, undefined);
  const afterReplace = await rpc({
    jsonrpc: "2.0",
    id: 14,
    method: "tools/call",
    params: { name: "list_files", arguments: { slug: createdBody.slug } },
  });
  assert.deepEqual(
    JSON.parse(afterReplace.json.result.content[0].text).map((f) => f.path),
    ["project/canvas.json"],
  );

  // 省略 slug 时 publish_files 自动新建作品
  const autoCreated = await rpc({
    jsonrpc: "2.0",
    id: 15,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: { title: "Auto Created", files: [{ as: "project/index.html", content: "<h1>Hi</h1>" }] },
    },
  });
  assert.equal(autoCreated.json.result.isError, undefined);
  const autoBody = JSON.parse(autoCreated.json.result.content[0].text);
  assert.ok(autoBody.slug);
  assert.equal(autoBody.title, "Auto Created");

  // MCP ping 必须返回 200 JSON-RPC { result: {} }（不能返回 202 空体）
  const pingRes = await rpc({ jsonrpc: "2.0", id: 16, method: "ping" });
  assert.equal(pingRes.status, 200);
  assert.deepEqual(pingRes.json, { jsonrpc: "2.0", id: 16, result: {} });

  // serveFrameContent 正确 URL 解码包含空格与中文的文件名
  const encodedPub = await rpc({
    jsonrpc: "2.0",
    id: 17,
    method: "tools/call",
    params: {
      name: "publish_files",
      arguments: {
        slug: autoBody.slug,
        files: [{ as: "project/设计 稿.html", content: "<h1>中文空格</h1>" }],
      },
    },
  });
  assert.equal(encodedPub.json.result.isError, undefined);
  const { res: frameRes, done: frameDone } = mockRes();
  const served = svc.handleFrameHost(
    mockReq("GET", `/_f/v1/${encodeURI("project/设计 稿.html")}`),
    frameRes,
    new URL(`https://${autoBody.slug}.claudeusercontent.com/_f/v1/${encodeURI("project/设计 稿.html")}`),
    `${autoBody.slug}.claudeusercontent.com`,
  );
  assert.equal(served, true);
  const frameResult = await frameDone;
  assert.equal(frameResult.status, 200);
  assert.equal(frameResult.text, "<h1>中文空格</h1>");
});

test("frameDocument mints assetToken + capability tokens, injects __FRAME_PREAMBLE + kernel on viewer HTML only, and supports Claude Code 2.1.355 deploy/upload/db/blob/self/comments/base58/type-read APIs", async () => {
  const root = makeTempDir();
  const mockFrameAssets = {
    readRuntimeManifest() {
      return {
        contentType: "application/json",
        body: Buffer.from(JSON.stringify({
          contract: "0.2.47",
          kernel: "kernel.mock.js",
        })),
      };
    },
    readRuntime(rel) {
      if (rel === "_runtime/kernel.mock.js") {
        return { contentType: "application/javascript", body: Buffer.from("window.__MOCK_KERNEL__=1;") };
      }
      return null;
    },
    readTypeManifest(typeName) {
      if (typeName === "design") {
        return {
          contract: "0.2.47",
          capabilities: {
            artifact: {},
            db: { rules: [{ path: "", write: "owner" }] },
            comments: { composer_only: true },
            room: {},
            downloads: {},
            user: { scopes: ["profile"] },
          },
        };
      }
      return null;
    },
    listTypeFiles(typeName) {
      if (typeName === "design") {
        return [
          { path: "index.html", size: 42, contentType: "text/html; charset=utf-8" },
          { path: "SKILL.md", size: 15, contentType: "text/markdown; charset=utf-8" },
        ];
      }
      return [];
    },
    readTypeFile(typeName, rel) {
      if (typeName === "design" && rel === "index.html") {
        return { contentType: "text/html; charset=utf-8", body: Buffer.from("<!doctype html><html><head><title>Design</title></head><body><div id='app'></div></body></html>") };
      }
      if (typeName === "design" && rel === "SKILL.md") {
        return { contentType: "text/markdown; charset=utf-8", body: Buffer.from("# Design Guide\n") };
      }
      return null;
    },
    readLatestContract() {
      return { contract: { version: "0.2.47", capabilities: ["artifact", "assets", "db", "comments", "user"] }, version: "0.2.47" };
    },
  };

  const svc = createArtifactService({
    artifactRoot: root,
    origin: "https://claude.ai",
    frameAssets: mockFrameAssets,
    localAccount: { uuid: "11111111-1111-4111-8111-111111111111", email: "local@claude.local", displayName: "Local" },
    localOrg: { uuid: "22222222-2222-4222-8222-222222222222" },
    log: () => {},
  });

  const callApi = async (method, urlPath, body, headers = {}) => {
    const { res, done } = mockRes();
    const handled = svc.handleFrameApi(method, new URL(`https://claude.ai${urlPath}`), mockReq(method, urlPath, { body, headers }), res);
    assert.equal(handled, true, `${method} ${urlPath} should be handled`);
    return done;
  };
  const askHost = async (host, pathname, method = "GET", body, headers = {}) => {
    const { res, done } = mockRes();
    svc.handleFrameHost(mockReq(method, pathname, { body, headers }), res, new URL(`https://${host}${pathname}`), host);
    return done;
  };

  // 1) create_options + types + type detail + type file + contract/latest (flat capabilities + nested contract)
  const contractRes = await callApi("GET", "/api/frame/contract/latest");
  assert.equal(contractRes.status, 200);
  assert.equal(contractRes.json.version, "0.2.47");
  assert.ok(Array.isArray(contractRes.json.capabilities) && contractRes.json.capabilities.includes("assets"));
  assert.equal(contractRes.json.contract.version, "0.2.47");
  const opts = await callApi("GET", "/api/frame/create_options");
  assert.equal(opts.status, 200);
  assert.ok(opts.json.menu.items.some((i) => i.title === "Design" && i.on_open?.create_artifact?.type));
  const typeDetail = await callApi("GET", "/api/frame/types/bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
  assert.equal(typeDetail.status, 200);
  assert.deepEqual(typeDetail.json.listings, [{ scope: "anthropic", tier: "core" }]);
  assert.equal(typeDetail.json.release.version, "local-design");
  assert.match(typeDetail.json.instructions, /Design Guide/);
  const typeSkill = await callApi("GET", "/api/frame/types/bcd2878f-a88d-4094-a616-8e39d8a5fd8a/files/SKILL.md");
  assert.equal(typeSkill.status, 200);
  assert.equal(typeSkill.json.path, "SKILL.md");
  assert.match(typeSkill.json.text, /Design Guide/);
  assert.equal(typeSkill.json.truncated, false);

  // 1b) GET /api/frame/types carries anthropic/core listings & supports ?scopes= and ?q=
  const typesFiltered = await callApi("GET", "/api/frame/types?scopes=anthropic&q=design");
  assert.equal(typesFiltered.status, 200);
  assert.ok(typesFiltered.json.types.length >= 2);
  assert.ok(typesFiltered.json.types.every((t) => t.listings?.[0]?.scope === "anthropic" && t.listings?.[0]?.tier === "core"));

  // 1c) POST /api/frame/types/:slug/create returns full typeLock + manifest + idempotency replay
  const createdDesign = await callApi("POST", "/api/frame/types/bcd2878f-a88d-4094-a616-8e39d8a5fd8a/create?idempotency_key=idem-1", {
    target_type_version: null,
    title: "Created From Code",
    session_id: "sess-design-1",
  });
  assert.equal(createdDesign.status, 200);
  assert.equal(createdDesign.json.version, "v1");
  assert.equal(createdDesign.json.contract, "0.2.47");
  assert.equal(createdDesign.json.type.slug, "bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
  assert.equal(createdDesign.json.type.current, "local-design");
  assert.equal(createdDesign.json.type.latest, "local-design");
  assert.ok(createdDesign.json.manifest["SKILL.md"]?.src?.slug);
  const replayedDesign = await callApi("POST", "/api/frame/types/bcd2878f-a88d-4094-a616-8e39d8a5fd8a/create?idempotency_key=idem-1", {
    target_type_version: null,
    title: "Created From Code",
  });
  assert.equal(replayedDesign.status, 200);
  assert.equal(replayedDesign.json.slug, createdDesign.json.slug);
  assert.equal(replayedDesign.json.replayed, true);

  // GET /api/frame/read/:id on typed artifact includes contract, capabilities, and typeLock (`type.current`)
  const typedReadBack = await callApi("GET", `/api/frame/read/${createdDesign.json.slug}`);
  assert.equal(typedReadBack.status, 200);
  assert.equal(typedReadBack.json.contract, "0.2.47");
  assert.equal(typedReadBack.json.typeInstance, true);
  assert.equal(typedReadBack.json.type.slug, "bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
  assert.equal(typedReadBack.json.type.current, "local-design");

  // Blank Design artifact: Claude Code (`?__frame_t=`) sees NO phantom project/ files (prevents first-publish unread conflict),
  // while browser viewer (cookie auth, no query token) still receives deterministic blank canvas fallback.
  const blankCodeFiles = await askHost(`${createdDesign.json.slug}.frame.claudeusercontent.com`, "/_f/v1/_files.json?__frame_t=tok123");
  assert.equal(blankCodeFiles.status, 200);
  assert.equal(blankCodeFiles.json.files["project/canvas.json"], undefined);
  const blankBrowser1 = await askHost(`${createdDesign.json.slug}.claudeusercontent.com`, "/_f/v1/_files.json");
  const blankBrowser2 = await askHost(`${createdDesign.json.slug}.claudeusercontent.com`, "/_f/v1/_files.json");
  assert.equal(blankBrowser1.status, 200);
  assert.ok(blankBrowser1.json.files["project/canvas.json"]);
  assert.equal(
    blankBrowser1.json.files["project/canvas.json"].sha256,
    blankBrowser2.json.files["project/canvas.json"].sha256,
    "blankCanvas sha256 must be deterministic across reads",
  );

  // Publish JSON + binary PNG (implicit base64 without encoding field) to typed artifact
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const typedDeploy = await callApi("POST", "/api/frame/deploy/direct", {
    slug: createdDesign.json.slug,
    mode: "patch",
    manifest: {
      "project/canvas.json": { content: '{"v":3}', contentType: "application/json" },
      "project/logo.png": { content: pngBytes.toString("base64"), contentType: "image/png" },
    },
  });
  assert.equal(typedDeploy.status, 200);
  assert.equal(typedDeploy.json.version, "v2");
  assert.equal(typedDeploy.json.typeInstance, true);
  assert.equal(typedDeploy.json.seq, 2);
  const typedFiles = await askHost(`${createdDesign.json.slug}.frame.claudeusercontent.com`, "/_f/v2/_files.json");
  assert.equal(typedFiles.status, 200);
  assert.equal(typedFiles.json.ver, "v2");
  assert.equal(typedFiles.json.files["project/logo.png"].size, pngBytes.length);
  assert.equal(typedFiles.json.files["project/logo.png"].contentType, "image/png");
  const typedSrcCanvas = await askHost(`${createdDesign.json.slug}.frame.claudeusercontent.com`, "/_f/v2/_src/project/canvas.json");
  assert.equal(typedSrcCanvas.status, 200);
  assert.equal(typedSrcCanvas.text, '{"v":3}');

  // 2) Built-in type slug readable via GET /api/frame/:typeSlug & frame host (for Claude Code `read` on type_url)
  const typeDoc = await callApi("GET", "/api/frame/bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
  assert.equal(typeDoc.status, 200);
  assert.equal(typeDoc.json.id, "bcd2878f-a88d-4094-a616-8e39d8a5fd8a");
  assert.ok(typeDoc.json.assetToken);
  const typeHostSkill = await askHost("bcd2878f-a88d-4094-a616-8e39d8a5fd8a.frame.claudeusercontent.com", `/_f/${typeDoc.json.ver}/SKILL.md`);
  assert.equal(typeHostSkill.status, 200);
  assert.match(typeHostSkill.text, /Design Guide/);

  // 3) Design artifact: frameDocument carries assetToken + capability tokens; index.html gets __FRAME_PREAMBLE + kernel; project/*.dc.html stays raw
  const { id: designId } = svc.artifacts.createArtifact("design", "Landing Page");
  const docRes = await callApi("GET", `/api/frame/${designId}`);
  assert.equal(docRes.status, 200);
  assert.match(docRes.json.assetToken, /^[a-z0-9_-]{24}\.22222222-2222-4222-8222-222222222222\.11111111-1111-4111-8111-111111111111\.\d+$/i);
  assert.ok(docRes.json.capabilities.artifact?.token);
  assert.ok(docRes.json.capabilities.db?.token);
  assert.equal(docRes.json.capabilities.db?.config?.stream, false);
  assert.equal(docRes.json.capabilities.comments?.config?.composer_only, true);
  assert.equal(docRes.json.capabilities.comments?.policy, "none");
  assert.equal(docRes.json.capabilities.comments?.token, undefined);

  const designHost = `${designId}.claudeusercontent.com`;
  const designHtml = await askHost(designHost, `/_f/${docRes.json.ver}/index.html`);
  assert.equal(designHtml.status, 200);
  assert.match(designHtml.text, /window\.__FRAME_PREAMBLE=/);
  assert.match(designHtml.text, /window\.__MOCK_KERNEL__=1/);
  const boardHtml = await askHost(designHost, `/_f/${docRes.json.ver}/project/Artboard-1.dc.html`);
  assert.equal(boardHtml.status, 200);
  assert.doesNotMatch(boardHtml.text, /__FRAME_PREAMBLE/);

  // _files.json carries top-level `ver` and bare contentType without `; charset=utf-8`
  const manifestRes = await askHost(designHost, `/_f/${docRes.json.ver}/_files.json`);
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.json.ver, docRes.json.ver);
  assert.equal(manifestRes.json.files["index.html"].contentType, "text/html");

  // /_t sets __Host-frame-asset-<ver> cookie on GET and 204 on POST renew
  const tokenGet = await askHost(designHost, `/_t?v=${docRes.json.ver}&__frame_t=tok123`, "GET");
  assert.equal(tokenGet.status, 302);
  assert.match(String(tokenGet.headers["set-cookie"]), /__Host-frame-asset-/);
  const tokenPost = await askHost(designHost, `/_t?v=${docRes.json.ver}`, "POST", "__frame_t=tok456&__frame_renew=1", { origin: "https://claude.ai" });
  assert.equal(tokenPost.status, 204);

  // 4) Base58 short ID resolution (Claude Code 2.1.355 `/artifact/<base58>`)
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const encodeBase58Uuid = (uuid) => {
    let n = BigInt("0x" + uuid.replace(/-/g, ""));
    let out = "";
    while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
    return out.padStart(22, "1");
  };
  const b58 = encodeBase58Uuid(designId);
  assert.equal(resolveId([designId], b58), designId);

  // 5) deploy/prepare + upload + deploy/direct (manifest inline + staged sha256) + read/:id + standalone HTML rendering
  const prep = await callApi("POST", "/api/frame/deploy/prepare", { title: "Code App" });
  assert.equal(prep.status, 200);
  const appId = prep.json.slug;
  const staged = await callApi("POST", "/api/frame/upload", {
    slug: appId,
    files: [{ content: "body{background:#111}", encoding: "utf8" }],
  });
  assert.equal(staged.status, 200);
  const cssSha = staged.json.files[0].sha256;
  const deployed = await callApi("POST", "/api/frame/deploy/direct", {
    slug: appId,
    title: "Code App v2",
    manifest: {
      "index.html": { content: "<!doctype html><html><body><h1>From Code</h1></body></html>", contentType: "text/html" },
      "theme.css": { sha256: cssSha, contentType: "text/css" },
    },
  });
  assert.equal(deployed.status, 200);
  const readBack = await callApi("GET", `/api/frame/read/${appId}`);
  assert.equal(readBack.status, 200);
  assert.equal(readBack.json.typeInstance, false);
  assert.equal(readBack.json.contract, "0.2.47");
  assert.equal(readBack.json.type, null);
  assert.match(readBack.json.content, /From Code/);
  const appSrcHtml = await askHost(`${appId}.frame.claudeusercontent.com`, `/_f/${deployed.json.ver}/_src/index.html`);
  assert.equal(appSrcHtml.status, 200);
  assert.doesNotMatch(appSrcHtml.text, /__FRAME_PREAMBLE/);
  assert.match(appSrcHtml.text, /From Code/);
  const appCss = await askHost(`${appId}.frame.claudeusercontent.com`, `/_f/${deployed.json.ver}/theme.css`);
  assert.equal(appCss.status, 200);
  assert.equal(appCss.text, "body{background:#111}");

  // 6) self/:id patch save + db/call + db/agent + blob upload/agent-upload/list/delete + comments + by-session + mcp/servers
  const selfRes = await callApi("POST", `/api/frame/self/${designId}`, {
    baseVersion: docRes.json.ver,
    mode: "patch",
    manifest: { "project/canvas.json": JSON.stringify({ title: "Saved By Canvas" }) },
  });
  assert.equal(selfRes.status, 200);
  assert.equal(selfRes.json.ok, true);
  assert.ok(selfRes.json.manifest["project/canvas.json"]);

  const dbSet = await callApi("POST", `/api/frame/db/${designId}/call`, { verb: "set", path: "items/a", data: { score: 42 } });
  assert.equal(dbSet.status, 200);
  const dbAgentGet = await callApi("POST", "/api/frame/db/agent", { slug: designId, verb: "get", args: { path: "items/a" } });
  assert.equal(dbAgentGet.status, 200);
  assert.equal(dbAgentGet.json.exists, true);
  assert.equal(dbAgentGet.json.data.score, 42);

  const blobUp = await callApi("POST", `/api/frame/blob/${designId}/agent-upload`, "fake-png-bytes", { "content-type": "image/png" });
  assert.equal(blobUp.status, 200);
  assert.ok(blobUp.json.opaque_id);
  const blobServed = await askHost(designHost, `/_blob/${blobUp.json.opaque_id}`);
  assert.equal(blobServed.status, 200);
  assert.equal(blobServed.text, "fake-png-bytes");
  const blobList = await callApi("POST", `/api/frame/blob/${designId}/agent-list`, {});
  assert.equal(blobList.json.assets.length, 1);
  assert.equal(blobList.json.assets[0].opaque_id, blobUp.json.opaque_id);
  assert.equal(blobList.json.usage.files, 1);
  const blobDel = await callApi("POST", `/api/frame/blob/${designId}/${blobUp.json.opaque_id}/agent-delete`, {});
  assert.equal(blobDel.json.deleted, true);

  const commentPost = await callApi("POST", `/api/frame/comments/${designId}`, { body: "Looks great" });
  assert.equal(commentPost.status, 200);
  const commentGet = await callApi("GET", `/api/frame/comments/${designId}`);
  assert.equal(commentGet.json.comments.length, 1);
  assert.equal(commentGet.json.comments[0].body, "Looks great");

  const bySession = await callApi("POST", "/api/frame/artifacts/by-session", { limit: 10 });
  assert.equal(bySession.status, 200);
  assert.ok(Array.isArray(bySession.json.artifacts));
  const mcpServers = await callApi("GET", "/api/frame/mcp/servers");
  assert.equal(mcpServers.status, 200);
  assert.deepEqual(mcpServers.json, { consentMode: "server", servers: [] });
});

test("Artifacts #3941: viewer routing (vanity, trailing slash, typed routes, Base58), unpacked frame fallback, fallback shell, and ZIP/HTML/file downloads", async () => {
  const root = makeTempDir();
  const sampleUuid = "11111111-2222-4333-8444-555555555555";
  const shortHex = frameShortId(sampleUuid);
  // Encode sampleUuid to Base58 (same format Claude Code 2.1.355+ uses in /artifact/<base58>)
  const b58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let num = BigInt("0x" + sampleUuid.replace(/-/g, ""));
  let base58Id = "";
  while (num > 0n) {
    base58Id = b58Alphabet[Number(num % 58n)] + base58Id;
    num /= 58n;
  }

  // 1) extractViewerArtifactId covers UUID, trailing slash, vanity slug, hex short, Base58 short, and typed routes
  assert.equal(extractViewerArtifactId(`/code/artifact/${sampleUuid}`), sampleUuid);
  assert.equal(extractViewerArtifactId(`/code/artifact/${sampleUuid}/`), sampleUuid);
  assert.equal(extractViewerArtifactId(`/code/artifact/my-hero-${sampleUuid}`), sampleUuid);
  assert.equal(extractViewerArtifactId(`/code/frame/${sampleUuid}`), sampleUuid);
  assert.equal(extractViewerArtifactId(`/artifact/${shortHex}`), shortHex);
  assert.equal(extractViewerArtifactId(`/artifact/${base58Id}`), base58Id);
  assert.equal(extractViewerArtifactId(`/docs/${sampleUuid}`), null);
  assert.equal(extractViewerArtifactId(`/docs/${sampleUuid}`, { allowTypedRoutes: true }), sampleUuid);
  assert.equal(extractViewerArtifactId(`/slides/deck-${sampleUuid}/`, { allowTypedRoutes: true }), sampleUuid);
  assert.equal(extractViewerArtifactId("/docs/getting-started", { allowTypedRoutes: true }), null);
  assert.equal(extractViewerArtifactId("/code/artifact/not-an-id"), null);

  // 2) createFrameAssets falls back to unpacked resources/frame/ directory (and skips symlinks)
  const unpackedResDir = makeTempDir("claude-unpacked-frame-");
  fs.mkdirSync(path.join(unpackedResDir, "frame", "types", "design"), { recursive: true });
  fs.mkdirSync(path.join(unpackedResDir, "frame", "runtime", "contracts", "0.2.47"), { recursive: true });
  fs.writeFileSync(path.join(unpackedResDir, "frame", "types", "design.artifact.json"), JSON.stringify({ contract: "0.2.47", capabilities: { artifact: {} } }));
  fs.writeFileSync(path.join(unpackedResDir, "frame", "types", "design", "index.html"), "<html><body>Unpacked Design</body></html>");
  fs.writeFileSync(path.join(unpackedResDir, "frame", "runtime", "contracts", "0.2.47", "index.json"), JSON.stringify({ version: "0.2.47", capabilities: ["artifact"] }));
  const secretFile = path.join(unpackedResDir, "secret.txt");
  fs.writeFileSync(secretFile, "secret");
  try { fs.symlinkSync(secretFile, path.join(unpackedResDir, "frame", "types", "design", "leak.txt")); } catch {}
  const unpackedAssets = createFrameAssets(unpackedResDir);
  assert.ok(unpackedAssets, "createFrameAssets should load unpacked resources/frame/");
  assert.equal(unpackedAssets.readTypeFile("design", "index.html").body.toString("utf8"), "<html><body>Unpacked Design</body></html>");
  assert.equal(unpackedAssets.readTypeFile("design", "leak.txt"), null, "symlinks in unpacked frame dir must be skipped");
  unpackedAssets.close();

  // 3) No officialAssets/shell -> serveViewerShell returns 200 localFallbackViewerHtml instead of 503
  const svc = createArtifactService({
    artifactRoot: root,
    origin: "https://claude.ai",
    frameAssets: null,
    officialAssets: null,
    log: () => {},
  });
  const created = svc.artifacts.createArtifact("design", "Export Demo");
  svc.artifacts.publishVersion(created.id, [
    { path: "project/canvas.json", content: '{"v":3,"title":"Export Demo"}', content_type: "application/json" },
    { path: "project/index.html", content: "<!doctype html><h1>Hello Export</h1>", content_type: "text/html" },
  ]);

  assert.equal(svc.isViewerPath(`/code/artifact/${created.id}/`), true);
  assert.equal(svc.isViewerPath(`/docs/${created.id}`), true);
  assert.equal(svc.isViewerPath(`/docs/${sampleUuid}`), false, "unmatched typed route must not hijack normal pages");

  const doc = svc.artifacts.frameDocument(created.id);
  assert.ok(doc.capabilities.downloads, "typed frameDocument should include downloads capability");
  assert.equal(doc.download_url, `https://claude.ai/__claude_local/artifacts/${created.id}/download`);

  const fallbackViewer = mockRes();
  assert.equal(
    svc.serveViewerShell(mockReq("GET", `/code/artifact/hero-${created.id}/`), fallbackViewer.res, new URL(`https://claude.ai/code/artifact/hero-${created.id}/`)),
    true,
  );
  const viewerOut = await fallbackViewer.done;
  assert.equal(viewerOut.status, 200);
  assert.match(viewerOut.text, /下载全部文件 \(\.zip\)/);
  assert.match(viewerOut.text, /project\/canvas\.json/);

  // 4) Downloads: ZIP default, single file ?path=, ?format=html, traversal 400, missing 404, HEAD empty body
  const zipCall = mockRes();
  assert.equal(
    svc.handleLocalApi("GET", new URL(`https://claude.ai/__claude_local/artifacts/${created.id}/download`), mockReq("GET", `/__claude_local/artifacts/${created.id}/download`), zipCall.res),
    true,
  );
  const zipOut = await zipCall.done;
  assert.equal(zipOut.status, 200);
  assert.equal(zipOut.headers["content-type"], "application/zip");
  assert.match(zipOut.headers["content-disposition"], /^attachment;/);
  assert.equal(zipOut.headers["x-content-type-options"], "nosniff");
  assert.equal(zipOut.body.readUInt32LE(0), 0x04034b50, "ZIP must start with local file header signature");
  assert.ok(zipOut.body.includes(Buffer.from("project/canvas.json")));

  const headReq = mockReq("HEAD", `/__claude_local/artifacts/${created.id}/download`);
  const headCall = mockRes();
  headCall.res.req = headReq;
  svc.handleLocalApi("HEAD", new URL(`https://claude.ai/__claude_local/artifacts/${created.id}/download`), headReq, headCall.res);
  const headOut = await headCall.done;
  assert.equal(headOut.status, 200);
  assert.equal(headOut.body.length, 0, "HEAD download must not send body bytes");
  assert.equal(Number(headOut.headers["content-length"]), zipOut.body.length);

  const fileCall = mockRes();
  svc.handleLocalApi("GET", new URL(`https://claude.ai/__claude_local/artifacts/${created.id}/download?path=project/canvas.json`), mockReq("GET", "/download"), fileCall.res);
  const fileOut = await fileCall.done;
  assert.equal(fileOut.status, 200);
  assert.equal(fileOut.text, '{"v":3,"title":"Export Demo"}');

  const htmlCall = mockRes();
  svc.handleFrameApi("GET", new URL(`https://claude.ai/api/frame/download/${created.id}?format=html`), mockReq("GET", "/download"), htmlCall.res);
  const htmlOut = await htmlCall.done;
  assert.equal(htmlOut.status, 200);
  assert.match(htmlOut.text, /Hello Export/);

  const travCall = mockRes();
  svc.handleFrameApi("GET", new URL(`https://claude.ai/api/frame/${created.id}/download?path=../secret`), mockReq("GET", "/download"), travCall.res);
  const travOut = await travCall.done;
  assert.equal(travOut.status, 400);

  // 5) Auxiliary Frame API stubs from #3941
  const labelsCall = mockRes();
  assert.equal(svc.handleFrameApi("GET", new URL(`https://claude.ai/api/frame/agent-space-labels/${created.id}`), mockReq("GET", "/"), labelsCall.res), true);
  assert.deepEqual((await labelsCall.done).json, { labels: [] });
  const thumbCall = mockRes();
  assert.equal(svc.handleFrameApi("POST", new URL(`https://claude.ai/api/frame/retitle/${created.id}/thumbnail`), mockReq("POST", "/", { body: {} }), thumbCall.res), true);
  assert.deepEqual((await thumbCall.done).json, { ok: true });
  const ctrlCall = mockRes();
  assert.equal(svc.handleFrameApi("POST", new URL(`https://claude.ai/api/frame/control/${created.id}`), mockReq("POST", "/", { body: {} }), ctrlCall.res), true);
  assert.deepEqual((await ctrlCall.done).json, { ok: true });

  // Direct buildZip sanity check skips invalid traversal paths
  const rawZip = buildZip([
    { path: "../evil.txt", data: "nope" },
    { path: "project/readme.md", data: "# ok" },
  ]);
  assert.equal(rawZip.includes(Buffer.from("evil.txt")), false);
  assert.equal(rawZip.includes(Buffer.from("project/readme.md")), true);
});

test("Artifacts viewer path matching, fallback shell, unpacked frameAssets, and ZIP/file/HTML download (#3941)", async () => {
  const root = makeTempDir("artifacts-3941-");
  const unpackedResources = path.join(root, "resources");
  const frameDir = path.join(unpackedResources, "frame");
  fs.mkdirSync(path.join(frameDir, "types", "design"), { recursive: true });
  fs.mkdirSync(path.join(frameDir, "shell"), { recursive: true });
  fs.mkdirSync(path.join(frameDir, "runtime", "_runtime"), { recursive: true });
  fs.writeFileSync(path.join(frameDir, "types", "design.artifact.json"), JSON.stringify({ key: "design", contract: "0.2.47", capabilities: { downloads: {} } }));
  fs.writeFileSync(path.join(frameDir, "types", "design", "index.html"), "<!doctype html><div>unpacked-design</div>");
  fs.writeFileSync(path.join(frameDir, "shell", "frame-shell.html"), '<!doctype html><html><body><div id="frame-slot"></div></body></html>');
  fs.writeFileSync(path.join(frameDir, "runtime", "_runtime", "manifest.abcdef0123456789.json"), JSON.stringify({ runtime: "ok" }));

  // 解包目录 resources/frame/（无 app.asar）也能被 createFrameAssets 读取
  const unpackedFrameAssets = createFrameAssets(unpackedResources);
  assert.ok(unpackedFrameAssets);
  assert.equal(unpackedFrameAssets.readTypeFile("design", "index.html").body.toString("utf8"), "<!doctype html><div>unpacked-design</div>");
  assert.equal(unpackedFrameAssets.readRuntimeManifest().name, "manifest.abcdef0123456789.json");

  const svc = createArtifactService({
    artifactRoot: path.join(root, "store"),
    frameAssets: unpackedFrameAssets,
    origin: "https://claude.ai",
  });
  const { id } = svc.artifacts.createArtifact("design", "中文设计稿");
  svc.artifacts.publishVersion(id, [
    { path: "project/canvas.json", content: JSON.stringify({ title: "中文设计稿", order: ["Artboard-1.dc.html"] }) },
    { path: "project/Artboard-1.dc.html", content: "<!doctype html><section>Hello Design</section>" },
  ]);

  // 路径提取支持标准、末尾斜杠、vanity 前缀与类型路由
  assert.equal(extractViewerArtifactId(`/code/artifact/${id}`), id);
  assert.equal(extractViewerArtifactId(`/code/artifact/${id}/`), id);
  assert.equal(extractViewerArtifactId(`/code/artifact/my-hero-${id}`), id);
  assert.equal(extractViewerArtifactId(`/artifact/${frameShortId(id)}`), frameShortId(id));
  assert.equal(svc.isViewerPath(`/code/artifact/${id}`), true);
  assert.equal(svc.isViewerPath(`/code/artifact/my-hero-${id}/`), true);
  assert.equal(svc.isViewerPath(`/slides/${id}`), true);
  assert.equal(svc.isViewerPath("/docs/getting-started"), false);

  // frameDocument 默认带 downloads 能力与 download_url
  const doc = svc.artifacts.frameDocument(id);
  assert.ok(doc.capabilities?.downloads);
  assert.equal(doc.download_url, `https://claude.ai/__claude_local/artifacts/${id}/download`);

  // 无 ?product=viewer 且非 iframe 的顶层请求 /code/artifact/<uuid> 也能直接返回查看器外壳
  {
    const { res, done } = mockRes();
    const handled = svc.serveViewerShell(
      mockReq("GET", `/code/artifact/my-hero-${id}/?surface=code`, { headers: { "sec-fetch-dest": "document" } }),
      res,
      new URL(`https://claude.ai/code/artifact/my-hero-${id}/?surface=code`),
    );
    assert.equal(handled, true);
    const out = await done;
    assert.equal(out.status, 200);
    assert.match(out.text, new RegExp(`data-frame-uuid="${id}"`));
    assert.match(out.text, new RegExp(`data-frame-uchost="${id}\\.claudeusercontent\\.com"`));
  }

  // ZIP 下载、单文件下载、HTML 下载与路径穿越拦截
  const localDownload = async (query = "") => {
    const { res, done } = mockRes();
    const handled = svc.handleLocalApi(
      "GET",
      new URL(`https://claude.ai/__claude_local/artifacts/${id}/download${query}`),
      mockReq("GET", `/__claude_local/artifacts/${id}/download${query}`),
      res,
    );
    assert.equal(handled, true);
    return done;
  };

  const zipRes = await localDownload();
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers["content-type"], "application/zip");
  assert.equal(zipRes.headers["x-content-type-options"], "nosniff");
  assert.match(zipRes.headers["content-disposition"], /^attachment; filename="/);
  assert.match(zipRes.headers["content-disposition"], /filename\*=UTF-8''/);
  assert.equal(zipRes.body.readUInt32LE(0), 0x04034b50, "ZIP local file header");
  assert.ok(zipRes.body.includes(Buffer.from("project/canvas.json")));
  assert.ok(zipRes.body.includes(Buffer.from("Hello Design")));

  const singleFile = await localDownload("?path=project/Artboard-1.dc.html");
  assert.equal(singleFile.status, 200);
  assert.match(singleFile.headers["content-disposition"], /Artboard-1\.dc\.html/);
  assert.match(singleFile.text, /Hello Design/);

  const htmlExport = await localDownload("?format=html");
  assert.equal(htmlExport.status, 200);
  assert.match(htmlExport.headers["content-disposition"], /\.html/);
  assert.match(htmlExport.text, /Hello Design/);

  const traversal = await localDownload("?path=../desktop.json");
  assert.equal(traversal.status, 400);

  // /api/frame/<id>/download 同样提供本地下载
  {
    const { res, done } = mockRes();
    const handled = svc.handleFrameApi(
      "GET",
      new URL(`https://claude.ai/api/frame/${id}/download`),
      mockReq("GET", `/api/frame/${id}/download`),
      res,
    );
    assert.equal(handled, true);
    const out = await done;
    assert.equal(out.status, 200);
    assert.equal(out.headers["content-type"], "application/zip");
  }

  // 本机缺少 frame-shell.html 时回退到自包含本地预览与下载页（而非 503 纯文本）
  const bareSvc = createArtifactService({ artifactRoot: path.join(root, "store"), origin: "https://claude.ai" });
  {
    const { res, done } = mockRes();
    bareSvc.serveViewerShell(
      mockReq("GET", `/code/artifact/${id}`),
      res,
      new URL(`https://claude.ai/code/artifact/${id}`),
    );
    const out = await done;
    assert.equal(out.status, 200);
    assert.match(out.text, /下载全部文件/);
    assert.match(out.text, new RegExp(`/__claude_local/artifacts/${id}/download`));
  }

  unpackedFrameAssets.close();
});
