//! 本机可回收存储空间扫描与安全清理模块（面向 macOS 个人维护）。
//!
//! 安全原则：
//! - 严格按固定白名单 ID 扫描与清理，绝不接受前端传入任意路径；
//! - 体积统计与删除一律使用 `symlink_metadata`，绝不跟随软链进入 `~/.claude` 等用户目录；
//! - 保护正在使用的内置 CLI 最新版本、听写补丁备份（`.dictation-*-backup` 及对应补丁）以及官方 VM 增量基座（`rootfs.img.zst`）；
//! - 涉及运行期目录的项在 Claude 运行时拒绝清理并明确提示。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use serde::Serialize;

use crate::host::host;
use crate::settings::ClaudeLocalSettings;

const STALE_CACHE_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const KEEP_RECENT_SYNC_BACKUPS: usize = 2;
const DICTATION_BACKUP_DIRS: &[&str] = &[".dictation-drain-backup", ".dictation-start-backup"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageItem {
    pub id: String,
    pub title: String,
    pub description: String,
    pub path_display: String,
    pub bytes: u64,
    pub recommended: bool,
    pub requires_stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageReport {
    pub total_bytes: u64,
    pub items: Vec<StorageItem>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub freed_bytes: u64,
    pub cleaned_ids: Vec<String>,
    pub skipped: Vec<String>,
    pub report: StorageReport,
}

#[derive(Debug, Clone)]
struct StorageLayout {
    home: PathBuf,
    app_support: PathBuf,
    state_root: PathBuf,
    three_p_mode: bool,
    code_share_home: bool,
}

fn current_layout() -> Result<StorageLayout> {
    let dirs = crate::user_dirs::BaseDirs::new().context("无法定位用户目录")?;
    let config: ClaudeLocalSettings = host().load_config().unwrap_or_default();
    let code_share_home = config
        .code_share_home
        .unwrap_or_else(|| host().default_code_share_home());
    Ok(StorageLayout {
        home: dirs.home_dir().to_path_buf(),
        app_support: dirs.data_dir().to_path_buf(),
        state_root: host().state_dir().join("claude-local"),
        three_p_mode: config.three_p_mode,
        code_share_home,
    })
}

/// 统计目录真实磁盘占用（不跟随任何软链，避免把软链指向的 `~/.claude` 计入或误删）。
fn dir_size_no_follow(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let mut total = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        total = total.saturating_add(dir_size_no_follow(&entry.path()));
    }
    total
}

/// 删除文件、软链或目录树，遇到软链只解除链接本身，绝不跟随删除目标内容。
fn remove_path_no_follow(path: &Path) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    if meta.file_type().is_symlink() || meta.is_file() {
        fs::remove_file(path)?;
        return Ok(());
    }
    if meta.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            remove_path_no_follow(&entry.path())?;
        }
        fs::remove_dir(path)?;
    }
    Ok(())
}

fn parse_semver_tuple(name: &str) -> Option<Vec<u64>> {
    let parts: Vec<u64> = name
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    (!parts.is_empty()).then_some(parts)
}

fn list_old_cli_version_dirs(claude_code_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(claude_code_dir) else {
        return Vec::new();
    };
    let mut versions: Vec<(Vec<u64>, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let parsed = parse_semver_tuple(&name)?;
            Some((parsed, path))
        })
        .collect();
    if versions.len() <= 1 {
        return Vec::new();
    }
    versions.sort_by(|a, b| a.0.cmp(&b.0));
    versions.pop(); // 保留最新版本
    versions.into_iter().map(|(_, path)| path).collect()
}

fn list_old_sync_backup_dirs(backup_root: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(backup_root) else {
        return Vec::new();
    };
    let mut dirs: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                Some((name, entry.path()))
            } else {
                None
            }
        })
        .collect();
    if dirs.len() <= KEEP_RECENT_SYNC_BACKUPS {
        return Vec::new();
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    let keep_from = dirs.len() - KEEP_RECENT_SYNC_BACKUPS;
    dirs.into_iter().take(keep_from).map(|(_, p)| p).collect()
}

fn dictation_protected_cache_keys(cache_dir: &Path) -> HashSet<String> {
    let mut keys = HashSet::new();
    for dir_name in DICTATION_BACKUP_DIRS {
        let Ok(entries) = fs::read_dir(cache_dir.join(dir_name)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with('.') {
                keys.insert(name.trim_end_matches(".json").to_string());
            }
        }
    }
    keys
}

fn list_stale_cache_files(cache_dir: &Path, now: SystemTime) -> Vec<(PathBuf, u64)> {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return Vec::new();
    };
    let protected = dictation_protected_cache_keys(cache_dir);
    let mut stale = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name.ends_with(".json") || protected.contains(&name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let age = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .unwrap_or_default();
        if age >= STALE_CACHE_AGE {
            let meta_path = PathBuf::from(format!("{}.json", path.display()));
            let meta_len = fs::symlink_metadata(&meta_path)
                .ok()
                .filter(|m| m.is_file())
                .map_or(0, |m| m.len());
            stale.push((path, meta.len().saturating_add(meta_len)));
        }
    }
    stale
}

fn scan_with_layout(layout: &StorageLayout, now: SystemTime) -> StorageReport {
    let mut items = Vec::new();

    // 1. 未使用的 3P 本机版配置目录（含独立 VM 镜像，通常 8-10 GB）
    if !layout.three_p_mode {
        let three_p_dir = layout.app_support.join("Claude-3p");
        let bytes = dir_size_no_follow(&three_p_dir);
        if bytes > 0 {
            items.push(StorageItem {
                id: "three_p_profile".into(),
                title: "未使用的 3P 模式目录".into(),
                description: "当前运行在录制登录模式，Claude-3p 里的旧 VM 镜像与缓存不再使用。".into(),
                path_display: "~/Library/Application Support/Claude-3p".into(),
                bytes,
                recommended: true,
                requires_stopped: false,
                warning: Some("若日后切回 3P 本机版会重新初始化该目录。".into()),
            });
        }

        // 2. 旧 3P 会话记录副本（claude-code-3p）
        let legacy_3p_code = layout.state_root.join("claude-code-3p");
        let bytes = dir_size_no_follow(&legacy_3p_code);
        if bytes > 0 {
            items.push(StorageItem {
                id: "legacy_3p_projects".into(),
                title: "旧 3P 会话记录副本".into(),
                description: "早期 3P 模式遗留的 projects 副本；有效会话已位于 ~/.claude/projects。".into(),
                path_display: "~/.claude-mom/claude-local/claude-code-3p".into(),
                bytes,
                recommended: true,
                requires_stopped: false,
                warning: None,
            });
        }
    }

    // 3. 切到单目录共享（方案 A）后的旧独立目录残留（绝不跟随软链进入 ~/.claude）
    if layout.code_share_home {
        let isolated = layout.home.join(".claude-desktop-local").join("claude-code");
        let bytes = dir_size_no_follow(&isolated);
        if bytes > 0 {
            items.push(StorageItem {
                id: "isolated_code_home".into(),
                title: "旧独立 Code 配置目录与备份".into(),
                description: "已与命令行共用 ~/.claude；该目录及旧 pre-symlink 备份不再需要（清理时不跟随软链，绝不碰 ~/.claude）。".into(),
                path_display: "~/.claude-desktop-local/claude-code".into(),
                bytes,
                recommended: true,
                requires_stopped: true,
                warning: Some("请先退出 Claude Desktop 再清理。".into()),
            });
        }
    }

    // 4. 历史会话同步备份（保留最近 2 份）
    let old_sync_backups = list_old_sync_backup_dirs(&layout.state_root.join("backups/session-sync"));
    if !old_sync_backups.is_empty() {
        let bytes: u64 = old_sync_backups.iter().map(|p| dir_size_no_follow(p)).sum();
        if bytes > 0 {
            items.push(StorageItem {
                id: "session_sync_backups".into(),
                title: format!("历史会话同步备份（{} 份旧档）", old_sync_backups.len()),
                description: format!("自动保留最近 {KEEP_RECENT_SYNC_BACKUPS} 份时间戳备份，仅清理更早的归档。"),
                path_display: "~/.claude-mom/claude-local/backups/session-sync".into(),
                bytes,
                recommended: true,
                requires_stopped: false,
                warning: None,
            });
        }
    }

    // 5. Claude Desktop 内置旧版本 CLI 二进制（严格保留最新版本）
    let old_cli_dirs = list_old_cli_version_dirs(&layout.app_support.join("Claude/claude-code"));
    if !old_cli_dirs.is_empty() {
        let bytes: u64 = old_cli_dirs.iter().map(|p| dir_size_no_follow(p)).sum();
        if bytes > 0 {
            items.push(StorageItem {
                id: "old_cli_versions".into(),
                title: format!("旧版内置 Claude Code（{} 个历史版本）", old_cli_dirs.len()),
                description: "保留最新版本，清理升级后残留的历史内置 CLI 目录。".into(),
                path_display: "~/Library/Application Support/Claude/claude-code".into(),
                bytes,
                recommended: true,
                requires_stopped: true,
                warning: Some("请先退出 Claude Desktop 再清理。".into()),
            });
        }
    }

    // 6. 过期网页静态缓存（超过 7 天，严格保留听写补丁与备份）
    let stale_cache = list_stale_cache_files(&layout.state_root.join(".cache"), now);
    if !stale_cache.is_empty() {
        let bytes: u64 = stale_cache.iter().map(|(_, len)| *len).sum();
        if bytes > 0 {
            items.push(StorageItem {
                id: "stale_http_cache".into(),
                title: format!("过期静态资源缓存（{} 个文件）", stale_cache.len()),
                description: "清理超过 7 天的旧前端资源缓存，自动跳过听写补丁与回滚备份；需要时会按需重新缓存。".into(),
                path_display: "~/.claude-mom/claude-local/.cache".into(),
                bytes,
                recommended: false,
                requires_stopped: false,
                warning: None,
            });
        }
    }

    items.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    let total_bytes = items.iter().map(|item| item.bytes).sum();
    StorageReport { total_bytes, items }
}

fn clean_with_layout(
    layout: &StorageLayout,
    ids: &[String],
    claude_running: bool,
    now: SystemTime,
) -> CleanupResult {
    let requested: HashSet<&str> = ids.iter().map(String::as_str).collect();
    let before = scan_with_layout(layout, now);
    let mut freed_bytes = 0u64;
    let mut cleaned_ids = Vec::new();
    let mut skipped = Vec::new();

    for item in &before.items {
        if !requested.contains(item.id.as_str()) {
            continue;
        }
        if item.requires_stopped && claude_running {
            skipped.push(format!("{}（Claude 正在运行，已跳过）", item.title));
            continue;
        }
        let outcome: Result<()> = match item.id.as_str() {
            "three_p_profile" => remove_path_no_follow(&layout.app_support.join("Claude-3p")),
            "legacy_3p_projects" => remove_path_no_follow(&layout.state_root.join("claude-code-3p")),
            "isolated_code_home" => {
                remove_path_no_follow(&layout.home.join(".claude-desktop-local").join("claude-code"))
            }
            "session_sync_backups" => list_old_sync_backup_dirs(&layout.state_root.join("backups/session-sync"))
                .iter()
                .try_for_each(|dir| remove_path_no_follow(dir)),
            "old_cli_versions" => list_old_cli_version_dirs(&layout.app_support.join("Claude/claude-code"))
                .iter()
                .try_for_each(|dir| remove_path_no_follow(dir)),
            "stale_http_cache" => {
                for (path, _) in list_stale_cache_files(&layout.state_root.join(".cache"), now) {
                    let _ = fs::remove_file(&path);
                    let meta_path = PathBuf::from(format!("{}.json", path.display()));
                    let _ = fs::remove_file(&meta_path);
                }
                Ok(())
            }
            _ => continue,
        };
        match outcome {
            Ok(()) => {
                freed_bytes = freed_bytes.saturating_add(item.bytes);
                cleaned_ids.push(item.id.clone());
            }
            Err(err) => {
                skipped.push(format!("{}（清理失败：{err}）", item.title));
            }
        }
    }

    let report = scan_with_layout(layout, now);
    CleanupResult {
        freed_bytes,
        cleaned_ids,
        skipped,
        report,
    }
}

pub fn scan() -> Result<StorageReport> {
    let layout = current_layout()?;
    Ok(scan_with_layout(&layout, SystemTime::now()))
}

pub fn clean(ids: &[String]) -> Result<CleanupResult> {
    let layout = current_layout()?;
    let claude_running = crate::backend::is_claude_running();
    Ok(clean_with_layout(&layout, ids, claude_running, SystemTime::now()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_layout(root: &Path, three_p_mode: bool, code_share_home: bool) -> StorageLayout {
        StorageLayout {
            home: root.join("home"),
            app_support: root.join("support"),
            state_root: root.join("state/claude-local"),
            three_p_mode,
            code_share_home,
        }
    }

    #[test]
    fn clean_isolated_code_home_never_follows_symlinks_into_real_cli_home() {
        let temp = tempfile::tempdir().unwrap();
        let layout = test_layout(temp.path(), false, true);

        let real_claude = layout.home.join(".claude/projects/demo");
        fs::create_dir_all(&real_claude).unwrap();
        fs::write(real_claude.join("precious.jsonl"), "must-survive").unwrap();

        let isolated = layout.home.join(".claude-desktop-local/claude-code");
        fs::create_dir_all(isolated.join("backups/pre-symlink-1")).unwrap();
        fs::write(isolated.join("backups/pre-symlink-1/old.json"), "x".repeat(2048)).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(layout.home.join(".claude/projects"), isolated.join("projects")).unwrap();

        let report = scan_with_layout(&layout, SystemTime::now());
        let iso_item = report.items.iter().find(|i| i.id == "isolated_code_home").unwrap();
        // 体积只算真实目录，绝不把软链指向的 precious.jsonl 算进去
        assert_eq!(iso_item.bytes, 2048);

        // Claude 运行时拒绝清理 requires_stopped 项
        let blocked = clean_with_layout(&layout, &["isolated_code_home".into()], true, SystemTime::now());
        assert!(blocked.cleaned_ids.is_empty());
        assert_eq!(blocked.skipped.len(), 1);
        assert!(isolated.exists());

        // Claude 退出后安全删除独立目录并解除软链，真实 ~/.claude 毫发无损
        let cleaned = clean_with_layout(&layout, &["isolated_code_home".into()], false, SystemTime::now());
        assert_eq!(cleaned.cleaned_ids, vec!["isolated_code_home"]);
        assert!(!isolated.exists());
        assert_eq!(fs::read_to_string(real_claude.join("precious.jsonl")).unwrap(), "must-survive");
    }

    #[test]
    fn scan_and_clean_preserves_newest_cli_recent_backups_and_dictation_cache() {
        let temp = tempfile::tempdir().unwrap();
        let layout = test_layout(temp.path(), false, true);

        // 1. 旧 CLI 版本保留最新 2.1.345，只清 2.1.341
        let cli_root = layout.app_support.join("Claude/claude-code");
        fs::create_dir_all(cli_root.join("2.1.341")).unwrap();
        fs::create_dir_all(cli_root.join("2.1.345")).unwrap();
        fs::write(cli_root.join("2.1.341/bin"), vec![1u8; 4096]).unwrap();
        fs::write(cli_root.join("2.1.345/bin"), vec![2u8; 4096]).unwrap();

        // 2. session-sync 备份保留最近 2 份
        let sync_bk = layout.state_root.join("backups/session-sync");
        for name in ["20261201-010000", "20261202-010000", "20261203-010000"] {
            fs::create_dir_all(sync_bk.join(name)).unwrap();
            fs::write(sync_bk.join(name).join("a.json"), "backup").unwrap();
        }

        // 3. .cache 跳过听写备份对应的 key
        let cache = layout.state_root.join(".cache");
        fs::create_dir_all(cache.join(".dictation-drain-backup")).unwrap();
        fs::write(cache.join(".dictation-drain-backup/keepme"), "orig").unwrap();
        fs::write(cache.join("keepme"), "patched-dictation").unwrap();
        fs::write(cache.join("stalekey"), "old-asset").unwrap();
        fs::write(cache.join("stalekey.json"), "{}").unwrap();

        let future_now = SystemTime::now() + Duration::from_secs(10 * 24 * 60 * 60);
        let result = clean_with_layout(
            &layout,
            &["old_cli_versions".into(), "session_sync_backups".into(), "stale_http_cache".into()],
            false,
            future_now,
        );
        assert_eq!(result.cleaned_ids.len(), 3);
        assert!(!cli_root.join("2.1.341").exists());
        assert!(cli_root.join("2.1.345/bin").is_file());
        assert!(!sync_bk.join("20261201-010000").exists());
        assert!(sync_bk.join("20261202-010000").exists());
        assert!(sync_bk.join("20261203-010000").exists());
        assert!(cache.join("keepme").is_file(), "dictation patched file must stay protected");
        assert!(!cache.join("stalekey").exists());
        assert!(!cache.join("stalekey.json").exists());
    }
}
