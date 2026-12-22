# ClaudeMom

**不用 Claude 账号！把 API Key 变成登录模式，Claude 桌面版全功能解锁（汉化 / 语音 / 电脑控制）**

<img src="docs/images/cover.jpg" alt="ClaudeMom" width="640">

Claude 桌面版一直有两种用法：

- **登录官方账号**：完整功能，Chat / Code / Cowork、电脑控制、语音输入都在
- **填 API Key（第三方 / 3p 模式）**：能用，但很多功能入口直接没了

ClaudeMom 是一种**新的接入方式**：在本机把你的 API Key **变成「登录模式」**。Claude 桌面版看到的是一个已登录的账号，界面和功能都是登录版的；实际的模型请求走你自己的 Base URL + Key。

不需要 Claude 账号，不改原版应用，不动官方登录态，官方 App 照常更新。

下载：[个人 Fork macOS Releases](https://github.com/Xavier189/ClaudeMom/releases/latest)（个人定制 macOS `.dmg` / `.app.zip`，不含 Windows；原作者双平台：[BigPizzaV3/ClaudeMom](https://github.com/BigPizzaV3/ClaudeMom/releases/latest)）

友情链接：<a href="https://linux.do">LINUX DO</a>

## 三种接入方式对比

| | 登录官方账号 | API Key（3p 模式） | **ClaudeMom** |
|---|---|---|---|
| 需要 Claude 账号 | 要 | 不要 | **不要** |
| 模型来源 | 官方 | 你的 Key | **你的 Key** |
| Chat / Code / Cowork | ✅ | 部分 | **✅** |
| 电脑控制 / 语音输入 | ✅ | ❌ | **✅** |
| 中文界面 | ✅ 但是不敢开 | ❌ | **✅** |

## 原理

本地起一个兼容服务，接管 Claude 桌面版的账号和功能请求：账号信息、功能开关按「已登录」返回，对话请求转发到你配置的上游。证书只在本机生效，随时可以取消信任。

## 功能

- **登录模式体验**：Chat / Code / Cowork 三个页签都能用，是原版客户端，不是网页套壳
- **多组上游**：每组一个 Base URL + Key，支持 Anthropic Messages 和 OpenAI Responses，随时切换，可拉取模型列表
- **一键导入**：cc-switch 的 Claude / Claude Desktop 供应商和使用 API Key 的 Codex Responses 供应商；也可以把 Magpie 的本机网关当上游
- **界面汉化**：完整中文界面
- **语音输入**：本地离线听写（SenseVoice），音频不出本机
- **电脑控制 / 后台模式**：较新的 macOS 上 Claude 会提示「暂不支持后台模式」，高级里有开关可以解除版本限制（默认关）
- **Code 页签和命令行共用 `~/.claude`**：终端、其他工具里建的 Claude Code 会话也会出现在 Desktop 左侧列表
- **自动更新**；macOS 版已签名 + 公证，下载即可打开

<img src="docs/images/claudemom.png" alt="ClaudeMom 主界面" width="640">

<img src="docs/images/claude-desktop.jpg" alt="Claude 桌面版登录模式" width="640">

## 使用

1. 先装好官方 Claude Desktop 和 Node.js 22+
2. 打开 ClaudeMom，第一次按提示信任本地证书（只在本机生效）
3. 添加上游（或从 cc-switch 导入），选默认模型
4. 点「启动 Claude」，进去就是登录版界面

#### 本地服务启动超时或提前退出

点报错旁的「打开日志目录」，查看 `proxy.log` 最后几行。每次启动本地服务都会重写这份日志，请在重试前保存需要的内容。

- macOS 可在访达按 `⌘⇧G`，输入 `~/.claude-mom/claude-local`。
- 如果设置过 `CLAUDE_MOM_STATE_DIR`，日志在该目录的 `claude-local` 子目录。宿主的启动和自动接管记录在上一级的 `claude-mom.log`。

`readiness write failed` 表示写入就绪文件时遇到错误。短暂占用会自动重试，若仍失败，请检查目录写入权限及文件占用情况。若提示 `127.0.0.1` 健康检查失败，请检查安全软件是否拦截了 Node.js 的本机连接。反馈问题时请附上报错和最近几行启动日志，隐去用户名、密钥和私人路径，避免上传整个数据目录。
### 上游协议

在上游的「接口协议」中选择对应格式；已有配置默认使用 Anthropic Messages。

| 接口协议 | Base URL 示例 | 模型请求地址 |
| --- | --- | --- |
| Anthropic Messages | `https://api.example.com`（不带 `/v1`） | `https://api.example.com/v1/messages` |
| OpenAI Responses | `https://api.example.com` 或 `https://api.example.com/v1` | `https://api.example.com/v1/responses` |

OpenAI Responses 在本机转换文本、图片、PDF、函数工具调用和流式回复，无需额外的协议转换代理。模型填写上游实际接受的模型 ID。导入 cc-switch 的 Claude Desktop Responses 配置时，会把 Claude 模型别名换成路由对应的实际模型；导入 Codex 配置时，读取当前供应商的地址、API Key 和模型。仅支持 API Key 配置，托管 OAuth 或官方账号登录条目会跳过。

使用 Responses 时，消息和工具结果里的内嵌 WebP 截图会在本机转为 JPEG，兼容只接收 JPEG 或 PNG 的上游。已有会话重发历史消息或使用 `/compact` 时同样生效，无需改写历史文件。原图、预览和 Anthropic Messages 请求保持不变。

Responses 适配暂不支持 Anthropic 托管工具、`tool_reference` 内容块或非空 `stop_sequences`，遇到这些请求会明确报错。OpenAI Chat Completions 和 Gemini 协议不在此次支持范围内。

欢迎提 issue 和 PR，一起把 Claude 桌面版用得更顺手！

## 结构

| 目录 | 说明 |
|---|---|
| `crates/claude-local` | 核心：本地兼容服务（`runtime/`）、证书、profile 切换、启动 / 停止、听写。 |
| `apps/claude-mom` | ClaudeMom 桌面程序（Tauri + React）。 |

## 开发

```bash
cd apps/claude-mom
npm install
npm run check && npm test          # 前端
cargo test --workspace             # Rust（在仓库根目录）
npx tauri build --bundles app      # 打包 macOS .app
node scripts/relaunch-local.mjs    # 构建并重启本地实例（在仓库根目录）
```

核心的 Node 测试：`cd crates/claude-local/runtime && node --test managed.test.mjs proxy.test.mjs`
（需要本地测试证书：`scripts/gen-ca.sh`）。

协议转换和请求转发测试不需要证书，在 macOS / Windows 上均可运行：

```bash
node --test crates/claude-local/runtime/responses.test.mjs crates/claude-local/runtime/gateway.test.mjs
```

## 个人 Fork 自动化维护规则

本仓库采用「双主干隔离 + 最简 PR 门禁 + 多 Agent 统一契约」维护 macOS 个人定制版本，默认工作主线为 `main`（已停用 GitHub Actions，统一通过 `grokbot` / 本地脚本拉取 PR 验证后合入）：

| 项目 | 约定 | 说明 |
| --- | --- | --- |
| `origin` | `Xavier189/ClaudeMom` | 个人 Fork，托管个人黄金主线 `main`、上游镜像 `upstream-main` 与仅含 macOS 产物的 `mac-v*` Releases |
| `upstream` | `BigPizzaV3/ClaudeMom` | 作者上游仓库，只拉取更新并禁用推送（`pushurl = no_push`） |
| `main` | **个人长期黄金主线** | 默认分支，禁止直推；所有变更须经 PR 验证通过后以 Merge Commit 合入 |
| `upstream-main` | **上游干净镜像** | 仅通过 `--ff-only` 同步 `BigPizzaV3/ClaudeMom:main`，不提交任何定制改动 |

日常协作与自动化流程：

1. **主动追平上游**：运行 `node scripts/sync-upstream.mjs`（可由 `grokbot` 或本机定时执行）自动快进 `upstream-main`，并在有上游更新时向 `main` 发起 `sync/upstream-main` 预合并 PR；遇冲突自动转为 `[CONFLICT]` 草稿 PR 并附修复指令。
2. **多 Agent 协同开发**：所有 Coding Agent 统一遵循 [AGENTS.md](AGENTS.md)（`CLAUDE.md` 同源软链），从 `main` 切分支提 PR，由 [check-invariants.mjs](scripts/check-invariants.mjs) 自动守护提交脱敏身份与个人定制不变量。
3. **PR 拉取验证与合入**：
   - **自动化验证合并（grokbot / Agent）**：运行 `node scripts/verify-pr.mjs <PR编号> --auto` 在隔离 `git worktree` 预合并跑完全套不变量与测试，通过自动 Merge，失败自动转草稿并留言报错；
   - **本机真机实测安装**：运行 `node scripts/verify-pr.mjs <PR编号>` 打包 `.app` 并拉起 Claude Desktop 完成真机交互实测，输入 `pass` 后自动归档旧应用、安装新包、清理重复构建包并 Merge PR（如需推送 `local/verified-*` 标签可加 `--tag`）。
4. **本地打包与个人 Mac Release**：
   - 运行 `node scripts/build-local.mjs --install` 验证、安装 `/Applications/ClaudeMom.app` 并自动清理 `target/` 重复 `.app`；
   - 运行 `node scripts/release-mac.mjs` 从已合入 `main` 构建 `.dmg` / `.app.zip` / `SHA256SUMS.txt` 并发布至 `Xavier189/ClaudeMom` Releases（仅 macOS，忽略 Windows）。
5. **禁止操作**：不点击应用内更新（仍指向上游 Release），不运行 [release.mjs](scripts/release.mjs)，不向个人 Fork 推送 `v*` 标签。

完整命令、远端初始化、冲突修复与回滚步骤见 [个人 Fork 维护与本地打包指南](docs/local-maintenance.md) 与 [AGENTS.md](AGENTS.md)。

## 许可

AGPL-3.0-only
