import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildZip, createSkillService, parseMultipart, parseSkillMarkdown, parseZip } from "./skills.mjs";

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
