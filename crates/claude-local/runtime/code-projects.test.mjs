import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import {
  channelIdForUuid,
  computeNextRunAt,
  createCodeProjectsService,
  cronMatchesDate,
  encodeBase58Uuid,
  makeMessageId,
  normalizeCronExpression,
  resolveProjectByKey,
  uuidFromChannelId,
} from "./code-projects.mjs";

/**
 * 写入一个确定性本地 mock `claude` CLI 脚本，完整模拟 Claude Code CLI 参数解析、
 * `stream-json` 输出以及通过 `--mcp-config` 真实启动 `hearthbot-mcp.mjs` 的 JSON-RPC stdio 通信。
 */
function writeMockClaudeCli(dir, logFile) {
  const scriptPath = path.join(dir, "mock-claude-cli.mjs");
  const source = `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
let mcpConfigPath = null;
let resumeId = null;
let model = null;
let effort = null;
let systemPrompt = "";
let permissionTool = null;
const addDirs = [];
let prompt = "";

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--") { prompt = argv.slice(i + 1).join(" "); break; }
  if (a === "--mcp-config") { mcpConfigPath = argv[++i]; continue; }
  if (a === "--resume") { resumeId = argv[++i]; continue; }
  if (a === "--model") { model = argv[++i]; continue; }
  if (a === "--effort") { effort = argv[++i]; continue; }
  if (a === "--add-dir") { addDirs.push(argv[++i]); continue; }
  if (a === "--append-system-prompt") { systemPrompt = argv[++i]; continue; }
  if (a === "--permission-prompt-tool") { permissionTool = argv[++i]; continue; }
  if (a === "--output-format") { i += 1; continue; }
  if (a.startsWith("-")) continue;
  prompt = a;
}

const logEntry = {
  cwd: process.cwd(),
  addDirs,
  resumeId,
  model,
  effort,
  permissionTool,
  hasMemoryInPrompt: systemPrompt.includes("PROJECT_MEM_SENTINEL"),
  baseUrl: process.env.ANTHROPIC_BASE_URL || "",
  codeConfigDir: process.env.CLAUDE_CONFIG_DIR || "",
  prompt,
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(logEntry) + "\\n");

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

async function callHearthbot(calls) {
  if (!mcpConfigPath || !calls.length) return [];
  const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
  if (cfg.mcpServers.hearthbot) {
    throw new Error("MCP server name 'hearthbot' is reserved by Claude Code CLI 2.1.358+");
  }
  const spec = cfg.mcpServers.claudemom_projects;
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...(spec.env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const pending = new Map();
  let nextId = 1;
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error("MCP timeout: " + method)), 15000);
    pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });

  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mock-cli", version: "1.0" } });
    const listed = await rpc("tools/list", {});
    const toolNames = (listed.result?.tools || []).map((t) => t.name);
    const results = [];
    for (const c of calls) {
      const res = await rpc("tools/call", { name: c.name, arguments: c.arguments });
      const text = res.result?.content?.[0]?.text || "{}";
      results.push({ name: c.name, isError: Boolean(res.result?.isError), data: JSON.parse(text), toolCount: toolNames.length });
    }
    return results;
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
  }
}

const sessionId = resumeId || ("cli_sess_" + Math.random().toString(16).slice(2, 10));
emit({ type: "system", subtype: "init", session_id: sessionId });

(async () => {
  if (prompt.includes("[SCENARIO:ORCHESTRATE]")) {
    emit({ type: "stream_event", event: { type: "message_start" } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Working on plan..." } } });
    const results = await callHearthbot([
      { name: "update_memory", arguments: { path: "MEMORY.md", content: "# Shared\\nPROJECT_MEM_SENTINEL=42\\n" } },
      { name: "start_thread", arguments: { title: "Worktree Worker", prompt: "[SCENARIO:WORKER]", worktree: true } },
    ]);
    const reply = "Coordinator started thread " + results[1].data.thread_id + " (tools=" + results[0].toolCount + ")";
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
    return;
  }

  if (prompt.includes("[SCENARIO:WORKER]")) {
    const reply = "Worker finished inside " + process.cwd();
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
    return;
  }

  if (prompt.includes("[SCENARIO:DECISION]")) {
    const [dec] = await callHearthbot([
      {
        name: "ask_decision",
        arguments: {
          question: "Which cache strategy should we ship?",
          context: "Evaluating memory footprint",
          options: [
            { label: "LRU 64MB", description: "Bounded memory", pros: ["Fast"], cons: ["Uses RAM"] },
            { label: "Disk only", description: "Zero heap overhead", pros: ["Low RAM"], cons: ["Slower"] },
          ],
        },
      },
    ]);
    const reply = "Asked decision " + dec.data.decision_id;
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
    return;
  }

  if (prompt.includes("[SCENARIO:ROUTINES_AND_ARTIFACTS]")) {
    const results = await callHearthbot([
      {
        name: "create_routine",
        arguments: {
          name: "Morning triage",
          cron_expression: "0 10 * * 1-5",
          prompt: "Check open issues",
        },
      },
      { name: "list_routines", arguments: {} },
      {
        name: "publish_project_artifact",
        arguments: {
          title: "Live Status Board",
          html: "<!doctype html><html><body><h1>Live Status Board</h1></body></html>",
          pin_as_custom_view: true,
        },
      },
      {
        name: "switch_model",
        arguments: { model: "claude-opus-4-6", effort_level: "high", scope: "both" },
      },
      {
        name: "update_project_settings",
        arguments: { description: "Updated via MCP", use_worktree: true },
      },
    ]);
    const routineId = results[0].data.routine.id;
    await callHearthbot([
      { name: "update_routine", arguments: { routine_id: routineId, enabled: false } },
    ]);
    const reply = JSON.stringify({
      routineId,
      routineCount: results[1].data.routines.length,
      artifactId: results[2].data.artifact_id,
      model: results[3].data.model,
      desc: results[4].data.channel.description,
    });
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
    return;
  }

  if (prompt.includes("[SCENARIO:PERMISSION]")) {
    const [readRes, bashRes1, bashRes2] = await callHearthbot([
      { name: "approve_tool", arguments: { tool_name: "Read", input: { file_path: "README.md" } } },
      { name: "approve_tool", arguments: { tool_name: "Bash", input: { command: "echo hi" }, description: "Run echo hi" } },
      { name: "approve_tool", arguments: { tool_name: "Bash", input: { command: "echo again" }, description: "Run echo again" } },
    ]);
    const reply = JSON.stringify({
      read: readRes.data.behavior,
      bash1: bashRes1.data.behavior,
      bash2: bashRes2.data.behavior,
    });
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
    return;
  }

  const reply = "Echo(" + (resumeId ? "resumed" : "fresh") + "): " + prompt;
  emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
  emit({ type: "result", session_id: sessionId, result: reply, is_error: false });
})().catch((err) => {
  process.stderr.write(String(err?.stack || err) + "\\n");
  process.exit(1);
});
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

function readBody(req, done) {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => done(Buffer.concat(chunks)));
}

function decodeJsonBody(_req, raw) {
  if (!raw || !raw.length) return {};
  try { return JSON.parse(raw.toString("utf8")); } catch { return {}; }
}

function json(res, obj, status = 200) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
  });
  res.end(body);
}

async function reqJson(port, reqPath, { method = "GET", body = undefined, headers = {} } = {}) {
  const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8"));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload && !headers["content-type"] ? { "content-type": "application/json" } : {}),
        ...(payload ? { "content-length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        let parsed = null;
        try { parsed = raw.length ? JSON.parse(raw.toString("utf8")) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json: parsed, text: raw.toString("utf8") });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSse(port, reqPath) {
  const events = [];
  let req;
  let resRef;
  const ready = new Promise((resolve, reject) => {
    req = http.request({
      hostname: "127.0.0.1",
      port,
      path: reqPath,
      method: "GET",
      headers: { accept: "text/event-stream" },
    }, (res) => {
      resRef = res;
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame || frame.startsWith(":")) continue;
          let event = "message";
          const dataLines = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          let data = dataLines.join("\n");
          try { data = JSON.parse(data); } catch {}
          events.push({ event, data });
        }
      });
      resolve();
    });
    req.on("error", reject);
    req.end();
  });

  return {
    ready,
    events,
    async waitFor(predicate, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await delay(30);
      }
      throw new Error(`Timed out waiting for SSE event. Seen: ${events.map((e) => e.event).join(", ")}`);
    },
    close() {
      try { req?.destroy(); } catch {}
      try { resRef?.destroy(); } catch {}
    },
  };
}

async function waitForCondition(fn, timeoutMs = 10000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let tmpDir;
let cliLogFile;
let projects;
let conversations;
let installedPlugins;
let sessionUploads;
let mockPullRequests;
let deletedProjects;
let service;
let server;
let port;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-code-projects-"));
  cliLogFile = path.join(tmpDir, "cli-invocations.jsonl");
  const mockCli = writeMockClaudeCli(tmpDir, cliLogFile);
  projects = new Map();
  conversations = new Map();
  installedPlugins = new Map([
    ["plugin_alpha", { id: "plugin_alpha", name: "Alpha Helper", description: "Helps with alpha", version: "1.2.0" }],
    ["plugin_beta", { id: "plugin_beta", name: "Beta Linter", description: "Checks lint", version: "0.9.0" }],
  ]);
  sessionUploads = new Map();
  mockPullRequests = [];
  deletedProjects = [];

  const fakeClaudeJson = path.join(tmpDir, "fake-claude.json");
  const fakeRepoAlpha = path.join(tmpDir, "repos", "demo-alpha");
  fs.mkdirSync(fakeRepoAlpha, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: fakeRepoAlpha, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/demo-org/demo-alpha.git"], { cwd: fakeRepoAlpha, stdio: "ignore" });
  const fakeRepoLocal = path.join(tmpDir, "repos", "sandbox-tool");
  fs.mkdirSync(fakeRepoLocal, { recursive: true });
  execFileSync("git", ["init", "-b", "dev"], { cwd: fakeRepoLocal, stdio: "ignore" });
  const fakePlainDir = path.join(tmpDir, "notes", "plain-notes");
  fs.mkdirSync(fakePlainDir, { recursive: true });
  const fakeCjkDir = path.join(tmpDir, "notes", "项目资料");
  fs.mkdirSync(fakeCjkDir, { recursive: true });
  const fakeUntrackedDir = path.join(tmpDir, "custom-area", "design-docs");
  fs.mkdirSync(path.join(fakeUntrackedDir, "specs"), { recursive: true });
  fs.writeFileSync(fakeClaudeJson, JSON.stringify({
    projects: {
      [fakeRepoAlpha]: {},
      [fakeRepoLocal]: {},
      [fakePlainDir]: {},
      [fakeCjkDir]: {},
      [path.join(tmpDir, "non-existent")]: {},
    },
  }));

  service = createCodeProjectsService({
    projects,
    deleteProject: (id) => {
      const proj = resolveProjectByKey(projects, id);
      if (proj) {
        projects.delete(proj.uuid);
        deletedProjects.push(proj.uuid);
      }
    },
    account: { uuid: "11111111-1111-1111-1111-111111111111", name: "Alice", email: "alice@example.com" },
    changed: () => {},
    runtime: { key: "test-local-key", model: "claude-sonnet-4-6" },
    getListeningPort: () => port,
    readSessionUpload: (id) => sessionUploads.get(id) || null,
    installedPlugins,
    conversations,
    pullRequestsProvider: () => mockPullRequests,
    stateDir: tmpDir,
    codeConfigDir: path.join(tmpDir, "isolated-code-dir"),
    claudeJsonPath: fakeClaudeJson,
    json,
    readBody,
    decodeJsonBody,
    cliPath: mockCli,
  });

  server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port || 80}`);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    if (service.handleHearthbotIpc(req, res, url)) return;
    if (service.handleRequest(req, res, url, p)) return;
    json(res, { error: "not_found" }, 404);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});

after(async () => {
  service?.shutdown();
  await new Promise((resolve) => server?.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("ID conversion and Cron matcher utilities work deterministically", () => {
  const uuid = "a1b2c3d4-e5f6-4789-abcd-0123456789ef";
  const chan = channelIdForUuid(uuid);
  assert.match(chan, /^chan_01[1-9A-HJ-NP-Za-km-z]{22}$/);
  assert.equal(chan.split("_").at(-1).length, 24);
  assert.equal(uuidFromChannelId(chan), uuid);
  // Legacy chan_<32hex> inputs remain transparently decodable & canonicalized
  assert.equal(uuidFromChannelId("chan_a1b2c3d4e5f64789abcd0123456789ef"), uuid);
  assert.equal(channelIdForUuid("chan_a1b2c3d4e5f64789abcd0123456789ef"), chan);

  const msgId = makeMessageId(chan);
  assert.ok(msgId.startsWith(`cmsg_${chan.slice(5)}_`));
  assert.ok(msgId.slice(4).startsWith(chan.slice(4)));

  const localSample = new Date(2026, 4, 15, 9, 30); // Local 2026-05-15 09:30 (Fri=5)
  const utcSample = new Date(Date.UTC(2026, 4, 15, 9, 30)); // UTC 2026-05-15 09:30 (Asia/Shanghai = 17:30)
  assert.equal(cronMatchesDate("30 9 * * *", localSample), true);
  assert.equal(cronMatchesDate("CRON_TZ=UTC */15 9-11 15 5 1,5", utcSample), true);
  assert.equal(cronMatchesDate("CRON_TZ=Asia/Shanghai 30 17 15 5 5", utcSample), true);
  assert.equal(cronMatchesDate("CRON_TZ=Asia/Shanghai 30 9 15 5 5", utcSample), false);
  assert.equal(cronMatchesDate("0 9 * * *", localSample), false);
  assert.equal(cronMatchesDate("invalid cron", localSample), false);

  assert.equal(normalizeCronExpression("0 10 * * 1-5", "Asia/Shanghai"), "CRON_TZ=Asia/Shanghai 0 10 * * 1-5");
  assert.equal(normalizeCronExpression("CRON_TZ=UTC 0 10 * * 1-5", "Asia/Shanghai"), "CRON_TZ=UTC 0 10 * * 1-5");
  const nextRun = computeNextRunAt({ enabled: true, cron_expression: "CRON_TZ=UTC 30 9 * * *" }, new Date("2026-05-15T09:00:00.000Z"));
  assert.equal(nextRun, "2026-05-15T09:30:00.000Z");
});

test("Channel CRUD, idempotency, pause/resume, config, defaults, and DELETE cascade", async () => {
  const missing = await reqJson(port, "/v1/code/channels/chan_00000000000000000000000000000000");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.resource_type, "channel");
  assert.equal(missing.json.error.reason, "not_found");

  // Idempotent create
  const c1 = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Alpha Project", topic: "Core work", client_request_id: "req-alpha-1" },
  });
  assert.equal(c1.status, 201);
  const chanId = c1.json.channel.id;
  const uuid = c1.json.channel.uuid;
  assert.match(chanId, /^chan_01[1-9A-HJ-NP-Za-km-z]{22}$/);
  assert.ok(c1.json.channel.overview_session_id.startsWith("cse_"));

  const c2 = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Alpha Duplicate", client_request_id: "req-alpha-1" },
  });
  assert.equal(c2.status, 200);
  assert.equal(c2.json.already_created, true);
  assert.equal(c2.json.channel.id, chanId);

  // Model defaults + per-channel config
  const putDef = await reqJson(port, "/v1/code/channel_model_defaults", {
    method: "PUT",
    body: { channel_session_model: "claude-opus-4-6", default_effort_level: "high" },
  });
  assert.equal(putDef.status, 200);
  assert.equal(putDef.json.defaults.channel_session_model, "claude-opus-4-6");

  const patchCfg = await reqJson(port, `/v1/code/channels/${chanId}/config`, {
    method: "PATCH",
    body: { system_prompt_addendum: "Always run tests.", permission_mode: "acceptEdits" },
  });
  assert.equal(patchCfg.status, 200);
  assert.equal(patchCfg.json.config.system_prompt_addendum, "Always run tests.");
  assert.equal(patchCfg.json.config.permission_mode, "acceptEdits");
  assert.equal(patchCfg.json.config.inherited_channel_session_model, "claude-opus-4-6");

  // Remote-control preapproval persists workspace_dir and returns confirmed folder object
  const preapp = await reqJson(port, `/v1/code/channels/${chanId}/remote-control-preapproval`, {
    method: "POST",
    body: { enabled: true, environmentId: "env_this_computer", folderPath: tmpDir },
  });
  assert.equal(preapp.status, 200);
  assert.equal(preapp.json.preapproval.folders[0].path, tmpDir);
  assert.equal(preapp.json.preapproval.folders[0].confirmed, true);
  const cfgWithDir = await reqJson(port, `/v1/code/channels/${chanId}/config`);
  assert.equal(cfgWithDir.json.config.workspace_dir, tmpDir);

  // Pause blocks posting messages with 409 channel_disabled
  const paused = await reqJson(port, `/v1/code/channels/${chanId}`, {
    method: "PATCH",
    body: { disabled: true },
  });
  assert.equal(paused.status, 200);
  assert.ok(paused.json.channel.disabled_at);

  const blockedMsg = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "Should fail while paused" },
  });
  assert.equal(blockedMsg.status, 409);
  assert.equal(blockedMsg.json.error.reason, "channel_disabled");

  const resumed = await reqJson(port, `/v1/code/channels/${chanId}`, {
    method: "PATCH",
    body: { disabled: false },
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.channel.disabled_at, undefined);

  // Add a routine & verify DELETE cleans project, files, triggers
  const trigRes = await reqJson(port, "/v1/code/triggers", {
    method: "POST",
    body: { name: "Nightly check", hearth_channel_id: chanId, cron_expression: "0 3 * * *", prompt: "Check status" },
  });
  assert.equal(trigRes.status, 201);

  const del = await reqJson(port, `/v1/code/channels/${chanId}`, { method: "DELETE" });
  assert.equal(del.status, 204);
  assert.ok(deletedProjects.includes(uuid));
  assert.equal(fs.existsSync(path.join(tmpDir, "code-projects", uuid)), false);
  const trigsAfter = await reqJson(port, "/v1/code/triggers");
  assert.equal(trigsAfter.json.data.length, 0);
});

test("Phase 1 end-to-end: Coordinator, real hearthbot MCP, git worktree worker thread, memory injection, --resume, and SSE", async () => {
  // Initialize a temporary git repository as workspace_dir
  const repoDir = path.join(tmpDir, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Alice"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "alice@example.com"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample Repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Build Project", workspace_dir: repoDir },
  });
  assert.equal(created.status, 201);
  const chanId = created.json.channel.id;
  await reqJson(port, `/v1/code/channels/${chanId}/config`, {
    method: "PATCH",
    body: { use_worktree: true },
  });

  const sse = openSse(port, `/v1/code/channels/${chanId}/messages/stream`);
  await sse.ready;
  await sse.waitFor((e) => e.event === "caught_up");

  // Prompt intentionally starts with "-" to verify `--` prevents CLI flag injection
  const post1 = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "- please run [SCENARIO:ORCHESTRATE]" },
  });
  assert.equal(post1.status, 200);

  // Verify partial reply, thread spawn, and worker completion summary on timeline
  await sse.waitFor((e) => e.event === "session_partial_reply" && e.data.text.includes("Working on plan"));
  const bound = await sse.waitFor((e) => e.event === "thread_session_bound");
  const threadId = bound.data.thread_root_id;
  assert.ok(threadId.startsWith("cmsg_"));

  const timeline = await waitForCondition(async () => {
    const res = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    const msgs = res.json.data || [];
    const hasCoordReply = msgs.some((m) => String(m.body || "").includes("Coordinator started thread"));
    const hasWorkerSummary = msgs.some((m) => String(m.body || "").includes("Worktree Worker") && String(m.body || "").includes("Worker finished inside"));
    return hasCoordReply && hasWorkerSummary ? res.json : null;
  }, 10000, "coordinator reply and worker summary");
  assert.ok(timeline.data.length >= 4);

  // Confirm thread ran in an isolated git worktree
  const threadDetail = await reqJson(port, `/v1/code/channels/${chanId}/threads/${threadId}`);
  assert.equal(threadDetail.status, 200);
  const worktreeCwd = threadDetail.json.thread.cwd;
  assert.ok(worktreeCwd && worktreeCwd.includes("worktrees"));
  assert.ok(fs.existsSync(path.join(worktreeCwd, ".git")));
  assert.match(threadDetail.json.thread.worktree_branch, /^claude-project-[0-9a-f]{10}$/);

  // Follow-up message verifies --resume AND shared MEMORY.md injection into system prompt
  await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "Follow up check" },
  });
  await waitForCondition(async () => {
    const res = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    return (res.json.data || []).some((m) => String(m.body || "").includes("Echo(resumed): Follow up check"));
  }, 10000, "resumed coordinator reply");

  const logs = fs.readFileSync(cliLogFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const followUpLog = logs.find((entry) => entry.prompt === "Follow up check");
  assert.ok(followUpLog, "expected follow-up CLI invocation log");
  assert.ok(followUpLog.resumeId && followUpLog.resumeId.startsWith("cli_sess_"));
  assert.equal(followUpLog.hasMemoryInPrompt, true);
  assert.equal(followUpLog.codeConfigDir, path.join(tmpDir, "isolated-code-dir"));

  // Rename, resolve, and delete thread (verifying git worktree cleanup)
  const renamed = await reqJson(port, `/v1/code/channels/${chanId}/threads/${threadId}`, {
    method: "PATCH",
    body: { display_name: "Renamed Worker", resolved: true },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.message.display_name, "Renamed Worker");
  assert.ok(renamed.json.message.resolved_at);

  const deletedThread = await reqJson(port, `/v1/code/channels/${chanId}/threads/${threadId}`, {
    method: "DELETE",
  });
  assert.equal(deletedThread.status, 200);
  assert.equal(fs.existsSync(worktreeCwd), false);

  sse.close();
});

test("Phase 2: Interactive decision cards trigger automatic follow-up on user selection", async () => {
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Decision Project" },
  });
  const chanId = created.json.channel.id;

  await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "[SCENARIO:DECISION]" },
  });

  const decisionId = await waitForCondition(async () => {
    const tl = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    for (const m of tl.json.data || []) {
      if (m.server_notice && typeof m.body === "string") {
        try {
          const parsed = JSON.parse(m.body);
          if (parsed.kind === "activity" && parsed.tool === "ask_decision" && parsed.decision?.options?.length === 2) {
            return m.id;
          }
        } catch {}
      }
    }
    return null;
  }, 10000, "decision card");

  const chosen = await reqJson(port, `/v1/code/channels/${chanId}/decisions/${decisionId}/choose`, {
    method: "POST",
    body: { option_index: 1 },
  });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.json.already_decided, false);
  assert.equal(chosen.json.option_index, 1);

  const dup = await reqJson(port, `/v1/code/channels/${chanId}/decisions/${decisionId}/choose`, {
    method: "POST",
    body: { option_index: 0 },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.already_decided, true);
  assert.equal(dup.json.option_index, 1);

  // Follow-up turn echoes the user's chosen option label ("Disk only")
  await waitForCondition(async () => {
    const tl = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    return (tl.json.data || []).some((m) => String(m.body || "").includes("Disk only"));
  }, 10000, "decision follow-up turn");
});

test("Phase 2: Tool permission approval blocks for Bash, resolves via control_response, caches always-allow, and updates model/effort", async () => {
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Permission Project" },
  });
  const chanId = created.json.channel.id;
  const coordSid = created.json.channel.overview_session_id;

  await reqJson(port, `/v1/code/channels/${chanId}/config`, {
    method: "PATCH",
    body: { permission_mode: "manual" },
  });

  const sse = openSse(port, `/v1/code/channels/${chanId}/messages/stream`);
  await sse.ready;
  await sse.waitFor((e) => e.event === "caught_up");

  await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "[SCENARIO:PERMISSION]" },
  });

  const actionEvent = await sse.waitFor(
    (e) => e.event === "session_requires_action" && Array.isArray(e.data.pending_actions) && e.data.pending_actions.length === 1,
    10000,
  );
  const pending = actionEvent.data.pending_actions[0];
  assert.equal(pending.tool_name, "Bash");

  const sessState = await reqJson(port, `/v1/code/sessions/${coordSid}`);
  assert.equal(sessState.status, 200);
  assert.equal(sessState.json.session.worker_status, "requires_action");

  // Approve with updatedPermissions so the second Bash call auto-approves without prompting again
  const approveRes = await reqJson(port, `/v1/code/sessions/${coordSid}/events`, {
    method: "POST",
    body: {
      events: [
        {
          payload: {
            type: "control_response",
            response: {
              request_id: pending.request_id,
              response: {
                behavior: "allow",
                updatedPermissions: [{ type: "toolAlwaysAllow", tool: "Bash" }],
              },
            },
          },
        },
        {
          payload: {
            type: "control_request",
            request: { subtype: "set_model", model: "claude-opus-4-6" },
          },
        },
        {
          payload: {
            type: "control_request",
            request: { subtype: "apply_flag_settings", settings: { effortLevel: "max" } },
          },
        },
      ],
    },
  });
  assert.equal(approveRes.status, 200);

  await waitForCondition(async () => {
    const tl = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    return (tl.json.data || []).some((m) => String(m.body || "").includes('"bash2":"allow"'));
  }, 10000, "permission scenario completion");

  const eventsLog = await reqJson(port, `/v1/code/sessions/${coordSid}/events`);
  assert.equal(eventsLog.status, 200);
  assert.ok(eventsLog.json.data.length > 0);

  const cfgAfter = await reqJson(port, `/v1/code/channels/${chanId}/config`);
  assert.equal(cfgAfter.json.config.channel_session_model, "claude-opus-4-6");
  assert.equal(cfgAfter.json.config.default_effort_level, "max");

  sse.close();
});

test("Phase 2: Memory CRUD, filestore upload + project files with path-jail, routines, and IPC auth hardening", async () => {
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Storage & Security Project" },
  });
  const chanId = created.json.channel.id;

  // 1. Memory CRUD + precondition + traversal guard
  const memCreate = await reqJson(port, `/v1/code/memory/channel/${chanId}`, {
    method: "POST",
    body: { path: "notes/arch.md", content: "v1", precondition: { type: "not_exists" } },
  });
  assert.equal(memCreate.status, 201);
  const memId = memCreate.json.id;

  const memDup = await reqJson(port, `/v1/code/memory/channel/${chanId}`, {
    method: "POST",
    body: { path: "notes/arch.md", content: "v2", precondition: { type: "not_exists" } },
  });
  assert.equal(memDup.status, 409);

  const memBadPath = await reqJson(port, `/v1/code/memory/channel/${chanId}`, {
    method: "POST",
    body: { path: "../escape.md", content: "nope" },
  });
  assert.equal(memBadPath.status, 400);

  const memUpd = await reqJson(port, `/v1/code/memory/channel/${chanId}/${memId}`, {
    method: "PUT",
    body: { content: "v2-updated" },
  });
  assert.equal(memUpd.status, 200);
  assert.equal(memUpd.json.content, "v2-updated");

  const memList = await reqJson(port, `/v1/code/channels/${chanId}/memories`);
  assert.equal(memList.status, 200);
  assert.equal(memList.json.data.length, 1);

  const memDel = await reqJson(port, `/v1/code/memory/channel/${chanId}/${memId}`, { method: "DELETE" });
  assert.equal(memDel.status, 200);

  // 2. Filestore staging + project files CRUD + path jail + cross-site rejection
  const begin = await reqJson(port, `/v1/code/channels/${chanId}/files:beginUpload`, {
    method: "POST",
    body: {},
  });
  assert.equal(begin.status, 200);
  const uploadToken = begin.json.upload_token;

  const boundary = "----CodeProjectsBoundary";
  const multipart = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="params"\r\n\r\n` +
    `${JSON.stringify({ path: "staged-spec.md" })}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="spec.md"\r\n` +
    `Content-Type: text/markdown\r\n\r\n` +
    `# Project Spec\nHello local files\r\n` +
    `--${boundary}--\r\n`,
    "utf8",
  );

  // Cross-site Origin must be rejected
  const crossOriginUpload = await reqJson(port, "/v1/filestore/fs/createFile", {
    method: "POST",
    body: multipart,
    headers: {
      authorization: `Bearer ${uploadToken}`,
      origin: "https://evil.example",
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
  });
  assert.equal(crossOriginUpload.status, 403);

  const staged = await reqJson(port, "/v1/filestore/fs/createFile", {
    method: "POST",
    body: multipart,
    headers: {
      authorization: `Bearer ${uploadToken}`,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
  });
  assert.equal(staged.status, 200);
  assert.equal(staged.json.path, "staged-spec.md");

  const written = await reqJson(port, `/v1/code/channels/${chanId}/files:write`, {
    method: "POST",
    body: { files: [{ path: "docs/spec.md", staged_upload_path: "staged-spec.md" }] },
  });
  assert.equal(written.status, 200);
  assert.equal(written.json.results[0].ok, true);

  const opened = await reqJson(port, `/v1/code/channels/${chanId}/files:open`, {
    method: "POST",
    body: { path: "docs/spec.md" },
  });
  assert.equal(opened.status, 200);
  assert.ok(opened.json.content.includes("Hello local files"));

  const moved = await reqJson(port, `/v1/code/channels/${chanId}/files:move`, {
    method: "POST",
    body: { from_path: "docs/spec.md", to_path: "docs/final.md" },
  });
  assert.equal(moved.status, 200);

  const escapeFile = await reqJson(port, `/v1/code/channels/${chanId}/files:open`, {
    method: "POST",
    body: { path: "../../etc/passwd" },
  });
  assert.equal(escapeFile.status, 404);

  const escapeMkdir = await reqJson(port, `/v1/code/channels/${chanId}/files:mkdir`, {
    method: "POST",
    body: { path: "../escape-dir" },
  });
  assert.equal(escapeMkdir.status, 400);

  const usage = await reqJson(port, `/v1/code/channels/${chanId}/files/usage`);
  assert.equal(usage.status, 200);
  assert.equal(usage.json.file_count, 1);

  const delFile = await reqJson(port, `/v1/code/channels/${chanId}/files:delete`, {
    method: "POST",
    body: { path: "docs/final.md" },
  });
  assert.equal(delFile.status, 200);

  // 3. Channel-scoped routine CRUD
  const rCreate = await reqJson(port, `/v1/code/channels/${chanId}/routines`, {
    method: "POST",
    body: { name: "Daily standup", cron_expression: "0 10 * * 1-5", prompt: "Summarize progress" },
  });
  assert.equal(rCreate.status, 201);
  const rList = await reqJson(port, `/v1/code/channels/${chanId}/routines`);
  assert.equal(rList.json.data.length, 1);
  const rDel = await reqJson(port, `/v1/code/channels/${chanId}/routines/${rCreate.json.routine.id}`, {
    method: "DELETE",
  });
  assert.equal(rDel.status, 200);

  // 4. Hearthbot IPC auth hardening: reject missing token, wrong token, or any Origin header
  const noAuth = await reqJson(port, "/__claude_local/hearthbot/list_threads", {
    method: "POST",
    body: { channel_id: chanId },
  });
  assert.equal(noAuth.status, 403);

  const badAuth = await reqJson(port, "/__claude_local/hearthbot/list_threads", {
    method: "POST",
    headers: { authorization: "Bearer wrong-token" },
    body: { channel_id: chanId },
  });
  assert.equal(badAuth.status, 403);

  const withOrigin = await reqJson(port, "/__claude_local/hearthbot/list_threads", {
    method: "POST",
    headers: {
      authorization: `Bearer ${service.ipcToken}`,
      origin: "https://claude.ai",
    },
    body: { channel_id: chanId },
  });
  assert.equal(withOrigin.status, 403);
});

test("Settings audit: owner permissions, official /memories paths, local git repos, BYOC envs, worker/restart, usage, and flat session view", async () => {
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Audit Project" },
  });
  assert.equal(created.status, 201);
  const chan = created.json.channel;
  const chanId = chan.id;
  // Owner relation unlocks Pause / Archive / Delete; disabled_by_plan=false prevents plan composer gate
  assert.ok(chan.caller_relations.includes("owner"));
  assert.equal(chan.membership.role, "owner");
  assert.equal(chan.disabled_by_plan, false);

  // 1. Official Memory routes: /memories & /member/memories, leading slash, no next_page when done, POST update + sha256 precondition
  const listEmpty = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories?limit=100`);
  assert.equal(listEmpty.status, 200);
  assert.deepEqual(listEmpty.json.data, []);
  assert.equal(Object.hasOwn(listEmpty.json, "next_page"), false);

  const createdMem = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories`, {
    method: "POST",
    body: { path: "/MEMORY.md", content: "Initial notes", precondition: { type: "not_exists" } },
  });
  assert.equal(createdMem.status, 201);
  assert.equal(createdMem.json.path, "/MEMORY.md");
  const memId = createdMem.json.id;
  const sha1 = createdMem.json.content_sha256;

  // Stale sha must conflict with 409; matching sha updates via POST
  const staleUpdate = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories/${memId}`, {
    method: "POST",
    body: { content: "Overwrite", precondition: { type: "content_sha256", content_sha256: "wrong-sha" } },
  });
  assert.equal(staleUpdate.status, 409);

  const okUpdate = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories/${memId}`, {
    method: "POST",
    body: { content: "Updated notes", precondition: { type: "content_sha256", content_sha256: sha1 } },
  });
  assert.equal(okUpdate.status, 200);
  assert.equal(okUpdate.json.content, "Updated notes");
  const sha2 = okUpdate.json.content_sha256;

  // Member private memory is isolated from shared memory
  const memberMem = await reqJson(port, `/v1/code/memory/channel/${chanId}/member/memories`, {
    method: "POST",
    body: { path: "/MEMORY.md", content: "Personal only" },
  });
  assert.equal(memberMem.status, 201);
  const sharedRead = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories/${memId}`);
  assert.equal(sharedRead.json.content, "Updated notes");

  // Delete requires matching expected_content_sha256 when provided
  const badDel = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories/${memId}?expected_content_sha256=bad`, {
    method: "DELETE",
  });
  assert.equal(badDel.status, 409);
  const okDel = await reqJson(port, `/v1/code/memory/channel/${chanId}/memories/${memId}?expected_content_sha256=${sha2}`, {
    method: "DELETE",
  });
  assert.equal(okDel.status, 200);

  // 2. Local Git repo discovery & GitHub auth + access checks (official { repo, status } wrapper & plain search array)
  const ghAuth = await reqJson(port, "/api/organizations/org-1/sync/github/auth");
  assert.equal(ghAuth.status, 200);
  assert.equal(ghAuth.json.is_authenticated, true);

  const reposRes = await reqJson(port, "/api/organizations/org-1/code/repos?page=1&per_page=100&skip_status=true");
  assert.equal(reposRes.status, 200);
  assert.equal(reposRes.json.is_complete, true);
  assert.ok(reposRes.json.repos.length >= 2);
  // Mirror exact ca54c23ee / cbad31c92 destructuring (`{ repo, status }` -> `repo.owner.login/repo.name`)
  const slugs = reposRes.json.repos.map(({ repo, status }) => {
    assert.equal(status.app_installed, true);
    return `${repo.owner.login}/${repo.name}`;
  });
  assert.ok(slugs.includes("demo-org/demo-alpha"));
  assert.ok(slugs.includes("local/sandbox-tool"));
  assert.ok(slugs.includes("local/plain-notes"));
  // Non-ASCII folder name receives a valid ASCII slug matching frontend G8 regex [A-Za-z0-9._-]+
  const cjkSearch = await reqJson(port, `/api/organizations/org-1/code/repos/search?q=${encodeURIComponent("项目资料")}`);
  assert.equal(cjkSearch.status, 200);
  assert.equal(cjkSearch.json.length, 1);
  assert.equal(cjkSearch.json[0].repo.owner.login, "local");
  assert.match(cjkSearch.json[0].repo.name, /^[A-Za-z0-9._-]+$/);

  // Direct local path search discovers untracked non-Git folder and completes immediate child directories
  const untrackedPath = path.join(tmpDir, "custom-area", "design-docs");
  const directPathSearch = await reqJson(port, `/api/organizations/org-1/code/repos/search?q=${encodeURIComponent(untrackedPath)}`);
  assert.equal(directPathSearch.status, 200);
  assert.ok(directPathSearch.json.some((e) => e.repo.full_name === "local/design-docs"));
  const childBrowse = await reqJson(port, `/api/organizations/org-1/code/repos/search?q=${encodeURIComponent(`${untrackedPath}/`)}`);
  assert.equal(childBrowse.status, 200);
  assert.ok(childBrowse.json.some((e) => e.repo.full_name === "local/specs"));

  // Binding a non-Git local folder + second local dir updates workspace_dir & source_dir_map and passes --add-dir
  const nonGitPatch = await reqJson(port, `/v1/code/channels/${chanId}/config`, {
    method: "PATCH",
    body: {
      default_source_urls: ["https://github.com/local/design-docs", "https://github.com/local/plain-notes"],
    },
  });
  assert.equal(nonGitPatch.status, 200);
  assert.equal(nonGitPatch.json.config.workspace_dir, untrackedPath);

  const cliLogsBefore = fs.existsSync(cliLogFile) ? fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const nonGitMsg = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "Check plain local folder" },
  });
  assert.equal(nonGitMsg.status, 200);
  await waitForCondition(async () => {
    if (!fs.existsSync(cliLogFile)) return false;
    const lines = fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean);
    return lines.length > cliLogsBefore;
  }, 10000, "non-git folder CLI invocation");
  const lastInvocation = JSON.parse(fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).at(-1));
  assert.equal(fs.realpathSync(lastInvocation.cwd), fs.realpathSync(untrackedPath));
  assert.ok(lastInvocation.addDirs.some((d) => fs.realpathSync(d) === fs.realpathSync(path.join(tmpDir, "notes", "plain-notes"))));
  const alphaEntry = reposRes.json.repos.find((e) => e.repo.full_name === "demo-org/demo-alpha");
  assert.equal(alphaEntry.repo.default_branch, "main");
  assert.equal(alphaEntry.repo.visibility, "private");
  assert.equal(alphaEntry.repo.permissions.push, true);

  // Page 2 beyond total returns empty + is_complete=true
  const reposPage2 = await reqJson(port, "/api/organizations/org-1/code/repos?page=2&per_page=100");
  assert.equal(reposPage2.status, 200);
  assert.deepEqual(reposPage2.json.repos, []);
  assert.equal(reposPage2.json.is_complete, true);

  // Search returns a plain Array<{ repo, status }> (matching c46118807 / cbf215181)
  const searchRes = await reqJson(port, "/api/organizations/org-1/code/repos/search?q=sandbox");
  assert.equal(searchRes.status, 200);
  assert.equal(Array.isArray(searchRes.json), true);
  assert.equal(searchRes.json.length, 1);
  assert.equal(`${searchRes.json[0].repo.owner.login}/${searchRes.json[0].repo.name}`, "local/sandbox-tool");
  assert.equal(searchRes.json[0].status.app_installed, true);

  const singleRepo = await reqJson(port, "/api/organizations/org-1/code/repos/demo-org/demo-alpha");
  assert.equal(singleRepo.status, 200);
  assert.equal(singleRepo.json.repo.owner.login, "demo-org");
  assert.equal(singleRepo.json.status.app_installed, true);

  // Batched member lookup endpoints return valid { data: [...] } arrays
  const dispInfo = await reqJson(port, "/api/organizations/org-1/members/display_info?account_uuids[]=11111111-1111-1111-1111-111111111111");
  assert.equal(dispInfo.status, 200);
  assert.equal(dispInfo.json.data[0].account_uuid, "11111111-1111-1111-1111-111111111111");
  const membersV2 = await reqJson(port, "/api/organizations/org-1/members_v2?limit=1&types[]=member");
  assert.equal(membersV2.status, 200);
  assert.equal(membersV2.json.data[0].member.account.uuid, "11111111-1111-1111-1111-111111111111");

  const accessRes = await reqJson(port, "/v1/code/github/check-repository-access", {
    method: "POST",
    body: { repos: ["demo-org/demo-alpha"], level: "push" },
  });
  assert.equal(accessRes.status, 200);
  assert.equal(accessRes.json.github_account_linked, true);
  assert.equal(accessRes.json.results[0].outcome, "REPOSITORY_ACCESS_OUTCOME_ALLOWED");

  // Installations status must report any_active=true & setup_step="ready" so the Finish GitHub Setup modal never pops up
  const installStatus = await reqJson(port, "/v1/code/github/org-connection/installations-status?include_viewer_install_probe=true");
  assert.equal(installStatus.status, 200);
  assert.equal(installStatus.json.any_active, true);
  assert.equal(installStatus.json.setup_step, "ready");
  assert.equal(installStatus.json.sso_hidden, false);
  assert.equal(installStatus.json.installations[0].status, "active");

  // 3. Binding default_source_urls via /config persists inside response.config AND binds workspace_dir to disk repo
  const cfgPatch = await reqJson(port, `/v1/code/channels/${chanId}/config`, {
    method: "PATCH",
    body: {
      default_source_urls: ["https://github.com/demo-org/demo-alpha"],
      default_environment_id: "env_this_computer",
      memory_sensitive_filter: true,
    },
  });
  assert.equal(cfgPatch.status, 200);
  assert.equal(cfgPatch.json.config.default_environment_id, "env_this_computer");
  assert.deepEqual(cfgPatch.json.config.default_source_urls, ["https://github.com/demo-org/demo-alpha"]);
  assert.equal(cfgPatch.json.config.memory_sensitive_filter, true);
  assert.equal(cfgPatch.json.config.workspace_dir, path.join(tmpDir, "repos", "demo-alpha"));

  // 4. Local BYOC environments provider
  const privEnvs = await reqJson(port, "/v1/environment_providers/private/organizations/org-1/environments?limit=100");
  assert.equal(privEnvs.status, 200);
  assert.ok(privEnvs.json.environments.some((e) => e.environment_id === "env_this_computer" && e.kind === "byoc" && e.state === "active"));

  const newEnv = await reqJson(port, "/v1/environments", {
    method: "POST",
    body: { name: "Custom Local Env" },
  });
  assert.equal(newEnv.status, 201);
  assert.equal(newEnv.json.kind, "byoc");
  assert.equal(newEnv.json.state, "active");

  // 5. Worker restart, usage, flat+wrapped session view, search, and custom views CRUD
  const restartRes = await reqJson(port, `/v1/code/channels/${chanId}/worker/restart`, {
    method: "POST",
    body: {},
  });
  assert.equal(restartRes.status, 200);
  assert.equal(restartRes.json.recycled, true);

  const usageRes = await reqJson(port, `/v1/code/channels/${chanId}/usage`);
  assert.equal(usageRes.status, 200);
  assert.equal(typeof usageRes.json.totals.input_tokens, "number");
  assert.equal(usageRes.json.truncated, false);

  const sessRes = await reqJson(port, `/v1/code/sessions/${chan.overview_session_id}`);
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.json.id, chan.overview_session_id);
  assert.equal(sessRes.json.session_status, "idle");
  assert.equal(sessRes.json.session_context.model, "claude-opus-4-6");
  assert.equal(sessRes.json.session.id, chan.overview_session_id);

  // Frontend normalizes cse_* -> session_* via wG(); backend must resolve both prefixes transparently
  const normalizedOverviewId = chan.overview_session_id.replace(/^cse_/, "session_");
  const normSessRes = await reqJson(port, `/v1/code/sessions/${normalizedOverviewId}`);
  assert.equal(normSessRes.status, 200);
  assert.equal(normSessRes.json.id, chan.overview_session_id);

  // Scoped /v1/code/sessions?hearth_channel_id=... returns coordinator + thread sessions for Usage tab
  const scopedSessions = await reqJson(port, `/v1/code/sessions?hearth_channel_id=${chanId}`);
  assert.equal(scopedSessions.status, 200);
  assert.ok(Array.isArray(scopedSessions.json.data));
  assert.ok(scopedSessions.json.data.some((s) => s.id === chan.overview_session_id));

  const cv = await reqJson(port, `/v1/code/channels/${chanId}/custom_views`, {
    method: "POST",
    body: { title: "Sprint Board" },
  });
  assert.equal(cv.status, 201);
  const cvPatch = await reqJson(port, `/v1/code/channels/${chanId}/custom_views/${cv.json.custom_view.id}`, {
    method: "PATCH",
    body: { title: "Release Board" },
  });
  assert.equal(cvPatch.status, 200);
  assert.equal(cvPatch.json.custom_view.title, "Release Board");
  const cvDel = await reqJson(port, `/v1/code/channels/${chanId}/custom_views/${cv.json.custom_view.id}`, {
    method: "DELETE",
  });
  assert.equal(cvDel.status, 200);

  const hb = await reqJson(port, "/v1/code/sessions/heartbeat_check", { method: "POST", body: {} });
  assert.equal(hb.status, 200);
  assert.equal(hb.json.alive, true);
  const notifSum = await reqJson(port, "/v1/code/notifications/summary");
  assert.equal(notifSum.status, 200);
  assert.equal(notifSum.json.unread_count, 0);
});

test("Full parity P0+P1: channel-scoped cmsg IDs + legacy migration, official ask_decision schema, attachments injection, routines MCP + TZ, artifacts/custom views + Range 206, and permission parity", async () => {
  // 1. Legacy state migration: pre-seed disk state with old non-scoped cmsg_* IDs
  const legacyUuid = "22222222-3333-4444-8555-666666666666";
  const legacyChanId = channelIdForUuid(legacyUuid);
  const legacyDir = path.join(tmpDir, "code-projects", legacyUuid);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({
    uuid: legacyUuid,
    coordinatorSessionId: "cse_legacycoord0001",
    welcomeId: "cmsg_legacywelcome0001",
    messages: [{ id: "cmsg_legacymsg0001", channel_id: legacyChanId, thread_root_id: "cmsg_legacymsg0001", in_timeline: true, created_at: "2026-05-01T00:00:00.000Z", body: "Legacy hello" }],
    threads: {
      cmsg_legacythread0001: {
        id: "cmsg_legacythread0001",
        sessionId: "cse_legacythread0001",
        title: "Legacy Thread",
        openingBody: "Old thread",
        createdAt: "2026-05-01T00:00:00.000Z",
        lastActivityAt: "2026-05-01T00:00:00.000Z",
        messages: [{ id: "cmsg_legacyreply0001", channel_id: legacyChanId, thread_root_id: "cmsg_legacythread0001", in_timeline: false, created_at: "2026-05-01T00:00:01.000Z", body: "Legacy reply" }],
      },
    },
    decisions: {},
  }));
  projects.set(legacyUuid, {
    uuid: legacyUuid,
    name: "Legacy Migrated",
    description: "",
    prompt_template: "",
    is_private: true,
    is_starred: false,
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-01T00:00:00.000Z",
    archived_at: null,
    settings: {},
    docs: [],
    files: [],
  });

  const migratedThreads = await reqJson(port, `/v1/code/channels/${legacyChanId}/threads`);
  assert.equal(migratedThreads.status, 200);
  assert.equal(migratedThreads.json.data.length, 1);
  const migratedTid = migratedThreads.json.data[0].id;
  assert.ok(migratedTid.slice(4).startsWith(legacyChanId.slice(4)), `expected channel-scoped thread id, got ${migratedTid}`);
  assert.ok(Array.isArray(migratedThreads.json.sections));

  // ?thread_id= on /timeline returns the thread root & replies
  const threadTimeline = await reqJson(port, `/v1/code/channels/${legacyChanId}/timeline?thread_id=${encodeURIComponent(migratedTid)}`);
  assert.equal(threadTimeline.status, 200);
  assert.equal(threadTimeline.json.root.id, migratedTid);
  assert.equal(threadTimeline.json.data.length, 1);
  assert.ok(threadTimeline.json.data[0].id.slice(4).startsWith(legacyChanId.slice(4)));

  // 2. Fresh project for P0-2, P1-1, P1-2, P1-3, P1-4
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "Full Parity Project" },
  });
  assert.equal(created.status, 201);
  const chanId = created.json.channel.id;

  // P0-2: Official ask_decision schema (consequence required, label <=40, max 4 options, top-level integer recommended, open: true->false)
  const decIpc = await reqJson(port, "/__claude_local/hearthbot/ask_decision", {
    method: "POST",
    headers: { authorization: `Bearer ${service.ipcToken}` },
    body: {
      channel_id: chanId,
      session_id: created.json.channel.overview_session_id,
      arguments: {
        question: "Pick storage engine",
        context: "Need fast local persistence",
        reason: "SQLite has zero setup",
        options: [
          { label: "SQLite WAL mode with very very very very long label beyond 40 chars", description: "Fast local SQL", recommended: true },
          { label: "JSON files", pros: ["Simple"], cons: ["No indexes"] },
          { label: "Option 3", consequence: "Third choice" },
          { label: "Option 4", consequence: "Fourth choice" },
          { label: "Option 5 overflow", consequence: "Should be dropped" },
        ],
      },
    },
  });
  assert.equal(decIpc.status, 200);
  const decId = decIpc.json.decision_id;
  assert.ok(decId.slice(4).startsWith(chanId.slice(4)));
  const tlDec = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
  const decRow = tlDec.json.data.find((m) => m.id === decId);
  const decPayload = JSON.parse(decRow.body).decision;
  assert.equal(decPayload.options.length, 4);
  assert.ok(decPayload.options[0].label.length <= 40);
  assert.equal(decPayload.options[0].consequence, "Fast local SQL");
  assert.ok(decPayload.options[1].consequence.length > 0);
  assert.equal(decPayload.recommended, 0);
  assert.equal(decPayload.reason, "SQLite has zero setup");
  assert.equal(decRow.card_state.open, true);

  // P1-1: Composer attachment upload -> POST /messages -> CLI sees content & --add-dir -> GET /attachments/:id/content -> DELETE
  const boundary = "----ParityAttBoundary";
  const attBody = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="params"\r\n\r\n` +
    `${JSON.stringify({ path: "notes-upload.txt" })}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="notes-upload.txt"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `SECRET_ATTACHMENT_SENTINEL=999\r\n` +
    `--${boundary}--\r\n`,
    "utf8",
  );
  const staged = await reqJson(port, "/v1/filestore/fs/createFile", {
    method: "POST",
    body: attBody,
    headers: {
      authorization: `Bearer ${chanId}`,
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
  });
  assert.equal(staged.status, 200);
  assert.equal(staged.json.staged_upload_path, "notes-upload.txt");
  assert.equal(staged.json.file_id, "notes-upload.txt");

  const cliLinesBefore = fs.existsSync(cliLogFile) ? fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const msgWithAtt = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: {
      body: "Inspect the attached note",
      attachments: [{ staged_upload_path: staged.json.staged_upload_path, filename: "notes-upload.txt", mime_type: "text/plain" }],
    },
  });
  assert.equal(msgWithAtt.status, 200);
  assert.ok(msgWithAtt.json.message_id.slice(4).startsWith(chanId.slice(4)));
  const attId = msgWithAtt.json.message.attachments[0].id;
  assert.ok(attId.startsWith("att_"));

  await waitForCondition(() => {
    if (!fs.existsSync(cliLogFile)) return false;
    const lines = fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean);
    return lines.length > cliLinesBefore;
  }, 10000, "attachment CLI turn");
  const attCliLog = JSON.parse(fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).at(-1));
  assert.ok(attCliLog.prompt.includes("SECRET_ATTACHMENT_SENTINEL=999"));
  assert.ok(attCliLog.prompt.includes("<attached-files>"));
  assert.ok(attCliLog.addDirs.some((d) => d.includes("attachments")));

  const attList = await reqJson(port, `/v1/code/channels/${chanId}/attachments`);
  assert.equal(attList.status, 200);
  assert.equal(attList.json.data.length, 1);
  const attContent = await reqJson(port, `/v1/code/channels/${chanId}/attachments/${attId}/content?direct_download=true`);
  assert.equal(attContent.status, 200);
  assert.equal(attContent.json.type, "content");
  assert.ok(Buffer.from(attContent.json.data, "base64").toString("utf8").includes("SECRET_ATTACHMENT_SENTINEL=999"));

  // P1-2 + P1-3 + P2-5 via real hearthbot-mcp.mjs: routines MCP, publish_project_artifact, switch_model, update_project_settings
  const mcpTurn = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: { body: "[SCENARIO:ROUTINES_AND_ARTIFACTS]" },
  });
  assert.equal(mcpTurn.status, 200);
  const mcpReply = await waitForCondition(async () => {
    const tl = await reqJson(port, `/v1/code/channels/${chanId}/timeline`);
    const hit = tl.json.data.find((m) => !m.server_notice && typeof m.body === "string" && m.body.includes("artifactId"));
    return hit ? JSON.parse(hit.body) : null;
  }, 15000, "routines and artifacts MCP turn");

  assert.equal(mcpReply.routineCount, 1);
  assert.match(mcpReply.artifactId, /^[0-9a-f-]{36}$/i);
  assert.equal(mcpReply.model, "claude-opus-4-6");
  assert.equal(mcpReply.desc, "Updated via MCP");

  // Verify routine timezone normalization & next_run_at
  const routines = await reqJson(port, `/v1/code/channels/${chanId}/routines`);
  assert.equal(routines.status, 200);
  assert.equal(routines.json.data.length, 1);
  assert.match(routines.json.data[0].cron_expression, /^CRON_TZ=\S+ 0 10 \* \* 1-5$/);
  assert.equal(routines.json.data[0].enabled, false);
  // Re-enable via PATCH and verify next_run_at is populated
  const reEnabled = await reqJson(port, `/v1/code/channels/${chanId}/routines/${mcpReply.routineId}`, {
    method: "PATCH",
    body: { enabled: true },
  });
  assert.equal(reEnabled.status, 200);
  assert.ok(typeof reEnabled.json.routine.next_run_at === "string" && reEnabled.json.routine.next_run_at.endsWith("Z"));

  // Verify project artifacts, channel.custom_views, idempotent POST /custom_views, and /attached_outputs/:id/media Range 206
  const arts = await reqJson(port, `/v1/code/channels/${chanId}/artifacts?slug=${mcpReply.artifactId}`);
  assert.equal(arts.status, 200);
  assert.equal(arts.json.data.length, 1);
  assert.equal(arts.json.truncated, false);

  const chanCheck = await reqJson(port, `/v1/code/channels/${chanId}`);
  assert.ok(chanCheck.json.custom_views.some((v) => v.artifact_id === mcpReply.artifactId));

  const mediaRange = await reqJson(port, `/v1/code/channels/${chanId}/attached_outputs/${mcpReply.artifactId}/media`, {
    headers: { range: "bytes=0-14" },
  });
  assert.equal(mediaRange.status, 206);
  assert.equal(mediaRange.text, "<!doctype html>");
  assert.ok(mediaRange.headers.etag);
  assert.ok(mediaRange.headers["content-range"].startsWith("bytes 0-14/"));

  const cvIdemp1 = await reqJson(port, `/v1/code/channels/${chanId}/custom_views`, {
    method: "POST",
    body: { title: "Idempotent View", idempotency_key: "cv-key-1", project_artifact: true },
  });
  assert.equal(cvIdemp1.status, 201);
  assert.match(cvIdemp1.json.view.artifact_id, /^[0-9a-f-]{36}$/i);
  const cvIdemp2 = await reqJson(port, `/v1/code/channels/${chanId}/custom_views`, {
    method: "POST",
    body: { title: "Idempotent View", idempotency_key: "cv-key-1", project_artifact: true },
  });
  assert.equal(cvIdemp2.status, 200);
  assert.equal(cvIdemp2.json.view.artifact_id, cvIdemp1.json.view.artifact_id);

  // Clean up attachment
  const attDel = await reqJson(port, `/v1/code/channels/${chanId}/attachments/${attId}`, { method: "DELETE" });
  assert.equal(attDel.status, 200);

  // Also test official `/api/:org/upload?store_as_is=true` -> `file_01<22-base58>` resolution & content download
  const sessUploadUuid = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  const file01Id = `file_01${encodeBase58Uuid(sessUploadUuid)}`;
  sessionUploads.set(sessUploadUuid, {
    fileUuid: sessUploadUuid,
    filename: "session-note.md",
    mimeType: "text/markdown; charset=utf-8",
    data: Buffer.from("SESSION_UPLOAD_B58_SENTINEL=777\n", "utf8"),
  });
  const cliLinesBeforeB58 = fs.existsSync(cliLogFile) ? fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const msgB58 = await reqJson(port, `/v1/code/channels/${chanId}/messages`, {
    method: "POST",
    body: {
      body: "Read session upload",
      attachments: [{ file_id: file01Id, filename: "session-note.md", mime_type: "text/markdown" }],
    },
  });
  assert.equal(msgB58.status, 200);
  assert.equal(msgB58.json.message.attachments[0].file_id, file01Id);
  await waitForCondition(() => {
    const lines = fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean);
    return lines.length > cliLinesBeforeB58;
  }, 10000, "b58 session upload CLI turn");
  const b58CliLog = JSON.parse(fs.readFileSync(cliLogFile, "utf8").trim().split("\n").filter(Boolean).at(-1));
  assert.ok(b58CliLog.prompt.includes("SESSION_UPLOAD_B58_SENTINEL=777"));
  const b58Content = await reqJson(port, `/v1/code/channels/${chanId}/attachments/${file01Id}/content`);
  assert.equal(b58Content.status, 200);
  assert.ok(b58Content.json.content.includes("SESSION_UPLOAD_B58_SENTINEL=777"));
});

test("Full parity P2: PR panel, home_sections + deep-merged own_settings, Chat & CLI thread import, project plugins, stop_thread/add_repo MCP, and 20.10192.1 endpoints", async () => {
  const created = await reqJson(port, "/v1/code/channels", {
    method: "POST",
    body: { name: "P2 Feature Project" },
  });
  assert.equal(created.status, 201);
  const chanId = created.json.channel.id;

  // 1. P2-1 PR panel with group/number filter + branch linking
  mockPullRequests = [
    { repo: "demo-org/demo-alpha", number: 42, title: "Fix auth", state: "OPEN", url: "https://github.com/demo-org/demo-alpha/pull/42", headRefName: "feat/auth", updatedAt: "2026-05-15T10:00:00Z" },
    { repo: "demo-org/demo-alpha", number: 41, title: "Old PR", state: "MERGED", url: "https://github.com/demo-org/demo-alpha/pull/41", headRefName: "feat/old", updatedAt: "2026-05-14T10:00:00Z" },
  ];
  const prsOpen = await reqJson(port, `/v1/code/channels/${chanId}/pull_requests?group=open`);
  assert.equal(prsOpen.status, 200);
  assert.equal(prsOpen.json.data.length, 1);
  assert.equal(prsOpen.json.data[0].number, 42);
  assert.equal(prsOpen.json.data[0].live, true);
  const prByNum = await reqJson(port, `/v1/code/channels/${chanId}/pull_requests?number=41`);
  assert.equal(prByNum.json.data.length, 1);
  assert.equal(prByNum.json.data[0].group, "merged");

  // 2. P2-2 home_sections CRUD + reorder + deep-merged own_settings
  const sec1 = await reqJson(port, `/v1/code/channels/${chanId}/home_sections`, {
    method: "POST",
    body: { name: "Backend", thread_ids: [] },
  });
  const sec2 = await reqJson(port, `/v1/code/channels/${chanId}/home_sections`, {
    method: "POST",
    body: { name: "Frontend", thread_ids: [] },
  });
  assert.equal(sec1.status, 201);
  assert.equal(sec2.status, 201);
  const reordered = await reqJson(port, `/v1/code/channels/${chanId}/home_sections:reorder`, {
    method: "POST",
    body: { section_ids: [sec2.json.section.id, sec1.json.section.id] },
  });
  assert.equal(reordered.status, 200);
  assert.equal(reordered.json.data[0].id, sec2.json.section.id);

  await reqJson(port, `/v1/code/channels/${chanId}/membership`, {
    method: "PATCH",
    body: { own_settings: { section_order: ["s2", "s1"], nested: { a: 1 } } },
  });
  const m2 = await reqJson(port, `/v1/code/channels/${chanId}/membership`, {
    method: "PATCH",
    body: { own_settings: { nested: { b: 2 } } },
  });
  assert.deepEqual(m2.json.own_settings.section_order, ["s2", "s1"]);
  assert.deepEqual(m2.json.own_settings.nested, { a: 1, b: 2 });

  // 3. P2-3 Thread import for BOTH Chat conversation & local Claude Code CLI JSONL session
  const chatUuid = "99999999-8888-4777-8666-555555555555";
  conversations.set(chatUuid, {
    uuid: chatUuid,
    name: "Architecture Brainstorm",
    created_at: "2026-05-10T00:00:00.000Z",
    updated_at: "2026-05-10T00:05:00.000Z",
    turns: [{ prompt: "How should we design queues?", text: "Use bounded FIFO per session.", created_at: "2026-05-10T00:00:00.000Z" }],
  });
  const checkChat = await reqJson(port, "/v1/code/channels/thread_import_check", {
    method: "POST",
    body: { source: { kind: "chat", conversation_uuid: chatUuid } },
  });
  assert.equal(checkChat.status, 200);
  assert.equal(checkChat.json.importable, true);
  assert.equal(checkChat.json.attaches, true);

  const impChat = await reqJson(port, `/v1/code/channels/${chanId}/threads:import`, {
    method: "POST",
    body: { source: { kind: "chat", conversation_uuid: chatUuid } },
  });
  assert.equal(impChat.status, 201);
  assert.ok(impChat.json.thread_root_id.slice(4).startsWith(chanId.slice(4)));
  assert.equal(impChat.json.thread.reply_count, 2);

  // Re-checking already imported chat reports moved_to_channel_id & refusal="already_moved"
  const checkMoved = await reqJson(port, "/v1/code/channels/thread_import_check", {
    method: "POST",
    body: { source: { kind: "chat", conversation_uuid: chatUuid } },
  });
  assert.equal(checkMoved.json.importable, false);
  assert.equal(checkMoved.json.refusal, "already_moved");
  assert.equal(checkMoved.json.moved_to_channel_id, chanId);
  assert.equal(checkMoved.json.moved_to_thread_id, impChat.json.thread_root_id);

  // Import local Claude Code CLI JSONL transcript
  const cliProjDir = path.join(tmpDir, "isolated-code-dir", "projects", "-tmp-demo");
  fs.mkdirSync(cliProjDir, { recursive: true });
  const cliSessId = "cli_local_import_01";
  fs.writeFileSync(
    path.join(cliProjDir, `${cliSessId}.jsonl`),
    [
      JSON.stringify({ type: "user", cwd: path.join(tmpDir, "notes", "plain-notes"), timestamp: "2026-05-11T01:00:00Z", message: { content: "Debug memory leak" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-05-11T01:01:00Z", message: { content: [{ type: "text", text: "Found retained listener." }] } }),
    ].join("\n"),
  );
  const impCli = await reqJson(port, `/v1/code/channels/${chanId}/threads:import`, {
    method: "POST",
    body: { source: { kind: "local_session", session_id: cliSessId } },
  });
  assert.equal(impCli.status, 201);
  assert.equal(impCli.json.thread.display_name, "Debug memory leak");
  assert.equal(impCli.json.thread.reply_count, 2);
  const impReport = await reqJson(port, "/v1/code/channels/thread_import_report", { method: "POST", body: { ok: true } });
  assert.equal(impReport.status, 200);

  // 4. P2-4 Project-level plugins CRUD + metadata join + include_unreviewed_plugin_ids
  const plugAdd = await reqJson(port, `/v1/code/channels/${chanId}/plugins`, {
    method: "POST",
    body: { add_plugin_ids: ["plugin_alpha"], add_default_plugin_ids: ["plugin_beta"] },
  });
  assert.equal(plugAdd.status, 200);
  assert.deepEqual(plugAdd.json.member_plugin_ids, ["plugin_alpha"]);
  assert.deepEqual(plugAdd.json.default_plugin_ids, ["plugin_beta"]);
  assert.equal(plugAdd.json.data.find((p) => p.id === "plugin_alpha").name, "Alpha Helper");

  const cfgPlug = await reqJson(port, `/v1/code/channels/${chanId}/config`);
  assert.deepEqual(cfgPlug.json.config.member_plugin_ids, ["plugin_alpha"]);
  assert.deepEqual(cfgPlug.json.config.default_plugin_ids, ["plugin_beta"]);

  const unrev = await reqJson(port, `/v1/code/channels/${chanId}?include_unreviewed_plugin_ids=true`);
  assert.deepEqual(unrev.json.unreviewed_plugin_ids, []);
  assert.ok(unrev.json.reviewed_plugin_ids.includes("plugin_alpha"));

  const plugDel = await reqJson(port, `/v1/code/channels/${chanId}/plugins/plugin_alpha`, { method: "DELETE" });
  assert.equal(plugDel.status, 200);
  assert.deepEqual(plugDel.json.member_plugin_ids, []);

  // 5. P2-5 add_repo & stop_thread MCP IPC + 20.10192.1 endpoints
  const addRepoRes = await reqJson(port, "/__claude_local/hearthbot/add_repo", {
    method: "POST",
    headers: { authorization: `Bearer ${service.ipcToken}` },
    body: {
      channel_id: chanId,
      session_id: created.json.channel.overview_session_id,
      arguments: { path_or_url: path.join(tmpDir, "notes", "plain-notes") },
    },
  });
  assert.equal(addRepoRes.status, 200);
  assert.equal(addRepoRes.json.workspace_dir, path.join(tmpDir, "notes", "plain-notes"));

  const stopRes = await reqJson(port, "/__claude_local/hearthbot/stop_thread", {
    method: "POST",
    headers: { authorization: `Bearer ${service.ipcToken}` },
    body: {
      channel_id: chanId,
      session_id: created.json.channel.overview_session_id,
      arguments: { thread_id: impChat.json.thread_root_id },
    },
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.json.ok, true);

  const privChat = await reqJson(port, `/v1/code/channels/${chanId}/private_chat/start`, { method: "POST", body: {} });
  assert.equal(privChat.status, 200);
  assert.equal(privChat.json.started, true);
  const memResetGlobal = await reqJson(port, "/v1/code/channels/memory_reset_check", { method: "POST", body: {} });
  assert.equal(memResetGlobal.status, 200);
  assert.equal(memResetGlobal.json.needs_reset, false);
  const memResetChan = await reqJson(port, `/v1/code/channels/${chanId}/memory_reset_check`, { method: "POST", body: {} });
  assert.equal(memResetChan.status, 200);
  assert.equal(memResetChan.json.needs_reset, false);
  const readGrants = await reqJson(port, `/v1/code/channels/${chanId}/read-grants`);
  assert.equal(readGrants.status, 200);
  assert.deepEqual(readGrants.json.data, []);
});
