import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { responsesRequest, responsesTarget } from "./gateway.mjs";
import { gatewayBody, runtimeConfig, stripBillingSystem } from "./runtime.mjs";

async function fixture(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    handler(req, res, JSON.parse(Buffer.concat(chunks)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

function call(gateway, body, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = responsesRequest({ gateway, key: "test-provider-key" }, {
      timeout: 3000, headers: { cookie: "private-cookie", "x-api-key": "old-key", "anthropic-beta": "private-beta" }, ...extra,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    }, (target, options, callback) => http.request(options, callback));
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(JSON.stringify(body));
  });
}

const request = { model: "gpt-test", max_tokens: 64, messages: [{ role: "user", content: "hello" }] };
const completed = { id: "resp_one", object: "response", status: "completed", model: "gpt-test", output: [{ id: "msg_one", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello 中文", annotations: [] }] }], usage: { input_tokens: 5, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } };

test("Responses path avoids duplicate v1 and preserves gateway prefixes", () => {
  assert.equal(responsesTarget("https://api.example/v1/").pathname, "/v1/responses");
  assert.equal(responsesTarget("https://api.example/team").pathname, "/team/v1/responses");
  assert.equal(responsesTarget("https://api.example/team/v1").pathname, "/team/v1/responses");
  assert.equal(responsesTarget("https://api.example/v1/responses").pathname, "/v1/responses");
  assert.equal(runtimeConfig({}).apiFormat, "anthropic");
  assert.equal(runtimeConfig({ CLAUDE_LOCAL_GATEWAY_API_FORMAT: "openai_responses" }).apiFormat, "openai_responses");
  assert.throws(() => runtimeConfig({ CLAUDE_LOCAL_GATEWAY_API_FORMAT: "unknown" }), /Unsupported/);
});

test("real HTTP request converts JSON and strips original client credentials", async (t) => {
  const gateway = await fixture(t, (req, res, body) => {
    assert.equal(req.url, "/v1/responses");
    assert.equal(req.headers.authorization, "Bearer test-provider-key");
    for (const field of ["cookie", "x-api-key", "anthropic-beta"]) assert.equal(req.headers[field], undefined);
    assert.equal(body.model, "gpt-test");
    assert.equal(body.store, false);
    assert.equal(body.input[0].role, "user");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(completed));
  });
  const result = await call(gateway, request);
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).content[0].text, "Hello 中文");
  assert.equal(JSON.parse(result.text).stop_reason, "end_turn");
});

test("stream output is translated and JSON-only upstreams still stream", async (t) => {
  const gateway = await fixture(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(completed));
  });
  const result = await call(gateway, { ...request, stream: true });
  assert.match(result.headers["content-type"], /text\/event-stream/);
  assert.match(result.text, /event: message_start/);
  assert.match(result.text, /Hello 中文/);
  assert.match(result.text, /event: message_stop/);
});

test("SSE-only upstream can return a complete nonstreaming response", async (t) => {
  const gateway = await fixture(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`);
  });
  const result = await call(gateway, { ...request, stream: false });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.text).content[0].text, "Hello 中文");
});

test("provider errors keep their HTTP status and redact echoed credentials", async (t) => {
  const gateway = await fixture(t, (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Invalid test-provider-key" } }));
  });
  const result = await call(gateway, request);
  assert.equal(result.status, 401);
  assert.equal(JSON.parse(result.text).type, "error");
  assert.doesNotMatch(result.text, /test-provider-key/);
});

test("truncated Responses streams fail visibly rather than report success", async (t) => {
  const gateway = await fixture(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_partial", model: "gpt-test" } })}\n\n`);
  });
  const result = await call(gateway, { ...request, stream: true });
  assert.match(result.text, /event: error/);
  assert.doesNotMatch(result.text, /event: message_stop/);
});

test("unsupported request content is rejected before any network call", async () => {
  const result = await call("http://127.0.0.1:1", { ...request, tools: [{ type: "web_search_20250305", name: "web_search" }] });
  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.text).error.type, "invalid_request_error");
});

const screenshot = { type: "image", source: { type: "base64", media_type: "image/webp",
  data: "UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQmz70vP+BiOh/AAA=" } };

test("a JPEG/PNG-only provider accepts the original screenshots, subsequent messages and compact", async (t) => {
  const received = [];
  const gateway = await fixture(t, (req, res, body) => {
    const images = body.input.flatMap((item) => item.output ?? item.content).filter((part) => part?.type === "input_image");
    received.push(images);
    const accepted = images.every(({ image_url }) => /^data:image\/(?:png|jpeg);base64,/.test(image_url));
    res.writeHead(accepted ? 200 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify(accepted ? completed : { error: { message: "The provider rejected this request" } }));
  });
  const messages = [
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "capture", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [screenshot] }, screenshot] },
  ];
  for (const text of ["", "继续", "/compact"]) {
    if (text) messages.push({ role: "assistant", content: "OK" }, { role: "user", content: text });
    const result = await call(gateway, { ...request, messages, stream: text === "继续" });
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /Hello 中文/);
    const images = received.at(-1);
    assert.equal(images.length, 2);
    for (const image of images) assert.match(image.image_url, /^data:image\/jpeg;base64,\/9j\//);
  }
  assert.equal(received.length, 3);
});

test("bad WebP fails locally and a cancelled conversion never reaches the provider", async (t) => {
  let sent = 0;
  const gateway = await fixture(t, (_req, res) => { sent++; res.end(JSON.stringify(completed)); });
  const body = (image) => ({ ...request, messages: [{ role: "user", content: [image] }] });
  const rejected = await call(gateway, body({ ...screenshot, source: { ...screenshot.source, data: "YWJj" } }));
  assert.equal(rejected.status, 400);
  assert.equal(JSON.parse(rejected.text).error.type, "invalid_request_error");
  assert.match(rejected.text, /WebP/);
  assert.doesNotMatch(rejected.text, /YWJj|test-provider-key/);
  const req = responsesRequest({ gateway, key: "test-provider-key" }, {}, () => assert.fail("response after cancel"),
    (_url, options, callback) => http.request(options, callback));
  req.end(JSON.stringify(body(screenshot)));
  req.destroy();
  await once(req, "close");
  // A fresh conversion waits for the previous job to settle and must still work.
  assert.equal((await call(gateway, body(screenshot))).status, 200);
  assert.equal(sent, 1);
});

test("cancelling a completed POST body closes the still-generating upstream", async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const gateway = await fixture(t, (_req, res) => {
    res.on("close", closed);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"response.created","response":{"id":"pending","model":"gpt-test"}}\n\n');
  });
  await new Promise((resolve, reject) => {
    const req = responsesRequest({ gateway, key: "test-provider-key" }, {}, (res) => {
      res.resume();
      req.destroy();
      resolve();
    }, (_target, options, callback) => http.request(options, callback));
    req.on("error", reject);
    req.end(JSON.stringify({ ...request, stream: true }));
  });
  await Promise.race([upstreamClosed, new Promise((_, reject) => setTimeout(() => reject(new Error("Upstream kept running after cancellation")), 1500))]);
});

test("PR #73: gatewayBody strips x-anthropic-billing headers for third-party keys (including >32KB fast-path) and preserves them for first-party OAuth keys", () => {
  const bigMessage = "x".repeat(40 * 1024);
  const payload = Buffer.from(JSON.stringify({
    model: "claude-sonnet-4-6",
    max_tokens: 128,
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355; cch=abc12;" },
      { type: "text", text: "You are a helpful coding assistant." },
    ],
    messages: [{ role: "user", content: bigMessage }],
  }));

  // 1) Third-party key (>32KB bypasses fast-path and strips billing block)
  const thirdParty = gatewayBody({ key: "third-party-key", model: "claude-sonnet-4-6", models: ["claude-sonnet-4-6"] }, payload);
  const parsedThirdParty = JSON.parse(thirdParty.toString("utf8"));
  assert.equal(parsedThirdParty.system.length, 1);
  assert.equal(parsedThirdParty.system[0].text, "You are a helpful coding assistant.");

  // 2) First-party OAuth key preserves billing block
  const oauth = gatewayBody({ key: "sk-ant-oat01-real-oauth", model: "claude-sonnet-4-6", models: ["claude-sonnet-4-6"] }, payload);
  const parsedOauth = JSON.parse(oauth.toString("utf8"));
  assert.equal(parsedOauth.system.length, 2);
  assert.match(parsedOauth.system[0].text, /x-anthropic-billing-header/);

  // 3) Billing-only string system is deleted cleanly
  const billingOnly = { system: "x-anthropic-billing-hdr: cc_version=2.1.355; cch=12345;" };
  assert.equal(stripBillingSystem(billingOnly), true);
  assert.equal("system" in billingOnly, false);
});
