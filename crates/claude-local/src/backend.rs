//! 原版 Claude Desktop 的本地兼容服务（完整功能模式）：资源与证书、代理进程、真实 profile 切换、启动 / 停止。
//! 上游、设置、听写服务由宿主提供（见 [`crate::host::Host`]）。

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::host::{Upstream, host};
use crate::settings::ClaudeLocalSettings;
#[cfg(windows)]
mod windows_takeover;

const HEALTH_PATH: &str = "/__codex_claude_local/health";
const REMOTE_INFO_PATH: &str = "/__codex_claude_local/remote";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
// Windows 首次加载运行时和桌面资源时，文件扫描可能拉长冷启动时间。
const START_TIMEOUT: Duration = Duration::from_secs(if cfg!(windows) { 30 } else { 12 });
const DICTATION_PREPARE_TIMEOUT: Duration = Duration::from_secs(90);
static OPERATION: Mutex<()> = Mutex::new(());

// 录制版模板（每个前端版本一组，脱敏后的接口数据 + 同一次录制的页面外壳）：由 build.rs 从
// runtime/mock-templates/<build>/ 生成 TEMPLATE_ASSETS，装到 mock/<build>/。
include!(concat!(env!("OUT_DIR"), "/templates.rs"));

fn all_assets() -> impl Iterator<Item = &'static (&'static str, &'static [u8])> {
    ASSETS.iter().chain(TEMPLATE_ASSETS.iter()).chain(crate::extensions::BUILTIN.iter())
}

/// 内嵌的录制版本：build id 与该版本前端的构建时间（秒，取自页面外壳的 data-build-timestamp），新的在前。
pub fn template_versions() -> Vec<TemplateVersion> {
    let mut versions: Vec<TemplateVersion> = TEMPLATE_ASSETS
        .iter()
        .filter_map(|(name, contents)| {
            let build = name.strip_prefix("mock/")?.strip_suffix("/shell.html")?;
            let head = String::from_utf8_lossy(&contents[..contents.len().min(4096)]);
            let built_at = head
                .split("data-build-timestamp=\"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .and_then(|value| value.parse().ok());
            Some(TemplateVersion { build: build.to_string(), built_at })
        })
        .collect();
    versions.sort_by(|a, b| b.built_at.cmp(&a.built_at).then_with(|| a.build.cmp(&b.build)));
    versions
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateVersion {
    pub build: String,
    pub built_at: Option<u64>,
}

const ASSETS: &[(&str, &[u8])] = &[
    (
        "proxy.mjs",
        include_bytes!("../runtime/proxy.mjs"),
    ),
    (
        "webp.mjs",
        include_bytes!("../runtime/webp.mjs"),
    ),
    (
        "webp-codec.wasm",
        include_bytes!("../runtime/webp-codec.wasm"),
    ),
    (
        "page-shim.js",
        include_bytes!("../assets/localization/page-shim.js"),
    ),
    (
        "runtime.mjs",
        include_bytes!("../runtime/runtime.mjs"),
    ),
    (
        "responses.mjs",
        include_bytes!("../runtime/responses.mjs"),
    ),
    (
        "gateway.mjs",
        include_bytes!("../runtime/gateway.mjs"),
    ),
    (
        "official-assets.mjs",
        include_bytes!("../runtime/official-assets.mjs"),
    ),
    (
        "extensions.mjs",
        include_bytes!("../runtime/extensions.mjs"),
    ),
    (
        "page-api.mjs",
        include_bytes!("../runtime/page-api.mjs"),
    ),
    (
        "ext-backend.mjs",
        include_bytes!("../runtime/ext-backend.mjs"),
    ),
    (
        "ext-backend-runner.mjs",
        include_bytes!("../runtime/ext-backend-runner.mjs"),
    ),
    (
        "conversation-service.mjs",
        include_bytes!("../runtime/conversation-service.mjs"),
    ),
    (
        "rpc.mjs",
        include_bytes!("../runtime/rpc.mjs"),
    ),
    (
        "plugins.mjs",
        include_bytes!("../runtime/plugins.mjs"),
    ),
    (
        "connectors.mjs",
        include_bytes!("../runtime/connectors.mjs"),
    ),
    (
        "projects.mjs",
        include_bytes!("../runtime/projects.mjs"),
    ),
    (
        "code-projects.mjs",
        include_bytes!("../runtime/code-projects.mjs"),
    ),
    (
        "hearthbot-mcp.mjs",
        include_bytes!("../runtime/hearthbot-mcp.mjs"),
    ),
    (
        "memory.mjs",
        include_bytes!("../runtime/memory.mjs"),
    ),
    (
        "magpie-artifacts.mjs",
        include_bytes!("../runtime/magpie-artifacts.mjs"),
    ),
    (
        "session-handoff.mjs",
        include_bytes!("../runtime/session-handoff.mjs"),
    ),
    (
        "skills.mjs",
        include_bytes!("../runtime/skills.mjs"),
    ),
    (
        "artifacts.mjs",
        include_bytes!("../runtime/artifacts.mjs"),
    ),
    (
        "remote-bridge.mjs",
        include_bytes!("../runtime/remote-bridge.mjs"),
    ),
    (
        "remote-ui.html",
        include_bytes!("../runtime/remote-ui.html"),
    ),
    (
        "demo/index.html",
        include_bytes!("../runtime/demo/index.html"),
    ),
    (
        "scripts/dictation-cache.mjs",
        include_bytes!("../runtime/scripts/dictation-cache.mjs"),
    ),
    (
        "scripts/patch-dictation-start.mjs",
        include_bytes!("../runtime/scripts/patch-dictation-start.mjs"),
    ),
    (
        "scripts/patch-dictation-drain.mjs",
        include_bytes!("../runtime/scripts/patch-dictation-drain.mjs"),
    ),
    (
        "catalogs/zh-Hans.json",
        include_bytes!("../assets/localization/catalogs/zh-Hans.json"),
    ),
    (
        "catalogs/dynamic/zh-Hans.json",
        include_bytes!("../assets/localization/catalogs/dynamic/zh-Hans.json"),
    ),
    (
        "catalogs/zh-Hans.overrides.json",
        include_bytes!("../assets/localization/catalogs/zh-Hans.overrides.json"),
    ),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalStatus {
    pub supported: bool,
    pub source_app: String,
    pub version: String,
    pub claude_running: bool,
    pub running: bool,
    /// Claude 还挂在本机代理上（哪怕代理进程已经退了）：这种「半开」状态要能按停止收尾。
    pub local_process: bool,
    pub connected: bool,
    pub port: Option<u16>,
    pub ca_ready: bool,
    pub ca_trusted: bool,
    pub ca_machine_supported: bool,
    pub ca_machine_trusted: bool,
    /// 内嵌的录制版本，新的在前；设置里的 `template` 为空时用第一个。
    pub templates: Vec<TemplateVersion>,
    pub node_available: bool,
    pub dictation_ready: bool,
    /// 听写兼容资源（页面脚本补丁）是否已准备完成；与 SenseVoice 模型是否就绪分开报告。
    pub dictation_compat_ready: bool,
    pub config: ClaudeLocalSettings,
    pub models: Vec<String>,
    /// 当前默认模型实际下发的窗口（供应商声明值）；`None` 表示未声明，Claude 按 200k 处理。
    pub context_window: Option<u64>,
    /// 因为窗口比默认模型小、没有列给 Claude 的模型。
    pub hidden_models: Vec<String>,
    pub warning: Option<String>,
    pub needs_restart: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalResult {
    pub status: ClaudeLocalStatus,
    pub message: String,
}

const PROXY_RECOVERY_COOLDOWN: Duration = Duration::from_secs(60);

struct BackendRuntime {
    child: Child,
    stdin: Option<ChildStdin>,
    port: u16,
    instance_id: String,
    config_hash: String,
    auto_recovered: bool,
    restart_not_before: Instant,
    gateway_token: String,
}

fn runtime_slot() -> &'static Mutex<Option<BackendRuntime>> {
    static SLOT: OnceLock<Mutex<Option<BackendRuntime>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

pub(crate) fn root_dir() -> PathBuf {
    host().state_dir().join("claude-local")
}

fn home_dir() -> PathBuf {
    crate::user_dirs::BaseDirs::new()
        .map(|base| base.home_dir().to_path_buf())
        .unwrap_or_default()
}

/// 原版 Claude 本地模式支持的平台：macOS 与 Windows。
fn platform_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

/// Windows 上解析 Claude.exe 要走 PowerShell 查 Appx 包，冷启动很慢（status 每 3 秒
/// 轮询），结果做进程内缓存：缓存路径已不存在且不是 MSIX 路径时才重新解析。
#[cfg(target_os = "windows")]
fn source_app() -> PathBuf {
    static CACHE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut slot = cache.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(path) = slot.as_ref()
        && (path.is_file() || crate::desktop::is_claude_msix_path(path))
    {
        return path.clone();
    }
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join("AppData/Local"));
    let fallback = local.join(r"Programs\Claude\Claude.exe");
    let resolved = crate::desktop::source_app(
        Instant::now() + Duration::from_secs(12),
    )
    .unwrap_or(fallback);
    *slot = Some(resolved.clone());
    resolved
}

#[cfg(not(target_os = "windows"))]
fn source_app() -> PathBuf {
    let system = PathBuf::from("/Applications/Claude.app");
    if system.is_dir() {
        system
    } else {
        home_dir().join("Applications/Claude.app")
    }
}

fn executable(source: &Path) -> PathBuf {
    if cfg!(windows) {
        source.to_path_buf()
    } else {
        source.join("Contents/MacOS/Claude")
    }
}

/// 官方应用自带的页面资源目录：mac 在 bundle 里，Windows 在 exe 旁边的 `resources/`。
fn desktop_resources(source: &Path) -> PathBuf {
    #[cfg(test)]
    if let Some(dir) = std::env::var_os("CLAUDE_LOCAL_TEST_DESKTOP_RESOURCES") {
        return PathBuf::from(dir);
    }
    if cfg!(windows) {
        source
            .parent()
            .map(|dir| dir.join("resources"))
            .unwrap_or_default()
    } else {
        source.join("Contents/Resources")
    }
}

/// 状态栏的「已安装」判断：Windows 商店版（MSIX）在 WindowsApps 里有 ACL，
/// `is_file` 可能误报，路径形状匹配也算安装。
fn source_supported(source: &Path) -> bool {
    #[cfg(windows)]
    {
        return executable(source).is_file()
            || crate::desktop::is_claude_msix_path(source);
    }
    #[cfg(not(windows))]
    {
        cfg!(target_os = "macos") && executable(source).is_file()
    }
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// 完整功能模式里内置 Claude Code 的配置目录（`CLAUDE_CONFIG_DIR`，会话记录在它的 `projects/` 下）。
///
/// Desktop 左侧的会话列表存在真实 Claude profile 里，Codex++ 与 ClaudeMom 共用同一份；会话记录也必须共用，
/// 否则在一个程序里建的会话到另一个里打不开（一直显示「此页面加载时间比平时更长」）。
/// 所以放在两个程序的状态目录之外；拿不到家目录时退回各自状态目录里的旧位置。
fn full_code_dir(root: &Path) -> PathBuf {
    shared_full_code_dir().unwrap_or_else(|| root.join("claude-code"))
}

fn shared_full_code_dir() -> Option<PathBuf> {
    crate::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".claude-desktop-local").join("claude-code"))
}

/// 这次启动 Code 页签是否和命令行共用 `~/.claude`。
fn code_share_home(config: &ClaudeLocalSettings) -> bool {
    config
        .code_share_home
        .unwrap_or_else(|| host().default_code_share_home())
}

/// 完整功能模式的会话记录在哪些配置目录里找（会话同步用）：共用时就是 `~/.claude`。
fn full_mode_code_dirs(root: &Path, config: &ClaudeLocalSettings) -> Vec<PathBuf> {
    let home = home_dir().join(".claude");
    if code_share_home(config) {
        vec![home]
    } else {
        vec![full_code_dir(root), home]
    }
}

/// 给内置 Claude Code 定配置目录。
///
/// - 共用 `~/.claude`：**不设** `CLAUDE_CONFIG_DIR`（设了 Claude Code 会改读 `~/.claude/.claude.json`，
///   和命令行的 `~/.claude.json` 不是一份），继承来的同名变量也去掉；独立目录里以前的会话记录补进
///   `~/.claude/projects`（只补缺的，不覆盖）。
/// - 独立目录：`~/.claude-desktop-local/claude-code`，并把更早各自状态目录里的记录补进来。
fn apply_code_dir(command: &mut Command, root: &Path, share_home: bool, home_claude: &Path) -> Result<()> {
    if share_home {
        command.env_remove("CLAUDE_CONFIG_DIR");
        for legacy in [full_code_dir(root), root.join("claude-code")] {
            merge_projects(&legacy, home_claude);
        }
    } else {
        let code_dir = full_code_dir(root);
        private_dir(&code_dir)?;
        merge_legacy_full_code_dir(&root.join("claude-code"), &code_dir);
        command.env("CLAUDE_CONFIG_DIR", &code_dir);
    }
    Ok(())
}

/// 把一个配置目录 `projects/` 下的会话记录补进另一个（只补缺的文件，已有目录的权限不动）。
/// 供 storage 清理前兜底无损抢救独立目录中的未合并记录。
pub(crate) fn merge_projects_checked(from_config: &Path, to_config: &Path) -> Result<()> {
    let from = from_config.join("projects");
    let to = to_config.join("projects");
    if from_config == to_config {
        return Ok(());
    }
    // 独立目录模式下 `projects/` 可能是指向 `~/.claude/projects` 的软链；切回共享模式时必须跳过软链及同一目录，
    // 避免每次启动对 `~/.claude/projects` 自己递归遍历数百个会话文件。
    if fs::symlink_metadata(&from).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Ok(());
    }
    if !from.is_dir() {
        return Ok(());
    }
    if let (Ok(cf), Ok(ct)) = (fs::canonicalize(&from), fs::canonicalize(&to))
        && cf == ct
    {
        return Ok(());
    }
    copy_missing_keep_existing(&from, &to)
}

fn merge_projects(from_config: &Path, to_config: &Path) {
    if let Err(error) = merge_projects_checked(from_config, to_config) {
        let _ = crate::host::diagnostic(
            "claude_local.merge_projects_failed",
            serde_json::json!({ "message": format!("{error:#}") }),
        );
    }
}

pub(crate) fn try_lock_operation() -> Result<std::sync::MutexGuard<'static, ()>> {
    OPERATION
        .try_lock()
        .map_err(|_| anyhow::anyhow!("另一项 Claude 本地服务操作正在进行"))
}

fn copy_missing_keep_existing(from: &Path, to: &Path) -> Result<()> {
    if !to.exists() {
        fs::create_dir_all(to)?;
    }
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_missing_keep_existing(&entry.path(), &target)?;
        } else if kind.is_file() && !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// 共享目录之前，会话记录在各自状态目录的 `claude-code/` 里：启动前把缺的文件补进共享目录。
/// 只复制共享目录里还没有的文件，不覆盖、不删除原文件；复制失败只记日志，不挡启动。
fn merge_legacy_full_code_dir(legacy: &Path, shared: &Path) {
    if legacy == shared || !legacy.is_dir() {
        return;
    }
    if let Err(error) = copy_missing(legacy, shared) {
        let _ = crate::host::diagnostic(
            "claude_local.merge_code_dir_failed",
            serde_json::json!({ "message": format!("{error:#}") }),
        );
    }
}

fn copy_missing(from: &Path, to: &Path) -> Result<()> {
    private_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_missing(&entry.path(), &target)?;
        } else if kind.is_file() && !target.exists() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

fn private_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    crate::fsutil::atomic_write_private(path, bytes)
}

// ── 真实 profile 的 1p/3p 切换 ─────────────────────────────────
// 完整功能模式沿用 PoC 做法：复用真实 Claude profile，需要把
// claude_desktop_config.json 的 deploymentMode 改为 1p 并把
// Claude-3p/configLibrary 挪开。改动记录到 <state>/real-profile-switch.json，
// 停止/切回 3p 时按记录恢复，保证幂等可回滚。
const SWITCH_STATE_FILE: &str = "real-profile-switch.json";
const CONFIG_LIBRARY_BACKUP: &str = "configLibrary.codex-plus-backup";
/// 第三方模式下本程序写进 `Claude-3p/configLibrary` 的那份配置：固定 id，`_meta.json` 带标记，
/// 还原时只删带标记的（用户自己的或别的工具写的 configLibrary 一律先挪开、事后放回）。
const GATEWAY_CONFIG_ID: &str = "00000000-0000-4000-8000-636c6175646d";
const GATEWAY_CONFIG_MARKER: &str = "claudeMomGateway";

fn model_window_tokens(upstream: &Upstream, model: &str) -> Option<u64> {
    if let Some(&window) = upstream.model_windows.get(model) {
        return (window > 0).then_some(window);
    }
    let lowered = model.to_ascii_lowercase();
    if let Some((_, &window)) = upstream
        .model_windows
        .iter()
        .find(|(key, _)| key.to_ascii_lowercase() == lowered)
    {
        return (window > 0).then_some(window);
    }
    let bare = |name: &str| name.rsplit('/').next().unwrap_or(name).to_ascii_lowercase();
    let target_bare = bare(model);
    if !target_bare.is_empty()
        && let Some((_, &window)) = upstream
            .model_windows
            .iter()
            .find(|(key, _)| bare(key) == target_bare)
    {
        return (window > 0).then_some(window);
    }
    (model == upstream.default_model.trim())
        .then_some(upstream.default_window)
        .flatten()
        .filter(|window| *window > 0)
}

fn inferred_behaves_as(model: &str) -> Option<&'static str> {
    let bare = model.rsplit('/').next().unwrap_or(model).trim().to_ascii_lowercase();
    if !model.contains('/')
        && (bare.starts_with("claude-opus-")
            || bare.starts_with("claude-sonnet-")
            || bare.starts_with("claude-haiku-")
            || bare.starts_with("claude-fable-")
            || bare.starts_with("claude-mythos-")
            || bare.starts_with("claude-3-"))
    {
        return None;
    }
    if bare.contains("opus-4-8") || bare.contains("opus-4.8") {
        Some("claude-opus-4-8")
    } else if bare.contains("opus-4-7") || bare.contains("opus-4.7") {
        Some("claude-opus-4-7")
    } else if bare.contains("opus") || bare.contains("fable") || bare.contains("mythos") {
        Some("claude-opus-4-6")
    } else if bare.contains("haiku") {
        Some("claude-haiku-4-5")
    } else {
        Some("claude-sonnet-4-6")
    }
}

/// Claude 第三方模式的推理配置：推理走本地服务（它按上游 Key 校验，带上两种认证头、
/// 换算模型名、去掉 diagnostics 再转给上游），模型列表照上游的来，带显示名、1M 窗口与行为映射。
fn gateway_config_entry(port: u16, upstream: &Upstream, cowork: bool, builtin_browser: bool) -> Value {
    let mut names: Vec<&str> = Vec::new();
    for model in std::iter::once(&upstream.default_model).chain(upstream.models.iter()) {
        let model = model.trim();
        if !model.is_empty() && !names.contains(&model) {
            names.push(model);
        }
    }
    let models: Vec<Value> = names
        .into_iter()
        .map(|model| {
            let label = upstream
                .model_names
                .get(model)
                .and_then(|value| value["name"].as_str())
                .map(str::trim)
                .filter(|label| !label.is_empty() && *label != model);
            let supports_1m = model_window_tokens(upstream, model).is_some_and(|w| w >= 1_000_000);
            let behaves_as = inferred_behaves_as(model);
            if label.is_none() && !supports_1m && behaves_as.is_none() {
                return json!(model);
            }
            let mut obj = serde_json::Map::new();
            obj.insert("name".into(), json!(model));
            if let Some(label) = label {
                obj.insert("labelOverride".into(), json!(label));
            }
            if supports_1m {
                obj.insert("supports1m".into(), json!(true));
            }
            if let Some(behaves_as) = behaves_as {
                obj.insert("behavesAs".into(), json!(behaves_as));
            }
            Value::Object(obj)
        })
        .collect();
    let mut entry = json!({
        "inferenceProvider": "gateway",
        "inferenceGatewayBaseUrl": format!("http://127.0.0.1:{port}"),
        "inferenceGatewayApiKey": upstream.token,
        "inferenceGatewayAuthScheme": "bearer",
        "inferenceModels": models,
        "modelDiscoveryEnabled": false,
        "disableDeploymentModeChooser": true,
        "builtinBrowserEnabled": true,
        "desktopHome": if cowork { "standard" } else { "simple" },
    });
    if !builtin_browser {
        entry["builtinBrowserEnabled"] = json!(false);
    }
    entry
}

fn is_managed_gateway_library(library: &Path) -> bool {
    fs::read(library.join("_meta.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|meta| meta[GATEWAY_CONFIG_MARKER].as_bool() == Some(true))
}

/// 写本程序的第三方模式配置。调用前 `apply_real_profile(.., "3p")` 已把原有的 configLibrary 挪开。
/// 先写配置、最后写带标记的 `_meta.json`：中途失败时目录里没有 meta，Claude 不会用它；
/// 这次新建的目录失败时直接删掉，不留来历不明的空目录。
fn write_gateway_library(sets: &[ProfileSet], entry: &Value) -> Result<()> {
    let meta = serde_json::to_vec_pretty(&json!({
        "appliedId": GATEWAY_CONFIG_ID,
        "entries": [{ "id": GATEWAY_CONFIG_ID, "name": "ClaudeMom" }],
        GATEWAY_CONFIG_MARKER: true,
    }))?;
    let entry = serde_json::to_vec_pretty(entry)?;
    for (index, set) in sets.iter().enumerate() {
        // 主集合必写；其余集合（Windows 的 MSIX 虚拟化目录）只在 Claude 已经建过时写。
        if index > 0 && !set.three_p.is_dir() {
            continue;
        }
        let library = set.three_p.join("configLibrary");
        if library.exists() && !is_managed_gateway_library(&library) {
            bail!("{} 里还有别的配置，没能挪开，请先退出 Claude 再试", library.display());
        }
        let created = !library.exists();
        let write = || -> Result<()> {
            private_dir(&library)?;
            write_private(&library.join(format!("{GATEWAY_CONFIG_ID}.json")), &entry)?;
            write_private(&library.join("_meta.json"), &meta)?;
            Ok(())
        };
        if let Err(error) = write() {
            if created {
                let _ = fs::remove_dir_all(&library);
            }
            return Err(error.context(format!("无法写入 {}", library.display())));
        }
    }
    Ok(())
}

fn remove_gateway_libraries(sets: &[ProfileSet]) -> Result<()> {
    for set in sets {
        let library = set.three_p.join("configLibrary");
        if is_managed_gateway_library(&library) {
            fs::remove_dir_all(&library)
                .with_context(|| format!("无法清理 {}", library.display()))?;
        }
    }
    Ok(())
}

/// 1p + Cowork 时临时写入的 VM 出网配置：固定 id，带独立标记，只删自己写的。
const EGRESS_CONFIG_ID: &str = "00000000-0000-4000-8000-636c61756465";
const EGRESS_MANAGED_MARKER: &str = "claudeLocalManaged";

/// Claude Desktop 的一组 profile 目录：data 放 1p 的 userData（claude_desktop_config.json、Cache、claude-code-sessions），
/// mode 是写 deploymentMode 的 Claude 目录，three_p 是 3p 模式的 userData。macOS 上 data 与 mode 相同。
struct ProfileSet {
    data: PathBuf,
    mode: PathBuf,
    three_p: PathBuf,
}

fn profile_sets() -> Vec<ProfileSet> {
    #[cfg(target_os = "windows")]
    {
        let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        return profile_sets_for(true, &home_dir(), roaming.as_deref(), local.as_deref());
    }
    #[cfg(not(target_os = "windows"))]
    profile_sets_for(false, &home_dir(), None, None)
}

/// 纯计算部分：目录由调用方注入，可在 mac 上测 Windows 布局。
///
/// Windows 下第一组是 classic 安装（data 在 `%APPDATA%`，mode/3p 在 `%LOCALAPPDATA%`）；
/// 之后 `%LOCALAPPDATA%\Packages` 里每个 `Claude_*` / `AnthropicPBC.Claude_*` 包
/// （大小写不敏感、排序后）各一组 MSIX 虚拟化目录。APPDATA/LOCALAPPDATA 缺失时
/// 回退 `home\AppData\Roaming|Local`。返回的第一组是主集合。
fn profile_sets_for(
    windows: bool,
    home: &Path,
    roaming: Option<&Path>,
    local: Option<&Path>,
) -> Vec<ProfileSet> {
    if !windows {
        let support = home.join("Library/Application Support");
        return vec![ProfileSet {
            data: support.join("Claude"),
            mode: support.join("Claude"),
            three_p: support.join("Claude-3p"),
        }];
    }
    let roaming = roaming
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
    let local = local
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join("AppData").join("Local"));
    let mut sets = vec![ProfileSet {
        data: roaming.join("Claude"),
        mode: local.join("Claude"),
        three_p: local.join("Claude-3p"),
    }];
    let mut packages: Vec<PathBuf> = fs::read_dir(local.join("Packages"))
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            ["Claude_", "AnthropicPBC.Claude_"].iter().any(|prefix| {
                name.get(..prefix.len())
                    .is_some_and(|value| value.eq_ignore_ascii_case(prefix))
            }) && entry.path().is_dir()
        })
        .map(|entry| entry.path())
        .collect();
    // read_dir 顺序不稳定，排序后结果可复现。
    packages.sort();
    for package in packages {
        let cache = package.join("LocalCache");
        sets.push(ProfileSet {
            data: cache.join("Roaming").join("Claude"),
            mode: cache.join("Local").join("Claude"),
            three_p: cache.join("Local").join("Claude-3p"),
        });
    }
    sets
}

/// 各组的 deploymentMode 配置：按 data、mode、three_p 的顺序取，去重。
fn desktop_config_paths(sets: &[ProfileSet]) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = Vec::new();
    for set in sets {
        for dir in [&set.data, &set.mode, &set.three_p] {
            let path = dir.join("claude_desktop_config.json");
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    paths
}

fn switch_state_path(root: &Path) -> PathBuf {
    root.join(SWITCH_STATE_FILE)
}

fn is_managed_egress_config_library(library: &Path) -> bool {
    let Ok(bytes) = fs::read(library.join("_meta.json")) else {
        return false;
    };
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .is_some_and(|meta| meta[EGRESS_MANAGED_MARKER].as_bool() == Some(true))
}

/// Cowork 虚拟机不继承 Claude 的 `--proxy-server`：Windows 的 CoworkVMService 以 LocalSystem 运行，
/// macOS 的虚拟机用系统代理设置，请求带着本地账号的令牌直连官方，报 401 Invalid bearer token。启动前
/// 在 Claude-3p/configLibrary 写入只含 `egressProxyUrl` 的临时配置，让 Claude
/// 把本地代理传给 VM。已有用户 configLibrary 时不覆盖，交给正常 1p 切换流程处理。
fn apply_egress_proxy_config(sets: &[ProfileSet], port: u16) -> Result<()> {
    let meta = serde_json::to_vec_pretty(&json!({
        "appliedId": EGRESS_CONFIG_ID,
        "entries": [{ "id": EGRESS_CONFIG_ID, "name": "ClaudeLocal" }],
        EGRESS_MANAGED_MARKER: true,
    }))?;
    let entry = serde_json::to_vec_pretty(&json!({
        "egressProxyUrl": format!("http://127.0.0.1:{port}"),
    }))?;
    for (idx, set) in sets.iter().enumerate() {
        // 主集合必写；其余集合在父目录已存在时写入（覆盖 classic + MSIX 虚拟化路径）。
        if idx > 0 && !set.three_p.exists() && !set.three_p.parent().is_some_and(Path::exists) {
            continue;
        }
        let library = set.three_p.join("configLibrary");
        if library.exists() && !is_managed_egress_config_library(&library) {
            crate::host::diagnostic(
                "claude_local.egress_config_library_present",
                json!({ "path": library }),
            );
            continue;
        }
        let created = !library.exists();
        let result = (|| -> Result<()> {
            fs::create_dir_all(&library)
                .with_context(|| format!("无法创建 {}", library.display()))?;
            // 先写配置，最后写带标记的 meta：meta 是「写完了」的标志。
            crate::fsutil::atomic_write(&library.join(format!("{EGRESS_CONFIG_ID}.json")), &entry)?;
            crate::fsutil::atomic_write(&library.join("_meta.json"), &meta)?;
            Ok(())
        })();
        if result.is_err() && created {
            let _ = fs::remove_dir_all(&library);
        }
        result?;
    }
    Ok(())
}

fn remove_managed_egress_config_libraries(sets: &[ProfileSet]) -> Result<()> {
    for set in sets {
        let library = set.three_p.join("configLibrary");
        if is_managed_egress_config_library(&library) {
            fs::remove_dir_all(&library)
                .with_context(|| format!("无法清理临时 {}", library.display()))?;
            let _ = fs::remove_dir(&set.three_p);
        }
    }
    Ok(())
}

/// 同步 Quick Write（sableOtter）桌面偏好 `preferences.sableOtterEnabled`。
/// 录制版前端设置页可能尚未暴露该开关，启动 1p 模式前按 ClaudeMom 的配置同步写入；
/// 关闭时仅在原值为 `true` 时改回 `false`，不无故新建或改写用户配置。
fn sync_quick_write_preference(sets: &[ProfileSet], enabled: bool) -> Result<()> {
    for (idx, set) in sets.iter().enumerate() {
        let config_path = set.data.join("claude_desktop_config.json");
        if fs::symlink_metadata(&config_path).is_ok_and(|m| m.file_type().is_symlink()) {
            bail!("Claude 配置不能是符号链接: {}", config_path.display());
        }
        if !enabled {
            let Ok(bytes) = fs::read(&config_path) else {
                continue;
            };
            let mut config: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?;
            let Some(prefs) = config.get_mut("preferences").and_then(Value::as_object_mut) else {
                continue;
            };
            if prefs.get("sableOtterEnabled").and_then(Value::as_bool) == Some(true) {
                prefs.insert("sableOtterEnabled".into(), Value::Bool(false));
                crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
            }
            continue;
        }
        if idx > 0 && !config_path.exists() && !set.data.exists() {
            continue;
        }
        let mut config = match fs::read(&config_path) {
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
                .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(error) => return Err(error.into()),
        };
        let obj = config
            .as_object_mut()
            .context("Claude 配置必须是 JSON 对象")?;
        if !obj.get("preferences").is_some_and(Value::is_object) {
            if obj.get("preferences").is_some_and(|value| !value.is_null()) {
                continue;
            }
            obj.insert("preferences".into(), json!({}));
        }
        let prefs = obj
            .get_mut("preferences")
            .and_then(Value::as_object_mut)
            .context("preferences 必须是 JSON 对象")?;
        if prefs.get("sableOtterEnabled").and_then(Value::as_bool) != Some(true) {
            prefs.insert("sableOtterEnabled".into(), Value::Bool(true));
            if let Some(parent) = config_path.parent() {
                fs::create_dir_all(parent)
                    .with_context(|| format!("无法创建 {}", parent.display()))?;
            }
            crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
        }
    }
    Ok(())
}

/// 处理「上次切换留下、状态文件却已经丢了」的 `configLibrary` 备份。
///
/// 正常流程里备份由 `restore_real_profile` 按状态文件还原。状态文件丢了（崩溃、
/// 中途被删）就会卡在这里：备份一直在，`apply_real_profile_one_p` 每次启动都拒绝。
/// 于是按现场情况收尾：目标不在就把备份放回去；目标还在（Claude 自己重建过）
/// 就保留目标，把备份归档到 state 的 `backups/` 里，谁也不丢。
fn recover_orphan_config_library(sets: &[ProfileSet], root: &Path) -> Result<Option<String>> {
    // 状态文件还认这份备份：属于正常切换流程，交给 restore_real_profile。
    // 新旧两种格式都认：新格式逐个列在 configLibraryBackups，旧格式是单条
    // configLibraryMoved + configLibraryBackup。
    let tracked = |backup: &Path| {
        let backup = backup.to_string_lossy().into_owned();
        let Some(state) = fs::read(switch_state_path(root))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            return false;
        };
        if let Some(list) = state["configLibraryBackups"].as_array() {
            return list
                .iter()
                .any(|entry| entry["backup"].as_str() == Some(backup.as_str()));
        }
        state["configLibraryMoved"].as_bool() == Some(true)
            && state["configLibraryBackup"].as_str() == Some(backup.as_str())
    };
    let mut notes = Vec::new();
    for set in sets {
        let target = set.three_p.join("configLibrary");
        let backup = target.with_file_name(CONFIG_LIBRARY_BACKUP);
        if !backup.exists() || tracked(&backup) {
            continue;
        }
        if is_managed_egress_config_library(&target) || is_managed_gateway_library(&target) {
            fs::remove_dir_all(&target)
                .with_context(|| format!("无法清理临时 {}", target.display()))?;
        }
        if !target.exists() {
            fs::rename(&backup, &target)
                .with_context(|| format!("无法恢复 {}", target.display()))?;
            notes.push(format!(
                "已恢复上次遗留的 configLibrary 备份：{}",
                target.display()
            ));
            continue;
        }
        let archive = root.join("backups");
        private_dir(&archive)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or_default();
        let mut archived = archive.join(format!("configLibrary-orphan-{stamp}"));
        for index in 1.. {
            if !archived.exists() {
                break;
            }
            archived = archive.join(format!("configLibrary-orphan-{stamp}-{index}"));
        }
        fs::rename(&backup, &archived)
            .with_context(|| format!("无法归档遗留的 {}", backup.display()))?;
        notes.push(format!(
            "已把上次遗留的 configLibrary 备份归档到 {}",
            archived.display()
        ));
    }
    Ok((!notes.is_empty()).then(|| notes.join("\n")))
}

fn apply_real_profile_one_p(sets: &[ProfileSet], root: &Path) -> Result<()> {
    apply_real_profile(sets, root, "1p")
}

/// 把真实 Claude profile 切到 `mode`（完整功能模式用 `1p`，第三方模式用 `3p`）：
/// 改 deploymentMode、把原有的 configLibrary 挪开，原样记进状态文件，`restore_real_profile` 按它还原。
/// 已经切到同一模式时什么都不做；切的是另一种模式就先还原再切。
fn apply_real_profile(sets: &[ProfileSet], root: &Path, mode: &str) -> Result<()> {
    recover_orphan_config_library(sets, root)?;
    let state_path = switch_state_path(root);
    if state_path.exists() {
        let state: Value = serde_json::from_slice(&fs::read(&state_path)?)?;
        ensure!(
            state["applied"].as_bool() == Some(true),
            "Claude 本地模式切换状态文件不一致，请检查 {SWITCH_STATE_FILE}"
        );
        if state["complete"].as_bool() == Some(false) {
            restore_real_profile(sets, root).context("恢复未完成的 Claude profile 切换")?;
        } else {
            // 旧版状态文件没有 mode 字段，都是完整功能模式（1p）。
            if state["mode"].as_str().unwrap_or("1p") == mode {
                return Ok(());
            }
            restore_real_profile(sets, root)?;
        }
    }
    private_dir(root)?;
    let mut original = serde_json::Map::new();
    for config_path in desktop_config_paths(sets) {
        let key = config_path.to_string_lossy().into_owned();
        if fs::symlink_metadata(&config_path).is_ok_and(|m| m.file_type().is_symlink()) {
            bail!("Claude 配置不能是符号链接: {}", config_path.display());
        }
        match fs::read(&config_path) {
            Ok(bytes) => {
                let config: Value = serde_json::from_slice(&bytes)
                    .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?;
                let obj = config
                    .as_object()
                    .context("Claude 配置必须是 JSON 对象")?;
                original.insert(
                    key,
                    obj.get("deploymentMode").cloned().unwrap_or(Value::Null),
                );
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                original.insert(key, Value::Null);
            }
            Err(error) => return Err(error.into()),
        }
    }
    // 每组 profile 各自的 configLibrary 都要挪开（Windows 可能 classic + MSIX 多组）。
    let mut libraries = Vec::new();
    for set in sets {
        let library = set.three_p.join("configLibrary");
        let backup = library.with_file_name(CONFIG_LIBRARY_BACKUP);
        if backup.exists() {
            bail!(
                "Claude-3p 已存在未恢复的 configLibrary 备份，请先处理 {}",
                backup.display()
            );
        }
        if library.exists() {
            libraries.push((library, backup));
        }
    }
    let moved: Vec<Value> = libraries
        .iter()
        .map(|(library, backup)| {
            json!({
                "target": library.to_string_lossy(),
                "backup": backup.to_string_lossy(),
            })
        })
        .collect();
    let prepared_state = json!({
        "applied": true,
        "complete": false,
        "mode": mode,
        "deploymentMode": Value::Object(original),
        "configLibraryBackups": Value::Array(moved),
    });
    // 先写恢复日志，再进行任何配置或目录变更。进程崩溃时下次启动可以继续回滚。
    crate::fsutil::atomic_write(&state_path, &serde_json::to_vec_pretty(&prepared_state)?)?;

    let apply_result = (|| -> Result<()> {
        for config_path in desktop_config_paths(sets) {
            let bytes = match fs::read(&config_path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            let mut config: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("{} 不是有效 JSON", config_path.display()))?;
            let obj = config
                .as_object_mut()
                .context("Claude 配置必须是 JSON 对象")?;
            if obj.get("deploymentMode").and_then(Value::as_str) != Some(mode) {
                obj.insert("deploymentMode".into(), json!(mode));
                crate::fsutil::atomic_write(
                    &config_path,
                    &serde_json::to_vec_pretty(&config)?,
                )?;
            }
        }
        for (library, backup) in &libraries {
            fs::rename(library, backup)
                .with_context(|| format!("无法挪开 {}", library.display()))?;
        }
        Ok(())
    })();
    if let Err(error) = apply_result {
        let rollback = restore_real_profile(sets, root);
        return match rollback {
            Ok(()) => Err(error.context("Claude profile 切换失败，已回滚")),
            Err(rollback_error) => Err(anyhow::anyhow!(
                "Claude profile 切换失败，回滚也失败：{error:#}; {rollback_error:#}"
            )),
        };
    }
    let mut complete_state = prepared_state;
    complete_state["complete"] = json!(true);
    crate::fsutil::atomic_write(&state_path, &serde_json::to_vec_pretty(&complete_state)?)?;
    Ok(())
}

fn restore_config_library_backup(backup: &Path, target: &Path, root: &Path) -> Result<()> {
    if !backup.exists() {
        return Ok(());
    }
    if target.exists() {
        if is_managed_egress_config_library(target) || is_managed_gateway_library(target) {
            fs::remove_dir_all(target)
                .with_context(|| format!("无法清理临时 {}", target.display()))?;
        } else {
            let archive = root.join("backups");
            private_dir(&archive)?;
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_millis())
                .unwrap_or_default();
            let mut archived = archive.join(format!("configLibrary-conflict-{stamp}"));
            for index in 1.. {
                if !archived.exists() {
                    break;
                }
                archived = archive.join(format!("configLibrary-conflict-{stamp}-{index}"));
            }
            fs::rename(target, &archived)
                .with_context(|| format!("无法归档冲突的 {}", target.display()))?;
        }
    }
    fs::rename(backup, target).with_context(|| format!("无法恢复 {}", target.display()))?;
    Ok(())
}

fn restore_real_profile(sets: &[ProfileSet], root: &Path) -> Result<()> {
    remove_managed_egress_config_libraries(sets)?;
    // 本程序写的第三方模式配置先删掉，原来的 configLibrary 才能放回原处。
    remove_gateway_libraries(sets)?;
    // 状态文件丢了也得先把遗留备份收尾，否则切回 3p 之后它还会一直卡着下次启动。
    recover_orphan_config_library(sets, root)?;
    let state_path = switch_state_path(root);
    if !state_path.exists() {
        return Ok(());
    }
    let state: Value = serde_json::from_slice(&fs::read(&state_path)?)?;
    if let Some(map) = state["deploymentMode"].as_object() {
        for (path, original) in map {
            let config_path = PathBuf::from(path);
            if !config_path.exists() {
                continue;
            }
            if fs::symlink_metadata(&config_path).is_ok_and(|m| m.file_type().is_symlink()) {
                bail!("Claude 配置不能是符号链接: {}", config_path.display());
            }
            let mut config: Value = serde_json::from_slice(&fs::read(&config_path)?)?;
            let obj = match config.as_object_mut() {
                Some(obj) => obj,
                None => continue,
            };
            match original {
                Value::Null => {
                    obj.remove("deploymentMode");
                }
                value => {
                    obj.insert("deploymentMode".into(), value.clone());
                }
            }
            crate::fsutil::atomic_write(&config_path, &serde_json::to_vec_pretty(&config)?)?;
        }
    }
    if let Some(list) = state["configLibraryBackups"].as_array() {
        for entry in list {
            let backup_str = entry["backup"].as_str().unwrap_or_default();
            let target_str = entry["target"].as_str().unwrap_or_default();
            if backup_str.is_empty() || target_str.is_empty() {
                continue;
            }
            restore_config_library_backup(Path::new(backup_str), Path::new(target_str), root)?;
        }
    } else if state["configLibraryMoved"].as_bool() == Some(true) {
        // 旧格式（只记了主集合的一份备份）也要能读回。
        let backup_str = state["configLibraryBackup"].as_str().unwrap_or("");
        if let Some(target) = sets.first().map(|set| set.three_p.join("configLibrary"))
            && !backup_str.is_empty()
        {
            restore_config_library_backup(Path::new(backup_str), &target, root)?;
        }
    }
    fs::remove_file(&state_path).ok();
    Ok(())
}

// 完整功能模式的 PoC 数据路径：仅支持显式 dev 覆盖 CLAUDE_LOCAL_RECORDED_DIR
// （指向含 .cache/ + mock/bootstrap.json 的录制目录）。正式环境不做祖先搜索，
// 数据来自安装到 state 的 mock 模板 + 在线 SPA 写穿缓存。
fn recorded_data_dir() -> Option<PathBuf> {
    let valid = |dir: &Path| {
        dir.join(".cache").is_dir() && dir.join("mock").join("bootstrap.json").is_file()
    };
    let dir = std::env::var("CLAUDE_LOCAL_RECORDED_DIR")
        .ok()
        .map(PathBuf::from)?;
    valid(&dir).then_some(dir)
}

const ASSETS_STAMP_FILE: &str = ".assets-stamp";

fn assets_stamp_matches(root: &Path) -> bool {
    if fs::read_to_string(root.join(ASSETS_STAMP_FILE)).ok().as_deref() != Some(assets_digest()) {
        return false;
    }
    if !TEMPLATE_ASSETS.is_empty() && !root.join("mock/.codex-plus-template").is_file() {
        return false;
    }
    all_assets().all(|(name, contents)| {
        fs::metadata(root.join(name))
            .ok()
            .is_some_and(|meta| meta.is_file() && meta.len() == contents.len() as u64)
    })
}

fn install_assets(root: &Path) -> Result<()> {
    private_dir(root)?;
    if assets_stamp_matches(root) {
        return Ok(());
    }
    for (name, contents) in all_assets() {
        let path = root.join(name);
        if fs::read(&path).is_ok_and(|existing| existing == *contents) {
            continue;
        }
        if let Some(parent) = path.parent() {
            private_dir(parent)?;
        }
        write_private(&path, contents)?;
    }
    // 信任标记：代理据此确认旁边的 mock/ 是我们安装的内嵌模板（而非来路不明的数据）。
    if !TEMPLATE_ASSETS.is_empty() {
        write_private(
            &root.join("mock/.codex-plus-template"),
            b"codex-plus mock template\n",
        )?;
    }
    // 清掉不再内嵌的旧东西：旧版的平铺模板（mock/bootstrap.json 等）和已经下架的录制版本。
    let embedded: std::collections::HashSet<String> = template_versions().into_iter().map(|v| v.build).collect();
    if let Ok(entries) = fs::read_dir(root.join("mock")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || embedded.contains(&name) {
                continue;
            }
            let path = entry.path();
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
    }
    // 内置扩展目录只放随程序打包的那几个：下架的、多出来的文件一并清掉。
    let builtin_dir = root.join(crate::extensions::BUILTIN_DIR);
    let shipped: std::collections::HashSet<PathBuf> =
        crate::extensions::BUILTIN.iter().map(|(name, _)| root.join(name)).collect();
    remove_unlisted(&builtin_dir, &shipped);
    write_private(&root.join(ASSETS_STAMP_FILE), assets_digest().as_bytes())?;
    Ok(())
}

/// 删掉 `dir` 下不在 `keep` 里的文件，以及删空了的文件夹。
fn remove_unlisted(dir: &Path, keep: &std::collections::HashSet<PathBuf>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            remove_unlisted(&path, keep);
            let _ = fs::remove_dir(&path);
        } else if !keep.contains(&path) {
            let _ = fs::remove_file(&path);
        }
    }
}

// 这些探测命令只输出短状态；后台线程边读边排空 stdout 管道（防输出 >64KB 写满内核缓冲区死锁），
// 并设置等待上限，避免系统工具卡住管理器。
fn probe(command: &mut Command, timeout: Duration) -> Result<(bool, Vec<u8>)> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("无法运行 Claude 本地服务检查")?;
    let reader = child.stdout.take().map(|mut stdout| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stdout.by_ref().take(64 * 1024).read_to_end(&mut bytes);
            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
            bytes
        })
    });
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            let bytes = reader
                .and_then(|handle| handle.join().ok())
                .unwrap_or_default();
            return Ok((status.success(), bytes));
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            drop(reader);
            bail!("Claude 本地服务检查超时");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn checked(command: &mut Command, timeout: Duration, message: &str) -> Result<()> {
    ensure!(probe(command, timeout)?.0, "{message}");
    Ok(())
}

/// 统一建 Command：Windows 上不为控制台程序（node、openssl 等）弹黑色终端窗口。
fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::CREATE_NO_WINDOW);
    }
    command
}

type NodeEnvKey = (
    Option<std::ffi::OsString>,
    Option<std::ffi::OsString>,
    Option<std::ffi::OsString>,
);
static NODE_RUNTIME_CACHE: Mutex<Option<(NodeEnvKey, PathBuf, Option<std::time::SystemTime>)>> = Mutex::new(None);

fn node_env_key() -> NodeEnvKey {
    (
        std::env::var_os("CLAUDE_LOCAL_NODE"),
        std::env::var_os("CODEX_PLUS_NODE"),
        std::env::var_os("PATH"),
    )
}

/// 由探测输出决定最终的 Node 路径：Windows 上 nvm-windows / scoop 等 PATH 里的 `node.exe`
/// 是转发器，会再起一个真实 node 子进程导致 `child.id()` 与 `ready.json` 的 `pid` 不一致。
/// 探测输出的 `process.execPath` 是合法 UTF-8、绝对路径且文件存在时改用它，否则退回原候选。
#[cfg(any(windows, test))]
fn resolve_probed_node(candidate: PathBuf, stdout: &[u8]) -> PathBuf {
    let Ok(text) = std::str::from_utf8(stdout) else {
        return candidate;
    };
    let trimmed = text.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return candidate;
    }
    let resolved = PathBuf::from(trimmed);
    if resolved.is_absolute() && resolved.is_file() {
        resolved
    } else {
        candidate
    }
}

/// 第一个能跑本地服务的 Node（要有全局 `fetch` 和 `WebSocket`，即 Node 22+）。
/// 逐个检查：系统里装的 Node 太旧时，退回下一个候选，而不是直接报「找不到 Node」。
/// 探测结果按进程级环境变量 + 路径 + mtime 缓存，避免每次启动/恢复都冷起一次 node 子进程。
/// Windows 上把转发器解析为 `process.execPath`，macOS / Linux 保持原候选不变。
fn node_runtime() -> Option<PathBuf> {
    let env_key = node_env_key();
    {
        let cache = NODE_RUNTIME_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_env, cached_path, cached_mtime)) = cache.as_ref()
            && *cached_env == env_key
            && let Ok(meta) = fs::metadata(cached_path)
            && meta.is_file()
            && meta.modified().ok() == *cached_mtime
        {
            return Some(cached_path.clone());
        }
    }
    let found = crate::node::node_candidates().into_iter().find_map(|node| {
        let (success, stdout) = probe(
            hidden_command(&node).args([
                "-e",
                "if(typeof fetch==='function'&&typeof WebSocket==='function'){process.stdout.write(process.execPath)}else{process.exitCode=1}",
            ]),
            PROBE_TIMEOUT,
        )
        .ok()?;
        if !success {
            return None;
        }
        #[cfg(windows)]
        let node = resolve_probed_node(node, &stdout);
        #[cfg(not(windows))]
        let _ = stdout;
        Some(node)
    });
    if let Some(ref path) = found {
        let mtime = fs::metadata(path).ok().and_then(|m| m.modified().ok());
        let mut cache = NODE_RUNTIME_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *cache = Some((env_key, path.clone(), mtime));
    }
    found
}

/// `--proxy-server` 完整标志：整词匹配，5351 不会误伤 53514。
fn proxy_flag(port: u16) -> String {
    format!("--proxy-server=http://127.0.0.1:{port}")
}

/// 第三方模式启动 Claude 时带的标记：那时 Claude 不经代理，靠它认出是本程序启动的。
/// Chromium 不认识的开关会忽略。
fn gateway_flag(port: u16) -> String {
    format!("--claude-mom-gateway=http://127.0.0.1:{port}")
}

fn launched_by_us(token: &str, port: u16) -> bool {
    token == proxy_flag(port) || token == gateway_flag(port)
}

/// 进程是否已经由本程序或同源宿主（ClaudeMom / Codex++）接管启动。
fn is_managed_desktop_token(token: &str) -> bool {
    token.starts_with("--proxy-server=http://127.0.0.1:")
        || token.starts_with("--claude-mom-gateway=http://127.0.0.1:")
}

/// 进程列表里是否已经有任一经本地代理接管的 Claude Desktop 实例。
fn has_managed_desktop(listing: &str) -> bool {
    listing
        .lines()
        .any(|line| line.split_whitespace().any(is_managed_desktop_token))
}

/// 从 `desktop_process_listing()` 中挑出未带本机代理参数的 Claude Desktop 主进程 PID：
/// 过滤掉 Electron 子进程（`--type=renderer/gpu-process/utility/...`）和已接管实例。
fn unmanaged_desktop_pids(listing: &str) -> Vec<u32> {
    listing
        .lines()
        .filter_map(|line| {
            let (pid, command) = line.trim().split_once(' ')?;
            let tokens: Vec<&str> = command.split_whitespace().collect();
            if tokens.iter().any(|token| token.starts_with("--type=")) {
                return None;
            }
            if tokens.iter().any(|token| is_managed_desktop_token(token)) {
                return None;
            }
            pid.trim().parse().ok()
        })
        .collect()
}

/// 仅发优雅退出信号给指定主进程（绝不强制 SIGKILL，避免误杀未保存对话），返回是否在超时内全部退出。
fn gracefully_close_desktop_pids(pids: &[u32], timeout: Duration) -> Result<bool> {
    if pids.is_empty() {
        return Ok(true);
    }
    #[cfg(target_os = "macos")]
    {
        for pid in pids {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    #[cfg(windows)]
    {
        for pid in pids {
            crate::winproc::request_process_close(*pid);
        }
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if claude_processes()?.is_empty() {
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Ok(claude_processes()?.is_empty())
}

pub(crate) fn is_claude_running() -> bool {
    claude_processes().is_ok_and(|pids| !pids.is_empty())
}

/// 进程列表里有没有本程序在这个端口上启动的 Claude（`--proxy-server` 或第三方模式的标记）：
/// 逐行、按空白切分，整词等于完整标志才算。
fn processes_use_proxy(processes: &str, port: u16) -> bool {
    processes
        .lines()
        .any(|line| line.split_whitespace().any(|token| launched_by_us(token, port)))
}

/// 从 `pgrep -fl`（行首是 pid）里挑出挂在指定代理端口上的进程 pid。
fn claude_pids_on_proxy(listing: &str, port: u16) -> Vec<u32> {
    listing
        .lines()
        .filter_map(|line| {
            let (pid, command) = line.trim().split_once(' ')?;
            if command.split_whitespace().any(|token| launched_by_us(token, port)) {
                pid.trim().parse().ok()
            } else {
                None
            }
        })
        .collect()
}

/// 关掉「经本机代理启动」的 Claude：`--proxy-server=http://127.0.0.1:<port>` 是它独有的标记，
/// 按端口整词匹配就不会误伤用户自己开的 Claude。返回是否真的动过进程。
fn quit_claude_with_proxy(port: u16) -> Result<bool> {
    if !platform_supported() {
        return Ok(false);
    }
    let pids = claude_pids_on_proxy(&claude_processes()?, port);
    if pids.is_empty() {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    {
        for pid in &pids {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
    #[cfg(windows)]
    {
        for pid in &pids {
            crate::winproc::request_process_close(*pid);
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && pids.iter().any(|pid| process_alive(*pid)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    #[cfg(target_os = "macos")]
    for pid in pids.iter().filter(|pid| process_alive(**pid)) {
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    for pid in pids.iter().filter(|pid| process_alive(**pid)) {
        crate::winproc::close_process_tree(*pid, true);
    }
    Ok(true)
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        return matches!(
            crate::winproc::process_lifetime(pid),
            Ok(Some((_, exited))) if !exited
        );
    }
    #[cfg(not(windows))]
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// 该进程是不是 Claude Desktop（而不是 Claude Code CLI 的 claude.exe）：
/// 路径读不到算，WindowsApps 包路径算，旁边有 `resources\app.asar` 的算；
/// 其余（`~/.local/bin/claude.exe`、`claude-code\<ver>\claude.exe` 这类 CLI）不算。
#[cfg(any(windows, test))]
fn is_desktop_claude_image(exe_file: &str, path: Option<&Path>) -> bool {
    if !exe_file.eq_ignore_ascii_case("Claude.exe") {
        return false;
    }
    let Some(path) = path else {
        return true;
    };
    let text = path.to_string_lossy().replace('/', "\\").to_lowercase();
    if text.contains(r"\windowsapps\") {
        return true;
    }
    path.parent()
        .is_some_and(|dir| dir.join("resources").join("app.asar").is_file())
}

/// 进程是不是当前用户自己的：同一台电脑上别的用户（Windows 的另一个会话、macOS 的快速切换用户）
/// 开着的 Claude 不算，否则这边会一直显示「Claude 正在运行」、启动按钮变灰（issue #2）。
/// 任一边查不到时按「是」：宁可多拦一次，也不在 Claude 其实开着时再启动一个。
#[cfg_attr(not(windows), allow(dead_code))]
fn in_own_session(own: Option<u32>, process: Option<u32>) -> bool {
    match (own, process) {
        (Some(own), Some(process)) => own == process,
        _ => true,
    }
}

fn claude_processes() -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        // 只看当前用户的进程（pgrep 默认匹配所有用户）。
        // SAFETY: getuid 无参数、不会失败。
        let uid = unsafe { libc::getuid() }.to_string();
        let (success, bytes) = probe(
            Command::new("/usr/bin/pgrep").args(["-U", &uid, "-fl", "/Contents/MacOS/Claude( |$)"]),
            PROBE_TIMEOUT,
        )?;
        return Ok(if success {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            String::new()
        });
    }
    #[cfg(windows)]
    {
        // 与 pgrep -fl 同一形状：`{pid} {command_line}`，pids_on_proxy/use_proxy 原样可用。
        let mut listing = String::new();
        let own_session = crate::winproc::current_session_id();
        for info in crate::winproc::enumerate_processes() {
            if !is_desktop_claude_image(&info.exe_file, info.executable_path.as_deref()) {
                continue;
            }
            if !in_own_session(own_session, info.session_id) {
                continue;
            }
            let command_line = crate::winproc::process_command_line(info.process_id)
                .unwrap_or_default();
            listing.push_str(&format!("{} {}\n", info.process_id, command_line));
        }
        return Ok(listing);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Ok(String::new())
}

/// 当前用户的 Claude Desktop 进程清单，每行 `{pid} {命令行}`，含 Electron 子进程（`--type=`）
/// 和补丁副本这类同名进程，按命令行自行区分。给宿主的「自动接管」用：它要认出用户自己开的
/// 官方 Claude（没有 `--proxy-server=http://127.0.0.1:<port>`），退出后再经本地服务重开。
pub fn desktop_process_listing() -> Result<String> {
    claude_processes()
}

fn file_fingerprint(path: &Path) -> Option<(u64, u128)> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((meta.len(), modified))
}

#[cfg(target_os = "macos")]
fn version(source: &Path) -> String {
    if !source.is_dir() {
        return String::new();
    }
    static CACHE: OnceLock<Mutex<(PathBuf, Option<(u64, u128)>, String)>> = OnceLock::new();
    let plist_fp = file_fingerprint(&source.join("Contents/Info.plist"));
    let cache = CACHE.get_or_init(|| Mutex::new((PathBuf::new(), None, String::new())));
    let mut slot = cache.lock().unwrap_or_else(|error| error.into_inner());
    if slot.0 == source && slot.1 == plist_fp && !slot.2.is_empty() {
        return slot.2.clone();
    }
    let resolved = probe(
        Command::new("/usr/bin/defaults")
            .arg("read")
            .arg(source.join("Contents/Info"))
            .arg("CFBundleShortVersionString"),
        PROBE_TIMEOUT,
    )
    .ok()
    .filter(|(success, _)| *success)
    .map(|(_, bytes)| String::from_utf8_lossy(&bytes).trim().to_string())
    .unwrap_or_default();
    if !resolved.is_empty() {
        *slot = (source.to_path_buf(), plist_fp, resolved.clone());
    }
    resolved
}

/// Windows 版本号走 PowerShell 读 ProductVersion（冷启动慢），
/// 按 （路径， 修改时间） 缓存，避免每 3 秒一次的状态轮询反复起 PowerShell。
#[cfg(target_os = "windows")]
fn version(source: &Path) -> String {
    static CACHE: OnceLock<Mutex<(PathBuf, Option<std::time::SystemTime>, String)>> =
        OnceLock::new();
    let modified = fs::metadata(source).and_then(|meta| meta.modified()).ok();
    let cache = CACHE.get_or_init(|| Mutex::new((PathBuf::new(), None, String::new())));
    let mut slot = cache.lock().unwrap_or_else(|error| error.into_inner());
    if slot.0 == source && slot.1 == modified {
        return slot.2.clone();
    }
    let resolved = crate::desktop::app_version(
        source,
        "",
        Instant::now() + Duration::from_secs(12),
    )
    .unwrap_or_default();
    // 读失败（超时等）不缓存空值，下次轮询再试。
    if !resolved.is_empty() {
        *slot = (source.to_path_buf(), modified, resolved.clone());
    }
    resolved
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn version(_source: &Path) -> String {
    String::new()
}

fn ca_ready(root: &Path) -> bool {
    ["ca.pem", "ca.key", "server.crt", "server.key"]
        .iter()
        .all(|name| {
            fs::metadata(root.join("ca").join(name)).is_ok_and(|m| m.is_file() && m.len() > 0)
        })
}

/// CA 证书的 SHA-1 指纹（大写十六进制、无冒号）：certutil 按它定位信任条目。
#[cfg(any(windows, test))]
fn ca_thumbprint(pem: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(pem).ok()?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let start = text.find(begin)? + begin.len();
    let stop = text[start..].find(end)? + start;
    let encoded: String = text[start..stop]
        .chars()
        .filter(|ch| !ch.is_ascii_whitespace())
        .collect();
    use base64::Engine;
    let der = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
    let digest = <sha1::Sha1 as sha1::Digest>::digest(&der);
    Some(digest.iter().map(|byte| format!("{byte:02X}")).collect())
}

#[cfg(windows)]
fn ca_thumbprint_from_root(root: &Path) -> Option<String> {
    fs::read(root.join("ca/ca.pem"))
        .ok()
        .and_then(|pem| ca_thumbprint(&pem))
}

#[cfg(windows)]
fn ca_trusted_user(root: &Path) -> bool {
    let Some(thumbprint) = ca_thumbprint_from_root(root) else {
        return false;
    };
    probe(
        hidden_command("certutil").args(["-user", "-store", "Root", &thumbprint]),
        Duration::from_secs(10),
    )
    .is_ok_and(|(success, _)| success)
}

#[cfg(windows)]
fn ca_trusted_machine(root: &Path) -> bool {
    let Some(thumbprint) = ca_thumbprint_from_root(root) else {
        return false;
    };
    probe(
        hidden_command("certutil").args(["-store", "Root", &thumbprint]),
        Duration::from_secs(10),
    )
    .is_ok_and(|(success, _)| success)
}

#[cfg(target_os = "macos")]
type CaTrustCacheKey = (PathBuf, bool, Option<(u64, u128)>, Option<(u64, u128)>);
#[cfg(target_os = "macos")]
static CA_TRUST_CACHE: Mutex<Option<(CaTrustCacheKey, bool, Instant)>> = Mutex::new(None);
#[cfg(target_os = "macos")]
const CA_TRUST_TTL_TRUSTED: Duration = Duration::from_secs(45);
#[cfg(target_os = "macos")]
const CA_TRUST_TTL_UNTRUSTED: Duration = Duration::from_secs(5);

fn invalidate_ca_trust_cache() {
    #[cfg(target_os = "macos")]
    {
        *CA_TRUST_CACHE.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

fn ca_trusted_uncached(root: &Path, cowork: bool) -> bool {
    if !ca_ready(root) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let verified = |cert: &str, policy: &[&str]| {
            probe(
                Command::new("/usr/bin/security")
                    .args(["verify-cert", "-q", "-L", "-c"])
                    .arg(root.join(cert))
                    .args(policy),
                PROBE_TIMEOUT,
            )
            .is_ok_and(|(success, _)| success)
        };
        return verified("ca/server.crt", &["-p", "ssl", "-n", "claude.ai"])
            && (!cowork || verified("ca/ca.pem", &["-p", "basic"]));
    }
    #[cfg(windows)]
    {
        let _ = cowork;
        return ca_trusted_user(root);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    false
}

/// `cowork`：还要求 Cowork 虚拟机也能信任这枚 CA（只有 macOS 用到）。Claude 只把钥匙串里
/// 按基本 X.509 策略受信的证书装进虚拟机，旧版只按 SSL 策略信任的条目传不进去。
/// Windows 的虚拟机读本机根证书，另见 `ca_trusted_machine`。
fn ca_trusted(root: &Path, cowork: bool) -> bool {
    if !ca_ready(root) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        let key: CaTrustCacheKey = (
            root.to_path_buf(),
            cowork,
            file_fingerprint(&root.join("ca/ca.pem")),
            file_fingerprint(&root.join("ca/server.crt")),
        );
        {
            let cache = CA_TRUST_CACHE.lock().unwrap_or_else(|error| error.into_inner());
            if let Some((cached_key, cached_val, cached_at)) = cache.as_ref() {
                let ttl = if *cached_val { CA_TRUST_TTL_TRUSTED } else { CA_TRUST_TTL_UNTRUSTED };
                if *cached_key == key && cached_at.elapsed() < ttl {
                    return *cached_val;
                }
            }
        }
        let trusted = ca_trusted_uncached(root, cowork);
        let mut cache = CA_TRUST_CACHE.lock().unwrap_or_else(|error| error.into_inner());
        *cache = Some((key, trusted, Instant::now()));
        return trusted;
    }
    #[cfg(not(target_os = "macos"))]
    ca_trusted_uncached(root, cowork)
}

#[cfg(windows)]
fn trust_ca_machine(root: &Path) -> Result<()> {
    if ca_trusted_machine(root) {
        return Ok(());
    }
    let cert = root.join("ca/ca.pem");
    let cert_str = cert
        .to_str()
        .context("本地证书路径包含无效 UTF-8 字符")?;
    crate::winproc::run_elevated_certutil(
        &["-addstore", "Root", cert_str],
        Duration::from_secs(120),
    )
    .context("Cowork 需要将本地证书安装到本机根证书，请在 UAC 弹窗中点击“是”后重试")?;
    ensure!(
        ca_trusted_machine(root),
        "本机根证书信任未生效，请重新检查系统授权"
    );
    Ok(())
}

fn server_cert_has_san(cert_path: &Path, expected_san: &str) -> bool {
    use base64::Engine as _;
    let Ok(pem) = fs::read_to_string(cert_path) else {
        return false;
    };
    let b64: String = pem
        .lines()
        .filter(|line| !line.starts_with("-----"))
        .map(str::trim)
        .collect();
    let Ok(der) = base64::engine::general_purpose::STANDARD.decode(b64) else {
        return false;
    };
    let needle = expected_san.as_bytes();
    der.windows(needle.len()).any(|w| w == needle)
}

fn prepare_ca(root: &Path) -> Result<()> {
    let ca = root.join("ca");
    if ca_ready(root) {
        // 兼容升级：旧版 server.crt 仅含 *.claudeusercontent.com（单级通配），
        // 补签 *.frame.claudeusercontent.com（复用已有已信任的 ca.pem + ca.key，不触发系统重新授权弹窗）。
        if !server_cert_has_san(&ca.join("server.crt"), "*.frame.claudeusercontent.com") {
            let _ = refresh_server_cert_with_existing_ca(&ca, host().ca_name());
        }
        return Ok(());
    }
    invalidate_ca_trust_cache();
    private_dir(&ca)?;
    generate_ca(&ca, host().ca_name())
}

fn build_server_cert_params(now: time::OffsetDateTime) -> Result<rcgen::CertificateParams> {
    use rcgen::{
        CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
        KeyUsagePurpose, SerialNumber,
    };
    let mut bytes = *uuid::Uuid::new_v4().as_bytes();
    bytes[0] &= 0x7f;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "claude.ai");
    let mut server_params = CertificateParams::new(vec![
        "claude.ai".into(),
        "*.claude.ai".into(),
        "claude.com".into(),
        "*.claude.com".into(),
        "anthropic.com".into(),
        "*.anthropic.com".into(),
        "claudeusercontent.com".into(),
        "*.claudeusercontent.com".into(),
        "*.frame.claudeusercontent.com".into(),
        "localhost".into(),
        "127.0.0.1".into(),
    ])
    .context("本地服务证书参数无效")?;
    server_params.distinguished_name = dn;
    server_params.is_ca = IsCa::NoCa;
    server_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    server_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    server_params.use_authority_key_identifier_extension = true;
    server_params.serial_number = Some(SerialNumber::from_slice(&bytes));
    server_params.not_before = now - time::Duration::days(1);
    server_params.not_after = now + time::Duration::days(824);
    Ok(server_params)
}

fn refresh_server_cert_with_existing_ca(ca: &Path, ca_name: &str) -> Result<()> {
    use rcgen::{
        BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, Issuer, KeyPair,
        KeyUsagePurpose,
    };
    let ca_key_pem = fs::read_to_string(ca.join("ca.key")).context("读取现有 CA 私钥失败")?;
    let ca_key = KeyPair::from_pem(&ca_key_pem).context("解析现有 CA 私钥失败")?;
    let now = time::OffsetDateTime::now_utc();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, ca_name);
    let mut ca_params = CertificateParams::default();
    ca_params.distinguished_name = dn;
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let issuer = Issuer::new(ca_params, &ca_key);
    let server_key = KeyPair::generate().context("生成本地服务私钥失败")?;
    let server_params = build_server_cert_params(now)?;
    let server_cert = server_params
        .signed_by(&server_key, &issuer)
        .context("使用现有 CA 补签本地服务证书失败")?;
    write_private(&ca.join("server.key"), server_key.serialize_pem().as_bytes())?;
    write_private(&ca.join("server.crt"), server_cert.pem().as_bytes())?;
    invalidate_ca_trust_cache();
    Ok(())
}

/// 用 rcgen 在进程内生成整套本地 CA 材料，不再调用外部 openssl
/// （Windows 系统不自带 openssl，之前还得去找 Git for Windows 附带的那枚）。
/// 只在 `ca_ready` 为假时调用：磁盘上已有的证书（含旧版 RSA 证书）继续沿用。
fn generate_ca(ca: &Path, ca_name: &str) -> Result<()> {
    use rcgen::{
        BasicConstraints, CertificateParams, DistinguishedName, DnType,
        IsCa, Issuer, KeyPair, KeyUsagePurpose, SerialNumber,
    };
    let now = time::OffsetDateTime::now_utc();
    // 随机序列号：uuid v4 的 16 字节，最高位清零避免被当成负数。
    let serial = || {
        let mut bytes = *uuid::Uuid::new_v4().as_bytes();
        bytes[0] &= 0x7f;
        SerialNumber::from_slice(&bytes)
    };
    let distinguished_name = |name: &str| {
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, name);
        dn
    };

    // 本地 CA：默认 ECDSA P-256 自签，只用来签本机这一枚服务证书。
    let ca_key = KeyPair::generate().context("生成本地 CA 私钥失败")?;
    let mut ca_params = CertificateParams::default();
    ca_params.distinguished_name = distinguished_name(ca_name);
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    ca_params.serial_number = Some(serial());
    ca_params.not_before = now - time::Duration::days(1);
    ca_params.not_after = now + time::Duration::days(3650);
    let ca_cert = ca_params
        .self_signed(&ca_key)
        .context("生成本地 CA 证书失败")?;

    // 服务端证书：本地代理拦截 claude.ai 系 TLS 用。SAN 覆盖官方域名（含 *.frame.claudeusercontent.com）与 localhost；
    // "127.0.0.1" 会被解析成 IpAddress 类型的 SAN（不是 DNS）。有效期不超过 825 天
    // （Apple 对 TLS 服务端证书的要求），取 824 天留一天余量。
    let server_key = KeyPair::generate().context("生成本地服务私钥失败")?;
    let server_params = build_server_cert_params(now)?;
    let issuer = Issuer::new(ca_params, &ca_key);
    let server_cert = server_params
        .signed_by(&server_key, &issuer)
        .context("签发本地服务证书失败")?;

    // 私钥在前证书在后；PEM 私钥是 PKCS#8，Node 的 tls.createSecureContext 能直接读。
    write_private(&ca.join("ca.key"), ca_key.serialize_pem().as_bytes())?;
    write_private(&ca.join("server.key"), server_key.serialize_pem().as_bytes())?;
    write_private(&ca.join("ca.pem"), ca_cert.pem().as_bytes())?;
    write_private(&ca.join("server.crt"), server_cert.pem().as_bytes())?;
    Ok(())
}

fn trust_ca(root: &Path) -> Result<()> {
    ensure!(
        platform_supported(),
        "本地证书信任目前仅支持 macOS 和 Windows"
    );
    invalidate_ca_trust_cache();
    if ca_trusted_uncached(root, true) {
        return Ok(());
    }
    // basic：Cowork 虚拟机要的，见 `ca_trusted`。
    #[cfg(target_os = "macos")]
    checked(
        Command::new("/usr/bin/security")
            .args(["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-p", "basic", "-k"])
            .arg(home_dir().join("Library/Keychains/login.keychain-db"))
            .arg(root.join("ca/ca.pem")),
        Duration::from_secs(120),
        "本地证书尚未信任，请在系统授权窗口中允许后重试",
    )?;
    // certutil -addstore 会弹 Windows 安全警告，用户点「是」才会返回成功。
    #[cfg(windows)]
    checked(
        hidden_command("certutil")
            .args(["-user", "-addstore", "Root"])
            .arg(root.join("ca/ca.pem")),
        Duration::from_secs(120),
        "本地证书尚未信任，请在 Windows 弹出的安全警告中点击“是”后重试",
    )?;
    invalidate_ca_trust_cache();
    ensure!(ca_trusted_uncached(root, true), "本地证书信任未生效，请重新检查系统授权");
    Ok(())
}

/// 内嵌的运行时代理资产指纹。
///
/// 代理进程是常驻的，`start_backend` 靠 `config_hash` 判断能不能复用。运行时
/// 资产（`runtime.mjs` / `proxy.mjs` …）换了而哈希不变时，旧进程会带着上一版
/// 环境变量契约继续跑（例如不知道 `CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW`），
/// 界面上看起来就是"改了没生效"。把资产内容算进哈希，升级后必然重启。
fn assets_digest() -> &'static str {
    static DIGEST: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DIGEST.get_or_init(|| {
        let mut hasher = Sha256::new();
        for (name, contents) in all_assets() {
            hasher.update(name.as_bytes());
            hasher.update((contents.len() as u64).to_le_bytes());
            hasher.update(contents);
        }
        format!("{:x}", hasher.finalize())
    })
}

/// 取消本地 CA 的信任。
///
/// 完整功能模式靠这枚 CA 拦截 claude.ai 的 TLS；不再使用时它不该继续留在钥匙串里：
/// 私钥就在应用状态目录（0600），一条残留的信任条目等于给本机留了个长期中间人。
fn untrust_ca(root: &Path) -> Result<()> {
    ensure!(
        platform_supported(),
        "本地证书信任目前仅支持 macOS 和 Windows"
    );
    let cert = root.join("ca/ca.pem");
    if !cert.is_file() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        invalidate_ca_trust_cache();
        // trust_ca 安装在当前用户 login.keychain-db（非 -d 系统管理员信任库），先按用户域移除；
        // 若历史旧版安装在系统管理员信任库仍残留信任，再兜底尝试 -d。
        let _ = Command::new("/usr/bin/security")
            .args(["remove-trusted-cert"])
            .arg(&cert)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if ca_trusted_uncached(root, false) {
            let _ = Command::new("/usr/bin/security")
                .args(["remove-trusted-cert", "-d"])
                .arg(&cert)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        invalidate_ca_trust_cache();
        ensure!(
            !ca_trusted_uncached(root, false),
            "本地证书仍在信任列表中，请在“钥匙串访问”里删除 {}",
            host().ca_name()
        );
    }
    // certutil -delstore 同样会弹确认框，给足用户点确认的时间。
    #[cfg(windows)]
    {
        let Some(thumbprint) = ca_thumbprint_from_root(root) else {
            bail!("无法读取本地证书指纹，无法取消信任");
        };
        if ca_trusted_user(root) {
            let _ = probe(
                hidden_command("certutil").args(["-user", "-delstore", "Root", &thumbprint]),
                Duration::from_secs(120),
            );
        }
        if ca_trusted_machine(root) {
            crate::winproc::run_elevated_certutil(
                &["-delstore", "Root", &thumbprint],
                Duration::from_secs(120),
            )
            .context("取消本机根证书需要管理员授权，请在 UAC 弹窗中点击“是”后重试")?;
        }
        ensure!(
            !ca_trusted_user(root) && !ca_trusted_machine(root),
            "本地证书仍在信任列表中，请运行 certmgr.msc，在“受信任的根证书颁发机构”里删除 {}",
            host().ca_name()
        );
    }
    Ok(())
}

fn config_hash(config: &ClaudeLocalSettings) -> String {
    let native_code_artifacts = !crate::extensions::is_enabled_in(&root_dir(), "magpie-artifacts");
    hash_with_desktop_and_artifacts(
        config,
        host().upstream_fingerprint(config),
        desktop_fingerprint(),
        native_code_artifacts,
    )
}

#[cfg(test)]
fn hash_with_desktop(config: &ClaudeLocalSettings, upstream: Value, desktop: Option<(u64, u128)>) -> String {
    hash_with_desktop_and_artifacts(config, upstream, desktop, false)
}

fn hash_with_desktop_and_artifacts(
    config: &ClaudeLocalSettings,
    upstream: Value,
    desktop: Option<(u64, u128)>,
    native_code_artifacts: bool,
) -> String {
    // auto_takeover 只控制宿主后台守护线程，不影响运行中的代理与 Claude Desktop，切换后无需提示重启。
    let mut normalized = config.clone();
    normalized.auto_takeover = false;
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&normalized, upstream, assets_digest(), desktop, native_code_artifacts))
                .unwrap_or_default()
        )
    )
}

/// 安装包里 `app.asar` 的大小与修改时间。受管路径的官方页面和资源都从它读，
/// Desktop 更新后它会变：算进配置指纹，本地服务就会重启换上新页面，状态里也会提示重启。
/// 只读文件元数据，不起进程（状态每 3 秒刷新一次）。
fn desktop_fingerprint() -> Option<(u64, u128)> {
    let meta = fs::metadata(desktop_resources(&source_app()).join("app.asar")).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((meta.len(), modified))
}

/// 把模型 slug 拼成给人看的样子：`gpt-6.1-sol` → `GPT-6.1 Sol`、
/// `deepseek-v4-flash` → `DeepSeek V4 Flash`、`kimi-k3` → `Kimi K3`、
/// `claude-opus-4-6` → `Claude Opus 4.6`。
/// 只用于界面显示，发给上游的 model id 一个字都不改。
pub fn friendly_model_name(slug: &str) -> String {
    // Claude 系 slug 用连字符分隔版本号（`opus-4-6` 即 4.6）：相邻的 1–2 位纯数字段用点连起来；
    // 日期（`20251001`）、`4k` 这类不算版本号，照旧空格分隔。
    let version_digit = |part: &str| (1..=2).contains(&part.len()) && part.chars().all(|c| c.is_ascii_digit());
    let parts: Vec<String> = slug
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .enumerate()
        .map(|(index, part)| friendly_model_word(part, index == 0))
        .collect();
    let mut out = String::new();
    for (index, part) in parts.iter().enumerate() {
        if index > 0 {
            // `GPT-6.1` / `GLM-5.3`：前缀后面紧跟版本号时用连字符，其余用空格。
            let previous = parts[index - 1].as_str();
            let digit = part.chars().next().is_some_and(|c| c.is_ascii_digit());
            out.push(if (previous == "GPT" || previous == "GLM") && digit {
                '-'
            } else if version_digit(previous) && version_digit(part) {
                '.'
            } else {
                ' '
            });
        }
        out.push_str(part);
    }
    if out.is_empty() { slug.to_string() } else { out }
}

fn friendly_model_word(raw: &str, first: bool) -> String {
    let lower = raw.to_ascii_lowercase();
    let capitalized = || {
        let mut chars = lower.chars();
        match chars.next() {
            Some(head) => head.to_ascii_uppercase().to_string() + chars.as_str(),
            None => String::new(),
        }
    };
    match lower.as_str() {
        "gpt" => "GPT".to_string(),
        "glm" => "GLM".to_string(),
        "llm" | "api" => lower.to_ascii_uppercase(),
        "deepseek" => "DeepSeek".to_string(),
        "kimi" => "Kimi".to_string(),
        "qwen" => "Qwen".to_string(),
        "claude" => "Claude".to_string(),
        "gemini" => "Gemini".to_string(),
        "grok" => "Grok".to_string(),
        "mimo" => "MiMo".to_string(),
        "mini" | "pro" | "flash" | "sol" | "terra" | "luna" | "astra" | "fast" | "codex"
        | "opus" | "sonnet" | "haiku" | "fable" | "turbo" | "lite" | "reasoner" | "thinking" | "image" => {
            capitalized()
        }
        // `v4` / `v2.5`：大写 V
        _ if lower
            .strip_prefix('v')
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit() || c == '.')) =>
        {
            format!("V{}", &lower[1..])
        }
        // 非首段的「字母+数字」短词（`k3`）：首字母大写
        _ if !first
            && lower.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && lower.chars().any(|c| c.is_ascii_digit())
            && lower.len() <= 8 =>
        {
            capitalized()
        }
        // 版本号、编号、不认识的词原样保留
        _ => raw.to_string(),
    }
}

/// 用户自己在环境里给的窗口（手动 `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000` 那种）。
pub fn inherited_context_tokens() -> Option<u64> {
    std::env::var("CLAUDE_CODE_MAX_CONTEXT_TOKENS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
}

/// 网关声明优先，其次是用户显式设的值；两者都没有时不设，交给 Claude Code 自己的模型表。
pub fn pick_context_tokens(resolved: Option<u64>, inherited: Option<u64>) -> Option<u64> {
    let usable = |window: Option<u64>| window.filter(|window| *window > 0);
    usable(resolved).or_else(|| usable(inherited))
}

fn validate_config(mut config: ClaudeLocalSettings) -> Result<ClaudeLocalSettings> {
    config.model = config.model.trim().to_string();
    ensure!(
        config.model.len() <= 512 && !config.model.chars().any(char::is_control),
        "模型名称包含无效字符或过长"
    );
    if config.force_background_mode {
        config.background_mode = true;
    }
    if config.background_mode || config.watch_record {
        config.computer_use = true;
    }
    // 显示名与套餐按白名单落盘：界面改哪一格都不影响其它字段的规范化。
    config.display_name = config.effective_display_name();
    ensure!(config.email_is_valid(), "邮箱格式不正确");
    config.email = config.effective_email();
    config.plan = config.normalized_plan().to_string();
    Ok(config)
}

/// Codex++ 重启后要不要在原端口恢复代理：runtime 不在、ready 有端口、
/// Claude 还挂在这个端口上、且完整功能模式开着。
fn resume_port(
    runtime_alive: bool,
    ready_port: Option<u16>,
    processes: &str,
    enabled: bool,
) -> Option<u16> {
    if runtime_alive || !enabled {
        return None;
    }
    ready_port.filter(|port| processes_use_proxy(processes, *port))
}

/// 管理器重启后代理随之退出，而 Claude 还指着那个端口：在原端口把代理拉起来，
/// Claude 的重试就能自己连上（换端口它永远连不上）。
pub fn resume_attached_proxy() -> Result<Option<u16>> {
    if !platform_supported() {
        return Ok(None);
    }
    let Ok(_guard) = OPERATION.try_lock() else {
        return Ok(None);
    };
    let config = host().load_config()?;
    let root = root_dir();
    let Some(port) = resume_port(
        runtime_status().is_some(),
        ready_port(&root),
        &claude_processes()?,
        config.enabled,
    ) else {
        return Ok(None);
    };
    resume_backend_on_port(&root, &config, port).map(Some)
}

#[cfg(not(target_os = "linux"))]
fn resume_backend_on_port(
    root: &Path,
    config: &ClaudeLocalSettings,
    port: u16,
) -> Result<u16> {
    let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
    // 程序升级后恢复的代理也要用新版脚本，不能沿用状态目录里的旧副本。
    install_assets(root)?;
    let upstream = host().prepare_upstream(config)?;
    if let Err(error) = sync_host_code_settings(root, config) {
        crate::host::diagnostic(
            "claude_local.sync_host_code_settings_failed",
            json!({ "message": format!("{error:#}") }),
        );
    }
    sync_model_compact_windows(root, config, &upstream);
    start_backend(root, &node, config, &upstream, Some(port))
}

/// `ready.json` 里记的端口：代理进程已经没了也还能用来认出「还挂着旧代理的 Claude」。
fn ready_port(root: &Path) -> Option<u16> {
    let bytes = fs::read(root.join("ready.json")).ok()?;
    let value = serde_json::from_slice::<Value>(&bytes).ok()?;
    value.get("port")?.as_u64()?.try_into().ok()
}

fn parse_ready(value: &Value, instance: &str, pid: u32) -> Option<u16> {
    if value.get("instanceId")?.as_str()? != instance
        || value.get("pid")?.as_u64()? != u64::from(pid)
        || value.get("mode")?.as_str()? != "mock"
    {
        return None;
    }
    value
        .get("port")?
        .as_u64()?
        .try_into()
        .ok()
        .filter(|port| *port != 0)
}

fn read_health(port: u16) -> Result<Value> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
    stream.set_read_timeout(Some(Duration::from_millis(700)))?;
    stream.set_write_timeout(Some(Duration::from_millis(700)))?;
    write!(
        stream,
        "GET {HEALTH_PATH} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )?;
    let mut bytes = Vec::new();
    stream.take(16 * 1024).read_to_end(&mut bytes)?;
    let header_end = bytes
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .context("本地服务状态响应不完整")?;
    ensure!(
        bytes.starts_with(b"HTTP/1.1 200 ") || bytes.starts_with(b"HTTP/1.0 200 "),
        "本地服务状态异常"
    );
    Ok(serde_json::from_slice(&bytes[header_end + 4..])?)
}

/// 读取当前运行中本地服务的手机遥控配对信息（端口、一次性配对链接、在线环境与会话列表）。
pub fn remote_info() -> Result<Value> {
    let info = {
        let mut slot = runtime_slot()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(runtime) = slot.as_mut() else {
            return Ok(json!({ "enabled": false, "running": false }));
        };
        if runtime.child.try_wait().ok().flatten().is_some() {
            // 不在此处 slot.take()，保留已退出记录给 status() 里的 recover_exited_proxy() 完成单次原端口自恢复。
            return Ok(json!({ "enabled": false, "running": false }));
        }
        (runtime.port, runtime.gateway_token.clone())
    };
    let (port, token) = info;
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500))?;
    stream.set_read_timeout(Some(Duration::from_millis(1200)))?;
    stream.set_write_timeout(Some(Duration::from_millis(700)))?;
    write!(
        stream,
        "GET {REMOTE_INFO_PATH} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    )?;
    let mut bytes = Vec::new();
    stream.take(64 * 1024).read_to_end(&mut bytes)?;
    let header_end = bytes
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .context("手机遥控状态响应不完整")?;
    ensure!(
        bytes.starts_with(b"HTTP/1.1 200 ") || bytes.starts_with(b"HTTP/1.0 200 "),
        "手机遥控状态异常"
    );
    let mut value: Value = serde_json::from_slice(&bytes[header_end + 4..])?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("running".into(), Value::Bool(true));
    }
    Ok(value)
}

fn runtime_status() -> Option<(u16, String, String, Value)> {
    let mut slot = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let runtime = slot.as_mut()?;
    if runtime.child.try_wait().ok().flatten().is_some() {
        return None;
    }
    let port = runtime.port;
    let instance = runtime.instance_id.clone();
    let hash = runtime.config_hash.clone();
    let pid = runtime.child.id();
    drop(slot);
    let health = read_health(port).ok()?;
    (parse_ready(&health, &instance, pid) == Some(port)).then_some((port, instance, hash, health))
}

fn recover_exited_proxy(root: &Path, processes: &str) -> Result<()> {
    recover_exited_proxy_with(root, || Ok(processes.to_string()))
}

/// 检查本宿主拉起的代理是否意外退出；若已退出且满足冷却窗、配置未变且 Claude 仍绑定原端口，
/// 则在原端口自动拉起。正常存活时仅做一次无阻塞 `try_wait()` 即返回，绝不额外枚举进程。
fn recover_exited_proxy_with(
    root: &Path,
    list_processes: impl FnOnce() -> Result<String>,
) -> Result<()> {
    let Ok(_guard) = OPERATION.try_lock() else {
        return Ok(());
    };
    let mut slot = runtime_slot().lock().unwrap_or_else(|error| error.into_inner());
    let Some(runtime) = slot.as_mut() else {
        return Ok(());
    };
    // 健康探测超时不能证明进程已退出，避免中断正在生成的回复。
    let Some(exit) = runtime.child.try_wait()? else {
        return Ok(());
    };
    let port = runtime.port;
    let previous_hash = runtime.config_hash.clone();
    let restart_not_before = runtime.restart_not_before;
    slot.take();
    drop(slot);
    host().diagnostic("claude_local.proxy_exited", json!({ "port": port, "exitCode": exit.code() }));
    // 自恢复后 60 秒内再次崩溃即停止重试，避免循环拉起；稳定运行超过冷却窗后再偶发退出可继续自愈。
    if Instant::now() < restart_not_before {
        return Ok(());
    }
    let config = host().load_config()?;
    if !config.enabled || previous_hash != config_hash(&config) {
        return Ok(());
    }
    let processes = list_processes()?;
    if resume_port(false, Some(port), &processes, config.enabled).is_none() {
        return Ok(());
    }
    let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
    install_assets(root)?;
    let upstream = host().prepare_upstream(&config)?;
    sync_model_compact_windows(root, &config, &upstream);
    start_backend(root, &node, &config, &upstream, Some(port))?;
    if let Some(runtime) = runtime_slot().lock().unwrap_or_else(|error| error.into_inner()).as_mut() {
        runtime.auto_recovered = true;
        runtime.restart_not_before = Instant::now() + PROXY_RECOVERY_COOLDOWN;
    }
    host().diagnostic("claude_local.proxy_recovered", json!({ "port": port }));
    Ok(())
}

pub fn status() -> Result<ClaudeLocalStatus> {
    let config = host().load_config()?;
    let root = root_dir();
    let source = source_app();
    let processes = claude_processes()?;
    let claude_running = !processes.is_empty();
    let recovery_error = recover_exited_proxy(&root, &processes).err().map(|error| {
        host().diagnostic("claude_local.proxy_recovery_failed", json!({ "message": format!("{error:#}") }));
        format!("本地服务自动恢复失败：{error:#}")
    });
    let runtime = runtime_status();
    // 完整功能模式直接用真实 profile，无 --user-data-dir；按代理端口识别本地进程。
    let port_hint = runtime
        .as_ref()
        .map(|(port, _, _, _)| *port)
        .or_else(|| ready_port(&root));
    let local_process =
        port_hint.is_some_and(|port| processes_use_proxy(&processes, port));
    let running = runtime.is_some();
    let connected = local_process
        && runtime.as_ref().is_some_and(|(_, _, _, health)| {
            health
                .get("lastClientAt")
                .is_some_and(|last| !last.is_null())
        });
    let previous_launch = fs::read(root.join("launch.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let (preview, upstream_fp) = host().status_preview_and_fingerprint(&config);
    let native_code_artifacts = !crate::extensions::is_enabled_in(&root, "magpie-artifacts");
    let current_hash = hash_with_desktop_and_artifacts(
        &config,
        upstream_fp,
        desktop_fingerprint(),
        native_code_artifacts,
    );
    let changed_since_launch = previous_launch
        .as_ref()
        .and_then(|value| value.get("configHash"))
        .and_then(Value::as_str)
        .is_some_and(|hash| hash != current_hash);
    let needs_restart = (config.enabled && claude_running && (!local_process || !running))
        || runtime
            .as_ref()
            .is_some_and(|(_, _, hash, _)| hash != &current_hash)
        || (!config.enabled && local_process)
        || (claude_running && changed_since_launch);
    let (models, hidden_models, context_window, upstream_problem) = match &preview {
        Ok(upstream) => (
            upstream.models.clone(),
            upstream.hidden_models.clone(),
            upstream.default_window,
            (!upstream.ready()).then(|| "还没有可用的上游：先配置上游并选一个默认模型".to_string()),
        ),
        Err(error) => (Vec::new(), Vec::new(), None, Some(format!("{error:#}"))),
    };
    let ready = ca_ready(&root);
    let trusted = ready && ca_trusted(&root, config.cowork);
    #[cfg(windows)]
    let machine_trusted = ready && ca_trusted_machine(&root);
    #[cfg(not(windows))]
    let machine_trusted = false;
    let dictation_ready = host().dictation_ready(&config);
    let dictation_enabled = config.enabled && !config.three_p_mode && config.voice_input;
    let compatibility_warning = dictation_enabled
        .then(|| {
            fs::read_to_string(root.join("compatibility-warning.txt"))
                .ok()
                .filter(|text| !text.is_empty())
        })
        .flatten();
    let dictation_compat_ready = compatibility_warning.is_none();
    let warning = if recovery_error.is_some() {
        recovery_error
    } else if let Some(warning) = runtime
        .as_ref()
        .and_then(|(_, _, _, health)| health.get("warning"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        Some(warning.to_string())
    } else if let Some(problem) = upstream_problem {
        Some(problem)
    } else if config.enabled && !trusted {
        Some("首次使用需要准备并信任本地证书".into())
    } else if dictation_enabled && !dictation_ready {
        Some("本地听写尚未就绪，请在语音设置中启用 SenseVoice 并准备模型".into())
    } else {
        compatibility_warning
    };
    Ok(ClaudeLocalStatus {
        supported: source_supported(&source),
        version: version(&source),
        source_app: source.to_string_lossy().into_owned(),
        claude_running,
        running,
        local_process,
        connected,
        port: runtime.map(|(port, _, _, _)| port),
        ca_ready: ready,
        ca_trusted: trusted,
        ca_machine_supported: cfg!(windows),
        ca_machine_trusted: machine_trusted,
        templates: template_versions(),
        node_available: node_runtime().is_some(),
        dictation_ready,
        dictation_compat_ready,
        config,
        models,
        context_window,
        hidden_models,
        warning,
        needs_restart,
    })
}

pub fn configure(config: ClaudeLocalSettings) -> Result<ClaudeLocalStatus> {
    let _guard = OPERATION
        .try_lock()
        .map_err(|_| anyhow::anyhow!("另一项 Claude 本地服务操作正在进行"))?;
    let config = validate_config(config)?;
    host().save_config(&config)?;
    status()
}

fn check_backend_ready(
    ready_file: &Path,
    instance: &str,
    pid: u32,
) -> Result<u16> {
    let bytes = fs::read(ready_file).context("未能读取就绪文件 ready.json")?;
    let receipt = serde_json::from_slice(&bytes).context("就绪文件 ready.json 格式异常")?;
    let port = parse_ready(&receipt, instance, pid)
        .context("尚未收到本次启动的就绪信息")?;
    let health = read_health(port).with_context(|| format!("127.0.0.1:{port} 健康检查失败"))?;
    ensure!(
        parse_ready(&health, instance, pid) == Some(port),
        "127.0.0.1:{port} 健康检查返回的服务身份不匹配"
    );
    Ok(port)
}

fn wait_backend_ready(
    child: &mut Child,
    ready_file: &Path,
    instance: &str,
    timeout: Duration,
) -> Result<u16> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            bail!("Claude 本地服务提前退出（{status}）");
        }
        match check_backend_ready(ready_file, instance, child.id()) {
            Ok(port) => return Ok(port),
            Err(error) if Instant::now() >= deadline => {
                bail!("Claude 本地服务启动超时（{:.1} 秒）：{error:#}", timeout.as_secs_f32());
            }
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

const DICTATION_READY_STAMP_FILE: &str = ".dictation-ready.json";
const DICTATION_BACKUP_DIRS: &[&str] = &[".dictation-drain-backup", ".dictation-start-backup"];

fn collect_dictation_patched_keys(cache: &Path) -> Vec<String> {
    let mut keys = Vec::new();
    for dir_name in DICTATION_BACKUP_DIRS {
        let dir = cache.join(dir_name);
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut found_in_dir = false;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") || name.starts_with('.') {
                continue;
            }
            if entry.file_type().ok().is_some_and(|t| t.is_file()) {
                found_in_dir = true;
                keys.push(name);
            }
        }
        if !found_in_dir {
            return Vec::new();
        }
    }
    keys.sort();
    keys.dedup();
    keys
}

fn dictation_ready_stamp_matches(root: &Path, cache: &Path, desktop_fp: Option<(u64, u128)>) -> bool {
    let Some((fp_len, fp_mtime)) = desktop_fp else {
        return false;
    };
    let warning = fs::read_to_string(root.join("compatibility-warning.txt")).unwrap_or_default();
    if !warning.trim().is_empty() {
        return false;
    }
    let Ok(raw) = fs::read(root.join(DICTATION_READY_STAMP_FILE)) else {
        return false;
    };
    let Ok(stamp) = serde_json::from_slice::<Value>(&raw) else {
        return false;
    };
    if stamp["assetsDigest"].as_str() != Some(assets_digest()) {
        return false;
    }
    let expected_fp = format!("{fp_len}:{fp_mtime}");
    if stamp["desktopFingerprint"].as_str() != Some(expected_fp.as_str()) {
        return false;
    }
    let Some(entries) = stamp["patchedEntries"].as_array() else {
        return false;
    };
    if entries.is_empty() {
        return false;
    }
    entries.iter().all(|item| {
        let Some(key) = item["key"].as_str() else {
            return false;
        };
        let Some(expected_body) = item["bodyFp"].as_str() else {
            return false;
        };
        let Some(expected_meta) = item["metaFp"].as_str() else {
            return false;
        };
        let body_matches = file_fingerprint(&cache.join(key))
            .is_some_and(|(len, mtime)| len > 0 && format!("{len}:{mtime}") == expected_body);
        let meta_matches = file_fingerprint(&cache.join(format!("{key}.json")))
            .is_some_and(|(len, mtime)| len > 0 && format!("{len}:{mtime}") == expected_meta);
        let backup_exists = DICTATION_BACKUP_DIRS
            .iter()
            .any(|dir| cache.join(dir).join(key).is_file());
        body_matches && meta_matches && backup_exists
    })
}

fn write_dictation_ready_stamp(root: &Path, cache: &Path, desktop_fp: Option<(u64, u128)>) {
    let Some((fp_len, fp_mtime)) = desktop_fp else {
        return;
    };
    let keys = collect_dictation_patched_keys(cache);
    if keys.is_empty() {
        return;
    }
    let mut entries = Vec::with_capacity(keys.len());
    for key in &keys {
        let Some((body_len, body_mtime)) = file_fingerprint(&cache.join(key)) else {
            return;
        };
        let Some((meta_len, meta_mtime)) = file_fingerprint(&cache.join(format!("{key}.json"))) else {
            return;
        };
        entries.push(json!({
            "key": key,
            "bodyFp": format!("{body_len}:{body_mtime}"),
            "metaFp": format!("{meta_len}:{meta_mtime}"),
        }));
    }
    let payload = json!({
        "assetsDigest": assets_digest(),
        "desktopFingerprint": format!("{fp_len}:{fp_mtime}"),
        "patchedKeys": keys,
        "patchedEntries": entries,
    });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = write_private(&root.join(DICTATION_READY_STAMP_FILE), &bytes);
    }
}

fn prepare_dictation(root: &Path, node: &Path) -> Result<()> {
    let cache = root.join(".cache");
    private_dir(&cache)?;
    let desktop_fp = desktop_fingerprint();
    if dictation_ready_stamp_matches(root, &cache, desktop_fp) {
        return Ok(());
    }
    let upstream_proxy = upstream_web_proxy();
    let node_supports_env_proxy = upstream_proxy.is_some()
        && probe(
            hidden_command(node).args(["--use-env-proxy", "-e", "process.exit(0)"]),
            PROBE_TIMEOUT,
        )
        .is_ok_and(|(success, _)| success);
    // 各 profile 组的 electron 缓存目录都要试（Windows 可能 classic + MSIX 多组）；
    // 只取已存在的，都不存在就用主集合的那份保持原语义。
    let sets = profile_sets();
    let mut electron_caches: Vec<PathBuf> = sets
        .iter()
        .map(|set| set.data.join("Cache").join("Cache_Data"))
        .filter(|dir| dir.is_dir())
        .collect();
    if electron_caches.is_empty()
        && let Some(main) = sets.first()
    {
        electron_caches.push(main.data.join("Cache").join("Cache_Data"));
    }
    let mut last_error = None;
    for electron_cache in electron_caches {
        let mut drain_command = hidden_command(node);
        set_node_proxy_environment(
            &mut drain_command,
            upstream_proxy.as_deref(),
            node_supports_env_proxy,
        );
        drain_command
            .arg(root.join("scripts/patch-dictation-drain.mjs"))
            .args(["--apply", "--cache-dir"])
            .arg(&cache)
            .arg("--electron-cache-dir")
            .arg(&electron_cache)
            .env("CLAUDE_LOCAL_MODE", "mock");
        let drain = probe(&mut drain_command, DICTATION_PREPARE_TIMEOUT);
        let code = "const m=await import(process.argv[1]);await m.applyStartupPatches({cacheDir:process.argv[2],electronCacheDir:process.argv[3]});";
        let mut command = hidden_command(node);
        set_node_proxy_environment(
            &mut command,
            upstream_proxy.as_deref(),
            node_supports_env_proxy,
        );
        command
            .args(["--input-type=module", "-e", code])
            .arg(
                url::Url::from_file_path(root.join("scripts/patch-dictation-start.mjs"))
                    .map_err(|_| anyhow::anyhow!("听写资源路径无效"))?
                    .as_str(),
            )
            .arg(&cache)
            .arg(&electron_cache)
            .env("CLAUDE_LOCAL_MODE", "mock");
        let start = probe(&mut command, DICTATION_PREPARE_TIMEOUT);
        if drain.is_ok_and(|(success, _)| success) && start.is_ok_and(|(success, _)| success) {
            write_private(&root.join("compatibility-warning.txt"), b"")?;
            write_dictation_ready_stamp(root, &cache, desktop_fp);
            return Ok(());
        }
        last_error = Some("当前版本的听写兼容资源尚未准备完成；首次加载或客户端更新后请重新准备。");
    }
    let _ = fs::remove_file(root.join(DICTATION_READY_STAMP_FILE));
    write_private(
        &root.join("compatibility-warning.txt"),
        last_error.unwrap_or_default().as_bytes(),
    )?;
    Ok(())
}

fn set_node_proxy_environment(command: &mut Command, proxy: Option<&str>, use_env_proxy: bool) {
    if let Some(proxy) = proxy {
        command.env("HTTP_PROXY", proxy).env("HTTPS_PROXY", proxy);
    }
    if use_env_proxy {
        command.arg("--use-env-proxy");
    }
}

fn start_backend(
    root: &Path,
    node: &Path,
    config: &ClaudeLocalSettings,
    upstream: &Upstream,
    preferred_port: Option<u16>,
) -> Result<u16> {
    if let Some((port, _, hash, _)) = runtime_status()
        && hash == config_hash(config)
    {
        return Ok(port);
    }
    stop_backend();
    ensure!(upstream.ready(), "还没有可用的上游：先配置上游并选一个默认模型");
    // 本地听写的转写走宿主的听写服务（它写 dictation-helper.json 凭据），仅 1P 模式开着原生听写时确保它在线。
    if config.voice_input && !config.three_p_mode {
        host().prepare_dictation_service()?;
    }
    // 注入计划在本地服务起来之前备好：页面一加载就要用。
    crate::extensions::refresh_page_plan();
    let instance = uuid::Uuid::new_v4().to_string();
    let ready_file = root.join("ready.json");
    let log_path = root.join("proxy.log");
    // 保留上一进程的退出现场，后续启动会截断当前日志。
    let _ = fs::copy(&log_path, root.join("proxy.previous.log"));
    let mut log = private_file(&log_path)
        .with_context(|| format!("无法写入本地服务日志 {}", log_path.display()))?;
    let mut command = hidden_command(node);
    command
        .arg(root.join("proxy.mjs"))
        // 恢复挂接时优先在原端口重启：Claude 只认启动时的 --proxy-server 端口。
        // 请求日志默认关（会记下访问的路径）；排障时在宿主进程环境里设 CLAUDE_LOCAL_LOG=1 打开，写进 proxy.log。
        .args([
            "--port",
            &preferred_port.unwrap_or(0).to_string(),
            "--mode",
            "mock",
            "--log",
            if std::env::var("CLAUDE_LOCAL_LOG").is_ok_and(|value| value == "1") { "1" } else { "0" },
            "--ca",
        ])
        .arg(root.join("ca"))
        .current_dir(root)
        .env("CLAUDE_LOCAL_MANAGED", "1")
        // 代理脚本按这个目录找听写凭据（变量名沿用 Codex++ 的，脚本两边共用）。
        .env("CODEX_PLUS_STATE_DIR", host().state_dir())
        .env("CLAUDE_LOCAL_CACHE_DIR", root.join(".cache"))
        .env("CLAUDE_LOCAL_WEB_I18N_DIR", root.join("catalogs"))
        .env("CLAUDE_LOCAL_UPSTREAM_PROXY", upstream_web_proxy().unwrap_or_default())
        .env(
            "CLAUDE_LOCAL_DESKTOP_RESOURCES",
            desktop_resources(&source_app()),
        )
        .env("CLAUDE_LOCAL_GATEWAY_URL", &upstream.root)
        .env("CLAUDE_LOCAL_GATEWAY_API_FORMAT", &upstream.api_format)
        .env("CLAUDE_LOCAL_GATEWAY_KEY", &upstream.token)
        .env("CLAUDE_LOCAL_GATEWAY_MODEL", &upstream.default_model)
        .env("CLAUDE_LOCAL_GATEWAY_SMALL_MODEL", &upstream.small_model)
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODELS",
            serde_json::to_string(&upstream.models)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODEL_NAMES",
            serde_json::to_string(&upstream.model_names)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_MODEL_WINDOWS",
            serde_json::to_string(&upstream.model_windows)?,
        )
        .env(
            "CLAUDE_LOCAL_GATEWAY_DEFAULT_WINDOW",
            upstream.default_window.unwrap_or_default().to_string(),
        )
        .env("CLAUDE_LOCAL_STATE_FILE", root.join("conversations.json"))
        .env("CLAUDE_LOCAL_READY_FILE", &ready_file)
        .env("CLAUDE_LOCAL_INSTANCE_ID", &instance)
        .env("CLAUDE_LOCAL_LOCALIZATION", flag(config.localization))
        .env("CLAUDE_LOCAL_BUILTIN_EXTENSIONS_DIR", root.join(crate::extensions::BUILTIN_DIR))
        .env("CLAUDE_LOCAL_EXTENSIONS_DIR", root.join("extensions"))
        .env("CLAUDE_LOCAL_EXTENSIONS_STATE", root.join("extensions.json"))
        .env("CLAUDE_LOCAL_PAGE_PLAN", root.join(crate::extensions::plan::PLAN_FILE))
        .env("CLAUDE_LOCAL_PAGE_STATUS", root.join(crate::extensions::STATUS_FILE))
        .env("CLAUDE_LOCAL_VOICE_INPUT", flag(config.voice_input))
        .env("CLAUDE_LOCAL_COMPUTER_USE", flag(config.computer_use))
        .env("CLAUDE_LOCAL_BACKGROUND_MODE", flag(config.background_mode))
        .env("CLAUDE_LOCAL_FORCE_BACKGROUND_MODE", flag(config.force_background_mode))
        .env("CLAUDE_LOCAL_QUICK_WRITE", flag(config.quick_write))
        .env("CLAUDE_LOCAL_WATCH_RECORD", flag(config.watch_record))
        .env("CLAUDE_LOCAL_SIMULATOR", flag(config.simulator))
        .env("CLAUDE_LOCAL_ARTIFACT_APPS", flag(config.artifact_apps))
        .env("CLAUDE_LOCAL_BUILTIN_BROWSER", flag(config.builtin_browser))
        .env("CLAUDE_LOCAL_SIDE_SESSIONS", flag(config.side_sessions))
        .env("CLAUDE_LOCAL_COWORK", flag(config.cowork))
        .env("CLAUDE_LOCAL_HUB_HOME", flag(config.hub_home))
        .env("CLAUDE_LOCAL_TEMPLATE", config.template.trim())
        .env("CLAUDE_LOCAL_HIDE_UNROUTED_MODELS", flag(config.hide_unrouted_models))
        .env("CLAUDE_LOCAL_DISPLAY_NAME", config.effective_display_name())
        .env("CLAUDE_LOCAL_EMAIL", config.effective_email())
        .env("CLAUDE_LOCAL_PLAN", config.normalized_plan())
        .env("CLAUDE_LOCAL_REMOTE_CONTROL", flag(config.remote_control))
        .env(
            "CLAUDE_LOCAL_REMOTE_HOST",
            if config.remote_control_lan { "0.0.0.0" } else { "127.0.0.1" },
        )
        .env("CLAUDE_LOCAL_REMOTE_PORT", config.remote_control_port.to_string());
    if !code_share_home(config) {
        command.env("CLAUDE_LOCAL_CODE_DIR", full_code_dir(root));
    }
    if let Some(dir) = recorded_data_dir() {
        command.env("CLAUDE_LOCAL_RECORDED_DIR", dir);
    }
    // 宿主自己托管拓展后台时，把它的凭据文件告诉本地服务：页面的后台调用转给宿主，同一个拓展只有一个后台实例。
    if let Some(receipt) = host().extension_host_receipt() {
        command.env("CLAUDE_LOCAL_EXT_HOST_RECEIPT", receipt);
    }
    command
        .stdin(Stdio::piped())
        .stdout(log.try_clone()?)
        .stderr(log.try_clone()?);
    let started_at = Instant::now();
    let _ = writeln!(log, "claude-local: starting proxy (timeout {}s)", START_TIMEOUT.as_secs());
    let mut child = command.spawn().map_err(|error| {
        let _ = writeln!(log, "claude-local: spawn failed: {error}");
        anyhow::anyhow!("无法启动 Claude 本地兼容服务：{error}。日志：{}", log_path.display())
    })?;
    let stdin = child.stdin.take();
    let started = wait_backend_ready(&mut child, &ready_file, &instance, START_TIMEOUT);
    match started {
        Ok(port) => {
            *runtime_slot()
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(BackendRuntime {
                child,
                stdin,
                port,
                instance_id: instance,
                config_hash: config_hash(config),
                auto_recovered: false,
                restart_not_before: Instant::now(),
                gateway_token: upstream.token.clone(),
            });
            Ok(port)
        }
        Err(error) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            let _ = writeln!(log, "claude-local: startup failed after {:?}: {error:#}", started_at.elapsed());
            Err(anyhow::anyhow!("{error:#}。日志：{}", log_path.display()))
        }
    }
}

/// 本地服务抓 claude.ai 网页（首次写穿缓存的外壳与资源）用的出站代理。
/// 受限地区直连会被 302 到 app-unavailable-in-region；Node 不读系统代理，要显式交给它。
/// 继承的代理变量优先，其次系统代理；只给 `http://` 的 CONNECT 代理（Node 端只会这一种）。
fn upstream_web_proxy() -> Option<String> {
    let inherited = INHERITED_PROXY_VARS
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.trim().is_empty()));
    pick_upstream_web_proxy(
        inherited,
        crate::sysproxy::detect_system_proxy_for_url("https://claude.ai"),
    )
}

fn pick_upstream_web_proxy(inherited: Option<String>, system: Option<String>) -> Option<String> {
    let usable = |value: String| {
        let value = value.trim().to_string();
        value.to_ascii_lowercase().starts_with("http://").then_some(value)
    };
    inherited.and_then(usable).or_else(|| system.and_then(usable))
}

fn flag(enabled: bool) -> &'static str {
    if enabled { "1" } else { "0" }
}

const SIMPLE_CACHE_INITIAL_MAGIC: [u8; 8] = [0x30, 0x5c, 0x72, 0xa7, 0x1b, 0x6d, 0xfb, 0xfc];
const SIMPLE_CACHE_HEADER_LEN: usize = 24;
const COWORK_LOCAL_FILES_CACHE_EVICT_STAMP: &str = ".cowork-local-files-cache-evict-v1";
const COWORK_LOCAL_FILES_CACHE_KEY_NEEDLE: &[u8] =
    b"assets-proxy.anthropic.com/claude-ai/v2/assets/v1/shared-9-";

/// 一次性清理 Electron 磁盘缓存中旧版 `immutable` 的 `shared-9-*.js` 条目，
/// 使本地代理的 Cowork `@` 文件夹热修在首次重启后即刻生效，且保留其余全部 HTTP / V8 缓存。
fn evict_stale_cowork_local_files_cache_once(sets: &[ProfileSet], root: &Path) {
    let stamp = root.join(COWORK_LOCAL_FILES_CACHE_EVICT_STAMP);
    if stamp.exists() {
        return;
    }
    let mut all_ok = true;
    for set in sets {
        for rel in ["Cache/Cache_Data", "Code Cache/js"] {
            let dir = set.data.join(rel);
            if !dir.is_dir() {
                continue;
            }
            if evict_simple_cache_entries_matching(&dir, COWORK_LOCAL_FILES_CACHE_KEY_NEEDLE)
                .is_err()
            {
                all_ok = false;
            }
        }
    }
    if all_ok {
        let _ = write_private(&stamp, b"1\n");
    }
}

fn read_header_prefix(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0usize;
    while total < buf.len() {
        let n = file.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn evict_simple_cache_entries_matching(
    cache_dir: &Path,
    key_needle: &[u8],
) -> std::io::Result<usize> {
    let mut removed = 0usize;
    let mut header = [0u8; 512];
    for entry in fs::read_dir(cache_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.ends_with("_0") {
            continue;
        }
        let path = entry.path();
        let Ok(mut file) = File::open(&path) else {
            continue;
        };
        let Ok(read) = read_header_prefix(&mut file, &mut header) else {
            continue;
        };
        if read < SIMPLE_CACHE_HEADER_LEN || header[..8] != SIMPLE_CACHE_INITIAL_MAGIC {
            continue;
        }
        let version = u32::from_le_bytes(header[8..12].try_into().unwrap());
        if version != 5 {
            continue;
        }
        let key_len = u32::from_le_bytes(header[12..16].try_into().unwrap()) as usize;
        let key_end = SIMPLE_CACHE_HEADER_LEN.saturating_add(key_len).min(read);
        let key = &header[SIMPLE_CACHE_HEADER_LEN..key_end];
        if key.windows(key_needle.len()).any(|w| w == key_needle)
            && fs::remove_file(&path).is_ok()
        {
            removed += 1;
        }
    }
    if removed > 0 {
        let real_index = cache_dir.join("index-dir").join("the-real-index");
        if real_index.exists() {
            let _ = fs::remove_file(real_index);
        }
    }
    Ok(removed)
}

fn local_launch_args(_root: &Path, port: u16, localization: bool) -> Vec<String> {
    // 不传 --disable-http-cache，保留 Chromium HTTP Cache 与 V8 字节码 Code Cache，
    // 由本地代理按资源类型下发 Cache-Control（哈希静态资源 immutable、动态接口与听写补丁脚本 no-store）。
    let mut args = vec![format!("--proxy-server=http://127.0.0.1:{port}")];
    if localization {
        args.push("--lang=zh-CN".into());
    }
    args
}


/// 宿主 `settings.json`（如 Magpie 写入的 `~/.claude-mom/settings.json`）里由 ClaudeMom / 上游模型池
/// 独占、绝不合并进内置 Claude Code `settings.json` 的顶层字段。
const HOST_CODE_SETTINGS_EXCLUDED_TOP_KEYS: &[&str] = &[
    "claudeDesktopLocal",
    "model",
    "modelPicker",
];

/// 宿主 `settings.json` 的 `env` 中属于代理路由 / 鉴权 / 默认模型映射的键：
/// 这些由 ClaudeMom 在启动时按当前上游和本地代理端口控制，不能透传到内置 Claude Code 的 `settings.json`。
const HOST_CODE_SETTINGS_EXCLUDED_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
    "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

/// 独立目录模式下（`codeShareHome = false`）按需软链共享的本地 CLI 资产目录/文件（位于 `~/.claude/<name>`）。
#[cfg(unix)]
const CLI_SHARED_SUBPATHS: &[&str] = &[
    "skills",
    "plugins",
    "agents",
    "commands",
    "hooks",
    "rules",
    "CLAUDE.md",
];

/// 独立目录模式下（`codeShareHome = false`）需与本机 CLI 双向互通的会话状态目录（位于 `~/.claude/<name>`）：
/// 建立软链前先把内置目录已有记录无损合并进 `~/.claude/<name>`，让桌面端 Code 会话可在终端 `claude -r`
/// 实时查看与接管，并共享 `/rewind` 文件快照与任务状态。
///
/// 注意：不软链 `history.jsonl`（Claude Code 以 `O_NOFOLLOW` 打开，软链会报 `ELOOP`）与 `settings.json`
/// （必须保持隔离并由 `merge_code_settings` 过滤代理路由键后同步）。
#[cfg(unix)]
const CLI_MERGED_SESSION_DIRS: &[&str] = &[
    "projects",
    "file-history",
    "sessions",
    "session-env",
    "tasks",
    "todos",
];

/// 按键逐项合并的二级对象段（既避免整块覆盖冲突，也便于 CLI 底座与宿主/Magpie 覆盖层精确叠加）。
const MERGED_OBJECT_SECTIONS: &[&str] = &[
    "env",
    "permissions",
    "enabledPlugins",
    "extraKnownMarketplaces",
    "skillOverrides",
];

/// 目标 `code_dir/settings.json` 的 `env` 中严禁出现的路由覆盖键：
/// Claude Code 读取 `settings.json` 的 `env` 优先级高于进程环境变量，存在这些键会绕过 ClaudeMom 本地代理。
const TARGET_CODE_SETTINGS_FORBIDDEN_ENV_KEYS: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

const SYNCED_CODE_SETTINGS_FILE: &str = "synced-code-settings.json";

/// 内置 Desktop Claude Code 性能默认环境变量（仅在用户 CLI/宿主配置未显式声明时补齐，不覆盖用户选择）：
/// - `MCP_CONNECTION_NONBLOCKING` / `MCP_DISCOVERY_CACHE`：避免冷启动串行阻塞等待 MCP 服务器连接与重复探测；
/// - `CLAUDE_CODE_USE_NATIVE_FILE_SEARCH`：优先走原生文件搜索；
/// - `CLAUDE_CODE_TRANSCRIPT_TAIL_LOAD` / `CLAUDE_CODE_TRANSCRIPT_SLIM_TOOL_RESULTS`：大记录尾读与工具输出瘦身。
const DESKTOP_CODE_DEFAULT_PERF_ENV: &[(&str, &str)] = &[
    ("MCP_CONNECTION_NONBLOCKING", "1"),
    ("MCP_DISCOVERY_CACHE", "1"),
    ("CLAUDE_CODE_USE_NATIVE_FILE_SEARCH", "1"),
    ("CLAUDE_CODE_TRANSCRIPT_TAIL_LOAD", "1"),
    ("CLAUDE_CODE_TRANSCRIPT_SLIM_TOOL_RESULTS", "1"),
];

/// 开启手机遥控（Remote Control）时，内置 Claude Code CLI 必须启用 GrowthBook feature-flag 求值以读取
/// `tengu_ccr_bridge`；以下任一变量都会让 CLI 直接拒接（`remote_control_flags_disabled`）。
/// 本地代理已拦截 `/api/eval*`、`/api/event_logging/*` 与 `/api/v2/rum`，剥离后不会向远端发送遥测，
/// 且仅影响独立目录 `~/.claude-desktop-local/claude-code/settings.json`，不修改终端 `~/.claude/settings.json`。
const REMOTE_CONTROL_CONFLICTING_ENV_KEYS: &[&str] = &[
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "DISABLE_TELEMETRY",
    "DO_NOT_TRACK",
    "CLAUDE_CODE_DISABLE_FEATURE_FLAGS",
    "DISABLE_GROWTHBOOK",
];

fn strip_env_keys(root: &mut Map<String, Value>, keys: &[&str]) {
    let should_remove_env = if let Some(env_map) = root.get_mut("env").and_then(Value::as_object_mut) {
        for key in keys {
            env_map.remove(*key);
        }
        env_map.is_empty()
    } else {
        false
    };
    if should_remove_env {
        root.remove("env");
    }
}

/// Desktop GUI 不渲染终端 CLI 状态栏，过滤仅服务终端状态栏的同步 Hook 避免每次发消息白等 ~65ms。
fn is_cli_only_statusline_hook(hook: &Value) -> bool {
    hook.get("command")
        .and_then(Value::as_str)
        .is_some_and(|cmd| cmd.contains("statusline-activity-hook"))
}

fn apply_desktop_code_perf_defaults(incoming: &mut Map<String, Value>) {
    let env_entry = incoming
        .entry("env".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(env_map) = env_entry.as_object_mut() {
        for (key, value) in DESKTOP_CODE_DEFAULT_PERF_ENV {
            env_map
                .entry((*key).to_string())
                .or_insert_with(|| Value::String((*value).to_string()));
        }
    }

    if let Some(hooks_map) = incoming.get_mut("hooks").and_then(Value::as_object_mut) {
        let mut empty_events = Vec::new();
        for (event, entries_val) in hooks_map.iter_mut() {
            let Some(entries) = entries_val.as_array_mut() else {
                continue;
            };
            for group in entries.iter_mut() {
                if let Some(items) = group.get_mut("hooks").and_then(Value::as_array_mut) {
                    items.retain(|hook| !is_cli_only_statusline_hook(hook));
                }
            }
            entries.retain(|group| {
                group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .is_none_or(|items| !items.is_empty())
            });
            if entries.is_empty() {
                empty_events.push(event.clone());
            }
        }
        for event in empty_events {
            hooks_map.remove(&event);
        }
        if hooks_map.is_empty() {
            incoming.remove("hooks");
        }
    }
}

fn is_secret_like_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    ["TOKEN", "KEY", "SECRET", "PASSWORD", "AUTH"]
        .iter()
        .any(|needle| upper.contains(needle))
}

fn format_conflict_value(key: &str, value: &Value) -> String {
    if is_secret_like_key(key) {
        return "<已隐藏>".to_string();
    }
    let raw = match value {
        Value::String(text) => format!("{text:?}"),
        other => other.to_string(),
    };
    const LIMIT: usize = 72;
    let mut chars = raw.chars();
    let head: String = chars.by_ref().take(LIMIT).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn read_json_object_or_empty(path: &Path, label: &str) -> Result<Map<String, Value>> {
    match fs::read(path) {
        Ok(bytes) => {
            if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
                return Ok(Map::new());
            }
            match serde_json::from_slice::<Value>(&bytes)
                .with_context(|| format!("{label} JSON 解析失败：{}", path.display()))?
            {
                Value::Object(map) => Ok(map),
                _ => bail!("{label} 根节点不是 JSON 对象：{}", path.display()),
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error).with_context(|| format!("读取{label}失败：{}", path.display())),
    }
}

fn read_sync_baseline(path: &Path) -> Map<String, Value> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

fn extract_code_settings_overlay(
    source_map: &Map<String, Value>,
    source_label: &str,
    conflicts: &mut Vec<String>,
) -> Map<String, Value> {
    let mut overlay = Map::new();
    for (key, value) in source_map {
        if HOST_CODE_SETTINGS_EXCLUDED_TOP_KEYS.contains(&key.as_str()) {
            continue;
        }
        match key.as_str() {
            "env" => {
                let Some(env_map) = value.as_object() else {
                    conflicts.push(format!("env：{source_label} 中的 env 不是对象"));
                    continue;
                };
                let mut filtered = Map::new();
                for (env_key, env_value) in env_map {
                    if !HOST_CODE_SETTINGS_EXCLUDED_ENV_KEYS.contains(&env_key.as_str()) {
                        filtered.insert(env_key.clone(), env_value.clone());
                    }
                }
                if !filtered.is_empty() {
                    overlay.insert("env".into(), Value::Object(filtered));
                }
            }
            "permissions" | "enabledPlugins" | "extraKnownMarketplaces" | "skillOverrides" => {
                let Some(obj_map) = value.as_object() else {
                    conflicts.push(format!("{key}：{source_label} 中的 {key} 不是对象"));
                    continue;
                };
                if !obj_map.is_empty() {
                    overlay.insert(key.clone(), Value::Object(obj_map.clone()));
                }
            }
            "modelSettings" => {
                let Some(models_map) = value.as_object() else {
                    conflicts.push(format!("modelSettings：{source_label} 中的 modelSettings 不是对象"));
                    continue;
                };
                let mut filtered_models = Map::new();
                for (model_id, slot_val) in models_map {
                    let Some(slot_map) = slot_val.as_object() else {
                        conflicts.push(format!("modelSettings.{model_id}：{source_label} 中的模型项不是对象"));
                        continue;
                    };
                    let mut filtered_slot = Map::new();
                    for (prop, prop_val) in slot_map {
                        // autoCompactWindow 由 ClaudeMom 的 write_model_compact_windows 独占维护。
                        if prop != "autoCompactWindow" {
                            filtered_slot.insert(prop.clone(), prop_val.clone());
                        }
                    }
                    if !filtered_slot.is_empty() {
                        filtered_models.insert(model_id.clone(), Value::Object(filtered_slot));
                    }
                }
                if !filtered_models.is_empty() {
                    overlay.insert("modelSettings".into(), Value::Object(filtered_models));
                }
            }
            _ => {
                overlay.insert(key.clone(), value.clone());
            }
        }
    }
    overlay
}

/// 将主来源覆盖层（`top`，如 CLI `~/.claude/settings.json`）叠加到底座（`base`，如宿主 `~/.claude-mom/settings.json`）之上：同名非路由键以 `top` 为准。
fn layer_code_settings_overlay(base: &mut Map<String, Value>, top: Map<String, Value>) {
    for (key, value) in top {
        if MERGED_OBJECT_SECTIONS.contains(&key.as_str()) {
            if let Value::Object(top_obj) = value {
                let entry = base.entry(key).or_insert_with(|| Value::Object(Map::new()));
                if let Some(base_obj) = entry.as_object_mut() {
                    for (k, v) in top_obj {
                        base_obj.insert(k, v);
                    }
                } else {
                    *entry = Value::Object(top_obj);
                }
            }
            continue;
        }
        if key == "modelSettings" {
            if let Value::Object(top_models) = value {
                let entry = base.entry(key).or_insert_with(|| Value::Object(Map::new()));
                if let Some(base_models) = entry.as_object_mut() {
                    for (model_id, slot_val) in top_models {
                        if let Value::Object(top_slot) = slot_val {
                            let slot = base_models
                                .entry(model_id)
                                .or_insert_with(|| Value::Object(Map::new()));
                            if let Some(base_slot) = slot.as_object_mut() {
                                for (prop, prop_val) in top_slot {
                                    base_slot.insert(prop, prop_val);
                                }
                            } else {
                                *slot = Value::Object(top_slot);
                            }
                        }
                    }
                } else {
                    *entry = Value::Object(top_models);
                }
            }
            continue;
        }
        base.insert(key, value);
    }
}

fn merge_leaf_entry(
    key: &str,
    target: &mut Map<String, Value>,
    incoming: Option<&Value>,
    base: Option<&Value>,
    next_base: &mut Map<String, Value>,
) {
    match incoming {
        Some(inc) => {
            // CLI / 宿主合并后的非路由偏好作为单一事实来源直接同步到内置目录，
            // 避免 CLI 修改插件开关或偏好后与旧基线/残留值发生启动期误阻断。
            if target.get(key) != Some(inc) {
                target.insert(key.to_string(), inc.clone());
            }
            next_base.insert(key.to_string(), inc.clone());
        }
        None => {
            if let Some(prev) = base
                && target.get(key) == Some(prev)
            {
                // 来源侧已移除该项且本地未改动，同步清理。
                target.remove(key);
            }
        }
    }
}

fn merge_object_section(
    section: &str,
    target_root: &mut Map<String, Value>,
    incoming_map: Option<&Map<String, Value>>,
    base_map: Option<&Map<String, Value>>,
    next_base_root: &mut Map<String, Value>,
    conflicts: &mut Vec<String>,
) {
    let mut keys = BTreeSet::new();
    if let Some(map) = incoming_map {
        keys.extend(map.keys().cloned());
    }
    if let Some(map) = base_map {
        keys.extend(map.keys().cloned());
    }
    if keys.is_empty() {
        return;
    }

    let existed = target_root.contains_key(section);
    let mut target_section = match target_root.get(section) {
        Some(Value::Object(map)) => map.clone(),
        Some(_) => {
            conflicts.push(format!("{section}：本地 settings.json 中的 {section} 不是对象"));
            return;
        }
        None => Map::new(),
    };
    let mut next_base_section = Map::new();

    for key in keys {
        merge_leaf_entry(
            &key,
            &mut target_section,
            incoming_map.and_then(|map| map.get(&key)),
            base_map.and_then(|map| map.get(&key)),
            &mut next_base_section,
        );
    }

    if !target_section.is_empty() {
        target_root.insert(section.to_string(), Value::Object(target_section));
    } else if existed {
        target_root.remove(section);
    }
    if !next_base_section.is_empty() {
        next_base_root.insert(section.to_string(), Value::Object(next_base_section));
    }
}

fn merge_model_settings_section(
    target_root: &mut Map<String, Value>,
    incoming_models: Option<&Map<String, Value>>,
    base_models: Option<&Map<String, Value>>,
    next_base_root: &mut Map<String, Value>,
    conflicts: &mut Vec<String>,
) {
    let mut model_ids = BTreeSet::new();
    if let Some(map) = incoming_models {
        model_ids.extend(map.keys().cloned());
    }
    if let Some(map) = base_models {
        model_ids.extend(map.keys().cloned());
    }
    if model_ids.is_empty() {
        return;
    }

    let existed = target_root.contains_key("modelSettings");
    let mut target_models = match target_root.get("modelSettings") {
        Some(Value::Object(map)) => map.clone(),
        Some(_) => {
            conflicts.push("modelSettings：本地 settings.json 中的 modelSettings 不是对象".to_string());
            return;
        }
        None => Map::new(),
    };
    let mut next_base_models = Map::new();

    for model_id in model_ids {
        let inc_slot = incoming_models
            .and_then(|map| map.get(&model_id))
            .and_then(Value::as_object);
        let base_slot = base_models
            .and_then(|map| map.get(&model_id))
            .and_then(Value::as_object);

        let mut props = BTreeSet::new();
        if let Some(map) = inc_slot {
            props.extend(map.keys().cloned());
        }
        if let Some(map) = base_slot {
            props.extend(map.keys().cloned());
        }
        if props.is_empty() {
            continue;
        }

        let slot_existed = target_models.contains_key(&model_id);
        let mut target_slot = match target_models.get(&model_id) {
            Some(Value::Object(map)) => map.clone(),
            Some(_) => {
                conflicts.push(format!(
                    "modelSettings.{model_id}：本地 settings.json 中的模型项不是对象"
                ));
                continue;
            }
            None => Map::new(),
        };
        let mut next_base_slot = Map::new();

        for prop in props {
            if prop == "autoCompactWindow" {
                continue;
            }
            merge_leaf_entry(
                &prop,
                &mut target_slot,
                inc_slot.and_then(|map| map.get(&prop)),
                base_slot.and_then(|map| map.get(&prop)),
                &mut next_base_slot,
            );
        }

        if !target_slot.is_empty() {
            target_models.insert(model_id.clone(), Value::Object(target_slot));
        } else if slot_existed {
            target_models.remove(&model_id);
        }
        if !next_base_slot.is_empty() {
            next_base_models.insert(model_id, Value::Object(next_base_slot));
        }
    }

    if !target_models.is_empty() {
        target_root.insert("modelSettings".to_string(), Value::Object(target_models));
    } else if existed {
        target_root.remove("modelSettings");
    }
    if !next_base_models.is_empty() {
        next_base_root.insert("modelSettings".to_string(), Value::Object(next_base_models));
    }
}

/// 把内置目录已有会话状态目录（如 `projects/`、`file-history/`）无损合并进 `~/.claude/<name>`：
/// - 目标缺失的文件直接复制（尽量保留原 mtime）；
/// - 同名文件冲突时，`.jsonl`（追加写对话记录）以字节数更大者为准，其余文件以修改时间更新者为准；
///   被覆盖的 `~/.claude` 旧副本先备份进 `overwritten_backup`，绝不丢数据。
#[cfg(unix)]
fn merge_session_dir_into_cli(
    from: &Path,
    to: &Path,
    overwritten_backup: &Path,
) -> Result<()> {
    fs::create_dir_all(to).with_context(|| format!("创建 CLI 会话目录失败：{}", to.display()))?;
    for entry in fs::read_dir(from).with_context(|| format!("读取内置会话目录失败：{}", from.display()))? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let name = entry.file_name();
        let src = entry.path();
        let dst = to.join(&name);
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            merge_session_dir_into_cli(&src, &dst, &overwritten_backup.join(&name))?;
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let copy_preserving_mtime = |src_file: &Path, dst_file: &Path| -> Result<()> {
            let mtime = fs::metadata(src_file).ok().and_then(|m| m.modified().ok());
            fs::copy(src_file, dst_file).with_context(|| {
                format!("合并会话文件失败：{} -> {}", src_file.display(), dst_file.display())
            })?;
            if let Some(mtime) = mtime {
                let _ = fs::File::options()
                    .write(true)
                    .open(dst_file)
                    .and_then(|file| file.set_modified(mtime));
            }
            Ok(())
        };
        if !dst.exists() {
            copy_preserving_mtime(&src, &dst)?;
            continue;
        }
        let Ok(src_meta) = fs::metadata(&src) else { continue };
        let Ok(dst_meta) = fs::metadata(&dst) else { continue };
        if !dst_meta.is_file() {
            continue;
        }
        let is_jsonl = src
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"));
        let should_replace = if is_jsonl {
            src_meta.len() > dst_meta.len()
        } else {
            match (src_meta.modified().ok(), dst_meta.modified().ok()) {
                (Some(s), Some(d)) => s > d,
                _ => false,
            }
        };
        if should_replace {
            let bak = overwritten_backup.join(&name);
            if let Some(parent) = bak.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::copy(&dst, &bak).with_context(|| {
                format!("备份被合并覆盖的 CLI 会话文件失败：{} -> {}", dst.display(), bak.display())
            })?;
            copy_preserving_mtime(&src, &dst)?;
        }
    }
    Ok(())
}

/// Claude Code 对 `.claude.json` 执行原子写+重命名时会替换软链为普通文件；
/// 重建软链前将本地新写出的非空顶层键和 `projects`/`mcpServers` 缺失条目无损并回 `~/.claude.json`，避免状态丢失。
#[cfg(unix)]
fn merge_broken_claude_json_into_host(broken_local: &Path, host_claude_json: &Path) {
    let Ok(local_bytes) = fs::read(broken_local) else { return };
    let Ok(Value::Object(local_obj)) = serde_json::from_slice::<Value>(&local_bytes) else { return };
    if local_obj.is_empty() {
        return;
    }
    let Ok(host_bytes) = fs::read(host_claude_json) else { return };
    let Ok(Value::Object(mut host_obj)) = serde_json::from_slice::<Value>(&host_bytes) else { return };
    let mut changed = false;
    for (key, val) in local_obj {
        match host_obj.get_mut(&key) {
            None => {
                host_obj.insert(key, val);
                changed = true;
            }
            Some(Value::Object(host_sub)) if matches!(key.as_str(), "projects" | "mcpServers") => {
                if let Value::Object(local_sub) = val {
                    for (sub_k, sub_v) in local_sub {
                        if !host_sub.contains_key(&sub_k) {
                            host_sub.insert(sub_k, sub_v);
                            changed = true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if changed && let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(host_obj)) {
        let _ = crate::fsutil::atomic_write(host_claude_json, &bytes);
    }
}

/// 保留最近 `keep` 个 `pre-symlink-*` 备份目录，自动清理更早的历史快照，避免无限堆积。
#[cfg(unix)]
fn prune_old_backup_dirs(backups_root: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(backups_root) else { return };
    let mut dirs: Vec<(String, PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with("pre-symlink-").then(|| (name, e.path()))
        })
        .collect();
    if dirs.len() <= keep {
        return;
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    let remove_count = dirs.len() - keep;
    for (_, path) in dirs.into_iter().take(remove_count) {
        let _ = fs::remove_dir_all(path);
    }
}

/// 独立目录模式下（`codeShareHome = false`），自动将本机 CLI 的 `skills` / `plugins` / `agents` /
/// `commands` / `hooks` / `rules` / `CLAUDE.md`、`~/.claude.json` 以及会话状态目录
/// （`projects` / `file-history` / `sessions` / `session-env` / `tasks` / `todos`）软链共享到内置目录。
///
/// - 全部路径基于当前用户的 `home` 动态拼接，不硬编码机器用户名，换机打包即生效。
/// - 会话目录在建软链前先把内置目录中独有或更新的记录无损合并回 `~/.claude/<name>`，确保 `claude -r`
///   与桌面端双向实时互通、零会话丢失。
/// - 被替换的旧文件/目录均先归档备份到 `code_dir/backups/pre-symlink-<epoch>/`，过期软链自动修正。
#[cfg(unix)]
fn sync_cli_shared_assets(home: &Path, code_dir: &Path) -> Result<()> {
    let cli_dir = home.join(".claude");
    if code_dir == cli_dir {
        return Ok(());
    }
    private_dir(code_dir)?;

    let mut backup_dir: Option<PathBuf> = None;
    let mut ensure_backup_dir = || -> Result<PathBuf> {
        if let Some(dir) = &backup_dir {
            return Ok(dir.clone());
        }
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let candidate = code_dir.join("backups").join(format!("pre-symlink-{epoch}"));
        fs::create_dir_all(&candidate)?;
        prune_old_backup_dirs(&code_dir.join("backups"), 5);
        backup_dir = Some(candidate.clone());
        Ok(candidate)
    };

    let mut pairs: Vec<(&str, PathBuf)> = CLI_SHARED_SUBPATHS
        .iter()
        .map(|name| (*name, cli_dir.join(name)))
        .collect();
    pairs.push((".claude.json", home.join(".claude.json")));

    for (name, source_path) in pairs {
        if !source_path.exists() {
            continue;
        }
        let link_path = code_dir.join(name);
        match fs::symlink_metadata(&link_path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if fs::read_link(&link_path).ok().as_deref() == Some(source_path.as_path()) {
                    continue;
                }
                fs::remove_file(&link_path).with_context(|| {
                    format!("清理过期软链失败：{}", link_path.display())
                })?;
            }
            Ok(_) => {
                if name == ".claude.json" {
                    merge_broken_claude_json_into_host(&link_path, &source_path);
                }
                let dir = ensure_backup_dir()?;
                let mut target_bak = dir.join(name);
                if target_bak.exists() {
                    target_bak = dir.join(format!("{name}-{}", std::process::id()));
                }
                fs::rename(&link_path, &target_bak).with_context(|| {
                    format!(
                        "备份内置目录旧资产失败：{} -> {}",
                        link_path.display(),
                        target_bak.display()
                    )
                })?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("检查内置目录路径失败：{}", link_path.display()));
            }
        }
        std::os::unix::fs::symlink(&source_path, &link_path).with_context(|| {
            format!(
                "创建 CLI 资产软链失败：{} -> {}",
                link_path.display(),
                source_path.display()
            )
        })?;
    }

    for &name in CLI_MERGED_SESSION_DIRS {
        let source_path = cli_dir.join(name);
        let link_path = code_dir.join(name);
        let link_meta = match fs::symlink_metadata(&link_path) {
            Ok(meta) => Some(meta),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("检查内置会话目录路径失败：{}", link_path.display()));
            }
        };
        if name != "projects" && !source_path.exists() && link_meta.is_none() {
            continue;
        }
        if source_path.exists() && !source_path.is_dir() {
            continue;
        }
        if !source_path.exists() {
            if !cli_dir.exists() {
                private_dir(&cli_dir)?;
            }
            private_dir(&source_path)?;
        }
        match link_meta {
            Some(meta) if meta.file_type().is_symlink() => {
                if fs::read_link(&link_path).ok().as_deref() == Some(source_path.as_path()) {
                    continue;
                }
                fs::remove_file(&link_path).with_context(|| {
                    format!("清理过期会话软链失败：{}", link_path.display())
                })?;
            }
            Some(meta) => {
                let dir = ensure_backup_dir()?;
                if meta.is_dir() {
                    let overwritten_bak = dir.join("overwritten-cli").join(name);
                    merge_session_dir_into_cli(&link_path, &source_path, &overwritten_bak)?;
                }
                let mut target_bak = dir.join(name);
                if target_bak.exists() {
                    target_bak = dir.join(format!("{name}-{}", std::process::id()));
                }
                fs::rename(&link_path, &target_bak).with_context(|| {
                    format!(
                        "备份内置目录旧会话目录失败：{} -> {}",
                        link_path.display(),
                        target_bak.display()
                    )
                })?;
            }
            None => {}
        }
        std::os::unix::fs::symlink(&source_path, &link_path).with_context(|| {
            format!(
                "创建 CLI 会话目录软链失败：{} -> {}",
                link_path.display(),
                source_path.display()
            )
        })?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn sync_cli_shared_assets(_home: &Path, _code_dir: &Path) -> Result<()> {
    Ok(())
}

/// 将宿主 `settings.json`（底座，如 Magpie 写入的 `~/.claude-mom/settings.json`）与 CLI `settings.json`
/// （可选主覆盖层，如 `~/.claude/settings.json`，同名非路由键以 CLI 为主）中的非路由 Claude Code
/// 偏好同步到内置 Claude Code 的 `settings.json`（如 `~/.claude-desktop-local/claude-code/settings.json`）。
///
/// - 跳过代理路由 / 鉴权 / 默认模型映射键，避免绕过 ClaudeMom 本地代理。
/// - 非路由偏好以合并来源为准更新到内置目录，不再因目标旧值差异阻断启动；
///   若目标 `settings.json` 包含会覆盖本地代理的禁区路由键或结构损坏，仍拒绝写入并报错。
#[cfg(test)]
fn merge_code_settings(
    cli_settings_path: Option<&Path>,
    host_settings_path: &Path,
    target_settings_path: &Path,
    baseline_path: &Path,
) -> Result<()> {
    merge_code_settings_with_options(
        cli_settings_path,
        host_settings_path,
        target_settings_path,
        baseline_path,
        false,
    )
}

#[cfg(test)]
fn merge_code_settings_with_options(
    cli_settings_path: Option<&Path>,
    host_settings_path: &Path,
    target_settings_path: &Path,
    baseline_path: &Path,
    strip_remote_control_flags: bool,
) -> Result<()> {
    merge_code_settings_with_flags(
        cli_settings_path,
        host_settings_path,
        target_settings_path,
        baseline_path,
        strip_remote_control_flags,
        strip_remote_control_flags,
    )
}

fn merge_code_settings_with_flags(
    cli_settings_path: Option<&Path>,
    host_settings_path: &Path,
    target_settings_path: &Path,
    baseline_path: &Path,
    strip_remote_control_flags: bool,
    strip_nonessential_traffic_flag: bool,
) -> Result<()> {
    let cli_map = match cli_settings_path {
        Some(path) => read_json_object_or_empty(path, "CLI 配置文件")?,
        None => Map::new(),
    };
    let host_map = read_json_object_or_empty(host_settings_path, "宿主配置文件")?;
    let mut target_map = read_json_object_or_empty(target_settings_path, "内置 Claude Code 配置文件")?;
    let original_target = target_map.clone();
    let base_map = read_sync_baseline(baseline_path);

    let mut conflicts = Vec::new();

    if let Some(target_env_val) = target_map.get("env") {
        match target_env_val.as_object() {
            Some(target_env) => {
                for key in TARGET_CODE_SETTINGS_FORBIDDEN_ENV_KEYS {
                    if let Some(val) = target_env.get(*key) {
                        conflicts.push(format!(
                            "env.{key}：本地配置包含 {}，会覆盖 ClaudeMom 本地代理设置，请先移除",
                            format_conflict_value(key, val),
                        ));
                    }
                }
            }
            None => {
                conflicts.push("env：本地 settings.json 中的 env 不是对象".to_string());
            }
        }
    }

    let mut incoming = extract_code_settings_overlay(&host_map, "宿主 settings.json", &mut conflicts);
    let cli_overlay = extract_code_settings_overlay(&cli_map, "CLI settings.json", &mut conflicts);
    layer_code_settings_overlay(&mut incoming, cli_overlay);
    apply_desktop_code_perf_defaults(&mut incoming);
    if strip_remote_control_flags {
        strip_env_keys(&mut incoming, REMOTE_CONTROL_CONFLICTING_ENV_KEYS);
        strip_env_keys(&mut target_map, REMOTE_CONTROL_CONFLICTING_ENV_KEYS);
    } else if strip_nonessential_traffic_flag {
        // 未启用 magpie-artifacts 时剥离 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC，避免 settings.json 中的 "1" 覆盖进程空串导致原生 claude-artifacts MCP 无法挂载。
        strip_env_keys(&mut incoming, &["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]);
        strip_env_keys(&mut target_map, &["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]);
    }
    let mut next_base = Map::new();

    for section in MERGED_OBJECT_SECTIONS {
        merge_object_section(
            section,
            &mut target_map,
            incoming.get(*section).and_then(Value::as_object),
            base_map.get(*section).and_then(Value::as_object),
            &mut next_base,
            &mut conflicts,
        );
    }
    merge_model_settings_section(
        &mut target_map,
        incoming.get("modelSettings").and_then(Value::as_object),
        base_map.get("modelSettings").and_then(Value::as_object),
        &mut next_base,
        &mut conflicts,
    );

    let mut top_keys = BTreeSet::new();
    for key in incoming.keys().chain(base_map.keys()) {
        if !MERGED_OBJECT_SECTIONS.contains(&key.as_str()) && key != "modelSettings" {
            top_keys.insert(key.clone());
        }
    }
    for key in top_keys {
        merge_leaf_entry(
            &key,
            &mut target_map,
            incoming.get(&key),
            base_map.get(&key),
            &mut next_base,
        );
    }

    if !conflicts.is_empty() {
        let sources = match cli_settings_path {
            Some(cli) if cli.exists() => format!("{}、{}", cli.display(), host_settings_path.display()),
            _ => host_settings_path.display().to_string(),
        };
        bail!(
            "合并 Claude Code 配置存在冲突，已中止启动：\n- {}\n请检查 {} 与 {}，解决冲突后重新启动。",
            conflicts.join("\n- "),
            sources,
            target_settings_path.display(),
        );
    }

    if target_map != original_target {
        if let Some(parent) = target_settings_path.parent() {
            private_dir(parent)?;
        }
        crate::fsutil::atomic_write(
            target_settings_path,
            &serde_json::to_vec_pretty(&Value::Object(target_map))?,
        )?;
    }

    if next_base != base_map {
        if next_base.is_empty() {
            let _ = fs::remove_file(baseline_path);
        } else {
            write_private(
                baseline_path,
                &serde_json::to_vec_pretty(&Value::Object(next_base))?,
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
fn merge_host_code_settings(
    host_settings_path: &Path,
    target_settings_path: &Path,
    baseline_path: &Path,
) -> Result<()> {
    merge_code_settings(None, host_settings_path, target_settings_path, baseline_path)
}

/// 独立目录模式下（`codeShareHome = false`），在启动前自动软链共享 CLI 资产目录与 `.claude.json`，
/// 并将 `~/.claude/settings.json` 与宿主 `settings.json` 中的非路由偏好合并到内置目录；
/// 若存在配置冲突则返回错误以阻止带错启动。
fn sync_host_code_settings(root: &Path, config: &ClaudeLocalSettings) -> Result<()> {
    if code_share_home(config) {
        return Ok(());
    }
    let home = home_dir();
    let code_dir = full_code_dir(root);
    sync_cli_shared_assets(&home, &code_dir)?;
    let cli_settings = home.join(".claude").join("settings.json");
    let host_settings = host().state_dir().join("settings.json");
    let target_settings = code_dir.join("settings.json");
    let baseline = root.join(SYNCED_CODE_SETTINGS_FILE);
    let native_code_artifacts = !crate::extensions::is_enabled_in(root, "magpie-artifacts");
    merge_code_settings_with_flags(
        Some(&cli_settings),
        &host_settings,
        &target_settings,
        &baseline,
        config.remote_control,
        config.remote_control || native_code_artifacts,
    )
}

/// 把每个模型的压缩窗口写进 Claude Code 的 `settings.json`。
///
/// Claude Code 支持**逐模型**的压缩设置：`modelSettings.<canonical model>.autoCompactWindow`
/// （100000–1000000，或 `auto`）。它按当前模型解析，所以切模型时会跟着变——正好补上
/// `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 只有一份、进程级的缺口，而且不需要重启。
/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境变量会盖过它，所以我们不设那个变量。
fn write_model_compact_windows(code_dir: &Path, windows: &BTreeMap<String, u64>) -> Result<()> {
    if windows.is_empty() {
        return Ok(());
    }
    let path = code_dir.join("settings.json");
    let mut settings: Value = match fs::read(&path) {
        Ok(bytes) => {
            let parsed: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("{} 不是有效 JSON，跳过写入模型窗口以防覆盖用户配置", path.display()))?;
            if !parsed.is_object() {
                return Ok(());
            }
            parsed
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => return Err(error).with_context(|| format!("无法读取 {}", path.display())),
    };
    let Some(object) = settings.as_object_mut() else {
        return Ok(());
    };
    let entry = object.entry("modelSettings").or_insert_with(|| json!({}));
    // 用户自己写成了别的形状就不动它。
    let Some(models) = entry.as_object_mut() else {
        return Ok(());
    };
    for (model, window) in windows {
        let clamped = (*window).clamp(100_000, 1_000_000);
        let slot = models.entry(model.clone()).or_insert_with(|| json!({}));
        if let Some(fields) = slot.as_object_mut() {
            fields.insert("autoCompactWindow".into(), json!(clamped));
        }
    }
    crate::fsutil::atomic_write(&path, &serde_json::to_vec_pretty(&settings)?)?;
    Ok(())
}

/// 按当前网关声明同步一次逐模型窗口；失败不影响启动。
fn sync_model_compact_windows(root: &Path, config: &ClaudeLocalSettings, upstream: &Upstream) {
    // 共用 ~/.claude 时不往用户自己的 settings.json 里写东西。
    if code_share_home(config) {
        return;
    }
    let _ = write_model_compact_windows(&full_code_dir(root), &upstream.model_windows);
}

/// 把一个已拼好参数/环境变量的 Command 换成另一个可执行文件（MSIX 别名重试用）。
#[cfg(windows)]
fn clone_command_to(command: &Command, program: &Path) -> Command {
    let mut copy = hidden_command(program);
    copy.args(command.get_args());
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => {
                copy.env(key, value);
            }
            None => {
                copy.env_remove(key);
            }
        }
    }
    if let Some(dir) = command.get_current_dir() {
        copy.current_dir(dir);
    }
    copy
}

/// spawn 一个 detached 的 Claude 进程并交给等待线程。
///
/// Windows 的 MSIX 包内路径直接 spawn 可能因重解析点权限失败：若 source 是 MSIX
/// 路径且 `%LOCALAPPDATA%\Microsoft\WindowsApps\claude-desktop.exe` 别名存在，
/// 用别名原样重试一次（不用包激活，环境变量才能传进去）。
/// macOS：经 LaunchServices（`/usr/bin/open -n <Claude.app> --args …`）启动，而不是直接 exec 可执行文件。
///
/// 直接作为本程序的子进程启动时，系统把 Claude 的隐私权限（辅助功能、屏幕录制）记在「负责进程」
/// ——也就是 ClaudeMom / Codex++ 名下：Claude 设置里永远显示「未请求」，电脑控制拿不到权限。
/// `open` 启动的 Claude 父进程是 launchd，权限按 Claude 自己算。`open` 会把自身的环境变量原样转给 Claude，
/// 所以原命令上的增删（代理变量、CLAUDE_CONFIG_DIR 等）照样生效；参数放在 `--args` 后面。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn via_launch_services(command: &Command, app: &Path) -> Command {
    let mut open = Command::new("/usr/bin/open");
    open.arg("-n").arg(app).arg("--args").args(command.get_args());
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => {
                open.env(key, value);
            }
            None => {
                open.env_remove(key);
            }
        }
    }
    open
}

fn spawn_detached(command: &mut Command, source: &Path, failure: &'static str) -> Result<()> {
    #[cfg(target_os = "macos")]
    if source.extension().is_some_and(|extension| extension == "app") && source.is_dir() {
        let output = via_launch_services(command, source)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .context(failure)?;
        ensure!(
            output.status.success(),
            "{failure}：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        return Ok(());
    }
    let _ = source;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match command.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(())
        }
        Err(error) => {
            #[cfg(windows)]
            {
                let local = std::env::var_os("LOCALAPPDATA")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home_dir().join("AppData").join("Local"));
                let alias = local.join(r"Microsoft\WindowsApps\claude-desktop.exe");
                if crate::desktop::is_claude_msix_path(source)
                    && alias != executable(source)
                    && alias.is_file()
                {
                    let mut retry = clone_command_to(command, &alias);
                    retry
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    if let Ok(mut child) = retry.spawn() {
                        std::thread::spawn(move || {
                            let _ = child.wait();
                        });
                        return Ok(());
                    }
                }
            }
            Err(error).context(failure)
        }
    }
}

/// 完整功能模式启动 Claude 前要清掉的代理变量（大小写两套都清，Windows 下环境变量不分大小写）。
const INHERITED_PROXY_VARS: [&str; 6] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// Desktop 只在环境里没有代理变量时，才把 --proxy-server（本地服务）交给内置 Claude Code；
/// 继承来的 HTTPS_PROXY（系统代理、终端里 export 的）会被原样沿用，
/// Claude Code 就绕过本地服务直连官方，拿本地假令牌被拒 401。
fn strip_inherited_proxy(command: &mut Command) {
    for name in INHERITED_PROXY_VARS {
        command.env_remove(name);
    }
}

/// 1P 完整功能模式启动 Claude Desktop 时的环境变量配置。
/// - 保持继承代理已被剥离（由 Desktop 从 `--proxy-server` 自动推导 `HTTPS_PROXY` 并维护 `NO_PROXY`）；
/// - 仅注入 `ANTHROPIC_AUTH_TOKEN` 并移除继承的 `ANTHROPIC_API_KEY`，避免内置 Claude Code CLI 报 Auth conflict 警告；
/// - 注入 `DESKTOP_CODE_DEFAULT_PERF_ENV` 性能默认项（`codeShareHome = true` 共用模式同样生效，仍可由 `extra_env` 或 `~/.claude/settings.json` 覆盖）；
/// - 显式补充本地 CA 证书让内置 Claude Code（ccd）通过 `https://api.anthropic.com` TLS 校验；
/// - 当未启用 `magpie-artifacts` 扩展时，注入 `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` 并置空
///   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` / `DISABLE_TELEMETRY`，使 Claude Code 2.1.355 将本地代理识别为
///   1P 端点并自动启用官方内置 `Artifact` 工具与本地 `/api/eval` 门控（遥测由本地代理完全拦截不外发）。
fn apply_one_p_launch_env(
    command: &mut Command,
    root: &Path,
    port: u16,
    token: &str,
    extra_env: &[(String, String)],
    remote_control: bool,
    native_code_artifacts: bool,
) {
    for (key, value) in DESKTOP_CODE_DEFAULT_PERF_ENV {
        command.env(key, value);
    }
    command
        .env_remove("ANTHROPIC_API_KEY")
        .env("ANTHROPIC_BASE_URL", format!("http://127.0.0.1:{port}"))
        .env("ANTHROPIC_AUTH_TOKEN", token)
        .env("NO_PROXY", "localhost,127.0.0.1")
        .env("no_proxy", "localhost,127.0.0.1");
    let ca_pem = root.join("ca").join("ca.pem");
    if ca_pem.is_file() {
        command.env("NODE_EXTRA_CA_CERTS", &ca_pem);
    }
    for (name, value) in extra_env {
        command.env(name, value);
    }
    if remote_control {
        for name in REMOTE_CONTROL_CONFLICTING_ENV_KEYS {
            command.env_remove(name);
        }
    }
    let has_explicit = |target: &str| {
        extra_env
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case(target))
    };
    if native_code_artifacts {
        if !has_explicit("_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL") {
            command.env("_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL", "1");
        }
        if !has_explicit("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC") || remote_control {
            command.env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "");
        }
        if !has_explicit("DISABLE_TELEMETRY") || remote_control {
            command.env("DISABLE_TELEMETRY", "");
        }
    }
}

fn launch_original(
    source: &Path,
    root: &Path,
    port: Option<u16>,
    localization: bool,
    upstream: Option<&Upstream>,
    share_home: bool,
    three_p: bool,
    cowork: bool,
    builtin_browser: bool,
    quick_write: bool,
    remote_control: bool,
) -> Result<()> {
    let mut command = hidden_command(executable(source));
    for name in [
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_NO_ASAR",
        "NODE_OPTIONS",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    ] {
        command.env_remove(name);
    }
    if let (Some(port), Some(upstream)) = (port, upstream) {
        // 内置 Claude Code 也走本地服务，令牌就是上游的 Key（本地服务按它校验）。
        strip_inherited_proxy(&mut command);
        if let Some(window) = upstream.default_window {
            command.env("CLAUDE_CODE_MAX_CONTEXT_TOKENS", window.to_string());
        }
        if three_p {
            // 第三方模式：Claude 用安装包自带的界面，对话 / Cowork / Code 都由它自己直接调推理网关
            // （就是本地服务），不经代理、也不需要模拟账号。只换 deploymentMode 和 configLibrary。
            let sets = profile_sets();
            apply_real_profile(&sets, root, "3p")?;
            write_gateway_library(&sets, &gateway_config_entry(port, upstream, cowork, builtin_browser))?;
            command.arg(gateway_flag(port));
            if localization {
                command.arg("--lang=zh-CN");
            }
            for (name, value) in &upstream.extra_env {
                command.env(name, value);
            }
            spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")?;
            return Ok(());
        }
        // 完整功能模式直接用真实 Claude profile（无 --user-data-dir），启动前切到 1p 并记录回滚信息。
        let sets = profile_sets();
        apply_real_profile_one_p(&sets, root)?;
        sync_quick_write_preference(&sets, quick_write)?;
        if cowork {
            apply_egress_proxy_config(&sets, port)?;
            evict_stale_cowork_local_files_cache_once(&sets, root);
        } else {
            // 上次带 Cowork 启动留下的配置指着旧端口。
            remove_managed_egress_config_libraries(&sets)?;
        }
        apply_code_dir(&mut command, root, share_home, &home_dir().join(".claude"))?;
        command.args(local_launch_args(root, port, localization));
        apply_one_p_launch_env(
            &mut command,
            root,
            port,
            &upstream.token,
            &upstream.extra_env,
            remote_control,
            !crate::extensions::is_enabled_in(root, "magpie-artifacts"),
        );
    }
    spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")?;
    Ok(())
}

/// 宿主自己的启动方式（Codex++ 的 3p 模式）用：清掉会干扰 Electron / 内置 Claude Code 的继承变量，
/// 按宿主的设置补参数和环境后，以分离进程启动原版 Claude Desktop。
pub fn launch_claude(source: &Path, configure: impl FnOnce(&mut Command)) -> Result<()> {
    let mut command = hidden_command(executable(source));
    for name in [
        "ELECTRON_RUN_AS_NODE",
        "ELECTRON_NO_ASAR",
        "NODE_OPTIONS",
        "CLAUDE_USER_DATA_DIR",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
    ] {
        command.env_remove(name);
    }
    configure(&mut command);
    spawn_detached(&mut command, source, "无法启动原版 Claude Desktop")
}

/// 只停止本程序自己持有的代理进程，不关闭 Claude 或其它实例。
pub fn stop_backend() {
    let runtime = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(mut runtime) = runtime {
        runtime.stdin.take();
        terminate_child(&mut runtime.child, Duration::from_secs(2));
    }
    let root = root_dir();
    reap_stale_proxy(&root);
    reap_orphan_proxies(&root);
}

/// 应用退出时停止本地代理、清理临时写入的 egressProxyUrl 策略；若此时 Claude Desktop 已退出，一并还原真实 profile。
pub fn shutdown_on_exit() {
    stop_backend();
    if let Ok(_guard) = OPERATION.try_lock() {
        let sets = profile_sets();
        let _ = remove_managed_egress_config_libraries(&sets);
        if claude_processes().is_ok_and(|listing| listing.trim().is_empty()) {
            let _ = restore_real_profile(&sets, &root_dir());
        }
    }
}

/// 先礼后兵地结束一个子进程。
fn terminate_child(child: &mut Child, grace: Duration) {
    let deadline = Instant::now() + grace;
    while child.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// 回收上一次运行留下的代理进程。
///
/// 应用崩溃或重启后 `runtime_slot` 是空的，只有 `ready.json` 还记着它的 pid：
/// 不回收就会一直占着端口和内存，还带着旧的 token 与同一个本地 CA 在跑。
pub fn reap_stale_proxy(root: &Path) {
    let Ok(bytes) = fs::read(root.join("ready.json")) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    let Some(pid) = value.get("pid").and_then(Value::as_u64) else {
        return;
    };
    let Ok(pid) = u32::try_from(pid) else { return };
    if pid == 0 || pid == std::process::id() {
        return;
    }
    if !is_our_proxy(pid, root) {
        return;
    }
    terminate_pid(pid, root);
}

/// TERM → 最多等 2 秒（用 `is_our_proxy` 探活）→ 仍活着就 KILL。
/// Windows 没有 TERM/KILL 之分，直接 TerminateProcess 后最多等 2 秒确认。
fn terminate_pid(pid: u32, root: &Path) {
    #[cfg(windows)]
    {
        let _ = root;
        crate::winproc::terminate_process(pid);
        let deadline = Instant::now() + Duration::from_secs(2);
        while process_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        return;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_secs(2);
        while is_our_proxy(pid, root) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        if is_our_proxy(pid, root) {
            let _ = Command::new("/bin/kill")
                .args(["-KILL", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// 回收 `ready.json` 已经不记的遗留代理：重启前没回收成功的会一直占着端口和内存。
/// 只收本目录（root）下的 `proxy.mjs`，排除自己和当前正在跑的 runtime 代理。
#[cfg(target_os = "macos")]
fn reap_orphan_proxies(root: &Path) {
    let output = Command::new("/usr/bin/pgrep")
        .args(["-f", "proxy.mjs"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    let Ok(output) = output else { return };
    let current_child = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .map(|runtime| runtime.child.id());
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let Ok(pid) = line.trim().parse::<u32>() else {
            continue;
        };
        if pid == 0 || pid == std::process::id() || Some(pid) == current_child {
            continue;
        }
        if is_our_proxy(pid, root) {
            terminate_pid(pid, root);
        }
    }
}

#[cfg(windows)]
fn reap_orphan_proxies(root: &Path) {
    let current_child = runtime_slot()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .map(|runtime| runtime.child.id());
    for info in crate::winproc::enumerate_processes() {
        if !info.exe_file.eq_ignore_ascii_case("node.exe") {
            continue;
        }
        let pid = info.process_id;
        if pid == 0 || pid == std::process::id() || Some(pid) == current_child {
            continue;
        }
        if is_our_proxy(pid, root) {
            terminate_pid(pid, root);
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn reap_orphan_proxies(_root: &Path) {}

/// pid 还活着，且命令行就是本目录的 `proxy.mjs`（与 `ready.json` 里的旧记录核对）。
fn is_our_proxy(pid: u32, root: &Path) -> bool {
    #[cfg(windows)]
    {
        return crate::winproc::process_command_line(pid).is_some_and(|command| {
            command.contains("proxy.mjs")
                && command.contains(&root.to_string_lossy().to_string())
        });
    }
    #[cfg(not(windows))]
    {
        let output = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "command="])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        let Ok(output) = output else { return false };
        let command = String::from_utf8_lossy(&output.stdout);
        command.contains("proxy.mjs") && command.contains(&root.to_string_lossy().to_string())
    }
}

pub fn perform(action: &str) -> Result<ClaudeLocalResult> {
    ensure!(
        platform_supported(),
        "原版 Claude 本地模式目前仅支持 macOS 和 Windows"
    );
    ensure!(
        ["launch", "stop", "trust", "untrust", "trust_machine", "prepare", "sync_sessions"]
            .contains(&action),
        "未知的 Claude 本地服务操作"
    );
    let _guard = OPERATION
        .try_lock()
        .map_err(|_| anyhow::anyhow!("另一项 Claude 本地服务操作正在进行"))?;
    let config = host().load_config()?;
    let root = root_dir();
    let source = source_app();
    let mut sync_summary = String::new();
    let mut message = match action {
        "stop" => {
            let port = runtime_status()
                .map(|(port, _, _, _)| port)
                .or_else(|| ready_port(&root));
            stop_backend();
            // 先让 Claude 退出，再还原 profile：Claude 退出时还会回写自己的配置。
            let quit = port.map(quit_claude_with_proxy).transpose()?.unwrap_or(false);
            restore_real_profile(&profile_sets(), &root)?;
            if quit {
                "Claude 本地服务已停止，经它启动的 Claude 已退出。".to_string()
            } else {
                "Claude 本地服务已停止。".to_string()
            }
        }
        "trust" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            trust_ca(&root)?;
            "本地证书已信任。".to_string()
        }
        "untrust" => {
            untrust_ca(&root)?;
            "本地证书已取消信任。".to_string()
        }
        "trust_machine" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            #[cfg(windows)]
            trust_ca_machine(&root)?;
            #[cfg(not(windows))]
            bail!("本机根证书信任仅支持 Windows");
            "本机根证书已信任，Cowork 虚拟机可以使用本地代理。".to_string()
        }
        "prepare" => {
            install_assets(&root)?;
            prepare_ca(&root)?;
            if config.voice_input {
                let node = node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
                prepare_dictation(&root, &node)?;
            }
            "Claude 本地兼容资源已准备，原版应用未修改。".to_string()
        }
        "sync_sessions" => {
            ensure!(
                claude_processes()?.is_empty(),
                "请先完全退出 Claude 再同步会话"
            );
            let sets = profile_sets();
            let main = sets.first().context("无法定位 Claude 的 profile 目录")?;
            let report = crate::session_sync::sync_sessions(
                &main.three_p.join("claude-code-sessions"),
                &[root.join("claude-code-3p"), home_dir().join(".claude")],
                &main.data.join("claude-code-sessions"),
                &full_mode_code_dirs(&root, &config),
                &root.join("backups/session-sync"),
            )?;
            if !report.note.is_empty() {
                report.note.clone()
            } else {
                format!(
                    "已同步会话：3p→完整 {} 个，完整→3p {} 个，更新 {} 个，跳过已删除 {} 个。",
                    report.to_full, report.to_three_p, report.updated, report.skipped_deleted
                )
            }
        }
        "launch" => {
            let (msg, summary) = launch_claude_under_lock(&config, &root, &source)?;
            sync_summary = summary;
            msg
        }
        _ => unreachable!(),
    };
    if action == "launch" {
        write_private(
            &root.join("launch.json"),
            &serde_json::to_vec(
                &json!({"configHash": config_hash(&config), "localMode": config.enabled}),
            )?,
        )?;
    }
    if !sync_summary.is_empty() {
        message = format!("{sync_summary}{message}");
    }
    Ok(ClaudeLocalResult {
        status: status()?,
        message,
    })
}

/// 自动接管检查结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TakeoverOutcome {
    /// 无需接管（功能未开、无外部原版 Claude、已由本地服务接管、或正在执行其它操作）。
    Idle,
    /// 检测到用户直接打开了官方 Claude，但前置条件尚未就绪，跳过接管不打扰用户。
    NotReady { pids: Vec<u32>, reason: String },
    /// 已将外部官方 Claude 优雅关闭并经本地服务重新拉起。
    TakenOver { pids: Vec<u32>, message: String },
}

/// 后台轮询入口：发现用户直接启动的未接管官方 Claude Desktop 时，校验前置条件就绪后优雅关闭并重拉接管。
/// `ignored_pids` 用于冷却期内跳过刚处理失败或前置未就绪的同一批 PID，避免死循环。
pub fn try_takeover_unmanaged_desktop(ignored_pids: &[u32]) -> Result<TakeoverOutcome> {
    if !platform_supported() {
        return Ok(TakeoverOutcome::Idle);
    }
    // 后台常驻托盘时也保持已接管 Desktop 的本地代理连通，与是否开启自动接管无关；
    // 代理存活时仅做无阻塞 try_wait 即返回，不产生进程枚举开销。
    if let Err(error) = recover_exited_proxy_with(&root_dir(), claude_processes) {
        host().diagnostic("claude_local.proxy_recovery_failed", json!({ "message": format!("{error:#}") }));
    }
    let config = host().load_config()?;
    if !config.auto_takeover || !config.enabled {
        return Ok(TakeoverOutcome::Idle);
    }
    let listing = claude_processes()?;
    if listing.is_empty() || has_managed_desktop(&listing) {
        return Ok(TakeoverOutcome::Idle);
    }
    let pids = unmanaged_desktop_pids(&listing);
    if pids.is_empty() || pids.iter().all(|pid| ignored_pids.contains(pid)) {
        return Ok(TakeoverOutcome::Idle);
    }
    let Ok(_guard) = OPERATION.try_lock() else {
        return Ok(TakeoverOutcome::Idle);
    };

    // 加锁后复查一次，避免与用户手点「启动/停止」竞态。
    let config = host().load_config()?;
    if !config.auto_takeover || !config.enabled {
        return Ok(TakeoverOutcome::Idle);
    }
    let listing = claude_processes()?;
    if listing.is_empty() || has_managed_desktop(&listing) {
        return Ok(TakeoverOutcome::Idle);
    }
    let pids = unmanaged_desktop_pids(&listing);
    if pids.is_empty() || pids.iter().all(|pid| ignored_pids.contains(pid)) {
        return Ok(TakeoverOutcome::Idle);
    }

    #[cfg(windows)]
    let candidate = match windows_takeover::candidate(&pids) {
        Ok(identity) => identity,
        Err(error) => return Ok(TakeoverOutcome::NotReady { pids, reason: format!("{error:#}") }),
    };
    let root = root_dir();
    let source = source_app();
    if !source_supported(&source) {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "未定位到 Claude Desktop 安装路径".into(),
        });
    }
    if node_runtime().is_none() {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "未找到可用的 Node.js 运行时".into(),
        });
    }
    match host().preview_upstream(&config) {
        Ok(upstream) if upstream.ready() => {}
        Ok(_) => {
            return Ok(TakeoverOutcome::NotReady {
                pids,
                reason: "当前上游尚未配置完成".into(),
            });
        }
        Err(error) => {
            return Ok(TakeoverOutcome::NotReady {
                pids,
                reason: format!("{error:#}"),
            });
        }
    }
    if !config.three_p_mode && !ca_trusted_uncached(&root, config.cowork) {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "本地证书尚未信任".into(),
        });
    }
    if !config.three_p_mode && config.voice_input && !host().dictation_ready(&config) {
        return Ok(TakeoverOutcome::NotReady {
            pids,
            reason: "本地听写尚未就绪，跳过接管避免中断当前 Claude 会话".into(),
        });
    }

    // Windows 的 WM_CLOSE 可以只隐藏窗口。先核对目标，再请求退出。
    #[cfg(windows)]
    {
        if let Err(error) = windows_takeover::request_exit(&pids, candidate, &source) {
            return Ok(TakeoverOutcome::NotReady { pids, reason: format!("{error:#}") });
        }
        let now = host().load_config()?;
        if !now.enabled || !now.auto_takeover || config_hash(&now) != config_hash(&config) {
            bail!("接管过程中设置发生变化，取消本次重启");
        }
    }
    #[cfg(not(windows))]
    if !gracefully_close_desktop_pids(&pids, Duration::from_secs(4))? {
        bail!("原版 Claude 未在 4 秒内退出，跳过本次自动接管");
    }
    let (mut message, sync_summary) = launch_claude_under_lock(&config, &root, &source)?;
    write_private(
        &root.join("launch.json"),
        &serde_json::to_vec(
            &json!({"configHash": config_hash(&config), "localMode": config.enabled}),
        )?,
    )?;
    if !sync_summary.is_empty() {
        message = format!("{sync_summary}{message}");
    }
    Ok(TakeoverOutcome::TakenOver { pids, message })
}

fn run_prelaunch_session_tasks(config: &ClaudeLocalSettings, root: &Path) -> String {
    let mut sync_summary = String::new();
    if config.session_sync {
        let sets = profile_sets();
        if let Some(main) = sets.first() {
            let three_p_sessions = main.three_p.join("claude-code-sessions");
            // 1P 共用 ~/.claude 且本机没有 3P 会话目录时，无需在每次启动时扫描并写空 Claude-3p/claude-code-sessions。
            let skip_redundant_3p_sync =
                !config.three_p_mode && code_share_home(config) && !three_p_sessions.is_dir();
            if !skip_redundant_3p_sync {
                // 把 ~/.claude 放在 three_p_configs 首位，共用模式与 1P 指向同一目录时 paths_same_file 零 I/O 短路，
                // 不再向闲置的 claude-code-3p 目录重复复制数 MB 会话记录。
                match crate::session_sync::sync_sessions(
                    &three_p_sessions,
                    &[home_dir().join(".claude"), root.join("claude-code-3p")],
                    &main.data.join("claude-code-sessions"),
                    &full_mode_code_dirs(root, config),
                    &root.join("backups/session-sync"),
                ) {
                    Ok(report) if report.to_full + report.to_three_p + report.updated > 0 => {
                        sync_summary = format!(
                            "已同步会话：3p→完整 {} 个，完整→3p {} 个，更新 {} 个。",
                            report.to_full, report.to_three_p, report.updated
                        );
                    }
                    Ok(_) => {}
                    Err(error) => {
                        let _ = crate::host::diagnostic(
                            "claude_session_sync.launch_failed",
                            serde_json::json!({"error": format!("{error:#}")}),
                        );
                    }
                }
            }
        }
    }
    // 命令行建的会话登记进 Desktop 列表：从 Code 页签实际用的目录里找（共用时就是 ~/.claude）。
    if config.enabled && config.import_cli_sessions {
        let code_dir = if code_share_home(config) {
            home_dir().join(".claude")
        } else {
            full_code_dir(root)
        };
        let sets = profile_sets();
        if let Some(main) = sets.first() {
            let sessions = crate::cli_import::full_mode_sessions_dir(&main.data);
            match crate::cli_import::import_cli_sessions(&code_dir, &sessions) {
                Ok(report) if report.imported > 0 => {
                    sync_summary.push_str(&format!("已把 {} 个命令行会话加进会话列表。", report.imported));
                }
                Ok(_) => {}
                Err(error) => {
                    let _ = crate::host::diagnostic(
                        "claude_local.import_cli_sessions_failed",
                        serde_json::json!({"error": format!("{error:#}")}),
                    );
                }
            }
        }
    }
    sync_summary
}

fn launch_claude_under_lock(
    config: &ClaudeLocalSettings,
    root: &Path,
    source: &Path,
) -> Result<(String, String)> {
    ensure!(
        source_supported(source),
        "未安装 Claude Desktop，请先安装官方应用"
    );
    ensure!(
        claude_processes()?.is_empty(),
        "Claude 正在运行，请先完全退出，再从这里启动以应用本地模式"
    );
    // 独立目录模式下先完成 CLI 资产/会话目录合并软链与 settings.json 合并，
    // 让紧随其后的 session_sync 与 cli_import 立即基于统一的 `~/.claude/projects` 工作。
    if config.enabled {
        sync_host_code_settings(root, config)?;
    }
    if !config.enabled {
        let sync_summary = run_prelaunch_session_tasks(config, root);
        stop_backend();
        // 切回 3p 前先恢复真实 profile（宿主重写 configLibrary 前，顺序不能反）。
        restore_real_profile(&profile_sets(), root)?;
        host().launch_three_p(source, root, config)?;
        return Ok(("已启动原版 Claude Desktop 的 3p 模式。".to_string(), sync_summary));
    }

    // 会话同步/CLI 导入与资产安装、证书校验、Node 探测互不重叠，并行执行压缩启动关键路径。
    let (sync_summary, prep_result): (String, Result<PathBuf>) = std::thread::scope(|scope| {
        let session_job = scope.spawn(|| run_prelaunch_session_tasks(config, root));
        let prep = (|| -> Result<PathBuf> {
            install_assets(root)?;
            prepare_ca(root)?;
            // 第三方模式下 Claude 不经代理、不解密 HTTPS，证书用不上。
            ensure!(
                config.three_p_mode || ca_trusted_uncached(root, config.cowork),
                "请先点击“信任本地证书”，完成系统授权后再启动"
            );
            node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")
        })();
        let summary = session_job.join().unwrap_or_default();
        (summary, prep)
    });
    let node = prep_result?;
    if config.voice_input && !config.three_p_mode {
        prepare_dictation(root, &node)?;
    }
    let upstream = host().prepare_upstream(config)?;
    sync_model_compact_windows(root, config, &upstream);
    let port = start_backend(root, &node, config, &upstream, None)?;
    if let Err(error) = launch_original(
        source,
        root,
        Some(port),
        config.localization,
        Some(&upstream),
        code_share_home(config),
        config.three_p_mode,
        config.cowork,
        config.builtin_browser,
        config.quick_write,
        config.remote_control,
    ) {
        stop_backend();
        let _ = restore_real_profile(&profile_sets(), root);
        return Err(error);
    }
    let message = if config.three_p_mode {
        "已用第三方模式启动 Claude Desktop，推理走本地服务。".to_string()
    } else {
        "已通过本地兼容服务启动原版 Claude Desktop。".to_string()
    };
    Ok((message, sync_summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "macos")]
    fn exited_proxy_recovers_on_the_attached_port_only_with_unchanged_config() {
        // Host 为进程级单例，单独拉起子测试进程并使用隔离的最小网页资源，避免受并行测试或本机 Claude 安装状态影响。
        const CHILD: &str = "CLAUDE_LOCAL_RECOVERY_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let resources = tempfile::tempdir().unwrap();
            let web = resources.path().join("ion-dist");
            fs::create_dir(&web).unwrap();
            fs::write(
                web.join("index.html"),
                r#"<html data-build-id="recovery-test"><head></head><body></body></html>"#,
            )
            .unwrap();
            let status = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "backend::tests::exited_proxy_recovers_on_the_attached_port_only_with_unchanged_config",
                ])
                .env("CLAUDE_LOCAL_TEST_DESKTOP_RESOURCES", resources.path())
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let Some(node) = node_runtime() else { return };
        struct TestHost {
            state: PathBuf,
            config: Mutex<ClaudeLocalSettings>,
            upstream: Upstream,
        }
        impl crate::Host for TestHost {
            fn state_dir(&self) -> PathBuf { self.state.clone() }
            fn ca_name(&self) -> &str { "ClaudeMom Test CA" }
            fn load_config(&self) -> Result<ClaudeLocalSettings> { Ok(self.config.lock().unwrap().clone()) }
            fn save_config(&self, config: &ClaudeLocalSettings) -> Result<()> {
                *self.config.lock().unwrap() = config.clone();
                Ok(())
            }
            fn preview_upstream(&self, _: &ClaudeLocalSettings) -> Result<Upstream> { Ok(self.upstream.clone()) }
            fn prepare_upstream(&self, _: &ClaudeLocalSettings) -> Result<Upstream> { Ok(self.upstream.clone()) }
            fn dictation_ready(&self, _: &ClaudeLocalSettings) -> bool { false }
            fn prepare_dictation_service(&self) -> Result<()> { Ok(()) }
        }
        let directory = tempfile::tempdir().unwrap();
        let config = ClaudeLocalSettings { enabled: true, voice_input: false, ..Default::default() };
        let upstream = Upstream {
            root: "http://127.0.0.1:1".into(), default_model: "test-model".into(),
            token: "test-token".into(), ..Default::default()
        };
        assert!(crate::install_host(std::sync::Arc::new(TestHost {
            state: directory.path().to_path_buf(), config: Mutex::new(config.clone()), upstream: upstream.clone(),
        })));
        struct Cleanup;
        impl Drop for Cleanup {
            fn drop(&mut self) { stop_backend(); }
        }
        let _cleanup = Cleanup;
        let root = root_dir();
        install_assets(&root).unwrap();
        prepare_ca(&root).unwrap();
        let port = start_backend(&root, &node, &config, &upstream, None).unwrap();
        let attached = format!("1 /Applications/Claude.app/Contents/MacOS/Claude {}", proxy_flag(port));
        let old_pid = runtime_slot().lock().unwrap().as_ref().unwrap().child.id();
        // 存活期间不应触发进程枚举回调
        recover_exited_proxy_with(&root, || panic!("live proxy must not enumerate processes")).unwrap();
        assert_eq!(runtime_slot().lock().unwrap().as_ref().unwrap().child.id(), old_pid);
        {
            let mut slot = runtime_slot().lock().unwrap();
            let child = &mut slot.as_mut().unwrap().child;
            child.kill().unwrap();
            child.wait().unwrap();
        }
        let operation = OPERATION.lock().unwrap();
        recover_exited_proxy(&root, &attached).unwrap();
        assert!(runtime_status().is_none());
        assert!(runtime_slot().lock().unwrap().is_some());
        drop(operation);
        let changed = ClaudeLocalSettings { localization: !config.localization, ..config.clone() };
        host().save_config(&changed).unwrap();
        recover_exited_proxy(&root, &attached).unwrap();
        assert!(runtime_slot().lock().unwrap().is_none());
        host().save_config(&config).unwrap();
        start_backend(&root, &node, &config, &upstream, Some(port)).unwrap();
        let old_pid = runtime_slot().lock().unwrap().as_ref().unwrap().child.id();
        {
            let mut slot = runtime_slot().lock().unwrap();
            let child = &mut slot.as_mut().unwrap().child;
            child.kill().unwrap();
            child.wait().unwrap();
        }
        recover_exited_proxy(&root, &attached).unwrap();
        let recovered = runtime_status().unwrap();
        assert_eq!(recovered.0, port);
        assert_ne!(runtime_slot().lock().unwrap().as_ref().unwrap().child.id(), old_pid);
        assert!(root.join("proxy.previous.log").is_file());
        // 冷却窗内（< 60s）再次退出不得循环重启
        {
            let mut slot = runtime_slot().lock().unwrap();
            let child = &mut slot.as_mut().unwrap().child;
            child.kill().unwrap();
            child.wait().unwrap();
        }
        recover_exited_proxy(&root, &attached).unwrap();
        assert!(runtime_slot().lock().unwrap().is_none());
        // 稳定运行超过冷却窗后（模拟 restart_not_before 已过期）再次偶发退出可继续恢复
        start_backend(&root, &node, &config, &upstream, Some(port)).unwrap();
        {
            let mut slot = runtime_slot().lock().unwrap();
            let runtime = slot.as_mut().unwrap();
            runtime.auto_recovered = true;
            runtime.restart_not_before = Instant::now() - Duration::from_secs(1);
            runtime.child.kill().unwrap();
            runtime.child.wait().unwrap();
        }
        recover_exited_proxy(&root, &attached).unwrap();
        assert_eq!(runtime_status().unwrap().0, port);
    }

    #[test]
    fn upstream_web_proxy_prefers_inherited_then_system_and_only_http() {
        let some = |value: &str| Some(value.to_string());
        assert_eq!(pick_upstream_web_proxy(some("http://10.0.0.1:8080"), some("http://127.0.0.1:7897")), some("http://10.0.0.1:8080"));
        assert_eq!(pick_upstream_web_proxy(None, some(" http://127.0.0.1:7897 ")), some("http://127.0.0.1:7897"));
        // socks 代理 Node 端不支持：跳过继承的，退回系统代理；都不行就直连。
        assert_eq!(pick_upstream_web_proxy(some("socks5://127.0.0.1:7898"), some("http://127.0.0.1:7897")), some("http://127.0.0.1:7897"));
        assert_eq!(pick_upstream_web_proxy(some("socks5://127.0.0.1:7898"), None), None);
        assert_eq!(pick_upstream_web_proxy(None, None), None);
    }

    #[test]
    fn dictation_asset_preparation_passes_detected_proxy_to_supported_node() {
        let mut command = Command::new("node");
        set_node_proxy_environment(&mut command, Some("http://proxy.example.test:3128"), true);
        assert_eq!(
            command
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            ["--use-env-proxy"],
        );
        let environment = command
            .get_envs()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.map(|value| value.to_string_lossy().into_owned()),
                )
            })
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(environment.get("HTTP_PROXY").and_then(Option::as_deref), Some("http://proxy.example.test:3128"));
        assert_eq!(environment.get("HTTPS_PROXY").and_then(Option::as_deref), Some("http://proxy.example.test:3128"));
    }

    /// Desktop 更新（app.asar 变了）算配置变化：本地服务要重启才能换上新的官方页面。
    #[test]
    fn desktop_update_changes_the_config_hash() {
        let config = ClaudeLocalSettings::default();
        let before = hash_with_desktop(&config, Value::Null, Some((100, 1)));
        assert_eq!(before, hash_with_desktop(&config, Value::Null, Some((100, 1))));
        assert_ne!(before, hash_with_desktop(&config, Value::Null, Some((100, 2))), "修改时间变了");
        assert_ne!(before, hash_with_desktop(&config, Value::Null, Some((101, 1))), "大小变了");
    }

    /// macOS 经 open 启动：参数原样放在 --args 后，环境变量的增删照搬（open 会转给 Claude）。
    #[test]
    fn launch_services_command_keeps_args_and_env_changes() {
        let mut command = Command::new("/Applications/Claude.app/Contents/MacOS/Claude");
        command
            .args(["--proxy-server=http://127.0.0.1:4321", "--lang=zh-CN"])
            .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:4321")
            .env_remove("HTTPS_PROXY");
        let open = via_launch_services(&command, Path::new("/Applications/Claude.app"));
        assert_eq!(open.get_program(), "/usr/bin/open");
        let args: Vec<_> = open.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(
            args,
            ["-n", "/Applications/Claude.app", "--args", "--proxy-server=http://127.0.0.1:4321", "--lang=zh-CN"]
        );
        let envs: Vec<_> = open
            .get_envs()
            .map(|(key, value)| (key.to_string_lossy().into_owned(), value.map(|value| value.to_string_lossy().into_owned())))
            .collect();
        assert!(envs.contains(&("ANTHROPIC_BASE_URL".into(), Some("http://127.0.0.1:4321".into()))));
        assert!(envs.contains(&("HTTPS_PROXY".into(), None)), "删掉的变量也要在 open 上删掉");
    }

    /// 共用 ~/.claude：不设 CLAUDE_CONFIG_DIR（还要删掉继承的），旧的会话记录只补 projects/ 里缺的。
    #[test]
    fn sharing_home_drops_config_dir_and_merges_only_missing_transcripts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("state/claude-local");
        let legacy = root.join("claude-code");
        fs::create_dir_all(legacy.join("projects/p1")).unwrap();
        fs::write(legacy.join("projects/p1/old.jsonl"), "from-full-mode").unwrap();
        fs::write(legacy.join("projects/p1/both.jsonl"), "full-copy").unwrap();
        fs::write(legacy.join("settings.json"), "{}").unwrap();
        let home = temp.path().join("home/.claude");
        fs::create_dir_all(home.join("projects/p1")).unwrap();
        fs::write(home.join("projects/p1/both.jsonl"), "cli-copy").unwrap();

        let mut command = Command::new("claude");
        command.env("CLAUDE_CONFIG_DIR", "/inherited");
        apply_code_dir(&mut command, &root, true, &home).unwrap();
        let config_dir: Vec<_> = command
            .get_envs()
            .filter(|(key, _)| key.to_string_lossy() == "CLAUDE_CONFIG_DIR")
            .collect();
        assert_eq!(config_dir.len(), 1);
        assert!(config_dir[0].1.is_none(), "共用时要删掉 CLAUDE_CONFIG_DIR");
        assert_eq!(fs::read_to_string(home.join("projects/p1/old.jsonl")).unwrap(), "from-full-mode");
        assert_eq!(fs::read_to_string(home.join("projects/p1/both.jsonl")).unwrap(), "cli-copy", "不覆盖命令行的");
        assert!(!home.join("settings.json").exists(), "只动 projects/，不碰用户的 settings.json");

        let mut isolated = Command::new("claude");
        apply_code_dir(&mut isolated, &root, false, &home).unwrap();
        let value = isolated
            .get_envs()
            .find(|(key, _)| key.to_string_lossy() == "CLAUDE_CONFIG_DIR")
            .and_then(|(_, value)| value.map(|value| value.to_owned()));
        assert_eq!(value, Some(full_code_dir(&root).into_os_string()), "独立模式照旧");
    }

    #[test]
    fn code_share_home_is_optional_in_stored_settings() {
        let old: ClaudeLocalSettings = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert_eq!(old.code_share_home, None, "老配置没有这一项，按宿主默认");
        assert!(serde_json::to_value(&old).unwrap().get("codeShareHome").is_none());
        let on: ClaudeLocalSettings = serde_json::from_value(json!({"codeShareHome": true})).unwrap();
        assert_eq!(on.code_share_home, Some(true));
    }

    /// 共享会话目录：旧位置的会话记录补进共享目录，已有的文件不覆盖，原文件保留。
    #[test]
    fn legacy_full_code_dir_merges_missing_files_only() {
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp.path().join("state/claude-local/claude-code");
        let shared = temp.path().join("shared/claude-code");
        fs::create_dir_all(legacy.join("projects/p1")).unwrap();
        fs::write(legacy.join("projects/p1/a.jsonl"), "from-codex").unwrap();
        fs::write(legacy.join("projects/p1/b.jsonl"), "old-b").unwrap();
        fs::create_dir_all(shared.join("projects/p1")).unwrap();
        fs::write(shared.join("projects/p1/b.jsonl"), "newer-b").unwrap();

        merge_legacy_full_code_dir(&legacy, &shared);
        assert_eq!(fs::read_to_string(shared.join("projects/p1/a.jsonl")).unwrap(), "from-codex");
        assert_eq!(fs::read_to_string(shared.join("projects/p1/b.jsonl")).unwrap(), "newer-b", "不覆盖");
        assert!(legacy.join("projects/p1/a.jsonl").exists(), "原文件保留");
        // 不存在的旧目录、同一目录都直接跳过。
        merge_legacy_full_code_dir(&temp.path().join("missing"), &shared);
        merge_legacy_full_code_dir(&shared, &shared);
    }

    #[test]
    fn model_compact_windows_merge_into_settings_and_clamp() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("claude-code");
        fs::create_dir_all(&dir).unwrap();
        // 已有设置（含用户自己的键）必须保留
        fs::write(dir.join("settings.json"), br#"{"theme":"dark","modelSettings":{"other":{"autoCompactWindow":300000}}}"#).unwrap();

        let windows = BTreeMap::from([
            ("relay/gpt-6.1-sol".to_string(), 1_100_000),
            ("relay/small".to_string(), 128_000),
        ]);
        write_model_compact_windows(&dir, &windows).unwrap();

        let settings: Value =
            serde_json::from_slice(&fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(settings["theme"], "dark");
        assert_eq!(settings["modelSettings"]["other"]["autoCompactWindow"], 300_000);
        assert_eq!(settings["modelSettings"]["relay/gpt-6.1-sol"]["autoCompactWindow"], 1_000_000);
        assert_eq!(settings["modelSettings"]["relay/small"]["autoCompactWindow"], 128_000);
    }

    #[test]
    fn host_code_settings_merge_updates_cleanly_and_filters_routing_keys() {
        let temp = tempfile::tempdir().unwrap();
        let host_settings = temp.path().join("host-settings.json");
        let code_dir = temp.path().join("claude-code");
        let target_settings = code_dir.join("settings.json");
        let baseline = temp.path().join("synced-code-settings.json");
        fs::create_dir_all(&code_dir).unwrap();

        fs::write(
            &target_settings,
            serde_json::to_vec_pretty(&json!({
                "theme": "dark",
                "modelSettings": {
                    "claude-sonnet-5-5": { "autoCompactWindow": 400000 }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. 首次合并：应同步非路由项、过滤路由/默认模型项、保留本地 autoCompactWindow 与 theme。
        fs::write(
            &host_settings,
            serde_json::to_vec_pretty(&json!({
                "claudeDesktopLocal": { "codeShareHome": false },
                "model": "joycode/gpt-6.2-sol",
                "modelPicker": { "options": [] },
                "advisorModel": "joycode/gpt-6.2-astra",
                "effortLevel": "xhigh",
                "permissions": { "defaultMode": "auto" },
                "modelSettings": {
                    "claude-sonnet-5-5": { "effortLevel": "xhigh", "autoCompactWindow": 200000 }
                },
                "env": {
                    "ANTHROPIC_BASE_URL": "http://127.0.0.1:3425",
                    "ANTHROPIC_AUTH_TOKEN": "magpie-secret",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "joycode/gpt-6.2-sol",
                    "CLAUDE_CODE_AUTO_MODE_MODEL": "joycode/deepseek-v4.1-flash[1m]",
                    "CLAUDE_CODE_AUTO_MODE_SERVER": "0",
                    "ENABLE_TOOL_SEARCH": "true"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        merge_host_code_settings(&host_settings, &target_settings, &baseline).unwrap();
        let merged: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(merged["theme"], "dark");
        assert!(merged.get("claudeDesktopLocal").is_none());
        assert!(merged.get("model").is_none());
        assert!(merged.get("modelPicker").is_none());
        assert_eq!(merged["advisorModel"], "joycode/gpt-6.2-astra");
        assert_eq!(merged["effortLevel"], "xhigh");
        assert_eq!(merged["permissions"]["defaultMode"], "auto");
        assert_eq!(merged["modelSettings"]["claude-sonnet-5-5"]["autoCompactWindow"], 400000);
        assert_eq!(merged["modelSettings"]["claude-sonnet-5-5"]["effortLevel"], "xhigh");
        assert_eq!(merged["env"]["CLAUDE_CODE_AUTO_MODE_MODEL"], "joycode/deepseek-v4.1-flash[1m]");
        assert_eq!(merged["env"]["CLAUDE_CODE_AUTO_MODE_SERVER"], "0");
        assert_eq!(merged["env"]["ENABLE_TOOL_SEARCH"], "true");
        assert!(merged["env"].get("ANTHROPIC_BASE_URL").is_none());
        assert!(merged["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());
        assert!(merged["env"].get("ANTHROPIC_DEFAULT_OPUS_MODEL").is_none());

        // 2. Magpie 更新字段且本地未手改：应平滑更新，不报假冲突；Magpie 删掉的字段也应同步移除。
        fs::write(
            &host_settings,
            serde_json::to_vec_pretty(&json!({
                "claudeDesktopLocal": { "codeShareHome": false },
                "effortLevel": "high",
                "env": {
                    "CLAUDE_CODE_AUTO_MODE_MODEL": "zhipu/glm-5.4[1m]"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        merge_host_code_settings(&host_settings, &target_settings, &baseline).unwrap();
        let updated: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(updated["effortLevel"], "high");
        assert!(updated.get("advisorModel").is_none());
        assert!(updated.get("permissions").is_none());
        assert_eq!(updated["env"]["CLAUDE_CODE_AUTO_MODE_MODEL"], "zhipu/glm-5.4[1m]");
        assert!(updated["env"].get("CLAUDE_CODE_AUTO_MODE_SERVER").is_none());
        assert_eq!(updated["modelSettings"]["claude-sonnet-5-5"]["autoCompactWindow"], 400000);
        assert!(updated["modelSettings"]["claude-sonnet-5-5"].get("effortLevel").is_none());
    }

    #[test]
    fn host_code_settings_merge_overwrites_stale_preferences_and_blocks_proxy_hijack_keys() {
        let temp = tempfile::tempdir().unwrap();
        let host_settings = temp.path().join("host-settings.json");
        let target_settings = temp.path().join("target-settings.json");
        let baseline = temp.path().join("synced-code-settings.json");

        // 场景 A：目标文件已有旧值且尚无基线 -> 直接以来源为准覆盖同步，不误阻断启动；目标独有键仍保留。
        fs::write(
            &target_settings,
            serde_json::to_vec_pretty(&json!({
                "theme": "dark",
                "effortLevel": "low",
                "enabledPlugins": {
                    "frontend-design@claude-plugins-official": true
                },
                "env": {
                    "CLAUDE_CODE_AUTO_MODE_MODEL": "manual/local-classifier"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            &host_settings,
            serde_json::to_vec_pretty(&json!({
                "effortLevel": "xhigh",
                "enabledPlugins": {
                    "frontend-design@claude-plugins-official": false
                },
                "env": {
                    "CLAUDE_CODE_AUTO_MODE_MODEL": "joycode/deepseek-v4.1-flash[1m]"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        merge_host_code_settings(&host_settings, &target_settings, &baseline).unwrap();
        let synced: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(synced["theme"], "dark");
        assert_eq!(synced["effortLevel"], "xhigh");
        assert_eq!(synced["enabledPlugins"]["frontend-design@claude-plugins-official"], false);
        assert_eq!(synced["env"]["CLAUDE_CODE_AUTO_MODE_MODEL"], "joycode/deepseek-v4.1-flash[1m]");
        assert!(baseline.exists());

        // 场景 B：目标文件含 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN -> 报代理劫持冲突且脱敏 token，且不改写目标。
        let forbidden_target = serde_json::to_vec_pretty(&json!({
            "env": {
                "ANTHROPIC_BASE_URL": "http://127.0.0.1:3425",
                "ANTHROPIC_AUTH_TOKEN": "super-secret-value"
            }
        }))
        .unwrap();
        fs::write(&target_settings, &forbidden_target).unwrap();
        fs::write(&host_settings, b"{}").unwrap();

        let err = merge_host_code_settings(&host_settings, &target_settings, &baseline).unwrap_err();
        let msg = format!("{err:#}");
        assert!(msg.contains("env.ANTHROPIC_BASE_URL"), "应拦截路由覆盖键: {msg}");
        assert!(msg.contains("env.ANTHROPIC_AUTH_TOKEN"), "应拦截鉴权覆盖键: {msg}");
        assert!(!msg.contains("super-secret-value"), "报错文案不得回显敏感凭据: {msg}");
        assert_eq!(fs::read(&target_settings).unwrap(), forbidden_target, "拦截时不得改写目标文件");
    }

    #[test]
    fn dual_source_code_settings_merge_prefers_cli_over_host_and_keeps_host_extras() {
        let temp = tempfile::tempdir().unwrap();
        let cli_settings = temp.path().join("cli-settings.json");
        let host_settings = temp.path().join("host-settings.json");
        let target_settings = temp.path().join("target-settings.json");
        let baseline = temp.path().join("synced-code-settings.json");

        // 模拟目标目录残留旧的插件开启状态（基线缺失）
        fs::write(
            &target_settings,
            serde_json::to_vec_pretty(&json!({
                "enabledPlugins": {
                    "frontend-design@claude-plugins-official": true
                }
            }))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            &cli_settings,
            serde_json::to_vec_pretty(&json!({
                "enabledPlugins": {
                    "rainy-window@claude-code-themes": true,
                    "frontend-design@claude-plugins-official": false
                },
                "permissions": {
                    "allow": ["Bash(git *)"],
                    "deny": ["Read(./.env)"]
                },
                "statusLine": { "type": "command", "command": "bash ~/.claude/statusline.sh" },
                "effortLevel": "high",
                "env": {
                    "ANTHROPIC_BASE_URL": "https://relay.example.com",
                    "ANTHROPIC_AUTH_TOKEN": "cli-secret",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-opus",
                    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME": "claude-opus",
                    "HTTPS_PROXY": "http://127.0.0.1:1082",
                    "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1",
                    "MCP_TIMEOUT": "5000",
                    "CLAUDE_CODE_AUTO_MODE_SERVER": "0"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            &host_settings,
            serde_json::to_vec_pretty(&json!({
                "claudeDesktopLocal": { "codeShareHome": false },
                "advisorModel": "joycode/gpt-6.2-astra",
                "effortLevel": "xhigh",
                "permissions": { "defaultMode": "auto" },
                "statusLine": { "type": "command", "command": "/Applications/magpie.app/Contents/MacOS/magpie statusline" },
                "env": {
                    "ANTHROPIC_BASE_URL": "http://127.0.0.1:3425",
                    "CLAUDE_CODE_AUTO_MODE_MODEL": "joycode/deepseek-v4.1-flash[1m]"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        merge_code_settings(Some(&cli_settings), &host_settings, &target_settings, &baseline).unwrap();
        let merged: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        // CLI 配置优先，且直接覆盖内置目录里残留的旧插件开关
        assert_eq!(merged["enabledPlugins"]["rainy-window@claude-code-themes"], true);
        assert_eq!(merged["enabledPlugins"]["frontend-design@claude-plugins-official"], false);
        assert_eq!(merged["permissions"]["allow"], json!(["Bash(git *)"]));
        assert_eq!(merged["permissions"]["deny"], json!(["Read(./.env)"]));
        assert_eq!(merged["effortLevel"], "high");
        assert_eq!(merged["statusLine"]["command"], "bash ~/.claude/statusline.sh");
        assert_eq!(merged["env"]["CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS"], "1");
        assert_eq!(merged["env"]["MCP_TIMEOUT"], "5000");
        assert_eq!(merged["env"]["CLAUDE_CODE_AUTO_MODE_SERVER"], "0");
        // CLI 未设的宿主/Magpie 扩展项继续自动补齐
        assert_eq!(merged["advisorModel"], "joycode/gpt-6.2-astra");
        assert_eq!(merged["permissions"]["defaultMode"], "auto");
        assert_eq!(merged["env"]["CLAUDE_CODE_AUTO_MODE_MODEL"], "joycode/deepseek-v4.1-flash[1m]");
        // 两边的路由/代理/默认模型名称键全部被过滤
        assert!(merged["env"].get("ANTHROPIC_BASE_URL").is_none());
        assert!(merged["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());
        assert!(merged["env"].get("ANTHROPIC_DEFAULT_OPUS_MODEL").is_none());
        assert!(merged["env"].get("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME").is_none());
        assert!(merged["env"].get("HTTPS_PROXY").is_none());
    }

    #[test]
    fn desktop_code_settings_injects_perf_env_defaults_and_filters_cli_statusline_hooks() {
        let temp = tempfile::tempdir().unwrap();
        let cli_settings = temp.path().join("cli-settings.json");
        let host_settings = temp.path().join("host-settings.json");
        let target_settings = temp.path().join("target-settings.json");
        let baseline = temp.path().join("synced-code-settings.json");

        fs::write(
            &cli_settings,
            serde_json::to_vec_pretty(&json!({
                "env": {
                    "MCP_CONNECTION_NONBLOCKING": "0"
                },
                "hooks": {
                    "UserPromptExpansion": [
                        {
                            "matcher": "*",
                            "hooks": [
                                { "type": "command", "command": "bash ~/.claude/hooks/statusline-activity-hook.sh" }
                            ]
                        }
                    ],
                    "PostToolUse": [
                        {
                            "matcher": "*",
                            "hooks": [
                                { "type": "command", "command": "echo keep-me", "async": true }
                            ]
                        }
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(&host_settings, b"{}").unwrap();

        merge_code_settings(Some(&cli_settings), &host_settings, &target_settings, &baseline).unwrap();
        let merged: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        // 用户显式设置优先生效，未设置项自动补齐性能默认值
        assert_eq!(merged["env"]["MCP_CONNECTION_NONBLOCKING"], "0");
        assert_eq!(merged["env"]["MCP_DISCOVERY_CACHE"], "1");
        assert_eq!(merged["env"]["CLAUDE_CODE_USE_NATIVE_FILE_SEARCH"], "1");
        assert_eq!(merged["env"]["CLAUDE_CODE_TRANSCRIPT_TAIL_LOAD"], "1");
        assert_eq!(merged["env"]["CLAUDE_CODE_TRANSCRIPT_SLIM_TOOL_RESULTS"], "1");
        // 仅终端 CLI 有效的 statusline-activity-hook 被过滤，其他 Hook 保留
        assert!(merged["hooks"].get("UserPromptExpansion").is_none());
        assert_eq!(merged["hooks"]["PostToolUse"][0]["hooks"][0]["command"], "echo keep-me");
    }

    #[test]
    fn remote_control_strips_feature_flag_disable_envs_and_restores_when_turned_off() {
        let temp = tempfile::tempdir().unwrap();
        let cli_settings = temp.path().join("cli-settings.json");
        let host_settings = temp.path().join("host-settings.json");
        let target_settings = temp.path().join("target-settings.json");
        let baseline = temp.path().join("synced-code-settings.json");

        fs::write(
            &cli_settings,
            serde_json::to_vec_pretty(&json!({
                "env": {
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                    "DISABLE_TELEMETRY": "1",
                    "DISABLE_ERROR_REPORTING": "1",
                    "DO_NOT_TRACK": "1"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            &host_settings,
            serde_json::to_vec_pretty(&json!({
                "env": {
                    "DISABLE_TELEMETRY": "1",
                    "DISABLE_GROWTHBOOK": "1"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            &target_settings,
            serde_json::to_vec_pretty(&json!({
                "env": {
                    "CLAUDE_CODE_DISABLE_FEATURE_FLAGS": "1"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // 先按遥控关闭同步：遥测关闭项照常保留
        merge_code_settings_with_options(Some(&cli_settings), &host_settings, &target_settings, &baseline, false)
            .unwrap();
        let before: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(before["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
        assert_eq!(before["env"]["DISABLE_TELEMETRY"], "1");

        // 开启遥控后：仅从内置目标目录剥离阻止 GrowthBook 求值的 5 个键，保留其余键且不修改 CLI 源文件
        merge_code_settings_with_options(Some(&cli_settings), &host_settings, &target_settings, &baseline, true)
            .unwrap();
        let while_on: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        for key in REMOTE_CONTROL_CONFLICTING_ENV_KEYS {
            assert!(while_on["env"].get(*key).is_none(), "{key} should be stripped when remote_control is on");
        }
        assert_eq!(while_on["env"]["DISABLE_ERROR_REPORTING"], "1");
        let cli_after: Value = serde_json::from_slice(&fs::read(&cli_settings).unwrap()).unwrap();
        assert_eq!(cli_after["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");

        // 关闭遥控后：从 CLI/宿主配置平滑恢复原值
        merge_code_settings_with_options(Some(&cli_settings), &host_settings, &target_settings, &baseline, false)
            .unwrap();
        let restored: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(restored["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
        assert_eq!(restored["env"]["DISABLE_TELEMETRY"], "1");
        assert_eq!(restored["env"]["DO_NOT_TRACK"], "1");
        assert_eq!(restored["env"]["DISABLE_GROWTHBOOK"], "1");
    }

    #[cfg(unix)]
    #[test]
    fn cli_shared_assets_symlinks_dynamically_backs_up_existing_and_repairs_stale_links() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home-user");
        let cli_dir = home.join(".claude");
        let code_dir = home.join(".claude-desktop-local/claude-code");
        fs::create_dir_all(cli_dir.join("skills/my-skill")).unwrap();
        fs::write(cli_dir.join("skills/my-skill/SKILL.md"), "# skill").unwrap();
        fs::create_dir_all(cli_dir.join("plugins")).unwrap();
        fs::write(cli_dir.join("plugins/installed.json"), "{}").unwrap();
        fs::write(cli_dir.join("CLAUDE.md"), "# rules").unwrap();
        fs::write(home.join(".claude.json"), r#"{"mcpServers":{"context7":{}}}"#).unwrap();

        // 模拟新机器首次独立启动时已创建的空 plugins/、空 .claude.json 以及一个指向旧用户名的过期软链
        fs::create_dir_all(code_dir.join("plugins")).unwrap();
        fs::write(code_dir.join("plugins/empty-marker"), "old").unwrap();
        fs::write(code_dir.join(".claude.json"), "{}").unwrap();
        std::os::unix::fs::symlink("/nonexistent/other-user/.claude/skills", code_dir.join("skills")).unwrap();

        sync_cli_shared_assets(&home, &code_dir).unwrap();

        // 存在的源资产全部正确软链到当前 home
        assert_eq!(fs::read_link(code_dir.join("skills")).unwrap(), cli_dir.join("skills"));
        assert_eq!(fs::read_link(code_dir.join("plugins")).unwrap(), cli_dir.join("plugins"));
        assert_eq!(fs::read_link(code_dir.join("CLAUDE.md")).unwrap(), cli_dir.join("CLAUDE.md"));
        assert_eq!(fs::read_link(code_dir.join(".claude.json")).unwrap(), home.join(".claude.json"));
        // 不存在的 CLI 目录（如 agents / commands）不创建悬空软链
        assert!(fs::symlink_metadata(code_dir.join("agents")).is_err());
        assert!(fs::symlink_metadata(code_dir.join("commands")).is_err());
        // 被替换前的真实 plugins/ 与 .claude.json 已自动备份保留
        let backups_root = code_dir.join("backups");
        let backup_dirs: Vec<_> = fs::read_dir(&backups_root)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .collect();
        assert_eq!(backup_dirs.len(), 1);
        assert!(backup_dirs[0].join("plugins/empty-marker").is_file());
        assert!(backup_dirs[0].join(".claude.json").is_file());

        // 二次调用应完全幂等，不产生多余备份
        sync_cli_shared_assets(&home, &code_dir).unwrap();
        assert_eq!(fs::read_dir(&backups_root).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn cli_shared_assets_merges_desktop_sessions_into_cli_before_symlinking() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home-user");
        let cli_dir = home.join(".claude");
        let code_dir = home.join(".claude-desktop-local/claude-code");

        // CLI 侧已有会话、较旧的同名会话、以及更长的同名会话
        fs::create_dir_all(cli_dir.join("projects/-work-proj")).unwrap();
        fs::write(cli_dir.join("projects/-work-proj/cli-only.jsonl"), "{\"line\":1}\n").unwrap();
        fs::write(cli_dir.join("projects/-work-proj/shared-desktop-newer.jsonl"), "{\"line\":1}\n").unwrap();
        fs::write(
            cli_dir.join("projects/-work-proj/shared-cli-longer.jsonl"),
            "{\"line\":1}\n{\"line\":2}\n{\"line\":3}\n",
        )
        .unwrap();
        fs::write(cli_dir.join("history.jsonl"), "{\"display\":\"cli\"}\n").unwrap();

        // 桌面端独立目录有新会话、更长的续聊记录、更短的旧副本，以及 file-history 与 sessions
        fs::create_dir_all(code_dir.join("projects/-work-proj")).unwrap();
        fs::write(code_dir.join("projects/-work-proj/desktop-only.jsonl"), "{\"line\":1}\n{\"line\":2}\n").unwrap();
        fs::write(
            code_dir.join("projects/-work-proj/shared-desktop-newer.jsonl"),
            "{\"line\":1}\n{\"line\":2}\n{\"from\":\"desktop\"}\n",
        )
        .unwrap();
        fs::write(code_dir.join("projects/-work-proj/shared-cli-longer.jsonl"), "{\"line\":1}\n").unwrap();
        fs::create_dir_all(code_dir.join("file-history/snap-1")).unwrap();
        fs::write(code_dir.join("file-history/snap-1/a.txt"), "snapshot").unwrap();
        fs::create_dir_all(code_dir.join("sessions")).unwrap();
        fs::write(code_dir.join("sessions/active.json"), "{\"pid\":1}").unwrap();

        sync_cli_shared_assets(&home, &code_dir).unwrap();

        // 会话目录已软链到 ~/.claude/*，且 history.jsonl 绝不被软链（防 O_NOFOLLOW ELOOP）
        assert_eq!(fs::read_link(code_dir.join("projects")).unwrap(), cli_dir.join("projects"));
        assert_eq!(fs::read_link(code_dir.join("file-history")).unwrap(), cli_dir.join("file-history"));
        assert_eq!(fs::read_link(code_dir.join("sessions")).unwrap(), cli_dir.join("sessions"));
        assert!(fs::symlink_metadata(code_dir.join("history.jsonl")).is_err());

        // 桌面端独有会话与快照已并入 ~/.claude，claude -r 可直接看到
        assert_eq!(
            fs::read_to_string(cli_dir.join("projects/-work-proj/desktop-only.jsonl")).unwrap(),
            "{\"line\":1}\n{\"line\":2}\n"
        );
        assert_eq!(
            fs::read_to_string(cli_dir.join("file-history/snap-1/a.txt")).unwrap(),
            "snapshot"
        );
        assert_eq!(fs::read_to_string(cli_dir.join("sessions/active.json")).unwrap(), "{\"pid\":1}");
        // CLI 原有会话完整保留，更长的 CLI 版本不被短副本覆盖
        assert_eq!(
            fs::read_to_string(cli_dir.join("projects/-work-proj/cli-only.jsonl")).unwrap(),
            "{\"line\":1}\n"
        );
        assert_eq!(
            fs::read_to_string(cli_dir.join("projects/-work-proj/shared-cli-longer.jsonl")).unwrap(),
            "{\"line\":1}\n{\"line\":2}\n{\"line\":3}\n"
        );
        // 桌面端更长的续聊版本更新进 CLI，同时旧 CLI 副本被备份在 overwritten-cli 下
        assert_eq!(
            fs::read_to_string(cli_dir.join("projects/-work-proj/shared-desktop-newer.jsonl")).unwrap(),
            "{\"line\":1}\n{\"line\":2}\n{\"from\":\"desktop\"}\n"
        );
        let backups_root = code_dir.join("backups");
        let backup_dirs: Vec<_> = fs::read_dir(&backups_root)
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .collect();
        assert_eq!(backup_dirs.len(), 1);
        assert_eq!(
            fs::read_to_string(
                backup_dirs[0].join("overwritten-cli/projects/-work-proj/shared-desktop-newer.jsonl")
            )
            .unwrap(),
            "{\"line\":1}\n"
        );
        assert!(backup_dirs[0].join("projects/-work-proj/desktop-only.jsonl").is_file());

        // 二次调用完全幂等
        sync_cli_shared_assets(&home, &code_dir).unwrap();
        assert_eq!(fs::read_dir(&backups_root).unwrap().count(), 1);
    }

    #[test]
    fn friendly_model_names_read_like_product_names() {
        assert_eq!(friendly_model_name("gpt-6.1-sol"), "GPT-6.1 Sol");
        assert_eq!(friendly_model_name("gpt-5.6-terra"), "GPT-5.6 Terra");
        assert_eq!(friendly_model_name("deepseek-v4-flash"), "DeepSeek V4 Flash");
        assert_eq!(friendly_model_name("kimi-k3"), "Kimi K3");
        assert_eq!(friendly_model_name("glm-5.3"), "GLM-5.3");
        // Claude 系用连字符分版本号：还原成点；日期段照旧空格分隔
        assert_eq!(friendly_model_name("claude-opus-4-6"), "Claude Opus 4.6");
        assert_eq!(friendly_model_name("claude-opus-5-5"), "Claude Opus 5.5");
        assert_eq!(friendly_model_name("claude-fable-5"), "Claude Fable 5");
        assert_eq!(friendly_model_name("claude-fable-5-1"), "Claude Fable 5.1");
        assert_eq!(friendly_model_name("claude-haiku-4-5-20251001"), "Claude Haiku 4.5 20251001");
        assert_eq!(friendly_model_name("claude-3-5-sonnet-20241022"), "Claude 3.5 Sonnet 20241022");
        // 不认识的词保持原样，不会凭空变形
        assert_eq!(friendly_model_name("gpt-image-2-4k"), "GPT Image 2 4k");
    }

    /// mac 形状的单组 sets，与 `profile_sets_for(false, …)` 一致。
    fn mac_sets_at(support: &Path) -> Vec<ProfileSet> {
        vec![ProfileSet {
            data: support.join("Claude"),
            mode: support.join("Claude"),
            three_p: support.join("Claude-3p"),
        }]
    }

    fn orphan_fixture(temp: &tempfile::TempDir) -> (Vec<ProfileSet>, PathBuf, PathBuf, PathBuf) {
        let support = temp.path().join("support");
        let root = temp.path().join("state");
        let sets = mac_sets_at(&support);
        let target = support.join("Claude-3p/configLibrary");
        let backup = target.with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&support).unwrap();
        (sets, root, target, backup)
    }

    #[test]
    fn orphan_config_library_backup_is_put_back_when_target_is_gone() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("00000000.json"), b"{}").unwrap();

        let note = recover_orphan_config_library(&sets, &root).unwrap();
        assert!(note.is_some(), "收尾之后要给用户一句说明");
        assert!(target.join("00000000.json").is_file(), "目标不在就把备份放回去");
        assert!(!backup.exists());
    }

    #[test]
    fn orphan_config_library_backup_is_archived_when_target_exists() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("fresh.json"), b"{}").unwrap();
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("old.json"), b"{}").unwrap();

        recover_orphan_config_library(&sets, &root).unwrap();
        assert!(target.join("fresh.json").is_file(), "Claude 重建的那份保持不动");
        assert!(!backup.exists(), "遗留备份不再卡住启动");
        let archived: Vec<_> = fs::read_dir(root.join("backups")).unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(archived.len(), 1);
        assert!(archived[0].starts_with("configLibrary-orphan-"), "{archived:?}");
    }

    #[test]
    fn tracked_config_library_backup_is_left_to_the_restore_step() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&backup).unwrap();
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "deploymentMode": Value::Object(serde_json::Map::new()),
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();

        assert_eq!(recover_orphan_config_library(&sets, &root).unwrap(), None);
        assert!(backup.exists(), "正常流程里的备份交给 restore_real_profile");
    }

    #[test]
    fn one_p_switch_no_longer_fails_on_a_leftover_backup() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        for app in ["Claude", "Claude-3p"] {
            let dir = temp.path().join("support").join(app);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("claude_desktop_config.json"), b"{\"mcpServers\":{}}").unwrap();
        }
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&backup).unwrap();

        apply_real_profile_one_p(&sets, &root).unwrap();
        assert!(switch_state_path(&root).is_file(), "这次要正常记下切换状态");
        assert!(backup.exists() && !target.exists(), "configLibrary 已挪开");
        let config: Value = serde_json::from_slice(
            &fs::read(temp.path().join("support/Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(config["deploymentMode"], json!("1p"));
    }

    #[test]
    fn readiness_errors_distinguish_missing_invalid_and_stale_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ready.json");
        let error = || check_backend_ready(&file, "current", 42).unwrap_err().to_string();
        assert!(error().contains("未能读取"));
        fs::write(&file, "{").unwrap();
        assert!(error().contains("格式异常"));
        fs::write(&file, r#"{"instanceId":"previous"}"#).unwrap();
        assert!(error().contains("本次启动"));
    }

    #[test]
    fn backend_readiness_checks_http_identity_and_timeout() {
        let Some(node) = crate::node::locate_node() else {
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let ready_file = directory.path().join("ready.json");
        let fixture = r#"
const fs=require('node:fs'),http=require('node:http');
const receipt={instanceId:'fixture',pid:process.pid,mode:'mock'};
const server=http.createServer((req,res)=>{
  const body=JSON.stringify({...receipt,instanceId:process.argv[2]});
  res.writeHead(200,{'content-type':'application/json','content-length':Buffer.byteLength(body)});
  res.end(body);
});
server.listen(0,'127.0.0.1',()=>{
  receipt.port=server.address().port;
  fs.writeFileSync(process.argv[1],JSON.stringify(receipt));
});
"#;
        for identity in ["fixture", "stale-instance"] {
            let mut child = Command::new(&node)
                .args(["-e", fixture])
                .arg(&ready_file)
                .arg(identity)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let outcome = wait_backend_ready(
                &mut child,
                &ready_file,
                "fixture",
                if identity == "fixture" {
                    Duration::from_secs(3)
                } else {
                    Duration::from_millis(250)
                },
            );
            let _ = child.kill();
            let _ = child.wait();
            if identity == "fixture" {
                assert!(outcome.is_ok(), "当前进程和 HTTP 身份均匹配时应就绪");
            } else {
                assert!(outcome.unwrap_err().to_string().contains("超时"));
            }
        }
    }

    #[test]
    fn local_mode_defaults_preserve_original_launch() {
        let config: ClaudeLocalSettings = serde_json::from_value(json!({})).unwrap();
        assert!(!config.enabled);
        assert!(config.localization && config.voice_input);
        assert!(!config.computer_use && !config.background_mode);
    }

    #[test]
    fn ready_receipt_requires_current_process_instance_and_port() {
        let valid = json!({"instanceId":"current","pid":123,"mode":"mock","port":49123});
        assert_eq!(parse_ready(&valid, "current", 123), Some(49123));
        assert_eq!(parse_ready(&valid, "old", 123), None);
        assert_eq!(parse_ready(&valid, "current", 999), None);
        for port in [0, 65536] {
            let mut value = valid.clone();
            value["port"] = json!(port);
            assert_eq!(parse_ready(&value, "current", 123), None);
        }
    }

    #[test]
    fn local_launch_is_isolated_without_copy_or_integrity_flags() {
        let args = local_launch_args(Path::new("/state/claude local"), 45123, true);
        assert!(args.contains(&"--proxy-server=http://127.0.0.1:45123".to_string()));
        // 完整功能模式直接使用真实 Claude profile，不传 --user-data-dir
        assert!(!args.iter().any(|arg| arg.starts_with("--user-data-dir")));
        assert!(args.contains(&"--lang=zh-CN".to_string()));
        let no_localization = local_launch_args(Path::new("/state/claude local"), 45123, false);
        assert!(!no_localization.iter().any(|arg| arg.starts_with("--lang=")));
        assert!(
            !args
                .iter()
                .any(|arg| arg.contains("inspect") || arg.contains("disable-web-security"))
        );
    }

    #[test]
    fn real_profile_switch_round_trips_deployment_mode_and_config_library() {
        let dir = tempfile::tempdir().unwrap();
        let app_support = dir.path().join("support");
        let state_root = dir.path().join("state");
        fs::create_dir_all(app_support.join("Claude")).unwrap();
        fs::create_dir_all(app_support.join("Claude-3p/configLibrary")).unwrap();
        fs::write(
            app_support.join("Claude/claude_desktop_config.json"),
            r#"{"deploymentMode":"3p","preferences":{"theme":"dark"}}"#,
        )
        .unwrap();
        fs::write(
            app_support.join("Claude-3p/claude_desktop_config.json"),
            r#"{"deploymentMode":"3p"}"#,
        )
        .unwrap();
        fs::write(app_support.join("Claude-3p/configLibrary/lib"), b"lib").unwrap();

        let sets = mac_sets_at(&app_support);
        apply_real_profile_one_p(&sets, &state_root).unwrap();
        // 幂等：第二次 apply 不重复写状态
        apply_real_profile_one_p(&sets, &state_root).unwrap();

        let one_p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(one_p["deploymentMode"], json!("1p"));
        assert_eq!(one_p["preferences"]["theme"], json!("dark"));
        let one_p_3p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude-3p/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(one_p_3p["deploymentMode"], json!("1p"));
        assert!(!app_support.join("Claude-3p/configLibrary").exists());
        assert!(
            app_support
                .join("Claude-3p")
                .join(CONFIG_LIBRARY_BACKUP)
                .is_dir()
        );
        assert!(state_root.join(SWITCH_STATE_FILE).is_file());

        restore_real_profile(&sets, &state_root).unwrap();
        let restored: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(restored["deploymentMode"], json!("3p"));
        let restored_3p: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude-3p/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(restored_3p["deploymentMode"], json!("3p"));
        assert!(app_support.join("Claude-3p/configLibrary/lib").is_file());
        assert!(!state_root.join(SWITCH_STATE_FILE).exists());
        // 恢复后再次 restore 是空操作
        restore_real_profile(&sets, &state_root).unwrap();
    }

    fn read_json(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn three_p_mode_writes_its_own_gateway_config_and_restores_the_users() {
        let dir = tempfile::tempdir().unwrap();
        let support = dir.path().join("support");
        let state = dir.path().join("state");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::create_dir_all(support.join("Claude-3p/configLibrary")).unwrap();
        fs::write(support.join("Claude/claude_desktop_config.json"), r#"{"deploymentMode":"1p","preferences":{"theme":"dark"}}"#).unwrap();
        // 用户原有的第三方模式配置（比如 Magpie 写的）。
        fs::write(support.join("Claude-3p/configLibrary/_meta.json"), r#"{"appliedId":"user"}"#).unwrap();
        let sets = mac_sets_at(&support);
        let upstream = Upstream {
            root: "https://relay.example".into(),
            token: "sk-test".into(),
            default_model: "relay/opus".into(),
            models: vec!["relay/opus".into(), "relay/flash".into()],
            model_names: [("relay/flash".to_string(), json!({ "name": "Flash" }))].into_iter().collect(),
            ..Upstream::default()
        };

        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(54321, &upstream, true, true)).unwrap();
        // 同一模式再来一次（换了端口）：不报错，配置跟着更新。
        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(54322, &upstream, true, true)).unwrap();

        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("3p"));
        let library = support.join("Claude-3p/configLibrary");
        assert!(is_managed_gateway_library(&library));
        let meta = read_json(&library.join("_meta.json"));
        assert_eq!(meta["appliedId"], json!(GATEWAY_CONFIG_ID));
        let entry = read_json(&library.join(format!("{GATEWAY_CONFIG_ID}.json")));
        assert_eq!(entry["inferenceProvider"], json!("gateway"));
        assert_eq!(entry["inferenceGatewayBaseUrl"], json!("http://127.0.0.1:54322"));
        assert_eq!(entry["inferenceGatewayApiKey"], json!("sk-test"));
        assert_eq!(entry["builtinBrowserEnabled"], json!(true));
        assert_eq!(entry["desktopHome"], json!("standard"));
        assert_eq!(
            entry["inferenceModels"],
            json!([
                { "name": "relay/opus", "behavesAs": "claude-opus-4-6" },
                { "name": "relay/flash", "labelOverride": "Flash", "behavesAs": "claude-sonnet-4-6" },
            ])
        );
        assert_eq!(read_json(&support.join("Claude-3p").join(CONFIG_LIBRARY_BACKUP).join("_meta.json"))["appliedId"], json!("user"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(library.join(format!("{GATEWAY_CONFIG_ID}.json"))).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "配置里有上游 Key，只给本人读");
        }

        restore_real_profile(&sets, &state).unwrap();
        let restored = read_json(&support.join("Claude/claude_desktop_config.json"));
        assert_eq!(restored["deploymentMode"], json!("1p"));
        assert_eq!(restored["preferences"]["theme"], json!("dark"));
        assert_eq!(read_json(&library.join("_meta.json"))["appliedId"], json!("user"), "放回用户原来的配置");
        assert!(!support.join("Claude-3p").join(CONFIG_LIBRARY_BACKUP).exists());
        assert!(!state.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn switching_between_full_and_three_p_modes_restores_in_between() {
        let dir = tempfile::tempdir().unwrap();
        let support = dir.path().join("support");
        let state = dir.path().join("state");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::write(support.join("Claude/claude_desktop_config.json"), r#"{"deploymentMode":"3p"}"#).unwrap();
        let sets = mac_sets_at(&support);
        let upstream = Upstream { token: "k".into(), default_model: "m".into(), ..Upstream::default() };

        apply_real_profile_one_p(&sets, &state).unwrap();
        assert_eq!(read_json(&state.join(SWITCH_STATE_FILE))["mode"], json!("1p"));
        apply_real_profile(&sets, &state, "3p").unwrap();
        write_gateway_library(&sets, &gateway_config_entry(1, &upstream, true, true)).unwrap();
        let switched = read_json(&state.join(SWITCH_STATE_FILE));
        assert_eq!(switched["mode"], json!("3p"));
        // 记下的是用户最初的值，不是中间那次 1p。
        // 和产品代码一样逐段 join：Windows 上 "Claude/claude_desktop_config.json" 拼出来的分隔符对不上记录里的键。
        let main_config = support.join("Claude").join("claude_desktop_config.json").to_string_lossy().into_owned();
        assert_eq!(switched["deploymentMode"][main_config.as_str()], json!("3p"));
        apply_real_profile_one_p(&sets, &state).unwrap();
        assert!(!support.join("Claude-3p/configLibrary").exists(), "回到完整功能模式时删掉第三方模式的配置");
        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("1p"));
        restore_real_profile(&sets, &state).unwrap();
        assert_eq!(read_json(&support.join("Claude/claude_desktop_config.json"))["deploymentMode"], json!("3p"));
    }

    #[test]
    fn gateway_config_entry_sets_1m_behaves_as_browser_and_desktop_home() {
        let upstream = Upstream {
            root: "https://relay.example".into(),
            token: "sk-test".into(),
            default_model: "claude-opus-4-6".into(),
            models: vec![
                "claude-opus-4-6".into(),
                "claude-sonnet-4-6".into(),
                "agentrouter/gpt-6.1-sol".into(),
                "relay/haiku-fast".into(),
            ],
            model_names: [
                ("agentrouter/gpt-6.1-sol".to_string(), json!({ "name": "GPT-6.1 Sol" })),
            ]
            .into_iter()
            .collect(),
            model_windows: [
                ("claude-sonnet-4-6".to_string(), 1_000_000),
                ("gpt-6.1-sol".to_string(), 1_000_000),
            ]
            .into_iter()
            .collect(),
            default_window: Some(200_000),
            ..Upstream::default()
        };

        let cowork_on = gateway_config_entry(54321, &upstream, true, true);
        assert_eq!(cowork_on["builtinBrowserEnabled"], json!(true));
        assert_eq!(cowork_on["desktopHome"], json!("standard"));
        assert_eq!(
            cowork_on["inferenceModels"],
            json!([
                "claude-opus-4-6",
                { "name": "claude-sonnet-4-6", "supports1m": true },
                {
                    "name": "agentrouter/gpt-6.1-sol",
                    "labelOverride": "GPT-6.1 Sol",
                    "supports1m": true,
                    "behavesAs": "claude-sonnet-4-6",
                },
                { "name": "relay/haiku-fast", "behavesAs": "claude-haiku-4-5" },
            ])
        );

        let cowork_off = gateway_config_entry(54321, &upstream, false, false);
        assert_eq!(cowork_off["desktopHome"], json!("simple"));
        assert_eq!(cowork_off["builtinBrowserEnabled"], json!(false));

        // 19.39161.7 新模型裸名直通与带前缀的 Opus 4.7/4.8/Mythos 推断
        assert_eq!(inferred_behaves_as("claude-opus-4-7"), None);
        assert_eq!(inferred_behaves_as("claude-mythos-5-1"), None);
        assert_eq!(inferred_behaves_as("relay/claude-opus-4-7"), Some("claude-opus-4-7"));
        assert_eq!(inferred_behaves_as("relay/claude-opus-4-8"), Some("claude-opus-4-8"));
        assert_eq!(inferred_behaves_as("relay/claude-mythos-5-1"), Some("claude-opus-4-6"));
    }

    #[test]
    fn claude_launched_in_three_p_mode_is_recognized_by_its_marker() {
        let listing = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {} --lang=zh-CN\n4600 /Applications/Claude.app/Contents/MacOS/Claude", gateway_flag(53514));
        assert!(processes_use_proxy(&listing, 53514));
        assert!(!processes_use_proxy(&listing, 5351));
        assert_eq!(claude_pids_on_proxy(&listing, 53514), vec![4509]);
    }

    #[test]
    fn real_profile_switch_preserves_missing_deployment_mode() {
        let dir = tempfile::tempdir().unwrap();
        let app_support = dir.path().join("support");
        let state_root = dir.path().join("state");
        fs::create_dir_all(app_support.join("Claude")).unwrap();
        fs::create_dir_all(app_support.join("Claude-3p")).unwrap();
        fs::write(
            app_support.join("Claude/claude_desktop_config.json"),
            r#"{"preferences":{"theme":"dark"}}"#,
        )
        .unwrap();
        let sets = mac_sets_at(&app_support);
        apply_real_profile_one_p(&sets, &state_root).unwrap();
        let applied: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(applied["deploymentMode"], json!("1p"));
        restore_real_profile(&sets, &state_root).unwrap();
        let restored: Value = serde_json::from_slice(
            &fs::read(app_support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert!(restored.get("deploymentMode").is_none());
        assert_eq!(restored["preferences"]["theme"], json!("dark"));
    }

    #[test]
    fn embedded_assets_do_not_contain_recorded_accounts_or_certificates() {
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        assert!(dir.path().join("proxy.mjs").is_file());
        assert!(dir.path().join("page-shim.js").is_file());
        assert!(dir.path().join("official-assets.mjs").is_file());
        assert!(dir.path().join("catalogs/dynamic/zh-Hans.json").is_file());
        let versions = template_versions();
        assert!(!versions.is_empty(), "至少内嵌一个录制版本");
        for version in &versions {
            assert!(dir.path().join(format!("mock/{}/bootstrap.json", version.build)).is_file());
        }
        assert!(dir.path().join("mock/.codex-plus-template").is_file());
        assert!(!dir.path().join("ca").exists());
        assert!(!dir.path().join("vendor").exists());
        assert!(
            !all_assets().any(|(name, _)| name.contains("ion-dist.asar"))
        );
    }

    #[test]
    fn embedded_mock_template_is_sanitized() {
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        for version in template_versions() {
        let base = dir.path().join("mock").join(&version.build);
        let text = fs::read_to_string(base.join("bootstrap.json")).unwrap();
        let bootstrap: Value = serde_json::from_str(&text).unwrap();
        // 保留 GrowthBook / 模型选择器 / 计划形状
        assert!(
            bootstrap["org_growthbook"]["features"]
                .as_object()
                .is_some_and(|f| !f.is_empty())
        );
        // 新版录制里没有顶层 activeOrganization，组织只在 account.memberships 里（本地服务运行时自己补上 activeOrganization）。
        let org = if bootstrap["activeOrganization"].is_object() {
            &bootstrap["activeOrganization"]
        } else {
            &bootstrap["account"]["memberships"][0]["organization"]
        };
        assert!(
            org["claude_ai_bootstrap_models_config"]
                .as_array()
                .is_some_and(|m| !m.is_empty())
        );
        // 只允许合成账号字段；不得残留真实邮箱/其它 uuid
        assert_eq!(
            bootstrap["account"]["email_address"],
            json!("local@claude.local")
        );
        assert_eq!(bootstrap["account"]["full_name"], json!("Local User"));
        assert_eq!(org["name"], json!("Local"));
        // 允许公共支持邮箱（@anthropic.com 出现在 GrowthBook 文案里）与合成域；
        // 其它邮箱一律不得残留。
        for cap in text.split('"').filter(|s| s.contains('@')) {
            let emails: Vec<&str> = cap
                .split(|c: char| {
                    !c.is_alphanumeric() && c != '@' && c != '.' && c != '-' && c != '_'
                })
                .filter(|s| {
                    s.contains('@') && s.rsplit('@').next().is_some_and(|d| d.contains('.'))
                })
                .collect();
            for email in emails {
                let email = email.trim_end_matches('.');
                assert!(
                    email.ends_with("@claude.local")
                        || email.ends_with("@anthropic.com")
                        || email.ends_with("@example.com")
                        // Anthropic 连接器文案里的占位示例（「例如 you@company.com」）。
                        || email == "you@company.com"
                        || email.ends_with(".iam.gserviceaccount.com"),
                    "unexpected personal email in template: {email}"
                );
            }
        }
        let convos = fs::read_to_string(base.join("api/conversations.json")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&convos).unwrap()["data"],
            json!([])
        );
        }
    }

    #[test]
    fn embedded_template_shell_matches_bootstrap() {
        // 模板外壳与模板数据必须是同一个前端版本：换了其中一个，界面会错乱、Code 页卡在加载。
        let dir = tempfile::tempdir().unwrap();
        install_assets(dir.path()).unwrap();
        for version in template_versions() {
        let base = dir.path().join("mock").join(&version.build);
        let shell = fs::read_to_string(base.join("shell.html")).unwrap();
        let bootstrap: Value = serde_json::from_str(
            &fs::read_to_string(base.join("bootstrap.json")).unwrap(),
        )
        .unwrap();
        let build_id = shell
            .split("data-build-id=\"")
            .nth(1)
            .and_then(|rest| rest.split('"').next())
            .expect("shell.html 没有 data-build-id");
        assert_eq!(
            bootstrap["gated_imports_build_id"].as_str(),
            Some(build_id),
            "mock-templates/{}/shell.html 与 bootstrap.json 不是同一次录制",
            version.build
        );
        assert_eq!(build_id, version.build, "模板目录名要等于它的前端 build id");
        assert!(version.built_at.is_some(), "外壳里要有 data-build-timestamp（设置里按它显示日期、选最新）");
        // 公开页面：不得带账号 uuid、邮箱（公共支持邮箱除外）或 API key。
        assert!(!shell.contains("sk-ant"));
        let is_hex = |s: &str| s.chars().all(|c| c.is_ascii_hexdigit());
        let uuid_like = shell.as_bytes().windows(36).any(|w| {
            let s = std::str::from_utf8(w).unwrap_or("");
            let parts: Vec<&str> = s.split('-').collect();
            parts.len() == 5
                && [8, 4, 4, 4, 12].iter().zip(&parts).all(|(n, p)| p.len() == *n && is_hex(p))
        });
        assert!(!uuid_like, "shell.html 里不应有 uuid");
        for word in shell.split(|c: char| c.is_whitespace() || "\"'<>(),;".contains(c)) {
            if let Some((local, domain)) = word.split_once('@') {
                if !local.is_empty() && domain.contains('.') && domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
                    assert!(domain.ends_with("anthropic.com"), "unexpected email in shell.html: {word}");
                }
            }
        }
        }
    }

    #[test]
    fn install_assets_drops_the_flat_template_and_versions_no_longer_shipped() {
        let dir = tempfile::tempdir().unwrap();
        let mock = dir.path().join("mock");
        fs::create_dir_all(mock.join("api")).unwrap();
        fs::create_dir_all(mock.join("retired-build/api")).unwrap();
        fs::write(mock.join("bootstrap.json"), "{}").unwrap();
        fs::write(mock.join("shell.html"), "old").unwrap();
        fs::write(mock.join("retired-build/bootstrap.json"), "{}").unwrap();
        install_assets(dir.path()).unwrap();
        assert!(!mock.join("bootstrap.json").exists());
        assert!(!mock.join("shell.html").exists());
        assert!(!mock.join("api").exists());
        assert!(!mock.join("retired-build").exists());
        assert!(mock.join(".codex-plus-template").is_file());
        let versions = template_versions();
        assert!(versions.windows(2).all(|pair| pair[0].built_at >= pair[1].built_at), "新的在前");
        for version in versions {
            assert!(mock.join(&version.build).join("shell.html").is_file());
        }
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn crashed_proxy_recovers_on_original_port_once() -> Result<()> {
        // Host 是进程级单例，单独运行，避免影响并行测试。
        const CHILD: &str = "CLAUDE_LOCAL_RECOVERY_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            // CI 机器没有安装 Claude Desktop。提供独立的最小网页资源，重启时仍使用同一份。
            let resources = tempfile::tempdir()?;
            let web = resources.path().join("ion-dist");
            fs::create_dir(&web)?;
            fs::write(web.join("index.html"), r#"<html data-build-id="recovery-test"><head></head><body></body></html>"#)?;
            let status = Command::new(std::env::current_exe()?)
                .args(["--exact", "backend::tests::crashed_proxy_recovers_on_original_port_once"])
                .env("CLAUDE_LOCAL_TEST_DESKTOP_RESOURCES", resources.path())
                .env(CHILD, "1")
                .status()?;
            assert!(status.success());
            return Ok(());
        }
        let Some(node) = node_runtime() else { return Ok(()) };
        struct TestHost(PathBuf);
        impl crate::Host for TestHost {
            fn state_dir(&self) -> PathBuf { self.0.clone() }
            fn ca_name(&self) -> &str { "Recovery test" }
            fn load_config(&self) -> Result<ClaudeLocalSettings> {
                Ok(ClaudeLocalSettings {
                    enabled: true, three_p_mode: false, voice_input: false, remote_control: false,
                    ..Default::default()
                })
            }
            fn save_config(&self, _: &ClaudeLocalSettings) -> Result<()> { unreachable!() }
            fn preview_upstream(&self, _: &ClaudeLocalSettings) -> Result<Upstream> {
                Ok(Upstream {
                    root: "http://127.0.0.1:1".into(), token: "test-local-gateway-token".into(),
                    default_model: "test".into(), models: vec!["test".into()], ..Default::default()
                })
            }
            fn prepare_upstream(&self, config: &ClaudeLocalSettings) -> Result<Upstream> {
                self.preview_upstream(config)
            }
            fn dictation_ready(&self, _: &ClaudeLocalSettings) -> bool { false }
            fn prepare_dictation_service(&self) -> Result<()> { unreachable!() }
        }
        let temp = tempfile::tempdir()?;
        assert!(crate::install_host(std::sync::Arc::new(TestHost(temp.path().into()))));
        let root = root_dir();
        let config = host().load_config()?;
        install_assets(&root)?;
        prepare_ca(&root)?;
        let port = start_backend(
            &root, &node, &config, &host().prepare_upstream(&config)?, None,
        )?;
        let first = runtime_status().unwrap().1;
        let attached = format!("42 Claude {}", proxy_flag(port));
        for attempt in 0..2 {
            {
                let mut slot = runtime_slot().lock().unwrap();
                let runtime = slot.as_mut().unwrap();
                runtime.child.kill()?;
                runtime.child.wait()?;
            }
            assert!(runtime_status().is_none());
            assert_eq!(remote_info()?["running"], false);
            recover_exited_proxy(&root, &attached)?;
            if attempt == 0 {
                let (restarted, instance, _, _) = runtime_status().unwrap();
                assert_eq!(restarted, port);
                assert_ne!(instance, first);
            }
        }
        assert!(runtime_slot().lock().unwrap().is_none(), "连续崩溃不应循环重启");
        Ok(())
    }

    #[test]
    fn resume_port_only_when_claude_is_still_attached() {
        let attached = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {}", proxy_flag(53514));
        assert_eq!(resume_port(false, Some(53514), &attached, true), Some(53514));
        assert_eq!(resume_port(false, Some(53514), "", true), None, "没挂接不恢复");
        assert_eq!(resume_port(false, Some(5351), &attached, true), None, "端口不匹配不恢复");
        assert_eq!(resume_port(false, Some(53514), &attached, false), None, "未开完整功能不恢复");
        assert_eq!(resume_port(true, Some(53514), &attached, true), None, "runtime 在时不恢复");
        assert_eq!(resume_port(false, None, &attached, true), None);
    }

    /// 显示名与套餐：缺字段走默认（ultra / 空名→Local User），非法值被规范化。
    #[test]
    fn display_name_and_plan_defaults_and_normalization() {
        let config: crate::settings::ClaudeLocalSettings =
            serde_json::from_str("{}").unwrap();
        assert_eq!(config.plan, "ultra");
        assert_eq!(config.display_name, "");
        assert_eq!(config.normalized_plan(), "ultra");
        assert_eq!(config.effective_display_name(), "Local User");

        let mut config = crate::settings::ClaudeLocalSettings::default();
        for (raw, expected) in [("FREE", "free"), ("Pro", "pro"), ("max", "max"), (" vip ", "ultra")] {
            config.plan = raw.into();
            assert_eq!(config.normalized_plan(), expected, "{raw}");
        }
        config.display_name = "  张三\u{1f600}  ".into();
        assert_eq!(config.effective_display_name(), "张三\u{1f600}");
        config.display_name = "a\nb\t".into();
        assert_eq!(config.effective_display_name(), "ab");
        config.display_name = "x".repeat(80);
        assert_eq!(config.effective_display_name().chars().count(), 64);
        config.display_name = " \t\n ".into();
        assert_eq!(config.effective_display_name(), "Local User");
    }

    /// 「隐藏无供应商的模型」默认开：老配置里没有这个键也按开处理，显式关掉能存住。
    #[test]
    fn hide_unrouted_models_defaults_on_for_old_configs() {
        let old: ClaudeLocalSettings = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert!(old.hide_unrouted_models);
        let off: ClaudeLocalSettings =
            serde_json::from_value(json!({"hideUnroutedModels": false})).unwrap();
        assert!(!off.hide_unrouted_models);
        assert_eq!(flag(off.hide_unrouted_models), "0");
    }

    /// 完整功能模式不把继承来的代理变量交给 Claude：大小写两套都显式删除。
    #[test]
    fn full_mode_launch_strips_inherited_proxy_vars() {
        let mut command = Command::new("claude");
        command.env("HTTPS_PROXY", "http://127.0.0.1:7897");
        strip_inherited_proxy(&mut command);
        let removed: Vec<String> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        for name in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
            assert!(
                removed.iter().any(|key| {
                    key == name || (cfg!(windows) && key.eq_ignore_ascii_case(name))
                }),
                "{name} 未被删除：{removed:?}"
            );
        }
    }

    /// 邮箱：缺字段/空串走默认，合法值 trim 后落盘，格式不对拒绝保存。
    #[test]
    fn email_defaults_normalization_and_validation() {
        let config: crate::settings::ClaudeLocalSettings =
            serde_json::from_str("{}").unwrap();
        assert_eq!(config.email, "");
        assert_eq!(config.effective_email(), "local@claude.local");

        let saved = validate_config(crate::settings::ClaudeLocalSettings {
            email: "  me@example.com  ".into(),
            ..crate::settings::ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(saved.email, "me@example.com");

        let saved = validate_config(crate::settings::ClaudeLocalSettings {
            email: " \t ".into(),
            ..crate::settings::ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(saved.email, "local@claude.local");

        let too_long = format!("{}@b.c", "a".repeat(260));
        for bad in ["no-at", "@b.c", "a@", "a b@c.d", "a@b\nc", too_long.as_str()] {
            let config = crate::settings::ClaudeLocalSettings {
                email: bad.into(),
                ..crate::settings::ClaudeLocalSettings::default()
            };
            assert!(validate_config(config.clone()).is_err(), "{bad:?}");
            // 手改设置文件写坏时，启动仍按默认邮箱。
            assert_eq!(config.effective_email(), "local@claude.local", "{bad:?}");
        }
    }

    #[test]
    fn local_launch_args_preserves_http_cache_for_v8_code_cache() {
        let root = tempfile::tempdir().unwrap();
        let args = local_launch_args(root.path(), 53514, true);
        assert!(args.contains(&"--proxy-server=http://127.0.0.1:53514".to_string()));
        assert!(args.contains(&"--lang=zh-CN".to_string()));
        assert!(!args.iter().any(|a| a == "--disable-http-cache"));
    }

    #[test]
    fn evict_stale_cowork_local_files_cache_once_removes_only_matching_simple_cache_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("runtime");
        let data = dir.path().join("claude-data");
        let http_cache = data.join("Cache").join("Cache_Data");
        let code_cache = data.join("Code Cache").join("js");
        fs::create_dir_all(http_cache.join("index-dir")).unwrap();
        fs::create_dir_all(code_cache.join("index-dir")).unwrap();
        fs::create_dir_all(&root).unwrap();

        let make_entry = |key: &[u8]| {
            let mut bytes = Vec::new();
            bytes.extend_from_slice(&SIMPLE_CACHE_INITIAL_MAGIC);
            bytes.extend_from_slice(&5u32.to_le_bytes());
            bytes.extend_from_slice(&(key.len() as u32).to_le_bytes());
            bytes.extend_from_slice(&0u32.to_le_bytes());
            bytes.extend_from_slice(&0u32.to_le_bytes());
            bytes.extend_from_slice(key);
            bytes.extend_from_slice(b"body");
            bytes
        };

        let target_http = http_cache.join("46e25d2864b29850_0");
        let keep_http = http_cache.join("1111111111111111_0");
        let target_code = code_cache.join("a4e38957db7447be_0");
        let http_index = http_cache.join("index-dir").join("the-real-index");
        let code_index = code_cache.join("index-dir").join("the-real-index");

        fs::write(
            &target_http,
            make_entry(b"1/0/https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/shared-9-C4oxrxvV.js"),
        )
        .unwrap();
        fs::write(
            &keep_http,
            make_entry(b"1/0/https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/vendor-frame-v-GL3RYa.js"),
        )
        .unwrap();
        fs::write(
            &target_code,
            make_entry(b"_keyhttps://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/shared-9-C4oxrxvV.js \nhttps://claude.ai/"),
        )
        .unwrap();
        fs::write(&http_index, b"idx").unwrap();
        fs::write(&code_index, b"idx").unwrap();

        let sets = vec![ProfileSet {
            data: data.clone(),
            mode: dir.path().join("deployment_mode.json"),
            three_p: dir.path().join("3p.json"),
        }];
        evict_stale_cowork_local_files_cache_once(&sets, &root);

        assert!(!target_http.exists());
        assert!(!target_code.exists());
        assert!(!http_index.exists());
        assert!(!code_index.exists());
        assert!(keep_http.exists());
        assert!(root.join(COWORK_LOCAL_FILES_CACHE_EVICT_STAMP).exists());

        // 已有印记后第二次调用为 O(1) 空操作，不重复扫描删除。
        fs::write(
            &target_http,
            make_entry(b"1/0/https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/shared-9-C4oxrxvV.js"),
        )
        .unwrap();
        evict_stale_cowork_local_files_cache_once(&sets, &root);
        assert!(target_http.exists());
    }

    /// 代理端口按整词匹配：5351 不能误伤 53514、535140，行尾无空格也算。
    #[test]
    fn processes_use_proxy_matches_the_whole_flag() {
        let main = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {} --disable-http-cache --lang=zh-CN", proxy_flag(53514));
        for (processes, port, expected) in [
            (main.as_str(), 53514, true),
            (main.as_str(), 5351, false),
            (main.as_str(), 53515, false),
        ] {
            assert_eq!(processes_use_proxy(processes, port), expected, "{port}");
        }
        // 标志在行尾（后面没有空白）也要算。
        let tail = format!("4509 /Applications/Claude.app/Contents/MacOS/Claude {}", proxy_flag(53514));
        assert!(processes_use_proxy(&tail, 53514));
        // 不带该标志的用户自己开的 Claude 不算。
        assert!(!processes_use_proxy("4509 /Applications/Claude.app/Contents/MacOS/Claude", 53514));
    }

    /// pgrep -fl 输出里只取端口精确匹配的 Claude 主进程：helper 行和别的端口行都不算。
    #[test]
    fn claude_pids_on_proxy_picks_only_the_main_process_on_that_port() {
        let listing = format!(
            "4509 /Applications/Claude.app/Contents/MacOS/Claude {} --disable-http-cache
             4512 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)
             77248 /Applications/Claude.app/Contents/MacOS/Claude {}",
            proxy_flag(53514),
            proxy_flag(63917),
        );
        assert_eq!(claude_pids_on_proxy(&listing, 53514), vec![4509]);
        assert_eq!(claude_pids_on_proxy(&listing, 63917), vec![77248]);
        assert!(claude_pids_on_proxy(&listing, 5351).is_empty());
        assert!(claude_pids_on_proxy("", 53514).is_empty());
    }

    #[test]
    fn profile_sets_cover_mac_and_windows_layouts() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sets = profile_sets_for(false, &home, None, None);
        assert_eq!(sets.len(), 1);
        let support = home.join("Library/Application Support");
        assert_eq!(sets[0].data, support.join("Claude"));
        assert_eq!(sets[0].mode, support.join("Claude"), "mac 上 data 与 mode 相同");
        assert_eq!(sets[0].three_p, support.join("Claude-3p"));

        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        let packages = local.join("Packages");
        for name in [
            "Claude_pzs8sxrjxfjjc",
            "AnthropicPBC.Claude_fnn82j28hfe8t",
            "Other_x",
        ] {
            fs::create_dir_all(packages.join(name)).unwrap();
        }
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        assert_eq!(sets.len(), 3, "classic + 两组 packaged，Other 被忽略");
        assert_eq!(sets[0].data, roaming.join("Claude"));
        assert_eq!(sets[0].mode, local.join("Claude"));
        assert_eq!(sets[0].three_p, local.join("Claude-3p"));
        // 排序后 AnthropicPBC.Claude_… 在 Claude_… 之前。
        for (set, package) in sets[1..].iter().zip([
            "AnthropicPBC.Claude_fnn82j28hfe8t",
            "Claude_pzs8sxrjxfjjc",
        ]) {
            let cache = packages.join(package).join("LocalCache");
            assert_eq!(set.data, cache.join("Roaming").join("Claude"));
            assert_eq!(set.mode, cache.join("Local").join("Claude"));
            assert_eq!(set.three_p, cache.join("Local").join("Claude-3p"));
        }
    }

    #[test]
    fn desktop_config_paths_preserve_mac_order_and_dedupe() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sets = profile_sets_for(false, &home, None, None);
        let support = home.join("Library/Application Support");
        assert_eq!(
            desktop_config_paths(&sets),
            vec![
                support.join("Claude/claude_desktop_config.json"),
                support.join("Claude-3p/claude_desktop_config.json"),
            ],
            "macOS 的结果与顺序必须保持不变"
        );

        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        let paths = desktop_config_paths(&sets);
        assert_eq!(paths.len(), sets.len() * 3, "每组 data/mode/three_p 各一份");
        let mut sorted = paths.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(paths.len(), sorted.len(), "不能有重复路径");
    }

    #[test]
    fn real_profile_switch_handles_multiple_windows_profile_sets() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        assert_eq!(sets.len(), 2, "classic + 一组 packaged");
        let root = temp.path().join("state");
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                fs::create_dir_all(dir).unwrap();
                fs::write(
                    dir.join("claude_desktop_config.json"),
                    r#"{"deploymentMode":"3p"}"#,
                )
                .unwrap();
            }
            let library = set.three_p.join("configLibrary");
            fs::create_dir_all(&library).unwrap();
            fs::write(library.join("lib"), b"lib").unwrap();
        }

        apply_real_profile_one_p(&sets, &root).unwrap();
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                let config: Value = serde_json::from_slice(
                    &fs::read(dir.join("claude_desktop_config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["deploymentMode"], json!("1p"), "{}", dir.display());
            }
            let backup = set
                .three_p
                .join("configLibrary")
                .with_file_name(CONFIG_LIBRARY_BACKUP);
            assert!(!set.three_p.join("configLibrary").exists());
            assert!(backup.join("lib").is_file(), "{}", backup.display());
        }

        restore_real_profile(&sets, &root).unwrap();
        for set in &sets {
            for dir in [&set.data, &set.mode, &set.three_p] {
                let config: Value = serde_json::from_slice(
                    &fs::read(dir.join("claude_desktop_config.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(config["deploymentMode"], json!("3p"), "{}", dir.display());
            }
            assert!(set.three_p.join("configLibrary/lib").is_file());
            assert!(
                !set
                    .three_p
                    .join("configLibrary")
                    .with_file_name(CONFIG_LIBRARY_BACKUP)
                    .exists()
            );
        }
        assert!(!root.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn egress_proxy_config_round_trips_with_existing_library() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        let root = temp.path().join("state");
        for set in &sets {
            fs::create_dir_all(set.three_p.parent().unwrap()).unwrap();
        }
        let user_lib = sets[0].three_p.join("configLibrary");
        fs::create_dir_all(&user_lib).unwrap();
        fs::write(user_lib.join("_meta.json"), r#"{"appliedId":"user"}"#).unwrap();

        apply_real_profile_one_p(&sets, &root).unwrap();
        apply_egress_proxy_config(&sets, 54702).unwrap();
        for set in &sets {
            let library = set.three_p.join("configLibrary");
            assert!(is_managed_egress_config_library(&library));
            let config: Value =
                serde_json::from_slice(&fs::read(library.join(format!("{EGRESS_CONFIG_ID}.json"))).unwrap())
                    .unwrap();
            assert_eq!(config.as_object().unwrap().len(), 1, "只写 egressProxyUrl");
            assert_eq!(config["egressProxyUrl"], json!("http://127.0.0.1:54702"));
        }
        // 更新端口时允许覆盖自己的临时配置。
        apply_egress_proxy_config(&sets, 54703).unwrap();
        let config: Value = serde_json::from_slice(
            &fs::read(
                sets[0]
                    .three_p
                    .join("configLibrary")
                    .join(format!("{EGRESS_CONFIG_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(config["egressProxyUrl"], json!("http://127.0.0.1:54703"));

        restore_real_profile(&sets, &root).unwrap();
        assert_eq!(
            fs::read_to_string(user_lib.join("_meta.json")).unwrap(),
            r#"{"appliedId":"user"}"#
        );
        assert!(!sets[1].three_p.join("configLibrary").exists());
    }

    #[test]
    fn egress_proxy_config_works_without_existing_library() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        let root = temp.path().join("state");

        apply_real_profile_one_p(&sets, &root).unwrap();
        apply_egress_proxy_config(&sets, 54704).unwrap();
        let library = sets[0].three_p.join("configLibrary");
        assert!(is_managed_egress_config_library(&library));
        assert!(library.join(format!("{EGRESS_CONFIG_ID}.json")).is_file());

        restore_real_profile(&sets, &root).unwrap();
        assert!(!library.exists(), "没有用户配置时退出后不应留下临时目录");
    }

    #[test]
    fn legacy_switch_state_still_restores_config_library() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&target).unwrap();
        let support = temp.path().join("support");
        fs::create_dir_all(support.join("Claude")).unwrap();
        fs::write(
            support.join("Claude/claude_desktop_config.json"),
            r#"{"deploymentMode":"1p"}"#,
        )
        .unwrap();
        // 旧格式状态文件：单条 configLibraryMoved + configLibraryBackup。
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("lib"), b"lib").unwrap();
        fs::remove_dir_all(&target).unwrap();
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "deploymentMode": {
                    support.join("Claude/claude_desktop_config.json").to_string_lossy(): "3p",
                },
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();

        restore_real_profile(&sets, &root).unwrap();
        assert!(target.join("lib").is_file(), "旧格式记录的备份要能放回");
        assert!(!backup.exists());
        let config: Value = serde_json::from_slice(
            &fs::read(support.join("Claude/claude_desktop_config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(config["deploymentMode"], json!("3p"));
        assert!(!root.join(SWITCH_STATE_FILE).exists());
    }

    #[test]
    fn orphan_backup_tracked_by_legacy_state_is_left_alone() {
        let temp = tempfile::tempdir().unwrap();
        let (sets, root, _target, backup) = orphan_fixture(&temp);
        fs::create_dir_all(&backup).unwrap();
        // 旧格式只记主集合那份备份：路径一致才算被跟踪。
        crate::fsutil::atomic_write(
            &switch_state_path(&root),
            &serde_json::to_vec_pretty(&json!({
                "applied": true,
                "configLibraryMoved": true,
                "configLibraryBackup": backup.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(recover_orphan_config_library(&sets, &root).unwrap(), None);
        assert!(backup.exists(), "被旧格式状态文件跟踪的备份交给 restore");
    }

    #[test]
    fn orphan_recovery_handles_each_profile_set_independently() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let roaming = temp.path().join("roaming");
        let local = temp.path().join("local");
        fs::create_dir_all(local.join("Packages").join("Claude_abc")).unwrap();
        let sets = profile_sets_for(true, &home, Some(&roaming), Some(&local));
        assert_eq!(sets.len(), 2);
        let root = temp.path().join("state");
        fs::create_dir_all(&root).unwrap();
        // 第一组：目标不在 → 备份放回。
        let backup0 = sets[0]
            .three_p
            .join("configLibrary")
            .with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&backup0).unwrap();
        // 第二组：目标也在 → 备份归档。
        let target1 = sets[1].three_p.join("configLibrary");
        let backup1 = target1.with_file_name(CONFIG_LIBRARY_BACKUP);
        fs::create_dir_all(&target1).unwrap();
        fs::create_dir_all(&backup1).unwrap();

        let note = recover_orphan_config_library(&sets, &root).unwrap().unwrap();
        assert!(sets[0].three_p.join("configLibrary").is_dir(), "目标不在的放回");
        assert!(target1.is_dir() && !backup1.exists(), "目标还在的归档");
        let archived: Vec<_> = fs::read_dir(root.join("backups"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(archived.len(), 1);
        assert_eq!(note.lines().count(), 2, "两组各一句说明");
    }

    #[test]
    fn ca_thumbprint_matches_openssl_sha1_fingerprint() {
        // 测试证书由 `openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=test` 生成，
        // 期望值是 `openssl x509 -noout -fingerprint -sha1` 去掉冒号。
        let pem = b"-----BEGIN CERTIFICATE-----\n\
MIICmjCCAYICCQCpYaxH1PIjyzANBgkqhkiG9w0BAQsFADAPMQ0wCwYDVQQDDAR0\n\
ZXN0MB4XDTI2MTExMDE0MjQwNFoXDTI2MTExMTE0MjQwNFowDzENMAsGA1UEAwwE\n\
dGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALUXi/kw+Wb9kU9x\n\
dQfgaKAMqWFo92iPmOrkE7w3TuS4GbToKOLe6hr0CNPsgmbiNusef+n1mQGHFsZL\n\
BofAtXU93+gvpQbFmW0oKxNpfuoLdCMYZlZ17DdSffQIMwK8YR11dNafjks3eaIX\n\
8gffHZKkWYLZ5YdhT1fpJK90vdylyHHtPW2SlMpGmdkojACxzGKkzHyFZdtXB2lp\n\
VaHcXTyvoTYMLrF19UuQHi394h0/0XYqZINks3M+BgMOUDcXjKwJxW58N73id2JF\n\
EdQhIOM7Mok8Wfwf+x9/EqNiANKL4RG0RU3SRbh022AT0tpabaEF8Bbcnkn+W4vU\n\
mm6LprECAwEAATANBgkqhkiG9w0BAQsFAAOCAQEANiM68FroLYEdyxX++l8rS521\n\
a1zbJqt/22R/T4FV+4/28wLNBlI0zsm0ajW6MF+F0EGQXkiP7wtp4/x8BZkp6LU8\n\
30hdyepra0mf/qc35JGuOnH3qwRQuXdDYsLFpTuP+wHHZlw6XV3PY/Pg0hNmMViP\n\
E2ZwvQab9tv86m7gd4KrWAq6rwYCeVy7CA/Y/tTZgaDZrmAtfKAYuMtw5mK7DT6n\n\
RGvMS5OzZFvnFlekIHE6c+6QK9QtWD7P+PkIpRa1D01cb9SwsRHqGfs7o2UbaZxs\n\
9soF6shq4Ugxrbr27r195accXSekHve+EcgH3gw2mOkeb6MbidqYBUYFcf+Suw==\n\
-----END CERTIFICATE-----\n";
        assert_eq!(
            ca_thumbprint(pem).as_deref(),
            Some("60772CEDC0B873CCC34DAA9C0D371AB3D338398E")
        );
        assert_eq!(ca_thumbprint(b"not a pem"), None);
    }

    #[test]
    fn is_desktop_claude_image_distinguishes_desktop_from_cli() {
        let temp = tempfile::tempdir().unwrap();
        // 父目录下有 resources/app.asar → 桌面版
        let app_dir = temp.path().join("Claude");
        fs::create_dir_all(app_dir.join("resources")).unwrap();
        fs::write(app_dir.join("resources").join("app.asar"), b"asar").unwrap();
        let exe = app_dir.join("Claude.exe");
        assert!(is_desktop_claude_image("Claude.exe", Some(&exe)));
        // 只有 claude.exe 没有 resources → Claude Code CLI
        let cli_dir = temp.path().join("cli");
        fs::create_dir_all(&cli_dir).unwrap();
        assert!(!is_desktop_claude_image("claude.exe", Some(&cli_dir.join("claude.exe"))));
        // WindowsApps 包路径 → 桌面版
        let msix = Path::new(r"C:\Program Files\WindowsApps\AnthropicPBC.Claude_1_x64__p\app\Claude.exe");
        assert!(is_desktop_claude_image("Claude.exe", Some(msix)));
        // 读不到路径（权限不足）也算，由后续命令行判断兜底
        assert!(is_desktop_claude_image("Claude.exe", None));
        // 名字不是 Claude.exe 一律不算
        assert!(!is_desktop_claude_image("node.exe", None));
    }

    #[test]
    fn claude_in_another_users_session_does_not_count() {
        // issue #2：主账户里开着 Claude，另一个 Windows 账户里的 ClaudeMom 启动按钮一直灰。
        assert!(in_own_session(Some(2), Some(2)));
        assert!(!in_own_session(Some(2), Some(1)), "别的会话里的 Claude 不算");
        // 查不到会话时照旧算作在运行，不冒险再启动一个。
        assert!(in_own_session(Some(2), None));
        assert!(in_own_session(None, Some(1)));
        assert!(in_own_session(None, None));
    }

    #[test]
    fn claude_pids_on_proxy_reads_windows_listing() {
        let listing = format!(
            "1234 \"C:\\Program Files\\WindowsApps\\AnthropicPBC.Claude_1_x64__p\\app\\Claude.exe\" {} --lang=zh-CN",
            proxy_flag(5000)
        );
        assert_eq!(claude_pids_on_proxy(&listing, 5000), vec![1234]);
        assert!(claude_pids_on_proxy(&listing, 500).is_empty(), "端口不整词匹配");
    }

    /// 进程内生成的 CA 材料：四件齐全、PEM 头正确（私钥是 PKCS#8）、
    /// ca.pem 能算出 SHA-1 指纹。
    #[test]
    fn generate_ca_writes_complete_pem_material() {
        let temp = tempfile::tempdir().unwrap();
        let ca = temp.path().join("ca");
        fs::create_dir_all(&ca).unwrap();
        generate_ca(&ca, "Test Claude Local CA").unwrap();

        assert!(ca_ready(temp.path()), "四个文件都要有内容");
        for name in ["ca.key", "server.key"] {
            let pem = fs::read(ca.join(name)).unwrap();
            assert!(
                pem.starts_with(b"-----BEGIN PRIVATE KEY-----"),
                "{name} 应是 PKCS#8 PEM 私钥"
            );
        }
        for name in ["ca.pem", "server.crt"] {
            let pem = fs::read(ca.join(name)).unwrap();
            assert!(
                pem.starts_with(b"-----BEGIN CERTIFICATE-----"),
                "{name} 应是 PEM 证书"
            );
        }
        let thumbprint = ca_thumbprint(&fs::read(ca.join("ca.pem")).unwrap()).unwrap();
        assert_eq!(thumbprint.len(), 40, "SHA-1 指纹 40 位十六进制");
        assert!(thumbprint.chars().all(|ch| ch.is_ascii_digit() || ('A'..='F').contains(&ch)));

        // 已有证书不重复生成：再调 prepare_ca 不动磁盘上的材料。
        let ca_pem = fs::read(ca.join("ca.pem")).unwrap();
        prepare_ca(temp.path()).unwrap();
        assert_eq!(fs::read(ca.join("ca.pem")).unwrap(), ca_pem);
    }

    #[test]
    fn local_settings_serialize_independently_from_enhanced_copy() {
        let config = validate_config(ClaudeLocalSettings {
            enabled: true,
            model: "  relay/model  ".into(),
            background_mode: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert_eq!(config.model, "relay/model");
        assert!(config.computer_use);
        let value = serde_json::to_value(config).unwrap();
        assert_eq!(value["voiceInput"], true);
        assert_eq!(value["backgroundMode"], true);
        assert_eq!(value["forceBackgroundMode"], false);
        assert_eq!(value["cowork"], true);
        // 旧版设置文件没有 cowork 字段：按默认开。
        let legacy: ClaudeLocalSettings = serde_json::from_value(json!({ "enabled": true })).unwrap();
        assert!(legacy.cowork);
        // 旧版设置里的 localShell 读到时忽略，也不再写出。
        let old: ClaudeLocalSettings = serde_json::from_value(json!({ "enabled": true, "localShell": true })).unwrap();
        assert!(!old.three_p_mode);
        assert!(value.get("localShell").is_none());
        // 合并式主页默认开（录制模板的账号在这个实验组里）；旧版设置文件没有这一项也按开。
        assert!(legacy.hub_home);
        assert_eq!(value["hubHome"], true);
        // 第三方模式默认关。
        assert!(!legacy.three_p_mode);
        assert_eq!(value["threePMode"], false);
        // 强制后台模式会连带打开后台模式和电脑控制。
        let forced = validate_config(ClaudeLocalSettings {
            force_background_mode: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert!(forced.background_mode && forced.computer_use);
        // 录屏示教会连带打开电脑控制；其余新增桌面实验能力默认关，builtinBrowser / sideSessions 延续本分支默认开。
        let watch = validate_config(ClaudeLocalSettings {
            watch_record: true,
            ..ClaudeLocalSettings::default()
        })
        .unwrap();
        assert!(watch.watch_record && watch.computer_use);
        assert!(
            !legacy.quick_write
                && !legacy.watch_record
                && !legacy.simulator
                && !legacy.artifact_apps
                && legacy.builtin_browser
                && legacy.side_sessions
        );
        assert_eq!(value["quickWrite"], false);
        assert_eq!(value["watchRecord"], false);
        assert_eq!(value["simulator"], false);
        assert_eq!(value["artifactApps"], false);
        assert_eq!(value["builtinBrowser"], true);
        assert_eq!(value["sideSessions"], true);
        assert!(
            validate_config(ClaudeLocalSettings {
                model: "model\ninjected".into(),
                ..ClaudeLocalSettings::default()
            })
            .is_err()
        );
    }

    #[test]
    fn assets_digest_is_stable_and_part_of_the_config_hash() {
        let digest = assets_digest();
        assert_eq!(digest.len(), 64, "sha256 十六进制");
        assert!(digest.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(digest, assets_digest(), "同一份资产必须给出同一个指纹");

        let config = ClaudeLocalSettings::default();
        let hash = hash_with_desktop(&config, Value::Null, None);
        let without_assets = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(&config, Value::Null, Option::<(u64, u128)>::None))
                .unwrap_or_default()
            )
        );
        assert_ne!(hash, without_assets, "资产指纹要参与代理复用判断");
    }

    #[test]
    fn auto_takeover_filters_helpers_and_managed_processes_and_keeps_config_hash_stable() {
        let unmanaged_listing = "\
101 /Applications/Claude.app/Contents/MacOS/Claude
102 /Applications/Claude.app/Contents/MacOS/Claude --type=gpu-process --field-trial-handle=1
103 /Applications/Claude.app/Contents/MacOS/Claude --type=renderer
";
        assert!(!has_managed_desktop(unmanaged_listing));
        assert_eq!(unmanaged_desktop_pids(unmanaged_listing), vec![101]);

        let managed_listing = "\
201 /Applications/Claude.app/Contents/MacOS/Claude --proxy-server=http://127.0.0.1:45123 --lang=zh-CN
202 /Applications/Claude.app/Contents/MacOS/Claude --type=renderer --proxy-server=http://127.0.0.1:45123
";
        assert!(has_managed_desktop(managed_listing));
        assert!(unmanaged_desktop_pids(managed_listing).is_empty());

        let three_p_listing = "301 C:\\Users\\me\\Claude.exe --claude-mom-gateway=http://127.0.0.1:45124\n";
        assert!(has_managed_desktop(three_p_listing));
        assert!(unmanaged_desktop_pids(three_p_listing).is_empty());

        let off = ClaudeLocalSettings {
            auto_takeover: false,
            ..ClaudeLocalSettings::default()
        };
        let on = ClaudeLocalSettings {
            auto_takeover: true,
            ..ClaudeLocalSettings::default()
        };
        assert_eq!(
            hash_with_desktop(&off, Value::Null, None),
            hash_with_desktop(&on, Value::Null, None),
            "切换自动接管不应触发本地服务重启提示"
        );
    }

    #[test]
    fn sync_quick_write_preference_updates_and_preserves_other_fields() {
        let temp = tempfile::tempdir().unwrap();
        let primary = temp.path().join("Claude");
        let secondary = temp.path().join("Claude-msix");
        let sets = vec![
            ProfileSet {
                data: primary.clone(),
                mode: primary.clone(),
                three_p: temp.path().join("Claude-3p"),
            },
            ProfileSet {
                data: secondary.clone(),
                mode: secondary.clone(),
                three_p: temp.path().join("Claude-msix-3p"),
            },
        ];
        let primary_cfg = primary.join("claude_desktop_config.json");
        let secondary_cfg = secondary.join("claude_desktop_config.json");

        // 开关关闭且文件不存在时，不新建配置文件。
        sync_quick_write_preference(&sets, false).unwrap();
        assert!(!primary_cfg.exists());
        assert!(!secondary_cfg.exists());

        // 开启时主目录会自动创建并写入 preferences.sableOtterEnabled=true，不无故创建次目录。
        sync_quick_write_preference(&sets, true).unwrap();
        let created: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(created["preferences"]["sableOtterEnabled"], json!(true));
        assert!(!secondary_cfg.exists());

        // 已有其他配置时保留所有字段；关闭后改回 false。
        fs::write(
            &primary_cfg,
            r#"{"deploymentMode":"1p","mcpServers":{"a":{}},"preferences":{"theme":"dark","sableOtterEnabled":true}}"#,
        )
        .unwrap();
        sync_quick_write_preference(&sets, false).unwrap();
        let disabled: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(disabled["deploymentMode"], json!("1p"));
        assert_eq!(disabled["mcpServers"]["a"], json!({}));
        assert_eq!(disabled["preferences"]["theme"], json!("dark"));
        assert_eq!(disabled["preferences"]["sableOtterEnabled"], json!(false));

        // 再次开启时只更新 sableOtterEnabled，不丢其他字段。
        sync_quick_write_preference(&sets, true).unwrap();
        let enabled: Value = serde_json::from_slice(&fs::read(&primary_cfg).unwrap()).unwrap();
        assert_eq!(enabled["preferences"]["theme"], json!("dark"));
        assert_eq!(enabled["preferences"]["sableOtterEnabled"], json!(true));

        #[cfg(unix)]
        {
            let link_dir = temp.path().join("SymlinkClaude");
            fs::create_dir_all(&link_dir).unwrap();
            let target = temp.path().join("real.json");
            fs::write(&target, "{}").unwrap();
            std::os::unix::fs::symlink(&target, link_dir.join("claude_desktop_config.json"))
                .unwrap();
            let link_sets = vec![ProfileSet {
                data: link_dir.clone(),
                mode: link_dir.clone(),
                three_p: temp.path().join("SymlinkClaude-3p"),
            }];
            assert!(sync_quick_write_preference(&link_sets, true).is_err());
        }
    }

    #[test]
    fn install_assets_stamp_fast_path_and_dictation_stamp_validation() {
        let temp = tempfile::tempdir().unwrap();
        install_assets(temp.path()).unwrap();
        assert!(assets_stamp_matches(temp.path()));

        // 删除单个受管资产后快路径立即失效并重新安装补齐
        let proxy = temp.path().join("proxy.mjs");
        fs::remove_file(&proxy).unwrap();
        assert!(!assets_stamp_matches(temp.path()));
        install_assets(temp.path()).unwrap();
        assert!(proxy.is_file());
        assert!(assets_stamp_matches(temp.path()));

        // 听写就绪标记校验：存在补丁、.json 元数据与备份且无告警时命中；版本变化、补丁被改写或 .json 缺失时失效
        let cache = temp.path().join(".cache");
        fs::create_dir_all(cache.join(".dictation-drain-backup")).unwrap();
        fs::create_dir_all(cache.join(".dictation-start-backup")).unwrap();
        fs::write(cache.join(".dictation-drain-backup/key1"), b"orig1").unwrap();
        fs::write(cache.join(".dictation-start-backup/key2"), b"orig2").unwrap();
        fs::write(cache.join("key1"), b"patched1").unwrap();
        fs::write(cache.join("key1.json"), b"{}").unwrap();
        fs::write(cache.join("key2"), b"patched2").unwrap();
        fs::write(cache.join("key2.json"), b"{}").unwrap();
        write_private(&temp.path().join("compatibility-warning.txt"), b"").unwrap();

        // desktop_fp 为 None 时绝不命中快路径
        assert!(!dictation_ready_stamp_matches(temp.path(), &cache, None));
        let fp = Some((1000u64, 12345u128));
        write_dictation_ready_stamp(temp.path(), &cache, fp);
        assert!(dictation_ready_stamp_matches(temp.path(), &cache, fp));
        assert!(!dictation_ready_stamp_matches(temp.path(), &cache, Some((1001, 12345))));
        // .json 丢失或正文被改写必须失效
        fs::write(cache.join("key2"), b"overwritten-by-upstream").unwrap();
        assert!(!dictation_ready_stamp_matches(temp.path(), &cache, fp));
        write_dictation_ready_stamp(temp.path(), &cache, fp);
        assert!(dictation_ready_stamp_matches(temp.path(), &cache, fp));
        fs::remove_file(cache.join("key1.json")).unwrap();
        assert!(!dictation_ready_stamp_matches(temp.path(), &cache, fp));
    }

    #[test]
    fn write_model_compact_windows_refuses_to_clobber_corrupt_settings() {
        let temp = tempfile::tempdir().unwrap();
        let settings_path = temp.path().join("settings.json");
        fs::write(&settings_path, "{ invalid json").unwrap();
        let mut windows = BTreeMap::new();
        windows.insert("claude-opus-4-6".to_string(), 500_000u64);
        assert!(write_model_compact_windows(temp.path(), &windows).is_err());
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), "{ invalid json");
    }

    #[test]
    fn restore_config_library_backup_archives_conflicting_target_instead_of_orphaning_backup() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("state");
        let three_p = temp.path().join("Claude-3p");
        let backup = three_p.join(CONFIG_LIBRARY_BACKUP);
        let target = three_p.join("configLibrary");
        fs::create_dir_all(&backup).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(backup.join("orig.json"), "original").unwrap();
        fs::write(target.join("recreated.json"), "recreated").unwrap();

        restore_config_library_backup(&backup, &target, &root).unwrap();
        assert!(!backup.exists());
        assert_eq!(fs::read_to_string(target.join("orig.json")).unwrap(), "original");
        let conflicts: Vec<_> = fs::read_dir(root.join("backups")).unwrap().flatten().collect();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(
            fs::read_to_string(conflicts[0].path().join("recreated.json")).unwrap(),
            "recreated"
        );
    }

    #[cfg(unix)]
    #[test]
    fn probe_drains_large_stdout_without_deadlocking() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "dd if=/dev/zero bs=1024 count=256 2>/dev/null | tr '\\0' 'a'"]);
        let (ok, bytes) = probe(&mut cmd, Duration::from_secs(5)).unwrap();
        assert!(ok);
        assert_eq!(bytes.len(), 64 * 1024);
    }

    #[cfg(unix)]
    #[test]
    fn merge_projects_skips_symlink_pointing_to_target() {
        let temp = tempfile::tempdir().unwrap();
        let home_claude = temp.path().join("home-claude");
        let isolated = temp.path().join("isolated");
        fs::create_dir_all(home_claude.join("projects/p1")).unwrap();
        fs::write(home_claude.join("projects/p1/a.jsonl"), "hello\n").unwrap();
        fs::create_dir_all(&isolated).unwrap();
        std::os::unix::fs::symlink(home_claude.join("projects"), isolated.join("projects")).unwrap();
        // 不应报错也不应重复复制
        merge_projects(&isolated, &home_claude);
        assert_eq!(
            fs::read_to_string(home_claude.join("projects/p1/a.jsonl")).unwrap(),
            "hello\n"
        );
    }

    #[test]
    fn apply_one_p_launch_env_sets_ca_and_unlocks_native_code_artifacts_when_magpie_disabled() {
        let temp = tempfile::tempdir().unwrap();
        let ca_dir = temp.path().join("ca");
        fs::create_dir_all(&ca_dir).unwrap();
        let ca_pem = ca_dir.join("ca.pem");
        fs::write(&ca_pem, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n").unwrap();

        let env_map = |cmd: &Command| -> BTreeMap<String, Option<String>> {
            cmd.get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|val| val.to_string_lossy().into_owned()),
                    )
                })
                .collect()
        };

        // 1) magpie-artifacts 未启用：注入性能默认项、仅用 ANTHROPIC_AUTH_TOKEN 防冲突、注入 NODE_EXTRA_CA_CERTS 且置空 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
        let mut native_cmd = Command::new("claude");
        apply_one_p_launch_env(&mut native_cmd, temp.path(), 50088, "tok-1", &[], false, true);
        let native_env = env_map(&native_cmd);
        for (key, expected) in DESKTOP_CODE_DEFAULT_PERF_ENV {
            assert_eq!(
                native_env.get(*key).and_then(|v| v.as_deref()),
                Some(*expected),
                "1P launch should inject default perf env {key}"
            );
        }
        assert_eq!(
            native_env.get("ANTHROPIC_AUTH_TOKEN").and_then(|v| v.as_deref()),
            Some("tok-1")
        );
        assert_eq!(
            native_env.get("ANTHROPIC_API_KEY"),
            Some(&None),
            "1P launch should clear inherited ANTHROPIC_API_KEY to prevent Claude Code auth conflict warnings"
        );
        assert_eq!(
            native_env.get("NODE_EXTRA_CA_CERTS").and_then(|v| v.as_deref()),
            Some(ca_pem.to_str().unwrap())
        );
        assert_eq!(
            native_env
                .get("_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL")
                .and_then(|v| v.as_deref()),
            Some("1")
        );
        assert_eq!(
            native_env
                .get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
                .and_then(|v| v.as_deref()),
            Some("")
        );
        assert_eq!(
            native_env
                .get("DISABLE_TELEMETRY")
                .and_then(|v| v.as_deref()),
            Some("")
        );
        // 不主动覆盖 HTTPS_PROXY，让 Desktop 通过 --proxy-server 推导代理与 NO_PROXY
        assert!(!native_env.contains_key("HTTPS_PROXY"));

        // 2) remote_control 同时开启时，空字符串覆写须留在 REMOTE_CONTROL_CONFLICTING_ENV_KEYS 清理之后
        let mut rc_cmd = Command::new("claude");
        apply_one_p_launch_env(
            &mut rc_cmd,
            temp.path(),
            50088,
            "tok-1",
            &[("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into())],
            true,
            true,
        );
        let rc_env = env_map(&rc_cmd);
        assert_eq!(
            rc_env
                .get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
                .and_then(|v| v.as_deref()),
            Some("")
        );
        assert_eq!(
            rc_env.get("DISABLE_TELEMETRY").and_then(|v| v.as_deref()),
            Some("")
        );

        // 3) 非 remote_control 且 extra_env 显式指定时尊重用户显式覆盖
        let mut explicit_cmd = Command::new("claude");
        apply_one_p_launch_env(
            &mut explicit_cmd,
            temp.path(),
            50088,
            "tok-1",
            &[
                ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into()),
                ("DISABLE_TELEMETRY".into(), "1".into()),
            ],
            false,
            true,
        );
        let explicit_env = env_map(&explicit_cmd);
        assert_eq!(
            explicit_env
                .get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")
                .and_then(|v| v.as_deref()),
            Some("1")
        );
        assert_eq!(
            explicit_env.get("DISABLE_TELEMETRY").and_then(|v| v.as_deref()),
            Some("1")
        );

        // 4) magpie-artifacts 已启用时仍补 NODE_EXTRA_CA_CERTS，但不强行置空 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
        let mut magpie_cmd = Command::new("claude");
        apply_one_p_launch_env(&mut magpie_cmd, temp.path(), 50088, "tok-1", &[], false, false);
        let magpie_env = env_map(&magpie_cmd);
        assert_eq!(
            magpie_env.get("NODE_EXTRA_CA_CERTS").and_then(|v| v.as_deref()),
            Some(ca_pem.to_str().unwrap())
        );
        assert!(!magpie_env.contains_key("_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL"));
        assert!(!magpie_env.contains_key("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"));
        assert!(!magpie_env.contains_key("DISABLE_TELEMETRY"));
    }

    #[test]
    fn refresh_server_cert_upgrades_legacy_server_cert_with_frame_subdomain_san_keeping_ca_intact() {
        let temp = tempfile::tempdir().unwrap();
        let ca_dir = temp.path().join("ca");
        fs::create_dir_all(&ca_dir).unwrap();
        let ca_name = "Test Claude Local CA";
        generate_ca(&ca_dir, ca_name).unwrap();
        let original_ca_pem = fs::read_to_string(ca_dir.join("ca.pem")).unwrap();
        assert!(server_cert_has_san(
            &ca_dir.join("server.crt"),
            "*.frame.claudeusercontent.com"
        ));

        // 模拟旧版仅含 *.claudeusercontent.com 的 server.crt
        let legacy_key = rcgen::KeyPair::generate().unwrap();
        let mut legacy_params = rcgen::CertificateParams::new(vec![
            "claude.ai".into(),
            "*.claudeusercontent.com".into(),
        ])
        .unwrap();
        legacy_params.is_ca = rcgen::IsCa::NoCa;
        let ca_key = rcgen::KeyPair::from_pem(&fs::read_to_string(ca_dir.join("ca.key")).unwrap()).unwrap();
        let mut ca_dn = rcgen::DistinguishedName::new();
        ca_dn.push(rcgen::DnType::CommonName, ca_name);
        let mut ca_params = rcgen::CertificateParams::default();
        ca_params.distinguished_name = ca_dn;
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let issuer = rcgen::Issuer::new(ca_params, &ca_key);
        let legacy_cert = legacy_params.signed_by(&legacy_key, &issuer).unwrap();
        write_private(&ca_dir.join("server.crt"), legacy_cert.pem().as_bytes()).unwrap();
        write_private(&ca_dir.join("server.key"), legacy_key.serialize_pem().as_bytes()).unwrap();
        assert!(!server_cert_has_san(
            &ca_dir.join("server.crt"),
            "*.frame.claudeusercontent.com"
        ));

        refresh_server_cert_with_existing_ca(&ca_dir, ca_name).unwrap();
        assert_eq!(fs::read_to_string(ca_dir.join("ca.pem")).unwrap(), original_ca_pem);
        assert!(server_cert_has_san(
            &ca_dir.join("server.crt"),
            "*.frame.claudeusercontent.com"
        ));
        #[cfg(target_os = "macos")]
        {
            let status = Command::new("/usr/bin/openssl")
                .args(["verify", "-CAfile"])
                .arg(ca_dir.join("ca.pem"))
                .arg(ca_dir.join("server.crt"))
                .status()
                .unwrap();
            assert!(status.success(), "upgraded server.crt must verify against existing ca.pem");
        }
    }

    #[test]
    fn hash_reflects_native_code_artifacts_toggle_and_isolated_merge_strips_nonessential_flag() {
        let config = ClaudeLocalSettings::default();
        assert_ne!(
            hash_with_desktop_and_artifacts(&config, Value::Null, None, false),
            hash_with_desktop_and_artifacts(&config, Value::Null, None, true),
            "toggling magpie-artifacts / native code artifacts must invalidate config hash"
        );

        let temp = tempfile::tempdir().unwrap();
        let cli_settings = temp.path().join("cli-settings.json");
        let host_settings = temp.path().join("host-settings.json");
        let target_settings = temp.path().join("target-settings.json");
        let baseline = temp.path().join("baseline.json");
        fs::write(
            &cli_settings,
            r#"{"env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","DISABLE_TELEMETRY":"1"}}"#,
        )
        .unwrap();
        fs::write(&host_settings, "{}").unwrap();
        merge_code_settings_with_flags(
            Some(&cli_settings),
            &host_settings,
            &target_settings,
            &baseline,
            false,
            true,
        )
        .unwrap();
        let merged: Value = serde_json::from_slice(&fs::read(&target_settings).unwrap()).unwrap();
        assert_eq!(merged["env"].get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), None);
        assert_eq!(merged["env"]["DISABLE_TELEMETRY"], json!("1"));
    }

    #[cfg(unix)]
    #[test]
    fn sync_cli_shared_assets_merges_atomic_written_claude_json_and_prunes_old_backups() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home-user");
        let cli_dir = home.join(".claude");
        let code_dir = home.join(".claude-desktop-local/claude-code");
        fs::create_dir_all(&cli_dir).unwrap();
        fs::create_dir_all(&code_dir).unwrap();
        fs::write(
            home.join(".claude.json"),
            r#"{"mcpServers":{"cliSrv":{}},"projects":{"/a":{"trust":true}}}"#,
        )
        .unwrap();
        // 模拟 Desktop Claude Code 原子重写覆盖了软链，写入了新的 mcpServer 与新项目
        fs::write(
            code_dir.join(".claude.json"),
            r#"{"mcpServers":{"cliSrv":{"changed":true},"desktopSrv":{}},"projects":{"/b":{"trust":true}},"desktopFlag":true}"#,
        )
        .unwrap();
        for idx in 1..=7 {
            fs::create_dir_all(code_dir.join(format!("backups/pre-symlink-000000000{idx}"))).unwrap();
        }
        sync_cli_shared_assets(&home, &code_dir).unwrap();
        assert_eq!(fs::read_link(code_dir.join(".claude.json")).unwrap(), home.join(".claude.json"));
        let host_json: Value = serde_json::from_slice(&fs::read(home.join(".claude.json")).unwrap()).unwrap();
        // CLI 原有条目不被覆盖，Desktop 新增条目无损合并回 ~/.claude.json
        assert_eq!(host_json["mcpServers"]["cliSrv"], json!({}));
        assert_eq!(host_json["mcpServers"]["desktopSrv"], json!({}));
        assert_eq!(host_json["projects"]["/b"]["trust"], json!(true));
        assert_eq!(host_json["desktopFlag"], json!(true));
        // pre-symlink-* 历史备份被收敛在最近 5 个以内
        let remaining = fs::read_dir(code_dir.join("backups")).unwrap().count();
        assert!(remaining <= 5, "expected at most 5 backup dirs, got {remaining}");
    }

    #[test]
    fn resolve_probed_node_uses_real_exec_path_and_falls_back_on_invalid_output() {
        let temp = tempfile::tempdir().unwrap();
        let candidate = temp.path().join("shim-node");
        let real_node = temp.path().join("real-node");
        fs::write(&real_node, b"node").unwrap();

        // 正常替换（无换行、LF、CRLF）。
        let real_str = real_node.to_str().unwrap();
        assert_eq!(
            resolve_probed_node(candidate.clone(), real_str.as_bytes()),
            real_node
        );
        assert_eq!(
            resolve_probed_node(candidate.clone(), format!("{real_str}\n").as_bytes()),
            real_node
        );
        assert_eq!(
            resolve_probed_node(candidate.clone(), format!("{real_str}\r\n").as_bytes()),
            real_node
        );

        // 含空格和中文的路径按 UTF-8 正常解析并替换。
        let unicode_dir = temp.path().join("Program Files").join("测试 目录");
        fs::create_dir_all(&unicode_dir).unwrap();
        let unicode_node = unicode_dir.join("node.exe");
        fs::write(&unicode_node, b"node").unwrap();
        assert_eq!(
            resolve_probed_node(
                candidate.clone(),
                format!("{}\r\n", unicode_node.to_str().unwrap()).as_bytes(),
            ),
            unicode_node
        );

        // 空输出或仅有换行：退回原候选。
        assert_eq!(resolve_probed_node(candidate.clone(), b""), candidate);
        assert_eq!(resolve_probed_node(candidate.clone(), b"\r\n"), candidate);

        // 相对路径（即使相对当前目录真实存在）：退回原候选。
        assert_eq!(
            resolve_probed_node(candidate.clone(), b"bin/node.exe\n"),
            candidate
        );
        assert_eq!(
            resolve_probed_node(candidate.clone(), b"Cargo.toml\n"),
            candidate
        );

        // 绝对路径但文件不存在、指向目录、或非 UTF-8：退回原候选。
        let missing = temp.path().join("missing-node");
        assert_eq!(
            resolve_probed_node(candidate.clone(), missing.to_str().unwrap().as_bytes()),
            candidate
        );
        assert_eq!(
            resolve_probed_node(candidate.clone(), unicode_dir.to_str().unwrap().as_bytes()),
            candidate
        );
        assert_eq!(
            resolve_probed_node(candidate.clone(), &[0xff, 0xfe]),
            candidate
        );
    }
}
