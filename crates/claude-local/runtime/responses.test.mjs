import assert from "node:assert/strict";
import { test } from "node:test";
import { responsesRequest } from "./gateway.mjs";
import { toResponsesRequest, fromResponsesResponse, createResponsesStreamTranslator } from "./responses.mjs";

const request = (extra = {}) => ({ model: "gpt-test", max_tokens: 128, messages: [{ role: "user", content: "Hello" }], ...extra });
const response = (output = [], extra = {}) => ({ id: "resp_fixture", model: "gpt-test", status: "completed", output,
  usage: { input_tokens: 15, input_tokens_details: { cached_tokens: 5 }, output_tokens: 3 }, ...extra });
const textItem = (text) => ({ id: "msg_fixture", type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
const callItem = (id = "call_fixture", name = "lookup", args = '{"id":7}') => ({ id: `fc_${id}`, type: "function_call", call_id: id, name, arguments: args });
const event = (type, extra = {}) => ({ type, ...extra });
const sse = (value, newline = "\n") => `event: ${value.type}${newline}data: ${JSON.stringify(value)}${newline}${newline}`;

function translate(chunks) {
  const events = [], errors = [];
  const translator = createResponsesStreamTranslator({ model: "fallback", emit: (value) => events.push(value), error: (message) => errors.push(message) });
  for (const chunk of chunks) translator.write(chunk);
  translator.end();
  return { events, errors };
}

function collect(events) {
  const message = structuredClone(events.find((value) => value.type === "message_start")?.message);
  if (!message) return null;
  const argumentsByIndex = new Map();
  for (const value of events) {
    if (value.type === "content_block_start") message.content[value.index] = structuredClone(value.content_block);
    if (value.type === "content_block_delta") {
      const block = message.content[value.index];
      if (value.delta.type === "text_delta") block.text += value.delta.text;
      if (value.delta.type === "thinking_delta") block.thinking += value.delta.thinking;
      if (value.delta.type === "signature_delta") block.signature = (block.signature || "") + value.delta.signature;
      if (value.delta.type === "input_json_delta") argumentsByIndex.set(value.index, (argumentsByIndex.get(value.index) || "") + value.delta.partial_json);
    }
    if (value.type === "content_block_stop" && argumentsByIndex.has(value.index)) message.content[value.index].input = JSON.parse(argumentsByIndex.get(value.index));
    if (value.type === "message_delta") {
      Object.assign(message, value.delta);
      Object.assign(message.usage, value.usage);
    }
  }
  return message;
}

test("requests preserve system instructions, stateless operation and output budget", () => {
  const mapped = toResponsesRequest(request({ stream: true, system: [{ type: "text", text: "First", cache_control: { type: "ephemeral" } }, { type: "text", text: "Second" }] }));
  assert.equal(mapped.instructions, "First\n\nSecond");
  assert.deepEqual(mapped.input, [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }]);
  assert.equal(mapped.max_output_tokens, 128);
  assert.equal(mapped.stream, true);
  assert.equal(mapped.store, false);
  assert.deepEqual(mapped.include, ["reasoning.encrypted_content"]);
  assert.equal(toResponsesRequest(request({ max_tokens: 1 })).max_output_tokens, 16);
});

test("mixed text, tool calls, outputs, and follow-up text retain their original order", () => {
  const mapped = toResponsesRequest(request({ messages: [
    { role: "assistant", content: [{ type: "text", text: "Looking up" }, { type: "tool_use", id: "call_a", name: "lookup", input: { id: 7 } }, { type: "text", text: "Also checking" }, { type: "tool_use", id: "call_b", name: "lookup", input: { id: 8 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "seven" }, { type: "text", text: "please compare" }, { type: "tool_result", tool_use_id: "call_b", is_error: true, content: [{ type: "text", text: "not found" }] }] },
  ] }));
  assert.deepEqual(mapped.input.map((item) => item.type || item.role), ["assistant", "function_call", "assistant", "function_call", "function_call_output", "user", "function_call_output"]);
  assert.equal(mapped.input[1].call_id, "call_a");
  assert.deepEqual(JSON.parse(mapped.input[3].arguments), { id: 8 });
  assert.equal(mapped.input[4].output, "seven");
  assert.deepEqual(mapped.input[6].output, [{ type: "input_text", text: "[Tool execution error]" }, { type: "input_text", text: "not found" }]);
});

test("images and PDF files remain real multimodal inputs including within tool results", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } };
  const pdf = { type: "document", title: "paper.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" } };
  const mapped = toResponsesRequest(request({ messages: [{ role: "user", content: [
    image, { type: "image", source: { type: "url", url: "https://example.test/image.png" } }, pdf,
    { type: "document", source: { type: "url", url: "https://example.test/document.pdf" } },
    { type: "document", source: { type: "text", data: "plain document" } },
    { type: "tool_result", tool_use_id: "call_image", content: [image, pdf] },
  ] }] }));
  assert.equal(mapped.input[0].content[0].image_url, "data:image/png;base64,AA==");
  assert.equal(mapped.input[0].content[1].image_url, "https://example.test/image.png");
  assert.deepEqual(mapped.input[0].content[2], { type: "input_file", filename: "paper.pdf", file_data: "data:application/pdf;base64,JVBERg==" });
  assert.equal(mapped.input[0].content[3].file_url, "https://example.test/document.pdf");
  assert.equal(mapped.input[0].content[4].text, "plain document");
  assert.equal(mapped.input[1].output[0].type, "input_image");
  assert.equal(mapped.input[1].output[1].type, "input_file");
});

// Solid-colour libwebp fixtures: 3×2 VP8L, 5×4 VP8, 2×1 with transparency.
const webpSamples = [
  ["UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQmz70vP+BiOh/AAA=", 3, 2],
  ["UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoFAAQAAUAmJaACdLoB+AADsAD+9uYH/wJ34E78Cd/4E7/5BaVy3dgAAAA=", 5, 4],
  ["UklGRhwAAABXRUJQVlA4TA8AAAAvAQAAEAcQ/Y8CBiKi/wEA", 2, 1],
];
const webp = (data, media_type = "image/webp") => ({ type: "image", source: { type: "base64", media_type, data } });

function assertJpeg(part, width, height) {
  assert.equal(part.type, "input_image");
  assert.match(part.image_url, /^data:image\/jpeg;base64,/);
  const bytes = Buffer.from(part.image_url.split(",")[1], "base64");
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9);
  const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frame > 0);
  assert.equal(bytes.readUInt16BE(frame + 5), height);
  assert.equal(bytes.readUInt16BE(frame + 7), width);
}

test("Responses converts WebP screenshots in history, tool output and the latest turn without editing the transcript", () => {
  const body = request({ messages: [
    { role: "user", content: [webp(webpSamples[0][0]), { type: "text", text: "before" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "s", name: "screenshot", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "s", content: [webp(webpSamples[1][0], "image/WebP")] },
      webp(webpSamples[2][0]), webp("YWJj", "image/jpeg"),
      { type: "image", source: { type: "url", url: "https://example.test/screenshot.webp" } },
      { type: "text", text: "/compact" },
    ] },
  ] });
  const before = structuredClone(body);
  const { input } = toResponsesRequest(body);
  assertJpeg(input[0].content[0], 3, 2);
  assertJpeg(input[2].output[0], 5, 4);
  assertJpeg(input[3].content[0], 2, 1);
  assert.equal(input[3].content[1].image_url, "data:image/jpeg;base64,YWJj");
  assert.equal(input[3].content[2].image_url, "https://example.test/screenshot.webp");
  assert.equal(input[3].content[3].text, "/compact");
  assert.deepEqual(body, before);
});

test("Responses rejects corrupt or oversized WebP before sending image data upstream", () => {
  const large = Buffer.from(webpSamples[0][0], "base64");
  large.writeUInt32LE(0x0fffffff, 21); // VP8L header claims 16384 × 16384.
  for (const data of ["not-an-image", "cHJpdmF0ZQ==", webpSamples[1][0].slice(0, 44), large.toString("base64")]) {
    assert.throws(() => toResponsesRequest(request({ messages: [{ role: "user", content: [webp(data)] }] })),
      (error) => /WebP/.test(error.message) && !error.message.includes(data));
  }
});

test("custom function schemas retain optional fields and tool choice", () => {
  const schema = { type: "object", properties: { required: { type: "string" }, optional: { type: "number" } }, required: ["required"] };
  const mapped = toResponsesRequest(request({ tools: [{ name: "lookup", description: "Find a record", input_schema: schema }],
    tool_choice: { type: "tool", name: "lookup", disable_parallel_tool_use: true } }));
  assert.deepEqual(mapped.tools, [{ type: "function", name: "lookup", description: "Find a record", parameters: schema, strict: false }]);
  assert.deepEqual(mapped.tool_choice, { type: "function", name: "lookup" });
  assert.equal(mapped.parallel_tool_calls, false);
  assert.equal(toResponsesRequest(request({ tool_choice: { type: "any" } })).tool_choice, "required");
  assert.equal(toResponsesRequest(request({ tool_choice: { type: "none" } })).tool_choice, "none");
});

test("unsupported hosted tools and malformed inputs fail explicitly before sending", () => {
  assert.throws(() => toResponsesRequest(request({ tools: [{ type: "web_search_20250305", name: "web_search" }] })), /Hosted tool/);
  assert.throws(() => toResponsesRequest(request({ stop_sequences: ["STOP"] })), /stop_sequences/);
  assert.throws(() => toResponsesRequest(request({ messages: [{ role: "user", content: [{ type: "unknown" }] }] })), /Unsupported content/);
  assert.throws(() => toResponsesRequest(request({ max_tokens: -1 })), /positive integer/);
  assert.throws(() => toResponsesRequest(request({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "file:///secret" } }] }] })), /HTTP/);
});

test("unsupported and invalid message roles fail with Anthropic-compatible HTTP 400 schema wording", async () => {
  const systemMessage = "OpenAI Responses: Message role 'system' is not supported; Input should be 'user' or 'assistant'";
  const missingRoleMessage = "OpenAI Responses: Message role is missing or invalid; Input should be 'user' or 'assistant'";
  const rejectRequest = (body) => new Promise((resolve, reject) => {
    const req = responsesRequest({ gateway: "http://127.0.0.1:1/v1", key: "test-key" }, { timeout: 1000 }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    }, () => { throw new Error("unexpected network call"); });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });

  assert.throws(
    () => toResponsesRequest(request({ messages: [{ role: "user", content: "Hello" }, { role: "system", content: "reminder" }] })),
    { message: systemMessage },
  );
  assert.throws(
    () => toResponsesRequest(request({ messages: [{ role: "developer", content: "reminder" }] })),
    { message: "OpenAI Responses: Message role 'developer' is not supported; Input should be 'user' or 'assistant'" },
  );
  for (const malformed of [null, { content: "Hello" }, { role: 123, content: "Hello" }]) {
    assert.throws(() => toResponsesRequest(request({ messages: [malformed] })), { message: missingRoleMessage });
  }

  const systemRes = await rejectRequest(request({ messages: [{ role: "user", content: "Hello" }, { role: "system", content: "reminder" }] }));
  assert.equal(systemRes.status, 400);
  assert.deepEqual(systemRes.body, { type: "error", error: { type: "invalid_request_error", message: systemMessage } });

  for (const malformed of [null, { content: "Hello" }, { role: 123, content: "Hello" }]) {
    const res = await rejectRequest(request({ messages: [malformed] }));
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { type: "error", error: { type: "invalid_request_error", message: missingRoleMessage } });
  }
});

test("reasoning and JSON output controls are translated without copying Anthropic-only fields", () => {
  const mapped = toResponsesRequest(request({ thinking: { type: "adaptive" }, output_config: { effort: "max", format: { type: "json_schema", schema: { type: "object" } } }, temperature: 0.2 }));
  assert.deepEqual(mapped.reasoning, { effort: "xhigh" });
  assert.equal(mapped.text.format.type, "json_schema");
  assert.equal(mapped.temperature, 0.2);
  assert.equal(mapped.thinking, undefined);
  const xhigh = toResponsesRequest(request({ output_config: { effort: "xhigh" } }));
  assert.deepEqual(xhigh.reasoning, { effort: "xhigh" });
});

test("JSON Responses convert text, function calls, refusals, stop reasons and cached usage", () => {
  const mapped = fromResponsesResponse(response([textItem("Hello"), callItem(), { type: "message", content: [{ type: "refusal", refusal: "Cannot do that" }] }]));
  assert.equal(mapped.type, "message");
  assert.equal(mapped.content[0].text, "Hello");
  assert.deepEqual(mapped.content[1], { type: "tool_use", id: "call_fixture", name: "lookup", input: { id: 7 } });
  assert.equal(mapped.content[2].text, "Cannot do that");
  assert.equal(mapped.stop_reason, "tool_use");
  assert.deepEqual(mapped.usage, { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 });
  assert.equal(fromResponsesResponse(response()).stop_reason, "end_turn");
  assert.equal(fromResponsesResponse(response([textItem("partial")], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })).stop_reason, "max_tokens");
});

test("JSON failure and malformed tool calls do not look like successful empty responses", () => {
  assert.throws(() => fromResponsesResponse({ error: { message: "Quota exceeded" } }), /Quota exceeded/);
  assert.throws(() => fromResponsesResponse(response([], { status: "failed", error: { message: "failure" } })), /failure/);
  assert.throws(() => fromResponsesResponse(response([callItem("id", "lookup", "{")])), /Invalid JSON/);
  assert.throws(() => fromResponsesResponse(response([], { status: "incomplete", incomplete_details: { reason: "content_filter" } })), /content_filter/);
  assert.throws(() => fromResponsesResponse({ status: "completed" }), /missing output/);
});

test("encrypted reasoning round-trips opaquely without mixing it into user text", () => {
  const item = { type: "reasoning", id: "rs_fixture", summary: [{ type: "summary_text", text: "Checking facts" }], encrypted_content: "opaque-encrypted-state" };
  const answer = fromResponsesResponse(response([item, textItem("The answer")]));
  assert.equal(answer.content[0].type, "thinking");
  assert.equal(answer.content[0].thinking, "Checking facts");
  const mapped = toResponsesRequest(request({ messages: [{ role: "assistant", content: answer.content }, { role: "user", content: "Continue" }] }));
  assert.deepEqual(mapped.input[0], item);
  assert.equal(mapped.input[1].content, "The answer");
  const foreign = toResponsesRequest(request({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "anthropic-signature" }, { type: "text", text: "Visible" }] }] }));
  assert.deepEqual(foreign.input, [{ role: "assistant", content: "Visible" }]);
});

test("streamed text survives CRLF separators split at every UTF-8 byte", () => {
  const data = [
    event("response.created", { response: { id: "resp_fixture", model: "gpt-test" } }),
    event("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_fixture", content: [] } }),
    event("response.content_part.added", { output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
    event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "你好，" }),
    event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "世界 🌍" }),
    event("response.output_text.done", { output_index: 0, content_index: 0, text: "你好，世界 🌍" }),
    event("response.output_item.done", { output_index: 0, item: textItem("你好，世界 🌍") }),
    event("response.completed", { response: response([textItem("你好，世界 🌍")]) }),
  ].map((value) => sse(value, "\r\n")).join("");
  const result = translate([...Buffer.from(data)].map((byte) => Buffer.from([byte])));
  assert.deepEqual(result.errors, []);
  assert.equal(collect(result.events).content[0].text, "你好，世界 🌍");
  assert.equal(collect(result.events).usage.input_tokens, 10);
  assert.equal(result.events.filter((value) => value.type === "message_start").length, 1);
  assert.equal(result.events.filter((value) => value.type === "message_stop").length, 1);
});

test("streamed interleaved tool calls preserve independent IDs and JSON fragments", () => {
  const a = callItem("call_a", "lookup", '{"id":7}');
  const b = callItem("call_b", "lookup", '{"id":8}');
  const data = [
    event("response.created", { response: { id: "resp_fixture", model: "gpt-test" } }),
    event("response.output_item.added", { output_index: 0, item: { ...a, arguments: "" } }),
    event("response.output_item.added", { output_index: 1, item: { ...b, arguments: "" } }),
    event("response.function_call_arguments.delta", { output_index: 0, delta: '{"id":' }),
    event("response.function_call_arguments.delta", { output_index: 1, delta: '{"id":8' }),
    event("response.function_call_arguments.delta", { output_index: 0, delta: "7}" }),
    event("response.function_call_arguments.delta", { output_index: 1, delta: "}" }),
    event("response.function_call_arguments.done", { output_index: 0, arguments: a.arguments }),
    event("response.output_item.done", { output_index: 0, item: a }),
    event("response.output_item.done", { output_index: 1, item: b }),
    event("response.completed", { response: response([a, b]) }),
  ].map((value) => sse(value));
  const result = translate(data);
  assert.deepEqual(result.errors, []);
  const answer = collect(result.events);
  assert.equal(answer.stop_reason, "tool_use");
  assert.deepEqual(answer.content.map((block) => [block.id, block.input]), [["call_a", { id: 7 }], ["call_b", { id: 8 }]]);
  const requestAgain = toResponsesRequest(request({ messages: [{ role: "assistant", content: answer.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "seven" }, { type: "tool_result", tool_use_id: "call_b", content: "eight" }] }] }));
  assert.deepEqual(requestAgain.input.map((value) => value.call_id), ["call_a", "call_b", "call_a", "call_b"]);
});

test("done-only events and a completed payload fill omitted delta events without duplicate text", () => {
  const result = translate([
    sse(event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Hel" })),
    sse(event("response.completed", { response: response([textItem("Hello"), callItem()]) })),
  ]);
  assert.deepEqual(result.errors, []);
  assert.equal(collect(result.events).content[0].text, "Hello");
  assert.equal(collect(result.events).content[1].input.id, 7);
});

test("empty and tool-only completions terminate successfully", () => {
  for (const output of [[], [callItem()]]) {
    const result = translate([sse(event("response.completed", { response: response(output) }))]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.events.at(-1).type, "message_stop");
    assert.equal(collect(result.events).stop_reason, output.length ? "tool_use" : "end_turn");
  }
});

test("JSON fallback produces a complete stream and preserves all output types", () => {
  const body = response([textItem("Hello"), callItem()]);
  const data = JSON.stringify(body);
  const result = translate([data.slice(0, 6), data.slice(6)]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(collect(result.events), fromResponsesResponse(body));
});

test("max-output-token incomplete events terminate with max_tokens rather than end_turn", () => {
  const result = translate([sse(event("response.incomplete", { response: response([textItem("Partial")], {
    status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
  }) }))]);
  assert.deepEqual(result.errors, []);
  assert.equal(collect(result.events).stop_reason, "max_tokens");
});

test("streamed reasoning summary and encrypted signature can be replayed", () => {
  const reasoning = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Checking" }, { type: "summary_text", text: "Done" }], encrypted_content: "encrypted" };
  const result = translate([
    sse(event("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } })),
    sse(event("response.reasoning_summary_text.delta", { output_index: 0, summary_index: 0, delta: "Checking" })),
    sse(event("response.reasoning_summary_text.delta", { output_index: 0, summary_index: 1, delta: "Done" })),
    sse(event("response.output_item.done", { output_index: 0, item: reasoning })),
    sse(event("response.completed", { response: response([reasoning, textItem("Answer")]) })),
  ]);
  assert.deepEqual(result.errors, []);
  const converted = collect(result.events);
  assert.equal(converted.content[0].thinking, "Checking\nDone");
  const next = toResponsesRequest(request({ messages: [{ role: "assistant", content: converted.content }] }));
  assert.deepEqual(next.input[0], reasoning);
});

test("upstream failures, malformed events and truncation call error exactly once without success", () => {
  const fixtures = [
    [sse(event("response.failed", { response: { status: "failed", error: { message: "No credit" } } }))],
    [sse(event("error", { code: "server_error", message: "Try later" }))],
    ['data: {"type": bad}\n\n'],
    [sse(event("response.created", { response: { id: "resp" } })), "data: [DONE]\n\n"],
    [sse(event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "partial" }))],
    [JSON.stringify({ error: { message: "Gateway error" } })],
    [sse(event("response.completed", { response: { status: "completed" } }))],
    [sse(event("response.completed", { response: response([callItem("id", "lookup", "{")]) }))],
  ];
  for (const fixture of fixtures) {
    const result = translate(fixture);
    assert.equal(result.errors.length, 1, fixture.join(""));
    assert.equal(result.events.some((value) => value.type === "message_stop"), false, fixture.join(""));
  }
});

test("multiple SSE data lines and a final unterminated event are accepted", () => {
  const body = JSON.stringify(event("response.completed", { response: response([textItem("done")]) }));
  const split = body.indexOf(',"response"');
  const result = translate([`event: response.completed\ndata: ${body.slice(0, split + 1)}\ndata: ${body.slice(split + 1)}`]);
  assert.deepEqual(result.errors, []);
  assert.equal(collect(result.events).content[0].text, "done");
});

test("a UTF-8 byte order mark does not swallow the first SSE event", () => {
  const result = translate([Buffer.from("\uFEFF" + sse(event("response.completed", { response: response([textItem("done")]) })))]);
  assert.deepEqual(result.errors, []);
  assert.equal(collect(result.events).content[0].text, "done");
});

test("streaming reasoning deltas followed by empty final summary complete without throwing", () => {
  const chunks = [
    sse(event("response.output_item.added", {
      output_index: 0,
      item: { id: "rs_1", type: "reasoning", summary: [] },
    })),
    sse(event("response.reasoning_summary_text.delta", {
      output_index: 0,
      item_id: "rs_1",
      summary_index: 0,
      delta: "step 1 ",
    })),
    sse(event("response.reasoning_summary_text.delta", {
      output_index: 0,
      item_id: "rs_1",
      summary_index: 0,
      delta: "step 2",
    })),
    sse(event("response.output_item.done", {
      output_index: 0,
      item: { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "enc_sig" },
    })),
    sse(event("response.output_item.done", {
      output_index: 1,
      item: textItem("final answer"),
    })),
    sse(event("response.completed", {
      response: response([
        { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "enc_sig" },
        textItem("final answer"),
      ]),
    })),
  ].map((s) => Buffer.from(s));

  const result = translate(chunks);
  assert.deepEqual(result.errors, []);
  const msg = collect(result.events);
  assert.equal(msg.content[0].type, "thinking");
  assert.equal(msg.content[0].thinking, "step 1 step 2");
  assert.match(msg.content[0].signature, /^claudemom-responses-v1:/);
  assert.equal(msg.content[1].type, "text");
  assert.equal(msg.content[1].text, "final answer");
});
