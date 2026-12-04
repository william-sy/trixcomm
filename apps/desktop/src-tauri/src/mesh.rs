// Commands for a Meshtastic or MeshCore radio's settings (Settings → Accounts): region, preset and hops,
// its channels, and channel links to share or join. Signing in and messages go through the
// usual account commands; these reach the radio itself.

use super::*;

use trix_mesh::radio::{LinkPreview, RadioSettings};

fn radio(account: &str) -> CmdResult<Arc<trix_mesh::MeshAdapter>> {
    trix_mesh::radio(account).ok_or_else(|| "not a Meshtastic account".to_owned())
}

/// What the radio is set to, and its channels.
#[tauri::command]
pub async fn mesh_settings(account: String) -> CmdResult<RadioSettings> {
    Ok(radio(&account)?.radio_settings())
}

/// Region, preset and hops; the radio restarts to apply them.
#[tauri::command]
pub async fn mesh_set_lora(account: String, region: String, preset: String, hop_limit: u32) -> CmdResult<()> {
    radio(&account)?.set_lora(&region, &preset, hop_limit).await.map_err(|e| e.to_string())
}

/// Adds a channel (index null) or changes one; returns its slot.
#[tauri::command]
pub async fn mesh_save_channel(account: String, index: Option<u32>, name: String, new_key: bool, public: bool) -> CmdResult<u32> {
    radio(&account)?.save_channel(index, &name, new_key, public).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mesh_remove_channel(account: String, index: u32) -> CmdResult<()> {
    radio(&account)?.remove_channel(index).await.map_err(|e| e.to_string())
}

/// A link that adds this channel to another radio, and its QR code (SVG).
#[tauri::command]
pub async fn mesh_share_channel(account: String, index: u32) -> CmdResult<(String, Option<String>)> {
    radio(&account)?.share_channel(index).map_err(|e| e.to_string())
}

/// What joining a channel link would do.
#[tauri::command]
pub async fn mesh_preview_link(account: String, url: String) -> CmdResult<LinkPreview> {
    radio(&account)?.preview_link(&url).map_err(|e| e.to_string())
}

/// Joins a channel link; `use_its_radio_settings` also takes its preset and region.
#[tauri::command]
pub async fn mesh_join_link(account: String, url: String, use_its_radio_settings: bool) -> CmdResult<Vec<String>> {
    radio(&account)?.join_link(&url, use_its_radio_settings).await.map_err(|e| e.to_string())
}

fn core(account: &str) -> CmdResult<Arc<trix_mesh::core::MeshCoreAdapter>> {
    trix_mesh::core::radio(account).ok_or_else(|| "not a MeshCore account".to_owned())
}

/// A MeshCore radio's channels.
#[tauri::command]
pub async fn meshcore_settings(account: String) -> CmdResult<trix_mesh::core::CoreSettings> {
    Ok(core(&account)?.radio_settings())
}

/// Adds a channel: "#name" (a hashtag channel), with a key someone gave you (hex), or a new private one.
#[tauri::command]
pub async fn meshcore_add_channel(account: String, name: String, secret: Option<String>) -> CmdResult<u8> {
    core(&account)?.add_channel(&name, secret.as_deref()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_remove_channel(account: String, index: u8) -> CmdResult<()> {
    core(&account)?.remove_channel(index).await.map_err(|e| e.to_string())
}

/// Announces the radio on the mesh, so others can add it as a contact.
#[tauri::command]
pub async fn meshcore_advert(account: String) -> CmdResult<()> {
    core(&account)?.advert().await.map_err(|e| e.to_string())
}
