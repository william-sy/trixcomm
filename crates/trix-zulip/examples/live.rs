//! Signs in to a real Zulip server and prints what comes in for a while, then sends a message
//! and waits for it to come back over the event queue: a quick check against a test server.
//!
//! ZULIP_SERVER=http://127.0.0.1:8080 ZULIP_LOGIN=you@example.com ZULIP_PASSWORD=… cargo run -p trix-zulip --example live

use std::time::Duration;

use futures::StreamExt;
use trix_core::*;

#[tokio::main]
async fn main() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let (adapter, _) = trix_zulip::login_password(&var("ZULIP_SERVER"), &var("ZULIP_LOGIN"), &var("ZULIP_PASSWORD")).await.expect("sign in");
    println!("signed in: {:?}", adapter.account());
    let mut events = adapter.start().await.expect("start");
    let mut topic = None;
    let deadline = tokio::time::sleep(Duration::from_secs(10));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            e = events.next() => match e {
                Some(AdapterEvent::ConversationUpserted(c)) => {
                    println!("conversation {} {:?} team {:?}", c.name, c.kind, c.team_id);
                    if topic.is_none() && c.team_id.is_some() { topic = Some(c.id.clone()); }
                }
                Some(AdapterEvent::TeamUpserted(t)) => println!("team {} ({} topics)", t.name, t.children.len()),
                Some(AdapterEvent::Message(m)) => println!("message in {}: {}: {}", m.conversation.remote, m.sender_name, m.body.plain_text().chars().take(80).collect::<String>()),
                Some(AdapterEvent::ConnectionLost { reason }) => println!("connection lost: {reason}"),
                Some(other) => println!("{:?}", std::mem::discriminant(&other)),
                None => break,
            },
            _ = &mut deadline => break,
        }
    }
    if let Some(topic) = topic {
        let id = adapter.send(&topic, Outgoing { text: "sent by Trixcomm's live check :tada:".into(), ..Default::default() }).await.expect("send");
        println!("sent {id:?} to {}", topic.remote);
        let echo = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(e) = events.next().await {
                if let AdapterEvent::Message(m) = e { if m.id == id { return Some(m.body.plain_text()); } }
            }
            None
        }).await;
        println!("came back over the event queue: {echo:?}");
    }
    adapter.stop().await.unwrap();
}
