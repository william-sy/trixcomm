//! Whether the mesh delivered a message. A message we send asks for an acknowledgement; the radio
//! answers with a routing packet about it: from the node it was for (a direct message), from our
//! own radio when it heard another node pass it on (a channel message, or a step on the way), or
//! an error (no route, nobody answered). Until then the message shows as still being sent.

use meshtastic::protobufs::{self, mesh_packet, routing, PortNum};
use meshtastic::Message as _;

use crate::state::Target;

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Delivered,
    Failed(&'static str),
}

/// A routing packet: (the packet it's about, who sent it, the error code; 0 is none).
pub fn routing(packet: &protobufs::MeshPacket) -> Option<(u32, u32, i32)> {
    let Some(mesh_packet::PayloadVariant::Decoded(data)) = &packet.payload_variant else { return None };
    if data.portnum != PortNum::RoutingApp as i32 || data.request_id == 0 {
        return None;
    }
    let code = match protobufs::Routing::decode(data.payload.as_slice()).ok()?.variant {
        Some(routing::Variant::ErrorReason(code)) => code,
        _ => 0, // a route request or reply: no error
    };
    Some((data.request_id, packet.from, code))
}

/// What a routing packet from `from` says about our message to `to`; None: keep waiting (only a
/// step on the way of a direct message).
pub fn outcome(to: Target, from: u32, code: i32) -> Option<Outcome> {
    let broadcast = matches!(to, Target::Channel(_));
    if code != 0 {
        return Some(Outcome::Failed(reason(code, broadcast)));
    }
    match to {
        Target::Channel(_) => Some(Outcome::Delivered),
        Target::Node(node) if from == node => Some(Outcome::Delivered),
        // Our radio heard it passed on: not yet at the node.
        Target::Node(_) => None,
    }
}

/// Why the mesh couldn't deliver a message (or a request, or an admin change), in words.
pub(crate) fn reason(code: i32, broadcast: bool) -> &'static str {
    use protobufs::routing::Error as E;
    match E::try_from(code) {
        Ok(E::MaxRetransmit) if broadcast => "no other node passed it on",
        Ok(E::NoRoute) => "no route to that node",
        Ok(E::GotNak) => "the node refused it",
        Ok(E::Timeout | E::MaxRetransmit | E::NoResponse) => "no answer from that node",
        Ok(E::NoChannel) => "that node doesn't have this channel",
        Ok(E::TooLarge) => "too long for the mesh",
        Ok(E::PkiFailed | E::PkiUnknownPubkey) => "couldn't encrypt it for that node (its key is unknown)",
        Ok(E::NotAuthorized | E::AdminPublicKeyUnauthorized) => "that node doesn't accept your radio as its admin (add your radio's key to its admin keys)",
        Ok(E::AdminBadSessionKey) => "the admin session ran out; try again",
        Ok(E::RateLimitExceeded) => "that node is asked too often; wait a minute",
        Ok(E::DutyCycleLimit) => "the radio may not send more right now (duty cycle limit)",
        _ => "the mesh couldn't deliver it",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: u32 = 1;
    const ANNA: u32 = 2;

    fn ack(from: u32, request: u32, code: i32) -> protobufs::MeshPacket {
        let payload = protobufs::Routing { variant: Some(routing::Variant::ErrorReason(code)) }.encode_to_vec();
        protobufs::MeshPacket {
            from,
            to: ME,
            payload_variant: Some(mesh_packet::PayloadVariant::Decoded(protobufs::Data { portnum: PortNum::RoutingApp as i32, payload, request_id: request, ..Default::default() })),
            ..Default::default()
        }
    }

    #[test]
    fn reads_a_routing_packet() {
        assert_eq!(routing(&ack(ANNA, 77, 0)), Some((77, ANNA, 0)));
        assert_eq!(routing(&ack(ME, 77, 5)), Some((77, ME, 5)));
        assert_eq!(routing(&protobufs::MeshPacket::default()), None);
    }

    #[test]
    fn direct_messages_wait_for_the_node() {
        // Our radio heard a neighbour pass it on: not there yet.
        assert_eq!(outcome(Target::Node(ANNA), ME, 0), None);
        assert_eq!(outcome(Target::Node(ANNA), ANNA, 0), Some(Outcome::Delivered));
        assert_eq!(outcome(Target::Node(ANNA), ME, protobufs::routing::Error::MaxRetransmit as i32), Some(Outcome::Failed("no answer from that node")));
    }

    #[test]
    fn channel_messages_count_once_passed_on() {
        assert_eq!(outcome(Target::Channel(0), ME, 0), Some(Outcome::Delivered));
        assert_eq!(outcome(Target::Channel(0), ME, protobufs::routing::Error::MaxRetransmit as i32), Some(Outcome::Failed("no other node passed it on")));
    }
}
