#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple_store;
mod licensing;
mod log;
mod usage;

use std::path::PathBuf;

use tauri::{AppHandle, Manager};

/// Where the app keeps its own files (the Debug log, and on Android the
/// purchase record).
pub(crate) fn data_dir(app: &AppHandle) -> PathBuf {
    let dir = app
        .path()
        .app_local_data_dir()
        .expect("no app data folder");
    // On Android that is the app's whole private folder, which also holds the
    // web view's own data and caches. The app's own files go in its "files"
    // folder, so the size readout counts them and nothing else.
    #[cfg(target_os = "android")]
    let dir = dir.join("files");
    std::fs::create_dir_all(&dir).ok();
    dir
}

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
    log::timed("cache_size", || walk(&data_dir(&app)))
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

/// Opens a file the user just exported (the .ics) in its own app. The page
/// does not ask on an iPhone or iPad, where the save box is the whole job.
#[cfg(not(target_os = "android"))]
#[tauri::command]
fn open_file(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Android: the saved calendar file is a content:// address. MainActivity
/// hands it to the phone's calendar app, with leave to read it.
#[cfg(target_os = "android")]
#[tauri::command]
fn open_file(webview: tauri::Webview, path: String) -> Result<(), String> {
    webview
        .with_webview(move |platform| {
            platform.jni_handle().exec(move |env, activity, _webview| {
                let mut call = || -> jni::errors::Result<()> {
                    let uri = env.new_string(&path)?;
                    let mime = env.new_string("text/calendar")?;
                    env.call_method(
                        activity,
                        "viewFile",
                        "(Ljava/lang/String;Ljava/lang/String;)V",
                        &[jni::objects::JValue::Object(&uri), jni::objects::JValue::Object(&mime)],
                    )?;
                    Ok(())
                };
                // A failed call throws on the Java side; the exception is
                // cleared so it can never take the app down.
                if call().is_err() {
                    let _ = env.exception_clear();
                }
            });
        })
        .map_err(|e| e.to_string())
}

/// Writes the plan or the calendar file where the user chose. On Android the
/// save box hands back a content:// address, which only the fs plugin's own
/// door can open; nothing is written once the free trial has run out.
#[tauri::command]
async fn write_picked(app: AppHandle, path: String, text: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        {
            use std::io::Write;
            use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};
            let file = path.parse::<FilePath>().map_err(|e| e.to_string())?;
            let mut opts = OpenOptions::new();
            opts.write(true).truncate(true);
            let mut f = app.fs().open(file, opts).map_err(|e| e.to_string())?;
            f.write_all(text.as_bytes()).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = &app;
            std::fs::write(&path, text).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reads a plan file the user picked (Android: a content:// address).
#[tauri::command]
async fn read_picked(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        {
            use tauri_plugin_fs::{FilePath, FsExt};
            let file = path.parse::<FilePath>().map_err(|e| e.to_string())?;
            app.fs().read_to_string(file).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = &app;
            std::fs::read_to_string(&path).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// iPhone and iPad: the save box copies a file the app already has to wherever
/// the user points it, so the writing comes first. This puts the plan or the
/// calendar file in the app's own Documents folder under the name the box
/// will offer (app-related/apple/ios/saving_files.txt). Nothing is written
/// once the free trial has run out.
#[tauri::command]
async fn stage_export(app: AppHandle, name: String, text: String) -> Result<(), String> {
    if !licensing::has_access(&app).await {
        return Err(licensing::TRIAL_ENDED.to_string());
    }
    // A name from the page is only ever a plain file name.
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.starts_with('.') {
        return Err("That file name cannot be used.".to_string());
    }
    let dir = app
        .path()
        .document_dir()
        .map_err(|_| "There is nowhere to put the file.".to_string())?;
    std::fs::create_dir_all(&dir).ok();
    std::fs::write(dir.join(name), text).map_err(|e| e.to_string())
}

/// iPhone and iPad: the staged copy is taken away once the save box closes,
/// whether a place was picked or not.
#[tauri::command]
fn unstage_export(app: AppHandle, name: String) {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.starts_with('.') {
        return;
    }
    if let Ok(dir) = app.path().document_dir() {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

/// Android: the web view has no print box of its own, so MainActivity opens
/// the phone's (print, or Save as PDF) on this page. The Mac asks its web view
/// to print; the iPhone and iPad hand the page to the system's print screen.
#[tauri::command]
fn print_page(webview: tauri::Webview) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        webview
            .with_webview(move |platform| {
                platform.jni_handle().exec(move |env, activity, web_view| {
                    let arg = jni::objects::JValue::Object(web_view);
                    if env
                        .call_method(activity, "printPage", "(Landroid/webkit/WebView;)V", &[arg])
                        .is_err()
                    {
                        let _ = env.exception_clear();
                    }
                });
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        webview.print().map_err(|e| e.to_string())
    }
    #[cfg(target_os = "ios")]
    {
        webview
            .with_webview(|platform| unsafe {
                use objc2::{class, msg_send, runtime::AnyObject};
                let web_view = platform.inner() as *mut AnyObject;
                let formatter: *mut AnyObject = msg_send![web_view, viewPrintFormatter];
                let controller: *mut AnyObject =
                    msg_send![class!(UIPrintInteractionController), sharedPrintController];
                if formatter.is_null() || controller.is_null() {
                    return;
                }
                let _: () = msg_send![controller, setPrintFormatter: formatter];
                let done: Option<&block2::DynBlock<dyn Fn(*mut AnyObject, objc2::runtime::Bool, *mut AnyObject)>> = None;
                let _: objc2::runtime::Bool = msg_send![controller, presentAnimated: true, completionHandler: done];
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(target_os = "android", target_os = "macos", target_os = "ios")))]
    {
        let _ = &webview;
        Err("Printing here is done by the page.".to_string())
    }
}

/// iPhone and iPad: window.set_theme() does nothing there, so the clock and
/// battery would follow the phone's theme over the app's own top bar. The
/// window is told the app's style itself (UIUserInterfaceStyle 1 light, 2 dark).
#[cfg(target_os = "ios")]
#[tauri::command]
fn set_window_theme(webview: tauri::Webview, theme: String) -> Result<(), String> {
    let style: isize = if theme == "light" { 1 } else { 2 };
    webview
        .with_webview(move |platform| unsafe {
            use objc2::{msg_send, runtime::AnyObject};
            let web_view = platform.inner() as *mut AnyObject;
            let window: *mut AnyObject = msg_send![web_view, window];
            if !window.is_null() {
                let _: () = msg_send![window, setOverrideUserInterfaceStyle: style];
            }
        })
        .map_err(|e| e.to_string())
}

/// Keeps the native title bar in the app's theme, not the system's.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    let t = if theme == "light" {
        tauri::Theme::Light
    } else {
        tauri::Theme::Dark
    };
    window.set_theme(Some(t)).map_err(|e| e.to_string())
}

/// On Android the frame is the strips behind the status bar and the navigation
/// bar. MainActivity paints them in the page's colour and flips their icons
/// dark or light; left alone, light-mode icons vanish on a light strip.
#[cfg(target_os = "android")]
#[tauri::command]
fn set_window_theme(webview: tauri::Webview, theme: String) -> Result<(), String> {
    let light = theme == "light";
    webview
        .with_webview(move |platform| {
            platform.jni_handle().exec(move |env, activity, _webview| {
                let arg = jni::objects::JValue::Bool(light as jni::sys::jboolean);
                if env.call_method(activity, "setAppTheme", "(Z)V", &[arg]).is_err() {
                    let _ = env.exception_clear();
                }
            });
        })
        .map_err(|e| e.to_string())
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
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();

    // Desktop only: the window's size and position between launches.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_window_state::Builder::default().build())
            .plugin(tauri_plugin_shell::init());
    }

    // Google Play's purchase.
    #[cfg(all(target_os = "android", not(huawei)))]
    {
        builder = builder.plugin(tauri_plugin_iap::init());
    }
    // The App Store's purchase (Mac, iPhone and iPad).
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        builder = builder.plugin(tauri_plugin_iap::init());
    }
    // The AppGallery build: HUAWEI IAP in place of Google Play's.
    #[cfg(all(target_os = "android", huawei))]
    {
        builder = builder.plugin(licensing::huawei::init());
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // On an iPhone or iPad the page's scroll area is inset by the clock
            // and the bar at the bottom, so the page lays out in the middle of
            // the screen and the system paints the strips above and below in
            // its own colour. Turning that off lets the page cover the whole
            // screen; the page keeps clear of both by itself
            // (app-related/apple/ios/iOS_ui.txt).
            #[cfg(target_os = "ios")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| unsafe {
                    use objc2::{msg_send, runtime::AnyObject};
                    let web_view = webview.inner() as *mut AnyObject;
                    let scroll_view: *mut AnyObject = msg_send![web_view, scrollView];
                    // UIScrollViewContentInsetAdjustmentNever
                    let _: () = msg_send![scroll_view, setContentInsetAdjustmentBehavior: 2isize];
                    // The page never scrolls as a whole, only the calendar
                    // inside it. Left on, a drag pulls the entire screen along
                    // and slides the header under the clock.
                    let _: () = msg_send![scroll_view, setBounces: false];
                });
            }
            log::set_dir(data_dir(app.handle()));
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
            write_picked,
            read_picked,
            stage_export,
            unstage_export,
            print_page,
            set_window_theme,
            show_debug,
            debug_on,
            set_debug,
            debug_line,
            debug_report,
            debug_line_count,
            debug_clear,
            licensing::store_build,
            licensing::dev_build,
            licensing::iap_status,
            licensing::iap_price,
            licensing::iap_start_trial,
            licensing::iap_buy,
            licensing::iap_restore,
        ])
        .run(tauri::generate_context!())
        .expect("error while running More Time at Home");
}
