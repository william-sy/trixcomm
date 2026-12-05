//! Tries the later additions against a real server: custom emoji, maths, polls and todo lists,
//! Browse (all topics) and join, the search crawl, mentions.
//!
//! ZULIP_SERVER=… ZULIP_LOGIN=… ZULIP_PASSWORD=… cargo run -p trix-zulip --example gaps

use std::time::Duration;

use futures::StreamExt;
use trix_core::*;

#[tokio::main]
async fn main() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let (a, _) = trix_zulip::login_password(&var("ZULIP_SERVER"), &var("ZULIP_LOGIN"), &var("ZULIP_PASSWORD")).await.expect("sign in");
    let mut events = a.start().await.expect("start");
    let mut messages = vec![];
    let mut team = None;
    let _ = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(e) = events.next().await {
            match e {
                AdapterEvent::Message(m) => messages.push(m),
                AdapterEvent::TeamUpserted(t) if t.name == "general" => team = Some(t),
                _ => {}
            }
        }
    })
    .await;
    let check = |what: &str, ok: bool, detail: String| println!("{} {what}: {detail}", if ok { "ok  " } else { "FAIL" });
    let team = team.expect("the general channel");
    check("recent topics shown", !team.children.is_empty(), format!("{} topics", team.children.len()));

    let packs = a.image_packs(None).await.unwrap_or_default();
    let parrot = packs.iter().flat_map(|p| &p.images).find(|i| i.shortcode == "trixparrot").cloned();
    check("custom emoji listed", parrot.is_some(), format!("{:?}", parrot.as_ref().map(|p| &p.url)));
    if let Some(p) = &parrot {
        let bytes = a.fetch_media(&p.url, None).await.unwrap_or_default();
        check("custom emoji picture", bytes.starts_with(b"\x89PNG"), format!("{} bytes", bytes.len()));
    }
    let maths = messages.iter().find(|m| m.conversation.remote.ends_with("/maths"));
    let html = maths.and_then(|m| if let MessageBody::Text { html, .. } = &m.body { html.clone() } else { None }).unwrap_or_default();
    check("maths as data-mx-maths", html.matches("data-mx-maths").count() == 2, html.chars().take(160).collect());
    let poll = messages.iter().find(|m| matches!(m.body, MessageBody::Poll { .. }));
    check("poll shown as a poll", poll.is_some(), format!("{:?}", poll.map(|p| &p.body)));
    if let Some(p) = poll {
        let MessageBody::Poll { id, .. } = &p.body else { unreachable!() };
        let view = a.poll(&p.conversation, id).await;
        check("poll results", view.as_ref().is_ok_and(|v| v.answers.len() == 3), format!("{:?}", view.as_ref().map(|v| (&v.question, v.answers.len()))));
        let voted = a.vote(&p.conversation, id, &["canned,1".into()]).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        let after = a.poll(&p.conversation, id).await;
        check("vote", voted.is_ok() && after.as_ref().is_ok_and(|v| v.mine == ["canned,1"]), format!("{:?} {:?}", voted, after.map(|v| v.mine)));
        let made = a.create_poll(&p.conversation, "Coffee?", &["Yes".into(), "No".into()], 2, true).await;
        check("new poll", made.is_ok(), format!("{made:?}"));
    }
    let todo = messages.iter().find(|m| m.conversation.remote.ends_with("/release")).map(|m| m.body.plain_text()).unwrap_or_default();
    check("todo list as a checklist", todo.contains("- [ ] Build"), todo.replace('\n', " | "));
    let sid = team.id.remote.clone();
    let rooms = a.space_rooms(&sid).await.unwrap_or_default();
    let old = rooms.iter().find(|r| r.name == "old topic 0").cloned();
    check("browse: all topics", rooms.len() >= 12, format!("{} topics, old topic 0 joined: {:?}", rooms.len(), old.as_ref().map(|o| o.joined.is_some())));
    if let Some(o) = old {
        let joined = a.join_room(&o.id, None).await;
        check("join a topic", joined.as_ref().is_ok_and(|j| j.open.is_some()), format!("{:?}", joined.map(|j| j.open)));
    }
    let lunch = messages.iter().find(|m| m.conversation.remote.ends_with("/lunch")).expect("lunch topic");
    let page = a.crawl(&lunch.conversation, None, 50).await;
    check("search crawl", page.as_ref().is_ok_and(|p| p.as_ref().is_some_and(|p| !p.events.is_empty())), format!("{:?}", page.map(|p| p.map(|p| p.events.len()))));
    let anna = lunch.sender.clone();
    let id = a.send(&lunch.conversation, Outgoing { text: format!("ok [Anna Test](https://matrix.to/#/{anna}) :trixparrot:"), ..Default::default() }).await.expect("send");
    let mut reaction_id = None;
    let mut echo = String::new();
    let reacted = a.react(&lunch.conversation, &id, ":trixparrot:").await;
    let _ = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(e) = events.next().await {
            match e {
                AdapterEvent::Message(m) if m.id == id => echo = m.body.plain_text(),
                AdapterEvent::Reaction { target, id: rid, key, .. } if target == id => { reaction_id = Some((rid, key)); }
                _ => {}
            }
            if !echo.is_empty() && reaction_id.is_some() { break; }
        }
    }).await;
    check("mention as @**Name**", echo.contains("@Anna Test"), echo.clone());
    check("custom emoji reaction", reacted.is_ok() && reaction_id.as_ref().is_some_and(|(_, k)| k == ":trixparrot:"), format!("{reacted:?} {reaction_id:?}"));
    if let Some((rid, _)) = reaction_id {
        let taken = a.redact(&lunch.conversation, &rid).await;
        check("custom emoji reaction taken back", taken.is_ok(), format!("{taken:?}"));
    }
    a.stop().await.unwrap();
}
