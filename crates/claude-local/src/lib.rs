//! Claude Desktop 完整功能模式的核心：把原版 Claude Desktop 接到本机兼容服务上。
//!
//! ClaudeMom 与 Codex++ 共用这一份。宿主实现 [`Host`]（状态目录、设置、上游、听写服务），
//! 进程启动时 [`install_host`] 一次，然后调用 [`status`] / [`configure`] / [`perform`] 等。

mod backend;
pub mod cli_import;
pub mod desktop;
pub mod extensions;
pub mod fsutil;
mod host;
pub mod node;
pub mod session_sync;
pub mod settings;
pub mod storage;
pub mod sysproxy;
#[doc(hidden)]
pub mod test_sandbox;
pub mod user_dirs;
#[cfg(windows)]
pub mod winproc;

#[cfg(feature = "dictation")]
pub mod dictation;

pub use backend::{
    ClaudeLocalResult, ClaudeLocalStatus, TakeoverOutcome, TemplateVersion, configure, desktop_process_listing,
    friendly_model_name, inherited_context_tokens, launch_claude, perform, pick_context_tokens, private_dir,
    reap_stale_proxy, remote_info, resume_attached_proxy, shutdown_on_exit, status, stop_backend,
    try_takeover_unmanaged_desktop,
};
pub use host::{Host, Upstream, install_host};
pub use settings::ClaudeLocalSettings;

/// Windows 上启动子进程不弹控制台窗口。
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 测试不许碰用户的真实目录：main 之前进家目录沙箱（见 `claude_local::test_sandbox`）。
#[cfg(test)]
#[ctor::ctor]
fn enter_test_sandbox() {
    test_sandbox::enter();
}
