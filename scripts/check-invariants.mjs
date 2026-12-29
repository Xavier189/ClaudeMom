#!/usr/bin/env node
/**
 * 仓库不变量守卫（Harness Invariants Checker）
 *
 * 用法：
 *   node scripts/check-invariants.mjs            # 全量检查（CI 与本地门禁）
 *   node scripts/check-invariants.mjs --staged   # 暂存区与当前 Git 身份快速检查（pre-commit 钩子）
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_HUMAN_LOGINS = new Set(["xavier189"]);
const ALLOWED_HUMAN_NAMES = new Set(["Xavier189", "Xavier"]);
const NOREPLY_IDENTITY_RE = /^([A-Za-z0-9-]+(?:\[bot\])?) <(?:\d+\+)?([A-Za-z0-9-]+(?:\[bot\])?)@users\.noreply\.github\.com>$/;
const GITHUB_WEB_FLOW_RE = /^GitHub <noreply@github\.com>$/;

const ALLOWED_MACOS_FIXTURE_USERS = new Set(["dana", "mac", "me", "example", "user", "yourname"]);
const ALLOWED_TEST_CREDENTIAL_FIXTURES = new Set(["sk-ant-oat01-real-oauth"]);
const SECRET_PATTERNS = [
  { id: "Anthropic API Key", regex: /\bsk-ant-[A-Za-z0-9_-]{12,}/ },
  { id: "GitHub Classic Token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { id: "GitHub Fine-Grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { id: "Private Key PEM", regex: /^\s*-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----\s*$/ },
];

export function validateGitIdentity(ident) {
  const trimmed = ident.trim();
  if (GITHUB_WEB_FLOW_RE.test(trimmed)) return { ok: true };
  const match = trimmed.match(NOREPLY_IDENTITY_RE);
  if (!match) {
    return {
      ok: false,
      reason: `身份 "${trimmed}" 未使用 GitHub 官方脱敏邮箱 (*@users.noreply.github.com)`,
    };
  }
  const [, name, emailLogin] = match;
  const isBot = name.endsWith("[bot]") && emailLogin.toLowerCase() === name.toLowerCase();
  if (isBot) return { ok: true };
  if (!ALLOWED_HUMAN_NAMES.has(name) || !ALLOWED_HUMAN_LOGINS.has(emailLogin.toLowerCase())) {
    return {
      ok: false,
      reason: `非白名单 GitHub 提交身份 "${trimmed}"（仅允许 Xavier189/Xavier noreply 或官方 *[bot] 身份）`,
    };
  }
  return { ok: true };
}

export function scanLineForLeaks(line) {
  for (const { id, regex } of SECRET_PATTERNS) {
    const match = line.match(regex);
    if (match && !ALLOWED_TEST_CREDENTIAL_FIXTURES.has(match[0])) {
      return `检测到疑似凭证 (${id})`;
    }
  }
  const userPathMatches = line.matchAll(/\/Users\/([A-Za-z0-9._-]+)\//g);
  for (const match of userPathMatches) {
    const username = match[1];
    if (!ALLOWED_MACOS_FIXTURE_USERS.has(username.toLowerCase())) {
      return `检测到本机绝对路径泄露 (/Users/${username}/...)，请改用相对路径或 $HOME`;
    }
  }
  return null;
}

export const PERSONAL_INVARIANTS = [
  {
    id: "INV-CUSTOM-01",
    title: "模型展示名优先读取 magpie_label",
    file: "apps/claude-mom/src-tauri/src/upstreams.rs",
    mustContain: ['["magpie_label", "display_name"]'],
    fix: "检查 apps/claude-mom/src-tauri/src/upstreams.rs 的 parse_models，确保优先读取 magpie_label 再回退 display_name。",
  },
  {
    id: "INV-CUSTOM-02",
    title: "本地代理异常退出单次自恢复与前端状态澄清",
    file: "crates/claude-local/src/backend.rs",
    mustContain: ["fn recover_exited_proxy", "auto_recovered"],
    fix: "检查 crates/claude-local/src/backend.rs 的 recover_exited_proxy 自恢复逻辑是否在上游合并时被误删。",
  },
  {
    id: "INV-CUSTOM-02B",
    title: "前端重启提示文案区分连接状态与配置变更",
    file: "apps/claude-mom/src/model.ts",
    mustContain: ["export function restartMessage"],
    fix: "检查 apps/claude-mom/src/model.ts 的 restartMessage 及其在 ClaudeMomApp.tsx 中的调用。",
  },
  {
    id: "INV-CUSTOM-03",
    title: "兜底账单字段与分享列表接口形状",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: ["taxDisplay:", "/shares$"],
    fix: "检查 crates/claude-local/runtime/proxy.mjs 的 /shares、/api/billing/ 响应字段。",
  },
  {
    id: "INV-CUSTOM-03B",
    title: "合并池模型剥离免费模板套餐锁并重置可用模型最低套餐",
    file: "crates/claude-local/runtime/runtime.mjs",
    mustContain: ["function isUnlockedTemplateModel", '"required_plan"', 'entry.minimum_tier = "free"'],
    fix: "检查 crates/claude-local/runtime/runtime.mjs 的 mergePoolModels 去锁与 avail minimum_tier 重置逻辑。",
  },
  {
    id: "INV-CUSTOM-04",
    title: "本地托管模式开启官方主题渲染门控",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: ["THEME_RENDERER_FEATURE_IDS", "enableLocalThemeRenderer(result)"],
    fix: "检查 crates/claude-local/runtime/proxy.mjs 的 resolvedBootstrap 是否仍调用 enableLocalThemeRenderer(result)。",
  },
  // 注：旧 INV-CUSTOM-05（托管模式隐藏不可下载云端示例 Skills）已由上游 v0.1.15 原生
  // runtime/skills.mjs 等价覆盖并增强（自动禁用不可下载的云端示例技能、404 拦截，并开放本地 ~/.claude/skills 与 ZIP 上传），
  // 由 crates/claude-local/runtime/skills.test.mjs 与 managed.test.mjs 回归守护。
  {
    id: "INV-CUSTOM-06",
    title: "流式连接中断销毁与关停连接池释放",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: ["directAgent.destroy()", "upstreamReq.destroy()"],
    fix: "检查 crates/claude-local/runtime/proxy.mjs 在响应关闭及 shutdown() 时的连接销毁逻辑。",
  },
  {
    id: "INV-CUSTOM-07",
    title: "1P 模板本地能力权限解锁、Cowork @文件热修与 v6 桌面/Web 门控（浏览器地址栏、策略放行、定时任务、原地热回退、原生 Artifacts 侧栏与性能优化等）",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: ["normalizeCurrentUserAccess(", "enableLocalWebFeatures(result, template)", "handleBrowserExtensionPolicyCheck", "patchCoworkLocalFilesAsset(", "COWORK_HOME_LOCAL_FILES_BUG_RE", "recordExperienceDismissal(", "/api/web/domain_info/browser_extension", "/api/web/url_hash_check/browser_extension", '"4112513247"', '"3460532425"', '"3353525254"', '"2227402241"', '"3444158716"', '"3094990371"', '"2506458905"', '"373905672"', '"2115990222"', '"3618796552"', '"1763140627"', '"3377630395"', '"17519066"', '"4293378213"', '"4219913589"', '"2812812313"'],
    fix: "检查 crates/claude-local/runtime/proxy.mjs 与 runtime.mjs 的 normalizeCurrentUserAccess、enableLocalWebFeatures、handleBrowserExtensionPolicyCheck、patchCoworkLocalFilesAsset 及 /api/desktop/features。",
  },
  {
    id: "INV-CUSTOM-07C",
    title: "本地 Frame Artifacts 运行时 Preamble/Kernel 注入、assetToken 与第三方计费头前缀缓存修复",
    file: "crates/claude-local/runtime/artifacts.mjs",
    mustContain: ["function injectFrameRuntime(", "function mintAssetToken(", "/api/frame/create_options", "/api/frame/db/"],
    fix: "检查 crates/claude-local/runtime/artifacts.mjs 的 injectFrameRuntime、mintAssetToken 及 /api/frame/* 完整路由。",
  },
  {
    id: "INV-CUSTOM-07B",
    title: "3P 模式开启内置浏览器、desktopHome 与模型行为映射",
    file: "crates/claude-local/src/backend.rs",
    mustContain: ['"builtinBrowserEnabled": true', '"desktopHome":', "fn inferred_behaves_as"],
    fix: "检查 crates/claude-local/src/backend.rs 的 gateway_config_entry。",
  },
  {
    id: "INV-CUSTOM-08",
    title: "独立目录自动软链共享 CLI 资产/会话目录及 CLI 优先 settings.json 合并与代理劫持拦截",
    file: "crates/claude-local/src/backend.rs",
    mustContain: ["CLI_MERGED_SESSION_DIRS", "fn merge_session_dir_into_cli", "fn sync_cli_shared_assets", "fn merge_code_settings", "fn sync_host_code_settings", "TARGET_CODE_SETTINGS_FORBIDDEN_ENV_KEYS"],
    fix: "检查 crates/claude-local/src/backend.rs 的 CLI_MERGED_SESSION_DIRS / merge_session_dir_into_cli / sync_cli_shared_assets / merge_code_settings / sync_host_code_settings 及其在 launch 中的调用。",
  },
  {
    id: "INV-CUSTOM-09",
    title: "内置 Magpie Artifacts 页面扩展与本地同源桥接",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: ['from "./magpie-artifacts.mjs"', "handleMagpieArtifactsRequest(req, res, url)", "handleMagpieArtifactsUpgrade("],
    fix: "检查 crates/claude-local/runtime/proxy.mjs、magpie-artifacts.mjs、backend.rs ASSETS 与 extensions.rs BUILTIN 中的 magpie-artifacts 桥接及内置扩展。",
  },
  {
    id: "INV-CUSTOM-09B",
    title: "内置 Magpie Artifacts 与 Terminal Handoff 扩展随二进制打包注册",
    file: "crates/claude-local/src/extensions.rs",
    mustContain: [
      "extensions-builtin/magpie-artifacts/manifest.json",
      "extensions-builtin/magpie-artifacts/magpie-artifacts.js",
      "extensions-builtin/magpie-artifacts/magpie-artifacts.css",
      "extensions-builtin/terminal-handoff/manifest.json",
      "extensions-builtin/terminal-handoff/terminal-handoff.js",
      "extensions-builtin/terminal-handoff/terminal-handoff.css",
    ],
    fix: "检查 crates/claude-local/src/extensions.rs 的 BUILTIN 列表是否保留 magpie-artifacts 与 terminal-handoff 扩展。",
  },
  {
    id: "INV-CUSTOM-10",
    title: "1P 代理热路径加速（LRU + gzip bootstrap + 关闭云端 Bridge 401 风暴）与 App↔CLI 实时会话交接",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: [
      'from "./session-handoff.mjs"',
      "handleSessionHandoffRequest(req, res, url",
      "startLiveSessionSync(",
      "STATIC_ASSET_LRU",
      "sendResolvedBootstrap(",
      'features["4293378213"] = forcedDesktopFeature(false)',
    ],
    fix: "检查 crates/claude-local/runtime/proxy.mjs 的 session-handoff 集成、静态资源内存 LRU、bootstrap 预压缩与关闭 4293378213 云端 Bridge 门控。",
  },
  {
    id: "INV-CUSTOM-11",
    title: "1P 本地 Code Projects（Hearth Phase 1+2）运行时引擎、hearthbot MCP 桥接与官方 gated_messages 静态提取",
    file: "crates/claude-local/runtime/proxy.mjs",
    mustContain: [
      'from "./code-projects.mjs"',
      "loadGatedMessages",
      "createCodeProjectsService(",
      "CODE_PROJECT_DISABLED_FLAGS",
      "codeProjects.handleRequest(",
      "codeProjects.handleHearthbotIpc(",
      "codeProjects.shutdown()",
    ],
    fix: "检查 crates/claude-local/runtime/proxy.mjs、code-projects.mjs、hearthbot-mcp.mjs、official-assets.mjs、projects.mjs 及 backend.rs 中 1P 本地 Code Projects 集成。",
  },
  {
    id: "INV-FORK-01",
    title: "发版脚本具备个人 Fork 防误触保护",
    file: "scripts/release.mjs",
    mustContain: ["ALLOW_FORK_RELEASE", "BigPizzaV3/ClaudeMom"],
    fix: "确保 scripts/release.mjs 保留非原作者仓库拦截逻辑，避免误推 v* 标签。",
  },
  {
    id: "INV-FORK-02",
    title: "个人 Fork 禁用上游 Tauri 自动更新以防覆盖本地定制",
    file: "apps/claude-mom/src-tauri/tauri.conf.json",
    mustContain: ['"createUpdaterArtifacts": false'],
    fix: "检查 apps/claude-mom/src-tauri/tauri.conf.json、capabilities/default.json 与 src-tauri/src/lib.rs，确保禁用上游 updater 配置与插件注册。",
  },
];

const GOVERNANCE_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".githooks/pre-commit",
  "scripts/macos-install.mjs",
  "scripts/release-mac.mjs",
  "scripts/sync-upstream.mjs",
  "scripts/verify-pr.mjs",
];

function git(args, cwd = REPO_ROOT) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(args, cwd = REPO_ROOT) {
  try {
    return { ok: true, out: git(args, cwd) };
  } catch {
    return { ok: false, out: "" };
  }
}

function checkCurrentGitVarIdentities(errors, cwd = REPO_ROOT) {
  for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const raw = git(["var", variable], cwd);
    // git var format: "Name <email> 1700000000 +0800"
    const ident = raw.replace(/\s+\d+\s+[+-]\d{4}$/, "");
    const check = validateGitIdentity(ident);
    if (!check.ok) {
      errors.push(
        `[INV-ID-LOCAL] 当前 ${variable} 不合规：${check.reason}\n` +
          `  修复方法：确认仓库位于已配置 includeIf 的目录下，或执行：\n` +
          `    git config user.name "Xavier189"\n` +
          `    git config user.email "63280269+Xavier189@users.noreply.github.com"`,
      );
    }
  }
}

function checkStagedDiff(errors, cwd = REPO_ROOT) {
  const diff = git(["diff", "--cached", "--unified=0", "--no-color"], cwd);
  let currentFile = "(unknown)";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const issue = scanLineForLeaks(line.slice(1));
    if (issue) {
      errors.push(`[INV-SECRET-STAGED] ${currentFile}: ${issue}`);
    }
  }
}

const LEGACY_UPSTREAM_EXCLUDE_SHAS = [
  // Pre-rewrite BigPizzaV3/ClaudeMom v0.1.16 mirror tip before upstream force-pushed main.
  "6f25b94a270436e78aa12a089cb4a28f8fcbd11e",
];

export function resolveUpstreamExcludeRefs(cwd = REPO_ROOT) {
  const refs = [];
  for (const candidate of ["refs/remotes/origin/upstream-main", "refs/remotes/upstream/main", "refs/heads/upstream-main"]) {
    if (tryGit(["rev-parse", "--verify", "--quiet", candidate], cwd).ok) {
      refs.push(candidate);
      break;
    }
  }
  for (const sha of LEGACY_UPSTREAM_EXCLUDE_SHAS) {
    if (tryGit(["cat-file", "-e", `${sha}^{commit}`], cwd).ok) {
      refs.push(sha);
    }
  }
  return refs;
}

export function runAllChecks({ cwd = REPO_ROOT, stagedOnly = false } = {}) {
  const errors = [];

  if (stagedOnly) {
    checkCurrentGitVarIdentities(errors, cwd);
    checkStagedDiff(errors, cwd);
    return errors;
  }

  // 1. 历史 Fork 提交身份审计（排除上游镜像分支及改写前历史镜像锚点已有的原作者/社区提交）
  const upstreamRefs = resolveUpstreamExcludeRefs(cwd);
  const revArgs = upstreamRefs.length > 0
    ? ["log", "--format=%H|%an <%ae>|%cn <%ce>|%s", "HEAD", ...upstreamRefs.map((ref) => `^${ref}`)]
    : ["log", "-n", "20", "--format=%H|%an <%ae>|%cn <%ce>|%s", "HEAD"];
  const commitLines = git(revArgs, cwd).split("\n").filter(Boolean);
  for (const entry of commitLines) {
    const [sha, author, committer, subject] = entry.split("|");
    for (const [role, ident] of [
      ["Author", author],
      ["Committer", committer],
    ]) {
      const res = validateGitIdentity(ident);
      if (!res.ok) {
        errors.push(
          `[INV-ID-COMMIT] 提交 ${sha.slice(0, 7)} (${subject}) 的 ${role} 不合规：${res.reason}\n` +
            `  修复方法：使用 git commit --amend --reset-author 或 rebase 重写该提交为：\n` +
            `    Xavier189 <63280269+Xavier189@users.noreply.github.com>`,
        );
      }
    }
  }

  // 2. 全仓受控文本文件泄露扫描
  const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const relPath of trackedFiles) {
    const fullPath = path.join(cwd, relPath);
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) continue;
    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) continue; // skip binary files
    const lines = buf.toString("utf8").split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const issue = scanLineForLeaks(lines[idx]);
      if (issue) {
        errors.push(`[INV-LEAK-FILE] ${relPath}:${idx + 1}: ${issue}`);
      }
    }
  }

  // 3. 个人定制不变量检查
  for (const inv of PERSONAL_INVARIANTS) {
    const target = path.join(cwd, inv.file);
    if (!fs.existsSync(target)) {
      errors.push(`[${inv.id}] 缺失关键文件 ${inv.file}（${inv.title}）\n  修复指引：${inv.fix}`);
      continue;
    }
    const content = fs.readFileSync(target, "utf8");
    const missing = inv.mustContain.filter((snippet) => !content.includes(snippet));
    if (missing.length > 0) {
      errors.push(
        `[${inv.id}] 定制不变量被破坏：${inv.title} (${inv.file})\n` +
          `  缺失特征片段：${missing.map((s) => JSON.stringify(s)).join(", ")}\n` +
          `  修复指引：${inv.fix}`,
      );
    }
  }

  // 4. 多 Agent 治理基础设施完整性检查
  for (const govFile of GOVERNANCE_FILES) {
    const fullPath = path.join(cwd, govFile);
    if (!fs.existsSync(fullPath)) {
      errors.push(`[INV-GOV-01] 缺失治理或自动化文件：${govFile}（详见 AGENTS.md）`);
    }
  }
  const claudeMdPath = path.join(cwd, "CLAUDE.md");
  if (fs.existsSync(claudeMdPath)) {
    const claudeContent = fs.readFileSync(claudeMdPath, "utf8").trim();
    const agentsContent = fs.existsSync(path.join(cwd, "AGENTS.md")) ? fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8").trim() : "";
    if (claudeContent !== agentsContent && claudeContent !== "AGENTS.md") {
      errors.push(`[INV-GOV-02] CLAUDE.md 与 AGENTS.md 内容不一致；请保持 CLAUDE.md 软链指向 AGENTS.md。`);
    }
  }

  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stagedOnly = process.argv.includes("--staged");
  const errors = runAllChecks({ stagedOnly });
  if (errors.length > 0) {
    console.error(`\n✗ 仓库不变量检查未通过（共 ${errors.length} 项）：\n`);
    for (const err of errors) {
      console.error(`  • ${err}\n`);
    }
    process.exit(1);
  }
  console.log(stagedOnly ? "✓ 暂存区与提交身份检查通过" : `✓ 全部仓库不变量检查通过（已核验 ${PERSONAL_INVARIANTS.length} 项个人定制契约与提交隐私门禁）`);
}
