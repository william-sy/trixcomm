//! Mattermost names its emoji ("+1", "smile", "white_check_mark"), as Slack does; reactions go by
//! name. Built-in emoji turn into the emoji themselves both ways; a server's own (custom) emoji
//! stay as ":name:".

use std::collections::HashMap;
use std::sync::OnceLock;

const TABLE: &str = include_str!("emoji.txt");

struct Tables {
    to_emoji: HashMap<&'static str, String>,
    to_name: HashMap<String, &'static str>,
}

fn tables() -> &'static Tables {
    static TABLES: OnceLock<Tables> = OnceLock::new();
    TABLES.get_or_init(|| {
        let mut to_emoji = HashMap::new();
        let mut to_name: HashMap<String, &'static str> = HashMap::new();
        for line in TABLE.lines().filter(|l| !l.starts_with('#')) {
            let Some((name, hex)) = line.split_once(' ') else { continue };
            let mut emoji: String = hex.split('-').filter_map(|h| u32::from_str_radix(h, 16).ok()).filter_map(char::from_u32).collect();
            // The "as emoji" mark only where the symbol would otherwise show as text (❤️, ✅).
            if let [base, '\u{fe0f}'] = emoji.chars().collect::<Vec<_>>()[..] {
                if base as u32 >= 0x1f000 {
                    emoji = base.to_string();
                }
            }
            // The first (alphabetical) name wins for sending, except the usual "+1".
            let bare = emoji.replace('\u{fe0f}', "");
            to_name.entry(bare).and_modify(|n| if name == "+1" { *n = name }).or_insert(name);
            to_emoji.insert(name, emoji);
        }
        Tables { to_emoji, to_name }
    })
}

/// The emoji for a name ("+1" → 👍); None for a custom emoji.
pub fn emoji(name: &str) -> Option<&'static str> {
    // Skin tones come as "+1_tone3" or "thumbsup::skin-tone-3": the plain emoji.
    let base = name.split("::").next().unwrap_or(name);
    let base = base.split_once("_tone").map(|(b, _)| b).unwrap_or(base);
    tables().to_emoji.get(base).map(String::as_str)
}

/// The name Mattermost knows an emoji by; None when it isn't a built-in one.
pub fn name(emoji: &str) -> Option<&'static str> {
    tables().to_name.get(&emoji.replace('\u{fe0f}', "")).copied()
}

/// A reaction as shown: the emoji, or ":name:" for a server's own.
pub fn shown(name: &str) -> String {
    emoji(name).map(ToOwned::to_owned).unwrap_or_else(|| format!(":{name}:"))
}

/// ":smile:" in text as 😄 (custom ones stay as typed).
pub fn replace_shortcodes(text: &str) -> String {
    if !text.contains(':') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(':') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find(':') {
            Some(end) if end > 0 && after[..end].chars().all(|c| c.is_ascii_alphanumeric() || "_+-".contains(c)) => {
                match emoji(&after[..end]) {
                    Some(e) => {
                        out.push_str(e);
                        rest = &after[end + 1..];
                    }
                    None => {
                        out.push(':');
                        rest = after;
                    }
                }
            }
            _ => {
                out.push(':');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_emoji() {
        assert_eq!(emoji("+1"), Some("👍"));
        assert_eq!(emoji("thumbsup"), Some("👍"));
        assert_eq!(emoji("+1_tone2"), Some("👍"));
        assert_eq!(name("👍"), Some("+1"));
        assert_eq!(name("❤️"), Some("heart"));
        assert_eq!(shown("partyparrot"), ":partyparrot:");
        assert_eq!(replace_shortcodes("done :white_check_mark: at 10:30 :partyparrot:"), "done ✅\u{fe0f} at 10:30 :partyparrot:");
    }
}
