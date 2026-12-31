mod backend;
mod exports;
mod model_settings;
mod updates;

use backend::{Backend, Connection};
use tauri::{Manager, State};
use updates::Updates;

#[tauri::command]
fn backend_connection(backend: State<'_, Backend>) -> Result<Connection, String> {
    backend.connection()
}

#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn set_data_directory(app: tauri::AppHandle, path: String) -> Result<String, String> {
    backend::choose_directory(&app, path)
}

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(target_os = "linux")]
    gtk::glib::set_prgname(Some(context.config().identifier.as_str()));
    let builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let builder = builder.on_permission_request(|webview, kind| {
        use gtk::prelude::*;
        use tauri::webview::{PermissionKind, PermissionResponse};
        if !matches!(kind, PermissionKind::Geolocation) {
            return PermissionResponse::Default;
        }
        let local = webview.url().is_ok_and(|url| {
            (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || (tauri::is_dev() && webview.config().build.dev_url.as_ref() == Some(&url))
        });
        if webview.label() != "main" || !local {
            return PermissionResponse::Deny;
        }
        let Ok(window) = webview.window().gtk_window() else {
            return PermissionResponse::Deny;
        };
        let dialog = gtk::MessageDialog::new(
            Some(&window),
            gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
            gtk::MessageType::Question,
            gtk::ButtonsType::None,
            "允许 SuperTravel 本次使用你的位置显示附近地图吗？拒绝后将显示北京。",
        );
        dialog.set_title("位置权限");
        dialog.add_buttons(&[
            ("不允许", gtk::ResponseType::Cancel),
            ("仅本次允许", gtk::ResponseType::Accept),
        ]);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let response = dialog.run();
        dialog.close();
        if response == gtk::ResponseType::Accept {
            PermissionResponse::Allow
        } else {
            PermissionResponse::Deny
        }
    });
    #[cfg(feature = "native-gui-tests")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    let app = builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Backend::default())
        .manage(model_settings::ModelSettings::default())
        .manage(Updates::default())
        .setup(|app| {
            let backend = app.state::<Backend>();
            if let Err(error) = backend.start(app.handle()) {
                backend.set_error(error);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_connection,
            app_version,
            set_data_directory,
            exports::save_markdown,
            exports::save_pdf,
            model_settings::get_model_settings,
            model_settings::save_model_settings,
            model_settings::delete_model_key,
            updates::check_update,
            updates::prepare_update,
            updates::import_update,
            updates::discard_update,
            updates::install_update,
            updates::cancel_update
        ])
        .build(context)
        .expect("无法创建 SuperTravel 桌面应用");
    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            app.state::<Updates>().cancel(None);
            app.state::<Backend>().stop();
        }
    });
}
