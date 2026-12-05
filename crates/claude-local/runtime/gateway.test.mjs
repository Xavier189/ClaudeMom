import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { responsesRequest, responsesTarget } from "./gateway.mjs";
import { runtimeConfig } from "./runtime.mjs";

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
