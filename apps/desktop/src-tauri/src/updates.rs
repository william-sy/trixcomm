//! Updates: new versions come from GitHub Releases (`latest.json` next to the installers, made
//! by the release workflow), checked against the update key in tauri.conf.json before they're
//! installed. Only in release builds: a development build isn't an installed app to replace. A
//! copy from the Microsoft Store is updated by the Store (its package can't replace itself).

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    /// The release's notes (Markdown), if it has any.
    pub notes: Option<String>,
}

/// Installed from the Microsoft Store (an MSIX package): the Store updates it, and starting it
/// with Windows is switched in Windows' Settings (Apps → Startup).
#[cfg(windows)]
pub fn from_store() -> bool {
    use windows_sys::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE;
    use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
    let mut len = 0u32;
    // SAFETY: asks for the name's length only (no buffer), which says whether there's a package.
    unsafe { GetCurrentPackageFullName(&mut len, std::ptr::null_mut()) != APPMODEL_ERROR_NO_PACKAGE }
}

#[cfg(not(windows))]
pub fn from_store() -> bool {
    false
}

/// For the UI: a Store copy shows "updated by the Microsoft Store" instead of the update buttons.
#[tauri::command]
pub fn store_install() -> bool {
    from_store()
}

async fn find(app: &AppHandle) -> Result<Option<Update>, String> {
    if cfg!(debug_assertions) {
        return Err("updates only work in an installed app, not in a development build".into());
    }
    if from_store() {
        return Err("this copy comes from the Microsoft Store, which updates it".into());
    }
    app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())
}

/// A newer version than this one, if there is one.
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    let update = find(&app).await?;
    if let Some(u) = &update {
        log::info!("update available: {} (running {})", u.version, u.current_version);
    }
    Ok(update.map(|u| UpdateInfo { version: u.version, notes: u.body }))
}

/// Downloads and installs the newest version, then starts it. Progress (0–100) goes out as
/// "trix://update-progress". On Windows the installer closes the app and starts it again itself.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let update = find(&app).await?.ok_or("no update available")?;
    log::info!("installing update {}", update.version);
    let progress = app.clone();
    let (mut received, mut shown) = (0u64, u64::MAX);
    update
        .download_and_install(
            move |chunk, total| {
                received += chunk as u64;
                if let Some(total) = total.filter(|t| *t > 0) {
                    let percent = received * 100 / total;
                    if percent != shown {
                        shown = percent;
                        let _ = progress.emit("trix://update-progress", percent);
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    log::info!("update installed; restarting");
    app.restart();
}
