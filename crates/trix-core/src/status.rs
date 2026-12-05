//! Status messages ("🌴 On holiday"): one line of text in the core and the UI, split into an emoji
//! and text for the servers that keep them apart (Talk, Mattermost, Zulip), and remembered per
//! account so a status is only sent when it changes (presence changes far more often).

use std::sync::Mutex;

/// "🌴 On holiday" → (Some("🌴"), "On holiday"); "On holiday" → (None, "On holiday").
pub fn split(status: &str) -> (Option<String>, String) {
    let status = status.trim();
    let first = status.split_whitespace().next().unwrap_or_default();
    let is_emoji = !first.is_empty() && first.chars().all(|c| !c.is_alphanumeric() && !c.is_ascii() || c == '\u{200d}' || c == '\u{fe0f}') && !first.is_ascii();
    if is_emoji {
        (Some(first.to_owned()), status[first.len()..].trim().to_owned())
    } else {
        (None, status.to_owned())
    }
}

/// An emoji and text as one line again.
pub fn join(emoji: Option<&str>, text: &str) -> Option<String> {
    let line = format!("{} {}", emoji.unwrap_or_default(), text.trim()).trim().to_owned();
    (!line.is_empty()).then_some(line)
}

/// The status last sent from here, so presence changes don't send it again, and a status set
/// elsewhere (the web, a phone) is left alone until one is set here.
#[derive(Default)]
pub struct Sent(Mutex<Option<String>>);

impl Sent {
    /// Whether `status` should go to the server now: it's new, or clears one sent from here, or
    /// it's empty text (cleared on purpose: also one set elsewhere).
    pub fn changed(&self, status: Option<&str>) -> bool {
        let mut sent = self.0.lock().unwrap();
        if status.is_some_and(|s| s.trim().is_empty()) {
            *sent = None;
            return true;
        }
        if sent.as_deref() == status {
            return false;
        }
        *sent = status.map(ToOwned::to_owned);
        true
    }

    /// Sending failed: try again next time.
    pub fn forget(&self) {
        *self.0.lock().unwrap() = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_off_a_leading_emoji() {
        assert_eq!(split("🌴 On holiday"), (Some("🌴".into()), "On holiday".into()));
        assert_eq!(split("👩‍💻 Coding"), (Some("👩‍💻".into()), "Coding".into()));
        assert_eq!(split("On holiday 🌴"), (None, "On holiday 🌴".into()));
        assert_eq!(split("🏠"), (Some("🏠".into()), String::new()));
        assert_eq!(split("Café closed"), (None, "Café closed".into()));
        assert_eq!(join(Some("🌴"), "On holiday").as_deref(), Some("🌴 On holiday"));
        assert_eq!(join(None, " "), None);
    }

    #[test]
    fn sends_only_changes() {
        let sent = Sent::default();
        assert!(!sent.changed(None), "nothing set here: a status from elsewhere stays");
        assert!(sent.changed(Some("🌴 Away")));
        assert!(!sent.changed(Some("🌴 Away")));
        assert!(sent.changed(None));
        assert!(sent.changed(Some("  ")), "cleared on purpose");
        assert!(!sent.changed(None));
    }
}
