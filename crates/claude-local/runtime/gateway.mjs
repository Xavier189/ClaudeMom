import { PassThrough, Writable } from "node:stream";
import { createResponsesStreamTranslator, fromResponsesResponse, prepareResponsesRequest } from "./responses.mjs";

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 32 * 1024 * 1024;

export function responsesTarget(base) {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = /\/responses$/.test(path) ? path : `${path}${/\/v1$/.test(path) ? "" : "/v1"}/responses`;
  url.search = "";
  return url;
}

/** A ClientRequest-like boundary keeps all Chat, Code and title paths on one adapter. */
export function responsesRequest(config, options, callback, transport) {
  let upstream;
  let incoming;
  let response;
  let ended = false;
  let bytes = 0;
  let timeout = options.timeout;
  const chunks = [];
  const conversion = new AbortController();
  const redact = (value) => String(value || "Upstream request failed").split(config.key).join("[redacted]").slice(0, 1000);
  const errorBody = (message, type = "api_error") => ({ type: "error", error: { type, message: redact(message) } });
  const request = new Writable({
    autoDestroy: false,
    write(chunk, _encoding, next) {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES) return next(new Error("Model request exceeds 32 MiB"));
      chunks.push(Buffer.from(chunk));
      next();
    },
    async final(next) {
      let original;
      let payload;
      let target;
      try {
        original = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        chunks.length = 0;
        const mapped = await prepareResponsesRequest(original, conversion.signal);
        if (request.destroyed) return next();
        payload = Buffer.from(JSON.stringify(mapped));
        if (payload.length > MAX_REQUEST_BYTES) throw new Error("OpenAI Responses: 转换后的请求超过 32 MiB，请减少图片或缩小尺寸。");
        target = responsesTarget(config.gateway);
      } catch (error) {
        if (!request.destroyed) respond(400, errorBody(error.message, "invalid_request_error"));
        next();
        return;
      }
      try {
        upstream = transport(target, {
          hostname: target.hostname,
          port: target.port || (target.protocol === "https:" ? 443 : 80),
          path: target.pathname + target.search,
          method: "POST",
          timeout,
          headers: {
            host: target.host,
            "content-type": "application/json",
            "content-length": payload.length,
            authorization: `Bearer ${config.key}`,
            accept: original.stream ? "text/event-stream" : "application/json",
          },
        }, (res) => consume(res, original));
        upstream.on("error", (error) => {
          if (!request.destroyed) {
            const wrapped = new Error(redact(error.message));
            if (error?.code) wrapped.code = error.code;
            request.destroy(wrapped);
          }
        });
        upstream.on("timeout", () => request.emit("timeout"));
        upstream.end(payload);
        next();
      } catch (error) {
        next(new Error(redact(error.message)));
      }
    },
    destroy(error, next) {
      conversion.abort();
      upstream?.destroy();
      incoming?.destroy();
      // The request emits failures; response consumers may only observe the readable close.
      // Do not create an additional unhandled error when a client cancels an in-flight title.
      if (response && !ended) response.destroy();
      next(error);
    },
  });
  Object.defineProperty(request, "reusedSocket", {
    get() { return Boolean(upstream?.reusedSocket); },
  });
  request.setTimeout = (ms, handler) => {
    timeout = ms;
    if (handler) request.once("timeout", handler);
    upstream?.setTimeout(ms);
    return request;
  };

  function begin(status, stream) {
    response = new PassThrough();
    response.statusCode = status;
    response.headers = { "content-type": stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8", "cache-control": "no-store" };
    response.on("close", () => { if (!ended) { upstream?.destroy(); incoming?.destroy(); } });
    callback(response);
    return response;
  }

  function respond(status, body) {
    begin(status, false);
    ended = true;
    response.end(JSON.stringify(body));
  }

  function consume(res, original) {
    incoming = res;
    const status = res.statusCode || 502;
    const isSse = String(res.headers["content-type"] || "").includes("text/event-stream");
    if (status < 200 || status >= 300) {
      const raw = [];
      let size = 0;
      res.on("data", (chunk) => { if (size < 65536) raw.push(chunk.subarray(0, 65536 - size)); size += chunk.length; });
      res.on("end", () => {
        let detail;
        try { const parsed = JSON.parse(Buffer.concat(raw).toString("utf8")); detail = parsed.error?.message || parsed.message || parsed.error; } catch {}
        respond(status, errorBody(`上游返回 HTTP ${status}${typeof detail === "string" ? `：${detail}` : ""}`));
      });
      res.on("error", () => { if (!request.destroyed) request.destroy(new Error("Upstream error response interrupted")); });
      res.on("aborted", () => { if (!request.destroyed) request.destroy(new Error("Upstream response interrupted")); });
      return;
    }
    if (original.stream === true) {
      begin(200, true);
      let failed = false;
      const fail = (message) => {
        if (ended || failed) return;
        failed = true;
        response.write(`event: error\ndata: ${JSON.stringify(errorBody(message))}\n\n`);
        ended = true;
        response.end();
        upstream?.destroy();
      };
      const parser = createResponsesStreamTranslator({
        model: original.model,
        emit(event) { if (!ended) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); },
        error: fail,
      });
      res.on("data", (chunk) => {
        if (ended) return;
        try { parser.write(chunk); } catch (error) { fail(error.message); }
        if (!response.writableNeedDrain) return;
        res.pause();
        response.once("drain", () => res.resume());
      });
      res.on("end", () => {
        if (ended) return;
        try { parser.end(); } catch (error) { fail(error.message); }
        if (!ended) { ended = true; response.end(); }
      });
      res.on("error", () => fail("OpenAI Responses stream interrupted"));
      res.on("aborted", () => fail("OpenAI Responses stream interrupted"));
      return;
    }
    const raw = [];
    let size = 0;
    let failed = false;
    const fail = (message) => {
      if (ended || failed) return;
      failed = true;
      respond(502, errorBody(message));
      upstream?.destroy();
    };
    // A few providers return SSE even for stream:false. Rebuild the complete Anthropic message.
    let message;
    const inputs = new Map();
    const parser = isSse ? createResponsesStreamTranslator({
      model: original.model,
      error: fail,
      emit(event) {
        if (event.type === "message_start") message = { ...event.message, content: [] };
        else if (event.type === "content_block_start" && message) message.content[event.index] = structuredClone(event.content_block);
        else if (event.type === "content_block_delta" && message) {
          const block = message.content[event.index];
          if (event.delta.type === "text_delta") block.text += event.delta.text;
          else if (event.delta.type === "thinking_delta") block.thinking += event.delta.thinking;
          else if (event.delta.type === "signature_delta") block.signature = (block.signature || "") + event.delta.signature;
          else if (event.delta.type === "input_json_delta") inputs.set(event.index, (inputs.get(event.index) || "") + event.delta.partial_json);
        } else if (event.type === "content_block_stop" && inputs.has(event.index)) {
          message.content[event.index].input = JSON.parse(inputs.get(event.index));
        } else if (event.type === "message_delta" && message) {
          Object.assign(message, event.delta);
          message.usage = { ...message.usage, ...event.usage };
        }
      },
    }) : null;
    res.on("data", (chunk) => {
      if (ended) return;
      size += chunk.length;
      if (size > MAX_JSON_BYTES) return fail("Upstream response exceeds 32 MiB");
      try { if (parser) parser.write(chunk); else raw.push(chunk); } catch (error) { fail(error.message); }
    });
    res.on("end", () => {
      if (ended) return;
      try {
        if (parser) parser.end();
        else message = fromResponsesResponse(JSON.parse(Buffer.concat(raw).toString("utf8")), original.model);
        if (!ended && message) respond(200, message);
        else if (!ended) fail("Empty OpenAI Responses result");
      } catch (error) { fail(error.message); }
    });
    res.on("error", () => fail("OpenAI Responses result interrupted"));
    res.on("aborted", () => fail("OpenAI Responses result interrupted"));
  }
  return request;
}
