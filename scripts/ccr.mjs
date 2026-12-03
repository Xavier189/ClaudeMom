#!/usr/bin/env node
/**
 * ccr — Claude Code 跨目录全量会话无缝续接工具（App + CLI 统一入口）
 *
 * 用法：
 *   ccr                        交互式列出全部 App + CLI 会话（跨目录、含 scratch/worktree），选序号直接续接
 *   ccr <关键词或UUID>         按标题/项目/目录/UUID 筛选；唯一命中时直接续接，多条命中时交互选择
 *   ccr --last | -l            直接续接最近活跃的一条会话
 *   ccr ls [关键词] [--json]   列出全部会话（不启动）
 *   ccr sync                   立即执行一次 history.jsonl 与 CLI→Desktop 增量同步
 *   ccr --print [关键词]       仅输出 cd && claude --resume 命令，不执行
 *   ccr --model <name>         透传 --model 给 claude（不修改 ~/.claude/settings.json）
 *   ccr --magpie               单次临时使用 ~/.claude-mom/settings.json 的 Magpie 路由（不改写 CLI 配置）
 *   ccr --force                允许释放正处于非 idle 状态的 Desktop 子进程
 *   ccr --install              将本脚本软链安装到 ~/.local/bin/ccr
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildResumeCommand,
  createLiveSyncEngine,
  listUnifiedSessions,
  releaseDesktopSessionProcess,
} from "../crates/claude-local/runtime/session-handoff.mjs";

const SELF_PATH = fs.realpathSync(fileURLToPath(import.meta.url));

export function parseCcrArgs(argv) {
  const opts = {
    subcommand: null, // ls | sync | null
    query: "",
    last: false,
    json: false,
    print: false,
    all: false,
    force: false,
    magpie: false,
    install: false,
    help: false,
    model: null,
    limit: 30,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-l" || a === "--last") opts.last = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--print" || a === "-p") opts.print = true;
    else if (a === "--all" || a === "-a") opts.all = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--magpie") opts.magpie = true;
    else if (a === "--install") opts.install = true;
    else if (a === "--model" || a === "-m") {
      if (!argv[i + 1]) throw new Error("缺少 --model 参数值");
      opts.model = argv[++i];
    } else if (a === "--limit" || a === "-n") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error("无效的 --limit 参数");
      opts.limit = n;
    } else if (a.startsWith("-")) {
      throw new Error(`未知参数：${a}`);
    } else {
      positional.push(a);
    }
  }
  if (positional[0] === "ls" || positional[0] === "list") {
    opts.subcommand = "ls";
    opts.query = positional.slice(1).join(" ").trim();
  } else if (positional[0] === "sync") {
    opts.subcommand = "sync";
  } else {
    opts.query = positional.join(" ").trim();
  }
  return opts;
}

export function filterSessions(sessions, query = "", { includeArchived = false } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return sessions.filter((s) => {
    if (s.isArchived && !includeArchived && !q) return false;
    if (!q) return true;
    return (
      s.title.toLowerCase().includes(q) ||
      s.projectName.toLowerCase().includes(q) ||
      s.cwd.toLowerCase().includes(q) ||
      s.cliSessionId.toLowerCase().includes(q) ||
      String(s.sessionId || "").toLowerCase().includes(q)
    );
  });
}

function formatRelTime(ts) {
  if (!ts) return "未知";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}小时前`;
  const d = Math.floor(h / 24);
  return `${d}天前`;
}

function formatTag(session) {
  if (session.liveProcess?.entrypoint === "claude-desktop") {
    return session.liveProcess.status === "idle" ? "[App空闲]" : `[App:${session.liveProcess.status}]`;
  }
  if (session.source === "desktop") return "[App]";
  if (session.source === "both") return "[App+CLI]";
  return "[CLI]";
}

function printSessionList(list) {
  if (!list.length) {
    console.log("没有匹配的 Claude Code 会话。");
    return;
  }
  list.forEach((s, idx) => {
    const num = String(idx + 1).padStart(2, " ");
    const tag = formatTag(s).padEnd(10, " ");
    const rel = formatRelTime(s.lastActivityAt).padEnd(7, " ");
    const proj = s.projectName.slice(0, 22);
    const title = s.title.replace(/\s+/g, " ").slice(0, 52);
    console.log(`  ${num}. ${tag} ${rel}  ${proj}  |  ${title}  (${s.cliSessionId.slice(0, 8)})`);
  });
}

function loadMagpieEnvOverlay(home = os.homedir()) {
  const settingsPath = path.join(home, ".claude-mom", "settings.json");
  const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const envObj = raw?.env && typeof raw.env === "object" ? raw.env : {};
  const allowedKeys = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
  ];
  const overlay = {};
  for (const k of allowedKeys) {
    if (typeof envObj[k] === "string" && envObj[k]) overlay[k] = envObj[k];
  }
  return overlay;
}

function installSymlink(home = os.homedir()) {
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const target = path.join(binDir, "ccr");
  try {
    fs.chmodSync(SELF_PATH, 0o755);
  } catch {}
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || stat.isFile()) fs.unlinkSync(target);
  } catch {}
  fs.symlinkSync(SELF_PATH, target);
  console.log(`已安装全局命令：${target} -> ${SELF_PATH}`);
}

async function promptSelection(allSessions, initialQuery, opts) {
  let query = initialQuery;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));
  try {
    while (true) {
      const visible = filterSessions(allSessions, query, { includeArchived: opts.all }).slice(0, opts.limit);
      console.log(`\nClaude Code 全量会话（共 ${visible.length} 条${query ? `，筛选: "${query}"` : ""}）：`);
      printSessionList(visible);
      const ans = (await ask("\n输入序号续接（回车选 1 / 输入关键词筛选 / s 立即同步 / q 退出）: ")).trim();
      if (!ans) return visible[0] || null;
      if (ans.toLowerCase() === "q") return null;
      if (ans.toLowerCase() === "s") {
        const res = createLiveSyncEngine().syncOnce();
        console.log(`✓ 已同步：导入 ${res.cliImported} 条、更新 ${res.desktopUpdated} 条、历史 +${res.historyAdded}`);
        allSessions = listUnifiedSessions();
        continue;
      }
      if (/^\d+$/.test(ans)) {
        const idx = Number(ans) - 1;
        if (idx >= 0 && idx < visible.length) return visible[idx];
        console.log(`序号超出范围（1-${visible.length}）`);
        continue;
      }
      query = ans;
    }
  } finally {
    rl.close();
  }
}

async function resumeSelected(session, opts) {
  if (!session) return 0;
  if (!fs.existsSync(session.cwd)) {
    console.error(`会话目录不存在：${session.cwd}`);
    return 1;
  }
  const cmd = buildResumeCommand(session.cwd, session.cliSessionId, { model: opts.model });
  if (opts.print) {
    console.log(cmd);
    return 0;
  }

  const release = await releaseDesktopSessionProcess(session.cliSessionId, { force: opts.force });
  if (!release.ok) {
    console.error(`无法自动交接：${release.error}`);
    console.error(`如需强制接管请加 --force，或稍后执行：\n  ${cmd}`);
    return 1;
  }
  if (release.releasedPid) {
    console.log(`✓ 已释放 Claude.app 空闲子进程 (PID ${release.releasedPid})`);
  }

  const childEnv = { ...process.env };
  if (opts.magpie) {
    try {
      Object.assign(childEnv, loadMagpieEnvOverlay());
      console.log("• 本次会话临时使用 Magpie 网关路由（未修改 ~/.claude/settings.json）");
    } catch (err) {
      console.error(`读取 Magpie 路由失败：${err.message}`);
      return 1;
    }
  }

  const claudeArgs = ["--resume", session.cliSessionId];
  if (opts.model) claudeArgs.push("--model", opts.model);
  console.log(`↪ 目录：${session.cwd}`);
  console.log(`↪ 续接：${session.title} (${session.cliSessionId})\n`);
  const result = spawnSync("claude", claudeArgs, {
    cwd: session.cwd,
    env: childEnv,
    stdio: "inherit",
  });
  if (result.error) {
    console.error(`启动 claude 失败：${result.error.message}`);
    return 1;
  }
  return result.status ?? 0;
}

function printHelp() {
  console.log(`ccr — Claude.app 与终端 Claude Code CLI 跨目录无缝续接工具

用法：
  ccr                       交互式选择 App + CLI 全部会话并自动 cd + 释放占用 + claude --resume
  ccr <关键词或UUID>        按标题/项目/目录/UUID 筛选续接
  ccr -l, --last            直接续接最近活跃会话
  ccr ls [关键词] [--json]  列出全部会话
  ccr sync                  立即双向增量同步 history.jsonl 与会话元数据
  ccr --print [关键词]      仅打印续接命令
  ccr --model <model>       本次续接指定模型（不修改配置文件）
  ccr --magpie              本次续接临时借用 Magpie 路由（不修改 ~/.claude/settings.json）
  ccr --all                 包含已归档会话
  ccr --force               允许释放非 idle 状态的 Desktop 子进程
  ccr --install             软链安装到 ~/.local/bin/ccr`);
}

async function main() {
  const opts = parseCcrArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.install) {
    installSymlink();
    return 0;
  }
  if (opts.subcommand === "sync") {
    const res = createLiveSyncEngine().syncOnce();
    console.log(`✓ 同步完成：CLI→App 导入 ${res.cliImported} 条、更新 ${res.desktopUpdated} 条，history.jsonl 新增 ${res.historyAdded} 条`);
    return 0;
  }

  const all = listUnifiedSessions();
  const matched = filterSessions(all, opts.query, { includeArchived: opts.all });

  if (opts.subcommand === "ls") {
    const slice = matched.slice(0, opts.limit);
    if (opts.json) console.log(JSON.stringify(slice, null, 2));
    else printSessionList(slice);
    return 0;
  }

  if (opts.last) {
    if (!matched.length) {
      console.error("没有找到可续接的会话。");
      return 1;
    }
    return resumeSelected(matched[0], opts);
  }

  if (opts.query && matched.length === 1) {
    return resumeSelected(matched[0], opts);
  }

  if (!process.stdin.isTTY) {
    if (matched.length) return resumeSelected(matched[0], opts);
    console.error("非交互终端下未找到匹配会话。");
    return 1;
  }

  const selected = await promptSelection(all, opts.query, opts);
  return resumeSelected(selected, opts);
}

const invokedPath = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === pathToFileURL(SELF_PATH).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`错误：${err.message}`);
      process.exit(1);
    },
  );
}
