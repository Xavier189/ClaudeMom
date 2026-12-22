//! ClaudeMom 的命令：Claude 状态 / 启动 / 设置（转给 claude-local），上游管理与导入，听写模型。

use std::sync::Mutex;

use crate::upstreams::{self as claude_mom, UpstreamBook, UpstreamModel, UpstreamProfile};
use serde::Serialize;

use serde_json::{Value, json};

/// 命令统一返回 `{status, message, ...payload}`（payload 平铺到顶层，前端按这个形状读）。
#[derive(Debug, Serialize)]
pub struct CommandResult<T: Serialize> {
    pub status: String,
    pub message: String,
    #[serde(flatten)]
    pub payload: T,
}

pub fn ok<T: Serialize>(message: &str, payload: T) -> CommandResult<T> {
    CommandResult { status: "ok".into(), message: message.into(), payload }
}

pub fn failed<T: Serialize>(message: &str, payload: T) -> CommandResult<T> {
    CommandResult { status: "failed".into(), message: message.into(), payload }
}

/// 读-改-写上游列表时串行，避免两次保存互相覆盖。
static BOOK_LOCK: Mutex<()> = Mutex::new(());

/// payload 必须是结构体：`CommandResult` 会把它 flatten 到顶层，数组没法 flatten。
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookPayload {
    profiles: Vec<UpstreamProfile>,
    active_id: Option<String>,
}

impl From<UpstreamBook> for BookPayload {
    fn from(book: UpstreamBook) -> Self {
        Self { profiles: book.profiles, active_id: book.active_id }
    }
}

#[derive(Debug, Default, Serialize)]
pub struct ModelsPayload {
    models: Vec<UpstreamModel>,
}

fn load() -> anyhow::Result<UpstreamBook> {
    claude_mom::load_book(&claude_mom::default_book_path())
}

/// 改上游列表并存盘，然后把选中的那组交给 Claude 本地服务。
fn mutate<T>(change: impl FnOnce(&mut UpstreamBook) -> anyhow::Result<T>) -> anyhow::Result<(UpstreamBook, T)> {
    let _guard = BOOK_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut book = load()?;
    let value = change(&mut book)?;
    claude_mom::save_book(&claude_mom::default_book_path(), &book)?;
    Ok((book, value))
}

fn respond<T>(result: anyhow::Result<(UpstreamBook, T)>, message: impl FnOnce(T) -> String, failure: &str) -> CommandResult<BookPayload> {
    match result {
        Ok((book, value)) => ok(&message(value), book.into()),
        Err(error) => failed(&format!("{failure}：{error:#}"), load().unwrap_or_default().into()),
    }
}



#[tauri::command]
pub fn claude_mom_load() -> CommandResult<BookPayload> {
    match load() {
        Ok(book) => ok("已读取上游。", book.into()),
        Err(error) => failed(&format!("{error:#}"), BookPayload::default()),
    }
}

/// 新增（id 为空）或更新一组；`activate` 为真时同时设为当前。
#[tauri::command]
pub fn claude_mom_save_profile(profile: UpstreamProfile, activate: Option<bool>) -> CommandResult<BookPayload> {
    let result = mutate(|book| {
        let id = book.upsert(profile);
        if activate.unwrap_or(false) {
            book.active_id = Some(id.clone());
        }
        Ok(book.profiles.iter().find(|item| item.id == id).map(|item| item.name.clone()).unwrap_or_default())
    });
    respond(result, |name| format!("已保存「{name}」。"), "保存上游失败")
}

#[tauri::command]
pub fn claude_mom_delete_profile(id: String) -> CommandResult<BookPayload> {
    let result = mutate(|book| {
        let name = book.profiles.iter().find(|item| item.id == id).map(|item| item.name.clone()).unwrap_or_default();
        book.remove(&id);
        Ok(name)
    });
    respond(result, |name| format!("已删除「{name}」。"), "删除上游失败")
}

#[tauri::command]
pub fn claude_mom_set_active(id: String) -> CommandResult<BookPayload> {
    let result = mutate(|book| {
        let name = book
            .profiles
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.name.clone())
            .ok_or_else(|| anyhow::anyhow!("这组上游已经不在了"))?;
        book.active_id = Some(id.clone());
        Ok(name)
    });
    respond(result, |name| format!("已切换到「{name}」，重新启动 Claude 后生效。"), "切换上游失败")
}

/// 从其他工具导入：`ccswitch` / `magpie` / `codexpp`。网关类来源（Magpie、Codex++）没有模型时顺手拉一次。
#[tauri::command]
pub async fn claude_mom_import(source: String) -> CommandResult<BookPayload> {
    let mut skipped = 0;
    let imported = match source.as_str() {
        claude_mom::SOURCE_CC_SWITCH => claude_mom::cc_switch_import(&claude_mom::default_cc_switch_db()).map(|report| {
            skipped = report.skipped;
            report.profiles
        }),
        claude_mom::SOURCE_MAGPIE => Ok(vec![claude_mom::magpie_profile(
            &claude_mom::default_magpie_dir(),
            std::env::var("MAGPIE_ADDR").ok().as_deref(),
        )]),
        claude_mom::SOURCE_CODEX_PLUS_PLUS => {
            claude_mom::codex_plus_plus_profile(&claude_mom::codex_plus_plus_state_dir()).map(|profile| vec![profile])
        }
        other => Err(anyhow::anyhow!("未知的导入来源：{other}")),
    };
    let mut imported = match imported {
        Ok(imported) => imported,
        Err(error) => return failed(&format!("{error:#}"), load().unwrap_or_default().into()),
    };
    if imported.is_empty() {
        return failed("没有找到可导入的供应商：支持 Anthropic 和使用 API Key 的 OpenAI Responses；OpenAI Chat、Gemini、托管 OAuth 或配置不完整的条目会跳过。", load().unwrap_or_default().into());
    }
    let mut unreachable = Vec::new();
    for profile in imported.iter_mut().filter(|profile| profile.models.is_empty()) {
        match claude_mom::fetch_models(&profile.base_url, &profile.api_key, profile.api_format).await {
            Ok(models) => {
                profile.models = models.iter().map(|model| model.id.clone()).collect();
                profile.model_names = models
                    .iter()
                    .filter_map(|model| Some((model.id.clone(), model.display_name.clone()?)))
                    .collect();
                if profile.model.is_empty() {
                    profile.model = profile.models.first().cloned().unwrap_or_default();
                }
                profile.context_window = models
                    .iter()
                    .find(|model| model.id == profile.model)
                    .and_then(|model| model.context_window);
            }
            Err(_) => unreachable.push(profile.name.clone()),
        }
    }
    let result = tauri::async_runtime::spawn_blocking(move || mutate(|book| Ok(book.merge_imported(imported))))
        .await
        .unwrap_or_else(|error| Err(anyhow::anyhow!("{error}")));
    respond(
        result,
        |(added, updated)| {
            let mut message = format!("已导入：新增 {added} 组，更新 {updated} 组。");
            if skipped > 0 {
                message.push_str(&format!("已跳过 {skipped} 组：协议不支持、托管 OAuth 或缺少必需配置。"));
            }
            if !unreachable.is_empty() {
                message.push_str(&format!("{} 暂时连不上，模型列表稍后再拉。", unreachable.join("、")));
            }
            message
        },
        "导入失败",
    )
}

#[tauri::command]
pub async fn claude_mom_fetch_models(base_url: String, api_key: String, api_format: Option<claude_mom::ApiFormat>) -> CommandResult<ModelsPayload> {
    match claude_mom::fetch_models(&base_url, &api_key, api_format.unwrap_or_default()).await {
        Ok(models) => ok(&format!("拉到 {} 个模型。", models.len()), ModelsPayload { models }),
        Err(error) => failed(&format!("{error:#}"), ModelsPayload::default()),
    }
}

/// 原生听写开关：只改 Claude 的「原生听写」，转写用本机 SenseVoice。返回最新的 Claude 状态。
#[tauri::command]
pub async fn claude_mom_set_voice(enabled: bool) -> CommandResult<Value> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut config = claude_local::Host::load_config(&crate::host::ClaudeMomHost)?;
        config.voice_input = enabled;
        claude_local::configure(config)
    })
    .await
    .unwrap_or_else(|error| Err(anyhow::anyhow!("{error}")));
    match result {
        Ok(status) => ok(
            if enabled { "原生听写已打开，重新启动 Claude 后在输入框里能看到麦克风。" } else { "原生听写已关闭。" },
            serde_json::to_value(status).unwrap_or_default(),
        ),
        Err(error) => failed(&format!("{error:#}"), json!({})),
    }
}

// ── Claude 本身：状态、设置、动作（转给 claude-local） ─────────────────────────

#[tauri::command]
pub async fn claude_local_status() -> CommandResult<Value> {
    match tauri::async_runtime::spawn_blocking(claude_local::status).await {
        Ok(Ok(status)) => ok("Claude 状态已读取。", serde_json::to_value(status).unwrap_or_default()),
        Ok(Err(error)) => failed(&format!("{error:#}"), json!({})),
        Err(error) => failed(&format!("Claude 状态读取失败：{error}"), json!({})),
    }
}

#[tauri::command]
pub async fn claude_local_configure(config: claude_local::ClaudeLocalSettings) -> CommandResult<Value> {
    match tauri::async_runtime::spawn_blocking(move || claude_local::configure(config)).await {
        Ok(Ok(status)) => ok("设置已保存。", serde_json::to_value(status).unwrap_or_default()),
        Ok(Err(error)) => failed(&format!("{error:#}"), json!({})),
        Err(error) => failed(&format!("保存设置失败：{error}"), json!({})),
    }
}

#[tauri::command]
pub fn claude_mom_open_log_folder() -> CommandResult<Value> {
    let state = crate::host::state_dir();
    let proxy_dir = state.join("claude-local");
    let dir = if proxy_dir.is_dir() { proxy_dir } else { state };
    match claude_local::extensions::open_path(&dir) {
        Ok(()) => ok("已打开日志目录", json!({})),
        Err(error) => failed(&format!("无法打开 {}：{error}", dir.display()), json!({})),
    }
}

#[tauri::command]
pub async fn claude_local_action(action: String) -> CommandResult<Value> {
    if action == "stop" {
        crate::takeover::pause_after_manual_stop();
    }
    match tauri::async_runtime::spawn_blocking(move || match claude_local::perform(&action) {
        Ok(result) => Ok(result),
        Err(error) => {
            let status = claude_local::status().ok().and_then(|status| serde_json::to_value(status).ok());
            Err((format!("{error:#}"), status))
        }
    })
    .await
    {
        Ok(Ok(result)) => ok(&result.message, serde_json::to_value(result.status).unwrap_or_default()),
        Ok(Err((message, status))) => failed(&message, status.unwrap_or_else(|| json!({}))),
        Err(error) => failed(&format!("操作失败：{error}"), json!({})),
    }
}

#[tauri::command]
pub fn claude_mom_autostart_status() -> CommandResult<crate::autostart::AutostartStatus> {
    match crate::autostart::status() {
        Ok(info) => ok("", info),
        Err(error) => failed(
            &format!("{error:#}"),
            crate::autostart::AutostartStatus {
                supported: crate::autostart::supported(),
                enabled: false,
            },
        ),
    }
}

#[tauri::command]
pub fn claude_mom_set_autostart(enabled: bool) -> CommandResult<crate::autostart::AutostartStatus> {
    match crate::autostart::set_enabled(enabled) {
        Ok(info) => ok(
            if info.enabled { "已开启开机自动启动（登录系统后静默驻留托盘）。" } else { "已关闭开机自动启动。" },
            info,
        ),
        Err(error) => failed(
            &format!("{error:#}"),
            crate::autostart::status().unwrap_or(crate::autostart::AutostartStatus {
                supported: crate::autostart::supported(),
                enabled: false,
            }),
        ),
    }
}

#[tauri::command]
pub async fn claude_local_remote_info() -> CommandResult<Value> {
    match tauri::async_runtime::spawn_blocking(claude_local::remote_info).await {
        Ok(Ok(info)) => ok("", info),
        Ok(Err(error)) => failed(&format!("{error:#}"), json!({ "enabled": false, "running": false })),
        Err(error) => failed(&format!("读取手机遥控状态失败：{error}"), json!({ "enabled": false, "running": false })),
    }
}

// ── 页面扩展 ─────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
pub struct ExtensionsPayload {
    extensions: Vec<claude_local::extensions::ExtensionInfo>,
}

fn extensions_payload() -> ExtensionsPayload {
    ExtensionsPayload { extensions: claude_local::extensions::list() }
}

const REFRESH_HINT: &str = "刷新 Claude 页面（Cmd/Ctrl+R）生效。";

#[tauri::command]
pub fn claude_local_extensions() -> CommandResult<ExtensionsPayload> {
    ok("", extensions_payload())
}

#[tauri::command]
pub fn claude_local_extension_enable(id: String, enabled: bool) -> CommandResult<ExtensionsPayload> {
    match claude_local::extensions::set_enabled(&id, enabled) {
        Ok(extensions) => {
            let name = extensions.iter().find(|item| item.id == id).map_or(id.as_str(), |item| item.name.as_str());
            let message = format!("已{}「{name}」，{REFRESH_HINT}", if enabled { "启用" } else { "停用" });
            ok(&message, ExtensionsPayload { extensions })
        }
        Err(error) => failed(&format!("{error:#}"), extensions_payload()),
    }
}

#[tauri::command]
pub async fn claude_local_extension_import(path: String) -> CommandResult<ExtensionsPayload> {
    let result = tauri::async_runtime::spawn_blocking(move || claude_local::extensions::import(std::path::Path::new(&path))).await;
    match result {
        Ok(Ok(imported)) => {
            let manifest = &imported.manifest;
            let message = match imported.replaced {
                Some(old) => format!("已把「{}」从 {old} 更新到 {}。{REFRESH_HINT}", manifest.name, manifest.version),
                None => format!("已导入「{}」{}，打开开关后{REFRESH_HINT}", manifest.name, manifest.version),
            };
            ok(&message, extensions_payload())
        }
        Ok(Err(error)) => failed(&format!("导入失败：{error:#}"), extensions_payload()),
        Err(error) => failed(&format!("导入失败：{error}"), extensions_payload()),
    }
}

#[tauri::command]
pub fn claude_local_extension_remove(id: String) -> CommandResult<ExtensionsPayload> {
    match claude_local::extensions::remove(&id) {
        Ok(name) => ok(&format!("已删除「{name}」，{REFRESH_HINT}"), extensions_payload()),
        Err(error) => failed(&format!("{error:#}"), extensions_payload()),
    }
}

/// 保存一个拓展包的配置：只收清单里声明过的项。
#[tauri::command]
pub fn claude_local_extension_config(id: String, values: serde_json::Map<String, Value>) -> CommandResult<ExtensionsPayload> {
    match claude_local::extensions::set_config(&id, &values) {
        Ok(extensions) => {
            let name = extensions.iter().find(|item| item.id == id).map_or(id.as_str(), |item| item.name.as_str());
            ok(&format!("已保存「{name}」的设置，{REFRESH_HINT}"), ExtensionsPayload { extensions })
        }
        Err(error) => failed(&format!("{error:#}"), extensions_payload()),
    }
}

#[tauri::command]
pub fn claude_local_extension_open_folder() -> CommandResult<ExtensionsPayload> {
    match claude_local::extensions::open_folder() {
        Ok(()) => ok("", extensions_payload()),
        Err(error) => failed(&format!("{error:#}"), extensions_payload()),
    }
}

#[derive(Debug, Serialize)]
pub struct MarketPayload {
    entries: Vec<crate::market::MarketEntry>,
}

#[tauri::command]
pub async fn claude_local_extension_market() -> CommandResult<MarketPayload> {
    match crate::market::fetch().await {
        Ok(entries) => ok("", MarketPayload { entries }),
        Err(error) => failed(&format!("{error:#}"), MarketPayload { entries: Vec::new() }),
    }
}

/// 从市场安装或更新。新装的直接启用（用户点的就是「安装」）；更新保留原来的开关。
#[tauri::command]
pub async fn claude_local_extension_install(entry: crate::market::MarketEntry) -> CommandResult<ExtensionsPayload> {
    match crate::market::install(&entry).await {
        Ok(imported) => {
            let manifest = &imported.manifest;
            let message = match imported.replaced {
                Some(old) => format!("已把「{}」从 {old} 更新到 {}。{REFRESH_HINT}", manifest.name, manifest.version),
                None => match claude_local::extensions::set_enabled(&manifest.id, true) {
                    Ok(_) => format!("已安装并启用「{}」{}，{REFRESH_HINT}", manifest.name, manifest.version),
                    Err(error) => format!("已安装「{}」，但没能启用：{error:#}", manifest.name),
                },
            };
            ok(&message, extensions_payload())
        }
        Err(error) => failed(&format!("安装「{}」失败：{error:#}", entry.name), extensions_payload()),
    }
}

/// 在浏览器里打开扩展的仓库页；只开 GitHub 上的地址。
#[tauri::command]
pub fn claude_local_extension_open_page(url: String) -> CommandResult<Value> {
    let parsed = reqwest::Url::parse(&url);
    if !parsed.is_ok_and(|parsed| parsed.scheme() == "https" && parsed.host_str() == Some("github.com")) {
        return failed("只能打开 GitHub 上的页面", json!({}));
    }
    match std::process::Command::new(if cfg!(windows) { "explorer" } else { "/usr/bin/open" }).arg(&url).spawn() {
        Ok(_) => ok("", json!({})),
        Err(error) => failed(&format!("打不开浏览器：{error}"), json!({})),
    }
}

// ── 本地听写模型 ─────────────────────────────────────────────────────────

#[tauri::command]
pub fn dictation_local_model_status() -> Value {
    claude_local::dictation::model_status()
}

#[tauri::command]
pub async fn download_dictation_local_model() -> CommandResult<Value> {
    match claude_local::dictation::prepare_model().await {
        Ok(state) => ok("本地 SenseVoice 模型下载并校验完成。", state),
        Err(error) => failed(&error.message, json!({})),
    }
}

// ── 本机存储空间扫描与安全清理 ────────────────────────────────────────────

#[tauri::command]
pub async fn claude_local_storage_scan() -> CommandResult<claude_local::storage::StorageReport> {
    match tauri::async_runtime::spawn_blocking(claude_local::storage::scan).await {
        Ok(Ok(report)) => ok("存储空间扫描完成。", report),
        Ok(Err(error)) => failed(&format!("{error:#}"), claude_local::storage::StorageReport::default()),
        Err(error) => failed(&format!("扫描存储空间失败：{error}"), claude_local::storage::StorageReport::default()),
    }
}

#[tauri::command]
pub async fn claude_local_storage_clean(ids: Vec<String>) -> CommandResult<claude_local::storage::CleanupResult> {
    match tauri::async_runtime::spawn_blocking(move || claude_local::storage::clean(&ids)).await {
        Ok(Ok(result)) => {
            let mut message = if result.cleaned_ids.is_empty() {
                "没有清理任何项。".to_string()
            } else {
                format!("已清理 {} 项。", result.cleaned_ids.len())
            };
            if !result.skipped.is_empty() {
                message.push_str(&format!(" 已跳过：{}。", result.skipped.join("；")));
            }
            ok(&message, result)
        }
        Ok(Err(error)) => failed(&format!("{error:#}"), claude_local::storage::CleanupResult::default()),
        Err(error) => failed(&format!("清理存储失败：{error}"), claude_local::storage::CleanupResult::default()),
    }
}
