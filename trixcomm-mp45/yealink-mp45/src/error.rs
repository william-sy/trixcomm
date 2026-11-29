use thiserror::Error;

/// Errors returned by this crate.
#[derive(Debug, Error)]
pub enum Error {
    #[error("HID error: {0}")]
    Hid(#[from] hidapi::HidError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("MP45 HID collection with usage page {0:#06X} not found (is the phone plugged in?)")]
    CollectionNotFound(u16),

    #[error("call UI collection (usage page 0xFF99 accepting report 0x13) not found")]
    CallUiNotFound,

    #[error("SetOutputReport failed (Windows error {0})")]
    SetOutputReport(u32),

    #[error("no reply to RC8 command {0:#04X}")]
    Timeout(u8),

    #[error("text {0:?} not found in language file")]
    TextNotFound(String),

    #[error("boot hook verification failed:\n{0}")]
    HookVerification(String),

    #[error("invalid input: {0}")]
    InvalidInput(String),
}

pub type Result<T> = std::result::Result<T, Error>;
