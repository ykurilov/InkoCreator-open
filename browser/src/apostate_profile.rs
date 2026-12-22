//! Schema v3 `--apostate-profile` builder for Linux runs of `aliasmode-chromium 159`.
//!
//! Why this module exists:
//! In `aliasmode-chromium 159` (Apostate schema v3), composing `--fingerprint-platform=linux`
//! injects a hardcoded 9-family `fonts.enumeration_allowlist` (`Arial`, `Courier`, `Courier New`,
//! `DejaVu Sans`, `Helvetica`, `Liberation Sans`, `Noto Sans`, `Times`, `Times New Roman`), hiding
//! all other installed Ubuntu Desktop fonts from web pages. Pixelscan's `/s/api/co` check requires
//! a full Ubuntu Desktop font set for `Linux x86_64`, so the 9-font allowlist triggers
//! `osFontsStatus: false` -> `Fingerprint: Masking detected`.
//!
//! Per Apostate's official profile schema, omitting the `fonts` section from an authored
//! `--apostate-profile` leaves font enumeration native to the host while preserving the full
//! composed Linux GPU/WebGPU/GL limits, screen, locale, timezone, CPU, memory, audio, media,
//! speech, network, and deterministic per-seed `id` for `--fingerprint-noise`.

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::fingerprint::seeded_rng;
use crate::models::Profile;

const LINUX_TEMPLATE_JSON: &str = include_str!("apostate_linux_template.json");

const SALT_NETWORK: u32 = 0x517c_c1b7;

/// Builds a schema v3 Apostate JSON profile for a Linux persona without the restrictive 9-font
/// `fonts.enumeration_allowlist`, while populating per-profile `id`, `browser.user_agent`, `cpu`,
/// `memory`, `screen`, `locale`, and `network`.
pub fn build_linux_apostate_profile_json(
    profile: &Profile,
    effective_locale: &str,
    chromium_major: u32,
    clamped_cores: u32,
) -> Value {
    let mut doc: Value = serde_json::from_str(LINUX_TEMPLATE_JSON)
        .expect("embedded apostate_linux_template.json must be valid JSON");

    let root = doc
        .as_object_mut()
        .expect("embedded apostate_linux_template.json root must be a JSON object");

    // Ensure `fonts` is never present so Chromium enumerates all installed Ubuntu Desktop fonts.
    root.remove("fonts");

    // Deterministic profile ID keyed from seed (used by `--fingerprint-noise`).
    let mut hasher = Sha256::new();
    hasher.update(b"antidebot-linux-apostate-v3:");
    hasher.update(profile.fingerprint.seed.to_le_bytes());
    let digest = hasher.finalize();
    let mut id_hex = String::with_capacity(24);
    for byte in &digest[..12] {
        use std::fmt::Write as _;
        let _ = write!(&mut id_hex, "{byte:02x}");
    }
    root.insert("id".to_owned(), Value::String(format!("fp-{id_hex}")));

    // Keep browser UA aligned with the active Chromium major version.
    let major = if chromium_major == 0 {
        159
    } else {
        chromium_major
    };
    root.insert(
        "browser".to_owned(),
        json!({
            "user_agent": format!(
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36"
            )
        }),
    );

    // CPU & RAM.
    root.insert(
        "cpu".to_owned(),
        json!({
            "logical_cores": clamped_cores.max(1)
        }),
    );
    let mem_gib = u64::from(profile.fingerprint.device_memory.clamp(2, 64));
    root.insert(
        "memory".to_owned(),
        json!({
            "total_bytes": mem_gib * 1024 * 1024 * 1024
        }),
    );

    // Screen & fullscreen Linux desktop work area (`avail_left = 0`, `avail_top = 0`).
    // Under Xvfb + Openbox the main Chromium window fills the entire `width x height` display
    // (auto-hidden panel), so keeping `avail_width == width` and `avail_height == height`
    // guarantees `window.outerHeight <= screen.availHeight` (eliminating CreepJS's
    // `outerHeight > availHeight` headless flag) without adding black borders in noVNC.
    let width = profile.fingerprint.screen_width.max(800);
    let height = profile.fingerprint.screen_height.max(600);
    let avail_width = width;
    let avail_height = height;
    let dpr = if profile.fingerprint.device_pixel_ratio > 0.0 {
        profile.fingerprint.device_pixel_ratio
    } else {
        1.0
    };
    let color_depth = if profile.fingerprint.color_depth > 0 {
        profile.fingerprint.color_depth
    } else {
        24
    };
    root.insert(
        "screen".to_owned(),
        json!({
            "width": width,
            "height": height,
            "avail_width": avail_width,
            "avail_height": avail_height,
            "avail_left": width.saturating_sub(avail_width),
            "avail_top": height.saturating_sub(avail_height),
            "color_depth": color_depth,
            "color_gamut": "srgb",
            "device_pixel_ratio": dpr,
            "hdr": false
        }),
    );

    // Locale & timezone (single BCP 47 tag so ICU, Accept-Language, and navigator.languages match).
    root.insert(
        "locale".to_owned(),
        json!({
            "application": effective_locale,
            "timezone": profile.fingerprint.timezone
        }),
    );

    // Deterministic desktop network info per seed.
    let mut net_rng = seeded_rng(profile.fingerprint.seed, SALT_NETWORK);
    let downlink = ((3.5 + net_rng.next_f64() * 6.0) * 100.0).round() / 100.0;
    let rtt_ms = if net_rng.next_u32() % 2 == 0 { 50 } else { 100 };
    root.insert(
        "network".to_owned(),
        json!({
            "downlink_mbps": downlink,
            "effective_type": "4g",
            "http_rtt_ms": rtt_ms,
            "save_data": false
        }),
    );

    doc
}

/// Encodes [`build_linux_apostate_profile_json`] as compact standard Base64 suitable for
/// `--apostate-profile=<base64>`.
pub fn build_linux_apostate_profile_b64(
    profile: &Profile,
    effective_locale: &str,
    chromium_major: u32,
    clamped_cores: u32,
) -> String {
    let doc = build_linux_apostate_profile_json(
        profile,
        effective_locale,
        chromium_major,
        clamped_cores,
    );
    let compact = serde_json::to_vec(&doc).expect("serializing apostate profile JSON cannot fail");
    BASE64_STANDARD.encode(compact)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{PlatformOs, ProfileCreateInput};
    use crate::store::Store;

    #[test]
    fn linux_apostate_profile_omits_fonts_and_preserves_schema_invariants() {
        let store = Store::open_in_memory().unwrap();
        let profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_linux_fonts_test".to_owned()),
                    name: "Linux Fonts Test".to_owned(),
                    platform_os: Some(PlatformOs::Linux),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();

        let b64 = build_linux_apostate_profile_b64(&profile, "en-GB", 159, 8);
        let decoded = BASE64_STANDARD.decode(&b64).unwrap();
        let val: Value = serde_json::from_slice(&decoded).unwrap();

        // Must NOT contain a restrictive fonts allowlist.
        assert!(val.get("fonts").is_none());

        // Core identity, GPU, WebGPU, GL limits, and locale must be present & consistent.
        assert!(val["id"].as_str().unwrap().starts_with("fp-"));
        assert_eq!(val["platform"]["name"], "Linux");
        assert_eq!(val["platform"]["navigator_platform"], "Linux x86_64");
        assert_eq!(
            val["browser"]["user_agent"],
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
        );
        assert_eq!(val["locale"]["application"], "en-GB");
        assert_eq!(val["locale"]["timezone"], profile.fingerprint.timezone);
        assert_eq!(val["cpu"]["logical_cores"], 8);
        assert!(val["gl_limits"].is_object());
        assert!(val["webgpu"]["features"].is_array());
        assert_eq!(
            val["screen"]["width"].as_u64().unwrap(),
            u64::from(profile.fingerprint.screen_width)
        );
        assert_eq!(val["screen"]["width"].as_u64().unwrap(), 1920);
        assert_eq!(val["screen"]["height"].as_u64().unwrap(), 1080);
        assert_eq!(val["screen"]["avail_width"].as_u64().unwrap(), 1920);
        assert_eq!(val["screen"]["avail_left"].as_u64().unwrap(), 0);
        assert_eq!(val["screen"]["avail_height"].as_u64().unwrap(), 1080);
        assert_eq!(val["screen"]["avail_top"].as_u64().unwrap(), 0);
        assert_eq!(
            val["screen"]["avail_width"].as_u64().unwrap()
                + val["screen"]["avail_left"].as_u64().unwrap(),
            u64::from(profile.fingerprint.screen_width)
        );
        assert_eq!(
            val["screen"]["avail_height"].as_u64().unwrap()
                + val["screen"]["avail_top"].as_u64().unwrap(),
            u64::from(profile.fingerprint.screen_height)
        );
    }

    #[test]
    fn linux_apostate_profile_overrides_legacy_reduced_avail_height() {
        let store = Store::open_in_memory().unwrap();
        let mut profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_legacy_avail".to_owned()),
                    name: "Legacy Avail".to_owned(),
                    platform_os: Some(PlatformOs::Linux),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        // Simulate an older persisted SQLite profile that still stored avail_height=1048.
        profile.fingerprint.avail_height = 1048;

        let val = build_linux_apostate_profile_json(&profile, "en-GB", 159, 8);
        assert_eq!(val["screen"]["height"].as_u64().unwrap(), 1080);
        assert_eq!(val["screen"]["avail_height"].as_u64().unwrap(), 1080);
        assert_eq!(val["screen"]["avail_top"].as_u64().unwrap(), 0);
    }

    #[test]
    fn linux_apostate_profile_id_is_deterministic_per_seed() {
        let store = Store::open_in_memory().unwrap();
        let p1 = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_seed_a".to_owned()),
                    name: "A".to_owned(),
                    platform_os: Some(PlatformOs::Linux),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        let p2 = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_seed_b".to_owned()),
                    name: "B".to_owned(),
                    platform_os: Some(PlatformOs::Linux),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();

        let a1 = build_linux_apostate_profile_json(&p1, "en-US", 159, 8);
        let a2 = build_linux_apostate_profile_json(&p1, "en-US", 159, 8);
        let b1 = build_linux_apostate_profile_json(&p2, "en-US", 159, 8);

        assert_eq!(a1["id"], a2["id"]);
        assert_ne!(a1["id"], b1["id"]);
    }
}
