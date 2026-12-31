//! ClaudeMom 的上游：多组 Base URL + Key，直连给 Claude Desktop 完整功能模式用。
//!
//! 三种来源，导入后都只是普通的一组 Base URL + Key：
//! - **cc-switch**：导入 Claude / Desktop 的 Anthropic、Responses 和 Codex API Key 供应商；
//! - **Magpie**：把 Magpie 的本机网关当上游，地址读 `~/.config/magpie/gateway.json`，
//!   token 用 `magpie-claude-desktop`（Magpie 只校验非本机请求，后缀用来归属用量）；
//! - **Codex++**：把 Codex++ 的本机网关当上游，用它签给 Claude Desktop / Claude Code 的 token。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use claude_local::Upstream;

pub const SOURCE_MANUAL: &str = "manual";
pub const SOURCE_CC_SWITCH: &str = "ccswitch";
pub const SOURCE_MAGPIE: &str = "magpie";
pub const SOURCE_CODEX_PLUS_PLUS: &str = "codexpp";

/// Magpie 网关默认端口（`settings.DefaultPort`）。
const MAGPIE_DEFAULT_ADDR: &str = "127.0.0.1:3425";
/// Magpie 按 `magpie-<agent>` 归属用量；本机请求不校验，值只是让客户端有个 token 可带。
const MAGPIE_TOKEN: &str = "magpie-claude-desktop";
const BOOK_FILE: &str = "upstreams.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ApiFormat {
    #[default]
    #[serde(rename = "anthropic")]
    Anthropic,
    #[serde(rename = "openai_responses")]
    OpenaiResponses,
}

impl ApiFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::OpenaiResponses => "openai_responses",
        }
    }
}

/// 一组上游。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpstreamProfile {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub api_format: ApiFormat,
    pub model: String,
    pub small_model: String,
    pub models: Vec<String>,
    pub context_window: Option<u64>,
    /// 模型显示名（上游 `/v1/models` 的 `display_name`）。Magpie 的路由组 id 不可读，全靠它。
    pub model_names: BTreeMap<String, String>,
    /// `manual` / `ccswitch` / `magpie` / `codexpp`。
    pub source: String,
    /// 来源里的标识（cc-switch 的供应商 id 等）；再次导入时据此更新而不是重复添加。
    pub source_id: String,
}

impl UpstreamProfile {
    /// 交给本地兼容服务的上游：默认模型排第一、去重；所有模型共用一个窗口（没声明就不声明）。
    pub fn to_upstream(&self) -> Upstream {
        let model = self.model.trim().to_string();
        let mut models: Vec<String> = Vec::new();
        for candidate in std::iter::once(&self.model).chain(self.models.iter()) {
            let candidate = candidate.trim();
            if !candidate.is_empty() && !models.iter().any(|known| known == candidate) {
                models.push(candidate.to_string());
            }
        }
        // 已有可选模型池时，不在池内的旧 small_model 属于失效残留（例如换密钥/拉取新列表后），
        // 直接回退到默认模型，避免代理把无权限模型插进选择器第 2 位或误路由 Haiku 小任务。
        let small_model = Some(self.small_model.trim())
            .filter(|value| !value.is_empty())
            .filter(|value| self.models.is_empty() || models.iter().any(|known| known == value))
            .map(str::to_string)
            .unwrap_or_else(|| model.clone());
        let window = self.context_window.filter(|window| *window > 0);
        let model_windows = window
            .map(|window| models.iter().map(|id| (id.clone(), window)).collect())
            .unwrap_or_default();
        let provider_labels = reqwest::Url::parse(self.base_url.trim())
            .ok()
            .filter(|url| is_loopback_host(url.host_str()))
            .map(|_| load_magpie_provider_labels(&default_magpie_dir()))
            .unwrap_or_default();
        let extra_small = (!small_model.is_empty() && !models.iter().any(|known| known == &small_model))
            .then_some(&small_model);
        let model_names = models
            .iter()
            .chain(extra_small)
            .map(|id| {
                let raw = self
                    .model_names
                    .get(id)
                    .map(|name| name.trim())
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| claude_local::friendly_model_name(id.rsplit('/').next().unwrap_or(id)));
                let name = with_provider_suffix(id, raw, &provider_labels);
                (id.clone(), serde_json::json!({ "name": name, "description": self.name }))
            })
            .collect();
        Upstream {
            root: self.base_url.trim().trim_end_matches('/').to_string(),
            token: self.api_key.trim().to_string(),
            api_format: self.api_format.as_str().to_string(),
            default_model: model,
            small_model,
            models,
            hidden_models: Vec::new(),
            model_names,
            model_windows,
            default_window: window,
            extra_env: Vec::new(),
        }
    }
}

/// 全部上游与当前选中的那组。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpstreamBook {
    pub profiles: Vec<UpstreamProfile>,
    pub active_id: Option<String>,
}

impl UpstreamBook {
    pub fn active(&self) -> Option<&UpstreamProfile> {
        let id = self.active_id.as_deref()?;
        self.profiles.iter().find(|profile| profile.id == id)
    }

    /// 新增或更新一组：没有 id 的算新增；第一组自动选中。返回它的 id。
    pub fn upsert(&mut self, mut profile: UpstreamProfile) -> String {
        profile.base_url = profile.base_url.trim().trim_end_matches('/').to_string();
        profile.name = profile.name.trim().to_string();
        if profile.name.is_empty() {
            profile.name = host_of(&profile.base_url).unwrap_or_else(|| "未命名".into());
        }
        if profile.source.is_empty() {
            profile.source = SOURCE_MANUAL.into();
        }
        if profile.id.is_empty() {
            profile.id = uuid::Uuid::new_v4().to_string();
        }
        let id = profile.id.clone();
        match self.profiles.iter_mut().find(|known| known.id == id) {
            Some(known) => *known = profile,
            None => self.profiles.push(profile),
        }
        if self.active().is_none() {
            self.active_id = Some(id.clone());
        }
        id
    }

    /// 导入：同一来源同一标识的已有条目只更新地址和 Key，保留用户选过的模型与名字；否则新增。
    /// 返回 `(新增数, 更新数)`。
    pub fn merge_imported(&mut self, imported: Vec<UpstreamProfile>) -> (usize, usize) {
        let (mut added, mut updated) = (0, 0);
        for profile in imported {
            let existing = self.profiles.iter_mut().find(|known| {
                known.source == profile.source && (known.source_id == profile.source_id
                    || (profile.source == SOURCE_CC_SWITCH && same_endpoint(known, &profile)))
            });
            match existing {
                Some(known) => {
                    let protocol_changed = known.api_format != profile.api_format;
                    known.base_url = profile.base_url;
                    known.api_key = profile.api_key;
                    known.api_format = profile.api_format;
                    if protocol_changed {
                        known.models.clear();
                        known.model_names.clear();
                    }
                    if known.model.is_empty() || protocol_changed {
                        known.model = profile.model;
                        known.small_model = profile.small_model;
                    }
                    for model in profile.models {
                        if !known.models.contains(&model) {
                            known.models.push(model);
                        }
                    }
                    known.model_names.extend(profile.model_names);
                    updated += 1;
                }
                None => {
                    self.upsert(UpstreamProfile { id: String::new(), ..profile });
                    added += 1;
                }
            }
        }
        (added, updated)
    }

    pub fn remove(&mut self, id: &str) {
        self.profiles.retain(|profile| profile.id != id);
        if self.active().is_none() {
            self.active_id = self.profiles.first().map(|profile| profile.id.clone());
        }
    }
}

fn host_of(url: &str) -> Option<String> {
    reqwest::Url::parse(url)
        .ok()?
        .host_str()
        .map(str::to_string)
}

pub fn default_book_path() -> PathBuf {
    crate::host::state_dir().join(BOOK_FILE)
}

pub fn load_book(path: &Path) -> Result<UpstreamBook> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("上游配置文件损坏：{}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(UpstreamBook::default()),
        Err(error) => Err(error).with_context(|| format!("读取上游配置失败：{}", path.display())),
    }
}

/// 存盘（含 Key，Unix 上权限收紧到仅本人可读写）。
pub fn save_book(path: &Path, book: &UpstreamBook) -> Result<()> {
    claude_local::fsutil::atomic_write_private(path, &serde_json::to_vec_pretty(book)?)?;
    Ok(())
}


// ── cc-switch ──────────────────────────────────────────────────────────

/// cc-switch 的数据库位置，照它自己的规则找：设置里改过配置目录的（`app_paths.json`）优先，
/// 其次 `~/.cc-switch`；Windows 上默认位置没有时再看 `HOME` 下的旧位置（v3.10.3 留下的）。
pub fn default_cc_switch_db() -> PathBuf {
    let Some(dirs) = claude_local::user_dirs::BaseDirs::new() else {
        return PathBuf::from(".cc-switch/cc-switch.db");
    };
    let home = dirs.home_dir();
    let store = dirs.data_dir().join("com.ccswitch.desktop").join("app_paths.json");
    if let Some(dir) = cc_switch_dir_override(&store, home) {
        return dir.join("cc-switch.db");
    }
    let default_db = home.join(".cc-switch").join("cc-switch.db");
    if cfg!(windows) && !default_db.exists()
        && let Ok(legacy_home) = std::env::var("HOME")
        && !legacy_home.trim().is_empty()
    {
        let legacy_db = PathBuf::from(legacy_home.trim()).join(".cc-switch").join("cc-switch.db");
        if legacy_db.exists() {
            return legacy_db;
        }
    }
    default_db
}

/// cc-switch 设置里自定义的配置目录（存在它的 `app_paths.json` 里）；目录不存在时它自己也会忽略。
fn cc_switch_dir_override(store: &Path, home: &Path) -> Option<PathBuf> {
    let store: Value = serde_json::from_str(&std::fs::read_to_string(store).ok()?).ok()?;
    let raw = store.get("app_config_dir_override")?.as_str()?.trim();
    let path = if raw == "~" {
        home.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        home.join(rest)
    } else if raw.is_empty() {
        return None;
    } else {
        PathBuf::from(raw)
    };
    path.is_dir().then_some(path)
}

pub struct CcSwitchImport {
    pub profiles: Vec<UpstreamProfile>,
    pub skipped: usize,
}

/// 只读导入；Codex 先处理，以其已选真实模型作为重复节点的默认模型。
pub fn cc_switch_import(db: &Path) -> Result<CcSwitchImport> {
    if !db.is_file() {
        bail!("没有找到 cc-switch 的数据库：{}", db.display());
    }
    let connection = rusqlite::Connection::open_with_flags(
        db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("打开 cc-switch 数据库失败：{}", db.display()))?;
    let mut statement = connection.prepare(
        "SELECT id, app_type, name, settings_config, COALESCE(meta, '{}') FROM providers \
         WHERE app_type IN ('claude', 'claude-desktop', 'codex') \
         ORDER BY CASE app_type WHEN 'codex' THEN 0 WHEN 'claude' THEN 1 ELSE 2 END, COALESCE(sort_index, 0), created_at",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut profiles: Vec<UpstreamProfile> = Vec::new();
    let mut skipped = 0;
    for row in rows {
        let (id, app_type, name, settings, meta) = row?;
        // 桌面版的供应商 id 可能和 Claude Code 的重名（cc-switch 按 id + 类别区分），加前缀免得互相覆盖。
        let source_id = if app_type == "claude" { id } else { format!("{app_type}:{id}") };
        let profile = if app_type == "codex" {
            cc_switch_codex_profile(&source_id, &name, &settings, &meta)
        } else {
            cc_switch_profile_with_format(&source_id, &name, &settings, &meta)
        };
        let Some(profile) = profile else {
            skipped += 1;
            continue;
        };
        if let Some(known) = profiles.iter_mut().find(|known| same_endpoint(known, &profile)) {
            merge_models(known, &profile);
        } else {
            profiles.push(profile);
        }
    }
    Ok(CcSwitchImport { profiles, skipped })
}

#[cfg(test)]
fn cc_switch_profiles(db: &Path) -> Result<Vec<UpstreamProfile>> {
    Ok(cc_switch_import(db)?.profiles)
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string)
}

fn uses_managed_account(meta: &Value) -> bool {
    meta["authBinding"]["source"].as_str() == Some("managed_account")
        || matches!(meta["providerType"].as_str(), Some("codex_oauth" | "github_copilot" | "xai_oauth"))
}

/// Direct Responses imports use a base URL, not CC Switch's arbitrary full-URL routing.
/// Only the standard full endpoint can be losslessly represented by the runtime/form.
fn imported_responses_base_url(raw: &str, meta: &Value) -> Option<String> {
    let mut url = reqwest::Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
    {
        return None;
    }
    let path = url.path().to_string();
    if meta["isFullUrl"].as_bool() == Some(true) {
        let base_path = path.strip_suffix("/responses")?;
        if !base_path.ends_with("/v1") { return None; }
        url.set_path(base_path);
    } else if path.trim_end_matches('/').ends_with("/responses") {
        // A full endpoint without its full-URL flag would otherwise be appended twice.
        return None;
    }
    Some(url.as_str().trim_end_matches('/').to_string())
}

fn endpoint_key(profile: &UpstreamProfile) -> String {
    let base = profile.base_url.trim().trim_end_matches('/');
    if profile.api_format == ApiFormat::OpenaiResponses {
        base.strip_suffix("/v1").unwrap_or(base).to_string()
    } else {
        base.to_string()
    }
}

fn same_endpoint(left: &UpstreamProfile, right: &UpstreamProfile) -> bool {
    left.api_format == right.api_format && left.api_key.trim() == right.api_key.trim()
        && endpoint_key(left) == endpoint_key(right)
}

fn merge_models(target: &mut UpstreamProfile, source: &UpstreamProfile) {
    for model in std::iter::once(&source.model).chain(source.models.iter()) {
        if !model.is_empty() && !target.models.contains(model) {
            target.models.push(model.clone());
        }
    }
    if target.model.is_empty() { target.model = source.model.clone(); }
    if target.small_model.is_empty() { target.small_model = source.small_model.clone(); }
    target.model_names.extend(source.model_names.clone());
    if target.context_window.is_none() { target.context_window = source.context_window; }
}

fn cc_switch_profile_with_format(id: &str, name: &str, settings: &str, meta: &str) -> Option<UpstreamProfile> {
    let settings: Value = serde_json::from_str(settings).ok()?;
    let meta: Value = serde_json::from_str(meta).ok()?;
    // Managed OAuth credentials need CC Switch's refresh service, not a direct API Key import.
    if uses_managed_account(&meta) {
        return None;
    }
    let api_format = match meta["apiFormat"].as_str().or_else(|| settings["api_format"].as_str()).unwrap_or("anthropic") {
        "anthropic" => ApiFormat::Anthropic,
        "openai_responses" => ApiFormat::OpenaiResponses,
        _ => return None,
    };
    let env = settings.get("env")?;
    let text = |key: &str| {
        env.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let base_url = text("ANTHROPIC_BASE_URL")?;
    let base_url = if api_format == ApiFormat::OpenaiResponses {
        imported_responses_base_url(&base_url, &meta)?
    } else {
        base_url
    };
    let api_key = text("ANTHROPIC_AUTH_TOKEN")
        .or_else(|| text("ANTHROPIC_API_KEY"))
        .unwrap_or_default();
    if api_format == ApiFormat::OpenaiResponses && api_key.is_empty() { return None; }
    let model = text("ANTHROPIC_MODEL")
        .or_else(|| text("ANTHROPIC_DEFAULT_OPUS_MODEL"))
        .or_else(|| text("ANTHROPIC_DEFAULT_SONNET_MODEL"))
        .unwrap_or_default();
    let small_model = text("ANTHROPIC_DEFAULT_HAIKU_MODEL")
        .or_else(|| text("ANTHROPIC_SMALL_FAST_MODEL"))
        .unwrap_or_default();
    let mut models = Vec::new();
    for key in [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
    ] {
        if let Some(model) = text(key)
            && !models.contains(&model)
        {
            models.push(model);
        }
    }
    let mut profile = UpstreamProfile {
        name: name.trim().to_string(),
        base_url: base_url.trim_end_matches('/').to_string(),
        api_key,
        api_format,
        model,
        small_model,
        models,
        source: SOURCE_CC_SWITCH.into(),
        source_id: id.to_string(),
        ..UpstreamProfile::default()
    };
    if api_format == ApiFormat::OpenaiResponses {
        // Desktop publishes Claude aliases; direct Responses needs each route's actual model.
        if let Some(routes) = meta["claudeDesktopModelRoutes"].as_object() {
            let actual = |id: &str| {
                if id.is_empty() { return String::new(); }
                let route = routes.get(id).or_else(|| {
                    ["opus", "sonnet", "haiku", "fable"].into_iter()
                        .find(|role| id.starts_with("claude-") && id.contains(*role))
                        .and_then(|role| routes.iter().find(|(alias, _)| alias.contains(role)).map(|(_, route)| route))
                });
                route.and_then(|route| route.get("model")).and_then(Value::as_str)
                    .map(str::trim).filter(|model| !model.is_empty()).unwrap_or(id).to_string()
            };
            profile.model = actual(&profile.model);
            profile.small_model = actual(&profile.small_model);
            profile.models = profile.models.iter().map(|model| actual(model)).collect();
            for route in routes.values() {
                if let Some(model) = route.get("model").and_then(Value::as_str).map(str::trim).filter(|model| !model.is_empty()) {
                    if !profile.models.iter().any(|known| known == model) { profile.models.push(model.to_string()); }
                    if let Some(label) = route.get("labelOverride").and_then(Value::as_str).map(str::trim).filter(|label| !label.is_empty()) {
                        profile.model_names.insert(model.to_string(), label.to_string());
                    }
                }
            }
            if profile.model.is_empty() { profile.model = profile.models.first().cloned().unwrap_or_default(); }
            let mut seen = std::collections::HashSet::new();
            profile.models.retain(|model| seen.insert(model.clone()));
        }
    }
    Some(profile)
}

fn cc_switch_codex_profile(id: &str, name: &str, settings: &str, meta: &str) -> Option<UpstreamProfile> {
    let settings: Value = serde_json::from_str(settings).ok()?;
    let meta: Value = serde_json::from_str(meta).ok()?;
    if uses_managed_account(&meta) { return None; }
    let api_key = text(&settings["auth"]["OPENAI_API_KEY"])?;
    let config: toml::Value = settings.get("config")?.as_str()?.parse().ok()?;
    let provider_name = config.get("model_provider")?.as_str()?;
    let provider = config.get("model_providers")?.get(provider_name)?;
    if provider.get("wire_api").and_then(toml::Value::as_str).unwrap_or("responses") != "responses" { return None; }
    if meta["apiFormat"].as_str().is_some_and(|format| !matches!(format, "openai_responses" | "responses")) { return None; }
    let base_url = imported_responses_base_url(provider.get("base_url")?.as_str()?, &meta)?;
    let mut profile = UpstreamProfile {
        name: name.trim().to_string(), base_url, api_key, api_format: ApiFormat::OpenaiResponses,
        model: config.get("model").and_then(toml::Value::as_str).unwrap_or_default().trim().to_string(),
        context_window: config.get("model_context_window").and_then(toml::Value::as_integer)
            .and_then(|value| u64::try_from(value).ok()).filter(|value| *value > 0),
        source: SOURCE_CC_SWITCH.into(), source_id: id.to_string(), ..UpstreamProfile::default()
    };
    if !profile.model.is_empty() { profile.models.push(profile.model.clone()); }
    if let Some(models) = settings["modelCatalog"]["models"].as_array() {
        for entry in models {
            if let Some(model) = text(&entry["model"]).or_else(|| text(&entry["id"])) {
                if !profile.models.contains(&model) { profile.models.push(model.clone()); }
                if let Some(label) = text(&entry["displayName"]).or_else(|| text(&entry["display_name"])) {
                    profile.model_names.insert(model.clone(), label);
                }
                if profile.context_window.is_none() && model == profile.model {
                    profile.context_window = entry["contextWindow"].as_u64().filter(|value| *value > 0);
                }
            }
        }
    }
    if profile.model.is_empty() { profile.model = profile.models.first().cloned().unwrap_or_default(); }
    Some(profile)
}

// ── Magpie ─────────────────────────────────────────────────────────────

pub fn default_magpie_dir() -> PathBuf {
    claude_local::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".config").join("magpie"))
        .unwrap_or_else(|| PathBuf::from(".config/magpie"))
}

/// 把 Magpie 的本机网关当上游。发现顺序同 Magpie 自己：`MAGPIE_ADDR`、`gateway.json`、默认端口。
pub fn magpie_profile(dir: &Path, env_addr: Option<&str>) -> UpstreamProfile {
    let recorded = std::fs::read(dir.join("gateway.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.get("addr").and_then(Value::as_str).map(str::to_string));
    let addr = env_addr
        .map(str::trim)
        .filter(|addr| !addr.is_empty())
        .map(str::to_string)
        .or(recorded)
        .unwrap_or_else(|| MAGPIE_DEFAULT_ADDR.into());
    UpstreamProfile {
        name: "Magpie".into(),
        base_url: format!("http://{}", loopback_addr(&addr)),
        api_key: MAGPIE_TOKEN.into(),
        source: SOURCE_MAGPIE.into(),
        source_id: "gateway".into(),
        ..UpstreamProfile::default()
    }
}

/// 监听在全部网卡（`0.0.0.0` / `[::]` / 只有端口）时，本机连 127.0.0.1。
fn loopback_addr(addr: &str) -> String {
    let addr = addr.trim().trim_start_matches("http://");
    let (host, port) = match addr.rsplit_once(':') {
        Some((host, port)) => (host, port),
        None => return MAGPIE_DEFAULT_ADDR.into(),
    };
    match host {
        "" | "0.0.0.0" | "[::]" | "::" => format!("127.0.0.1:{port}"),
        _ => format!("{host}:{port}"),
    }
}

// ── Codex++ ────────────────────────────────────────────────────────────

/// 把 Codex++ 的本机网关当上游：优先用它给 Claude Desktop 的接入，其次 Claude Code。
/// 两个都没接入时报错，让用户先在 Codex++ 里接入。
pub fn codex_plus_plus_profile(state_dir: &Path) -> Result<UpstreamProfile> {
    let path = state_dir.join("gateway.json");
    let gateway: Value = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("Codex++ 网关配置损坏：{}", path.display()))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error).with_context(|| format!("读取 Codex++ 网关配置失败：{}", path.display())),
    };
    // 本机网关端口：Codex++ 迁移过端口时记在 protocol-proxy-port，没有就是默认的 57321。
    let port = std::fs::read_to_string(state_dir.join("protocol-proxy-port"))
        .ok()
        .and_then(|text| text.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(57321);
    for agent in ["claude-desktop", "claude"] {
        let binding = &gateway["bindings"][agent];
        let enabled = binding["enabled"].as_bool().unwrap_or(false);
        let token = binding["token"].as_str().unwrap_or_default().trim();
        if enabled && !token.is_empty() {
            let model = binding["model"].as_str().unwrap_or_default().trim().to_string();
            return Ok(UpstreamProfile {
                name: "Codex++".into(),
                base_url: format!("http://127.0.0.1:{port}/gw/{agent}"),
                api_key: token.to_string(),
                models: if model.is_empty() { Vec::new() } else { vec![model.clone()] },
                model,
                source: SOURCE_CODEX_PLUS_PLUS.into(),
                source_id: "gateway".into(),
                ..UpstreamProfile::default()
            });
        }
    }
    bail!("Codex++ 里还没有接入 Claude：先在 Codex++ 的「Agent 接入」里接入 Claude Code 或 Claude Desktop")
}

/// Codex++ 的状态目录（`~/.codex-session-delete`）。
pub fn codex_plus_plus_state_dir() -> PathBuf {
    claude_local::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".codex-session-delete"))
        .unwrap_or_else(|| PathBuf::from(".codex-session-delete"))
}

// ── 模型列表 ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamModel {
    pub id: String,
    pub display_name: Option<String>,
    pub context_window: Option<u64>,
}

/// 模型列表的候选地址，按顺序试：
/// 1. Anthropic 风格 `{base}/v1/models`（Magpie / Codex++ 网关都支持）；
/// 2. Base URL 以 `/anthropic` 结尾时（DeepSeek、Kimi 等），去掉这一段再试 OpenAI 风格的
///    `/models`、`/v1/models`——这类地址只把 `/v1/messages` 兼容成 Anthropic 格式，
///    模型列表仍由根地址的 OpenAI 兼容接口提供（DeepSeek 就是 `https://api.deepseek.com/models`）。
///
/// Base URL 带 `/v1` 时直接报错：本地服务发消息是把 `/v1/messages` 直接拼在 Base URL 后面的，
/// 带 `/v1` 的地址对话一定失败；模型列表这边如果迁就它，会把配置错误藏到发消息时才暴露。
fn model_list_urls(base_url: &str, api_format: ApiFormat) -> Result<Vec<reqwest::Url>> {
    let base = reqwest::Url::parse(base_url.trim())
        .with_context(|| format!("Base URL 不是有效地址：{base_url}"))?;
    let path = base.path().trim_end_matches('/');
    if api_format == ApiFormat::Anthropic && path.ends_with("/v1") {
        bail!("Base URL 不要带 /v1（{}）：本地服务会直接拼 /v1/messages，请写成根地址", base_url.trim());
    }
    let mut urls = Vec::new();
    let mut push = |path: &str| {
        let mut url = base.clone();
        url.set_path(path);
        if !urls.contains(&url) {
            urls.push(url);
        }
    };
    if api_format == ApiFormat::OpenaiResponses && path.ends_with("/v1") {
        push(&format!("{path}/models"));
    } else {
        push(&format!("{path}/v1/models"));
    }
    let lower = path.to_ascii_lowercase();
    if api_format == ApiFormat::Anthropic && lower.ends_with("/anthropic") {
        let root = &path[..path.len() - "/anthropic".len()];
        push(&format!("{root}/models"));
        push(&format!("{root}/v1/models"));
    }
    Ok(urls)
}

/// 只有接口不存在（404 / 405）才换下一个候选地址。其它状态说明地址是通的，
/// 再试同一主机上的其它路径没有意义，只会把真正的错误拖慢。
fn may_try_next(status: u16) -> bool {
    matches!(status, 404 | 405)
}

fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1" | "localhost" | "::1" | "[::1]"))
}

fn collect_provider_labels(value: &Value, labels: &mut BTreeMap<String, String>) {
    let pick_name = |obj: &serde_json::Map<String, Value>| {
        ["name", "label", "display_name", "title"].into_iter().find_map(|field| {
            obj.get(field)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
        })
    };
    let mut insert_list = |items: &[Value]| {
        for item in items {
            let Some(obj) = item.as_object() else { continue };
            let Some(id) = ["id", "slug", "prefix"].into_iter().find_map(|field| {
                obj.get(field)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
            }) else {
                continue;
            };
            if let Some(name) = pick_name(obj) {
                labels.insert(id.to_string(), name);
            }
        }
    };
    if let Some(items) = value.as_array() {
        insert_list(items);
    } else if let Some(obj) = value.as_object() {
        if let Some(items) = obj.get("providers").and_then(Value::as_array) {
            insert_list(items);
        } else {
            for (id, item) in obj {
                if let Some(entry) = item.as_object()
                    && !id.trim().is_empty()
                    && let Some(name) = pick_name(entry)
                {
                    labels.insert(id.trim().to_string(), name);
                }
            }
        }
    }
}

/// 从本机 Magpie 配置只读提取 `provider_id -> 显示名`（仅读名称字段，不读密钥或地址）。
/// 自定义调用密钥请求 `/v1/models` 时 Magpie 不返回 `magpie_label`，用此表补齐 `模型名 · 供应商`。
/// 按目录及两份配置文件的 `(len, mtime)` 缓存，避免每 3 秒一次的状态轮询重复读盘解析 JSON。
fn load_magpie_provider_labels(dir: &Path) -> BTreeMap<String, String> {
    type FileStamp = Option<(u64, u128)>;
    type CacheKey = (PathBuf, [FileStamp; 2]);
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(CacheKey, BTreeMap<String, String>)>>> =
        std::sync::OnceLock::new();

    let file_stamp = |path: PathBuf| -> FileStamp {
        let meta = std::fs::metadata(path).ok()?;
        let modified = meta
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos();
        Some((meta.len(), modified))
    };
    let key: CacheKey = (
        dir.to_path_buf(),
        [
            file_stamp(dir.join("plugin-providers.json")),
            file_stamp(dir.join("providers.json")),
        ],
    );
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock()
        && let Some((cached_key, cached_labels)) = guard.as_ref()
        && cached_key == &key
    {
        return cached_labels.clone();
    }

    let mut labels = BTreeMap::new();
    for file in ["plugin-providers.json", "providers.json"] {
        let Ok(bytes) = std::fs::read(dir.join(file)) else { continue };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { continue };
        collect_provider_labels(&value, &mut labels);
    }
    if !labels.is_empty() {
        labels.entry("group".into()).or_insert_with(|| "路由组".into());
    }
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((key, labels.clone()));
    }
    labels
}

fn with_provider_suffix(id: &str, label: String, provider_labels: &BTreeMap<String, String>) -> String {
    let Some((prefix, _)) = id.split_once('/') else {
        return label;
    };
    let prefix = prefix.trim();
    if prefix.is_empty() || label.contains('·') {
        return label;
    }
    let provider = provider_labels.get(prefix).map(String::as_str).unwrap_or(prefix);
    format!("{label} · {provider}")
}

/// 先按 Anthropic 格式拉模型列表，接口不存在时再退回 OpenAI 兼容格式（见 [`model_list_urls`]）。
/// 连接失败、超时等传输层错误直接返回：候选地址都在同一主机，换一个也一样连不上。
pub async fn fetch_models(base_url: &str, api_key: &str, api_format: ApiFormat) -> Result<Vec<UpstreamModel>> {
    let urls = model_list_urls(base_url, api_format)?;
    let loopback = is_loopback_host(urls.first().and_then(reqwest::Url::host_str));
    let mut client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(20));
    if loopback {
        // 本机网关不走系统代理，否则请求会被代理转发出去。
        client = client.no_proxy();
    }
    let provider_labels = if loopback {
        load_magpie_provider_labels(&default_magpie_dir())
    } else {
        BTreeMap::new()
    };
    let client = client.build()?;
    let mut missing = Vec::new();
    for url in urls {
        let mut request = client
            .get(url.clone())
            .bearer_auth(api_key.trim());
        if api_format == ApiFormat::Anthropic {
            request = request.header("x-api-key", api_key.trim()).header("anthropic-version", "2023-06-01");
        }
        let response = request
            .send()
            .await
            .with_context(|| format!("请求模型列表失败：{url}"))?;
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if may_try_next(status.as_u16()) {
            missing.push(url.to_string());
            continue;
        }
        if !status.is_success() {
            let detail: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
            bail!("上游返回 {status}：{detail}（{url}）");
        }
        let models = parse_models_with_providers(&body, &provider_labels)
            .with_context(|| format!("{url} 返回的模型列表无法解析"))?;
        if models.is_empty() {
            bail!("{url} 没有返回模型");
        }
        return Ok(models);
    }
    bail!("没有找到模型列表接口（试过 {}）", missing.join("、"))
}

#[cfg(test)]
fn parse_models(body: &str) -> Result<Vec<UpstreamModel>> {
    parse_models_with_providers(body, &BTreeMap::new())
}

fn parse_models_with_providers(
    body: &str,
    provider_labels: &BTreeMap<String, String>,
) -> Result<Vec<UpstreamModel>> {
    let value: Value = serde_json::from_str(body).context("模型列表不是 JSON")?;
    // Anthropic / Magpie / Codex++ 用 data；个别 OpenAI 兼容网关用 models。
    let entries = value
        .get("data")
        .or_else(|| value.get("models"))
        .and_then(Value::as_array)
        .context("模型列表里没有 data 字段")?;
    let mut seen = BTreeMap::new();
    let mut models = Vec::new();
    for entry in entries {
        let Some(id) = entry.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if id.is_empty() || seen.insert(id.to_string(), ()).is_some() {
            continue;
        }
        models.push(UpstreamModel {
            id: id.to_string(),
            // 优先读 magpie_label 与 Anthropic display_name，再回退 OpenAI 形状的 name；
            // 若 id 带 `provider/` 前缀且展示名未含来源分隔符 `·`，自动补齐来源后缀以免同名模型混淆。
            display_name: ["magpie_label", "display_name"]
                .into_iter()
                .chain(std::iter::once("name"))
                .find_map(|field| {
                    entry
                        .get(field)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|name| !name.is_empty() && *name != id)
                        .map(|name| with_provider_suffix(id, name.to_string(), provider_labels))
                }),
            context_window: entry.get("context_window").and_then(Value::as_u64).filter(|v| *v > 0),
        });
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn upsert_assigns_ids_names_and_selects_the_first_profile() {
        let mut book = UpstreamBook::default();
        let id = book.upsert(UpstreamProfile {
            base_url: "https://api.example.com/".into(),
            ..UpstreamProfile::default()
        });
        assert_eq!(book.active_id.as_deref(), Some(id.as_str()));
        let first = book.active().unwrap();
        assert_eq!(first.base_url, "https://api.example.com");
        assert_eq!(first.name, "api.example.com");
        assert_eq!(first.source, SOURCE_MANUAL);
        // 第二组不抢选中；改名按 id 更新。
        let second = book.upsert(UpstreamProfile { name: "B".into(), ..UpstreamProfile::default() });
        assert_eq!(book.active_id.as_deref(), Some(id.as_str()));
        book.upsert(UpstreamProfile { id: second.clone(), name: "B2".into(), ..UpstreamProfile::default() });
        assert_eq!(book.profiles.len(), 2);
        assert_eq!(book.profiles[1].name, "B2");
        // 删掉选中的那组，选中落到剩下的第一组。
        book.remove(&id);
        assert_eq!(book.active_id.as_deref(), Some(second.as_str()));
    }

    #[test]
    fn reimport_updates_address_and_key_but_keeps_user_choices() {
        let mut book = UpstreamBook::default();
        let imported = |key: &str| UpstreamProfile {
            name: "Kimi".into(),
            base_url: "https://kimi.example".into(),
            api_key: key.into(),
            model: "kimi-k3".into(),
            models: vec!["kimi-k3".into()],
            source: SOURCE_CC_SWITCH.into(),
            source_id: "p1".into(),
            ..UpstreamProfile::default()
        };
        assert_eq!(book.merge_imported(vec![imported("old")]), (1, 0));
        book.profiles[0].name = "我的 Kimi".into();
        book.profiles[0].model = "kimi-k3-turbo".into();
        assert_eq!(book.merge_imported(vec![imported("new")]), (0, 1));
        let profile = &book.profiles[0];
        assert_eq!(profile.api_key, "new");
        assert_eq!(profile.name, "我的 Kimi");
        assert_eq!(profile.model, "kimi-k3-turbo");
    }

    #[test]
    fn book_round_trips_through_disk_and_missing_file_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude-mom").join(BOOK_FILE);
        assert_eq!(load_book(&path).unwrap(), UpstreamBook::default());
        let mut book = UpstreamBook::default();
        book.upsert(UpstreamProfile { base_url: "https://a.example".into(), api_key: "k".into(), ..UpstreamProfile::default() });
        save_book(&path, &book).unwrap();
        assert_eq!(load_book(&path).unwrap(), book);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn cc_switch_claude_providers_are_read_and_non_anthropic_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cc-switch.db");
        let connection = rusqlite::Connection::open(&db).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, \
                 meta TEXT DEFAULT '{}', sort_index INTEGER, created_at INTEGER, is_current BOOLEAN);",
            )
            .unwrap();
        let insert = |id: &str, app: &str, name: &str, settings: Value, meta: Value| {
            connection
                .execute(
                    "INSERT INTO providers (id, app_type, name, settings_config, meta, sort_index, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, 0, 0)",
                    rusqlite::params![id, app, name, settings.to_string(), meta.to_string()],
                )
                .unwrap();
        };
        insert(
            "a",
            "claude",
            "GLM",
            json!({"env": {
                "ANTHROPIC_BASE_URL": "https://open.bigmodel.example/api/anthropic",
                "ANTHROPIC_AUTH_TOKEN": "tok",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": "glm-5-air"
            }}),
            json!({}),
        );
        insert(
            "b",
            "claude",
            "OpenRouter",
            json!({"env": {"ANTHROPIC_BASE_URL": "https://openrouter.example", "ANTHROPIC_API_KEY": "x"}}),
            json!({"apiFormat": "openai_chat"}),
        );
        insert("c", "codex", "Codex", json!({"env": {"ANTHROPIC_BASE_URL": "https://x"}}), json!({}));
        insert("d", "claude", "无地址", json!({"env": {}}), json!({}));
        // cc-switch 4.x 给 Claude 桌面版单独配的供应商；id 和 Claude Code 的重名也不互相覆盖。
        insert(
            "a",
            "claude-desktop",
            "Kimi",
            json!({"env": {"ANTHROPIC_BASE_URL": "https://kimi.example/anthropic", "ANTHROPIC_AUTH_TOKEN": "k"}}),
            json!({"claudeDesktopMode": "direct", "apiFormat": "anthropic"}),
        );
        // 两边配了同一组地址和 Key：只收一次。
        insert(
            "e",
            "claude-desktop",
            "GLM（桌面）",
            json!({"env": {"ANTHROPIC_BASE_URL": "https://open.bigmodel.example/api/anthropic", "ANTHROPIC_AUTH_TOKEN": "tok"}}),
            json!({"claudeDesktopMode": "direct"}),
        );
        drop(connection);

        let profiles = cc_switch_profiles(&db).unwrap();
        assert_eq!(profiles.len(), 2);
        let kimi = &profiles[1];
        assert_eq!((kimi.name.as_str(), kimi.base_url.as_str()), ("Kimi", "https://kimi.example/anthropic"));
        assert_eq!(kimi.source_id, "claude-desktop:a");
        let glm = &profiles[0];
        assert_eq!(glm.name, "GLM");
        assert_eq!(glm.api_key, "tok");
        assert_eq!(glm.model, "glm-5");
        assert_eq!(glm.small_model, "glm-5-air");
        assert_eq!(glm.models, ["glm-5", "glm-5-air"]);
        assert_eq!((glm.source.as_str(), glm.source_id.as_str()), (SOURCE_CC_SWITCH, "a"));
        assert!(cc_switch_profiles(&dir.path().join("missing.db")).is_err());
    }

    #[test]
    fn cc_switch_reports_skipped_unsupported_formats() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cc-switch.db");
        let connection = rusqlite::Connection::open(&db).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, \
                 meta TEXT DEFAULT '{}', sort_index INTEGER, created_at INTEGER);
                 INSERT INTO providers VALUES ('x', 'claude-desktop', 'DeepSeek', \
                 '{\"env\":{\"ANTHROPIC_BASE_URL\":\"https://api.deepseek.example\"}}', \
                 '{\"apiFormat\":\"openai_chat\"}', 0, 0);",
            )
            .unwrap();
        drop(connection);
        let report = cc_switch_import(&db).unwrap();
        assert!(report.profiles.is_empty());
        assert_eq!(report.skipped, 1);
    }

    #[test]
    fn cc_switch_custom_config_dir_is_honoured() {
        let dir = tempfile::tempdir().unwrap();
        let custom = dir.path().join("my-ccs");
        std::fs::create_dir_all(&custom).unwrap();
        let store = dir.path().join("app_paths.json");
        std::fs::write(&store, json!({"app_config_dir_override": custom.to_string_lossy()}).to_string()).unwrap();
        assert_eq!(cc_switch_dir_override(&store, dir.path()), Some(custom.clone()));
        std::fs::write(&store, json!({"app_config_dir_override": "~/my-ccs"}).to_string()).unwrap();
        assert_eq!(cc_switch_dir_override(&store, dir.path()), Some(custom));
        // 目录不存在、没设置：都回到默认位置。
        std::fs::write(&store, json!({"app_config_dir_override": "/nope/missing"}).to_string()).unwrap();
        assert_eq!(cc_switch_dir_override(&store, dir.path()), None);
        assert_eq!(cc_switch_dir_override(&dir.path().join("none.json"), dir.path()), None);
    }

    #[test]
    fn magpie_gateway_is_discovered_like_magpie_does() {
        let dir = tempfile::tempdir().unwrap();
        // 没有 gateway.json：默认端口。
        assert_eq!(magpie_profile(dir.path(), None).base_url, "http://127.0.0.1:3425");
        std::fs::write(dir.path().join("gateway.json"), r#"{"addr":"0.0.0.0:4111","pid":1}"#).unwrap();
        let profile = magpie_profile(dir.path(), None);
        assert_eq!(profile.base_url, "http://127.0.0.1:4111");
        assert_eq!(profile.api_key, "magpie-claude-desktop");
        assert_eq!(profile.source, SOURCE_MAGPIE);
        // MAGPIE_ADDR 优先。
        assert_eq!(magpie_profile(dir.path(), Some("127.0.0.1:5000")).base_url, "http://127.0.0.1:5000");
    }

    #[test]
    fn codex_plus_plus_gateway_needs_a_claude_binding() {
        let dir = tempfile::tempdir().unwrap();
        assert!(codex_plus_plus_profile(dir.path()).is_err(), "没接入 Claude 时报错");
        std::fs::write(dir.path().join("protocol-proxy-port"), "58001\n").unwrap();
        std::fs::write(
            dir.path().join("gateway.json"),
            json!({"bindings": {"claude": {"enabled": true, "token": "cpp-token", "model": "deepseek/v4"}}})
                .to_string(),
        )
        .unwrap();
        let profile = codex_plus_plus_profile(dir.path()).unwrap();
        assert_eq!(profile.base_url, "http://127.0.0.1:58001/gw/claude");
        assert_eq!(profile.api_key, "cpp-token");
        assert_eq!(profile.model, "deepseek/v4");
        assert_eq!(profile.source, SOURCE_CODEX_PLUS_PLUS);
    }

    #[test]
    fn model_lists_parse_anthropic_shape_with_optional_windows() {
        let models = parse_models(
            &json!({"data": [
                {"id": "a/claude-opus", "context_window": 1_000_000, "display_name": "Claude Opus · A"},
                {"id": "agentrouter/gpt-6.1-sol", "display_name": "GPT-6.1 Sol", "magpie_label": "GPT-6.1 Sol · AgentRouter"},
                {"id": "zed/gpt-6.1-sol", "display_name": "GPT-6.1 Sol · Zed", "magpie_label": "zed/gpt-6.1-sol"},
                {"id": "b/glm-5"},
                {"id": "b/glm-5"},
                {"id": ""}
            ]})
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            models,
            [
                UpstreamModel { id: "a/claude-opus".into(), display_name: Some("Claude Opus · A".into()), context_window: Some(1_000_000) },
                UpstreamModel { id: "agentrouter/gpt-6.1-sol".into(), display_name: Some("GPT-6.1 Sol · AgentRouter".into()), context_window: None },
                UpstreamModel { id: "zed/gpt-6.1-sol".into(), display_name: Some("GPT-6.1 Sol · Zed".into()), context_window: None },
                UpstreamModel { id: "b/glm-5".into(), display_name: None, context_window: None },
            ]
        );
        assert!(parse_models("{}").is_err());
    }

    #[test]
    fn model_lists_parse_openai_shape_from_deepseek() {
        let models = parse_models(
            &json!({"object": "list", "data": [
                {"id": "deepseek-flash", "object": "model", "owned_by": "deepseek", "name": "DeepSeek Flash", "context_window": 128_000},
                {"id": "deepseek-v4-pro", "object": "model", "owned_by": "deepseek"}
            ]})
            .to_string(),
        )
        .unwrap();
        assert_eq!(models[0].display_name.as_deref(), Some("DeepSeek Flash"));
        assert_eq!(models[0].context_window, Some(128_000));
        assert_eq!(models[1].display_name, None);
    }

    #[test]
    fn prefixed_models_without_magpie_label_append_provider_suffix() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("plugin-providers.json"),
            json!([{"id": "joycode", "name": "JoyCode"}]).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.path().join("providers.json"),
            json!({"providers": [
                {"id": "zhipu", "name": "质谱GLM"},
                {"id": "joycode"}
            ]})
            .to_string(),
        )
        .unwrap();
        let labels = load_magpie_provider_labels(dir.path());
        let models = parse_models_with_providers(
            &json!({"data": [
                {"id": "zhipu/glm-5.4", "display_name": "GLM-5.4"},
                {"id": "joycode/glm-5.4-hash", "display_name": "GLM-5.4"},
                {"id": "group/claude-opus-5-5", "display_name": "claude-opus-5-5"},
                {"id": "custom/foo", "display_name": "Foo"},
                {"id": "zhipu/already", "display_name": "Already · Custom"}
            ]})
            .to_string(),
            &labels,
        )
        .unwrap();
        assert_eq!(models[0].display_name.as_deref(), Some("GLM-5.4 · 质谱GLM"));
        assert_eq!(models[1].display_name.as_deref(), Some("GLM-5.4 · JoyCode"));
        assert_eq!(models[2].display_name.as_deref(), Some("claude-opus-5-5 · 路由组"));
        assert_eq!(models[3].display_name.as_deref(), Some("Foo · custom"));
        assert_eq!(models[4].display_name.as_deref(), Some("Already · Custom"));

        // 无本机 Magpie 表时（如远端多供应商网关）回退原始前缀
        let raw = parse_models(&json!({"data": [{"id": "acme/glm-5.4", "display_name": "GLM-5.4"}]}).to_string()).unwrap();
        assert_eq!(raw[0].display_name.as_deref(), Some("GLM-5.4 · acme"));
    }

    #[test]
    fn anthropic_base_falls_back_to_the_root_openai_model_list() {
        let urls = |base: &str| -> Vec<String> { model_list_urls(base, ApiFormat::Anthropic).unwrap().iter().map(reqwest::Url::to_string).collect() };
        // DeepSeek：先试 Anthropic 风格的 /v1/models，再试根地址的 OpenAI 风格列表。
        assert_eq!(
            urls("https://api.deepseek.com/anthropic"),
            [
                "https://api.deepseek.com/anthropic/v1/models",
                "https://api.deepseek.com/models",
                "https://api.deepseek.com/v1/models",
            ]
        );
        // 不以 /anthropic 结尾的上游（Magpie、Codex++、普通代理）只试一条。
        assert_eq!(urls("http://127.0.0.1:3425"), ["http://127.0.0.1:3425/v1/models"]);
        assert_eq!(urls("http://127.0.0.1:58001/gw/claude"), ["http://127.0.0.1:58001/gw/claude/v1/models"]);
        // Base URL 带 /v1 时直接报错：这类配置发消息本来就会失败，不能把错误藏起来。
        for base in ["https://api.example.com/v1", "https://api.example.com/v1/"] {
            let error = format!("{:#}", model_list_urls(base, ApiFormat::Anthropic).unwrap_err());
            assert!(error.contains("不要带 /v1"), "{error}");
        }
        // 大小写不敏感地识别 /anthropic 后缀，路径本身保留原样；结尾斜杠忽略。
        assert_eq!(&urls("https://api.deepseek.com/Anthropic/")[1..], &urls("https://api.deepseek.com/anthropic")[1..]);
        assert!(model_list_urls("not a url", ApiFormat::Anthropic).is_err());
    }

    #[test]
    fn profiles_without_api_format_remain_anthropic() {
        let profile: UpstreamProfile = serde_json::from_value(json!({
            "baseUrl": "https://api.example.com", "model": "original-model"
        })).unwrap();
        assert_eq!(profile.api_format, ApiFormat::Anthropic);
        assert_eq!(profile.to_upstream().api_format, "anthropic");
        assert_eq!(serde_json::to_value(profile).unwrap()["apiFormat"], "anthropic");
    }

    #[test]
    fn reimport_protocol_change_replaces_old_model_aliases() {
        let mut book = UpstreamBook::default();
        book.merge_imported(vec![UpstreamProfile {
            source: SOURCE_CC_SWITCH.into(), source_id: "fixture".into(),
            base_url: "https://fixture.example".into(), model: "claude-old-alias".into(),
            models: vec!["claude-old-alias".into()], ..UpstreamProfile::default()
        }]);
        book.merge_imported(vec![UpstreamProfile {
            source: SOURCE_CC_SWITCH.into(), source_id: "fixture".into(),
            base_url: "https://fixture.example".into(), api_format: ApiFormat::OpenaiResponses,
            model: "gpt-6-astra".into(), models: vec!["gpt-6-astra".into()], ..UpstreamProfile::default()
        }]);
        assert_eq!(book.profiles.len(), 1);
        assert_eq!(book.profiles[0].model, "gpt-6-astra");
        assert_eq!(book.profiles[0].models, ["gpt-6-astra"]);
    }

    fn responses_codex_settings() -> Value {
        json!({
            "auth": {"OPENAI_API_KEY": "fixture-key-not-real"},
            "config": "model = 'gpt-6-astra'\nmodel_provider = 'fixture.provider'\n[model_providers.'fixture.provider']\nbase_url = 'https://responses.example/v1/'\nwire_api = 'responses'\n",
            "modelCatalog": {"models": [
                {"model": "gpt-6-astra", "displayName": "Astra", "contextWindow": 272000},
                {"model": "gpt-6.1-sol", "displayName": "Sol"}
            ]}
        })
    }

    fn import_responses_fixture_urls(base_url: &str, meta: &Value) -> [Option<UpstreamProfile>; 2] {
        let mut codex = responses_codex_settings();
        let mut config: toml::Value = codex["config"].as_str().unwrap().parse().unwrap();
        config["model_providers"]["fixture.provider"]["base_url"] = toml::Value::String(base_url.into());
        codex["config"] = json!(toml::to_string(&config).unwrap());
        let desktop = json!({"env": {
            "ANTHROPIC_BASE_URL": base_url,
            "ANTHROPIC_AUTH_TOKEN": "fixture-stale-key-not-real",
            "ANTHROPIC_MODEL": "gpt-6-astra"
        }});
        let mut desktop_meta = meta.clone();
        desktop_meta["apiFormat"] = json!("openai_responses");
        [
            cc_switch_codex_profile("codex:fixture", "Codex", &codex.to_string(), &meta.to_string()),
            cc_switch_profile_with_format("claude-desktop:fixture", "Desktop", &desktop.to_string(), &desktop_meta.to_string()),
        ]
    }

    #[test]
    fn managed_account_bindings_skip_stale_api_keys_in_both_importers() {
        let meta = json!({"authBinding": {"source": "managed_account", "accountId": "fixture-account"}});
        for imported in import_responses_fixture_urls("https://responses.example/v1", &meta) {
            assert!(imported.is_none(), "managed credentials must not become direct API keys");
        }
        let settings = json!({"env": {
            "ANTHROPIC_BASE_URL": "https://anthropic.example",
            "ANTHROPIC_AUTH_TOKEN": "fixture-stale-key-not-real",
            "ANTHROPIC_MODEL": "fixture-model"
        }});
        assert!(cc_switch_profile_with_format("desktop:managed", "Managed", &settings.to_string(), &meta.to_string()).is_none());
        let ordinary = json!({"authBinding": {"source": "api_key"}});
        for imported in import_responses_fixture_urls("https://responses.example/v1", &ordinary) {
            assert!(imported.is_some(), "API-key bindings remain supported");
        }
    }

    #[test]
    fn responses_full_endpoint_imports_normalize_to_a_usable_base() {
        for (full_url, base_url) in [
            ("https://responses.example/v1/responses", "https://responses.example/v1"),
            ("https://responses.example/custom/v1/responses", "https://responses.example/custom/v1"),
        ] {
            for imported in import_responses_fixture_urls(full_url, &json!({"isFullUrl": true})) {
                let profile = imported.expect("standard Responses full endpoint is supported");
                assert_eq!(profile.base_url, base_url);
                assert_eq!(profile.to_upstream().root, base_url);
                assert_eq!(model_list_urls(&profile.base_url, profile.api_format).unwrap()[0].as_str(), format!("{base_url}/models"));
            }
        }
        for full_url in ["https://responses.example/custom/endpoint", "https://responses.example/responses", "https://responses.example/v1", "https://responses.example/v1/responses/"] {
            for imported in import_responses_fixture_urls(full_url, &json!({"isFullUrl": true})) {
                assert!(imported.is_none(), "nonstandard full routes must not be silently rewritten");
            }
        }
        for imported in import_responses_fixture_urls("https://responses.example/v1/responses", &json!({})) {
            assert!(imported.is_none(), "an unmarked endpoint is not a base URL");
        }
    }

    #[test]
    fn responses_imports_reject_urls_with_unsupported_or_sensitive_components() {
        for base_url in [
            "ftp://responses.example/v1", "not a URL",
            "https://fixture-user@responses.example/v1",
            "https://fixture-user:fixture-password@responses.example/v1",
            "https://responses.example/v1?api-version=fixture",
            "https://responses.example/v1#fixture",
            "https://responses.example/v1?", "https://responses.example/v1#",
        ] {
            for imported in import_responses_fixture_urls(base_url, &json!({})) {
                assert!(imported.is_none(), "unsupported URL components must not reach the saved base URL");
            }
        }
        for full_url in [
            "https://responses.example/v1/responses?api-version=fixture",
            "https://responses.example/v1/responses#fixture",
            "https://fixture-user:fixture-password@responses.example/v1/responses",
        ] {
            for imported in import_responses_fixture_urls(full_url, &json!({"isFullUrl": true})) {
                assert!(imported.is_none(), "full endpoint normalization must not discard URL semantics");
            }
        }
    }

    #[test]
    fn codex_toml_import_uses_selected_provider_and_actual_models() {
        let mut settings = responses_codex_settings();
        settings["config"] = json!(format!("{}\n[model_providers.other]\nbase_url = 'https://wrong.example'\n", settings["config"].as_str().unwrap()));
        let profile = cc_switch_codex_profile("codex:fixture", "Responses", &settings.to_string(), "{}").unwrap();
        assert_eq!(profile.source_id, "codex:fixture");
        assert_eq!(profile.api_format, ApiFormat::OpenaiResponses);
        assert_eq!(profile.to_upstream().api_format, "openai_responses");
        assert_eq!(profile.base_url, "https://responses.example/v1");
        assert_eq!(profile.model, "gpt-6-astra");
        assert_eq!(profile.models, ["gpt-6-astra", "gpt-6.1-sol"]);
        assert_eq!(profile.model_names["gpt-6-astra"], "Astra");
        assert_eq!(profile.context_window, Some(272000));
        settings["auth"] = json!({"tokens": {"access_token": "fixture-oauth-not-real"}});
        assert!(cc_switch_codex_profile("codex:official", "Official", &settings.to_string(), "{}").is_none());
        settings = responses_codex_settings();
        settings["config"] = json!("model = [ malformed");
        assert!(cc_switch_codex_profile("codex:invalid", "Invalid", &settings.to_string(), "{}").is_none());
        settings["config"] = json!("model_provider = 'p'\n[model_providers.p]\nbase_url = 'https://chat.example'\nwire_api = 'chat'");
        assert!(cc_switch_codex_profile("codex:chat", "Chat", &settings.to_string(), "{}").is_none());
    }

    #[test]
    fn desktop_responses_import_replaces_route_aliases_with_actual_models() {
        let settings = json!({"env": {
            "ANTHROPIC_BASE_URL": "https://responses.example", "ANTHROPIC_AUTH_TOKEN": "fixture-key-not-real",
            "ANTHROPIC_MODEL": "claude-opus-alias", "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-haiku-alias"
        }});
        let meta = json!({"apiFormat": "openai_responses", "claudeDesktopModelRoutes": {
            "claude-opus-alias": {"model": "gpt-6-astra", "labelOverride": "Astra"},
            "claude-haiku-alias": {"model": "gpt-6.1-sol", "labelOverride": "Sol"}
        }});
        let profile = cc_switch_profile_with_format("claude-desktop:fixture", "Desktop", &settings.to_string(), &meta.to_string()).unwrap();
        assert_eq!(profile.model, "gpt-6-astra");
        assert_eq!(profile.small_model, "gpt-6.1-sol");
        assert_eq!(profile.models, ["gpt-6-astra", "gpt-6.1-sol"]);
        assert!(!profile.models.iter().any(|model| model.starts_with("claude-")));
        assert_eq!(profile.model_names["gpt-6-astra"], "Astra");
    }

    #[test]
    fn cc_switch_deduplicates_protocol_endpoints_and_merges_model_lists() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cc-switch.db");
        let connection = rusqlite::Connection::open(&db).unwrap();
        connection.execute_batch("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, meta TEXT, sort_index INTEGER, created_at INTEGER);").unwrap();
        let insert = |id: &str, app: &str, settings: Value, meta: Value| {
            connection.execute("INSERT INTO providers VALUES (?1, ?2, 'Fixture', ?3, ?4, 0, 0)", rusqlite::params![id, app, settings.to_string(), meta.to_string()]).unwrap();
        };
        insert("same", "codex", responses_codex_settings(), json!({}));
        insert("same", "claude-desktop", json!({"env": {
            "ANTHROPIC_BASE_URL": "https://responses.example/", "ANTHROPIC_AUTH_TOKEN": "fixture-key-not-real", "ANTHROPIC_MODEL": "claude-opus-alias"
        }}), json!({"apiFormat": "openai_responses", "claudeDesktopModelRoutes": {
            "claude-opus-alias": {"model": "gpt-extra"}
        }}));
        insert("same", "claude", json!({"env": {
            "ANTHROPIC_BASE_URL": "https://responses.example", "ANTHROPIC_AUTH_TOKEN": "fixture-key-not-real", "ANTHROPIC_MODEL": "anthropic-model"
        }}), json!({}));
        drop(connection);
        let report = cc_switch_import(&db).unwrap();
        assert_eq!(report.skipped, 0);
        assert_eq!(report.profiles.len(), 2, "different protocols remain separate");
        let responses = &report.profiles[0];
        assert_eq!(responses.source_id, "codex:same");
        assert_eq!(responses.model, "gpt-6-astra");
        assert_eq!(responses.models, ["gpt-6-astra", "gpt-6.1-sol", "gpt-extra"]);
        let mut book = UpstreamBook::default();
        assert_eq!(book.merge_imported(report.profiles.clone()), (2, 0));
        assert_eq!(book.merge_imported(report.profiles), (0, 2));
        assert_eq!(book.profiles.len(), 2);
    }

    #[test]
    fn responses_model_urls_accept_v1_without_duplicating_it() {
        for base in ["https://responses.example", "https://responses.example/v1", "https://responses.example/v1/"] {
            let urls = model_list_urls(base, ApiFormat::OpenaiResponses).unwrap();
            assert_eq!(urls[0].as_str(), "https://responses.example/v1/models");
        }
        assert_eq!(model_list_urls("https://responses.example/custom/v1", ApiFormat::OpenaiResponses).unwrap()[0].path(), "/custom/v1/models");
    }

    #[test]
    fn only_missing_endpoints_try_the_next_url() {
        assert!(may_try_next(404));
        assert!(may_try_next(405));
        for status in [200, 401, 403, 500] {
            assert!(!may_try_next(status), "{status}");
        }
    }

    #[test]
    fn to_upstream_drops_stale_small_model_outside_configured_pool() {
        let stale = UpstreamProfile {
            name: "Magpie".into(),
            base_url: "https://gateway.example".into(),
            api_key: "fixture-key".into(),
            model: "joycode/kimi".into(),
            small_model: "joycode/revoked-sol".into(),
            models: vec!["joycode/kimi".into(), "group/fable".into()],
            ..UpstreamProfile::default()
        };
        let upstream = stale.to_upstream();
        assert_eq!(upstream.small_model, "joycode/kimi");
        assert!(!upstream.models.iter().any(|id| id == "joycode/revoked-sol"));
        assert!(!upstream.model_names.contains_key("joycode/revoked-sol"));

        // 仍在池内的 small_model 正常保留
        let valid = UpstreamProfile {
            small_model: "group/fable".into(),
            ..stale.clone()
        };
        assert_eq!(valid.to_upstream().small_model, "group/fable");

        // 未声明 models 列表的手填配置仍允许单独指定 small_model，并补齐显示名
        let manual = UpstreamProfile {
            models: vec![],
            model_names: BTreeMap::from([("joycode/fast".into(), "Fast Model".into())]),
            small_model: "joycode/fast".into(),
            ..stale
        };
        let manual_up = manual.to_upstream();
        assert_eq!(manual_up.small_model, "joycode/fast");
        assert_eq!(manual_up.model_names["joycode/fast"]["name"], "Fast Model · joycode");
    }
}
