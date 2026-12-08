mod log;
mod usage;

use tauri::{AppHandle, Manager};

/// The version shown at the left of the footer, straight from the config.
#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// What the app's own data takes up. The web view's own folder is skipped.
#[tauri::command]
fn cache_size(app: AppHandle) -> u64 {
    fn walk(p: &std::path::Path) -> u64 {
        let mut total = 0;
        if let Ok(rd) = std::fs::read_dir(p) {
            for e in rd.filter_map(|e| e.ok()) {
                let path = e.path();
                if path.is_dir() {
                    if path.file_name().map_or(false, |n| n == "EBWebView") {
                        continue;
                    }
                    total += walk(&path);
                } else if let Ok(m) = e.metadata() {
                    total += m.len();
                }
            }
        }
        total
    }
    log::timed("cache_size", || {
        app.path().app_local_data_dir().map(|d| walk(&d)).unwrap_or(0)
    })
}

#[tauri::command]
fn usage() -> (String, String) {
    log::timed("usage", usage::read_usage)
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Opens a file the user just exported (the .ics) in its own app.
#[tauri::command]
fn open_file(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Keeps the native title bar in the app's theme, not the system's.
#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let t = if theme == "light" {
        tauri::Theme::Light
    } else {
        tauri::Theme::Dark
    };
    window.set_theme(Some(t)).map_err(|e| e.to_string())
}

#[tauri::command]
fn show_debug(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("debug")
        .ok_or_else(|| "The debug window is missing.".to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn debug_on() -> bool {
    log::detailed()
}

#[tauri::command]
fn set_debug(on: bool) {
    if on {
        log::set_detailed(true);
        log::info("app", "Debug switched on");
    } else {
        log::set_detailed(false);
    }
}

#[tauri::command]
fn debug_line(level: String, source: String, message: String) {
    log::line(&level, &source, &message);
}

#[tauri::command]
fn debug_report() -> String {
    log::report()
}

#[tauri::command]
fn debug_line_count() -> usize {
    log::line_count()
}

#[tauri::command]
fn debug_clear() {
    log::clear_all();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_local_data_dir() {
                log::set_dir(dir);
            }
            log::start_run();
            log::record_crashes();
            log::start_upkeep();
            log::info(
                "app",
                &format!("More Time at Home {} started", app.package_info().version),
            );
            // Closing the Debug window only hides it, so "Open" can bring it back.
            if let Some(debug) = app.get_webview_window("debug") {
                let w = debug.clone();
                debug.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = w.hide();
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // The main window closing quits the app, the hidden Debug window with it.
            if window.label() == "main" {
                if let tauri::WindowEvent::Destroyed = event {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_version,
            cache_size,
            usage,
            open_url,
            open_file,
            set_window_theme,
            show_debug,
            debug_on,
            set_debug,
            debug_line,
            debug_report,
            debug_line_count,
            debug_clear,
        ])
        .run(tauri::generate_context!())
        .expect("error while running More Time at Home");
}
