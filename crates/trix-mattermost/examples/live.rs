//! Signs in to a real Mattermost server and prints what comes in for a while, then sends a
//! message: a quick check against a test server.
//!
//! MM_SERVER=http://localhost:8065 MM_LOGIN=tester MM_PASSWORD=… cargo run -p trix-mattermost --example live

use std::time::Duration;

use futures::StreamExt;
use trix_core::*;

#[tokio::main]
async fn main() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let (adapter, _) = trix_mattermost::login_password(&var("MM_SERVER"), &var("MM_LOGIN"), &var("MM_PASSWORD"), None).await.expect("sign in");
    println!("signed in: {:?}", adapter.account());
    let mut events = adapter.start().await.expect("start");
    let mut channel = None;
    let wait = std::env::var("MM_WAIT").ok().and_then(|w| w.parse().ok()).unwrap_or(8);
    let deadline = tokio::time::sleep(Duration::from_secs(wait));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            e = events.next() => match e {
                Some(AdapterEvent::ConversationUpserted(c)) => {
                    println!("conversation {} {:?} {:?}", c.name, c.kind, c.team_id);
                    if c.name == "Town Square" { channel = Some(c.id.clone()); }
                }
                Some(AdapterEvent::TeamUpserted(t)) => println!("team {} ({} channels)", t.name, t.children.len()),
                Some(AdapterEvent::Message(m)) => println!("message in {}: {}: {}", m.conversation.remote, m.sender_name, m.body.plain_text()),
                Some(other) => println!("{:?}", std::mem::discriminant(&other)),
                None => break,
            },
            _ = &mut deadline => break,
        }
    }
    if let Some(channel) = channel {
        let id = adapter.send(&channel, Outgoing { text: "sent by Trixcomm's live check :white_check_mark:".into(), ..Default::default() }).await.expect("send");
        println!("sent {id:?}");
        let echo = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(e) = events.next().await {
                if let AdapterEvent::Message(m) = e { return Some(m.body.plain_text()); }
            }
            None
        }).await;
        println!("shown at once: {echo:?}");
    }
    adapter.stop().await.unwrap();
}
