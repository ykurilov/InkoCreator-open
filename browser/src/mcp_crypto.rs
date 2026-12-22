//! AES-256-GCM encryption at rest for MCP OAuth tokens and profile gateway tokens,
//! plus PKCE, OAuth state, and constant-time SHA-256 token verification helpers.

use std::fmt;

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

const VERSION_PREFIX: &str = "v1:";
const NONCE_LEN: usize = 12;
const TAG_MIN_LEN: usize = 16;

/// Errors returned by [`McpCrypto`] operations.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum McpCryptoError {
    #[error("ANTIDEBOT_ENCRYPTION_KEY is not configured")]
    NotConfigured,
    #[error("ANTIDEBOT_ENCRYPTION_KEY must be 64 hex chars or 32-byte base64")]
    InvalidKeyFormat,
    #[error("AES-256-GCM encryption failed")]
    EncryptionFailed,
    #[error("AES-256-GCM decryption failed")]
    DecryptionFailed,
    #[error("invalid encrypted payload format")]
    InvalidCiphertextFormat,
}

/// AES-256-GCM encryption engine backed by a 32-byte key from `ANTIDEBOT_ENCRYPTION_KEY`.
///
/// Key material is intentionally never printed in `Debug` or `Display`.
#[derive(Clone)]
pub struct McpCrypto {
    key: [u8; 32],
}

impl fmt::Debug for McpCrypto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpCrypto")
            .field("key", &"[REDACTED]")
            .finish()
    }
}

impl McpCrypto {
    /// Creates an [`McpCrypto`] instance from raw 32-byte key material.
    pub fn from_bytes(key: [u8; 32]) -> Self {
        Self { key }
    }

    /// Parses a 32-byte key from either 64 hexadecimal characters or base64 (standard or url-safe).
    pub fn from_key_str(raw: &str) -> Result<Self, McpCryptoError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(McpCryptoError::NotConfigured);
        }

        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            let mut key = [0u8; 32];
            for (i, slot) in key.iter_mut().enumerate() {
                let hi = hex_nibble(trimmed.as_bytes()[i * 2])
                    .ok_or(McpCryptoError::InvalidKeyFormat)?;
                let lo = hex_nibble(trimmed.as_bytes()[i * 2 + 1])
                    .ok_or(McpCryptoError::InvalidKeyFormat)?;
                *slot = (hi << 4) | lo;
            }
            return Ok(Self { key });
        }

        for decoded in [
            STANDARD.decode(trimmed),
            STANDARD_NO_PAD.decode(trimmed),
            URL_SAFE.decode(trimmed),
            URL_SAFE_NO_PAD.decode(trimmed),
        ] {
            if let Ok(bytes) = decoded {
                if bytes.len() == 32 {
                    let mut key = [0u8; 32];
                    key.copy_from_slice(&bytes);
                    return Ok(Self { key });
                }
            }
        }

        Err(McpCryptoError::InvalidKeyFormat)
    }

    /// Loads `ANTIDEBOT_ENCRYPTION_KEY` from the process environment.
    ///
    /// Returns `Ok(None)` when unset or empty so the server can still start and serve
    /// non-MCP routes while MCP routes return `503 mcp_encryption_not_configured`.
    pub fn from_env() -> Result<Option<Self>, McpCryptoError> {
        match std::env::var("ANTIDEBOT_ENCRYPTION_KEY") {
            Ok(raw) if !raw.trim().is_empty() => Self::from_key_str(&raw).map(Some),
            _ => Ok(None),
        }
    }

    /// Encrypts `plaintext` with a fresh random 96-bit nonce and returns
    /// `v1:<base64(nonce || ciphertext)>`.
    pub fn encrypt(&self, plaintext: &str) -> Result<String, McpCryptoError> {
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| McpCryptoError::EncryptionFailed)?;

        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|_| McpCryptoError::EncryptionFailed)?;

        let mut combined = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        combined.extend_from_slice(&nonce_bytes);
        combined.extend_from_slice(&ciphertext);

        Ok(format!("{VERSION_PREFIX}{}", STANDARD.encode(combined)))
    }

    /// Decrypts a `v1:<base64(nonce || ciphertext)>` payload back to UTF-8 plaintext.
    pub fn decrypt(&self, encoded: &str) -> Result<String, McpCryptoError> {
        let b64 = encoded
            .strip_prefix(VERSION_PREFIX)
            .ok_or(McpCryptoError::InvalidCiphertextFormat)?;

        let combined = STANDARD
            .decode(b64)
            .map_err(|_| McpCryptoError::InvalidCiphertextFormat)?;

        if combined.len() < NONCE_LEN + TAG_MIN_LEN {
            return Err(McpCryptoError::InvalidCiphertextFormat);
        }

        let (nonce_bytes, ciphertext) = combined.split_at(NONCE_LEN);
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| McpCryptoError::DecryptionFailed)?;

        let plaintext = cipher
            .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
            .map_err(|_| McpCryptoError::DecryptionFailed)?;

        String::from_utf8(plaintext).map_err(|_| McpCryptoError::DecryptionFailed)
    }
}

/// Computes lowercase hex SHA-256 digest of `input`.
pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex_encode_lower(&digest)
}

/// Constant-time string comparison using `subtle::ConstantTimeEq`.
pub fn ct_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

/// Generates a per-profile MCP gateway token in format `adb_mcp_<48 lowercase hex chars>`.
pub fn generate_gateway_token() -> String {
    let mut bytes = [0u8; 24];
    OsRng.fill_bytes(&mut bytes);
    format!("adb_mcp_{}", hex_encode_lower(&bytes))
}

/// Generates a 64-byte cryptographically random PKCE `code_verifier` (base64url no-pad, 86 chars).
pub fn generate_pkce_verifier() -> String {
    let mut bytes = [0u8; 64];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Computes RFC 7636 `S256` PKCE `code_challenge = BASE64URL(SHA256(code_verifier))`.
pub fn pkce_challenge_s256(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

/// Generates a 32-byte cryptographically random OAuth `state` parameter (base64url no-pad).
pub fn generate_oauth_state() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LUT[(b >> 4) as usize] as char);
        out.push(LUT[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_256_gcm_roundtrip_uses_unique_nonces_and_rejects_wrong_key() {
        let hex_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let crypto = McpCrypto::from_key_str(hex_key).expect("parse hex key");

        let c1 = crypto.encrypt("super-secret-oauth-token").expect("encrypt 1");
        let c2 = crypto.encrypt("super-secret-oauth-token").expect("encrypt 2");
        assert!(c1.starts_with("v1:"));
        assert!(c2.starts_with("v1:"));
        assert_ne!(c1, c2, "every encryption must use a fresh 96-bit nonce");

        assert_eq!(
            crypto.decrypt(&c1).expect("decrypt 1"),
            "super-secret-oauth-token"
        );
        assert_eq!(
            crypto.decrypt(&c2).expect("decrypt 2"),
            "super-secret-oauth-token"
        );

        let wrong_hex = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
        let other = McpCrypto::from_key_str(wrong_hex).expect("parse wrong key");
        assert_eq!(other.decrypt(&c1), Err(McpCryptoError::DecryptionFailed));

        // Base64 key format also accepted (32 bytes)
        let raw_bytes = [0x42u8; 32];
        let b64_key = STANDARD.encode(raw_bytes);
        let crypto_b64 = McpCrypto::from_key_str(&b64_key).expect("parse base64 key");
        let enc = crypto_b64.encrypt("hello").expect("encrypt b64");
        assert_eq!(crypto_b64.decrypt(&enc).expect("decrypt b64"), "hello");

        // Debug must never reveal key material
        let dbg = format!("{crypto:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("01234567"));

        // Invalid keys rejected
        assert_eq!(
            McpCrypto::from_key_str("too-short").unwrap_err(),
            McpCryptoError::InvalidKeyFormat
        );
    }

    #[test]
    fn gateway_token_and_pkce_helpers_have_expected_formats() {
        let token = generate_gateway_token();
        assert!(token.starts_with("adb_mcp_"));
        assert_eq!(token.len(), "adb_mcp_".len() + 48);
        assert!(token["adb_mcp_".len()..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit()));

        let verifier = generate_pkce_verifier();
        assert!(verifier.len() >= 43 && verifier.len() <= 128);
        let challenge = pkce_challenge_s256(&verifier);
        assert_eq!(challenge.len(), 43); // 32 bytes base64url without padding

        assert!(ct_eq_str(&sha256_hex(&token), &sha256_hex(&token)));
        assert!(!ct_eq_str(&sha256_hex(&token), &sha256_hex("other")));
    }
}
