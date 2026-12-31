//! Windows 版「关闭窗口」会缩到托盘。仅对刚启动的、可确认身份的
//! 单个 Desktop 调用 Windows Restart Manager 的非强制关闭流程。
//! 不能证明目标安全时跳过，不向全局发送按键，不替用户确认对话框。
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, ensure};
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::RestartManager::{
    CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RM_UNIQUE_PROCESS, RmEndSession, RmGetList, RmMainWindow,
    RmRegisterResources, RmShutdown, RmStartSession,
};
use windows::core::PWSTR;

use super::{claude_processes, has_managed_desktop, host, unmanaged_desktop_pids};
use crate::winproc;

const MAX_AGE: Duration = Duration::from_secs(15);
const WINDOW_WAIT: Duration = Duration::from_secs(5);
const DRAIN_WAIT: Duration = Duration::from_secs(8);

struct Session(u32);

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: only constructed on successful RmStartSession.
        unsafe {
            let _ = RmEndSession(self.0);
        }
    }
}

fn fresh_at(created: u64, now: SystemTime) -> bool {
    let Some(ticks) = created.checked_sub(116_444_736_000_000_000) else {
        return false;
    };
    let Some(start) = UNIX_EPOCH.checked_add(Duration::from_micros(ticks / 10)) else {
        return false;
    };
    now.duration_since(start).is_ok_and(|age| age < MAX_AGE)
}

fn same_instance(pid: u32, birth: u64) -> bool {
    matches!(winproc::process_lifetime(pid), Ok(Some((stamp, false))) if stamp == birth)
}

fn only_target(
    count: u32,
    reasons: u32,
    item: &RM_PROCESS_INFO,
    target: &RM_UNIQUE_PROCESS,
    session: u32,
) -> bool {
    count == 1
        && reasons == 0
        && item.ApplicationType == RmMainWindow
        && item.TSSessionId == session
        && item.Process == *target
}

fn wait_until(mut ready: impl FnMut() -> Result<bool>, timeout: Duration) -> Result<bool> {
    let until = Instant::now() + timeout;
    loop {
        if ready()? {
            return Ok(true);
        }
        if Instant::now() >= until {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 预检前排除宿主启动前已存在的实例，以及启动超过 15 秒的实例。
pub(super) fn candidate(pids: &[u32]) -> Result<(u32, u64)> {
    let &[pid] = pids else {
        anyhow::bail!("检测到多个 Claude 主进程，未执行自动接管")
    };
    let (birth, exited) = winproc::process_lifetime(pid)?.context("Claude 已退出")?;
    let (host_birth, _) =
        winproc::process_lifetime(std::process::id())?.context("无法确认宿主启动时间")?;
    ensure!(
        !exited && birth > host_birth && fresh_at(birth, SystemTime::now()),
        "保留已运行的 Claude。请在 Claude 托盘菜单点「退出」，再打开 Claude"
    );
    Ok((pid, birth))
}

fn is_code_worker(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case("claude-code"))
        && path
            .file_name()
            .is_some_and(|s| s.eq_ignore_ascii_case("claude.exe"))
}

// 快照失败时原有 API 返回空列表；不能据此断言没有运行中的 Code。
fn workers_busy(processes: &[winproc::WindowsProcessInfo], session: u32, pid: u32) -> bool {
    let mut saw_target = false;
    for p in processes
        .iter()
        .filter(|p| p.exe_file.eq_ignore_ascii_case("claude.exe"))
    {
        let Some(owner) = p.session_id else {
            return true;
        };
        if owner != session {
            continue;
        }
        let Some(path) = p.executable_path.as_deref() else {
            return true;
        };
        if is_code_worker(path) {
            return true;
        }
        saw_target |= p.process_id == pid;
    }
    !saw_target
}

fn code_running(session: u32, pid: u32) -> bool {
    workers_busy(&winproc::enumerate_processes(), session, pid)
}

// 冷启动时可能短暂出现 Code 辅助进程。连续三次确认空闲才继续，不终止子进程。
fn wait_for_clear(mut busy: impl FnMut() -> Result<bool>, timeout: Duration) -> Result<bool> {
    let mut clear = 0;
    wait_until(
        || {
            clear = if busy()? { 0 } else { clear + 1 };
            Ok(clear >= 3)
        },
        timeout,
    )
}

/// 只登记一个进程，不登记文件或服务。预检后和请求退出前都要复核身份。
pub(super) fn request_exit(pids: &[u32], candidate: (u32, u64), source: &Path) -> Result<()> {
    let (pid, birth) = candidate;
    ensure!(same_instance(pid, birth), "原进程已变化");
    let session = winproc::current_session_id().context("无法确认 Windows 会话")?;
    ensure!(
        winproc::session_for(pid) == Some(session),
        "Claude 会话无法确认"
    );
    let exe = winproc::query_process_image_path(pid).context("无法确认 Claude 路径")?;
    ensure!(
        exe.as_os_str().eq_ignore_ascii_case(source.as_os_str()),
        "Claude 与当前安装路径不一致，跳过接管"
    );

    // 枚举到进程时，Electron 可能还没有创建主窗口。
    let shown = wait_until(
        || {
            ensure!(same_instance(pid, birth), "原进程已变化");
            Ok(winproc::has_visible_main_window(pid))
        },
        WINDOW_WAIT,
    )?;
    ensure!(shown, "未看到 Claude 主窗口，保留后台实例");

    let clear = wait_for_clear(
        || {
            ensure!(same_instance(pid, birth), "等待时原进程已变化");
            Ok(code_running(session, pid))
        },
        Duration::from_secs(6),
    )?;
    ensure!(
        clear,
        "Claude Code 仍在运行或无法确认进程状态，保留当前窗口"
    );

    let target = RM_UNIQUE_PROCESS {
        dwProcessId: pid,
        ProcessStartTime: FILETIME {
            dwLowDateTime: birth as u32,
            dwHighDateTime: (birth >> 32) as u32,
        },
    };
    let mut handle = 0;
    let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    // SAFETY: all storage lives through each synchronous Win32 call.
    unsafe { RmStartSession(&mut handle, 0, PWSTR(key.as_mut_ptr())) }
        .ok()
        .context("无法创建重启管理器会话")?;
    let rm = Session(handle);
    unsafe { RmRegisterResources(rm.0, None, Some(&[target]), None) }
        .ok()
        .context("无法登记 Claude 主进程")?;
    let (mut need, mut count, mut reasons) = (0, 1, 0);
    let mut item = RM_PROCESS_INFO::default();
    unsafe { RmGetList(rm.0, &mut need, &mut count, Some(&mut item), &mut reasons) }
        .ok()
        .context("无法确认唯一关闭目标")?;
    ensure!(
        only_target(count, reasons, &item, &target, session),
        "跳过接管，无法确认唯一窗口实例 (count={count}, type={}, reasons={reasons})",
        item.ApplicationType.0
    );

    let cfg = host().load_config()?;
    ensure!(cfg.enabled && cfg.auto_takeover, "自动接管已关闭");
    ensure!(
        !code_running(session, pid),
        "无法确认 Claude Code 已空闲，跳过接管"
    );
    let listing = claude_processes()?;
    ensure!(
        !has_managed_desktop(&listing) && unmanaged_desktop_pids(&listing) == pids,
        "Claude 进程列表已变化"
    );
    ensure!(
        same_instance(pid, birth)
            && fresh_at(birth, SystemTime::now())
            && winproc::has_visible_main_window(pid),
        "Claude 已变化或超出启动期"
    );
    // Flags = 0: no RmForceShutdown. A failure must never lead to taskkill.
    unsafe { RmShutdown(rm.0, 0, None) }
        .ok()
        .context("Claude 未同意退出，请在托盘中退出 Claude 后重试")?;
    drop(rm);
    ensure!(
        wait_until(|| Ok(claude_processes()?.is_empty()), DRAIN_WAIT)?,
        "Claude 进程尚未全部退出，取消重启"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_worker_is_not_the_desktop() {
        assert!(is_code_worker(Path::new(
            r"C:\AppData\CLAUDE-CODE\1.2.3\Claude.exe"
        )));
        assert!(!is_code_worker(Path::new(r"C:\Apps\Claude\app\Claude.exe")));
        assert!(!is_code_worker(Path::new(
            r"C:\Apps\claude-code\helper.exe"
        )));
        assert!(candidate(&[]).is_err());
        assert!(candidate(&[12, 13]).is_err());
    }

    #[test]
    fn wait_out_the_startup_helper_but_never_stop_a_busy_worker() {
        let mut observations = [false, true, true, false, false, false].into_iter();
        assert!(
            wait_for_clear(|| Ok(observations.next().unwrap()), Duration::from_secs(3)).unwrap()
        );
        assert!(observations.next().is_none());
        assert!(!wait_for_clear(|| Ok(true), Duration::ZERO).unwrap());
        assert!(wait_for_clear(|| anyhow::bail!("identity changed"), Duration::ZERO).is_err());
    }

    #[test]
    fn only_fresh_processes_are_candidates() {
        let birth = 116_444_736_000_000_000 + 10_000_000;
        let now = UNIX_EPOCH + Duration::from_secs(1);
        assert!(fresh_at(birth, now));
        assert!(fresh_at(birth, now + Duration::from_secs(14)));
        assert!(!fresh_at(birth, now + MAX_AGE));
        assert!(!fresh_at(birth, UNIX_EPOCH));
        assert!(!fresh_at(0, now));
    }

    #[test]
    fn refuse_cross_session_ambiguous_or_recycled_target() {
        let target = RM_UNIQUE_PROCESS {
            dwProcessId: 456,
            ..Default::default()
        };
        let mut app = RM_PROCESS_INFO {
            Process: target,
            TSSessionId: 1,
            ApplicationType: RmMainWindow,
            ..Default::default()
        };
        assert!(only_target(1, 0, &app, &target, 1));
        assert!(!only_target(2, 0, &app, &target, 1));
        assert!(!only_target(1, 0, &app, &target, 2));
        assert!(!only_target(1, 1, &app, &target, 1));
        app.Process.ProcessStartTime.dwLowDateTime = 1;
        assert!(!only_target(1, 0, &app, &target, 1));
        app.Process = target;
        app.Process.dwProcessId = 123;
        assert!(!only_target(1, 0, &app, &target, 1));
        app.Process = target;
        app.ApplicationType = Default::default();
        assert!(!only_target(1, 0, &app, &target, 1));
    }

    #[test]
    fn incomplete_snapshot_does_not_imply_idle() {
        let app = winproc::WindowsProcessInfo {
            process_id: 7,
            parent_process_id: 1,
            exe_file: "Claude.exe".into(),
            executable_path: Some(r"C:\Apps\Claude\app\Claude.exe".into()),
            session_id: Some(2),
        };
        let mut list = vec![app];
        assert!(workers_busy(&[], 2, 7));
        assert!(workers_busy(&list, 2, 8));
        assert!(!workers_busy(&list, 2, 7));
        list.push(winproc::WindowsProcessInfo {
            process_id: 8,
            parent_process_id: 7,
            exe_file: "claude.exe".into(),
            executable_path: Some(r"C:\Data\claude-code\1.0\claude.exe".into()),
            session_id: Some(2),
        });
        assert!(workers_busy(&list, 2, 7));
        list[1].session_id = Some(3);
        assert!(!workers_busy(&list, 2, 7));
        list[1].session_id = None;
        assert!(workers_busy(&list, 2, 7));
        list[1].session_id = Some(2);
        list[1].executable_path = None;
        assert!(workers_busy(&list, 2, 7));
    }

    #[test]
    fn startup_can_be_delayed_or_cancelled() {
        let mut polls = 0;
        assert!(
            wait_until(
                || {
                    polls += 1;
                    Ok(polls == 2)
                },
                Duration::from_secs(2)
            )
            .unwrap()
        );
        assert_eq!(polls, 2);
        assert!(!wait_until(|| Ok(false), Duration::ZERO).unwrap());
        assert!(wait_until(|| anyhow::bail!("quit"), Duration::ZERO).is_err());
    }
}
