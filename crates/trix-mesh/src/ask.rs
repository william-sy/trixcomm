//! Asking another node something, and administering one from here. A traceroute, its position or
//! its battery, each a packet that asks for an answer. Remote admin (firmware 2.5+) works only on
//! a node that lists our radio's public key as an admin key. Its messages are encrypted for that
//! node alone, and each change carries the session key from the node's last answer, which expires
//! after a few minutes. Packets are built and answers read here; the connection's task matches
//! them up by packet id.

use meshtastic::protobufs::{self, admin_message, mesh_packet, telemetry, PortNum};
use meshtastic::Message as _;
use serde::Serialize;

use crate::state::{coords, node_id, Mesh};

/// What counts as the answer to a packet we sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Expect {
    /// A packet back from the node, naming ours (a traceroute, a position, an admin "get").
    Reply,
    /// The node's acknowledgement (an admin change).
    Ack,
}

/// A packet for `to`, asking for an answer; `pki`: encrypted for that node alone (admin).
pub fn packet(me: u32, to: u32, port: PortNum, payload: Vec<u8>, want_response: bool, pki: bool) -> protobufs::MeshPacket {
    protobufs::MeshPacket {
        from: me,
        to,
        id: meshtastic::utils::generate_rand_id(),
        want_ack: true,
        pki_encrypted: pki,
        payload_variant: Some(mesh_packet::PayloadVariant::Decoded(protobufs::Data { portnum: port as i32, payload, want_response, ..Default::default() })),
        ..Default::default()
    }
}

pub fn traceroute(me: u32, to: u32) -> protobufs::MeshPacket {
    packet(me, to, PortNum::TracerouteApp, protobufs::RouteDiscovery::default().encode_to_vec(), true, false)
}

/// Asks for a node's position, giving ours (as Meshtastic's apps do; it may be empty).
pub fn position(me: u32, to: u32, ours: Option<(f64, f64)>) -> protobufs::MeshPacket {
    let position = protobufs::Position {
        latitude_i: ours.map(|p| (p.0 * 1e7) as i32),
        longitude_i: ours.map(|p| (p.1 * 1e7) as i32),
        ..Default::default()
    };
    packet(me, to, PortNum::PositionApp, position.encode_to_vec(), true, false)
}

pub fn telemetry(me: u32, to: u32) -> protobufs::MeshPacket {
    let ask = protobufs::Telemetry { variant: Some(telemetry::Variant::DeviceMetrics(Default::default())), ..Default::default() };
    packet(me, to, PortNum::TelemetryApp, ask.encode_to_vec(), true, false)
}

/// An admin message; to our own radio it needs neither encryption nor a session key.
pub fn admin(me: u32, to: u32, variant: admin_message::PayloadVariant, passkey: Vec<u8>, want_response: bool) -> protobufs::MeshPacket {
    let message = protobufs::AdminMessage { payload_variant: Some(variant), session_passkey: passkey };
    packet(me, to, PortNum::AdminApp, message.encode_to_vec(), want_response, to != me)
}

/// A position as the radio keeps it.
pub fn fixed(lat: f64, lon: f64) -> protobufs::Position {
    protobufs::Position { latitude_i: Some((lat * 1e7).round() as i32), longitude_i: Some((lon * 1e7).round() as i32), time: (crate::now() / 1000) as u32, ..Default::default() }
}

/// Checks a latitude and longitude typed in.
pub fn valid(lat: f64, lon: f64) -> Result<(), String> {
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) || (lat == 0.0 && lon == 0.0) {
        return Err("that isn't a place: latitude is -90 to 90, longitude -180 to 180".into());
    }
    Ok(())
}

/// An answer to one of our packets: (the packet it answers, who sent it). Routing packets are
/// the acknowledgements, read elsewhere.
pub fn reply(packet: &protobufs::MeshPacket) -> Option<(u32, u32)> {
    let Some(mesh_packet::PayloadVariant::Decoded(data)) = &packet.payload_variant else { return None };
    (data.request_id != 0 && data.portnum != PortNum::RoutingApp as i32).then_some((data.request_id, packet.from))
}

fn data(packet: &protobufs::MeshPacket) -> Option<&protobufs::Data> {
    match &packet.payload_variant {
        Some(mesh_packet::PayloadVariant::Decoded(data)) => Some(data),
        _ => None,
    }
}

/// A node on a route, with how well the next one heard it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub id: String,
    pub name: String,
    /// Signal to noise where it was heard, in dB (None: not known).
    pub snr: Option<f32>,
}

/// The way there and back, both ends included.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub towards: Vec<Hop>,
    /// Empty when the answer didn't say (older firmware).
    pub back: Vec<Hop>,
}

/// A traceroute's answer: the nodes the request passed through, then those the answer did.
pub fn route(answer: &protobufs::MeshPacket, me: u32, mesh: &Mesh) -> Option<Route> {
    let found = protobufs::RouteDiscovery::decode(data(answer)?.payload.as_slice()).ok()?;
    let target = answer.from;
    // SNR comes in quarter dB; -128 means unknown. The first hop's value is how the first node
    // heard us, and so on: one per node after the start.
    let snr = |list: &[i32], i: usize| list.get(i).filter(|v| **v != -128).map(|v| *v as f32 / 4.0);
    let hop = |num: u32, snr: Option<f32>| Hop { id: node_id(num), name: mesh.name_of(num), snr };
    let mut towards = vec![hop(me, None)];
    for (i, n) in found.route.iter().chain(std::iter::once(&target)).enumerate() {
        towards.push(hop(*n, snr(&found.snr_towards, i)));
    }
    let mut back = vec![];
    if !found.snr_back.is_empty() {
        back.push(hop(target, None));
        for (i, n) in found.route_back.iter().chain(std::iter::once(&me)).enumerate() {
            back.push(hop(*n, snr(&found.snr_back, i)));
        }
    }
    Some(Route { towards, back })
}

/// A position answer, in degrees.
pub fn position_of(answer: &protobufs::MeshPacket) -> Option<(f64, f64)> {
    coords(&protobufs::Position::decode(data(answer)?.payload.as_slice()).ok()?)
}

/// What a node said about its battery and air time.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Telemetry {
    pub battery: Option<u32>,
    pub voltage: Option<f32>,
    /// How busy the channel is, and how much of the air this node uses (percent).
    pub channel_utilization: Option<f32>,
    pub air_util_tx: Option<f32>,
    pub uptime_seconds: Option<u32>,
}

pub fn telemetry_of(answer: &protobufs::MeshPacket) -> Option<Telemetry> {
    match protobufs::Telemetry::decode(data(answer)?.payload.as_slice()).ok()?.variant? {
        telemetry::Variant::DeviceMetrics(m) => Some(Telemetry { battery: m.battery_level, voltage: m.voltage, channel_utilization: m.channel_utilization, air_util_tx: m.air_util_tx, uptime_seconds: m.uptime_seconds }),
        _ => None,
    }
}

/// An admin answer: what it carries, and the session key for the next change.
pub fn admin_of(answer: &protobufs::MeshPacket) -> Option<protobufs::AdminMessage> {
    let data = data(answer)?;
    (data.portnum == PortNum::AdminApp as i32).then(|| protobufs::AdminMessage::decode(data.payload.as_slice()).ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use trix_core::AccountId;

    const ME: u32 = 1;
    const RELAY: u32 = 2;
    const ANNA: u32 = 3;

    fn answer(from: u32, request: u32, port: PortNum, payload: Vec<u8>) -> protobufs::MeshPacket {
        protobufs::MeshPacket { from, to: ME, payload_variant: Some(mesh_packet::PayloadVariant::Decoded(protobufs::Data { portnum: port as i32, payload, request_id: request, ..Default::default() })), ..Default::default() }
    }

    #[test]
    fn a_traceroute_answer_is_the_way_there_and_back() {
        let found = protobufs::RouteDiscovery { route: vec![RELAY], snr_towards: vec![40, -128], route_back: vec![RELAY], snr_back: vec![20, 8] };
        let p = answer(ANNA, 9, PortNum::TracerouteApp, found.encode_to_vec());
        assert_eq!(reply(&p), Some((9, ANNA)));
        let mesh = Mesh::new(AccountId("a".into()), ME);
        let r = route(&p, ME, &mesh).unwrap();
        let ids: Vec<&str> = r.towards.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, ["!00000001", "!00000002", "!00000003"]);
        assert_eq!(r.towards[1].snr, Some(10.0));
        assert_eq!(r.towards[2].snr, None);
        assert_eq!(r.back.len(), 3);
        assert_eq!(r.back[2].snr, Some(2.0));
    }

    #[test]
    fn telemetry_and_positions_are_read() {
        let t = protobufs::Telemetry { variant: Some(telemetry::Variant::DeviceMetrics(protobufs::DeviceMetrics { battery_level: Some(80), voltage: Some(4.0), ..Default::default() })), ..Default::default() };
        assert_eq!(telemetry_of(&answer(ANNA, 1, PortNum::TelemetryApp, t.encode_to_vec())).unwrap().battery, Some(80));
        let pos = fixed(52.37, 4.89);
        let (lat, lon) = position_of(&answer(ANNA, 1, PortNum::PositionApp, pos.encode_to_vec())).unwrap();
        assert!((lat - 52.37).abs() < 1e-6 && (lon - 4.89).abs() < 1e-6);
        assert!(valid(52.37, 4.89).is_ok());
        assert!(valid(95.0, 4.89).is_err());
        assert!(valid(0.0, 0.0).is_err());
    }

    #[test]
    fn admin_goes_encrypted_to_other_nodes_only() {
        let remote = admin(ME, ANNA, admin_message::PayloadVariant::GetOwnerRequest(true), vec![1, 2], true);
        assert!(remote.pki_encrypted && remote.want_ack);
        let local = admin(ME, ME, admin_message::PayloadVariant::RemoveFixedPosition(true), vec![], false);
        assert!(!local.pki_encrypted);
        let reply_msg = protobufs::AdminMessage { payload_variant: Some(admin_message::PayloadVariant::GetOwnerResponse(protobufs::User { long_name: "Anna".into(), ..Default::default() })), session_passkey: vec![7] };
        let back = admin_of(&answer(ANNA, 5, PortNum::AdminApp, reply_msg.encode_to_vec())).unwrap();
        assert_eq!(back.session_passkey, vec![7]);
    }
}
