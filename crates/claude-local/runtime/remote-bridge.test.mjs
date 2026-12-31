import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { createRemoteBridge, rewriteSystemModelHint } from "./remote-bridge.mjs";

function httpReq(port, pathname, { method = "GET", body, headers = {} } = {}) {
  const raw = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method,
      headers: {
        ...(raw ? { "content-type": "application/json", "content-length": raw.length } : {}),
        authorization: "Bearer bridge-test-token",
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json: String(res.headers["content-type"] || "").includes("json") && text ? JSON.parse(text) : null,
        });
      });
    });
    req.on("error", reject);
    req.end(raw);
  });
}

function openSse(port, pathname, headers = {}) {
  const events = [];
  let waiters = [];
  let buf = "";
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.request({ hostname: "127.0.0.1", port, path: pathname, method: "GET", headers: { authorization: "Bearer bridge-test-token", ...headers } }, (res) => {
      resolve(res.statusCode);
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8").replace(/\r\n?/g, "\n");
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame.trim() || frame.startsWith(":")) continue;
          let event = "";
          let id = "";
          const dataLines = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("id:")) id = line.slice(3).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          const parsed = { event, id, data: dataLines.length ? JSON.parse(dataLines.join("\n")) : null };
          events.push(parsed);
          const pending = waiters;
          waiters = [];
          for (const w of pending) w();
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
  return {
    ready,
    events,
    async waitFor(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await Promise.race([
          new Promise((r) => waiters.push(r)),
          new Promise((_, rej) => setTimeout(() => rej(new Error("SSE wait timeout")), Math.max(10, deadline - Date.now()))),
        ]);
      }
      throw new Error("SSE wait timeout");
    },
    close() {
      try { req.destroy(); } catch {}
    },
  };
}

test("LAN remote control refuses a plaintext mobile server", async () => {
  const bridge = createRemoteBridge({ localToken: "bridge-test-token" });
  await assert.rejects(
    bridge.startMobileServer({ port: 0, host: "0.0.0.0" }),
    /requires HTTPS certificate and key/,
  );
  await bridge.close();
});

test("Desktop bridge + CCR v2 + Mobile Web/PWA full bidirectional flow with permission approval", async () => {
  const bridge = createRemoteBridge({
    localToken: "bridge-test-token",
    apiBaseUrl: "https://api.anthropic.com",
    pollTimeoutMs: 250,
    keepaliveMs: 60_000,
  });
  const bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "https://api.anthropic.com");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404);
      res.end();
    }
  });
  bridgeServer.listen(0, "127.0.0.1");
  await once(bridgeServer, "listening");
  const bridgePort = bridgeServer.address().port;
  const { port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" });

  try {
    // 1. 手机未鉴权必须 401；错误配对码 403；一次性配对码成功一次后立即失效
    assert.equal((await httpReq(mobilePort, "/api/remote/overview")).status, 401);
    assert.equal((await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: "wrong" } })).status, 403);

    const info = bridge.pairingInfo();
    assert.ok(info.pairCode);
    assert.match(info.url, new RegExp(`#pair=${info.pairCode}$`));

    const paired = await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: info.pairCode } });
    assert.equal(paired.status, 200);
    const cookieHeader = paired.headers["set-cookie"][0].split(";")[0];
    assert.match(paired.headers["set-cookie"][0], /HttpOnly/i);
    assert.match(paired.headers["set-cookie"][0], /SameSite=Strict/i);
    // 重用同一个一次性配对码必须失败
    assert.equal((await httpReq(mobilePort, "/api/remote/pair", { method: "POST", body: { code: info.pairCode } })).status, 403);

    // PWA 首页和 manifest 正常返回
    const pwa = await httpReq(mobilePort, "/");
    assert.equal(pwa.status, 200);
    assert.match(pwa.text, /ClaudeMom/);
    const manifest = await httpReq(mobilePort, "/manifest.webmanifest");
    assert.equal(manifest.status, 200);
    assert.equal(manifest.json.display, "standalone");

    // 2. Desktop 注册环境并开始长轮询 work/poll
    const reg = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "MacBook-Pro", directory: "/Users/me/app", max_sessions: 4 },
    });
    assert.equal(reg.status, 200);
    const envId = reg.json.environment_id;
    assert.match(envId, /^env_[0-9a-f]+$/);
    assert.ok(reg.json.environment_secret);

    const unauthorizedPoll = await httpReq(bridgePort, `/v1/environments/${envId}/work/poll`, {
      headers: { authorization: "" },
    });
    assert.equal(unauthorizedPoll.status, 401);

    // 没有任务时 work/poll 超时回 200 + null（Desktop J5 强校验 status===200，CLI 同样识别 !data）
    const emptyPoll = await httpReq(bridgePort, `/v1/environments/${envId}/work/poll`);
    assert.equal(emptyPoll.status, 200);
    assert.equal(emptyPoll.json, null);

    const unauthorizedWatch = await httpReq(bridgePort, "/v1/code/sessions/watch", {
      headers: { authorization: "" },
    });
    assert.equal(unauthorizedWatch.status, 401);

    // Desktop 拉取 resume_token、环境列表与 /v1/code/sessions/watch SSE
    const tokenRes = await httpReq(bridgePort, "/v1/code/sessions?limit=1&include_trigger_sessions=true");
    assert.equal(tokenRes.status, 200);
    assert.match(tokenRes.json.resume_token, /^rt_\d+$/);
    const envListRes = await httpReq(bridgePort, "/v1/environment_providers/private/organizations/org-1/environments?included_worker_types=cowork");
    assert.equal(envListRes.status, 200);
    assert.equal(envListRes.json.environments.length, 1);
    assert.equal(envListRes.json.environments[0].environment_id, envId);
    assert.equal(envListRes.json.environments[0].bridge_info.directory, "/Users/me/app");

    const watchStream = openSse(bridgePort, "/v1/code/sessions/watch?include_trigger_sessions=true");
    assert.equal(await watchStream.ready, 200);
    const syncEvt = await watchStream.waitFor((e) => e.event === "sync");
    assert.ok(syncEvt);

    // 3. Desktop 挂起长轮询，同时手机端发起新任务 -> 立即唤醒 Desktop
    const pollPromise = httpReq(bridgePort, `/v1/environments/${envId}/work/poll`);
    const created = await httpReq(mobilePort, "/api/remote/sessions", {
      method: "POST",
      headers: { cookie: cookieHeader },
      body: { environmentId: envId, title: "Fix tests", prompt: "Run npm test" },
    });
    assert.equal(created.status, 201);
    const sessionId = created.json.session.id;
    assert.match(sessionId, /^session_[0-9a-f]+$/);
    assert.equal(created.json.session.config.origin, "web_claude_ai");

    const addedEvt = await watchStream.waitFor((e) => e.event === "added" && e.data?.id === sessionId);
    assert.equal(addedEvt.data.environment_id, envId);
    watchStream.close();

    // Desktop PUT /v1/code/sessions/:id 更新标题与 client_metadata
    const putTitle = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}`, {
      method: "PUT",
      body: { title: "Desktop renamed", client_metadata: { desktop_rc_refusal: { title: "none" } } },
    });
    assert.equal(putTitle.status, 200);
    assert.equal(putTitle.json.session.title, "Desktop renamed");
    assert.equal(putTitle.json.session.client_metadata.desktop_rc_refusal.title, "none");

    const polled = await pollPromise;
    assert.equal(polled.status, 200);
    assert.equal(polled.json.data.type, "session");
    assert.equal(polled.json.data.id, sessionId);
    const secret = JSON.parse(Buffer.from(polled.json.secret, "base64url").toString("utf8"));
    assert.equal(secret.version, 1);
    assert.equal(secret.api_base_url, "https://api.anthropic.com");
    assert.ok(secret.session_ingress_token.startsWith("sk-ant-si-"));
    const jwtPayload = JSON.parse(Buffer.from(secret.session_ingress_token.slice("sk-ant-si-".length).split(".")[1], "base64url").toString("utf8"));
    assert.equal(jwtPayload.session_id, sessionId);

    // ack + /bridge epoch 校验
    assert.equal((await httpReq(bridgePort, `/v1/environments/${envId}/work/${polled.json.id}/ack`, { method: "POST", body: {} })).status, 200);
    const br1 = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/bridge`, { method: "POST", body: {} });
    assert.equal(br1.status, 200);
    assert.equal(br1.json.worker_epoch, 1);
    assert.ok(br1.json.worker_jwt.startsWith("sk-ant-si-"));
    // expected_epoch 不一致返回 409
    const brConflict = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/bridge`, {
      method: "POST",
      body: { expected_epoch: 99 },
    });
    assert.equal(brConflict.status, 409);

    // 4. Desktop 打开 CCR v2 worker/events/stream，立即收到手机首条消息（seq=1）
    const workerStream = openSse(bridgePort, `/v1/code/sessions/${sessionId}/worker/events/stream?from_sequence_num=0`);
    const mobileStream = openSse(mobilePort, `/api/remote/sessions/${sessionId}/stream`, { cookie: cookieHeader });
    try {
      assert.equal(await workerStream.ready, 200);
      assert.equal(await mobileStream.ready, 200);

      const firstEvt = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.sequence_num === 1);
      assert.equal(firstEvt.data.payload.type, "user");
      assert.equal(firstEvt.data.payload.message.content, "Run npm test");

      // 5. Desktop 上报工具权限审批请求（can_use_tool）-> 手机 SSE 实时收到待审批命令
      const permPost = await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/worker/events`, {
        method: "POST",
        body: {
          events: [{
            event_id: "evt_perm_1",
            payload: {
              type: "control_request",
              request_id: "req_bash_1",
              request: {
                subtype: "can_use_tool",
                tool_name: "Bash",
                input: { command: "npm test" },
                description: "Run test suite",
              },
            },
          }],
        },
      });
      assert.equal(permPost.status, 200);

      const permSnap = await mobileStream.waitFor((e) => e.event === "snapshot" && e.data?.pendingPermissions?.length === 1);
      assert.equal(permSnap.data.pendingPermissions[0].toolName, "Bash");
      assert.equal(permSnap.data.pendingPermissions[0].rawCommand, "npm test");

      // 6. 手机点「允许」-> Desktop worker SSE 立刻收到 control_response(allow)
      const allowRes = await httpReq(mobilePort, `/api/remote/sessions/${sessionId}/permissions/req_bash_1`, {
        method: "POST",
        headers: { cookie: cookieHeader },
        body: { behavior: "allow", updatedInput: { command: "npm test" } },
      });
      assert.equal(allowRes.status, 200);

      const ctrlResp = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.payload?.type === "control_response");
      assert.equal(ctrlResp.data.payload.response.request_id, "req_bash_1");
      assert.equal(ctrlResp.data.payload.response.response.behavior, "allow");

      // 7. Desktop 回传助手回复与 result -> 手机收到完整输出且状态回 idle
      await httpReq(bridgePort, `/v1/code/sessions/${sessionId}/worker/events`, {
        method: "POST",
        body: {
          events: [
            { payload: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All 42 tests passed!" }] } } },
            { payload: { type: "result", subtype: "success", is_error: false } },
          ],
        },
      });

      const doneSnap = await mobileStream.waitFor((e) =>
        e.event === "snapshot" &&
        e.data?.status === "idle" &&
        e.data?.timeline?.some((t) => t.kind === "assistant" && t.text === "All 42 tests passed!"));
      assert.equal(doneSnap.data.pendingPermissions.length, 0);

      // 8. 手机发中断指令 -> Desktop 收到 control_request(interrupt)
      const intRes = await httpReq(mobilePort, `/api/remote/sessions/${sessionId}/interrupt`, {
        method: "POST",
        headers: { cookie: cookieHeader },
        body: {},
      });
      assert.equal(intRes.status, 200);
      const intEvt = await workerStream.waitFor((e) =>
        e.event === "client_event" && e.data?.payload?.request?.subtype === "interrupt");
      assert.equal(intEvt.data.payload.type, "control_request");
    } finally {
      workerStream.close();
      mobileStream.close();
    }

    // 9. Desktop 下线 & 注销
    assert.equal((await httpReq(bridgePort, `/v1/environments/bridge/${envId}/offline`, { method: "POST", body: {} })).status, 200);
    assert.equal((await httpReq(bridgePort, `/v1/environments/bridge/${envId}`, { method: "DELETE" })).status, 200);
    const afterOverview = await httpReq(mobilePort, "/api/remote/overview", { headers: { cookie: cookieHeader } });
    assert.equal(afterOverview.json.environments.length, 0);
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
  }
});

test("POST /v1/code/sessions returns cse_ id, model/mode/title controls, persistence, and old session wake", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-bridge-test-"));
  const stateFile = path.join(tmpDir, "remote-bridge-state.json");
  const models = [
    { id: "model-alpha", name: "Alpha Pro" },
    { id: "model-beta", name: "Beta Fast" },
  ];
  const makeInstance = () => createRemoteBridge({
    localToken: "bridge-test-token",
    apiBaseUrl: "https://api.anthropic.com",
    pollTimeoutMs: 120,
    keepaliveMs: 5000,
    stateFile,
    getModels: () => ({ defaultModel: "model-alpha", models }),
  });

  let bridge = makeInstance();
  let bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404).end();
    }
  });
  let bridgePort = await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve(bridgeServer.address().port)));
  let { port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" });

  let savedSessionId = "";
  try {
    // 1. Mobile HTML 内联脚本语法校验 + 双样式结构 + favicon
    const htmlRes = await httpReq(mobilePort, "/");
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text, /id="app"/);
    assert.match(htmlRes.text, /id="m"/);
    assert.match(htmlRes.text, /data-style="chat"/);
    const scriptMatch = htmlRes.text.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "expected inline script");
    new Function(scriptMatch[1]);
    const favRes = await httpReq(mobilePort, "/favicon.ico");
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers["content-type"], /image\/svg\+xml/);

    // 2. Desktop 点击单会话 Remote Control 开关 -> POST /v1/code/sessions 必须返回 cse_ 前缀
    const reg = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "Mac-Mini", directory: "/Users/me/proj", max_sessions: 4 },
    });
    const envId = reg.json.environment_id;

    const desktopCreate = await httpReq(bridgePort, "/v1/code/sessions", {
      method: "POST",
      body: { title: "Desktop existing chat", tags: ["remote-control-sdk"], config: { cwd: "/Users/me/proj", model: "model-alpha" } },
    });
    assert.equal(desktopCreate.status, 200);
    assert.match(desktopCreate.json.session.id, /^cse_[0-9a-f]+$/);
    assert.equal(desktopCreate.json.session.environment_id, envId);
    const cseId = desktopCreate.json.session.id;

    // 3. 配对后通过 cse_* 或 session_* 均可打开、切模型、切权限模式、改标题
    const pair = await httpReq(mobilePort, "/api/remote/pair", {
      method: "POST",
      body: { code: bridge.mintPairCode() },
    });
    const cookie = pair.headers["set-cookie"][0].split(";")[0];

    const overview = await httpReq(mobilePort, "/api/remote/overview", { headers: { cookie } });
    assert.equal(overview.status, 200);
    assert.equal(typeof overview.json.hostName, "string");
    assert.equal(overview.json.defaultModel, "model-alpha");
    assert.equal(overview.json.models.length, 2);

    const detailByCse = await httpReq(mobilePort, `/api/remote/sessions/${cseId}`, { headers: { cookie } });
    assert.equal(detailByCse.status, 200);
    savedSessionId = detailByCse.json.session.id;

    const workerStream = openSse(bridgePort, `/v1/code/sessions/${cseId}/worker/events/stream?from_sequence_num=0`);
    const cliUuid = "11111111-2222-4333-8444-555555555555";
    try {
      assert.equal(await workerStream.ready, 200);
      // 上报 init 事件绑定 cliSessionId
      await httpReq(bridgePort, `/v1/code/sessions/${cseId}/worker/events`, {
        method: "POST",
        body: { events: [{ payload: { type: "system", subtype: "init", session_id: cliUuid, model: "claude-sonnet-4-6" } }] },
      });
      // 1) 原生 claude-* 模型发 set_model 给 worker
      assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}/model`, {
        method: "POST", headers: { cookie }, body: { model: "claude-opus-4-6" },
      })).status, 200);
      const modelEvt = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.payload?.request?.subtype === "set_model");
      assert.equal(modelEvt.data.payload.request.model, "claude-opus-4-6");
      // 2) 第三方 Magpie 模型走代理按 cliSessionId 透明覆盖，不向 Claude Code 发会被拒的 set_model
      assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}/model`, {
        method: "POST", headers: { cookie }, body: { model: "model-beta" },
      })).status, 200);
      assert.equal(bridge.resolveModelOverride(cliUuid), "model-beta");

      assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}/mode`, {
        method: "POST", headers: { cookie }, body: { mode: "acceptEdits" },
      })).status, 200);
      const modeEvt = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.payload?.request?.subtype === "set_permission_mode");
      assert.equal(modeEvt.data.payload.request.mode, "acceptEdits");

      assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}/title`, {
        method: "POST", headers: { cookie }, body: { title: "Renamed Chat" },
      })).status, 200);
      const renameEvt = await workerStream.waitFor((e) => e.event === "client_event" && e.data?.payload?.request?.subtype === "rename_session");
      assert.equal(renameEvt.data.payload.request.title, "Renamed Chat");
    } finally {
      workerStream.close();
    }
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
  }

  // 4. 模拟代理重启：从 stateFile 恢复旧会话，发消息时自动唤醒重新注册的 Desktop
  bridge = makeInstance();
  bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404).end();
    }
  });
  bridgePort = await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve(bridgeServer.address().port)));
  ({ port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" }));
  try {
    const pair = await httpReq(mobilePort, "/api/remote/pair", {
      method: "POST",
      body: { code: bridge.mintPairCode() },
    });
    const cookie = pair.headers["set-cookie"][0].split(";")[0];

    const restored = await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}`, { headers: { cookie } });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.session.title, "Renamed Chat");
    assert.equal(restored.json.session.model, "model-beta");
    assert.equal(restored.json.session.permissionMode, "acceptEdits");

    const reg2 = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "Mac-Mini", directory: "/Users/me/proj", max_sessions: 4 },
    });
    const envId2 = reg2.json.environment_id;
    const pollPromise = httpReq(bridgePort, `/v1/environments/${envId2}/work/poll`);
    const wakeMsg = await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}/messages`, {
      method: "POST",
      headers: { cookie },
      body: { text: "continue old session" },
    });
    assert.equal(wakeMsg.status, 200);
    const wokenWork = await pollPromise;
    assert.equal(wokenWork.status, 200);
    assert.equal(wokenWork.json.data.id, savedSessionId);

    // 删除会话 + 退出登录清除 Cookie
    assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}`, {
      method: "DELETE",
      headers: { cookie },
    })).status, 200);
    assert.equal((await httpReq(mobilePort, `/api/remote/sessions/${savedSessionId}`, { headers: { cookie } })).status, 404);
    const logoutRes = await httpReq(mobilePort, "/api/remote/logout", { method: "POST" });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers["set-cookie"][0], /Max-Age=0/);
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rewriteSystemModelHint and concurrent multi-session cliSessionId auto-binding keep models isolated", async () => {
  // 1. 系统提示词中的模型标注（含带点号的模型 ID，如 gpt-5.6-terra[1m]）完整替换并保留 cache_control
  const blocks = [
    { type: "text", text: "You are Claude Code." },
    {
      type: "text",
      text: "You are powered by the model named gpt-5.6-terra[1m]. The exact model ID is gpt-5.6-terra[1m]. Keep answers concise.",
      cache_control: { type: "ephemeral" },
    },
  ];
  const rewritten = rewriteSystemModelHint(blocks, "mythos-magpie-9614455465", "DeepSeek-V4.1-Flash · DeepSeek");
  assert.equal(rewritten[0].text, "You are Claude Code.");
  assert.equal(
    rewritten[1].text,
    "You are powered by the model named DeepSeek-V4.1-Flash · DeepSeek. The exact model ID is mythos-magpie-9614455465. Keep answers concise.",
  );
  assert.deepEqual(rewritten[1].cache_control, { type: "ephemeral" });

  // 字符串形式也支持
  const rewrittenStr = rewriteSystemModelHint(
    "Intro.\nYou are powered by the model named gpt-5.6-terra. The exact model ID is gpt-5.6-terra.",
    "mythos-magpie-4489631186",
    "Gemini 3.8 Flash",
  );
  assert.equal(
    rewrittenStr,
    "Intro.\nYou are powered by the model named Gemini 3.8 Flash. The exact model ID is mythos-magpie-4489631186.",
  );

  // 2. 两个远程会话并发运行、切换不同模型时，首条请求自动绑定各自的 cliSessionId，后续互不串模型
  const bridge = createRemoteBridge({ localToken: "bridge-test-token", pollTimeoutMs: 120, keepaliveMs: 5000 });
  const sA = bridge.createSession({ title: "Session A", model: "model-alpha" });
  const sB = bridge.createSession({ title: "Session B", model: "model-beta" });
  bridge.sendSetModel(sA, "model-alpha");
  bridge.sendSetModel(sB, "model-beta");

  const fakeStream = { writableEnded: false, destroyed: false, write: () => true, end: () => {} };
  sA.workerStreams.add(fakeStream);
  sA.status = "running";

  const uuidA = "aaaaaaaa-1111-4222-8333-444444444444";
  const uuidB = "bbbbbbbb-1111-4222-8333-444444444444";

  assert.equal(bridge.resolveModelOverride(uuidA), "model-alpha");
  assert.equal(sA.cliSessionId, uuidA);

  // 会话 B 同时启动运行 -> 自动绑定到 uuidB（因 sA 已绑定）
  sB.workerStreams.add(fakeStream);
  sB.status = "running";
  assert.equal(bridge.resolveModelOverride(uuidB), "model-beta");
  assert.equal(sB.cliSessionId, uuidB);

  // 两者同时运行期间各自保持独立覆盖，且动态切模型立即生效
  bridge.sendSetModel(sA, "model-gamma");
  assert.equal(bridge.resolveModelOverride(uuidA), "model-gamma");
  assert.equal(bridge.resolveModelOverride(uuidB), "model-beta");

  await bridge.close();
});

test("mobile HTTP rejects malformed cookies cleanly, blocks offline target environments, and serves favicon", async () => {
  const bridge = createRemoteBridge({ localToken: "bridge-test-token", pollTimeoutMs: 120, keepaliveMs: 5000 });
  const { port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" });
  const bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404).end();
    }
  });
  const bridgePort = await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve(bridgeServer.address().port)));
  try {
    // 畸形百分号 Cookie 不抛 URIError，正常回 401
    const badCookie = await httpReq(mobilePort, "/api/remote/overview", {
      headers: { cookie: "bad=%E0%A4%A; claude_remote_token=%ZZ" },
    });
    assert.equal(badCookie.status, 401);

    // favicon 返回 SVG
    const fav = await httpReq(mobilePort, "/favicon.ico");
    assert.equal(fav.status, 200);
    assert.match(fav.headers["content-type"], /image\/svg\+xml/);

    // 显式指定离线工作区时拒绝创建，返回 409 environment_offline
    const reg = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "Mac", directory: "/tmp/offline-proj" },
    });
    const envId = reg.json.environment_id;
    await httpReq(bridgePort, `/v1/environments/bridge/${envId}/offline`, { method: "POST", body: {} });

    const pair = await httpReq(mobilePort, "/api/remote/pair", {
      method: "POST",
      body: { code: bridge.mintPairCode() },
    });
    const cookie = pair.headers["set-cookie"][0].split(";")[0];

    const createRes = await httpReq(mobilePort, "/api/remote/sessions", {
      method: "POST",
      headers: { cookie },
      body: { environmentId: envId, title: "Should fail" },
    });
    assert.equal(createRes.status, 409);
    assert.equal(createRes.json.error, "environment_offline");
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
  }
});

test("desktop_rc_refusal resets running status to idle, appends deduplicated error note, and mobile header constrains overflow", async () => {
  const bridge = createRemoteBridge({ localToken: "bridge-test-token", pollTimeoutMs: 120, keepaliveMs: 5000 });
  const { port: mobilePort } = await bridge.startMobileServer({ port: 0, host: "127.0.0.1" });
  const bridgeServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) {
      res.writeHead(404).end();
    }
  });
  const bridgePort = await new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve(bridgeServer.address().port)));
  try {
    const reg = await httpReq(bridgePort, "/v1/environments/bridge", {
      method: "POST",
      body: { machine_name: "Mac", directory: "/tmp/refusal-proj" },
    });
    const envId = reg.json.environment_id;

    const pair = await httpReq(mobilePort, "/api/remote/pair", {
      method: "POST",
      body: { code: bridge.mintPairCode() },
    });
    const cookie = pair.headers["set-cookie"][0].split(";")[0];

    const created = await httpReq(mobilePort, "/api/remote/sessions", {
      method: "POST",
      headers: { cookie },
      body: { environmentId: envId, prompt: "hello" },
    });
    assert.equal(created.status, 201);
    const sid = created.json.session.id;
    assert.equal(created.json.session.status, "running");

    const refusalBody = {
      title: "无法启动：Claude Code 无法连接 · TEST-MAC",
      client_metadata: {
        desktop_rc_refusal: {
          title: "无法启动：Claude Code 无法连接 · TEST-MAC",
          reason: "rc_enable_failed",
          work: { enable_error_code: "remote_control_flags_disabled", cli_booted: true },
        },
      },
    };
    const r1 = await httpReq(bridgePort, `/v1/code/sessions/${sid}/update`, { method: "POST", body: refusalBody });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.status, "idle");

    // 重复上报同一拒绝时不重复堆叠提示
    const r2 = await httpReq(bridgePort, `/v1/code/sessions/${sid}/update`, { method: "POST", body: refusalBody });
    assert.equal(r2.status, 200);

    const detail = await httpReq(mobilePort, `/api/remote/sessions/${sid}`, { headers: { cookie } });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.session.status, "idle");
    const sysErrors = detail.json.session.timeline.filter((item) => item.kind === "system" && item.tone === "error");
    assert.equal(sysErrors.length, 1);
    assert.match(sysErrors[0].text, /remote_control_flags_disabled/);

    const page = await httpReq(mobilePort, "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /\.m-top \.m-title span \{[^}]*max-width: 100%/);
    assert.match(page.text, /\.m-chat \.m-title \{[^}]*width: 100%/);
  } finally {
    await bridge.close();
    await new Promise((r) => bridgeServer.close(r));
  }
});

test("Remote Bridge enforces max_sessions for new sessions", async () => {
  const bridge = createRemoteBridge({ localToken: "bridge-test-token", pollTimeoutMs: 80, keepaliveMs: 5000 });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!bridge.handleBridgeApi(req, res, url, "https://api.anthropic.com")) res.writeHead(404).end();
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  try {
    const reg = await httpReq(port, "/v1/environments/bridge", {
      method: "POST",
      body: { directory: "/tmp/limited", max_sessions: 1 },
    });
    const envId = reg.json.environment_id;
    const first = await httpReq(port, "/v1/code/sessions", {
      method: "POST",
      body: { environment_id: envId, title: "first" },
    });
    assert.equal(first.status, 200);
    const second = await httpReq(port, "/v1/code/sessions", {
      method: "POST",
      body: { environment_id: envId, title: "second" },
    });
    assert.equal(second.status, 429);
  } finally {
    await bridge.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
