// ConversationService 的本地实现：StreamTimeline 长连接 + PerformAction + 其余方法兜底。
//
// 协议：Connect RPC。
//   - server-streaming（StreamTimeline / StreamConversationList / StreamPromptComparison）
//     → application/connect+proto，响应是 [flag][len][protobuf] 帧序列，flag 0x02 结束帧。
//   - unary（其余）→ application/proto，响应是裸 protobuf 消息。
//
// 会话状态由 proxy.mjs 提供；受管运行时按变更保存，完成一轮后立即落盘。

import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";
import { gatewayErrorText, gatewayHttpError, gatewayModel, gatewayTarget, isRetryableStaleSocketError, opencodeSessionHeaders, runtimeConfig, withConversationCache } from "./runtime.mjs";
import { withProjectContext } from "./projects.mjs";
import { withMemoryContext } from "./memory.mjs";
import {
  decode, get, asStr, asMsg, asInt, ld, vi,
  requestMessages, frame, endFrame,
  conversation, message, displayGroup, contentBlock,
  conversationUpdate, contentBlockAppend, streamEvent,
  streamTimelineResponse, streamError, mutationAck, performActionResponse,
  readConversationResponse, readHistoryResponse, reportViewingResponse,
  newConversationDefaultsResponse, listConversationsResponse,
  sendAndSettleResponse,
} from "./rpc.mjs";

const runtime = runtimeConfig();

/** 有 artifact 工具时给模型的一段说明（只在本机 store 里创作，不需要 claude.ai）。 */
const ARTIFACT_SYSTEM = [
  "Artifacts: when the user asks for a page, dashboard, poster, design, slides, design system or any visual deliverable, build it with the artifact tools instead of pasting HTML into the reply.",
  "Type slugs: Design = bcd2878f-a88d-4094-a616-8e39d8a5fd8a, Slides = 3e9dc3d6-8a10-4143-ac0b-5af4f2b03a61, Docs = c8f0b311-af6a-4d22-a07b-61eb818fc35d, Design System = 23336be2-ea67-47fa-abc1-ead8c645a326 (a bare name also works).",
  "Before creating a design or slides artifact, call mcp__claude-artifacts__list_design_systems to check for a default or available design system and apply its tokens when present.",
  "Call mcp__claude-artifacts__create_from_type with the type slug to get an artifact id, then mcp__claude-artifacts__publish_version with project/ files (project/index.html, project/canvas.json, project/tokens.json …).",
  "Files must be self-contained HTML (inline CSS/JS). After publishing, keep the chat reply short and say the artifact opens in the Artifact panel.",
].join(" ");

function defaultGatewayRequest(target, options, callback) {
  return (target.protocol === "https:" ? https : http).request(options, callback);
}

/**
 * 仅当上游明确报「不支持 tools / tool_use / function calling」时才回退到无工具模式；
 * 绝不按宽泛的 `invalid_request_error` 或 400 重试，以免超长/参数错/限额触发无意义重发。
 */
export function isToolsUnsupportedError(message) {
  const text = String(message || "");
  return (
    /\btools?\b[^.\n]{0,60}\b(?:not\s+support\w*|unsupported|disallowed|forbidden|unknown|unrecognized)\b/i.test(text) ||
    /\b(?:unsupported|unknown|unrecognized|unexpected)\b[^.\n]{0,40}\b(?:field|param(?:eter)?|property)?\s*["'`]?tools?["'`]?\b/i.test(text) ||
    /\b(?:does\s+not|doesn't|do\s+not|cannot)\s+support\s+(?:function(?:s|\s+calling)?|tools?|tool\s+(?:use|calling))\b/i.test(text) ||
    /\btool[_\s-]?use\b[^.\n]{0,40}\b(?:not\s+support\w*|unsupported)\b/i.test(text) ||
    /\binput_schema\b[^.\n]{0,40}\b(?:not\s+support\w*|unsupported|invalid)\b/i.test(text)
  );
}

function appendSystemPrompt(payload, extra) {
  if (!extra) return payload;
  if (Array.isArray(payload.system)) {
    return { ...payload, system: [...payload.system, { type: "text", text: extra }] };
  }
  if (typeof payload.system === "string" && payload.system.trim()) {
    return { ...payload, system: `${payload.system}\n\n${extra}` };
  }
  return { ...payload, system: extra };
}

/**
 * 调网关拿一轮回复（支持 thinking / text 增量流与 tool_use 块累积，保留项目上下文、记忆上下文、Prompt Cache 与 session 头）。
 * 返回 { text, toolCalls: [{id, name, input}], stopReason }；文本/思考增量走 callbacks。
 */
function anthropicTurn(messages, model, tools, signal, callbacks, request = defaultGatewayRequest, sessionId, context = null, memoryText = "") {
  const onText = typeof callbacks === "function" ? callbacks : callbacks?.onText;
  const onThinking = typeof callbacks === "function" ? null : callbacks?.onThinking;
  const onThinkingStop = typeof callbacks === "function" ? null : callbacks?.onThinkingStop;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    let payload = withMemoryContext(withProjectContext({
      model: gatewayModel(runtime, model),
      max_tokens: runtime.chatMaxTokens,
      stream: true,
      messages,
    }, context), memoryText);
    if (tools?.length) {
      payload = appendSystemPrompt({ ...payload, tools }, ARTIFACT_SYSTEM);
    }
    payload = withConversationCache(payload);
    const u = gatewayTarget(runtime, "/v1/messages");
    let text = "";
    let stopReason = null;
    let wrote = false;
    let sawThinking = false;
    const thinkingIndices = new Set();
    const open = new Map(); // index -> {id, name, json}
    let buf = "";
    const decoder = new StringDecoder("utf8");

    const closeThinking = () => {
      if (!thinkingIndices.size) return;
      thinkingIndices.clear();
      onThinkingStop?.();
    };

    const finalize = () => {
      closeThinking();
      const toolCalls = [];
      for (const block of open.values()) {
        let input = {};
        try { input = block.json ? JSON.parse(block.json) : {}; } catch {}
        toolCalls.push({ id: block.id, name: block.name, input });
      }
      settle(resolve, { text, toolCalls, stopReason });
    };

    const fail = (error) => settle(reject, error instanceof Error ? error : new Error(String(error)));

    const dispatch = (chunk) => {
      const data = chunk
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      wrote = true;
      if (event.type === "content_block_start") {
        const block = event.content_block || {};
        if (block.type === "tool_use") {
          closeThinking();
          const seeded = block.input && typeof block.input === "object" && Object.keys(block.input).length
            ? JSON.stringify(block.input)
            : "";
          open.set(event.index, { id: block.id, name: block.name, json: seeded });
        } else if (block.type === "thinking") {
          thinkingIndices.add(event.index);
          if (typeof block.thinking === "string" && block.thinking) {
            sawThinking = true;
            onThinking?.(block.thinking);
          }
        }
      } else if (event.type === "content_block_delta") {
        const delta = event.delta || {};
        if (delta.type === "thinking_delta" && delta.thinking) {
          thinkingIndices.add(event.index);
          sawThinking = true;
          onThinking?.(delta.thinking);
        } else if (delta.type === "text_delta" && delta.text) {
          closeThinking();
          text += delta.text;
          onText?.(delta.text);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const block = open.get(event.index);
          if (block) block.json += delta.partial_json;
        }
      } else if (event.type === "content_block_stop") {
        if (thinkingIndices.delete(event.index) && !thinkingIndices.size) {
          onThinkingStop?.();
        }
      } else if (event.type === "message_delta") {
        if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
      } else if (event.type === "message_stop") {
        finalize();
      } else if (event.type === "error" || (event.error && !event.type)) {
        fail(gatewayErrorText(event) || data);
      }
    };

    const MAX_SSE_BUFFER_CHARS = 32 * 1024 * 1024;
    let pendingCr = false;
    const feed = (chunk) => {
      if (settled) return;
      let next = (pendingCr ? "\r" : "") + chunk;
      pendingCr = next.endsWith("\r");
      if (pendingCr) next = next.slice(0, -1);
      buf += next.replace(/\r\n?/g, "\n");
      if (buf.length > MAX_SSE_BUFFER_CHARS) {
        return fail(new Error("上游流式缓冲区超出上限"));
      }
      let index;
      while ((index = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, index);
        buf = buf.slice(index + 2);
        dispatch(block);
      }
    };

    const serializedPayload = JSON.stringify(payload);
    let activeReq = null;
    const onAbort = () => { try { activeReq?.destroy(); } catch {} };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const settleFail = (err) => {
      cleanupAbort();
      fail(err);
    };
    const settleFinalize = () => {
      cleanupAbort();
      finalize();
    };

    const sendAttempt = (attempt) => {
      const startedAt = Date.now();
      let gotResponse = false;
      const req = request(
        u,
        {
          hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
          path: u.pathname + u.search,
          method: "POST", timeout: 300000,
          headers: {
            "content-type": "application/json",
            "x-api-key": runtime.key,
            authorization: `Bearer ${runtime.key}`,
            "anthropic-version": "2023-06-01",
            accept: "text/event-stream",
            ...opencodeSessionHeaders(u, () => sessionId),
          },
        },
        (res) => {
          gotResponse = true;
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const chunks = [];
            let size = 0;
            res.on("data", (c) => { if (size < 65536) { chunks.push(c); size += c.length; } });
            res.on("end", () => settleFail(new Error(gatewayHttpError(res.statusCode, Buffer.concat(chunks)))));
            res.on("error", settleFail);
            return;
          }
          res.on("data", (chunk) => feed(typeof chunk === "string" ? chunk : decoder.write(chunk)));
          res.on("end", () => {
            feed(decoder.end());
            if (buf.trim()) dispatch(buf);
            // 网关忽略 stream:true 回整段 JSON 的兜底
            if (!wrote) {
              let value = null;
              try { value = JSON.parse(buf); } catch {}
              if (value && (value.type === "error" || (value.error && !Array.isArray(value.content)))) {
                return settleFail(new Error(`上游返回错误：${gatewayErrorText(value) || buf.slice(0, 300)}`));
              }
              const blocks = Array.isArray(value?.content) ? value.content : [];
              for (const block of blocks) {
                if (block?.type === "thinking" && block.thinking) {
                  sawThinking = true;
                  onThinking?.(block.thinking);
                  onThinkingStop?.();
                }
                if (block?.type === "text") {
                  text += block.text || "";
                  if (block.text) onText?.(block.text);
                }
                if (block?.type === "tool_use") {
                  open.set(open.size, { id: block.id, name: block.name, json: JSON.stringify(block.input || {}) });
                }
              }
            }
            if (settled) return;
            if (!text && !open.size && !(sawThinking && onThinking)) {
              return settleFail(new Error(buf.trim()
                ? `上游返回的不是流式回复：${buf.slice(0, 300)}`
                : "上游没有返回任何内容"));
            }
            settleFinalize();
          });
          res.on("error", settleFail);
        },
      );
      activeReq = req;
      req.on("timeout", () => req.destroy(new Error("上游超时：5 分钟没有响应")));
      req.on("error", (err) => {
        if (req !== activeReq) return;
        if (attempt === 0 && !gotResponse && !settled && !signal?.aborted && isRetryableStaleSocketError(req, err, startedAt)) {
          return sendAttempt(1);
        }
        settleFail(err);
      });
      if (signal?.aborted) {
        req.destroy();
        return;
      }
      req.end(serializedPayload);
    };
    sendAttempt(0);
  });
}

// ── 服务 ─────────────────────────────────────────────────────
// deps: ensureConv(id) -> conv；listConvs() -> conv[]；log(...)
// projectContext(conv) -> 项目要带给模型的上下文或 null；hasProject(uuid) -> 项目是否存在（见 projects.mjs）
// conv 约定字段：uuid/name/created_at/updated_at/turns[]/nextIndex/leafMessageId/project_uuid
export function createConversationService({
  ensureConv, getConv = null, listConvs, log, onChange = () => {}, request = defaultGatewayRequest,
  projectContext = () => null, hasProject = () => false,
  memoryContext = () => "", onTurnComplete = () => {}, artifacts = null,
}) {
  const findExistingConv = (convId) => {
    if (!convId) return null;
    if (typeof getConv === "function") return getConv(convId);
    return listConvs().find((c) => c.uuid === convId) || null;
  };
  const MAX_PERSIST_TEXT = 1_000_000;
  const clampText = (value) => {
    const str = String(value ?? "");
    return str.length > MAX_PERSIST_TEXT ? str.slice(0, MAX_PERSIST_TEXT) : str;
  };
  /** convId -> {res, convId, frames, closed, hb} */
  const streams = new Map();

  const writeEvent = (stream, event) => {
    if (stream.closed || stream.res.writableEnded) return;
    stream.frames++;
    try { stream.res.write(frame(streamTimelineResponse(event))); } catch {}
  };

  const endStream = (stream, trailers = {}) => {
    if (stream.closed) return;
    stream.closed = true;
    clearInterval(stream.hb);
    try { stream.res.write(endFrame(trailers)); stream.res.end(); } catch {}
    if (streams.get(stream.convId) === stream) streams.delete(stream.convId);
  };

  const thinkingTimes = new WeakMap();
  const getThinkingTime = (turn) => {
    let meta = thinkingTimes.get(turn);
    if (!meta) {
      meta = {};
      thinkingTimes.set(turn, meta);
    }
    return meta;
  };

  function turnAssistantBlocks(turn) {
    const done = turn.complete;
    const blocks = [];
    if (turn.thinkingBlockId) {
      const thinkingDone = Boolean(turn.thinkingComplete || done);
      const timing = thinkingTimes.get(turn);
      blocks.push(contentBlock({
        id: turn.thinkingBlockId,
        groupId: turn.groupId,
        index: 0,
        complete: thinkingDone,
        state: thinkingDone ? "complete" : "running",
        text: turn.thinkingText || "",
        markdown: false,
        plain: true,
        thinking: timing?.startedAt
          ? { startedAt: timing.startedAt, completedAt: thinkingDone ? (timing.completedAt || new Date()) : undefined }
          : undefined,
      }));
    }
    blocks.push(contentBlock({
      id: turn.blockId,
      groupId: turn.groupId,
      index: turn.thinkingBlockId ? 1 : 0,
      complete: done,
      state: done ? (turn.stopReason === "error" ? "error" : turn.stopReason === "userCanceled" ? "cancelled" : "complete") : "running",
      text: turn.text,
      markdown: true,
    }));
    return blocks;
  }

  // ── 把 conv 的全部已知实体打成一个 ConversationUpdate ──
  // turn: {humanId,humanIndex,humanParent,prompt,asstId,asstIndex,
  //        groupId,blockId,thinkingBlockId,thinkingText,thinkingComplete,text,complete,stopReason,created}
  function buildStateUpdate(
    conv,
    { includeConversation = true, replaceAll = false, mutationAcks = [], finishedTrigger } = {},
  ) {
    const messages = [], groups = [], blocks = [];
    let leaf;
    for (const t of conv.turns) {
      messages.push(message({
        id: t.humanId, convId: conv.uuid, role: "user", index: t.humanIndex,
        complete: true, parent: t.humanParent || undefined, created: t.created,
      }));
      // 用户侧 group/block：和客户端乐观层同一套 id 派生（dgrp_/cblk_ 前缀）
      const hug = `dgrp_${t.humanId}`, hub = `cblk_${t.humanId}`;
      groups.push(displayGroup({ id: hug, messageId: t.humanId, index: 0, style: "inline", complete: true }));
      blocks.push(contentBlock({
        id: hub, groupId: hug, index: 0, complete: true, text: t.prompt, markdown: true,
      }));
      const done = t.complete;
      messages.push(message({
        id: t.asstId, convId: conv.uuid, role: "assistant", index: t.asstIndex,
        complete: done,
        stopReason: done ? (t.stopReason || "endTurn") : undefined,
        parent: t.humanId, created: t.created,
      }));
      groups.push(displayGroup({ id: t.groupId, messageId: t.asstId, index: 0, style: "inline", complete: done }));
      blocks.push(...turnAssistantBlocks(t));
      leaf = t.asstId;
    }
    const live = conv.turns.find((t) => !t.complete);
    const convMsg = includeConversation
      ? conversation({
          id: conv.uuid,
          model: conv.model,
          title: conv.name && conv.name !== "New conversation" ? conv.name : undefined,
          status: live ? 2 : 1, // RUNNING / IDLE
          leaf,
          created: conv.created_at ? new Date(conv.created_at) : undefined,
          updated: conv.updated_at ? new Date(conv.updated_at) : undefined,
          projectId: conv.project_uuid,
          statusUserMessageId: live?.humanId,
          statusAssistantMessageId: live?.asstId,
          interruptAllowed: Boolean(live),
        })
      : undefined;
    const turn = live
      ? { trigger: live.humanId, state: 1 }
      : finishedTrigger
        ? { trigger: finishedTrigger, state: 2 }
        : undefined;
    return conversationUpdate({
      conv: convMsg, messages, groups, blocks, mutationAcks, turn, replaceAll,
    });
  }

  function convProto(c) {
    const live = c.turns?.find((t) => !t.complete);
    return conversation({
      id: c.uuid,
      model: c.model,
      title: c.name && c.name !== "New conversation" ? c.name : undefined,
      status: live ? 2 : 1,
      leaf: c.leafMessageId || undefined,
      created: c.created_at ? new Date(c.created_at) : undefined,
      updated: c.updated_at ? new Date(c.updated_at) : undefined,
      projectId: c.project_uuid,
      statusUserMessageId: live?.humanId,
      statusAssistantMessageId: live?.asstId,
      interruptAllowed: Boolean(live),
    });
  }

  // ── 跑一轮回复：running 快照 → 逐 delta append → 完成快照 ──
  const replying = new Set();
  const replyingConvs = new Set();
  const controllers = new Map();
  async function ensureReply(conv) {
    if (replyingConvs.has(conv.uuid)) return;
    const turn = conv.turns.find((t) => !t.complete && !t.replyStarted);
    if (!turn || replying.has(turn.asstId)) return;
    replyingConvs.add(conv.uuid);
    replying.add(turn.asstId);
    turn.replyStarted = true;
    const controller = new AbortController();
    controllers.set(turn.asstId, controller);
    try {
      const stream = () => streams.get(conv.uuid);
      // running 快照（全量实体，幂等）
      const s0 = stream();
      if (s0) writeEvent(s0, streamEvent({ update: buildStateUpdate(conv) }));
      let failed = null;
      const finishThinkingBlock = () => {
        if (!turn.thinkingBlockId || turn.thinkingComplete) return;
        turn.thinkingComplete = true;
        getThinkingTime(turn).completedAt ??= new Date();
        onChange();
        const s = stream();
        if (s) writeEvent(s, streamEvent({ update: conversationUpdate({ blocks: turnAssistantBlocks(turn) }) }));
      };
      try {
        const messages = [];
        for (const previous of conv.turns) {
          if (previous === turn) {
            messages.push({ role: "user", content: previous.prompt });
            break;
          }
          // 跳过此前失败/取消且无助手回复文本的轮次，避免向 Anthropic 发送连续两条 role:"user" 触发 400。
          if (!previous.text) continue;
          messages.push({ role: "user", content: previous.prompt });
          messages.push({ role: "assistant", content: previous.text });
        }
        const context = projectContext(conv);
        const memoryText = memoryContext(conv);
        const activeArtifacts = typeof artifacts === "function" ? artifacts() : artifacts;
        const follow = [];
        let allowedTools = activeArtifacts?.chatTools?.() || [];
        const streamCallbacks = {
          onThinking: (delta) => {
            if (turn.complete || !delta) return;
            if (!turn.thinkingBlockId) {
              turn.thinkingBlockId = `tblk_${turn.asstId}`;
              turn.thinkingText = clampText(delta);
              turn.thinkingComplete = false;
              getThinkingTime(turn).startedAt ??= new Date();
              onChange();
              const s = stream();
              if (s) writeEvent(s, streamEvent({ update: buildStateUpdate(conv) }));
            } else {
              turn.thinkingText = clampText((turn.thinkingText || "") + delta);
              onChange();
              const s = stream();
              if (s) writeEvent(s, streamEvent({ append: contentBlockAppend(turn.thinkingBlockId, delta) }));
            }
          },
          onThinkingStop: finishThinkingBlock,
          onText: (delta) => {
            if (turn.complete || !delta) return;
            finishThinkingBlock();
            turn.text = clampText(turn.text + delta);
            onChange();
            const s = stream();
            if (s) writeEvent(s, streamEvent({ append: contentBlockAppend(turn.blockId, delta) }));
          },
        };
        for (let step = 0; step < 4; step++) {
          let result;
          try {
            result = await anthropicTurn(
              [...messages, ...follow],
              turn.model,
              allowedTools,
              controller.signal,
              streamCallbacks,
              request,
              conv.uuid,
              context,
              memoryText,
            );
          } catch (error) {
            if (step === 0 && allowedTools.length && isToolsUnsupportedError(error.message)) {
              log?.("gateway rejected artifact tools; retrying without tools");
              allowedTools = [];
              result = await anthropicTurn(
                messages,
                turn.model,
                [],
                controller.signal,
                streamCallbacks,
                request,
                conv.uuid,
                context,
                memoryText,
              );
            } else {
              throw error;
            }
          }
          if (turn.complete || !activeArtifacts || !result.toolCalls.length) break;
          const assistantBlocks = [];
          if (result.text) assistantBlocks.push({ type: "text", text: result.text });
          for (const call of result.toolCalls) {
            assistantBlocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
          }
          follow.push({ role: "assistant", content: assistantBlocks });
          const toolResults = [];
          turn.toolCalls ||= [];
          for (const call of result.toolCalls) {
            const outcome = activeArtifacts.runChatTool(call.name, call.input);
            log?.(`artifact tool ${call.name} ok=${outcome.ok}`);
            turn.toolCalls.push({
              id: call.id,
              name: call.name,
              input: call.input,
              result: outcome.text,
              artifact: outcome.artifact || null,
            });
            toolResults.push({
              type: "tool_result",
              tool_use_id: call.id,
              content: [{ type: "text", text: outcome.text }],
              ...(outcome.ok ? {} : { is_error: true }),
            });
          }
          follow.push({ role: "user", content: toolResults });
          onChange();
        }
      } catch (e) {
        failed = controller.signal.aborted && turn.stopReason === "userCanceled" ? null : e;
      }
      turn.complete = true;
      if (turn.thinkingBlockId && !turn.thinkingComplete) {
        turn.thinkingComplete = true;
        getThinkingTime(turn).completedAt ??= new Date();
      }
      turn.stopReason = turn.stopReason === "userCanceled" ? turn.stopReason : failed ? "error" : "endTurn";
      if (failed && turn.stopReason !== "userCanceled") turn.text = clampText(`${turn.text}\n\n[网关错误：${failed.message}]`);
      conv.updated_at = new Date().toISOString();
      onChange(true);
      // 完成快照：本轮的 message/block 置 complete + stop_reason，若有排队 turn 则保持 RUNNING
      const next = conv.turns.find((t) => !t.complete && !t.replyStarted);
      const nextLive = conv.turns.find((t) => !t.complete);
      const upd = conversationUpdate({
        conv: conversation({
          id: conv.uuid,
          model: conv.model,
          title: conv.name && conv.name !== "New conversation" ? conv.name : undefined,
          status: nextLive ? 2 : 1,
          leaf: turn.asstId,
          created: conv.created_at ? new Date(conv.created_at) : undefined,
          updated: new Date(conv.updated_at),
          projectId: conv.project_uuid,
          statusUserMessageId: nextLive?.humanId,
          statusAssistantMessageId: nextLive?.asstId,
          interruptAllowed: Boolean(nextLive),
        }),
        messages: [message({
          id: turn.asstId, convId: conv.uuid, role: "assistant", index: turn.asstIndex,
          complete: true, stopReason: turn.stopReason, parent: turn.humanId, created: turn.created,
        })],
        groups: [displayGroup({ id: turn.groupId, messageId: turn.asstId, index: 0, style: "inline", complete: true })],
        blocks: turnAssistantBlocks(turn),
        turn: { trigger: turn.humanId, state: 2 }, // FINISHED
      });
      const s1 = stream();
      if (s1) writeEvent(s1, streamEvent({ update: upd }));
      if (!failed && turn.stopReason === "endTurn") {
        onTurnComplete({ conv, turn });
      }
      if (failed) {
        const s2 = stream();
        if (s2) writeEvent(s2, streamEvent({ error: streamError("api_error", failed.message, true) }));
      }
      // 还有排队的 turn 就接着跑（在释放 replyingConvs 后经 microtask 调度，避免被同会话并发锁自拦）
      if (next) queueMicrotask(() => ensureReply(conv).catch((e) => log?.(`reply error: ${e.message}`)));
    } finally {
      replyingConvs.delete(conv.uuid);
      replying.delete(turn.asstId);
      controllers.delete(turn.asstId);
    }
  }

  const titleFromPrompt = (text) => {
    const t = (text || "").replace(/\s+/g, " ").trim();
    return t.length > 30 ? `${t.slice(0, 30)}…` : t || "New conversation";
  };

  function recordSend(conv, send) {
    // 幂等：客户端重试同一 mutation（同 message_id）时不重复入 turn
    const dup = conv.turns.find((t) => t.humanId === (send.messageId || "") && send.messageId);
    if (dup) {
      log?.(`send dedup conv=${conv.uuid} human=${dup.humanId}`);
      return dup;
    }
    const now = new Date();
    const asstId = send.assistantMessageId || crypto.randomUUID();
    const turn = {
      humanId: send.messageId || crypto.randomUUID(),
      humanIndex: conv.nextIndex,
      humanParent: (typeof send.parentMessageId === "string" && send.parentMessageId.trim()) || conv.leafMessageId || undefined,
      prompt: clampText(send.text),
      asstId,
      asstIndex: conv.nextIndex + 1,
      groupId: `dgrp_${asstId}`,
      blockId: `cblk_${asstId}`,
      text: "", complete: false, stopReason: null, created: now, replyStarted: false,
      model: gatewayModel(runtime, send.model || conv.model),
    };
    conv.nextIndex += 2;
    conv.turns.push(turn);
    conv.leafMessageId = turn.asstId;
    conv.model = turn.model;
    // 在项目里开的对话：第一条消息带着项目 id。
    if (!conv.project_uuid && hasProject(send.projectId)) conv.project_uuid = send.projectId;
    if (!conv.name || conv.name === "New conversation") conv.name = titleFromPrompt(send.text);
    conv.updated_at = now.toISOString();
    onChange(true);
    log?.("Recorded a local conversation turn");
    return turn;
  }

  // ── 请求解析 ──
  const parseSendMessage = (msg) => {
    const f = get(msg, 2); // PerformActionRequest field2 = send_message
    if (!f || f.wire !== 2) return null;
    const sm = asMsg(f);
    return {
      messageId: asStr(get(sm, 1)),
      assistantMessageId: asStr(get(sm, 2)),
      text: asStr(get(sm, 3)) ?? "",
      parentMessageId: asStr(get(sm, 5)),
      inputMode: asInt(get(sm, 6)),
      model: asStr(get(asMsg(get(sm, 7)), 2)),
      projectId: asStr(get(sm, 9)),
    };
  };

  const parseActionHeader = (msg) => {
    const h = asMsg(get(msg, 1)); // ActionHeader
    const mid = asMsg(get(h, 1)); // MutationId{session_id=1, version=2}
    return {
      conversationId: asStr(get(h, 2)),
      sessionId: asStr(get(mid, 1)),
      version: get(mid, 2) ? Number(get(mid, 2).val) : undefined,
    };
  };

  const unary = (res, body, type = "application/proto") => {
    res.writeHead(200, { "content-type": type, "content-length": body.length });
    res.end(body);
  };

  const streamHeaders = {
    "content-type": "application/connect+proto",
    "connect-protocol-version": "1",
    "cache-control": "no-cache",
  };

  // ── 入口：method 名 + 原始请求体 ──
  async function handle(method, req, res, rawBody) {
    const ctype = req.headers["content-type"] || "";
    const isJson = ctype.includes("json");
    // connect+proto（streaming）是信封帧；application/proto（unary）是裸消息
    const payloads = ctype.includes("connect+")
      ? requestMessages(rawBody, req.headers["connect-content-encoding"] || "")
      : [rawBody];
    const reqMsg = payloads.length && payloads[0].length ? decode(payloads[0]) : [];

    switch (method) {
      case "StreamTimeline": {
        const convId = asStr(get(reqMsg, 1)) || "";
        const conv = convId ? ensureConv(convId) : null;
        const old = streams.get(convId);
        if (old) endStream(old);
        res.socket?.setNoDelay?.(true);
        res.writeHead(200, streamHeaders);
        const stream = { res, convId, frames: 0, closed: false, hb: null };
        streams.set(convId, stream);
        stream.hb = setInterval(() => {
          if (!stream.closed) writeEvent(stream, streamEvent({ heartbeat: stream.frames }));
        }, 15000);
        stream.hb.unref?.();
        res.on("close", () => {
          stream.closed = true;
          clearInterval(stream.hb);
          if (streams.get(convId) === stream) streams.delete(convId);
        });
        if (conv) {
          writeEvent(stream, streamEvent({ update: buildStateUpdate(conv, { replaceAll: true }) }));
          ensureReply(conv).catch((e) => log?.(`reply error: ${e.message}`));
        }
        return;
      }

      case "PerformAction": {
        if (process.env.CLAUDE_LOCAL_DEBUG && !runtime.managed) {
          const dump = (fs, d = 0) => fs.map((f) => `${" ".repeat(d)}f${f.no}/w${f.wire}=${f.wire === 2 ? `<${f.val.length}B>` : f.val}`).join("\n");
          log?.(`PA req fields:\n${dump(reqMsg)}`);
          const hf = asMsg(get(reqMsg, 1));
          if (hf.length) log?.(`PA header fields:\n${dump(hf, 2)}`);
          const mid = asMsg(get(hf, 1));
          if (mid.length) log?.(`PA mutation_id fields:\n${dump(mid, 4)}`);
        }
        const header = parseActionHeader(reqMsg);
        const convId = header.conversationId || "";
        const conv = convId ? ensureConv(convId) : null;
        const send = parseSendMessage(reqMsg);
        const stopField = get(reqMsg, 3); // stop_generation
        const selectedModel = get(reqMsg, 27); // SetConversationModel.model.identifier
        let stopGenerationEffect;
        if (conv && send) {
          recordSend(conv, send);
          ensureReply(conv).catch((e) => log?.(`reply error: ${e.message}`));
        } else if (conv && selectedModel) {
          conv.model = gatewayModel(runtime, asStr(get(asMsg(get(asMsg(selectedModel), 1)), 2)));
          onChange(true);
          const stream = streams.get(convId);
          if (stream) writeEvent(stream, streamEvent({ update: buildStateUpdate(conv) }));
        } else if (stopField) {
          const turn = conv?.turns.find((t) => !t.complete);
          if (turn) {
            turn.complete = true;
            if (turn.thinkingBlockId && !turn.thinkingComplete) {
              turn.thinkingComplete = true;
              getThinkingTime(turn).completedAt ??= new Date();
            }
            turn.stopReason = "userCanceled";
            controllers.get(turn.asstId)?.abort();
            onChange(true);
            stopGenerationEffect = 1;
            const stoppedAck = mutationAck({
              sessionId: header.sessionId,
              version: header.version,
              applied: true,
              stopGenerationEffect,
            });
            const s = streams.get(convId);
            if (s) {
              writeEvent(s, streamEvent({
                update: buildStateUpdate(conv, { finishedTrigger: turn.humanId, mutationAcks: [stoppedAck] }),
              }));
            }
            log?.(`stop conv=${convId}`);
          } else {
            stopGenerationEffect = 2;
          }
        }
        const ack = mutationAck({
          sessionId: header.sessionId,
          version: header.version,
          applied: true,
          stopGenerationEffect,
        });
        return unary(res, performActionResponse(ack));
      }

      case "SendAndSettle": {
        const header = parseActionHeader(reqMsg);
        const convId = header.conversationId || "";
        const conv = convId ? ensureConv(convId) : null;
        const sendField = get(reqMsg, 2);
        if (conv && sendField && sendField.wire === 2) {
          const sm = asMsg(sendField);
          recordSend(conv, {
            messageId: asStr(get(sm, 1)),
            assistantMessageId: asStr(get(sm, 2)),
            text: asStr(get(sm, 3)) ?? "",
            parentMessageId: asStr(get(sm, 5)),
            model: asStr(get(asMsg(get(sm, 7)), 2)),
            projectId: asStr(get(sm, 9)),
          });
          await ensureReply(conv);
          const ack = mutationAck({ sessionId: header.sessionId, version: header.version, applied: true });
          return unary(res, sendAndSettleResponse({
            update: buildStateUpdate(conv, { replaceAll: true, mutationAcks: [ack] }),
            settled: true,
            ack,
          }));
        }
        const ack = mutationAck({ sessionId: header.sessionId, version: header.version, applied: true });
        return unary(res, sendAndSettleResponse({ settled: true, ack }));
      }

      case "GetNewConversationDefaults":
        return unary(res, newConversationDefaultsResponse());

      case "ReadConversation": {
        const convId = asStr(get(reqMsg, 1)) || "";
        const conv = findExistingConv(convId);
        return unary(res, readConversationResponse(
          conv ? buildStateUpdate(conv, { replaceAll: true }) : conversationUpdate({ replaceAll: true }),
        ));
      }

      case "ReadConversationHistory": {
        const convId = asStr(get(reqMsg, 1)) || "";
        const conv = findExistingConv(convId);
        return unary(res, readHistoryResponse(
          conv ? buildStateUpdate(conv, { replaceAll: true }) : conversationUpdate({ replaceAll: true }),
        ));
      }

      case "ListConversations": {
        // ListConversationsRequest{older_cursor=1, limit=2, starred=3, project_id=4}
        const projectId = asStr(get(reqMsg, 4));
        const convs = projectId ? listConvs().filter((c) => c.project_uuid === projectId) : listConvs();
        return unary(res, listConversationsResponse(convs.map(convProto)));
      }

      case "StreamConversationList": {
        res.socket?.setNoDelay?.(true);
        res.writeHead(200, streamHeaders);
        // StreamConversationListResponse{update=1: ConversationListUpdate{replace_head=1, conversations=2}}
        const update = Buffer.concat([
          vi(1, 1),
          ...listConvs().map((c) => ld(2, convProto(c))),
        ]);
        res.write(frame(ld(1, update)));
        res.end(endFrame());
        return;
      }

      case "ReportViewing":
        return unary(res, reportViewingResponse());

      case "StreamPromptComparison":
        res.socket?.setNoDelay?.(true);
        res.writeHead(200, streamHeaders);
        return res.end(endFrame());

      case "ReportPromptSent":
      case "PrepareSend":
      case "ReadCoworkSession":
      case "ListConversationMemberships":
      case "CheckSignedSourceCards":
      case "ReadComposerNotice":
      case "ActOnComposerNotice":
      case "ListAttuneModels":
      case "UpsertAttuneModel":
        // 全 optional 的空响应
        return unary(res, Buffer.alloc(0));

      default:
        log?.(`RPC unknown method: ${method}`);
        return unary(res, Buffer.alloc(0));
    }
  }

  return { handle, streams, buildStateUpdate, ensureReply, recordSend };
}
