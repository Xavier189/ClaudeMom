//! 诊断日志：`<state>/claude-mom.log`，一行一个 JSON。只记事件，不记 Key、音频。

use std::io::Write;
use std::sync::Mutex;

use serde_json::{Value, json};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
static LOG_LOCK: Mutex<()> = Mutex::new(());

pub fn append(event: &str, detail: Value) {
    let _guard = LOG_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let path = crate::host::state_dir().join("claude-mom.log");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() >= MAX_LOG_BYTES) {
        let rotated = path.with_file_name("claude-mom.previous.log");
        let _ = std::fs::rename(&path, &rotated);
    }
    let line = json!({
        "timestamp_ms": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or_default(),
        "pid": std::process::id(),
        "event": event,
        "detail": detail,
    });
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}
