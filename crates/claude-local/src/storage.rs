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
/// `Claude-3p` 中仅允许清理的可重建 VM/缓存子目录（严格保留 `configLibrary*`、`claude-code-sessions` 与配置文件）。
const THREE_P_CLEANABLE_SUBDIRS: &[&str] = &[
    "vm_bundles",
    "claude-code",
    "claude-code-vm",
    "Cache",
    "Cache.noindex",
    "Code Cache",
    "GPUCache",
    "GPUPersistentCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "GraphiteDawnCache",
    "Partitions",
    "local-agent-mode-sessions",
];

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

/// 删除文件、软链、Unix socket/FIFO 或目录树，遇到软链只解除链接本身，绝不跟随删除目标内容。
fn remove_path_no_follow(path: &Path) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    if meta.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            remove_path_no_follow(&entry.path())?;
        }
        fs::remove_dir(path)?;
    } else {
        // symlink_metadata.is_dir() 对软链恒为 false；regular file / symlink / socket / FIFO 均经 unlink 删除。
        fs::remove_file(path)?;
    }
    Ok(())
}

fn list_three_p_cleanable_dirs(three_p_dir: &Path) -> Vec<PathBuf> {
    THREE_P_CLEANABLE_SUBDIRS
        .iter()
        .map(|name| three_p_dir.join(name))
        .filter(|path| fs::symlink_metadata(path).is_ok())
        .collect()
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

    // 1. 未使用的 3P 模式可重建 VM/缓存子目录（严格保留 configLibrary、备份与 3P 会话记录）
    if !layout.three_p_mode {
        let three_p_dir = layout.app_support.join("Claude-3p");
        let cleanable = list_three_p_cleanable_dirs(&three_p_dir);
        let bytes: u64 = cleanable.iter().map(|dir| dir_size_no_follow(dir)).sum();
        if bytes > 0 {
            items.push(StorageItem {
                id: "three_p_profile".into(),
                title: "未使用的 3P 模式 VM 与缓存".into(),
                description: "仅清理 Claude-3p 内可重建的 VM 镜像与浏览器缓存子目录，严格保留 configLibrary、备份与 3P 会话记录。".into(),
                path_display: "~/Library/Application Support/Claude-3p/{vm_bundles,Cache,...}".into(),
                bytes,
                recommended: false,
                requires_stopped: true,
                warning: Some("请先退出 Claude Desktop 再清理；若日后切回 3P 本机版会按需重建 VM 与缓存。".into()),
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
                requires_stopped: true,
                warning: Some("请先退出 Claude Desktop 再清理。".into()),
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
            "three_p_profile" => list_three_p_cleanable_dirs(&layout.app_support.join("Claude-3p"))
                .iter()
                .try_for_each(|dir| remove_path_no_follow(dir)),
            "legacy_3p_projects" => remove_path_no_follow(&layout.state_root.join("claude-code-3p")),
            "isolated_code_home" => {
                let isolated = layout.home.join(".claude-desktop-local").join("claude-code");
                // 删除前先无损补齐独立目录中尚未合并的真实 projects 记录到 ~/.claude（软链会被自动跳过），
                // 若抢救复制失败则中止删除，绝不丢失未合并会话。
                crate::backend::merge_projects_checked(&isolated, &layout.home.join(".claude"))
                    .context("清理前抢救合并独立目录会话记录失败")
                    .and_then(|()| remove_path_no_follow(&isolated))
            }
            "session_sync_backups" => list_old_sync_backup_dirs(&layout.state_root.join("backups/session-sync"))
                .iter()
                .try_for_each(|dir| remove_path_no_follow(dir)),
            "old_cli_versions" => list_old_cli_version_dirs(&layout.app_support.join("Claude/claude-code"))
                .iter()
                .try_for_each(|dir| remove_path_no_follow(dir)),
            "stale_http_cache" => list_stale_cache_files(&layout.state_root.join(".cache"), now)
                .iter()
                .try_for_each(|(path, _)| -> Result<()> {
                    for target in [path.clone(), PathBuf::from(format!("{}.json", path.display()))] {
                        match fs::remove_file(&target) {
                            Ok(()) => {}
                            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                            Err(err) => return Err(err.into()),
                        }
                    }
                    Ok(())
                }),
            _ => continue,
        };
        match outcome {
            Ok(()) => {
                cleaned_ids.push(item.id.clone());
            }
            Err(err) => {
                skipped.push(format!("{}（清理失败：{err}）", item.title));
            }
        }
    }

    let report = scan_with_layout(layout, now);
    // 用清理前后扫描体积的实际差值计算释放字节数（防止部分跳过或竞态虚报）。
    for id in &cleaned_ids {
        let before_bytes = before.items.iter().find(|i| &i.id == id).map_or(0, |i| i.bytes);
        let after_bytes = report.items.iter().find(|i| &i.id == id).map_or(0, |i| i.bytes);
        freed_bytes = freed_bytes.saturating_add(before_bytes.saturating_sub(after_bytes));
    }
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
    let _guard = crate::backend::try_lock_operation()?;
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

    #[test]
    fn clean_three_p_preserves_config_library_backups_and_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let layout = test_layout(temp.path(), false, true);
        let three_p = layout.app_support.join("Claude-3p");
        fs::create_dir_all(three_p.join("vm_bundles")).unwrap();
        fs::create_dir_all(three_p.join("Cache")).unwrap();
        fs::create_dir_all(three_p.join("configLibrary")).unwrap();
        fs::create_dir_all(three_p.join("configLibrary.codex-plus-backup")).unwrap();
        fs::create_dir_all(three_p.join("claude-code-sessions")).unwrap();
        fs::write(three_p.join("vm_bundles/rootfs.img"), vec![7u8; 8192]).unwrap();
        fs::write(three_p.join("Cache/entry"), vec![9u8; 1024]).unwrap();
        fs::write(three_p.join("configLibrary/egress.json"), "keep-egress").unwrap();
        fs::write(three_p.join("configLibrary.codex-plus-backup/orig.json"), "keep-backup").unwrap();
        fs::write(three_p.join("claude-code-sessions/local_s1.json"), "keep-session").unwrap();
        fs::write(three_p.join("config.json"), "keep-config").unwrap();

        let report = scan_with_layout(&layout, SystemTime::now());
        let item = report.items.iter().find(|i| i.id == "three_p_profile").unwrap();
        assert_eq!(item.bytes, 8192 + 1024);
        assert!(!item.recommended);
        assert!(item.requires_stopped);

        // Claude 运行时拒绝清理
        let blocked = clean_with_layout(&layout, &["three_p_profile".into()], true, SystemTime::now());
        assert!(blocked.cleaned_ids.is_empty());
        assert!(three_p.join("vm_bundles/rootfs.img").is_file());

        // 停止后仅删除可重建子目录，关键配置与会话全部保留
        let cleaned = clean_with_layout(&layout, &["three_p_profile".into()], false, SystemTime::now());
        assert_eq!(cleaned.cleaned_ids, vec!["three_p_profile"]);
        assert_eq!(cleaned.freed_bytes, 8192 + 1024);
        assert!(!three_p.join("vm_bundles").exists());
        assert!(!three_p.join("Cache").exists());
        assert_eq!(fs::read_to_string(three_p.join("configLibrary/egress.json")).unwrap(), "keep-egress");
        assert_eq!(
            fs::read_to_string(three_p.join("configLibrary.codex-plus-backup/orig.json")).unwrap(),
            "keep-backup"
        );
        assert_eq!(
            fs::read_to_string(three_p.join("claude-code-sessions/local_s1.json")).unwrap(),
            "keep-session"
        );
        assert_eq!(fs::read_to_string(three_p.join("config.json")).unwrap(), "keep-config");
    }

    #[test]
    fn clean_isolated_code_home_rescues_unmerged_projects() {
        let temp = tempfile::tempdir().unwrap();
        let layout = test_layout(temp.path(), false, true);
        let isolated = layout.home.join(".claude-desktop-local/claude-code");
        fs::create_dir_all(isolated.join("projects/demo")).unwrap();
        fs::write(isolated.join("projects/demo/unmerged.jsonl"), "rescue-me\n").unwrap();

        let cleaned = clean_with_layout(&layout, &["isolated_code_home".into()], false, SystemTime::now());
        assert_eq!(cleaned.cleaned_ids, vec!["isolated_code_home"]);
        assert!(!isolated.exists());
        assert_eq!(
            fs::read_to_string(layout.home.join(".claude/projects/demo/unmerged.jsonl")).unwrap(),
            "rescue-me\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn remove_path_no_follow_removes_directories_containing_unix_sockets() {
        // macOS SUN_LEN 限制为 104 字节，使用短临时目录绑定 Unix socket 验证清理逻辑
        let short_dir = tempfile::Builder::new().prefix("cms").tempdir_in("/tmp").unwrap();
        let target_dir = short_dir.path().join("d");
        fs::create_dir_all(&target_dir).unwrap();
        let sock_path = target_dir.join("s.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&sock_path).unwrap();
        drop(_listener);
        assert!(fs::symlink_metadata(&sock_path).is_ok());

        remove_path_no_follow(&target_dir).unwrap();
        assert!(!target_dir.exists());
    }
}
