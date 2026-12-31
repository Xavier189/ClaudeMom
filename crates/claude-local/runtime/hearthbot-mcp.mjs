#!/usr/bin/env node
/**
 * 本地 1P Code Projects（Hearth）内置 MCP Server（stdio JSON-RPC 2.0）。
 *
 * 由 code-projects.mjs 随每个 Coordinator / Worker Thread 子进程通过 `--mcp-config` 挂载，
 * 将 Coordinator 与并行线程的协作工具（线程派生、消息、记忆、决策卡片、权限审批）经仅限回环的
 * 随机令牌 HTTP IPC 桥接回本地 proxy.mjs 内的 code-projects 状态引擎。
 */
import http from "node:http";
import readline from "node:readline";

const IPC_URL = process.env.HEARTHBOT_IPC_URL || "";
const IPC_TOKEN = process.env.HEARTHBOT_IPC_TOKEN || "";
const CHANNEL_ID = process.env.HEARTHBOT_CHANNEL_ID || "";
const SESSION_ID = process.env.HEARTHBOT_SESSION_ID || "";
const ROLE = process.env.HEARTHBOT_ROLE || "coordinator";
const THREAD_ROOT_ID = process.env.HEARTHBOT_THREAD_ROOT_ID || "";

const COORDINATOR_TOOLS = [
  {
    name: "start_thread",
    description:
      "Start a parallel local Claude Code worker thread in this project to handle an independent coding, debugging, or research subtask. The thread inherits project instructions, files, and Auto-Memory, runs locally on this machine, and reports its summary back when done.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short descriptive title for the thread (e.g. 'Fix checkout timeout')." },
        prompt: { type: "string", description: "Detailed task instructions and acceptance criteria for the worker thread." },
        cwd: { type: "string", description: "Optional local directory path to run the thread in. Defaults to the project workspace." },
        worktree: { type: "boolean", description: "If true and cwd is a git repo, create an isolated git worktree branch for this thread." },
        model: { type: "string", description: "Optional model override for this thread." },
        effort_level: { type: "string", enum: ["low", "medium", "high", "max"], description: "Optional reasoning effort level." },
      },
      required: ["title", "prompt"],
    },
  },
  {
    name: "message_thread",
    description: "Send a follow-up message or steering instruction to an existing worker thread in this project.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread root ID (cmsg_...) or session ID (cse_...) returned by start_thread / list_threads." },
        message: { type: "string", description: "Message text to deliver to the thread." },
      },
      required: ["thread_id", "message"],
    },
  },
  {
    name: "list_threads",
    description: "List worker threads in this project along with their live status, preview, workspace, and reply counts.",
    inputSchema: {
      type: "object",
      properties: {
        include_resolved: { type: "boolean", description: "Include resolved threads (default true)." },
      },
    },
  },
  {
    name: "read_thread",
    description: "Read the latest messages and results from a specific worker thread.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread root ID (cmsg_...) or session ID (cse_...)." },
        limit: { type: "number", description: "Maximum number of recent messages to return (default 20)." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "rename_thread",
    description: "Rename a worker thread in this project.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread root ID (cmsg_...) or session ID (cse_...)." },
        title: { type: "string", description: "New title for the thread." },
      },
      required: ["thread_id", "title"],
    },
  },
  {
    name: "set_thread_resolved",
    description: "Mark a worker thread as resolved or reopen it.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread root ID (cmsg_...) or session ID (cse_...)." },
        resolved: { type: "boolean", description: "True to mark resolved, false to reopen." },
      },
      required: ["thread_id", "resolved"],
    },
  },
  {
    name: "stop_thread",
    description: "Interrupt and stop a currently running worker thread in this project.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread root ID (cmsg_...) or session ID (cse_...)." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "create_routine",
    description: "Create a scheduled routine (cron or one-time run) for this project. Bare 5-field cron expressions automatically use the local machine timezone.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short descriptive routine name (e.g. 'Daily test sweep')." },
        prompt: { type: "string", description: "Prompt to execute each time the routine fires." },
        cron_expression: { type: "string", description: "5-field cron expression (e.g. '0 10 * * 1-5') or 'CRON_TZ=Asia/Shanghai 0 10 * * 1-5'." },
        run_once_at: { type: "string", description: "Optional ISO-8601 timestamp for a one-time scheduled run instead of cron_expression." },
        timezone: { type: "string", description: "Optional IANA timezone (defaults to local machine timezone)." },
        enabled: { type: "boolean", description: "Whether the routine starts enabled (default true)." },
      },
      required: ["name", "prompt"],
    },
  },
  {
    name: "list_routines",
    description: "List scheduled routines configured for this project along with their schedule, timezone, and next run time.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "update_routine",
    description: "Update or toggle an existing scheduled routine in this project.",
    inputSchema: {
      type: "object",
      properties: {
        routine_id: { type: "string", description: "Routine ID (trig_...) returned by create_routine / list_routines." },
        name: { type: "string", description: "Updated name." },
        prompt: { type: "string", description: "Updated prompt." },
        cron_expression: { type: "string", description: "Updated 5-field cron expression." },
        timezone: { type: "string", description: "Optional IANA timezone." },
        enabled: { type: "boolean", description: "Enable or pause the routine." },
      },
      required: ["routine_id"],
    },
  },
  {
    name: "delete_routine",
    description: "Delete a scheduled routine from this project.",
    inputSchema: {
      type: "object",
      properties: {
        routine_id: { type: "string", description: "Routine ID (trig_...) to delete." },
      },
      required: ["routine_id"],
    },
  },
  {
    name: "switch_model",
    description: "Switch the default model or reasoning effort level for this project's coordinator or worker threads.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model ID to use (e.g. 'claude-opus-4-6', 'claude-sonnet-4-6')." },
        effort_level: { type: "string", enum: ["low", "medium", "high", "max"], description: "Optional reasoning effort level." },
        scope: { type: "string", enum: ["both", "coordinator", "threads"], description: "Which sessions to update (default 'both')." },
      },
      required: ["model"],
    },
  },
  {
    name: "add_repo",
    description: "Link a local Git repository or local folder path (or repository URL) as a project workspace source.",
    inputSchema: {
      type: "object",
      properties: {
        path_or_url: { type: "string", description: "Local absolute/~/ directory path or Git repository URL/slug." },
      },
      required: ["path_or_url"],
    },
  },
  {
    name: "update_project_settings",
    description: "Update this project's name, description, project instructions, permission mode, or worktree preference.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Updated project name." },
        description: { type: "string", description: "Updated project description/topic." },
        instructions: { type: "string", description: "Updated project system prompt instructions." },
        permission_mode: { type: "string", enum: ["auto", "acceptEdits", "manual", "bypassPermissions", "dontAsk", "plan"], description: "Tool permission approval mode." },
        use_worktree: { type: "boolean", description: "Whether new threads default to isolated git worktrees." },
      },
    },
  },
];

const SHARED_TOOLS = [
  {
    name: "post_message",
    description: "Post a status update message into the project timeline (or a specific thread). Useful for progress milestones while work continues.",
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "string", description: "Markdown message body to post." },
        thread_id: { type: "string", description: "Optional thread root ID to post into instead of the main channel." },
      },
      required: ["body"],
    },
  },
  {
    name: "read_memory",
    description: "List shared project Auto-Memory files or read a specific memory file (e.g. '/MEMORY.md').",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional relative memory path (e.g. 'MEMORY.md'). Omit to list all memory files." },
      },
    },
  },
  {
    name: "update_memory",
    description: "Save or update durable project knowledge, architecture decisions, or conventions in shared project Auto-Memory so all threads stay aligned.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative markdown file path (default 'MEMORY.md')." },
        content: { type: "string", description: "Markdown content to write or append." },
        mode: { type: "string", enum: ["replace", "append"], description: "Write mode: 'replace' (default) or 'append'." },
      },
      required: ["content"],
    },
  },
  {
    name: "publish_project_artifact",
    description: "Create or update an interactive HTML/web artifact associated with this project and optionally pin it as a Custom View in the project sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Existing project artifact slug/ID to update. Omit to create a new project artifact." },
        title: { type: "string", description: "Display title for the artifact / custom view (e.g. 'Project status')." },
        type: { type: "string", description: "Artifact type (e.g. 'html', 'design', 'doc', 'slides', 'sheet'; default 'html')." },
        html: { type: "string", description: "Self-contained HTML content for index.html (shorthand for single-file artifacts)." },
        files: {
          type: "array",
          description: "Optional multi-file payload [{ path, content, content_type }].",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" },
              content_type: { type: "string" },
            },
            required: ["path", "content"],
          },
        },
        pin_as_custom_view: { type: "boolean", description: "If true, pin this artifact as a Custom View tab in the project (default true)." },
      },
      required: ["title"],
    },
  },
  {
    name: "ask_decision",
    description: "Present an interactive decision card in the project UI so the user can pick between 2 to 4 concrete options with one click. Every option MUST have a short label (<=40 chars) and a non-empty consequence describing its trade-off/impact.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "Clear decision question (1..1200 chars)." },
        context: { type: "string", description: "Optional brief context explaining the background." },
        reason: { type: "string", description: "Optional short reason for the recommended option." },
        recommended: { type: "integer", minimum: 0, maximum: 3, description: "Optional 0-based index of the recommended option." },
        options: {
          type: "array",
          minItems: 2,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "Short button label (1..40 chars)." },
              consequence: { type: "string", description: "Concrete impact/trade-off of choosing this option (1..800 chars, required by UI)." },
              notes: { type: "array", items: { type: "string" }, description: "Optional bullet notes for this option." },
              description: { type: "string", description: "Legacy alias for consequence." },
              pros: { type: "array", items: { type: "string" } },
              cons: { type: "array", items: { type: "string" } },
              recommended: { type: "boolean" },
            },
            required: ["label", "consequence"],
          },
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "close_decision",
    description: "Close or withdraw an open decision card.",
    inputSchema: {
      type: "object",
      properties: {
        decision_id: { type: "string", description: "Decision message ID returned by ask_decision." },
        option_index: { type: "number", description: "Optional chosen option index if resolved in conversation." },
        withdraw: { type: "boolean", description: "True to withdraw the card without choosing an option." },
      },
      required: ["decision_id"],
    },
  },
  {
    name: "approve_tool",
    description: "Permission prompt hook used by Claude Code CLI (--permission-prompt-tool) to surface interactive approval cards in the project UI.",
    inputSchema: {
      type: "object",
      properties: {
        tool_name: { type: "string" },
        input: { type: "object" },
        tool_use_id: { type: "string" },
        description: { type: "string" },
      },
      required: ["tool_name"],
    },
  },
];

function toolDefinitions() {
  return ROLE === "coordinator" ? [...COORDINATOR_TOOLS, ...SHARED_TOOLS] : SHARED_TOOLS;
}

function callIpc(action, payload) {
  return new Promise((resolve, reject) => {
    if (!IPC_URL || !IPC_TOKEN) {
      return reject(new Error("hearthbot IPC is not configured"));
    }
    const target = new URL(`${IPC_URL.replace(/\/+$/, "")}/${encodeURIComponent(action)}`);
    const body = Buffer.from(JSON.stringify({
      channel_id: CHANNEL_ID,
      session_id: SESSION_ID,
      role: ROLE,
      thread_root_id: THREAD_ROOT_ID || null,
      ...payload,
    }));
    const req = http.request({
      hostname: target.hostname,
      port: Number(target.port || 80),
      path: target.pathname + target.search,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
        authorization: `Bearer ${IPC_TOKEN}`,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: text }; }
        if ((res.statusCode || 500) >= 400) {
          return reject(new Error(parsed?.error?.message || parsed?.error || `IPC HTTP ${res.statusCode}`));
        }
        resolve(parsed);
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function writeJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function okResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function errResult(id, code, message) {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") {
    if (id !== undefined) okResult(id, {});
    return;
  }
  if (method === "initialize") {
    okResult(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "claudemom_projects", version: "1.0.0" },
    });
    return;
  }
  if (method === "tools/list") {
    okResult(id, { tools: toolDefinitions() });
    return;
  }
  if (method === "tools/call") {
    const name = String(params?.name || "");
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!toolDefinitions().some((t) => t.name === name)) {
      okResult(id, {
        isError: true,
        content: [{ type: "text", text: `Unknown hearthbot tool: ${name}` }],
      });
      return;
    }
    try {
      const result = await callIpc(name, { arguments: args });
      // approve_tool 需遵循 Claude Code --permission-prompt-tool 的严格 JSON 返回契约。
      okResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
      });
    } catch (error) {
      okResult(id, {
        isError: true,
        content: [{ type: "text", text: error?.message || String(error) }],
      });
    }
    return;
  }
  if (id !== undefined) {
    errResult(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleMessage(parsed);
});
