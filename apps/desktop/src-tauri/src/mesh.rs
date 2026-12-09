// Commands for a Meshtastic or MeshCore radio: its settings (Settings → Accounts: region, preset and
// hops, channels and channel links, location, who may ask or administer it), finding radios over
// Bluetooth, asking nodes things, and administering another node or a MeshCore repeater. Signing
// in and messages go through the usual account commands; these reach the radio itself.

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

/// Radios of a kind ("mesh" or "meshcore") nearby over Bluetooth, by name.
#[tauri::command]
pub async fn mesh_bluetooth_scan(protocol: String) -> CmdResult<Vec<String>> {
    let kind = if protocol == trix_mesh::core::PROTOCOL { trix_mesh::ble::Kind::MeshCore } else { trix_mesh::ble::Kind::Meshtastic };
    trix_mesh::ble::scan(kind).await.map_err(|e| e.to_string())
}

/// The way to a node and back.
#[tauri::command]
pub async fn mesh_traceroute(account: String, node: String) -> CmdResult<trix_mesh::ask::Route> {
    radio(&account)?.traceroute(&node).await.map_err(|e| e.to_string())
}

/// Asks a node where it is; null: it doesn't share that.
#[tauri::command]
pub async fn mesh_ask_position(account: String, node: String) -> CmdResult<Option<(f64, f64)>> {
    radio(&account)?.ask_position(&node).await.map_err(|e| e.to_string())
}

/// Asks a node for its battery and air time.
#[tauri::command]
pub async fn mesh_ask_telemetry(account: String, node: String) -> CmdResult<trix_mesh::ask::Telemetry> {
    radio(&account)?.ask_telemetry(&node).await.map_err(|e| e.to_string())
}

/// Fixes the radio's position; null takes it away.
#[tauri::command]
pub async fn mesh_set_position(account: String, position: Option<(f64, f64)>) -> CmdResult<()> {
    let radio = radio(&account)?;
    match position {
        Some((lat, lon)) => radio.set_position(lat, lon).await,
        None => radio.clear_position().await,
    }
    .map_err(|e| e.to_string())
}

/// Who may administer the radio (their radios' public keys), and whether it's managed.
#[tauri::command]
pub async fn mesh_set_admin(account: String, keys: Vec<String>, managed: bool) -> CmdResult<()> {
    radio(&account)?.set_admin(&keys, managed).await.map_err(|e| e.to_string())
}

/// Opens another node for administering (it lists this radio's key as an admin key).
#[tauri::command]
pub async fn mesh_remote_open(account: String, node: String) -> CmdResult<trix_mesh::radio::RemoteNode> {
    radio(&account)?.remote_open(&node).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mesh_remote_rename(account: String, node: String, long_name: String, short_name: String) -> CmdResult<()> {
    radio(&account)?.remote_rename(&node, &long_name, &short_name).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mesh_remote_set_lora(account: String, node: String, region: String, preset: String, hop_limit: u32) -> CmdResult<()> {
    radio(&account)?.remote_set_lora(&node, &region, &preset, hop_limit).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mesh_remote_set_position(account: String, node: String, latitude: f64, longitude: f64) -> CmdResult<()> {
    radio(&account)?.remote_set_position(&node, latitude, longitude).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mesh_remote_reboot(account: String, node: String) -> CmdResult<()> {
    radio(&account)?.remote_reboot(&node).await.map_err(|e| e.to_string())
}

/// The location a MeshCore radio announces; null takes it away.
#[tauri::command]
pub async fn meshcore_set_location(account: String, position: Option<(f64, f64)>) -> CmdResult<()> {
    core(&account)?.set_location(position).await.map_err(|e| e.to_string())
}

/// Who may ask the radio things, whether it shares its location, whether it adds contacts.
#[tauri::command]
pub async fn meshcore_set_permissions(account: String, permissions: trix_mesh::core::Permissions) -> CmdResult<()> {
    core(&account)?.set_permissions(permissions).await.map_err(|e| e.to_string())
}

/// Logs in to a repeater or room server; `remember`: again at each connect.
#[tauri::command]
pub async fn meshcore_login(account: String, contact: String, password: String, remember: bool) -> CmdResult<()> {
    core(&account)?.login(&contact, &password, remember).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_logout(account: String, contact: String) -> CmdResult<()> {
    core(&account)?.logout(&contact).await.map_err(|e| e.to_string())
}

/// Whether Trixcomm logs in to this repeater or room server by itself.
#[tauri::command]
pub async fn meshcore_remembered(account: String, contact: String) -> CmdResult<bool> {
    Ok(core(&account)?.remembered(&contact))
}

/// A command for a repeater (its CLI); its reply.
#[tauri::command]
pub async fn meshcore_cli(account: String, contact: String, command: String) -> CmdResult<String> {
    core(&account)?.cli(&contact, &command).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_status(account: String, contact: String) -> CmdResult<trix_mesh::core::CoreStatus> {
    core(&account)?.status(&contact).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_telemetry(account: String, contact: String) -> CmdResult<Vec<trix_mesh::core::lpp::Reading>> {
    core(&account)?.telemetry(&contact).await.map_err(|e| e.to_string())
}

/// What a MeshCore contact may ask for (battery 1, location 2, sensors 4), when "who may ask" is
/// set to the contacts you allow.
/// Adds a radio the radio heard (but didn't add) as a contact.
#[tauri::command]
pub async fn meshcore_add_heard(account: String, prefix: String) -> CmdResult<()> {
    core(&account)?.add_heard(&prefix).await.map_err(|e| e.to_string())
}

/// Adds a contact from a link MeshCore's apps share (meshcore://…); its name when the link says.
#[tauri::command]
pub async fn meshcore_add_contact_link(account: String, link: String) -> CmdResult<String> {
    core(&account)?.add_from_link(&link).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_contact_permissions(account: String, contact: String) -> CmdResult<u8> {
    core(&account)?.contact_permissions(&contact).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn meshcore_set_contact_permissions(account: String, contact: String, permissions: u8) -> CmdResult<()> {
    core(&account)?.set_contact_permissions(&contact, permissions).await.map_err(|e| e.to_string())
}
