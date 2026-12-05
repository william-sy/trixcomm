//! Mattermost's live events over its WebSocket: new, edited and deleted posts, reactions,
//! typing, channels read elsewhere, status changes, and channel list changes.

use std::sync::Arc;

use serde_json::Value;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};
use trix_core::adapter::{AdapterError, Result};

use crate::api::Api;

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Connects with the session's token (in the handshake, and as the first message for servers
/// that only read it there).
pub async fn connect(api: &Api) -> Result<Socket> {
    use futures::SinkExt;
    use rustls_platform_verifier::BuilderVerifierExt;
    let net = |e: &dyn std::fmt::Display| AdapterError::Network(format!("live connection: {e}"));
    let mut request = api.websocket_url().into_client_request().map_err(|e| net(&e))?;
    request.headers_mut().insert("Authorization", format!("Bearer {}", api.token).parse().map_err(|_| net(&"bad token"))?);
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| net(&e))?
        .with_platform_verifier()
        .map_err(|e| net(&e))?
        .with_no_client_auth();
    let (mut socket, _) = tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(Connector::Rustls(Arc::new(config)))).await.map_err(|e| net(&e))?;
    let challenge = serde_json::json!({ "seq": 1, "action": "authentication_challenge", "data": { "token": api.token } });
    socket.send(challenge.to_string().into()).await.map_err(|e| net(&e))?;
    Ok(socket)
}

/// "We're typing" for a channel (or a thread in it).
pub fn typing(seq: u64, channel: &str, parent: Option<&str>) -> String {
    serde_json::json!({ "seq": seq, "action": "user_typing", "data": { "channel_id": channel, "parent_id": parent.unwrap_or_default() } }).to_string()
}

/// What happened, as far as Trixcomm cares.
#[derive(Debug, Clone, PartialEq)]
pub enum Live {
    Posted(Value),
    Edited(Value),
    Deleted(Value),
    ReactionAdded { channel: String, reaction: Value },
    ReactionRemoved { channel: String, reaction: Value },
    Typing { channel: String, user: String },
    /// We read a channel up to `at` (milliseconds) on another device.
    Viewed { channel: String, at: u64 },
    Status { user: String, status: String },
    /// We were added to (or a channel or team was made or changed): list the channels again.
    ChannelsChanged,
    /// We left or were removed from a channel.
    Removed { channel: String },
    UserUpdated(Value),
}

/// A post or reaction comes as JSON inside a string.
fn inner(v: &Value) -> Option<Value> {
    serde_json::from_str(v.as_str()?).ok()
}

/// One message from the socket; `now` for a channel viewed without a time.
pub fn parse(text: &str, me: &str, now: u64) -> Vec<Live> {
    let Ok(e) = serde_json::from_str::<Value>(text) else { return vec![] };
    let data = &e["data"];
    let channel = || data["channel_id"].as_str().or(e["broadcast"]["channel_id"].as_str()).unwrap_or_default().to_owned();
    match e["event"].as_str().unwrap_or_default() {
        "posted" => inner(&data["post"]).map(Live::Posted).into_iter().collect(),
        "post_edited" => inner(&data["post"]).map(Live::Edited).into_iter().collect(),
        "post_deleted" => inner(&data["post"]).map(Live::Deleted).into_iter().collect(),
        "reaction_added" => inner(&data["reaction"]).map(|reaction| Live::ReactionAdded { channel: channel(), reaction }).into_iter().collect(),
        "reaction_removed" => inner(&data["reaction"]).map(|reaction| Live::ReactionRemoved { channel: channel(), reaction }).into_iter().collect(),
        "typing" => match data["user_id"].as_str() {
            Some(user) if user != me => vec![Live::Typing { channel: channel(), user: user.to_owned() }],
            _ => vec![],
        },
        "channel_viewed" => vec![Live::Viewed { channel: channel(), at: now }],
        "multiple_channels_viewed" => data["channel_times"].as_object().into_iter().flatten().map(|(c, at)| Live::Viewed { channel: c.clone(), at: at.as_u64().unwrap_or(now) }).collect(),
        "status_change" => match (data["user_id"].as_str(), data["status"].as_str()) {
            (Some(user), Some(status)) => vec![Live::Status { user: user.to_owned(), status: status.to_owned() }],
            _ => vec![],
        },
        "user_removed" => {
            let removed = data["user_id"].as_str().or(e["broadcast"]["user_id"].as_str());
            if removed == Some(me) && !channel().is_empty() { vec![Live::Removed { channel: channel() }] } else { vec![] }
        }
        "channel_deleted" => vec![Live::Removed { channel: channel() }],
        "user_updated" => vec![Live::UserUpdated(data["user"].clone())],
        "channel_created" | "channel_updated" | "channel_converted" | "channel_restored" | "user_added" | "direct_added" | "group_added" | "added_to_team" | "leave_team" | "update_team" => {
            // Someone else added to a channel we're in doesn't change our list.
            if e["event"] == "user_added" && data["user_id"].as_str() != Some(me) {
                vec![]
            } else {
                vec![Live::ChannelsChanged]
            }
        }
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_live_events() {
        let post = json!({ "id": "p1", "message": "hi" });
        let posted = json!({ "event": "posted", "data": { "post": post.to_string(), "channel_type": "O" }, "broadcast": { "channel_id": "c1" }, "seq": 3 });
        assert_eq!(parse(&posted.to_string(), "me", 0), vec![Live::Posted(post)]);
        let typing = json!({ "event": "typing", "data": { "user_id": "anna", "parent_id": "" }, "broadcast": { "channel_id": "c1" } });
        assert_eq!(parse(&typing.to_string(), "me", 0), vec![Live::Typing { channel: "c1".into(), user: "anna".into() }]);
        let viewed = json!({ "event": "multiple_channels_viewed", "data": { "channel_times": { "c1": 42 } } });
        assert_eq!(parse(&viewed.to_string(), "me", 0), vec![Live::Viewed { channel: "c1".into(), at: 42 }]);
        let removed = json!({ "event": "user_removed", "data": { "channel_id": "c2", "remover_id": "x" }, "broadcast": { "user_id": "me" } });
        assert_eq!(parse(&removed.to_string(), "me", 0), vec![Live::Removed { channel: "c2".into() }]);
        let other_added = json!({ "event": "user_added", "data": { "user_id": "bob" }, "broadcast": { "channel_id": "c1" } });
        assert!(parse(&other_added.to_string(), "me", 0).is_empty());
        assert!(parse("not json", "me", 0).is_empty());
    }
}
