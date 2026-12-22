// OpenAI Responses ↔ Anthropic Messages. Transport and credentials stay with the caller.
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { convertWebpInWorker, convertWebpUrls } from "./webp.mjs";

const REASONING_SIGNATURE = "claudemom-responses-v1:";
const MAX_BUFFER = 32 * 1024 * 1024;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const invalid = (message) => new Error(`OpenAI Responses: ${message}`);
const string = (value, label, empty = false) => {
  if (typeof value !== "string" || (!empty && !value)) throw invalid(`${label} must be a string`);
  return value;
};
const tokens = (value) => Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

function usageOf(value) {
  const cached = tokens(value?.input_tokens_details?.cached_tokens);
  // Anthropic input_tokens excludes cache reads; OpenAI input_tokens includes them.
  return {
    input_tokens: Math.max(0, tokens(value?.input_tokens) - cached),
    output_tokens: tokens(value?.output_tokens),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

function errorMessage(value) {
  const error = value?.error;
  if (typeof error === "string") return error;
  if (typeof error?.message === "string") return error.message;
  if (typeof value?.message === "string") return value.message;
  return "The upstream response failed";
}

function httpUrl(value, label) {
  string(value, label);
  let url;
  try { url = new URL(value); } catch { throw invalid(`${label} is not a URL`); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw invalid(`${label} must be an HTTP(S) URL without embedded credentials`);
  }
  return value;
}

function mediaPart(block) {
  const source = block.source;
  if (!record(source)) throw invalid(`${block.type} requires a source`);
  if (block.type === "image") {
    if (source.type === "url") return { type: "input_image", image_url: httpUrl(source.url, "image URL") };
    if (source.type === "base64") {
      const mime = string(source.media_type, "image media_type");
      if (!/^image\/[A-Za-z0-9.+-]+$/.test(mime)) throw invalid("Invalid image media_type");
      return { type: "input_image", image_url: `data:${mime};base64,${string(source.data, "image data")}` };
    }
    throw invalid(`Unsupported image source: ${source.type}`);
  }
  if (source.type === "text") return { type: "input_text", text: string(source.data, "document text", true) };
  const filename = typeof block.title === "string" && block.title ? block.title
    : typeof block.filename === "string" && block.filename ? block.filename : "document.pdf";
  if (source.type === "url") return { type: "input_file", file_url: httpUrl(source.url, "document URL") };
  if (source.type === "base64") {
    const mime = source.media_type || "application/pdf";
    if (mime !== "application/pdf") throw invalid(`Unsupported document media_type: ${mime}`);
    return { type: "input_file", filename, file_data: `data:${mime};base64,${string(source.data, "document data")}` };
  }
  throw invalid(`Unsupported document source: ${source.type}`);
}

function contentPart(block) {
  if (!record(block)) throw invalid("Content blocks must be objects");
  if (block.type === "text") return { type: "input_text", text: string(block.text, "text", true) };
  if (block.type === "image" || block.type === "document") return mediaPart(block);
  throw invalid(`Unsupported content block: ${block.type || "unknown"}`);
}

function toolOutput(block) {
  const content = block.content ?? "";
  if (typeof content === "string" && !block.is_error) return content;
  const parts = typeof content === "string" ? [{ type: "input_text", text: content }]
    : Array.isArray(content) ? content.map(contentPart) : null;
  if (!parts) throw invalid("tool_result content must be text or content blocks");
  return block.is_error ? [{ type: "input_text", text: "[Tool execution error]" }, ...parts] : parts;
}

function reasoningItem(block) {
  if (typeof block.signature !== "string" || !block.signature.startsWith(REASONING_SIGNATURE)) return null;
  try {
    const item = JSON.parse(Buffer.from(block.signature.slice(REASONING_SIGNATURE.length), "base64").toString("utf8"));
    if (item.type !== "reasoning" || typeof item.encrypted_content !== "string" || !Array.isArray(item.summary)) {
      throw invalid("Invalid saved reasoning signature");
    }
    return item;
  } catch { throw invalid("Invalid saved reasoning signature"); }
}

function toInput(messages) {
  const input = [];
  for (const message of messages) {
    // Keep Anthropic's role schema wording so clients with mid-conversation system fallback can downgrade cleanly.
    if (!record(message) || typeof message.role !== "string") {
      throw invalid("Message role is missing or invalid; Input should be 'user' or 'assistant'");
    }
    if (!["user", "assistant"].includes(message.role)) {
      throw invalid(`Message role '${message.role}' is not supported; Input should be 'user' or 'assistant'`);
    }
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (!Array.isArray(blocks)) throw invalid("Message content must be text or content blocks");
    let pending = [];
    const flush = () => {
      if (!pending.length) return;
      if (message.role === "assistant") {
        if (pending.some((part) => part.type !== "input_text")) throw invalid("Assistant image/document history is not supported");
        input.push({ role: "assistant", content: pending.map((part) => part.text).join("\n") });
      } else input.push({ role: "user", content: pending });
      pending = [];
    };
    for (const block of blocks) {
      if (!record(block)) throw invalid("Content blocks must be objects");
      if (block.type === "tool_use") {
        flush();
        if (message.role !== "assistant") throw invalid("tool_use requires an assistant message");
        if (!record(block.input)) throw invalid("tool_use input must be an object");
        input.push({ type: "function_call", call_id: string(block.id, "tool_use id"),
          name: string(block.name, "tool_use name"), arguments: JSON.stringify(block.input) });
      } else if (block.type === "tool_result") {
        flush();
        if (message.role !== "user") throw invalid("tool_result requires a user message");
        input.push({ type: "function_call_output", call_id: string(block.tool_use_id, "tool_result tool_use_id"), output: toolOutput(block) });
      } else if (block.type === "thinking" || block.type === "redacted_thinking") {
        flush();
        if (message.role !== "assistant") throw invalid("thinking requires an assistant message");
        // An Anthropic model's private reasoning is not portable to a different provider.
        // Only opaque Responses reasoning produced by this adapter is replayed.
        const item = reasoningItem(block);
        if (item) input.push(item);
      } else pending.push(contentPart(block));
    }
    flush();
  }
  return input;
}

function mapResponsesRequest(body) {
  if (!record(body)) throw invalid("Expected an Anthropic request object");
  if (!Array.isArray(body.messages)) throw invalid("messages must be an array");
  if (body.stop_sequences?.length) throw invalid("stop_sequences are not supported by the Responses API");
  const result = {
    model: string(body.model, "model"),
    input: toInput(body.messages),
    stream: body.stream === true,
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  if (body.system !== undefined) {
    if (typeof body.system === "string") result.instructions = body.system;
    else if (Array.isArray(body.system)) {
      result.instructions = body.system.map((block) => {
        if (block?.type !== "text") throw invalid("Only text system blocks are supported");
        return string(block.text, "system text", true);
      }).join("\n\n");
    } else throw invalid("system must be text or text blocks");
  }
  if (body.max_tokens !== undefined) {
    if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0) throw invalid("max_tokens must be a positive integer");
    result.max_output_tokens = Math.max(16, body.max_tokens);
  }
  for (const field of ["temperature", "top_p"]) if (body[field] !== undefined) result[field] = body[field];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw invalid("tools must be an array");
    result.tools = body.tools.map((tool) => {
      if (!record(tool) || (tool.type !== undefined && tool.type !== "custom")) {
        throw invalid(`Hosted tool ${tool?.type || "unknown"} is not supported; use a client function tool`);
      }
      if (!record(tool.input_schema)) throw invalid("Function tools require input_schema");
      const mapped = { type: "function", name: string(tool.name, "tool name"), parameters: tool.input_schema, strict: false };
      if (typeof tool.description === "string") mapped.description = tool.description;
      return mapped;
    });
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (!record(choice)) throw invalid("tool_choice must be an object");
    if (choice.type === "auto" || choice.type === "none") result.tool_choice = choice.type;
    else if (choice.type === "any") result.tool_choice = "required";
    else if (choice.type === "tool") result.tool_choice = { type: "function", name: string(choice.name, "tool_choice name") };
    else throw invalid(`Unsupported tool_choice: ${choice.type}`);
    if (choice.disable_parallel_tool_use !== undefined) result.parallel_tool_calls = !choice.disable_parallel_tool_use;
  }
  const effort = body.output_config?.effort;
  if (effort && ["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    result.reasoning = { effort: effort === "max" ? "xhigh" : effort };
  } else if (body.thinking?.type === "enabled" || body.thinking?.type === "adaptive") {
    result.reasoning = { effort: "high" };
  }
  const format = body.output_config?.format;
  if (format !== undefined) {
    if (format?.type !== "json_schema" || !record(format.schema)) throw invalid("Unsupported output format");
    result.text = { format: { type: "json_schema", name: "claudemom_response", schema: format.schema, strict: false } };
  }
  // Include replayed turns and function_call_output. URL sources stay remote.
  const images = [];
  for (const item of result.input) {
    const parts = item.type === "function_call_output" ? item.output : item.content;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part.type === "input_image" && /^data:image\/webp;base64,/i.test(part.image_url)) images.push(part);
    }
  }
  return { result, images };
}

/** Convert a complete Anthropic request without mutating the source transcript. */
export function toResponsesRequest(body) {
  const { result, images } = mapResponsesRequest(body);
  const urls = convertWebpUrls(images.map((image) => image.image_url));
  images.forEach((image, i) => { image.image_url = urls[i]; });
  return result;
}

/** Gateway path: offload only WebP decoding and encoding, before any upstream I/O. */
export async function prepareResponsesRequest(body, signal) {
  const { result, images } = mapResponsesRequest(body);
  if (images.length) {
    const urls = await convertWebpInWorker(images.map((image) => image.image_url), signal);
    images.forEach((image, i) => { image.image_url = urls[i]; });
  }
  return result;
}

function reasoningBlock(item) {
  const summary = Array.isArray(item.summary) ? item.summary : [];
  const thinking = summary.filter((part) => part?.type === "summary_text").map((part) => part.text || "").join("\n");
  if (!thinking && !item.encrypted_content) return null;
  const block = { type: "thinking", thinking };
  if (typeof item.encrypted_content === "string") {
    const saved = { type: "reasoning", ...(typeof item.id === "string" ? { id: item.id } : {}),
      summary, encrypted_content: item.encrypted_content };
    block.signature = REASONING_SIGNATURE + Buffer.from(JSON.stringify(saved)).toString("base64");
  }
  return block;
}

function toolBlock(item) {
  let input;
  try { input = JSON.parse(item.arguments || "{}"); } catch { throw invalid(`Invalid JSON arguments for ${item.name || "function"}`); }
  if (!record(input)) throw invalid("Function call arguments must be an object");
  return { type: "tool_use", id: string(item.call_id, "function call_id"), name: string(item.name, "function name"), input };
}

function responseBlocks(body) {
  if (!Array.isArray(body.output)) throw invalid("Response is missing output");
  const blocks = [];
  for (const item of body.output) {
    if (!record(item)) throw invalid("Invalid output item");
    if (item.type === "message") {
      if (!Array.isArray(item.content)) throw invalid("Response message is missing content");
      for (const part of item.content) {
        if (part?.type === "output_text") blocks.push({ type: "text", text: string(part.text, "output text", true) });
        else if (part?.type === "refusal") blocks.push({ type: "text", text: string(part.refusal, "refusal", true) });
        else throw invalid(`Unsupported output content: ${part?.type || "unknown"}`);
      }
    } else if (item.type === "function_call") blocks.push(toolBlock(item));
    else if (item.type === "reasoning") {
      const block = reasoningBlock(item);
      if (block) blocks.push(block);
    } else throw invalid(`Unsupported output item: ${item.type || "unknown"}`);
  }
  return blocks;
}

function assertResponse(body) {
  if (!record(body)) throw invalid("Invalid response object");
  if (body.error || ["failed", "cancelled"].includes(body.status)) throw invalid(errorMessage(body));
  if (body.status && !["completed", "incomplete"].includes(body.status)) throw invalid(`Response has not completed (${body.status})`);
  if (body.status === "incomplete" && body.incomplete_details?.reason !== "max_output_tokens") {
    throw invalid(`Response incomplete: ${body.incomplete_details?.reason || "unknown reason"}`);
  }
}

function stopReason(body, hasTools) {
  return body.status === "incomplete" ? "max_tokens" : hasTools ? "tool_use" : "end_turn";
}

/** Convert a successful JSON Responses response to the Anthropic Messages shape. */
export function fromResponsesResponse(body, fallbackModel = "") {
  assertResponse(body);
  const content = responseBlocks(body);
  return {
    id: typeof body.id === "string" ? body.id : `msg_${crypto.randomUUID()}`,
    type: "message", role: "assistant",
    model: typeof body.model === "string" ? body.model : fallbackModel,
    content,
    stop_reason: stopReason(body, content.some((block) => block.type === "tool_use")),
    stop_sequence: null,
    usage: usageOf(body.usage),
  };
}

/**
 * Incremental Responses SSE → Anthropic SSE event objects. The caller serializes each
 * emitted event. Errors are terminal and reported exactly once through error(message).
 */
export function createResponsesStreamTranslator({ model = "", emit, error }) {
  const decoder = new StringDecoder("utf8");
  let buffer = "", raw = "", mode = null, pendingCr = false;
  let started = false, finished = false, nextIndex = 0, hadTools = false;
  let responseId = `msg_${crypto.randomUUID()}`, responseModel = model;
  const items = new Map();
  const blocks = new Map();
  const fail = (message) => {
    if (finished) return;
    finished = true;
    error(String(message));
  };
  const send = (event) => { if (!finished) emit(event); };
  const start = (response = {}) => {
    if (started || finished) return;
    started = true;
    responseId = typeof response.id === "string" ? response.id : responseId;
    responseModel = typeof response.model === "string" ? response.model : responseModel;
    send({ type: "message_start", message: { id: responseId, type: "message", role: "assistant", model: responseModel,
      content: [], stop_reason: null, stop_sequence: null, usage: usageOf(response.usage) } });
  };
  const getBlock = (key, initial) => {
    let block = blocks.get(key);
    if (block) return block;
    start();
    block = { index: nextIndex++, text: "", arguments: "", stopped: false, initial };
    blocks.set(key, block);
    if (initial.type === "tool_use") hadTools = true;
    send({ type: "content_block_start", index: block.index, content_block: initial });
    return block;
  };
  const close = (block) => {
    if (!block || block.stopped) return;
    block.stopped = true;
    send({ type: "content_block_stop", index: block.index });
  };
  const append = (block, text, kind = "text_delta") => {
    if (!text) return;
    if (block.stopped) throw invalid("Received content after its block had completed");
    const field = kind === "input_json_delta" ? "partial_json" : kind === "thinking_delta" ? "thinking" : "text";
    if (kind === "input_json_delta") block.arguments += text;
    else block.text += text;
    send({ type: "content_block_delta", index: block.index, delta: { type: kind, [field]: text } });
  };
  const appendFinal = (block, finalText, kind = "text_delta") => {
    const before = kind === "input_json_delta" ? block.arguments : block.text;
    if (typeof finalText !== "string") return;
    if (!finalText.startsWith(before)) throw invalid("Final output does not match streamed deltas");
    append(block, finalText.slice(before.length), kind);
  };
  const getTool = (outputIndex, item) => {
    if (!item || item.type !== "function_call" || !item.name || !item.call_id) return null;
    return getBlock(`${outputIndex}:tool`, { type: "tool_use", id: item.call_id, name: item.name, input: {} });
  };
  const finishItem = (outputIndex, item, terminal = false) => {
    if (!record(item)) throw invalid("Invalid output item");
    const prior = items.get(outputIndex) || {};
    const merged = { ...prior, ...item };
    items.set(outputIndex, merged);
    if (item.type === "function_call") {
      const block = getTool(outputIndex, merged);
      if (!block) throw invalid("Function call is missing its name or call_id");
      if (!block.stopped) {
        appendFinal(block, merged.arguments || "{}", "input_json_delta");
        // A truncated tool call must never be surfaced as an executable complete tool.
        toolBlock({ ...merged, arguments: block.arguments });
        close(block);
      }
    } else if (item.type === "message") {
      for (const [contentIndex, part] of (item.content || []).entries()) {
        if (!["output_text", "refusal"].includes(part?.type)) throw invalid(`Unsupported output content: ${part?.type}`);
        const key = `${outputIndex}:content:${contentIndex}`;
        const block = getBlock(key, { type: "text", text: "" });
        if (!block.stopped) {
          appendFinal(block, part.type === "refusal" ? part.refusal : part.text);
          close(block);
        }
      }
    } else if (item.type === "reasoning") {
      const converted = reasoningBlock(merged);
      const existing = blocks.get(`${outputIndex}:reasoning`);
      if (converted || existing) {
        const block = existing || getBlock(`${outputIndex}:reasoning`, { type: "thinking", thinking: "" });
        if (!block.stopped) {
          if (converted?.thinking) appendFinal(block, converted.thinking, "thinking_delta");
          if (converted?.signature) send({ type: "content_block_delta", index: block.index,
            delta: { type: "signature_delta", signature: converted.signature } });
          close(block);
        }
      }
    } else if (terminal) throw invalid(`Unsupported output item: ${item.type || "unknown"}`);
  };
  const resolveOutputIndex = (item, fallbackIndex) => {
    if (typeof item?.id === "string" && item.id) {
      for (const [idx, known] of items.entries()) {
        if (known?.id === item.id) return idx;
      }
    }
    return fallbackIndex;
  };
  const complete = (response) => {
    assertResponse(response);
    if (!Array.isArray(response.output)) throw invalid("Completed response is missing output");
    start(response);
    response.output.forEach((item, index) => finishItem(resolveOutputIndex(item, index), item, true));
    for (const block of blocks.values()) {
      if (block.initial.type === "tool_use" && !block.stopped) {
        toolBlock({ call_id: block.initial.id, name: block.initial.name, arguments: block.arguments || "{}" });
      }
      close(block);
    }
    send({ type: "message_delta", delta: { stop_reason: stopReason(response, hadTools), stop_sequence: null }, usage: usageOf(response.usage) });
    send({ type: "message_stop" });
    finished = true;
  };
  const dispatch = (event) => {
    if (finished) return;
    if (!record(event)) throw invalid("Invalid SSE event");
    switch (event.type) {
      case "response.created":
      case "response.in_progress":
        start(event.response);
        break;
      case "response.output_item.added": {
        items.set(event.output_index, event.item);
        if (event.item?.type === "function_call") getTool(event.output_index, event.item);
        break;
      }
      case "response.content_part.added": {
        if (event.part?.type === "output_text" || event.part?.type === "refusal") {
          const block = getBlock(`${event.output_index}:content:${event.content_index}`, { type: "text", text: "" });
          const value = event.part.type === "refusal" ? event.part.refusal : event.part.text;
          if (value) appendFinal(block, value);
        }
        break;
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const block = getBlock(`${event.output_index}:content:${event.content_index ?? 0}`, { type: "text", text: "" });
        append(block, string(event.delta, "text delta", true));
        break;
      }
      case "response.output_text.done":
      case "response.refusal.done": {
        const block = getBlock(`${event.output_index}:content:${event.content_index ?? 0}`, { type: "text", text: "" });
        if (!block.stopped) appendFinal(block, event.type === "response.refusal.done" ? event.refusal : event.text);
        break;
      }
      case "response.function_call_arguments.delta": {
        const item = items.get(event.output_index);
        const block = getTool(event.output_index, item);
        if (!block) throw invalid("Function arguments arrived before call metadata");
        append(block, string(event.delta, "function arguments delta", true), "input_json_delta");
        break;
      }
      case "response.function_call_arguments.done": {
        const item = { ...items.get(event.output_index), ...("name" in event ? { name: event.name } : {}) };
        const block = getTool(event.output_index, item);
        if (!block) throw invalid("Function call metadata is missing");
        if (!block.stopped) appendFinal(block, event.arguments, "input_json_delta");
        break;
      }
      case "response.reasoning_summary_text.delta": {
        // Summary parts are combined in one Anthropic thinking block; subsequent parts
        // have an explicit separator so their completed form can be reconciled exactly.
        const block = getBlock(`${event.output_index}:reasoning`, { type: "thinking", thinking: "" });
        const summaryIndex = event.summary_index ?? 0;
        if (block.summaryIndex !== undefined && block.summaryIndex !== summaryIndex) append(block, "\n", "thinking_delta");
        block.summaryIndex = summaryIndex;
        append(block, string(event.delta, "reasoning summary delta", true), "thinking_delta");
        break;
      }
      case "response.output_item.done":
        finishItem(event.output_index, event.item, true);
        break;
      case "response.completed":
      case "response.incomplete":
        complete({ ...event.response, status: event.type === "response.incomplete" ? "incomplete" : event.response?.status || "completed" });
        break;
      case "response.failed":
      case "error":
        fail(errorMessage(event.response || event));
        break;
      default:
        // Transport lifecycle, annotation, and part-done events carry no extra text.
        if (event.error) fail(errorMessage(event));
    }
  };
  const parseBlock = (block) => {
    const data = block.split("\n").filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, "")).join("\n").trim();
    if (!data || data === "[DONE]") return;
    let event;
    try { event = JSON.parse(data); } catch { throw invalid("Malformed JSON in Responses stream"); }
    dispatch(event);
  };
  const feed = (text) => {
    if (finished) return;
    let next = (pendingCr ? "\r" : "") + text;
    pendingCr = next.endsWith("\r");
    if (pendingCr) next = next.slice(0, -1);
    next = next.replace(/\r\n?/g, "\n");
    if (mode === null) {
      raw += next;
      if (raw.startsWith("\uFEFF")) raw = raw.slice(1);
      if (raw.length > MAX_BUFFER) throw invalid("Responses data exceeded the buffer limit");
      const leading = raw.trimStart();
      if (!leading) return;
      if (leading.startsWith("{") || leading.startsWith("[")) mode = "json";
      else if (/^(?:data:|event:|:|id:|retry:)/.test(leading)) { mode = "sse"; buffer = raw; raw = ""; }
      else if (leading.length > 16) throw invalid("Unrecognized Responses stream format");
      else return;
    } else if (mode === "json") raw += next;
    else buffer += next;
    if (mode === "json") {
      if (raw.length > MAX_BUFFER) throw invalid("Responses JSON exceeded the buffer limit");
      return;
    }
    let at;
    while ((at = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      parseBlock(block);
      if (finished) return;
    }
    if (buffer.length > MAX_BUFFER) throw invalid("Responses event exceeded the buffer limit");
  };
  return {
    write(chunk) {
      if (finished) return;
      try { feed(typeof chunk === "string" ? chunk : decoder.write(chunk)); }
      catch (exception) { fail(exception.message); }
    },
    end() {
      if (finished) return;
      try {
        feed(decoder.end() + (pendingCr ? "\n" : ""));
        if (mode === "json") {
          let body;
          try { body = JSON.parse(raw); } catch { throw invalid("Malformed Responses JSON response"); }
          complete(body);
        } else if (buffer.trim()) parseBlock(buffer);
        if (!finished) fail("OpenAI Responses stream ended before a completed response");
      } catch (exception) { fail(exception.message); }
    },
  };
}
