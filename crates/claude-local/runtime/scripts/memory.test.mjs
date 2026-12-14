import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMemoryStore,
  extractJsonObject,
  formatMemoryMarkdown,
  looksMemoryWorthy,
  normalizeMemoryPath,
  parseMemoryMarkdown,
  runAutoMemoryExtraction,
  runMemoryEdit,
  withMemoryContext,
} from "../memory.mjs";

test("normalizeMemoryPath validates categories and rejects traversal", () => {
  assert.equal(normalizeMemoryPath("preferences/communication.md"), "preferences/communication.md");
  assert.equal(normalizeMemoryPath("preferences/communication"), "preferences/communication.md");
  assert.equal(normalizeMemoryPath("/profile.md"), "profile.md");
  assert.equal(normalizeMemoryPath("style"), "preferences/style.md");
  assert.equal(normalizeMemoryPath("../secret.md"), null);
  assert.equal(normalizeMemoryPath(".hidden.md"), null);
  assert.equal(normalizeMemoryPath(""), null);
});

test("memory store persists Markdown files on disk and reconciles external edits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-memory-unit-"));
  try {
    const store = createMemoryStore(dir);
    const saved = store.write("preferences/communication.md", {
      name: "称呼与沟通偏好",
      description: "称呼用户为星主",
      body: "- 称呼用户为「星主✨」",
    });
    assert.equal(saved.path, "preferences/communication.md");
    assert.equal(saved.category_id, "preferences");
    assert.ok(fs.existsSync(path.join(dir, "preferences", "communication.md")));

    // 模拟用户在外部编辑器直接修改 Markdown 文件
    fs.writeFileSync(
      path.join(dir, "preferences", "communication.md"),
      formatMemoryMarkdown({
        name: "称呼与沟通偏好",
        description: "外部更新后的偏好",
        body: "- 称呼用户为「星主✨」\n- 回答保持简洁",
      }),
    );

    const store2 = createMemoryStore(dir);
    const listed = store2.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].memory_id, saved.memory_id);
    assert.notEqual(listed[0].version, saved.version);
    const doc = store2.read("preferences/communication.md");
    assert.match(doc.parsed.body, /回答保持简洁/);

    // 版本冲突保护与删除
    assert.equal(store2.remove("preferences/communication.md", { ifVersion: "stale" }).status, "conflict");
    assert.equal(store2.remove("preferences/communication.md", { ifVersion: doc.version }).status, "deleted");
    assert.equal(store2.list().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withMemoryContext appends memory block without clobbering existing system prompt", () => {
  const base = { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] };
  const withOnlyMem = withMemoryContext(base, "<user_memory>test</user_memory>");
  assert.equal(withOnlyMem.system.length, 1);
  assert.equal(withOnlyMem.system[0].text, "<user_memory>test</user_memory>");

  const withProject = {
    ...base,
    system: [{ type: "text", text: "Project rules", cache_control: { type: "ephemeral" } }],
  };
  const merged = withMemoryContext(withProject, "<user_memory>test</user_memory>");
  assert.equal(merged.system.length, 2);
  assert.equal(merged.system[0].text, "Project rules");
  assert.equal(merged.system[1].text, "<user_memory>test</user_memory>");
});

test("runMemoryEdit parses model JSON, respects sensitive rejection, and falls back when offline", async () => {
  const store = createMemoryStore("");
  const res = await runMemoryEdit({
    instruction: "我喜欢你称呼我为 星主✨",
    store,
    complete: async () => "```json\n" + JSON.stringify({
      actions: [{
        op: "write",
        path: "preferences/addressing.md",
        name: "称呼偏好",
        description: "称呼用户为星主✨",
        body: "- 称呼用户为「星主✨」",
      }],
      reply: "已记住以后称呼你为星主✨。",
      rejected: null,
    }) + "\n```",
  });
  assert.deepEqual(res.written, ["preferences/addressing.md"]);
  assert.equal(res.rejected, null);
  assert.match(store.promptContext(), /星主✨/);

  const sensitive = await runMemoryEdit({
    instruction: "我有某种慢性病",
    sensitiveAllowed: false,
    store,
    complete: async () => JSON.stringify({ actions: [], reply: "未保存敏感话题", rejected: "sensitive" }),
  });
  assert.equal(sensitive.rejected, "sensitive");
  assert.deepEqual(sensitive.written, []);

  // 上游不可用时兜底直接落盘，不让用户手动保存失败
  const fallback = await runMemoryEdit({
    instruction: "默认用中文回复",
    store,
    complete: async () => { throw new Error("upstream down"); },
  });
  assert.deepEqual(fallback.written, ["preferences/general.md"]);
  assert.match(store.read("preferences/general.md").parsed.body, /默认用中文回复/);
});

test("looksMemoryWorthy and runAutoMemoryExtraction only save durable preferences", async () => {
  assert.equal(looksMemoryWorthy("hi"), false);
  assert.equal(looksMemoryWorthy("帮我格式化这段 JSON"), false);
  assert.equal(looksMemoryWorthy("以后请称呼我为星主"), true);
  assert.equal(looksMemoryWorthy("Please remember I prefer Rust over Go"), true);

  const store = createMemoryStore("");
  const extracted = await runAutoMemoryExtraction({
    conversationId: "conv-1",
    prompt: "以后请称呼我为星主",
    reply: "好的，星主！",
    store,
    complete: async () => JSON.stringify({
      actions: [{
        op: "write",
        path: "preferences/addressing.md",
        name: "称呼偏好",
        description: "称呼用户为星主",
        body: "- 称呼用户为星主",
      }],
    }),
  });
  assert.deepEqual(extracted.written, ["preferences/addressing.md"]);
  assert.equal(extractJsonObject('prefix {"ok":true} suffix').ok, true);
  assert.equal(parseMemoryMarkdown("# Title\n\nBody line", "preferences/x.md").name, "Title");
});

test("memory store skips rewriting .index.json during unchanged list and read calls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-memory-noindex-"));
  try {
    const store = createMemoryStore(dir);
    store.write("preferences/tone.md", {
      name: "语气偏好",
      description: "保持直接简洁",
      body: "- 直接先给结论",
    });
    const indexPath = path.join(dir, ".index.json");
    assert.ok(fs.existsSync(indexPath));
    // 人工回拨 .index.json mtime，验证只读 list/read/promptContext 不会重写该文件
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(indexPath, past, past);
    const beforeMtime = fs.statSync(indexPath).mtimeMs;

    assert.equal(store.list().length, 1);
    assert.ok(store.read("preferences/tone.md"));
    assert.match(store.promptContext(), /直接先给结论/);

    const afterMtime = fs.statSync(indexPath).mtimeMs;
    assert.equal(afterMtime, beforeMtime, "unchanged list/read must not rewrite .index.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
