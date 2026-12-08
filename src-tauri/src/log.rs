// The Debug log, from Audio EQ Overlay (app_related/tauri2/debug_logging.txt).
// One line per event:
//
//   HH:MM:SS.mmm|<millis since epoch>|<LEVEL>|<source>|<message>
//
// Nothing is written unless Debug is ticked in Settings. The last run's log is
// kept beside this run's, so a freeze or a crash is still there after a restart.

use std::io::Write;
use std::path::PathBuf;
use std::sync::OnceLock;

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Called once at start-up with the app's own data folder.
pub fn set_dir(dir: PathBuf) {
    let _ = std::fs::create_dir_all(&dir);
    let _ = DIR.set(dir);
}

fn dir() -> Option<&'static PathBuf> {
    DIR.get()
}

const LOG: &str = "app.log";
const PREVIOUS: &str = "app.previous.log";

fn switch_path() -> Option<PathBuf> {
    dir().map(|d| d.join("debug.on"))
}

pub fn detailed() -> bool {
    switch_path().map(|p| p.exists()).unwrap_or(false)
}

pub fn set_detailed(on: bool) {
    let Some(path) = switch_path() else { return };
    if on {
        let _ = std::fs::write(&path, "");
    } else {
        let _ = std::fs::remove_file(&path);
        clear_all();
    }
}

pub fn info(source: &str, message: &str) {
    write_line("INFO", source, message);
}

pub fn error(source: &str, message: &str) {
    write_line("ERROR", source, message);
}

pub fn trace(source: &str, message: &str) {
    write_line("TRACE", source, message);
}

/// Any level the window asks for; unknown ones are written as INFO.
pub fn line(level: &str, source: &str, message: &str) {
    let level = match level {
        "ERROR" | "WARN" | "TRACE" | "INFO" => level,
        _ => "INFO",
    };
    write_line(level, source, message);
}

pub fn millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[cfg(windows)]
fn clock() -> String {
    unsafe {
        let now = windows::Win32::System::SystemInformation::GetLocalTime();
        format!(
            "{:02}:{:02}:{:02}.{:03}",
            now.wHour, now.wMinute, now.wSecond, now.wMilliseconds
        )
    }
}

/// Without a local-time call on this system, the clock is UTC.
#[cfg(not(windows))]
fn clock() -> String {
    let whole = millis();
    let secs = (whole / 1000) % 86_400;
    format!(
        "{:02}:{:02}:{:02}.{:03}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60,
        whole % 1000
    )
}

fn write_line(level: &str, source: &str, message: &str) {
    if !detailed() {
        return;
    }
    let Some(dir) = dir() else { return };
    if let Ok(mut handle) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
    {
        let message = message.replace(['\n', '\r'], " ");
        let text = format!("{}|{}|{}|{}|{}\n", clock(), millis(), level, source, message);
        let _ = handle.write_all(text.as_bytes());
    }
}

/// Called once as the app starts: the last run's log is kept as
/// app.previous.log. An empty log (Debug was off) does not replace it.
pub fn start_run() {
    let Some(dir) = dir() else { return };
    let path = dir.join(LOG);
    let filled = path.metadata().map(|m| m.len() > 0).unwrap_or(false);
    if filled {
        let kept = dir.join(PREVIOUS);
        let _ = std::fs::remove_file(&kept);
        if std::fs::rename(&path, &kept).is_err() {
            let _ = std::fs::write(&path, "");
        }
    }
}

const CAP: u64 = 8 * 1024 * 1024;
const KEEP: usize = 4 * 1024 * 1024;

fn cap(path: &std::path::Path) {
    let Ok(meta) = std::fs::metadata(path) else { return };
    if meta.len() <= CAP {
        return;
    }
    let Ok(bytes) = std::fs::read(path) else { return };
    if bytes.len() <= KEEP {
        return;
    }
    let tail = &bytes[bytes.len() - KEEP..];
    let start = tail.iter().position(|b| *b == b'\n').map(|at| at + 1).unwrap_or(0);
    let _ = std::fs::write(path, &tail[start..]);
}

/// Keeps the log under its cap, every ten seconds, on a thread of its own so
/// it carries on even if the window stops responding.
pub fn start_upkeep() {
    let _ = std::thread::Builder::new()
        .name("log upkeep".into())
        .spawn(|| loop {
            std::thread::sleep(std::time::Duration::from_secs(10));
            if !detailed() {
                continue;
            }
            if let Some(dir) = dir() {
                cap(&dir.join(LOG));
            }
        });
}

/// A call the window makes over and over: logged when it starts and when it
/// ends. A call that starts and never ends is where the app stopped.
pub fn timed<T>(name: &str, work: impl FnOnce() -> T) -> T {
    if !detailed() {
        return work();
    }
    trace("call", &format!("{name} started"));
    let began = std::time::Instant::now();
    let out = work();
    trace("call", &format!("{name} done in {} ms", began.elapsed().as_millis()));
    out
}

/// A crash leaves a line saying what happened.
pub fn record_crashes() {
    let earlier = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let place = info
            .location()
            .map(|at| format!(" at {}:{}", at.file(), at.line()))
            .unwrap_or_default();
        let what = info
            .payload()
            .downcast_ref::<&str>()
            .map(|t| t.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "no message".to_string());
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        error("crash", &format!("the app crashed on the {thread} thread: {what}{place}"));
        earlier(info);
    }));

    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Diagnostics::Debug::SetUnhandledExceptionFilter;
        SetUnhandledExceptionFilter(Some(windows_crash));
    }
}

#[cfg(windows)]
unsafe extern "system" fn windows_crash(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> i32 {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
    };

    let mut message = "the app crashed (no details from Windows)".to_string();
    if let Some(record) = info.as_ref().and_then(|p| p.ExceptionRecord.as_ref()) {
        let code = record.ExceptionCode.0 as u32;
        let address = record.ExceptionAddress as usize;
        let mut module = HMODULE::default();
        let mut file = "an unknown file".to_string();
        let mut offset = address;
        if GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            PCWSTR(address as *const u16),
            &mut module,
        )
        .is_ok()
        {
            let mut name = [0u16; 260];
            let length = GetModuleFileNameW(Some(module), &mut name) as usize;
            if length > 0 {
                file = String::from_utf16_lossy(&name[..length]);
            }
            offset = address.wrapping_sub(module.0 as usize);
        }
        message = format!("the app crashed: Windows code 0x{code:08X} in {file} at +0x{offset:X}");
    }
    error("crash", &message);
    0
}

fn read(file: &str) -> String {
    dir()
        .and_then(|d| std::fs::read_to_string(d.join(file)).ok())
        .unwrap_or_default()
}

fn readable(text: &str) -> Vec<String> {
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let p: Vec<&str> = l.splitn(5, '|').collect();
            if p.len() == 5 {
                format!("{}  {:<5}  {:<8}  {}", p[0], p[2], p[3], p[4])
            } else {
                l.to_string()
            }
        })
        .collect()
}

/// This run's lines, then the previous run's last 80 and its whole run.
pub fn report() -> String {
    let mut out = String::new();
    let now = readable(&read(LOG));
    out.push_str(&format!("--- THIS RUN ({} lines) ---\n", now.len()));
    if now.is_empty() {
        out.push_str("(nothing yet)\n");
    }
    for l in &now {
        out.push_str(l);
        out.push('\n');
    }
    let before = readable(&read(PREVIOUS));
    out.push_str(&format!("\n--- PREVIOUS RUN ({} lines) ---\n", before.len()));
    if before.is_empty() {
        out.push_str("(none kept)\n");
    } else {
        if let Some(crash) = before.iter().rev().find(|l| l.contains("crash")) {
            out.push_str(&format!("Crash record: {crash}\n"));
        }
        out.push_str(&format!(
            "First line: {}\nLast line:  {}\n\nLast 80 lines:\n",
            before.first().map(String::as_str).unwrap_or(""),
            before.last().map(String::as_str).unwrap_or("")
        ));
        for l in before.iter().skip(before.len().saturating_sub(80)) {
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

/// How many lines the two logs hold, for "Clear all N lines?".
pub fn line_count() -> usize {
    readable(&read(LOG)).len() + readable(&read(PREVIOUS)).len()
}

pub fn clear_all() {
    let Some(dir) = dir() else { return };
    let path = dir.join(LOG);
    if path.exists() {
        let _ = std::fs::write(&path, "");
    }
    let _ = std::fs::remove_file(dir.join(PREVIOUS));
}
