//! Tries the later additions against a real server: custom emoji, Browse and join, a new
//! channel, the threads list, the search crawl, mentions, a server slash command.
//!
//! MM_SERVER=… MM_LOGIN=… MM_PASSWORD=… cargo run -p trix-mattermost --example gaps

use std::time::Duration;

use futures::StreamExt;
use trix_core::*;

#[tokio::main]
async fn main() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let (a, _) = trix_mattermost::login_password(&var("MM_SERVER"), &var("MM_LOGIN"), &var("MM_PASSWORD"), None).await.expect("sign in");
    let mut events = a.start().await.expect("start");
    let (mut town, mut team, mut anna) = (None, None, None);
    let _ = tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(e) = events.next().await {
            match e {
                AdapterEvent::ConversationUpserted(c) if c.name == "Town Square" => town = Some(c.id.clone()),
                AdapterEvent::TeamUpserted(t) => team = Some(t.id.remote.clone()),
                AdapterEvent::Message(m) if m.sender_name.starts_with("Anna") => anna = Some(m.sender.clone()),
                _ => {}
            }
        }
    })
    .await;
    let (town, team, anna) = (town.expect("town square"), team.expect("a team"), anna.expect("a message from anna"));
    let check = |what: &str, ok: bool, detail: String| println!("{} {what}: {detail}", if ok { "ok  " } else { "FAIL" });

    let packs = a.image_packs(None).await.unwrap_or_default();
    let parrot = packs.iter().flat_map(|p| &p.images).find(|i| i.shortcode == "trixparrot").cloned();
    check("custom emoji listed", parrot.is_some(), format!("{:?}", parrot.as_ref().map(|p| &p.url)));
    if let Some(p) = &parrot {
        let bytes = a.fetch_media(&p.url, None).await.unwrap_or_default();
        check("custom emoji picture", bytes.starts_with(b"\x89PNG"), format!("{} bytes", bytes.len()));
    }
    let rooms = a.space_rooms(&team).await.unwrap_or_default();
    let design = rooms.iter().find(|r| r.name == "Design").cloned();
    check("browse lists a channel to join", design.as_ref().is_some_and(|d| d.joined.is_none()), format!("{} channels", rooms.len()));
    if let Some(d) = design {
        let joined = a.join_room(&d.id, None).await;
        check("join a channel", joined.as_ref().is_ok_and(|o| o.open.is_some()), format!("{joined:?}"));
    }
    let made = a.create_room(&NewRoom { name: "Trixcomm check".into(), public: true, team: Some(team.clone()), ..Default::default() }).await;
    check("new channel", made.as_ref().is_ok_and(|o| o.open.is_some()), format!("{:?}", made.as_ref().map(|o| &o.open)));
    let threads = a.threads(&town, false).await;
    check("threads list", threads.is_ok(), format!("{:?}", threads.as_ref().map(|t| t.len())));
    let page = a.crawl(&town, None, 50).await;
    check("search crawl", page.as_ref().is_ok_and(|p| p.as_ref().is_some_and(|p| !p.events.is_empty())), format!("{:?}", page.as_ref().map(|p| p.as_ref().map(|p| p.events.len()))));
    let id = a.send(&town, Outgoing { text: format!("hi [Anna Test](https://matrix.to/#/{anna}) :trixparrot:"), ..Default::default() }).await.expect("send");
    let echo = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(e) = events.next().await {
            if let AdapterEvent::Message(m) = e { if m.id == id { return m.body.plain_text(); } }
        }
        String::new()
    }).await.unwrap_or_default();
    check("mention as @username", echo.contains("@anna"), echo.clone());
    let reacted = a.react(&town, &id, ":trixparrot:").await;
    check("custom emoji reaction", reacted.is_ok(), format!("{reacted:?}"));
    let shrug = a.command(&town, "shrug", "sure").await;
    check("server slash command", shrug.is_ok(), format!("{shrug:?}"));
    a.stop().await.unwrap();
}
