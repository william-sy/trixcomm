//! Print every event the phone sends (Ctrl+C to stop).

fn main() -> yealink_mp45::Result<()> {
    let phone = yealink_mp45::Mp45::new()?;
    for ev in phone.listen()? {
        println!("{ev:?}");
    }
    Ok(())
}
