# AGENTS.md — ClaudeMom 个人定制维护契约

本仓库（`Xavier189/ClaudeMom`）是 `BigPizzaV3/ClaudeMom` 的长期下游定制仓库（已关闭 GitHub Actions 云端流水线，统一采用 **最简 PR 门禁 + grokbot / 本机拉取验证后 Merge** 机制）。所有接入本仓库的 Coding Agent（grokbot、Antigravity、Codex、Cursor、Claude Code 等）执行任务时必须遵守本契约。

## 1. 分支与提交流程（服务端 Ruleset 硬门禁）

| 引用 | 角色 | 允许的操作 |
| --- | --- | --- |
| `main` | **个人长期黄金主线（默认分支）** | **禁止直推与强推**。仅允许通过 PR 在完成验证后以 **Merge Commit** 合入（已禁用 Squash / Rebase，以保留与上游的合并基点）。 |
| `upstream-main` | **原作者仓库干净镜像** | 只允许对 `BigPizzaV3/ClaudeMom:main` 执行 `--ff-only` 快进同步，绝不提交任何定制改动。 |
| `sync/upstream-main` | **自动上游同步 PR 分支** | 由 `node scripts/sync-upstream.mjs` 自动生成或更新；出现冲突或验证红灯时，Agent 在此分支修复并推回 PR。 |
| `<type>/<topic>` | **功能与修复工作分支** | 所有新功能或缺陷修复一律从最新 `origin/main` 切出（如 `feat/xxx`、`fix/xxx`），完成后向 `main` 发起 PR。 |
| `mac-v*` | **个人 macOS 发行标签** | 由 `node scripts/release-mac.mjs` 创建并附带 `.dmg` / `.app.zip` / `SHA256SUMS.txt` 发布到个人 Fork GitHub Release（仅面向 macOS）。 |
| `local/verified-*` | **可选本机回滚锚点标签** | 仅在显式传 `--tag` 或手动排查需要时打标并推送到 `origin`。 |
| `v*` | **原作者公开发版标签** | **严禁**在个人 Fork 新建或推送（GitHub Ruleset 已在服务端封禁）。 |

## 2. 平台范围、能力选型原则与 Git 隐私红线

1. **专注 macOS 平台（暂不考虑 Windows）**：本 Fork 的开发、测试、打包与验收均只面向 macOS。开发个人定制功能时无需编写 Windows 适配；对于上游源码中已有的 `#[cfg(windows)]` / `win32` 分支，保持原样不主动删除，以避免同步上游时产生无意义的合并冲突。
2. **官方原生能力优先原则**：凡是 Claude Desktop / Claude Code 官方原生能力（如官方 Mods `$.theme`、原生设置、官方插件体系等）本身就能满足的需求，优先评估并给出官方原生方案；仅当官方能力无法覆盖目标范围（如跨 Cowork/Chat 全窗口换肤、自定义 DOM 交互、无账号 1P 代理侧适配等）或维护者明确要求走 ClaudeMom 扩展/定制时，再在 ClaudeMom 中实现。
3. **上游更新择优吸收原则（禁止盲目整包合并）**：同步 `BigPizzaV3/ClaudeMom` 上游更新前，必须先逐模块与个人分支现有能力做**功能对比、性能/热路径开销评估与副作用核验**——
   - **纯新增且低风险能力**（如 OpenAI Responses 协议、Code Projects、离线听写补丁回退、测试沙盒等）：验证无热路径退化后吸收合入；
   - **上游实现客观更优或更完整**（如上游 `v0.1.15` 本地 `skills.mjs` 相比旧空列表兜底）：验证兼容后用上游替代并清理我方冗余补丁；
   - **同类功能我方实现更强，或上游默认行为引入开销/割裂**（如我方 `magpie-artifacts` 相对上游 Chat 强注 Frame 工具、`REMOTE_CONTROL_ENABLED=0` 时的 `remoteBridge` 热路径拦截）：保留我方更优主链路，仅吸收上游可复用底层（如 `createFrameAssets` 查看器）并以按需/联动门控消除默认开销，禁止无条件叠加或退化既有优化。
4. **严禁暴露本机系统用户名、真实姓名、个人邮箱、公司邮箱或本机家目录路径（如 `/Users/<真实用户名>`）**。
5. 仓库内所有非上游提交的 `Author` 与 `Committer` 必须严格使用 GitHub 脱敏身份：
   - 维护者身份：`Xavier189 <63280269+Xavier189@users.noreply.github.com>`（PR Merge Commit 允许主页名 `Xavier` + 同邮箱）
   - 官方自动化/Agent 身份：`* <*@users.noreply.github.com>` 或 `GitHub <noreply@github.com>`
6. 严禁将任何上游网关 Base URL、API Key、证书私钥或 `~/.claude-mom` 运行配置写入仓库、测试或 PR 描述。

## 3. 核心个人定制清单（合并上游时不得静默丢失）

`scripts/check-invariants.mjs` 会在本地钩子与验证流程中自动核验以下定制不变量。合并上游时若上游未原生覆盖该能力，必须保留对应行为与单测；仅当确认上游已原生等价实现且回归测试完备时，才允许在同一 PR 中移除冗余定制并同步更新 `scripts/check-invariants.mjs`：

1. **模型展示名优先读取 `magpie_label`**（`apps/claude-mom/src-tauri/src/upstreams.rs`）：`parse_models` 按 `["magpie_label", "display_name"]` 顺序提取展示名。
2. **本地代理异常退出自恢复与状态澄清**（`crates/claude-local/src/backend.rs`、`apps/claude-mom/src/model.ts`）：`recover_exited_proxy` 在配置未变时单次原端口拉起已退出的代理，前端通过 `restartMessage` 区分连接异常与配置变更。
3. **合并池模型去锁扩展与账单/分享接口兜底**（`crates/claude-local/runtime/runtime.mjs`、`crates/claude-local/runtime/proxy.mjs`）：上游 `v0.1.8`（#21）已将 `mergePoolModels` 与 `clearModelGates` 迁入 `runtime.mjs`，个人分支在 `runtime.mjs` 保留 `isUnlockedTemplateModel` 模板优选、`structuredClone` 深拷贝、`required_plan` 剥离及命中池内模型的 `minimum_tier = "free"` 重置，并在 `proxy.mjs` 提供 `/shares` 与 `/api/billing/` 完整字段形状。
4. **托管模式启用本地主题渲染门控**（`crates/claude-local/runtime/proxy.mjs`）：`resolvedBootstrap` 调用 `enableLocalThemeRenderer` 注入 `THEME_RENDERER_FEATURE_IDS`。
5. **本地 Skills 能力（已由上游 v0.1.15 原生覆盖并升级）**：上游 `crates/claude-local/runtime/skills.mjs` 已原生禁用不可下载的云端示例 Skills（返回 `enabled: false` 与 404 拦截）并开放本地 `~/.claude/skills` 发现、`.skill` ZIP 打包与自定义技能上传，原 `INV-CUSTOM-05` 冗余空列表补丁已移除并由 `skills.test.mjs` + `managed.test.mjs` 回归守护。
6. **流式请求中断清理与关停销毁连接池**（`crates/claude-local/runtime/proxy.mjs`）：客户端提前断开时销毁 `upstreamReq`，`shutdown()` 时销毁 `directAgent` / `tunnelAgent` / `gateway*Agent`。
7. **Claude Desktop v6 1P/3P 能力与性能门控适配**（`crates/claude-local/runtime/runtime.mjs`、`crates/claude-local/runtime/proxy.mjs`、`crates/claude-local/src/backend.rs`）：1P 模式通过 `normalizeCurrentUserAccess` 解锁免费模板（`a4ced7f85b`）被套餐屏蔽的本地能力，配合上游 `v0.1.15` 本地 Frame Artifacts（`artifacts.mjs` + `applyArtifactAccess`）放行 `cobalt_plinth`，同时继续屏蔽依赖云端协同的 `cobalt_plinth_*` 子特性与会引发 `wss://bridge.claudeusercontent.com` 401 重连风暴的 `dramatic_shrimp` / `marble_heron`；通过 `enableLocalWebFeatures` 在 `org_growthbook.features` 启用内置浏览器地址栏（`4112513247`）、Code 多会话/自动模式（`520984675`、`1709592054`）与 Cowork 思考/设置/多目录（`1658632017`、`1868684740`、`3625719812`），通过 `handleBrowserExtensionPolicyCheck` 为内置浏览器 `PreviewBlocklist`（`/api/web/domain_info/browser_extension`、`/api/web/url_hash_check/browser_extension`）返回合法 `category0` 响应以防 `Policy check temporarily unavailable`，并在 `/api/desktop/features` 下发内置浏览器、本地 Computer Use（`2486083521`、`36693946`，同时显式关闭依赖云端 `wss://bridge.claudeusercontent.com` 的 `4293378213`）、原地热回退/撤回（`4219913589`、`2812812313`、`1463346175`）、大记录分片/并发读取与采样减负（`3035426859`、`3596818853`、`34744562`、`613003975`、`3584135426`）、流式工具渲染/裁剪（`714014285`、`66187241`、`1412563253`、`1129419822`、`478602036`、`1192160640`、`2487484738`）及 Side Sessions 门控；3P 模式在 `gateway_config_entry` 中启用 `builtinBrowserEnabled`、联动 `desktopHome` 并推断 `inferenceModels` 的 `supports1m` / `behavesAs`。
8. **独立目录自动软链共享 CLI 资产/会话记录及 CLI 优先的 `settings.json` 合并与代理劫持拦截**（`crates/claude-local/src/backend.rs`）：独立目录模式（`codeShareHome = false`）在 `session_sync` / `cli_import` 与启动 Claude 前调用 `sync_host_code_settings` → `sync_cli_shared_assets` + `merge_code_settings`：动态基于当前用户家目录为 `~/.claude/{skills,plugins,agents,commands,hooks,rules,CLAUDE.md}` 与 `~/.claude.json` 建立软链，并对会话状态目录 `~/.claude/{projects,file-history,sessions,session-env,tasks,todos}` 先将内置目录独有/更长记录无损合并回 `~/.claude/*`（旧文件归档至 `backups/pre-symlink-*`）再建立软链，实现桌面端 Code 会话与终端 `claude -r` 双向无缝接管（不软链以 `O_NOFOLLOW` 打开的 `history.jsonl` 与需隔离过滤路由键的 `settings.json`）；同时以 `~/.claude-mom/settings.json`（Magpie/宿主底座）+ `~/.claude/settings.json`（CLI 主覆盖层，同名非路由键以 CLI 为主）合并非路由 Claude Code 偏好，结合基线快照（`synced-code-settings.json`）平滑覆盖同步与删键清理到内置 Claude Code 的 `settings.json`，自动过滤代理/鉴权/默认模型覆盖键；仅当目标配置含会绕过本地代理的禁区路由键或结构损坏时中止启动并报错。
9. **内置 Magpie Artifacts 页面扩展与本地同源桥接**（`crates/claude-local/runtime/magpie-artifacts.mjs`、`crates/claude-local/runtime/proxy.mjs`、`crates/claude-local/src/backend.rs`、`crates/claude-local/src/extensions.rs`、`crates/claude-local/assets/extensions/magpie-artifacts/*`）：在托管模式下通过 `handleMagpieArtifactsRequest` 提供仅限回环地址（`127.0.0.1` / `localhost` / `::1`）的 `/__codex_plus/magpie-artifacts/*` 管理 API（`list` 带短 TTL 缓存、`share`/`unshare`/`open`/`delete`）与 `/a/<ref>/`、`/_blob/*` 同源反代；随程序内置 `magpie-artifacts` 页面扩展，接管 Claude Desktop 左侧栏与 `/artifacts` 页面，提供实时缩略卡片画廊、多版本页内工作室预览、响应式视口切换、一键 `usemagpie.ai` 团队分享/撤回与会话内快速预览抽屉（`Alt+Shift+A`）；启用该扩展时 `chatArtifactsService()` 自动关闭上游每轮 Chat 强注的 `mcp__claude-artifacts__*` 工具与系统提示词以减少 token/TTFT 开销并避免画廊割裂，停用时自动回退启用上游原生 Frame Artifacts 工具循环。
10. **1P 缓存/热路径提速与 App↔CLI 无缝交接系统**（`crates/claude-local/src/backend.rs`、`crates/claude-local/runtime/proxy.mjs`、`crates/claude-local/runtime/extensions.mjs`、`crates/claude-local/runtime/session-handoff.mjs`、`crates/claude-local/assets/extensions/terminal-handoff/*`、`scripts/ccr.mjs`）：启动 `Claude.app` 不再传 `--disable-http-cache` 以恢复 Chromium HTTP Cache 与 V8 字节码 `Code Cache`，由代理按资源类型控制缓存（哈希静态资源 64 MB 内存 LRU + `immutable`，听写补丁与动态接口保持 `no-store`），预序列化并 gzip 缓存 `/api/bootstrap`，跳过托管模式启动期全量 `.cache` 扫描并为 `extensions.mjs` 增加 `mtimeMs` 缓存；`REMOTE_CONTROL_ENABLED` 关闭时惰性跳过 `remoteBridge` 初始化与 `/v1/messages` 额外解析以保持零拷贝热路径；通过 `session-handoff.mjs` 提供后台增量同步（`history.jsonl` 去重追加 + CLI 新建/推进会话热同步至 Desktop）及 `/__codex_plus/session-handoff/*` 一键释放空闲 Desktop 子进程并唤起终端接口，配套内置扩展 `terminal-handoff`（`Alt+Shift+T`）与终端全局命令 `scripts/ccr.mjs`（保持两边 API 地址与模型配置独立）。
11. **1P 本地 Code Projects（Hearth Phase 1+2）运行时引擎与引导文案补齐**（`crates/claude-local/runtime/code-projects.mjs`、`crates/claude-local/runtime/hearthbot-mcp.mjs`、`crates/claude-local/runtime/official-assets.mjs`、`crates/claude-local/runtime/projects.mjs`、`crates/claude-local/runtime/proxy.mjs`、`crates/claude-local/src/backend.rs`）：在不修改 `Claude.app` `app.asar` 签名的前提下，于 1P 本地代理完整承接 `/v1/code/channels/*`（官方规范 `chan_01<22位Base58>` ID 及 `cmsg_<chanSuffix>_*` 频道作用域消息/线程 ID，兼容旧 `chan_<32hex>` 与旧消息 ID 自动迁移，并与 `projects.mjs` 共用存储及级联删除）、`/v1/code/sessions/(cse_|session_)*`、`/v1/code/memory/channel/*`、`/v1/code/triggers*`、`/v1/filestore/fs/(create|remove)File` 及实时 SSE，通过本机 Claude Code CLI + 独立随机 `ipcToken` 鉴权的 `hearthbot-mcp.mjs` 驱动 Coordinator 与并行 Worker Threads（支持 git worktree 隔离、项目共享 Auto-Memory、项目文件、输入框附件上传与 CLI 注入、官方 Schema 交互式决策卡片、工具权限审批卡片、本地时区感知定时 Routine、真实 Frame Artifact 自定义视图、PR 面板、线程分组、Chat/CLI 会话导入与项目级插件），独立目录模式下由 `backend.rs` 透传 `CLAUDE_LOCAL_CODE_DIR` 隔离路由配置；同时由 `official-assets.mjs` 运行时静态提取 `app.asar` 内置 `gated_messages` 并叠加中英文 Code Projects 引导文案。

## 4. 标准自动化与验证命令（grokbot / Agent / 本机通用）

```bash
# 1. 拉取上游更新：快进更新 origin/upstream-main，并在有新提交时自动创建/更新 sync/upstream-main -> main PR
node scripts/sync-upstream.mjs

# 2. 提交或推分支前必跑：隐私身份、禁区与个人定制不变量检查 + 脚本单测
node scripts/check-invariants.mjs
node --test scripts/*.test.mjs

# 3. grokbot / 自动化 Agent 拉取待审 PR 验证并合入 main（隔离 worktree 预合并 + 全量测试，通过则自动 Merge，失败自动转草稿并留言）
node scripts/verify-pr.mjs <PR编号> --auto        # 仅验证不合并可改用 --check-only

# 4. 维护者本机打包 .app + Claude Desktop 真机交互实测签收合入（自动归档旧包并防重复 Spotlight 索引）
node scripts/verify-pr.mjs <PR编号>                 # 如需额外推送 local/verified-* 回滚标签可加 --tag

# 5. 本机直接全量验证、安全安装 /Applications/ClaudeMom.app 并清理构建目录重复 .app
node scripts/build-local.mjs --install

# 6. 发布仅面向 macOS 的个人 Fork GitHub Release（mac-v<version>-<shortsha>，不含 Windows 产物）
node scripts/release-mac.mjs [--install]
```

## 5. 上游同步冲突或验证失败修复 SOP

当 `sync-upstream.mjs` 或 `verify-pr.mjs --auto` 产生带 `[CONFLICT]` 或失败留言的草稿 PR 时：

1. 执行 `git fetch origin --prune && git fetch upstream --no-tags`（若无 `upstream` 远端则添加只读 `https://github.com/BigPizzaV3/ClaudeMom.git`）。
2. 基于最新主线检出同步分支：`git switch -C sync/upstream-main origin/main && git merge origin/upstream-main`（若是普通功能 PR，则检出对应分支并 `git merge origin/main`）。
3. **先对比评估再合入（遵守第 2 节第 3 条与第 3 节清单）**：逐模块审阅上游改动与我方重叠实现，确认哪些完整吸收、哪些替代旧补丁、哪些应保留我方更优方案或做默认门控隔离（避免引入热路径退化、提示词/工具膨胀或体验割裂），再解决冲突并确保提交身份合规。
4. 运行 `node scripts/check-invariants.mjs && node scripts/build-local.mjs --check-only` 通过后推送回该 PR 分支，再执行 `node scripts/verify-pr.mjs <PR编号> --auto`（或交由本机真机实测）合入 `main`。

详细本机备份、回滚与 Claude Desktop 交互验收细则见 [docs/local-maintenance.md](docs/local-maintenance.md)。
