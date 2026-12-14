import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildZip, createSkillService, parseMultipart, parseSkillMarkdown, parseZip } from "./skills.mjs";

async function startSkillApiServer(svc) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = /^\/api\/organizations\/[^/]+\/(skills(?:\/.*)?)$/.exec(url.pathname)?.[1];
    if (route && svc.handleSkillApi(req, res, url, route)) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/api/organizations/local`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeMultipart(parts, boundary = "----TestSkillBoundary") {
  const chunks = [];
  for (const part of parts) {
    if (part.filename !== undefined) {
      chunks.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.type ?? "application/octet-stream"}\r\n\r\n`
      ));
      chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data));
      chunks.push(Buffer.from("\r\n"));
    } else {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    rawBody: Buffer.concat(chunks),
  };
}

test("parseSkillMarkdown handles quoted scalars, folded/literal blocks, and booleans", () => {
  const md = `---
name: "my-tool"
description: >
  Line one
  line two
user-invocable: false
disable-model-invocation: true
---

# Instructions
Do the thing.
`;
  const parsed = parseSkillMarkdown(md);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.name, "my-tool");
  assert.equal(parsed.description, "Line one line two");
  assert.equal(parsed.userInvocable, false);
  assert.equal(parsed.disableModelInvocation, true);
  assert.match(parsed.body, /Do the thing\./);
});

test("buildZip + parseZip round-trips UTF-8 filenames, scripts, executable bits, and strips __MACOSX / common top dir", () => {
  const zip = buildZip([
    { name: "my-pack/SKILL.md", data: Buffer.from("---\nname: my-pack\n---\nHello") },
    { name: "my-pack/scripts/跑一下.sh", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755 },
    { name: "my-pack/templates/t.txt", data: Buffer.from("tmpl") },
    { name: "__MACOSX/my-pack/._SKILL.md", data: Buffer.from("junk") },
    { name: "my-pack/.DS_Store", data: Buffer.from("junk") },
  ]);
  const parsed = parseZip(zip);
  assert.equal(parsed.commonTopDir, "my-pack");
  assert.deepEqual(parsed.files.map((f) => f.path), ["SKILL.md", "scripts/跑一下.sh", "templates/t.txt"]);
  const script = parsed.files.find((f) => f.path === "scripts/跑一下.sh");
  assert.equal((script.mode & 0o111) !== 0, true);
});

test("parseZip rejects path traversal entries", () => {
  const badZip = buildZip([{ name: "../escape/SKILL.md", data: Buffer.from("evil") }]);
  assert.throws(() => parseZip(badZip), /越界路径/);
});

test("createSkillService handles upload conflict, overwrite, simple create/edit, rename, duplicate, and safe external delete", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skills-unit-"));
  const stateDir = path.join(tmp, "store");
  const extDir = path.join(tmp, "cli-skills");
  fs.mkdirSync(path.join(extDir, "ext-one", "templates"), { recursive: true });
  fs.writeFileSync(path.join(extDir, "ext-one", "SKILL.md"), "---\nname: ext-one\ndescription: From CLI\n---\nOriginal body");
  fs.writeFileSync(path.join(extDir, "ext-one", "templates", "a.txt"), "template-a");

  try {
    const svc = createSkillService({
      stateDir,
      discoverySources: [{ kind: "claude-home", path: extDir }],
    });

    // 发现外部技能
    assert.deepEqual(svc.listSkills().map((s) => s.name), ["ext-one"]);

    // 上传自定义 ZIP（含脚本和模板）
    const zip = buildZip([
      { name: "custom-a/SKILL.md", data: Buffer.from("---\nname: custom-a\ndescription: Custom A\n---\nBody A") },
      { name: "custom-a/scripts/run.py", data: Buffer.from("print(1)\n"), mode: 0o755 },
      { name: "custom-a/templates/out.md", data: Buffer.from("# Out\n") },
    ]);
    const mp = makeMultipart([{ name: "file", filename: "custom-a.zip", type: "application/zip", data: zip }]);
    const up1 = svc.uploadSkill({ ...mp, searchParams: new URLSearchParams("overwrite=false") });
    assert.equal(up1.status, 200);
    assert.equal(up1.body.skill.name, "custom-a");

    // 同名再次上传且 overwrite=false 返回 409 upload_skill_already_exists
    const upDup = svc.uploadSkill({ ...mp, searchParams: new URLSearchParams("overwrite=false") });
    assert.equal(upDup.status, 409);
    assert.equal(upDup.body.error.code, "upload_skill_already_exists");

    // overwrite=true 覆盖成功
    const upOver = svc.uploadSkill({ ...mp, searchParams: new URLSearchParams("overwrite=true") });
    assert.equal(upOver.status, 200);
    assert.equal(upOver.body.skill.id, up1.body.skill.id);

    // 简单创建 + 编辑 + 复制 + 重命名
    const created = svc.createSimpleSkill({ name: "quick-note", description: "Note skill", instructions: "Take notes" });
    assert.equal(created.status, 200);
    assert.equal(created.body.name, "quick-note");

    const edited = svc.editSimpleSkill({ skill_id: created.body.id, description: "Note v2", instructions: "Updated notes" });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.description, "Note v2");

    const cloned = svc.duplicateSkill({ skill_id: up1.body.skill.id, new_name: "custom-a-copy" });
    assert.equal(cloned.status, 200);
    const clonedDl = svc.downloadDotSkillZip(cloned.body.skill.id);
    const clonedFiles = parseZip(clonedDl.zip).files.map((f) => f.path).sort();
    assert.deepEqual(clonedFiles, ["SKILL.md", "scripts/run.py", "templates/out.md"]);

    const renamed = svc.renameSkill({ skill_id: cloned.body.skill.id, new_name: "custom-a-v2" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.skill.name, "custom-a-v2");

    // 删除外部技能只隐藏，不删用户原目录
    const extSkill = svc.listSkills().find((s) => s.name === "ext-one");
    assert.equal(svc.deleteSkill(extSkill.id), true);
    assert.equal(svc.listSkills().some((s) => s.name === "ext-one"), false);
    assert.equal(fs.existsSync(path.join(extDir, "ext-one", "SKILL.md")), true);

    // parseMultipart 基础校验
    const parsedMp = parseMultipart(mp.contentType, mp.rawBody);
    assert.equal(parsedMp.files.get("file").filename, "custom-a.zip");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSkillApi returns 413 for oversized/too-many-files local skills without crashing and distinguishes malformed JSON", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skills-oversized-"));
  const stateDir = path.join(tmp, "store");
  const extDir = path.join(tmp, "cli-skills");
  const logs = [];

  // 正常外部技能
  fs.mkdirSync(path.join(extDir, "normal-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "normal-skill", "SKILL.md"),
    "---\nname: normal-skill\ndescription: Small skill\n---\nNormal body\n"
  );

  // 超大外部技能（33MB 稀疏文件，超过 32MB 打包上限）
  fs.mkdirSync(path.join(extDir, "huge-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "huge-skill", "SKILL.md"),
    "---\nname: huge-skill\ndescription: Oversized skill\n---\nHuge body\n"
  );
  const bigFile = path.join(extDir, "huge-skill", "payload.bin");
  fs.writeFileSync(bigFile, "");
  fs.truncateSync(bigFile, 33 * 1024 * 1024);

  // 文件数量超限的外部技能（2001 个空文件 + SKILL.md > MAX_ZIP_FILES=2000）
  const manyDir = path.join(extDir, "many-files-skill", "items");
  fs.mkdirSync(manyDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "many-files-skill", "SKILL.md"),
    "---\nname: many-files-skill\ndescription: Too many files\n---\nMany files body\n"
  );
  for (let i = 0; i < 2001; i++) {
    fs.writeFileSync(path.join(manyDir, `f-${i}.txt`), "");
  }

  let server;
  try {
    const svc = createSkillService({
      stateDir,
      discoverySources: [{ kind: "claude-home", path: extDir }],
      log: (msg) => logs.push(msg),
    });
    server = await startSkillApiServer(svc);

    // 1. list-skills 不递归扫描目录，快速列出正常和超限技能
    const listRes = await fetch(`${server.baseUrl}/skills/list-skills`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.deepEqual(
      listBody.skills.map((s) => s.name).sort(),
      ["huge-skill", "many-files-skill", "normal-skill"]
    );
    const normalSkill = listBody.skills.find((s) => s.name === "normal-skill");
    const hugeSkill = listBody.skills.find((s) => s.name === "huge-skill");
    const manySkill = listBody.skills.find((s) => s.name === "many-files-skill");

    // 2. 下载超体积技能返回 413 skill_too_large 且不崩进程
    const hugeDlRes = await fetch(
      `${server.baseUrl}/skills/download-dot-skill-file?skill_id=${encodeURIComponent(hugeSkill.id)}`
    );
    assert.equal(hugeDlRes.status, 413);
    const hugeDlBody = await hugeDlRes.json();
    assert.equal(hugeDlBody.type, "error");
    assert.equal(hugeDlBody.error.code, "skill_too_large");

    // 3. 同一服务紧接着下载同级正常技能仍返回 200 且是合法 ZIP
    const normalDlRes = await fetch(
      `${server.baseUrl}/skills/download-dot-skill-file?skill_id=${encodeURIComponent(normalSkill.id)}`
    );
    assert.equal(normalDlRes.status, 200);
    assert.equal(normalDlRes.headers.get("content-type"), "application/zip");
    const unpacked = parseZip(Buffer.from(await normalDlRes.arrayBuffer()));
    assert.equal(unpacked.commonTopDir, "normal-skill");
    assert.deepEqual(unpacked.files.map((f) => f.path), ["SKILL.md"]);

    // 4. 下载文件数量超限技能返回 413 skill_too_large
    const manyDlRes = await fetch(
      `${server.baseUrl}/skills/download-dot-skill-file?skill_id=${encodeURIComponent(manySkill.id)}`
    );
    assert.equal(manyDlRes.status, 413);
    const manyDlBody = await manyDlRes.json();
    assert.equal(manyDlBody.type, "error");
    assert.equal(manyDlBody.error.code, "skill_too_large");

    // 5. 对超体积外部技能做 duplicate / rename / edit 均返回 413 skill_too_large（而非 400 invalid_body）
    const oversizedPosts = [
      ["skills/duplicate-skill", { skill_id: hugeSkill.id, new_name: "huge-skill-copy" }],
      ["skills/rename-skill", { skill_id: hugeSkill.id, new_name: "huge-skill-v2" }],
      ["skills/edit-simple-skill", { skill_id: hugeSkill.id, description: "Updated", instructions: "New body" }],
    ];
    for (const [route, payload] of oversizedPosts) {
      const res = await fetch(`${server.baseUrl}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 413, `${route} should return 413 for oversized skill`);
      const body = await res.json();
      assert.equal(body.type, "error");
      assert.equal(body.error.code, "skill_too_large");

      // 非法 JSON 返回 400 invalid_body
      const badRes = await fetch(`${server.baseUrl}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{malformed-json",
      });
      assert.equal(badRes.status, 400, `${route} should return 400 for malformed JSON`);
      const badBody = await badRes.json();
      assert.equal(badBody.type, "error");
      assert.equal(badBody.error.code, "invalid_body");
    }

    // 失败的复制/重命名/编辑不应误隐藏原技能或留下托管残骸
    const afterListRes = await fetch(`${server.baseUrl}/skills/list-skills`);
    assert.equal(afterListRes.status, 200);
    const afterList = await afterListRes.json();
    assert.equal(afterList.skills.some((s) => s.id === hugeSkill.id), true);
    assert.equal(fs.existsSync(path.join(stateDir, "items")), false);
    assert.ok(logs.some((line) => line.includes("413 skill_too_large")));
  } finally {
    if (server) await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSkillApi returns 500 for unexpected IO errors and 413 for oversized uploads without crashing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skills-errors-"));
  const stateDir = path.join(tmp, "store");
  let failDiscovery = true;

  let server;
  try {
    const svc = createSkillService({
      stateDir,
      discoverySources: () => {
        if (failDiscovery) throw new Error("simulated discovery IO failure");
        return [];
      },
    });
    server = await startSkillApiServer(svc);

    // list-skills 遇到未预期异常返回 500 skill_list_failed 且不崩服务
    const listErrRes = await fetch(`${server.baseUrl}/skills/list-skills`);
    assert.equal(listErrRes.status, 500);
    const listErrBody = await listErrRes.json();
    assert.equal(listErrBody.type, "error");
    assert.equal(listErrBody.error.code, "skill_list_failed");

    // upload-skill 内部发生未预期异常返回 500 skill_upload_failed（而非误报 413）
    const zip = buildZip([
      { name: "ok-pack/SKILL.md", data: Buffer.from("---\nname: ok-pack\n---\nHello\n") },
    ]);
    const mp = makeMultipart([{ name: "file", filename: "ok-pack.zip", type: "application/zip", data: zip }]);
    const upErrRes = await fetch(`${server.baseUrl}/skills/upload-skill`, {
      method: "POST",
      headers: { "content-type": mp.contentType },
      body: mp.rawBody,
    });
    assert.equal(upErrRes.status, 500);
    const upErrBody = await upErrRes.json();
    assert.equal(upErrBody.type, "error");
    assert.equal(upErrBody.error.code, "skill_upload_failed");

    // 超过 readRaw 上限（33MB）的上传体返回 413 skill_too_large
    const hugeUploadRes = await fetch(`${server.baseUrl}/skills/upload-skill`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.alloc(34 * 1024 * 1024),
    });
    assert.equal(hugeUploadRes.status, 413);
    const hugeUploadBody = await hugeUploadRes.json();
    assert.equal(hugeUploadBody.type, "error");
    assert.equal(hugeUploadBody.error.code, "skill_too_large");

    // JSON POST 路由内部发生未预期异常返回对应路由的 500 错误码
    const dupErrRes = await fetch(`${server.baseUrl}/skills/duplicate-skill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skill_id: "any", new_name: "copy-pack" }),
    });
    assert.equal(dupErrRes.status, 500);
    const dupErrBody = await dupErrRes.json();
    assert.equal(dupErrBody.type, "error");
    assert.equal(dupErrBody.error.code, "skill_duplicate_failed");

    // JSON POST 路由超过 readJson 上限（4MB）返回 413 skill_too_large（而非 400 invalid_body）
    const jsonPrefix = '{"skill_id":"';
    const jsonSuffix = '"}';
    const hugeJsonBody = `${jsonPrefix}${"a".repeat(4 * 1024 * 1024 + 1 - jsonPrefix.length - jsonSuffix.length)}${jsonSuffix}`;
    const hugeJsonRes = await fetch(`${server.baseUrl}/skills/duplicate-skill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugeJsonBody,
    });
    assert.equal(hugeJsonRes.status, 413);
    const hugeJsonBodyResp = await hugeJsonRes.json();
    assert.equal(hugeJsonBodyResp.type, "error");
    assert.equal(hugeJsonBodyResp.error.code, "skill_too_large");

    // 恢复正常后同一服务继续可用
    failDiscovery = false;
    const okListRes = await fetch(`${server.baseUrl}/skills/list-skills`);
    assert.equal(okListRes.status, 200);
    const okListBody = await okListRes.json();
    assert.deepEqual(okListBody.skills, []);
  } finally {
    if (server) await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSkillApi downloads CJK-named skills with RFC 5987 header and skips symlink directory cycles", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skills-cjk-"));
  const stateDir = path.join(tmp, "store");
  const extDir = path.join(tmp, "cli-skills");
  const skillDir = path.join(extDir, "中文技能");
  fs.mkdirSync(path.join(skillDir, "sub"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: 中文技能\ndescription: 中文名技能下载回归测试\n---\n内容正文\n"
  );
  // 构造目录符号链接环，验证打包不会无限递归
  fs.symlinkSync(skillDir, path.join(skillDir, "sub", "loop"));

  let server;
  try {
    const svc = createSkillService({
      stateDir,
      discoverySources: [{ kind: "claude-home", path: extDir }],
    });
    server = await startSkillApiServer(svc);

    const listBody = await (await fetch(`${server.baseUrl}/skills/list-skills`)).json();
    const skill = listBody.skills.find((s) => s.name === "中文技能");
    assert.ok(skill, "CJK-named skill should be discovered");

    const dlRes = await fetch(
      `${server.baseUrl}/skills/download-dot-skill-file?skill_id=${encodeURIComponent(skill.id)}`
    );
    assert.equal(dlRes.status, 200);
    const disp = dlRes.headers.get("content-disposition") || "";
    assert.ok(disp.includes("filename*=UTF-8''"), `expected RFC 5987 filename*, got: ${disp}`);
    assert.ok(disp.includes(encodeURIComponent("中文技能.skill")), `expected UTF-8 encoded CJK filename, got: ${disp}`);
    const unpacked = parseZip(Buffer.from(await dlRes.arrayBuffer()));
    assert.deepEqual(unpacked.files.map((f) => f.path), ["SKILL.md"]);
  } finally {
    if (server) await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
