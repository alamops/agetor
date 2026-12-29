/// Error with the machine-readable code the core maps (`KeyHelperErrorCode`, src/bun/remote/key-helper-api.ts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperError {
    pub code: &'static str,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, HelperError>;

impl HelperError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

pub fn bad_args(message: impl Into<String>) -> HelperError {
    HelperError::new("bad-args", message)
}

pub fn store_error(message: impl Into<String>) -> HelperError {
    HelperError::new("keychain-unavailable", message)
}
