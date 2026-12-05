//! 开机自动启动（托盘静默启动 `--minimized`）。
//!
//! - macOS：写入 `~/Library/LaunchAgents/com.bigpizzav3.claudemom.plist`（RunAtLoad=true）。
//! - Windows：写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `ClaudeMom` 值（无需管理员权限）。

use anyhow::{Context, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "com.bigpizzav3.claudemom";
#[cfg(windows)]
const WIN_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const WIN_RUN_VALUE: &str = "ClaudeMom";

pub const MINIMIZED_ARG: &str = "--minimized";

#[derive(Debug, Clone, Serialize)]
pub struct AutostartStatus {
    pub supported: bool,
    pub enabled: bool,
}

pub fn supported() -> bool {
    cfg!(any(target_os = "macos", windows))
}

pub fn status() -> Result<AutostartStatus> {
    if !supported() {
        return Ok(AutostartStatus { supported: false, enabled: false });
    }
    Ok(AutostartStatus {
        supported: true,
        enabled: is_enabled()?,
    })
}

pub fn set_enabled(enabled: bool) -> Result<AutostartStatus> {
    if !supported() {
        anyhow::bail!("当前平台暂不支持开机自动启动");
    }
    let exe = std::env::current_exe().context("无法定位当前程序路径")?;
    apply(enabled, &exe)?;
    status()
}

#[cfg(target_os = "macos")]
fn plist_path() -> Result<PathBuf> {
    let home = claude_local::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .context("无法定位用户主目录")?;
    Ok(home.join("Library").join("LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn render_launch_agent_plist(label: &str, exe: &Path) -> String {
    let exe_str = xml_escape(&exe.to_string_lossy());
    let label_str = xml_escape(label);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label_str}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe_str}</string>
    <string>{MINIMIZED_ARG}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
    )
}

#[cfg(target_os = "macos")]
fn is_enabled() -> Result<bool> {
    Ok(plist_path()?.is_file())
}

#[cfg(target_os = "macos")]
fn apply(enabled: bool, exe: &Path) -> Result<()> {
    let path = plist_path()?;
    if enabled {
        let content = render_launch_agent_plist(LAUNCH_AGENT_LABEL, exe);
        claude_local::fsutil::atomic_write(&path, content.as_bytes())
            .with_context(|| format!("写入开机启动项失败：{}", path.display()))?;
    } else if path.exists() {
        std::fs::remove_file(&path)
            .with_context(|| format!("移除开机启动项失败：{}", path.display()))?;
    }
    Ok(())
}

#[cfg(windows)]
fn is_enabled() -> Result<bool> {
    use std::os::windows::process::CommandExt;
    let output = std::process::Command::new("reg.exe")
        .args(["query", WIN_RUN_KEY, "/v", WIN_RUN_VALUE])
        .creation_flags(claude_local::CREATE_NO_WINDOW)
        .output()
        .context("查询 Windows 开机启动注册表失败")?;
    Ok(output.status.success())
}

#[cfg(windows)]
fn apply(enabled: bool, exe: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    if enabled {
        let value = format!("\"{}\" {MINIMIZED_ARG}", exe.display());
        let output = std::process::Command::new("reg.exe")
            .args(["add", WIN_RUN_KEY, "/v", WIN_RUN_VALUE, "/t", "REG_SZ", "/d", &value, "/f"])
            .creation_flags(claude_local::CREATE_NO_WINDOW)
            .output()
            .context("写入 Windows 开机启动注册表失败")?;
        anyhow::ensure!(
            output.status.success(),
            "写入 Windows 开机启动注册表失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    } else {
        let output = std::process::Command::new("reg.exe")
            .args(["delete", WIN_RUN_KEY, "/v", WIN_RUN_VALUE, "/f"])
            .creation_flags(claude_local::CREATE_NO_WINDOW)
            .output()
            .context("删除 Windows 开机启动注册表失败")?;
        if !output.status.success() && is_enabled()? {
            anyhow::bail!(
                "删除 Windows 开机启动注册表失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn is_enabled() -> Result<bool> {
    Ok(false)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn apply(_enabled: bool, _exe: &Path) -> Result<()> {
    anyhow::bail!("当前平台暂不支持开机自动启动")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_agent_plist_escapes_special_chars_and_passes_minimized() {
        let plist = render_launch_agent_plist(
            "com.bigpizzav3.claudemom",
            Path::new("/Applications/Claude & Mom.app/Contents/MacOS/claude-mom"),
        );
        assert!(plist.contains("<string>com.bigpizzav3.claudemom</string>"));
        assert!(plist.contains("<string>/Applications/Claude &amp; Mom.app/Contents/MacOS/claude-mom</string>"));
        assert!(plist.contains("<string>--minimized</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_autostart_round_trips_inside_test_sandbox() {
        let before = status().unwrap();
        assert!(before.supported);
        assert!(!before.enabled);

        let on = set_enabled(true).unwrap();
        assert!(on.enabled);
        let plist = plist_path().unwrap();
        assert!(plist.is_file());

        let off = set_enabled(false).unwrap();
        assert!(!off.enabled);
        assert!(!plist.exists());
    }
}
