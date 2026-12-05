//! 自动接管原版 Claude Desktop 的后台守护线程。
//!
//! 当用户在设置中开启「自动接管 Claude Desktop」且 ClaudeMom 在托盘常驻时，
//! 每 2 秒检查一次当前用户是否直接双击启动了未带代理参数的官方 Claude Desktop：
//! - 前置条件（上游、证书、Node）均就绪时，优雅关闭官方进程并改由 ClaudeMom 本地服务重新拉起；
//! - 用户手动点击「停止本地服务」后冷却 15 秒，避免刚停止就被误接管；
//! - 对失败或前置未就绪的同一批 PID 冷却 30 秒，绝不陷入反复杀进程死循环。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use claude_local::TakeoverOutcome;
use tauri::{AppHandle, Emitter};

const POLL_INTERVAL: Duration = Duration::from_secs(2);
const PID_COOLDOWN: Duration = Duration::from_secs(30);
const MANUAL_STOP_COOLDOWN_SECS: u64 = 15;

static PAUSED_UNTIL_EPOCH: AtomicU64 = AtomicU64::new(0);

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 手动停止本地服务后暂停自动接管一小段时间，防止立刻回弹。
pub fn pause_after_manual_stop() {
    PAUSED_UNTIL_EPOCH.store(now_epoch_secs() + MANUAL_STOP_COOLDOWN_SECS, Ordering::SeqCst);
}

fn is_paused() -> bool {
    now_epoch_secs() < PAUSED_UNTIL_EPOCH.load(Ordering::SeqCst)
}

/// 启动后台自动接管守护线程；当 `exiting` 置为 true 时自然退出。
pub fn spawn<R: tauri::Runtime>(app: AppHandle<R>, exiting: &'static AtomicBool) {
    let _ = std::thread::Builder::new()
        .name("claude-auto-takeover".into())
        .spawn(move || {
            let mut cooldown_pids: Vec<u32> = Vec::new();
            let mut cooldown_until: Option<Instant> = None;

            while !exiting.load(Ordering::SeqCst) {
                std::thread::sleep(POLL_INTERVAL);
                if exiting.load(Ordering::SeqCst) || is_paused() {
                    continue;
                }
                if cooldown_until.is_some_and(|until| Instant::now() >= until) {
                    cooldown_pids.clear();
                    cooldown_until = None;
                }
                match claude_local::try_takeover_unmanaged_desktop(&cooldown_pids) {
                    Ok(TakeoverOutcome::Idle) => {}
                    Ok(TakeoverOutcome::NotReady { pids, reason }) => {
                        crate::log::append(
                            "claude_local.auto_takeover_skipped",
                            serde_json::json!({ "pids": pids, "reason": reason }),
                        );
                        cooldown_pids = pids;
                        cooldown_until = Some(Instant::now() + PID_COOLDOWN);
                    }
                    Ok(TakeoverOutcome::TakenOver { pids, message }) => {
                        crate::log::append(
                            "claude_local.auto_takeover",
                            serde_json::json!({ "pids": pids, "message": message }),
                        );
                        cooldown_pids.clear();
                        cooldown_until = None;
                        let _ = app.emit("claude-local-changed", serde_json::json!({ "source": "auto_takeover" }));
                    }
                    Err(error) => {
                        crate::log::append(
                            "claude_local.auto_takeover_failed",
                            serde_json::json!({ "message": format!("{error:#}") }),
                        );
                        if let Ok(listing) = claude_local::desktop_process_listing() {
                            cooldown_pids = listing
                                .lines()
                                .filter_map(|line| line.trim().split_once(' ')?.0.parse().ok())
                                .collect();
                        }
                        cooldown_until = Some(Instant::now() + PID_COOLDOWN);
                    }
                }
            }
        });
}
