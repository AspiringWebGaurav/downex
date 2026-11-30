pub mod autostart;
pub mod bridge;
pub mod commands;
pub mod db;
pub mod doc_sync;
pub mod engine;
pub mod extension;
pub mod hardware;
pub mod ota;
pub mod scheduler;
pub mod suite_tray_order;
pub mod system_profile;
pub mod tray;
pub mod version;

use commands::*;
use db::DatabaseManager;
use scheduler::QueueManager;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tokio::sync::mpsc;

pub struct AppState {
    pub db: DatabaseManager,
    pub queue_manager: Arc<QueueManager>,
    pub http_client: reqwest::Client,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    unsafe {
        let app_id: Vec<u16> = "com.downex.manager\0".encode_utf16().collect();
        let _ = windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr());
    }

    // Clean temporary staging scripts from previous runs immediately on boot
    // (.old binary cleanup is deferred by 60s to safeguard self-healing rollback)
    let _ = crate::commands::clean_temp_staging_artifacts();

    let (progress_tx, mut progress_rx) = mpsc::channel(256);

    let is_background_boot = std::env::args().any(|arg| {
        arg == "--background" || arg == "--silent" || arg == "--minimized" || arg == "--autostart" || arg == "-b"
    });

    let boot_profile = crate::system_profile::init_system_profile();

    #[cfg(target_os = "windows")]
    if is_background_boot || boot_profile.force_background_priority {
        // Run with BELOW_NORMAL_PRIORITY_CLASS so mouse cursor, DWM & foreground apps have 100% CPU priority
        crate::commands::set_process_priority_background(true);
    }

    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
        .http1_only() // Force HTTP/1.1: Every worker opens an independent TCP socket (IDM architecture)
        .connect_timeout(std::time::Duration::from_secs(10))
        .pool_max_idle_per_host(64)
        .tcp_nodelay(true)
        .tcp_keepalive(Some(std::time::Duration::from_secs(30)))
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .build()
        .expect("Failed to build HTTP client");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            #[cfg(target_os = "windows")]
            crate::commands::set_process_priority_background(false);

            let is_background = argv.iter().any(|arg| {
                arg == "--background" || arg == "--silent" || arg == "--minimized" || arg == "-b"
            });
            let is_stop = argv.iter().any(|arg| arg == "--stop" || arg == "--quit");
            if is_stop {
                crate::tray::clean_all_task_trays(app);
                let _ = app.remove_tray_by_id("main-tray");
                #[cfg(target_os = "windows")]
                crate::tray::sweep_windows_zombie_tray_icons_force();
                app.exit(0);
                return;
            }

            // Check if a URL was passed from CLI
            let url_arg = argv.iter().find(|arg| arg.starts_with("http://") || arg.starts_with("https://"));
            if let Some(url) = url_arg {
                crate::commands::show_download_dialog(app, Some(serde_json::json!({ "url": url })));
                return;
            }

            if !is_background {
                let _ = crate::tray::create_or_show_main_window(app);
            }
        }))
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    // Check user preference for close_to_tray (default: true from base app)
                    let should_close_to_tray = if let Some(state) = window.try_state::<crate::AppState>() {
                        state.db.get_setting("close_to_tray").ok().flatten().map(|v| v != "false").unwrap_or(true)
                    } else {
                        true
                    };

                    if window.label() != "main" {
                        if crate::system_profile::should_destroy_dialogs_on_close() {
                            // Tear down secondary WebView2 process under low-RAM / heavy-load profiles
                            let _ = window.set_always_on_top(false);
                            let _ = window.hide();
                            #[cfg(target_os = "windows")]
                            crate::commands::trim_process_working_set();
                        } else {
                            api.prevent_close();
                            let _ = window.set_always_on_top(false);
                            let _ = window.hide();
                        }
                    } else if should_close_to_tray {
                        api.prevent_close();
                        let _ = window.set_always_on_top(false);
                        let _ = window.hide();

                        #[cfg(target_os = "windows")]
                        {
                            crate::commands::set_process_priority_background(true);
                            crate::commands::trim_process_working_set();
                        }
                        let _ = crate::tray::sync_download_task_tray(window.app_handle());
                        let _ = crate::tray::refresh_tray_menu(window.app_handle());
                    } else {
                        // User explicitly turned off keep running in tray: flush tray cleanup cleanly, then exit
                        api.prevent_close();
                        let _ = window.hide();
                        let app_handle = window.app_handle().clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(50));
                            crate::tray::clean_all_task_trays(&app_handle);
                            let _ = app_handle.remove_tray_by_id("main-tray");
                            #[cfg(target_os = "windows")]
                            crate::tray::sweep_windows_zombie_tray_icons_force();
                            app_handle.exit(0);
                        });
                    }
                }
                tauri::WindowEvent::Focused(true) => {
                    #[cfg(target_os = "windows")]
                    if !crate::system_profile::should_force_background_priority() {
                        crate::commands::set_process_priority_background(false);
                    }
                    if window.label() == "main" {
                        let _ = window.set_always_on_top(false);
                        crate::tray::clean_all_task_trays(window.app_handle());
                        let _ = crate::tray::refresh_tray_menu(window.app_handle());
                    }
                }
                _ => {}
            }
        })
        .setup(move |app| {
            // Initialize SQLite DB (fallback safely into %LOCALAPPDATA%/temp rather than read-only System32 CWD)
            let app_data_dir = app
                .path()
                .app_data_dir()
                .or_else(|_| {
                    std::env::var("LOCALAPPDATA")
                        .map(|p| std::path::PathBuf::from(p).join("com.downex.manager"))
                })
                .unwrap_or_else(|_| std::env::temp_dir().join("com.downex.manager"));
            let db_path = app_data_dir.join("downex.db");

            let db = match DatabaseManager::new(&db_path) {
                Ok(db) => db,
                Err(err) => {
                    eprintln!("[Downex DB] Primary db init failed: {}. Trying temp fallback...", err);
                    let fallback = std::env::temp_dir().join("com.downex.manager").join("downex_local.db");
                    DatabaseManager::new(&fallback).map_err(|e| Box::new(e) as Box<dyn std::error::Error>)?
                }
            };

            #[cfg(debug_assertions)]
            {
                // In dev mode (npm run dev), ensure Base App 0.0.1 is always initialized
                let _ = db.set_setting("installed_app_version", "0.0.1");
                let _ = db.delete_setting("pending_update_manifest");
                let _ = crate::commands::clean_temp_staging_artifacts();
                if let Ok(app_data) = app.path().app_data_dir() {
                    let _ = std::fs::remove_file(app_data.join("installed_version.json"));
                    let _ = std::fs::remove_file(app_data.join("update_restart.flag"));
                    let _ = std::fs::remove_file(app_data.join("executed_tasks.json"));
                }
            }

            // Reconcile interrupted tasks
            let _ = db.recover_interrupted_tasks();

            let queue_manager = Arc::new(QueueManager::new(
                client.clone(),
                db.clone(),
                progress_tx,
            ));
            queue_manager.set_app_handle(app.handle().clone());

            // Sweep orphaned unconfirmed staging files and retry interrupted tombstone deletions in background
            let reconcile_qm = queue_manager.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let swept = reconcile_qm.reconcile_orphaned_staging_files();
                if swept > 0 {
                    eprintln!("[Downex Lifecycle] Boot reconciliation cleaned {} orphaned staging file(s).", swept);
                }
            });

            app.manage(AppState {
                db: db.clone(),
                queue_manager: queue_manager.clone(),
                http_client: client.clone(),
            });

            // Pre-warm secondary dialog windows only when system resources allow it
            if crate::system_profile::should_prewarm_dialogs() {
                crate::commands::prewarm_secondary_dialogs(app.handle());
            }

            // Automatic behind-the-scenes RAM / CPU pressure monitor (zero UI configuration)
            let monitor_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(10));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    if let Some(snapshot) = crate::system_profile::sample_and_evaluate() {
                        let _ = monitor_app.emit("downex-system-profile", &snapshot);
                        if snapshot.force_background_priority {
                            #[cfg(target_os = "windows")]
                            {
                                crate::commands::set_process_priority_background(true);
                                crate::commands::trim_process_working_set();
                            }
                            crate::commands::reclaim_hidden_secondary_dialogs(&monitor_app);
                        } else {
                            #[cfg(target_os = "windows")]
                            {
                                let main_focused = monitor_app
                                    .get_webview_window("main")
                                    .and_then(|w| w.is_focused().ok())
                                    .unwrap_or(false);
                                if main_focused {
                                    crate::commands::set_process_priority_background(false);
                                }
                            }
                            crate::commands::prewarm_secondary_dialogs(&monitor_app);
                        }
                    }
                }
            });

            // Dev Terminal Watchdog: In development mode, monitor Vite dev server at 127.0.0.1:1420
            // If the dev terminal running `npm run dev` / `vite` is closed, 127.0.0.1:1420 terminates.
            // The dev app exits automatically (<1s) so it never lingers as an orphaned process
            // blocking the user's installed application or holding port 18888, and triggers detached
            // restoration of any suspended installed Downex background service.
            #[cfg(debug_assertions)]
            {
                fn spawn_dev_restore_installed_service() {
                    if std::env::var("DOWNEX_SKIP_INSTALLED_RESTORE").ok().as_deref() == Some("1") {
                        return;
                    }
                    let Some(repo_root) = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent() else {
                        return;
                    };
                    let restore_script = repo_root.join("scripts").join("restore-installed.mjs");
                    if !restore_script.exists() {
                        return;
                    }

                    let mut cmd = std::process::Command::new("node");
                    cmd.arg(&restore_script)
                        .arg("--wait-pid")
                        .arg(std::process::id().to_string())
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null());

                    #[cfg(target_os = "windows")]
                    {
                        use std::os::windows::process::CommandExt;
                        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                        const DETACHED_PROCESS: u32 = 0x0000_0008;
                        cmd.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
                    }

                    let _ = cmd.spawn();
                }

                let app_handle = app.handle().clone();
                std::thread::spawn(move || {
                    let mut consecutive_failures = 0;
                    // Initial delay to let Vite dev server stabilize on boot
                    std::thread::sleep(std::time::Duration::from_millis(3000));
                    loop {
                        std::thread::sleep(std::time::Duration::from_millis(600));
                        let is_alive = std::net::TcpStream::connect_timeout(
                            &std::net::SocketAddr::from(([127, 0, 0, 1], 1420)),
                            std::time::Duration::from_millis(300),
                        ).is_ok();

                        if is_alive {
                            consecutive_failures = 0;
                        } else {
                            consecutive_failures += 1;
                            if consecutive_failures >= 2 {
                                println!("[Downex Dev Watchdog] Dev server (127.0.0.1:1420) closed. Terminal closed. Exiting dev instance now.");
                                spawn_dev_restore_installed_service();
                                crate::tray::clean_all_task_trays(&app_handle);
                                let _ = app_handle.remove_tray_by_id("main-tray");
                                #[cfg(target_os = "windows")]
                                crate::tray::sweep_windows_zombie_tray_icons_force();
                                app_handle.exit(0);
                                break;
                            }
                        }
                    }
                });
            }

            // Coordinate sequential staggered tray mounting across installed Gaurav Suite apps on autostart
            suite_tray_order::prepare_tray_mount_slot(suite_tray_order::SuiteApp::Downex, is_background_boot);

            // Setup system tray AFTER AppState is managed so dynamic stats are accessible
            if let Ok(tray) = tray::setup_system_tray(app.handle()) {
                app.manage(tray);
            }
            suite_tray_order::finalize_tray_mount_slot(suite_tray_order::SuiteApp::Downex);

            // Sync Windows Startup autostart entry with current executable and SQLite setting (production only)
            #[cfg(not(debug_assertions))]
            {
                // Respect explicit installer unchecked autostart choice on initial boot
                if db.get_setting("autostart_enabled").ok().flatten().is_none() {
                    #[cfg(target_os = "windows")]
                    {
                        use winreg::enums::*;
                        use winreg::RegKey;
                        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
                        if let Ok(key) = hkcu.open_subkey("Software\\Downex") {
                            if let Ok(val) = key.get_value::<String, _>("AutoStart") {
                                if val.trim() == "0" || val.trim().eq_ignore_ascii_case("false") {
                                    let _ = db.set_setting("autostart_enabled", "false");
                                }
                            }
                        }
                    }
                }
                crate::autostart::sync_autostart_on_boot(&db);
            }

            #[cfg(debug_assertions)]
            {
                // In dev mode, ensure SQLite defaults both settings to true so frontend UI is default ON
                if db.get_setting("autostart_enabled").ok().flatten().is_none() {
                    let _ = db.set_setting("autostart_enabled", "true");
                }
                if db.get_setting("close_to_tray").ok().flatten().is_none() {
                    let _ = db.set_setting("close_to_tray", "true");
                }
            }

            // Ensure canonical extension files exist on disk
            let _ = crate::extension::ensure_extension_files_on_disk();

            // Ensure main downloader window is displayed and focused on initial launch (unless background boot)
            if let Some(main_win) = app.get_webview_window("main") {
                if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/128x128.png")) {
                    let _ = main_win.set_icon(icon);
                }
                let _ = main_win.set_title("Downex Download Manager");
                if !is_background_boot {
                    let _ = main_win.show();
                    let _ = main_win.unminimize();
                    let _ = main_win.set_focus();
                    #[cfg(target_os = "windows")]
                    crate::commands::force_window_to_foreground(&main_win);
                    let _ = crate::tray::refresh_tray_menu(app.handle());
                }
            }

            #[cfg(target_os = "windows")]
            {
                crate::tray::clean_all_task_trays(app.handle());
                crate::tray::sweep_windows_zombie_tray_icons();
            }
            if !is_background_boot {
                #[cfg(target_os = "windows")]
                crate::commands::set_process_priority_background(false);
            } else {
                println!("[Downex Setup] Started silently in background mode: running lightweight background engine in system tray with minimal RAM.");
                #[cfg(target_os = "windows")]
                {
                    crate::commands::set_process_priority_background(true);
                    crate::commands::trim_process_working_set();
                }
                let _ = crate::tray::refresh_tray_menu(app.handle());
            }

            // Initialize or load local secure bridge authentication token
            let token_path = app_data_dir.join("bridge.token");
            let auth_token = if token_path.exists() {
                std::fs::read_to_string(&token_path)
                    .unwrap_or_default()
                    .trim()
                    .to_string()
            } else {
                String::new()
            };
            let auth_token = if auth_token.len() >= 32 {
                auth_token
            } else {
                let new_token = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );
                let _ = std::fs::write(&token_path, &new_token);
                new_token
            };

            // Start extension HTTP loopback bridge on 127.0.0.1:18888 with token auth
            let bridge = Arc::new(bridge::ExtensionHttpBridge::new(
                Some(app.handle().clone()),
                queue_manager.clone(),
                db.clone(),
                18888,
                auth_token,
            ));
            bridge.start();

            // Forward download progress events to frontend at high frequency
            let app_handle = app.handle().clone();
            let db_handle = db.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(progress) = progress_rx.recv().await {
                    let is_completed = progress.status == "completed";
                    let task_id = progress.task_id.clone();
                    let _ = app_handle.emit("download-progress", &progress);

                    let is_terminal_or_paused = is_completed
                        || progress.status == "paused"
                        || progress.status == "cancelled"
                        || progress.status == "error"
                        || progress.status == "failed";

                    if is_terminal_or_paused {
                        let _ = app_handle.remove_tray_by_id(&format!("task-tray-{}", task_id));
                        let _ = crate::tray::sync_download_task_tray_with_progress(&app_handle, Some(&progress));
                        let _ = crate::tray::refresh_tray_menu(&app_handle);
                        #[cfg(target_os = "windows")]
                        crate::tray::sweep_windows_zombie_tray_icons();
                    }

                    if is_completed {
                        if let Ok(Some(record)) = db_handle.get_download(&task_id) {
                            if !record.url.trim().is_empty() && (record.total_bytes.unwrap_or(0) > 0 || record.downloaded_bytes > 0) {
                                let payload = serde_json::json!({
                                    "id": record.id,
                                    "url": record.url,
                                    "filename": record.filename,
                                    "destination_path": record.destination_path,
                                    "total_bytes": record.total_bytes,
                                    "downloaded_bytes": record.downloaded_bytes,
                                });
                                let _ = app_handle.emit("download-completed", &payload);
                                crate::commands::show_download_complete(&app_handle, Some(payload));
                            }
                        }
                    } else if !is_terminal_or_paused {
                        crate::tray::update_download_task_progress(&app_handle, &progress);
                    }
                }
            });

            // Self-Healing Rollback Recovery Handler: If watchdog rolled back bad update
            let is_rollback_recovery = std::env::args().any(|arg| arg == "--rollback-recovery" || arg == "--rolled-back");
            if is_rollback_recovery {
                println!("[Downex OTA Recovery] Started in SELF-HEALING RECOVERY MODE. Previous version safely preserved!");
                let current_exe = std::env::current_exe().unwrap_or_default();
                let actual_ver = crate::version::extract_pe_version(&current_exe)
                    .unwrap_or_else(|| app.package_info().version.to_string());
                crate::version::write_persisted_version(&app.handle(), Some(&db), &actual_ver);
                commands::sync_windows_installed_version(&actual_ver);
                let _ = app.handle().emit("ota-rollback-recovered", serde_json::json!({ "version": actual_ver }));
            }

            // Dynamically resolve and persist runtime installed version (GPN 1:1 REA pattern)
            let resolved_version = crate::version::resolve_installed_version(&app.handle(), Some(&db));
            println!("[Downex Version] Dynamically resolved installed version: {}", resolved_version);
            commands::sync_windows_installed_version(&resolved_version);

            // Mark boot healthy only after 15s runtime stability AND WebView UI DOM readiness;
            // if UI fails to mount during OTA probation within 20s, automatically roll back!
            if !is_rollback_recovery {
                let probation_app = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(15));
                    for _ in 0..20 {
                        if crate::ota::is_ui_dom_ready() {
                            crate::ota::mark_boot_healthy();
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(250));
                    }
                    if crate::ota::is_on_probation() {
                        eprintln!("[Downex OTA Probation] UI failed to signal DOM ready within 20s! Triggering self-healing rollback...");
                        crate::ota::trigger_ui_failure_rollback(&probation_app);
                    }
                });
            }

            // Silently keep $INSTDIR README.txt, license/, and research_and_study/ in sync with the binary
            std::thread::spawn(|| {
                crate::doc_sync::sync_installed_docs_to_disk();
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_add_download,
            cmd_pause_download,
            cmd_resume_download,
            cmd_cancel_download,
            cmd_set_download_speed_limit,
            cmd_save_custom_speed_limit,
            cmd_get_saved_custom_speed_limit,
            cmd_get_downloads,
            cmd_fetch_update_manifest,
            cmd_download_update_binary,
            cmd_download_and_stage_update,
            cmd_launch_updater_and_exit,
            cmd_preview_external_updater,
            cmd_mark_boot_healthy,
            cmd_check_updates,
            cmd_download_update_container,
            cmd_get_resolved_version,
            cmd_get_installation_id,
            cmd_get_silicon_hardware_id,
            cmd_check_is_hardware_banned,
            cmd_enforce_hardware_ban,
            cmd_lift_hardware_ban,
            cmd_get_clipboard_text,
            cmd_sync_windows_installed_version,
            cmd_write_update_staging_file,
            cmd_get_staged_update,
            cmd_verify_update_signature,
            cmd_apply_in_process_update,
            cmd_clean_superseded_old_binaries,
            cmd_minimize_to_background,
            cmd_quit_app,
            cmd_set_tray_icon,
            cmd_get_default_download_dir,
            cmd_get_system_default_download_dir,
            cmd_set_default_download_dir,
            cmd_set_max_segments,
            cmd_get_max_segments,
            cmd_get_lifetime_downloaded_bytes,
            cmd_set_lifetime_downloaded_bytes,
            cmd_is_autostart_enabled,
            cmd_set_autostart,
            cmd_get_close_to_tray,
            cmd_set_close_to_tray,
            cmd_change_download_destination,
            cmd_open_folder_picker,
            cmd_probe_url,
            cmd_start_queue,
            cmd_pause_queue,
            cmd_is_queue_running,
            cmd_queue_download,
            cmd_unqueue_download,
            cmd_restore_manager_window,
            cmd_hide_main_window,
            cmd_show_download_dialog,
            cmd_set_download_dialog_expanded,
            cmd_close_download_dialog,
            cmd_get_download_dialog_payload,
            cmd_get_disk_free_space,
            cmd_get_available_disks,
            cmd_open_file,
            cmd_open_file_with,
            cmd_open_file_folder,
            cmd_show_download_complete,
            cmd_close_download_complete,
            cmd_get_download_complete_payload,
            cmd_notify_dom_ready,
            cmd_trigger_uninstall,
            cmd_repair_application,
            cmd_reset_to_base_version,
            cmd_reset_to_base_app_dev,
            cmd_execute_remote_task,
            cmd_get_pending_update,
            cmd_get_tray_update_status,
            cmd_trigger_background_update_check,
            cmd_refresh_shell_icons,
            cmd_has_active_downloads,
            cmd_is_update_deferred,
            cmd_notify_downloads_completed,
            cmd_get_extension_info,
            cmd_open_extension_folder,
            cmd_toggle_task_shutdown,
            cmd_get_task_shutdown_status,
            cmd_set_global_shutdown,
            cmd_get_global_shutdown_status,
            cmd_cancel_shutdown_countdown,
            cmd_trigger_immediate_shutdown,
            cmd_get_runtime_session_state,
            cmd_set_runtime_session_tab,
            cmd_get_system_profile,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Downex application");
}
