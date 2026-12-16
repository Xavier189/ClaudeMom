import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_HANDOFF_PREFIX,
  buildResumeCommand,
  createLiveSyncEngine,
  handleSessionHandoffRequest,
  listUnifiedSessions,
  shellQuote,
  summarizeTranscript,
} from "./session-handoff.mjs";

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

function writeTranscript(filePath, { sessionId, cwd, prompt, assistantText = "Done.", entrypoint = "cli", customTitle = null, tsMs = Date.now() }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd,
      entrypoint,
      timestamp: new Date(tsMs).toISOString(),
      message: { role: "user", content: prompt },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd,
      entrypoint,
      timestamp: new Date(tsMs + 500).toISOString(),
      message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: assistantText }] },
    }),
  ];
  if (customTitle) {
    lines.push(JSON.stringify({ type: "custom-title", sessionId, customTitle }));
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

test("shellQuote and buildResumeCommand handle spaces, CJK, and single quotes safely", () => {
  assert.equal(shellQuote("/tmp/my 'dir'/项目"), `'/tmp/my '\\''dir'\\''/项目'`);
  const cmd = buildResumeCommand("/Users/example/工作/repo", "11111111-2222-3333-4444-555555555555");
  assert.equal(cmd, `cd '/Users/example/工作/repo' && claude --resume '11111111-2222-3333-4444-555555555555'`);
  const withModel = buildResumeCommand("/tmp/a", "11111111-2222-3333-4444-555555555555", { model: "sonnet" });
  assert.equal(withModel, `cd '/tmp/a' && claude --resume '11111111-2222-3333-4444-555555555555' --model 'sonnet'`);
});

test("createLiveSyncEngine syncs Desktop history.jsonl deduplicated and hot-syncs CLI sessions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-sync-"));
  const cliDir = path.join(tmp, "cli");
  const desktopSessionsDir = path.join(tmp, "desktop-sessions");
  const desktopCodeDir = path.join(tmp, "desktop-code");
  const projectsDir = path.join(cliDir, "projects", "-tmp-repo");
  const liveSessionsDir = path.join(cliDir, "sessions");
  fs.mkdirSync(desktopSessionsDir, { recursive: true });
  fs.mkdirSync(liveSessionsDir, { recursive: true });

  const desktopCliId = "11111111-1111-4111-8111-111111111111";
  const cliOnlyId = "22222222-2222-4222-8222-222222222222";
  const deletedId = "33333333-3333-4333-8333-333333333333";
  const ts1 = 1796200000000;
  const ts2 = 1796200050000;

  // Desktop 产生的会话记录（应把用户提示合并到 ~/.claude/history.jsonl）
  writeTranscript(path.join(projectsDir, `${desktopCliId}.jsonl`), {
    sessionId: desktopCliId,
    cwd: "/tmp/repo",
    prompt: "重构网关超时逻辑",
    entrypoint: "claude-desktop",
    tsMs: ts1,
  });
  fs.writeFileSync(path.join(desktopSessionsDir, `local_${desktopCliId}.json`), JSON.stringify({
    sessionId: `local_${desktopCliId}`,
    cliSessionId: desktopCliId,
    cwd: "/tmp/repo",
    title: "重构网关超时逻辑",
    lastActivityAt: ts1,
  }));

  // 终端 CLI 新建的会话（应热同步生成 local_<id>.json）
  writeTranscript(path.join(projectsDir, `${cliOnlyId}.jsonl`), {
    sessionId: cliOnlyId,
    cwd: "/tmp/repo",
    prompt: "排查生产内存泄漏",
    entrypoint: "cli",
    tsMs: ts2,
  });

  // 已在 Desktop 删除的墓碑会话（绝不复活）
  writeTranscript(path.join(projectsDir, `${deletedId}.jsonl`), {
    sessionId: deletedId,
    cwd: "/tmp/repo",
    prompt: "已删会话",
    entrypoint: "cli",
    tsMs: ts2,
  });
  fs.writeFileSync(path.join(desktopSessionsDir, `deleted_${deletedId}`), String(ts2));

  try {
    const opts = { cliDir, desktopSessionsDir, desktopCodeDir, checkAlive: () => false };
    const engine = createLiveSyncEngine(opts);

    const first = engine.syncOnce();
    assert.equal(first.historyAdded, 1);
    assert.equal(first.cliImported, 1);
    assert.ok(fs.existsSync(path.join(desktopSessionsDir, `local_${cliOnlyId}.json`)));
    assert.ok(!fs.existsSync(path.join(desktopSessionsDir, `local_${deletedId}.json`)));

    // history.jsonl 含 Desktop 用户提示且重复运行绝不重复追加
    const histLines = fs.readFileSync(path.join(cliDir, "history.jsonl"), "utf8").trim().split("\n");
    assert.equal(histLines.length, 1);
    assert.equal(JSON.parse(histLines[0]).display, "重构网关超时逻辑");

    const second = engine.syncOnce();
    assert.deepEqual(second, { historyAdded: 0, cliImported: 0, desktopUpdated: 0 });

    // CLI 继续推进同一个会话并修改自定义标题：应热更新 local_<id>.json
    const cliFile = path.join(projectsDir, `${cliOnlyId}.jsonl`);
    fs.appendFileSync(cliFile, `${JSON.stringify({ type: "custom-title", sessionId: cliOnlyId, customTitle: "内存泄漏已定位" })}\n`);
    const futureMs = Date.now() + 10_000;
    fs.utimesSync(cliFile, futureMs / 1000, futureMs / 1000);

    const third = engine.syncOnce();
    assert.equal(third.desktopUpdated, 1);
    const updatedMeta = JSON.parse(fs.readFileSync(path.join(desktopSessionsDir, `local_${cliOnlyId}.json`), "utf8"));
    assert.equal(updatedMeta.title, "内存泄漏已定位");

    // 统一列表按活跃时间倒序并过滤墓碑
    const unified = listUnifiedSessions(opts);
    assert.equal(unified.length, 2);
    assert.equal(unified[0].cliSessionId, cliOnlyId);
    assert.equal(unified[1].cliSessionId, desktopCliId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("handleSessionHandoffRequest releases idle Desktop PID, protects busy PID, and launches terminal", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-api-"));
  const cliDir = path.join(tmp, "cli");
  const desktopSessionsDir = path.join(tmp, "desktop-sessions");
  const desktopCodeDir = path.join(tmp, "desktop-code");
  const liveSessionsDir = path.join(cliDir, "sessions");
  fs.mkdirSync(desktopSessionsDir, { recursive: true });
  fs.mkdirSync(liveSessionsDir, { recursive: true });

  const localId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const cliId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  fs.writeFileSync(path.join(desktopSessionsDir, `local_${localId}.json`), JSON.stringify({
    sessionId: `local_${localId}`,
    cliSessionId: cliId,
    cwd: "/Users/example/project",
    title: "设计接口契约",
    lastActivityAt: 1796200100000,
  }));

  const alivePids = new Set([42424]);
  let liveStatus = "busy";
  const writeLive = () => {
    fs.writeFileSync(path.join(liveSessionsDir, "42424.json"), JSON.stringify({
      pid: 42424,
      sessionId: cliId,
      hostSessionId: `local_${localId}`,
      cwd: "/Users/example/project",
      entrypoint: "claude-desktop",
      status: liveStatus,
      startedAt: 1796200000000,
      updatedAt: 1796200100000,
    }));
  };
  writeLive();

  const killed = [];
  const launched = [];
  const opts = {
    cliDir,
    desktopSessionsDir,
    desktopCodeDir,
    checkAlive: (pid) => alivePids.has(pid),
    killFn: (pid, sig) => {
      killed.push({ pid, sig });
      alivePids.delete(pid);
    },
    launchTerminal: async (command) => {
      launched.push(command);
      return { ok: true, terminalApp: "MockTerminal" };
    },
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "https://claude.ai");
    if (handleSessionHandoffRequest(req, res, url, opts)) return;
    res.writeHead(418);
    res.end();
  });
  const srv = await listen(server);

  try {
    // 1. GET api/sessions 返回会话及活进程状态
    const listRes = await fetch(`${srv.origin}${SESSION_HANDOFF_PREFIX}api/sessions`);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.sessions.length, 1);
    assert.equal(listJson.sessions[0].liveProcess.pid, 42424);
    assert.equal(listJson.sessions[0].liveProcess.status, "busy");

    // 2. 正在运行中（busy）时拒绝强杀，返回 409 并给回兜底命令
    const busyRes = await fetch(`${srv.origin}${SESSION_HANDOFF_PREFIX}api/resume-in-terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: `local_${localId}` }),
    });
    assert.equal(busyRes.status, 409);
    const busyJson = await busyRes.json();
    assert.equal(busyJson.busy, true);
    assert.equal(killed.length, 0);
    assert.ok(busyJson.command.includes(cliId));

    // 3. 空闲状态（idle）安全释放 SIGTERM 并唤起终端
    liveStatus = "idle";
    writeLive();
    const okRes = await fetch(`${srv.origin}${SESSION_HANDOFF_PREFIX}api/resume-in-terminal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: `local_${localId}` }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.releasedPid, 42424);
    assert.equal(okJson.terminalLaunched, true);
    assert.equal(okJson.terminalApp, "MockTerminal");
    assert.deepEqual(killed, [{ pid: 42424, sig: "SIGTERM" }]);
    assert.equal(launched.length, 1);
    assert.ok(launched[0].includes(`cd '/Users/example/project' && claude --resume '${cliId}'`));
  } finally {
    await close(srv.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("terminal-handoff extension dialog centers safely under Tailwind margin reset and animates top-layer transitions", () => {
  const extDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../assets/extensions/terminal-handoff");
  const script = fs.readFileSync(path.join(extDir, "terminal-handoff.js"), "utf8");
  const styles = fs.readFileSync(path.join(extDir, "terminal-handoff.css"), "utf8");

  assert.match(styles, /\.cm-th-dialog\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*margin:\s*auto;/s);
  assert.match(styles, /\.cm-th-dialog:modal\s*\{[^}]*margin:\s*auto;[^}]*overscroll-behavior:\s*contain;/s);
  assert.ok(styles.includes("transition-behavior: allow-discrete;"), "dialog should allow discrete top-layer transition");
  assert.ok(styles.includes("transition-property: opacity, transform, display, overlay;"), "dialog should transition overlay");
  assert.ok(styles.includes("@starting-style"), "dialog should define @starting-style entry state");
  assert.ok(styles.includes("prefers-reduced-motion: no-preference"), "transforms should guard behind no-preference");
  assert.ok(styles.includes("prefers-reduced-motion: reduce"), "reduced motion should shorten fade duration");
  assert.ok(script.includes('closedby: "any"'), "dialog should declare closedby=any");
  assert.ok(script.includes("autofocus: true"), "search input should autofocus when dialog opens");
  assert.ok(script.includes('event.key === "ArrowDown"'), "dialog should support keyboard arrow navigation");
});

test("summarizeTranscript slices large files cleanly and falls back without dropping sessions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-large-"));
  const file = path.join(tmp, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl");
  try {
    const bigPad = "z".repeat(80 * 1024);
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", blob: bigPad }),
      JSON.stringify({
        type: "user",
        sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        cwd: "/Users/example/big-repo",
        entrypoint: "cli",
        timestamp: new Date(1796200000000).toISOString(),
        message: { role: "user", content: "超大记录测试" },
      }),
      JSON.stringify({ type: "progress", data: bigPad }),
      JSON.stringify({ type: "progress", data: bigPad }),
      JSON.stringify({
        type: "assistant",
        sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        cwd: "/Users/example/big-repo",
        entrypoint: "cli",
        timestamp: new Date(1796200001000).toISOString(),
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "ok" }] },
      }),
      JSON.stringify({ type: "custom-title", customTitle: "大文件自定义标题" }),
    ];
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
    const meta1 = summarizeTranscript(file, { includeUserEntries: false });
    assert.ok(meta1);
    assert.equal(meta1.title, "大文件自定义标题");
    assert.equal(meta1.cwd, "/Users/example/big-repo");
    // 再次读取命中 mtime+size 缓存返回同一对象引用
    const meta2 = summarizeTranscript(file, { includeUserEntries: false });
    assert.equal(meta2, meta1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createLiveSyncEngine persists transcript index, handles corrupt cache, and runs syncOnceAsync non-blocking", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-cache-"));
  const cliDir = path.join(tmp, "cli");
  const stateDir = path.join(tmp, "state");
  const desktopSessionsDir = path.join(tmp, "desktop-sessions");
  const desktopCodeDir = path.join(tmp, "desktop-code");
  const projectsDir = path.join(cliDir, "projects", "-tmp-big");
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(desktopSessionsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const bigCliId = "44444444-4444-4444-8444-444444444444";
  const bigFile = path.join(projectsDir, `${bigCliId}.jsonl`);
  const pad = "x".repeat(90 * 1024);
  fs.writeFileSync(
    bigFile,
    [
      JSON.stringify({
        type: "user",
        sessionId: bigCliId,
        cwd: "/tmp/big",
        entrypoint: "cli",
        timestamp: new Date(1796200000000).toISOString(),
        message: { role: "user", content: "大 CLI 记录只走头尾切片" },
      }),
      JSON.stringify({ type: "progress", blob: pad }),
      JSON.stringify({ type: "progress", blob: pad }),
      JSON.stringify({ type: "progress", blob: pad }),
      JSON.stringify({
        type: "assistant",
        sessionId: bigCliId,
        cwd: "/tmp/big",
        entrypoint: "cli",
        timestamp: new Date(1796200001000).toISOString(),
        message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "done" }] },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  try {
    const opts = { cliDir, stateDir, desktopSessionsDir, desktopCodeDir, checkAlive: () => false };
    const engine1 = createLiveSyncEngine(opts);
    const [r1, r1Dup] = await Promise.all([engine1.syncOnceAsync(), engine1.syncOnceAsync()]);
    assert.equal(r1.cliImported, 1);
    assert.deepEqual(r1Dup, r1);
    const cacheFile = path.join(stateDir, "session-handoff-cache.json");
    assert.ok(fs.existsSync(cacheFile), "cache file should be persisted");
    const persisted = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.equal(persisted.version, 1);
    assert.ok(persisted.entries[bigFile], "big transcript should be indexed in cache");

    // 模拟代理重启：新引擎加载磁盘缓存后命中 mtime+size 零重读
    const engine2 = createLiveSyncEngine(opts);
    const r2 = await engine2.syncOnceAsync();
    assert.deepEqual(r2, { historyAdded: 0, cliImported: 0, desktopUpdated: 0 });

    // 缓存损坏时应静默回退全量扫描，不抛出异常
    fs.writeFileSync(cacheFile, "{broken json", "utf8");
    const engine3 = createLiveSyncEngine(opts);
    const r3 = await engine3.syncOnceAsync();
    assert.equal(r3.cliImported, 0);
    const recovered = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.equal(recovered.version, 1);
    assert.ok(recovered.entries[bigFile]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createLiveSyncEngine preserves partial trailing JSONL lines and handles history truncation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-partial-"));
  const cliDir = path.join(tmp, "cli");
  const stateDir = path.join(tmp, "state");
  const desktopSessionsDir = path.join(tmp, "desktop-sessions");
  const desktopCodeDir = path.join(tmp, "desktop-code");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(desktopSessionsDir, { recursive: true });
  fs.mkdirSync(desktopCodeDir, { recursive: true });

  const desktopHistory = path.join(desktopCodeDir, "history.jsonl");
  const cliHistory = path.join(cliDir, "history.jsonl");
  const idA = "11111111-1111-4111-8111-111111111111";
  const idB = "22222222-2222-4222-8222-222222222222";
  const idC = "33333333-3333-4333-8333-333333333333";
  const fullLine1 = JSON.stringify({ sessionId: idA, display: "第一条完整记录", timestamp: 1796200001000, project: "/tmp/p" });
  const fullLine2 = JSON.stringify({ sessionId: idB, display: "第二条半写记录", timestamp: 1796200002000, project: "/tmp/p" });
  const splitAt = Math.floor(fullLine2.length / 2);

  try {
    const engine = createLiveSyncEngine({ cliDir, stateDir, desktopSessionsDir, desktopCodeDir, checkAlive: () => false });

    // 1. 写入第一条完整行 + 第二条尚未写完的半行（无换行符）
    fs.writeFileSync(desktopHistory, `${fullLine1}\n${fullLine2.slice(0, splitAt)}`, "utf8");
    const r1 = engine.syncOnce();
    assert.equal(r1.historyAdded, 1);

    // 2. 补完第二条剩余字节与换行符，下一次同步必须完整接住，不能跳过
    fs.appendFileSync(desktopHistory, `${fullLine2.slice(splitAt)}\n`, "utf8");
    const r2 = engine.syncOnce();
    assert.equal(r2.historyAdded, 1);

    const syncedLines = fs.readFileSync(cliHistory, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(syncedLines.map((e) => e.sessionId), [idA, idB]);

    // 3. 文件被截断重建后写入更短的新记录，offset 应归零并同步新内容
    const fullLine3 = JSON.stringify({ sessionId: idC, display: "截断后新记录", timestamp: 1796200003000, project: "/tmp/p" });
    fs.writeFileSync(desktopHistory, `${fullLine3}\n`, "utf8");
    const r3 = engine.syncOnce();
    assert.equal(r3.historyAdded, 1);
    const afterTrunc = fs.readFileSync(cliHistory, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(afterTrunc.map((e) => e.sessionId), [idA, idB, idC]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("session-handoff rejects cross-origin/sandboxed CSRF requests and avoids ghost duplicates for cleared/overflow sessions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-csrf-"));
  const cliDir = path.join(tmp, "cli");
  const desktopSessionsDir = path.join(tmp, "desktop-sessions");
  const desktopCodeDir = path.join(tmp, "desktop-code");
  const projectsDir = path.join(cliDir, "projects", "-tmp-app");
  fs.mkdirSync(desktopSessionsDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });

  const activeId = "11111111-2222-4333-8444-555555555555";
  const preClearId = "66666666-2222-4333-8444-555555555555";
  const overflowId = "77777777-2222-4333-8444-555555555555";
  fs.writeFileSync(path.join(desktopSessionsDir, `local_${activeId}.json`), JSON.stringify({
    sessionId: `local_${activeId}`,
    cliSessionId: activeId,
    preClearCliSessionId: preClearId,
    overflowCliSessionIds: [overflowId],
    cwd: "/tmp/app",
    title: "主会话",
    lastActivityAt: Date.now() + 60_000,
  }));
  writeTranscript(path.join(projectsDir, `${preClearId}.jsonl`), { sessionId: preClearId, cwd: "/tmp/app", prompt: "清空前记录" });
  writeTranscript(path.join(projectsDir, `${overflowId}.jsonl`), { sessionId: overflowId, cwd: "/tmp/app", prompt: "溢出前记录" });

  const opts = { cliDir, desktopSessionsDir, desktopCodeDir, checkAlive: () => false };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "https://claude.ai");
    if (handleSessionHandoffRequest(req, res, url, opts)) return;
    res.writeHead(404);
    res.end();
  });
  const srv = await listen(server);
  try {
    // 1. preClearCliSessionId 与 overflowCliSessionIds 已被索引，绝不生成幽灵 local_*.json
    const engine = createLiveSyncEngine(opts);
    const syncRes = engine.syncOnce();
    assert.equal(syncRes.cliImported, 0);
    assert.ok(!fs.existsSync(path.join(desktopSessionsDir, `local_${preClearId}.json`)));
    assert.ok(!fs.existsSync(path.join(desktopSessionsDir, `local_${overflowId}.json`)));

    // 2. 跨站 / Origin: null 沙箱 iframe 请求必须被 403 拒绝
    for (const headers of [
      { origin: "null" },
      { origin: "https://evil.example" },
      { "sec-fetch-site": "cross-site", origin: "https://claude.ai" },
    ]) {
      const blocked = await fetch(`${srv.origin}${SESSION_HANDOFF_PREFIX}api/resume-in-terminal`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ sessionId: `local_${activeId}` }),
      });
      assert.equal(blocked.status, 403);
    }

    // 3. 合法同源 https://claude.ai + sec-fetch-site: same-origin 放行
    const allowed = await fetch(`${srv.origin}${SESSION_HANDOFF_PREFIX}api/sessions`, {
      headers: { origin: "https://claude.ai", "sec-fetch-site": "same-origin" },
    });
    assert.equal(allowed.status, 200);
  } finally {
    await close(srv.server);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
