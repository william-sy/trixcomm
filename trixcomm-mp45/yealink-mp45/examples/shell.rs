//! Run a shell command on the phone as root and print the output.
//!
//!     cargo run --example shell -- "uname -a"

use std::time::Duration;

fn main() -> yealink_mp45::Result<()> {
    let cmd = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    if cmd.is_empty() {
        eprintln!("usage: shell <command>");
        std::process::exit(2);
    }
    let mgmt = yealink_mp45::Mp45::new()?.open_management()?;
    print!("{}", mgmt.run(&cmd, Duration::from_secs(1))?);
    Ok(())
}
