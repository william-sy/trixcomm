//! The radio's settings as Trixcomm shows and changes them (region, preset, hops, channels), and
//! channel links: the `https://meshtastic.org/e/#…` links (and QR codes) Meshtastic's apps use
//! to share channels. A link holds the channels' names and keys, plus the LoRa settings.

use std::collections::BTreeMap;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use meshtastic::protobufs::{self, channel::Role, config::lo_ra_config::{ModemPreset, RegionCode}};
use meshtastic::Message as _;
use serde::Serialize;

/// A channel's name, at most (the radio's own limit is 11 bytes).
pub const MAX_CHANNEL_NAME: usize = 11;
/// Where Meshtastic's channel links point.
const LINK: &str = "https://meshtastic.org/e/";

/// The key a channel is encrypted with.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyKind {
    /// No encryption: anyone can read it.
    None,
    /// The well-known default key: anyone with Meshtastic can read it (LongFast's).
    Default,
    /// A key of its own: only who has it (from a link) can read it.
    Private,
}

pub fn key_kind(psk: &[u8]) -> KeyKind {
    match psk {
        [] => KeyKind::None,
        // One byte stands for the default key or one of its numbered variants.
        [_] => KeyKind::Default,
        _ => KeyKind::Private,
    }
}

/// A fresh private key (AES-256).
pub fn new_key() -> Vec<u8> {
    (0..32).map(|_| rand::random::<u8>()).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelView {
    pub index: u32,
    pub name: String,
    pub primary: bool,
    pub key: KeyKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioSettings {
    /// Whether the radio has sent its settings (it's connected); otherwise the rest is empty.
    pub known: bool,
    /// "EU_868"; "UNSET" before the radio has a region.
    pub region: String,
    /// "LONG_FAST"; "CUSTOM" when the radio uses its own LoRa values.
    pub preset: String,
    pub hop_limit: u32,
    pub regions: Vec<String>,
    pub presets: Vec<String>,
    pub channels: Vec<ChannelView>,
    /// Where the radio says it is (None: no position yet).
    pub location: Option<Location>,
    /// Who may administer the radio (None: firmware before 2.5, or not sent yet).
    pub security: Option<Security>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    /// Set by hand (rather than from the radio's GPS).
    pub fixed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Security {
    /// The radio's public key (base64): what someone adds to their node's admin keys to let
    /// this radio administer it.
    pub public_key: String,
    /// The keys (base64) of the radios that may administer this one, at most 3.
    pub admin_keys: Vec<String>,
    /// Managed: changed only by an admin over the mesh (not over USB or Bluetooth any more).
    pub managed: bool,
}

pub fn security(config: &protobufs::config::SecurityConfig) -> Security {
    Security { public_key: STANDARD.encode(&config.public_key), admin_keys: config.admin_key.iter().filter(|k| !k.is_empty()).map(|k| STANDARD.encode(k)).collect(), managed: config.is_managed }
}

/// Admin keys as typed (base64, as Meshtastic's apps show them): each 32 bytes, at most 3.
pub fn parse_admin_keys(keys: &[String]) -> Result<Vec<Vec<u8>>, String> {
    let keys: Vec<&str> = keys.iter().map(|k| k.trim()).filter(|k| !k.is_empty()).collect();
    if keys.len() > 3 {
        return Err("a radio takes at most 3 admin keys".into());
    }
    keys.iter()
        .map(|k| match STANDARD.decode(k).or_else(|_| STANDARD_NO_PAD.decode(k.trim_end_matches('='))) {
            Ok(bytes) if bytes.len() == 32 => Ok(bytes),
            _ => Err(format!("{k} isn't a radio's public key (44 characters of base64)")),
        })
        .collect()
}

/// The region names the radio knows, as it calls them.
pub fn regions() -> Vec<String> {
    (0..64).filter_map(|i| RegionCode::try_from(i).ok()).filter(|r| *r != RegionCode::Unset).map(|r| r.as_str_name().to_owned()).collect()
}

#[allow(deprecated)] // the old presets still exist on radios, but aren't offered
pub fn presets() -> Vec<String> {
    (0..32)
        .filter_map(|i| ModemPreset::try_from(i).ok())
        .filter(|p| !matches!(p, ModemPreset::LongSlow | ModemPreset::VeryLongSlow))
        .map(|p| p.as_str_name().to_owned())
        .collect()
}

pub fn settings(lora: Option<&protobufs::config::LoRaConfig>, channels: &BTreeMap<u32, protobufs::ChannelSettings>, primary: u32) -> RadioSettings {
    let region = lora.and_then(|l| RegionCode::try_from(l.region).ok()).unwrap_or(RegionCode::Unset).as_str_name().to_owned();
    let preset = match lora {
        Some(l) if l.use_preset => ModemPreset::try_from(l.modem_preset).map(|p| p.as_str_name()).unwrap_or("LONG_FAST").to_owned(),
        Some(_) => "CUSTOM".to_owned(),
        None => "LONG_FAST".to_owned(),
    };
    RadioSettings {
        known: lora.is_some(),
        region,
        preset,
        hop_limit: lora.map(|l| l.hop_limit).filter(|h| *h > 0).unwrap_or(3),
        regions: regions(),
        presets: presets(),
        channels: channels.iter().map(|(i, s)| ChannelView { index: *i, name: s.name.clone(), primary: *i == primary, key: key_kind(&s.psk) }).collect(),
        location: None,
        security: None,
    }
}

/// Another node, opened for administering.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteNode {
    pub id: String,
    pub long_name: String,
    pub short_name: String,
    pub region: String,
    pub preset: String,
    pub hop_limit: u32,
    pub regions: Vec<String>,
    pub presets: Vec<String>,
    pub location: Option<Location>,
}

pub fn remote(id: String, owner: protobufs::User, lora: Option<&protobufs::config::LoRaConfig>, fixed: bool, position: Option<(f64, f64)>) -> RemoteNode {
    let s = settings(lora, &BTreeMap::new(), 0);
    RemoteNode {
        id,
        long_name: owner.long_name,
        short_name: owner.short_name,
        region: s.region,
        preset: s.preset,
        hop_limit: s.hop_limit,
        regions: s.regions,
        presets: s.presets,
        location: position.map(|(latitude, longitude)| Location { latitude, longitude, fixed }),
    }
}

/// The LoRa settings with a new region, preset and hop limit (everything else as it was).
pub fn changed_lora(current: Option<&protobufs::config::LoRaConfig>, region: &str, preset: &str, hop_limit: u32) -> Result<protobufs::config::LoRaConfig, String> {
    let region = RegionCode::from_str_name(region).filter(|r| *r != RegionCode::Unset).ok_or_else(|| format!("{region} isn't a region"))?;
    let preset = ModemPreset::from_str_name(preset).ok_or_else(|| format!("{preset} isn't a preset"))?;
    if !(1..=7).contains(&hop_limit) {
        return Err("hops are 1 to 7".into());
    }
    let mut lora = current.cloned().unwrap_or_else(|| protobufs::config::LoRaConfig { tx_enabled: true, ..Default::default() });
    lora.region = region as i32;
    lora.use_preset = true;
    lora.modem_preset = preset as i32;
    lora.hop_limit = hop_limit;
    Ok(lora)
}

/// A link to share these channels (and the LoRa settings, so others' radios hear them).
/// `add`: their apps add the channels instead of replacing theirs.
pub fn link(channels: &[protobufs::ChannelSettings], lora: Option<&protobufs::config::LoRaConfig>, add: bool) -> String {
    let set = protobufs::ChannelSet { settings: channels.to_vec(), lora_config: lora.cloned() };
    let data = URL_SAFE_NO_PAD.encode(set.encode_to_vec());
    format!("{LINK}{}#{data}", if add { "?add=true" } else { "" })
}

/// The channels (and LoRa settings) in a link; None when it isn't a Meshtastic channel link.
pub fn parse_link(url: &str) -> Option<protobufs::ChannelSet> {
    let url = url.trim();
    let (base, data) = url.split_once('#')?;
    if !base.contains("meshtastic.org/e/") && !base.contains("meshtastic.org/v/") {
        return None;
    }
    // Apps write it with or without padding, URL-safe or not.
    let data = data.trim_end_matches('=').replace('-', "+").replace('_', "/");
    let bytes = STANDARD_NO_PAD.decode(data).ok()?;
    let set = protobufs::ChannelSet::decode(bytes.as_slice()).ok()?;
    (!set.settings.is_empty()).then_some(set)
}

/// The link as a QR code (SVG), for a phone to scan.
pub fn qr_svg(url: &str) -> Option<String> {
    let code = qrcode::QrCode::new(url.as_bytes()).ok()?;
    Some(code.render::<qrcode::render::svg::Color>().min_dimensions(200, 200).quiet_zone(true).build())
}

/// What joining a link would do, shown before it's done.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPreview {
    /// The channels it adds (ones the radio already has are left out).
    pub channels: Vec<String>,
    /// Ones the radio already has.
    pub known: Vec<String>,
    /// The link's preset and region when they differ from the radio's: the radio only hears
    /// these channels with the same ones.
    pub preset: Option<String>,
    pub region: Option<String>,
    /// Not enough free channel slots (a radio has 8).
    pub full: bool,
}

/// Where the link's channels would go: free secondary slots, skipping ones already there.
pub fn plan_join(have: &BTreeMap<u32, protobufs::ChannelSettings>, set: &protobufs::ChannelSet) -> (Vec<(u32, protobufs::ChannelSettings)>, Vec<String>, bool) {
    let mut free = (1..8).filter(|i| !have.contains_key(i));
    let (mut add, mut known, mut full) = (vec![], vec![], false);
    for s in &set.settings {
        if have.values().any(|h| h.name == s.name && h.psk == s.psk) {
            known.push(s.name.clone());
            continue;
        }
        match free.next() {
            Some(i) => add.push((i, s.clone())),
            None => full = true,
        }
    }
    (add, known, full)
}

pub fn preview(have: &BTreeMap<u32, protobufs::ChannelSettings>, lora: Option<&protobufs::config::LoRaConfig>, set: &protobufs::ChannelSet) -> LinkPreview {
    let (add, known, full) = plan_join(have, set);
    let theirs = set.lora_config.as_ref();
    let differs = |f: fn(&protobufs::config::LoRaConfig) -> i32| match (theirs, lora) {
        (Some(t), Some(o)) => f(t) != f(o),
        (Some(_), None) => true,
        _ => false,
    };
    let preset = (differs(|l| if l.use_preset { l.modem_preset } else { -1 }))
        .then(|| theirs.and_then(|t| ModemPreset::try_from(t.modem_preset).ok()).map(|p| p.as_str_name().to_owned()))
        .flatten();
    let region = (differs(|l| l.region) && theirs.is_some_and(|t| t.region != 0))
        .then(|| theirs.and_then(|t| RegionCode::try_from(t.region).ok()).map(|r| r.as_str_name().to_owned()))
        .flatten();
    LinkPreview { channels: add.into_iter().map(|(_, s)| s.name).collect(), known, preset, region, full }
}

/// A channel slot to send to the radio.
pub fn channel(index: u32, settings: Option<protobufs::ChannelSettings>) -> protobufs::Channel {
    let role = match (&settings, index) {
        (None, _) => Role::Disabled,
        (Some(_), 0) => Role::Primary,
        (Some(_), _) => Role::Secondary,
    };
    protobufs::Channel { index: index as i32, settings: Some(settings.unwrap_or_default()), role: role as i32 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ch(name: &str, psk: &[u8]) -> protobufs::ChannelSettings {
        protobufs::ChannelSettings { name: name.into(), psk: psk.to_vec(), ..Default::default() }
    }

    #[test]
    fn a_link_goes_there_and_back() {
        let lora = protobufs::config::LoRaConfig { use_preset: true, modem_preset: ModemPreset::MediumFast as i32, region: RegionCode::Eu868 as i32, ..Default::default() };
        let url = link(&[ch("Team", &[9; 32])], Some(&lora), true);
        assert!(url.starts_with("https://meshtastic.org/e/?add=true#"));
        let set = parse_link(&url).unwrap();
        assert_eq!(set.settings[0].name, "Team");
        assert_eq!(set.settings[0].psk, vec![9; 32]);
        assert_eq!(set.lora_config.unwrap().modem_preset, ModemPreset::MediumFast as i32);
        // Padded and not URL-safe, as some apps write it.
        let data = STANDARD_NO_PAD.encode(protobufs::ChannelSet { settings: vec![ch("X", &[1])], lora_config: None }.encode_to_vec());
        assert_eq!(parse_link(&format!("https://meshtastic.org/e/#{data}==")).unwrap().settings[0].name, "X");
        assert!(parse_link("https://example.org/e/#abc").is_none());
        assert!(qr_svg(&url).unwrap().contains("<svg"));
    }

    #[test]
    fn joining_fills_free_slots_and_skips_known_channels() {
        let have: BTreeMap<u32, _> = [(0, ch("", &[1])), (1, ch("Team", &[9; 32]))].into();
        let set = protobufs::ChannelSet { settings: vec![ch("Team", &[9; 32]), ch("Hike", &[7; 32])], lora_config: None };
        let (add, known, full) = plan_join(&have, &set);
        assert_eq!(add.iter().map(|(i, s)| (*i, s.name.as_str())).collect::<Vec<_>>(), vec![(2, "Hike")]);
        assert_eq!(known, vec!["Team"]);
        assert!(!full);
        let mine = protobufs::config::LoRaConfig { use_preset: true, modem_preset: ModemPreset::LongFast as i32, region: RegionCode::Eu868 as i32, ..Default::default() };
        let theirs = protobufs::ChannelSet { lora_config: Some(protobufs::config::LoRaConfig { modem_preset: ModemPreset::MediumFast as i32, ..mine.clone() }), ..set };
        let p = preview(&have, Some(&mine), &theirs);
        assert_eq!(p.preset.as_deref(), Some("MEDIUM_FAST"));
        assert_eq!(p.region, None);
    }

    #[test]
    fn region_preset_and_hops_change_together() {
        let lora = changed_lora(None, "EU_868", "MEDIUM_FAST", 4).unwrap();
        assert_eq!((lora.region, lora.modem_preset, lora.hop_limit, lora.use_preset), (RegionCode::Eu868 as i32, ModemPreset::MediumFast as i32, 4, true));
        assert!(changed_lora(None, "UNSET", "LONG_FAST", 3).is_err());
        assert!(changed_lora(None, "EU_868", "LONG_FAST", 9).is_err());
        assert!(regions().contains(&"EU_868".to_owned()));
        assert!(presets().contains(&"LONG_FAST".to_owned()) && !presets().contains(&"VERY_LONG_SLOW".to_owned()));
        assert_eq!(key_kind(&[]), KeyKind::None);
        assert_eq!(key_kind(&[1]), KeyKind::Default);
        assert_eq!(key_kind(&new_key()), KeyKind::Private);
    }
}
