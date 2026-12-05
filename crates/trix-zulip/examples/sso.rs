//! Finishes a single sign-on the way the app does after its sign-in window caught the end:
//! the `zulip://login?…` address and the one-time pad it started with.
//!
//! ZULIP_SERVER=… ZULIP_CALLBACK='zulip://login?…' ZULIP_OTP=… cargo run -p trix-zulip --example sso

use trix_core::ProtocolAdapter;

#[tokio::main]
async fn main() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    match trix_zulip::login_sso(&var("ZULIP_SERVER"), &var("ZULIP_CALLBACK"), &var("ZULIP_OTP")).await {
        Ok((adapter, _)) => println!("ok   signed in through SSO as {} ({})", adapter.account().display_name, adapter.account().user_id),
        Err(e) => println!("FAIL {e}"),
    }
}
