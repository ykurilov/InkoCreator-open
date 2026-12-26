//! Thread-safe SQLite (WAL) persistence for profiles, groups, launches, extensions,
//! settings, soft-delete trash, and safe profile cloning.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::fingerprint::{fnv1a_32, generate_fingerprint, regenerate_fingerprint_with_seed};
use crate::mcp_crypto::McpCrypto;
use crate::models::{
    is_fatal_proxy_failure, AppSettings, CloneMode, ExtensionRecord, FingerprintConfig,
    FingerprintVerdict, GroupRecord, JobRecord, JobStatus, LaunchRecord, ObservedFingerprint,
    Profile, ProfileCreateInput, ProfileUpdateInput, ProxyCheckResult, ProxySpec, ProxyStatus,
    WebRtcPolicy,
};
use crate::profile_id::{
    generate_profile_id, resolve_profile_dir, validate_profile_id, ProfileIdError,
};
use crate::proxy::{proxy_identity_key, redact_proxy_host_in_check};

const SETTINGS_KEY_APP: &str = "app_settings";
const PROXY_ENC_PREFIX: &str = "enc:";

/// Lock and rebuildable cache files/directories excluded when cloning a profile with session data.
pub const CLONE_EXCLUDED_NAMES: &[&str] = &[
    "SingletonLock",
    "SingletonSocket",
    "SingletonCookie",
    "GPUCache",
    "DawnCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "GrShaderCache",
    "ShaderCache",
    "GraphiteDawnCache",
    "component_crx_cache",
    "Code Cache",
    "Cache",
];

/// Errors returned by SQLite store operations.
#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("filesystem error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid profile id: {0}")]
    ProfileId(#[from] ProfileIdError),
    #[error("record not found: {0}")]
    NotFound(String),
    #[error("profile '{0}' already exists")]
    AlreadyExists(String),
    #[error("profile '{0}' is in trash and must be restored before modification")]
    ProfileTrashed(String),
    #[error("profile '{0}' is currently busy or running")]
    ProfileBusy(String),
    #[error("group '{0}' has child subgroups and cannot be deleted")]
    GroupHasChildren(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("proxy encryption error: {0}")]
    Encryption(String),
    #[error("store mutex was poisoned")]
    LockPoisoned,
}

/// Filtering criteria for [`Store::list_profiles`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileListFilter {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub group_name: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub keep_open_only: bool,
    #[serde(default)]
    pub trashed_only: bool,
    #[serde(default)]
    pub include_trashed: bool,
}

/// Thread-safe SQLite store for AntiDebrowser (safe to wrap in Tauri `State<Store>`).
pub struct Store {
    conn: Mutex<Connection>,
    crypto: Option<McpCrypto>,
}

impl Store {
    /// Opens or creates a file-backed SQLite database with WAL mode, foreign keys,
    /// busy timeout, and idempotent schema migrations (plaintext `proxy_json`).
    pub fn open(db_path: &Path) -> Result<Self, StoreError> {
        Self::open_with_crypto(db_path, None)
    }

    /// Opens or creates a file-backed SQLite database with optional transparent AES-256-GCM
    /// encryption (`enc:v1:...`) for `profiles.proxy_json`.
    pub fn open_with_crypto(
        db_path: &Path,
        crypto: Option<McpCrypto>,
    ) -> Result<Self, StoreError> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let store = Self {
            conn: Mutex::new(conn),
            crypto,
        };
        store.migrate()?;
        Ok(store)
    }

    /// Opens an isolated in-memory SQLite database (ideal for tests).
    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::open_in_memory_with_crypto(None)
    }

    /// Opens an isolated in-memory SQLite database with optional transparent AES-256-GCM
    /// encryption (`enc:v1:...`) for `profiles.proxy_json`.
    pub fn open_in_memory_with_crypto(crypto: Option<McpCrypto>) -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let store = Self {
            conn: Mutex::new(conn),
            crypto,
        };
        store.migrate()?;
        Ok(store)
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
        self.conn.lock().map_err(|_| StoreError::LockPoisoned)
    }

    fn migrate(&self) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS groups (
                name TEXT PRIMARY KEY,
                parent_name TEXT,
                label TEXT NOT NULL DEFAULT '',
                extension_defaults_json TEXT NOT NULL DEFAULT '[]',
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_groups_parent ON groups(parent_name);

            CREATE TABLE IF NOT EXISTS profiles (
                id TEXT PRIMARY KEY,
                custom_no TEXT,
                name TEXT NOT NULL,
                group_name TEXT NOT NULL DEFAULT '',
                tags_json TEXT NOT NULL DEFAULT '[]',
                notes TEXT NOT NULL DEFAULT '',
                proxy_json TEXT,
                proxy_error TEXT,
                last_proxy_check_json TEXT,
                fingerprint_seed INTEGER NOT NULL,
                platform_os TEXT NOT NULL,
                screen_width INTEGER NOT NULL,
                screen_height INTEGER NOT NULL,
                hardware_concurrency INTEGER NOT NULL,
                locale TEXT NOT NULL,
                timezone TEXT NOT NULL,
                timezone_manual INTEGER NOT NULL DEFAULT 0,
                stealth_ext_enabled INTEGER NOT NULL DEFAULT 1,
                fingerprint_json TEXT NOT NULL,
                fp_expected_json TEXT,
                fp_observed_json TEXT,
                fp_verdict_json TEXT,
                webrtc_policy TEXT NOT NULL DEFAULT 'disable_non_proxied_udp',
                keep_open INTEGER NOT NULL DEFAULT 0,
                extensions_json TEXT NOT NULL DEFAULT '[]',
                trashed_at INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                last_open_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_profiles_trashed_group ON profiles(trashed_at, group_name);
            CREATE INDEX IF NOT EXISTS idx_profiles_keep_open ON profiles(keep_open, trashed_at);
            CREATE INDEX IF NOT EXISTS idx_profiles_name ON profiles(name);

            CREATE TABLE IF NOT EXISTS launches (
                profile_id TEXT PRIMARY KEY,
                pid INTEGER NOT NULL,
                debug_port INTEGER NOT NULL,
                relay_port INTEGER,
                ws_url TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                binary_path TEXT NOT NULL,
                binary_sha256 TEXT NOT NULL,
                user_data_dir TEXT NOT NULL,
                persona_digest TEXT NOT NULL,
                persona_json TEXT NOT NULL,
                headless INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS extensions (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                extension_id TEXT NOT NULL,
                load_dir TEXT NOT NULL,
                source TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                profile_id TEXT NOT NULL,
                status TEXT NOT NULL,
                steps_json TEXT NOT NULL,
                result_json TEXT,
                error TEXT,
                created_at INTEGER NOT NULL,
                started_at INTEGER,
                finished_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_jobs_profile_created ON jobs(profile_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);

            CREATE TABLE IF NOT EXISTS mcp_connections (
                profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
                mcp_url TEXT NOT NULL,
                status TEXT NOT NULL,
                issuer TEXT,
                authorization_endpoint TEXT,
                token_endpoint TEXT,
                registration_endpoint TEXT,
                resource_url TEXT,
                scopes TEXT,
                client_id TEXT,
                client_secret_enc TEXT,
                access_token_enc TEXT,
                refresh_token_enc TEXT,
                access_token_expires_at INTEGER,
                gateway_token_enc TEXT,
                gateway_token_sha256 TEXT,
                last_error TEXT,
                updated_at INTEGER NOT NULL,
                user_agent TEXT
            );",
        )?;

        // Idempotent migration for pre-v0.2.3 databases missing `mcp_connections.user_agent`.
        let has_mcp_user_agent = {
            let mut stmt = conn.prepare("PRAGMA table_info(mcp_connections)")?;
            let cols = stmt.query_map([], |row| row.get::<_, String>(1))?;
            let mut found = false;
            for col in cols {
                if col? == "user_agent" {
                    found = true;
                    break;
                }
            }
            found
        };
        if !has_mcp_user_agent {
            conn.execute("ALTER TABLE mcp_connections ADD COLUMN user_agent TEXT", [])?;
        }

        Ok(())
    }

    // ========================================================================
    // Profiles
    // ========================================================================

    /// Creates a new profile. An explicit `id` that already exists (active or trashed) is rejected
    /// with [`StoreError::AlreadyExists`] so a create can never silently overwrite another profile.
    pub fn create_profile(
        &self,
        input: ProfileCreateInput,
        chromium_major: u32,
        host_cores: u32,
    ) -> Result<Profile, StoreError> {
        let id = match input.id {
            Some(ref raw) => {
                validate_profile_id(raw)?;
                raw.clone()
            }
            None => generate_profile_id(),
        };

        let name = input.name.trim().to_owned();
        if name.is_empty() {
            return Err(StoreError::InvalidInput(
                "profile name must not be empty".to_owned(),
            ));
        }

        let group_name = input.group_name.trim().to_owned();
        let custom_no = clean_opt_string(input.custom_no);
        let tags = clean_string_list(input.tags);
        let extensions = clean_string_list(input.extensions);
        let platform_os = input.platform_os.unwrap_or_default();
        let fingerprint = input.fingerprint.unwrap_or_else(|| {
            generate_fingerprint(&id, platform_os, chromium_major, host_cores, None, None)
        });
        let webrtc_policy = input.webrtc_policy.unwrap_or_default();
        let now = now_ms();

        let conn = self.lock()?;

        let already_exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM profiles WHERE id = ?1",
                params![&id],
                |row| row.get(0),
            )
            .optional()?;
        if already_exists.is_some() {
            return Err(StoreError::AlreadyExists(id));
        }

        if !group_name.is_empty() {
            ensure_group_exists(&conn, &group_name, now)?;
        }

        let tags_json = serde_json::to_string(&tags)?;
        let proxy_json = encode_proxy_json(input.proxy.as_ref(), self.crypto.as_ref())?;
        let fp_json = serde_json::to_string(&fingerprint)?;
        let webrtc_str = serialize_webrtc_policy(webrtc_policy)?;
        let ext_json = serde_json::to_string(&extensions)?;
        let last_proxy_check_json = match (&input.proxy, &input.last_proxy_check) {
            (Some(_), Some(check)) => Some(serde_json::to_string(check)?),
            _ => None,
        };

        conn.execute(
            "INSERT INTO profiles (
                id, custom_no, name, group_name, tags_json, notes,
                proxy_json, proxy_error, last_proxy_check_json,
                fingerprint_seed, platform_os, screen_width, screen_height,
                hardware_concurrency, locale, timezone, timezone_manual,
                stealth_ext_enabled, fingerprint_json,
                fp_expected_json, fp_observed_json, fp_verdict_json,
                webrtc_policy, keep_open, extensions_json,
                trashed_at, created_at, updated_at, last_open_at
            ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6,
                ?7, NULL, ?22,
                ?8, ?9, ?10, ?11,
                ?12, ?13, ?14, ?15,
                ?16, ?17,
                NULL, NULL, NULL,
                ?18, ?19, ?20,
                0, ?21, ?21, NULL
            )",
            params![
                &id,
                &custom_no,
                &name,
                &group_name,
                &tags_json,
                &input.notes,
                &proxy_json,
                i64::from(fingerprint.seed),
                fingerprint.platform_os.as_str(),
                i64::from(fingerprint.screen_width),
                i64::from(fingerprint.screen_height),
                i64::from(fingerprint.hardware_concurrency),
                &fingerprint.locale,
                &fingerprint.timezone,
                bool_to_int(fingerprint.timezone_manual),
                bool_to_int(fingerprint.stealth_extension_enabled),
                &fp_json,
                &webrtc_str,
                bool_to_int(input.keep_open),
                &ext_json,
                now,
                &last_proxy_check_json,
            ],
        )?;

        fetch_profile_by_id(&conn, &id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    /// Fetches a profile by ID (including trashed profiles).
    pub fn get_profile(&self, id: &str) -> Result<Option<Profile>, StoreError> {
        let conn = self.lock()?;
        fetch_profile_by_id(&conn, id, self.crypto.as_ref())
    }

    /// Lists profiles matching the supplied filter.
    /// Query searches across `name`, `notes`, `tags`, `group_name`, `proxy host`, and `custom_no`.
    pub fn list_profiles(&self, filter: &ProfileListFilter) -> Result<Vec<Profile>, StoreError> {
        let conn = self.lock()?;

        let mut sql = format!("SELECT {PROFILE_SELECT_COLS} FROM profiles WHERE 1=1");
        let mut bound_params: Vec<String> = Vec::new();

        if filter.trashed_only {
            sql.push_str(" AND trashed_at > 0");
        } else if !filter.include_trashed {
            sql.push_str(" AND trashed_at = 0");
        }

        if filter.keep_open_only {
            sql.push_str(" AND keep_open = 1");
        }

        if let Some(ref group) = filter.group_name {
            bound_params.push(group.clone());
            sql.push_str(&format!(" AND group_name = ?{}", bound_params.len()));
        }

        sql.push_str(" ORDER BY rowid ASC");

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params_from_iter(bound_params.iter()),
            row_to_raw_profile,
        )?;

        let query_lower = filter
            .query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase);
        let tag_lower = filter
            .tag
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_lowercase);

        let mut results = Vec::new();
        for row in rows {
            let raw_row = match row {
                Ok(raw_row) => raw_row,
                Err(err @ rusqlite::Error::FromSqlConversionFailure(..)) => {
                    // One corrupt JSON column must not hide every other profile from the list.
                    tracing::warn!(error = %err, "skipping profile row with unreadable data");
                    continue;
                }
                Err(err) => return Err(StoreError::Sqlite(err)),
            };
            let profile = raw_row.into_profile(self.crypto.as_ref())?;

            if let Some(ref tag) = tag_lower {
                if !profile.tags.iter().any(|t| t.to_lowercase() == *tag) {
                    continue;
                }
            }

            if let Some(ref q) = query_lower {
                let matched = profile.name.to_lowercase().contains(q)
                    || profile.notes.to_lowercase().contains(q)
                    || profile.group_name.to_lowercase().contains(q)
                    || profile
                        .custom_no
                        .as_deref()
                        .is_some_and(|c| c.to_lowercase().contains(q))
                    || profile.tags.iter().any(|t| t.to_lowercase().contains(q))
                    || profile
                        .proxy
                        .as_ref()
                        .is_some_and(|p| p.host.to_lowercase().contains(q));
                if !matched {
                    continue;
                }
            }

            results.push(profile);
        }

        Ok(results)
    }

    /// Updates an active (non-trashed) profile in place without changing its `rowid` (`serial`).
    pub fn update_profile(
        &self,
        id: &str,
        patch: ProfileUpdateInput,
    ) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        let mut profile = fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))?;

        if profile.trashed_at > 0 {
            return Err(StoreError::ProfileTrashed(id.to_owned()));
        }

        if let Some(name) = patch.name {
            let trimmed = name.trim().to_owned();
            if trimmed.is_empty() {
                return Err(StoreError::InvalidInput(
                    "profile name must not be empty".to_owned(),
                ));
            }
            profile.name = trimmed;
        }

        if patch.clear_custom_no {
            profile.custom_no = None;
        } else if let Some(custom_no) = patch.custom_no {
            profile.custom_no = clean_opt_string(Some(custom_no));
        }

        let now = now_ms();

        if let Some(group_name) = patch.group_name {
            let trimmed = group_name.trim().to_owned();
            if !trimmed.is_empty() {
                ensure_group_exists(&conn, &trimmed, now)?;
            }
            profile.group_name = trimmed;
        }

        if let Some(tags) = patch.tags {
            profile.tags = clean_string_list(tags);
        }

        if let Some(notes) = patch.notes {
            profile.notes = notes;
        }

        if patch.clear_proxy {
            profile.proxy = None;
            profile.last_proxy_check = None;
            if patch.proxy_error.is_none() {
                profile.proxy_error = None;
            }
        } else if let Some(proxy) = patch.proxy {
            let new_key = proxy_identity_key(&proxy);
            let proxy_changed = profile
                .proxy
                .as_ref()
                .map(proxy_identity_key)
                .as_deref()
                != Some(new_key.as_str());
            if proxy_changed {
                profile.last_proxy_check = None;
                if patch.proxy_error.is_none() {
                    profile.proxy_error = None;
                }
            }
            profile.proxy = Some(proxy);
        }

        if patch.clear_proxy_error {
            profile.proxy_error = None;
        } else if let Some(err) = patch.proxy_error {
            profile.proxy_error = Some(err);
        }

        if let Some(check) = patch.last_proxy_check {
            if profile.proxy.is_some() {
                profile.last_proxy_check = Some(check);
            }
        }

        if let Some(fp) = patch.fingerprint {
            if fp != profile.fingerprint {
                // A new persona invalidates the attestation baseline captured for the old one.
                profile.fp_expected = None;
                profile.fp_observed = None;
                profile.fp_verdict = None;
            }
            profile.fingerprint = fp;
        }

        if let Some(webrtc) = patch.webrtc_policy {
            profile.webrtc_policy = webrtc;
        }

        if let Some(keep_open) = patch.keep_open {
            profile.keep_open = keep_open;
        }

        if let Some(extensions) = patch.extensions {
            profile.extensions = clean_string_list(extensions);
        }

        profile.updated_at = now;

        let tags_json = serde_json::to_string(&profile.tags)?;
        let proxy_json = encode_proxy_json(profile.proxy.as_ref(), self.crypto.as_ref())?;
        let last_proxy_check_json = profile
            .last_proxy_check
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let fp_json = serde_json::to_string(&profile.fingerprint)?;
        let webrtc_str = serialize_webrtc_policy(profile.webrtc_policy)?;
        let ext_json = serde_json::to_string(&profile.extensions)?;
        let fp_expected_json = profile.fp_expected.as_ref().map(serde_json::to_string).transpose()?;
        let fp_observed_json = profile.fp_observed.as_ref().map(serde_json::to_string).transpose()?;
        let fp_verdict_json = profile.fp_verdict.as_ref().map(serde_json::to_string).transpose()?;

        conn.execute(
            "UPDATE profiles SET
                custom_no = ?2,
                name = ?3,
                group_name = ?4,
                tags_json = ?5,
                notes = ?6,
                proxy_json = ?7,
                proxy_error = ?8,
                last_proxy_check_json = ?9,
                fingerprint_seed = ?10,
                platform_os = ?11,
                screen_width = ?12,
                screen_height = ?13,
                hardware_concurrency = ?14,
                locale = ?15,
                timezone = ?16,
                timezone_manual = ?17,
                stealth_ext_enabled = ?18,
                fingerprint_json = ?19,
                webrtc_policy = ?20,
                keep_open = ?21,
                extensions_json = ?22,
                updated_at = ?23,
                fp_expected_json = ?24,
                fp_observed_json = ?25,
                fp_verdict_json = ?26
            WHERE id = ?1",
            params![
                &profile.id,
                &profile.custom_no,
                &profile.name,
                &profile.group_name,
                &tags_json,
                &profile.notes,
                &proxy_json,
                &profile.proxy_error,
                &last_proxy_check_json,
                i64::from(profile.fingerprint.seed),
                profile.fingerprint.platform_os.as_str(),
                i64::from(profile.fingerprint.screen_width),
                i64::from(profile.fingerprint.screen_height),
                i64::from(profile.fingerprint.hardware_concurrency),
                &profile.fingerprint.locale,
                &profile.fingerprint.timezone,
                bool_to_int(profile.fingerprint.timezone_manual),
                bool_to_int(profile.fingerprint.stealth_extension_enabled),
                &fp_json,
                &webrtc_str,
                bool_to_int(profile.keep_open),
                &ext_json,
                profile.updated_at,
                &fp_expected_json,
                &fp_observed_json,
                &fp_verdict_json,
            ],
        )?;

        Ok(profile)
    }

    /// Soft-deletes a profile into trash (`trashed_at = now_ms`, `keep_open = false`)
    /// without touching its `user_data_dir` on disk.
    pub fn trash_profile(&self, id: &str) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        if fetch_profile_by_id(&conn, id, self.crypto.as_ref())?.is_none() {
            return Err(StoreError::NotFound(format!("profile '{id}'")));
        }
        let now = now_ms();
        conn.execute(
            "UPDATE profiles SET trashed_at = ?2, keep_open = 0, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    /// Restores a trashed profile (`trashed_at = 0`) and re-registers its `group_name` in `groups`
    /// if non-empty.
    pub fn restore_profile(&self, id: &str) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        let existing = fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))?;
        let now = now_ms();

        if !existing.group_name.is_empty() {
            ensure_group_exists(&conn, &existing.group_name, now)?;
        }

        conn.execute(
            "UPDATE profiles SET trashed_at = 0, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;

        fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    /// Permanently deletes a profile: rejects if `is_blocked`, enforces path containment via
    /// [`resolve_profile_dir`], removes `user_data_dir` if present, and deletes `launches` + `profiles` rows.
    pub fn purge_profile(
        &self,
        id: &str,
        profiles_root: &Path,
        is_blocked: bool,
    ) -> Result<(), StoreError> {
        if is_blocked {
            return Err(StoreError::ProfileBusy(id.to_owned()));
        }

        let dir = resolve_profile_dir(profiles_root, id)?;

        let mut conn = self.lock()?;
        if !profile_row_exists(&conn, id)? {
            return Err(StoreError::NotFound(format!("profile '{id}'")));
        }

        // 1. Move the data directory aside first: a failure here leaves the profile fully intact.
        let doomed_dir = dir.with_file_name(format!("{id}.deleting"));
        let has_dir = std::fs::symlink_metadata(&dir).is_ok();
        if has_dir {
            remove_path_any(&doomed_dir)?;
            std::fs::rename(&dir, &doomed_dir)?;
        }

        // 2. Delete database rows; on failure put the directory back.
        let delete_rows = (|| -> Result<(), StoreError> {
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM mcp_connections WHERE profile_id = ?1", params![id])?;
            tx.execute("DELETE FROM launches WHERE profile_id = ?1", params![id])?;
            tx.execute("DELETE FROM profiles WHERE id = ?1", params![id])?;
            tx.commit()?;
            Ok(())
        })();
        if let Err(err) = delete_rows {
            if has_dir {
                let _ = std::fs::rename(&doomed_dir, &dir);
            }
            return Err(err);
        }

        // 3. Finally remove the detached directory.
        if has_dir {
            remove_path_any(&doomed_dir)?;
        }

        Ok(())
    }

    /// Clones a profile with a brand new ID and fresh fingerprint seed (`keep_open = false`, `trashed_at = 0`).
    ///
    /// In [`CloneMode::WithSessionData`]:
    /// - rejects running source profiles (`StoreError::ProfileBusy`),
    /// - recursively copies `user_data_dir` while excluding Chromium lock and cache directories/files.
    #[allow(clippy::too_many_arguments)]
    pub fn clone_profile(
        &self,
        source_id: &str,
        new_name: Option<String>,
        mode: CloneMode,
        profiles_root: &Path,
        is_running: bool,
        chromium_major: u32,
        host_cores: u32,
    ) -> Result<Profile, StoreError> {
        if mode == CloneMode::WithSessionData && is_running {
            return Err(StoreError::ProfileBusy(source_id.to_owned()));
        }

        let source = self
            .get_profile(source_id)?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{source_id}'")))?;

        let new_id = generate_profile_id();
        let mut new_seed = fnv1a_32(&new_id);
        if new_seed == source.fingerprint.seed {
            new_seed = new_seed.wrapping_add(1);
            if new_seed == 0 {
                new_seed = 1;
            }
        }

        let mut cloned_fp = regenerate_fingerprint_with_seed(
            new_seed,
            source.fingerprint.platform_os,
            chromium_major,
            host_cores,
            Some(&source.fingerprint.timezone),
            Some(&source.fingerprint.locale),
        );
        cloned_fp.timezone_manual = source.fingerprint.timezone_manual;
        cloned_fp.canvas_noise = source.fingerprint.canvas_noise;
        cloned_fp.audio_noise = source.fingerprint.audio_noise;
        cloned_fp.webgl_noise = source.fingerprint.webgl_noise;
        cloned_fp.stealth_extension_enabled = source.fingerprint.stealth_extension_enabled;
        if source
            .fingerprint
            .geolocation
            .as_ref()
            .is_some_and(|g| g.manual)
        {
            cloned_fp.geolocation = source.fingerprint.geolocation.clone();
        }

        let resolved_name = new_name
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("{} (Copy)", source.name));

        let mut copied_dir: Option<std::path::PathBuf> = None;
        if mode == CloneMode::WithSessionData {
            let src_dir = resolve_profile_dir(profiles_root, source_id)?;
            let dst_dir = resolve_profile_dir(profiles_root, &new_id)?;
            if src_dir.exists() {
                if let Err(err) = copy_profile_dir_excluding(&src_dir, &dst_dir) {
                    let _ = std::fs::remove_dir_all(&dst_dir);
                    return Err(StoreError::Io(err));
                }
                copied_dir = Some(dst_dir);
            }
        }

        let create_input = ProfileCreateInput {
            id: Some(new_id),
            custom_no: None,
            name: resolved_name,
            group_name: source.group_name,
            tags: source.tags,
            notes: source.notes,
            proxy: source.proxy,
            platform_os: Some(cloned_fp.platform_os),
            fingerprint: Some(cloned_fp),
            webrtc_policy: Some(source.webrtc_policy),
            keep_open: false,
            extensions: source.extensions,
            last_proxy_check: None,
        };

        let created = self.create_profile(create_input, chromium_major, host_cores);
        if created.is_err() {
            if let Some(dir) = copied_dir {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
        created
    }

    /// Toggles the `keep_open` flag on an active profile.
    pub fn set_keep_open(&self, id: &str, keep_open: bool) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        let existing = fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))?;
        if existing.trashed_at > 0 {
            return Err(StoreError::ProfileTrashed(id.to_owned()));
        }
        let now = now_ms();
        conn.execute(
            "UPDATE profiles SET keep_open = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, bool_to_int(keep_open), now],
        )?;
        fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    /// Returns all active (non-trashed) profiles with `keep_open = true`.
    pub fn list_keep_open_profiles(&self) -> Result<Vec<Profile>, StoreError> {
        self.list_profiles(&ProfileListFilter {
            keep_open_only: true,
            ..ProfileListFilter::default()
        })
    }

    /// Persists the latest proxy health check result for a profile and updates/clears `proxy_error`
    /// using fatal-only quarantine rules (`AuthenticationFailed`, `PaymentRequired`,
    /// `ForbiddenByProxy`, `ProxyBypassed`).
    pub fn save_proxy_check(
        &self,
        id: &str,
        result: &ProxyCheckResult,
    ) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        let existing = fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))?;
        let mut sanitized = result.clone();
        if let Some(ref proxy) = existing.proxy {
            redact_proxy_host_in_check(&mut sanitized, &proxy.host);
        }
        let proxy_error = proxy_error_from_check(&sanitized);
        let json = serde_json::to_string(&sanitized)?;
        let now = now_ms();
        conn.execute(
            "UPDATE profiles SET last_proxy_check_json = ?2, proxy_error = ?3, updated_at = ?4 WHERE id = ?1",
            params![id, &json, &proxy_error, now],
        )?;
        fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    /// Atomically persists `result` (and updates/clears `proxy_error` using fatal-only quarantine)
    /// ONLY if the profile is active (not trashed) and its current proxy still matches
    /// `expected_proxy` by identity key under the store lock.
    ///
    /// Prevents a slow, stale proxy check from overwriting or quarantining a newly configured proxy.
    pub fn save_proxy_check_if_matching(
        &self,
        profile_id: &str,
        expected_proxy: &ProxySpec,
        result: &ProxyCheckResult,
    ) -> Result<bool, StoreError> {
        let expected_key = proxy_identity_key(expected_proxy);
        let conn = self.lock()?;
        let Some(profile) = fetch_profile_by_id(&conn, profile_id, self.crypto.as_ref())? else {
            return Ok(false);
        };
        if profile.trashed_at > 0 {
            return Ok(false);
        }
        if profile.proxy.as_ref().map(proxy_identity_key).as_deref() != Some(expected_key.as_str())
        {
            return Ok(false);
        }
        let mut sanitized = result.clone();
        redact_proxy_host_in_check(&mut sanitized, &expected_proxy.host);
        let proxy_error = proxy_error_from_check(&sanitized);
        let json = serde_json::to_string(&sanitized)?;
        let now = now_ms();
        conn.execute(
            "UPDATE profiles SET last_proxy_check_json = ?2, proxy_error = ?3, updated_at = ?4 WHERE id = ?1",
            params![profile_id, &json, &proxy_error, now],
        )?;
        Ok(true)
    }

    /// Persists expected/observed fingerprint snapshots and attestation verdict for a profile.
    pub fn save_fingerprint_attestation(
        &self,
        id: &str,
        expected: Option<&ObservedFingerprint>,
        observed: Option<&ObservedFingerprint>,
        verdict: Option<&FingerprintVerdict>,
    ) -> Result<Profile, StoreError> {
        let conn = self.lock()?;
        if fetch_profile_by_id(&conn, id, self.crypto.as_ref())?.is_none() {
            return Err(StoreError::NotFound(format!("profile '{id}'")));
        }
        let expected_json = expected.map(serde_json::to_string).transpose()?;
        let observed_json = observed.map(serde_json::to_string).transpose()?;
        let verdict_json = verdict.map(serde_json::to_string).transpose()?;
        let now = now_ms();
        conn.execute(
            "UPDATE profiles SET
                fp_expected_json = ?2,
                fp_observed_json = ?3,
                fp_verdict_json = ?4,
                updated_at = ?5
            WHERE id = ?1",
            params![id, &expected_json, &observed_json, &verdict_json, now],
        )?;
        fetch_profile_by_id(&conn, id, self.crypto.as_ref())?
            .ok_or_else(|| StoreError::NotFound(format!("profile '{id}'")))
    }

    // ========================================================================
    // Groups
    // ========================================================================

    /// Lists all profile groups ordered by creation time and name.
    pub fn list_groups(&self) -> Result<Vec<GroupRecord>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT name, parent_name, label, extension_defaults_json, created_at
             FROM groups
             ORDER BY created_at ASC, name ASC",
        )?;
        let rows = stmt.query_map([], row_to_group)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Creates a new profile group (optionally nested under an existing `parent_name`).
    pub fn create_group(
        &self,
        name: &str,
        parent_name: Option<&str>,
        label: Option<&str>,
        extension_defaults: Vec<String>,
    ) -> Result<GroupRecord, StoreError> {
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() {
            return Err(StoreError::InvalidInput(
                "group name must not be empty".to_owned(),
            ));
        }

        let clean_parent = parent_name
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(ToOwned::to_owned);

        if clean_parent.as_deref() == Some(trimmed_name) {
            return Err(StoreError::InvalidInput(
                "group cannot be its own parent".to_owned(),
            ));
        }

        let resolved_label = label
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .unwrap_or(trimmed_name)
            .to_owned();
        let clean_exts = clean_string_list(extension_defaults);
        let ext_json = serde_json::to_string(&clean_exts)?;
        let now = now_ms();

        let conn = self.lock()?;

        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM groups WHERE name = ?1",
                params![trimmed_name],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if exists {
            return Err(StoreError::InvalidInput(format!(
                "group '{trimmed_name}' already exists"
            )));
        }

        if let Some(ref parent) = clean_parent {
            let parent_exists: bool = conn
                .query_row(
                    "SELECT 1 FROM groups WHERE name = ?1",
                    params![parent],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !parent_exists {
                return Err(StoreError::NotFound(format!("parent group '{parent}'")));
            }
        }

        conn.execute(
            "INSERT INTO groups (name, parent_name, label, extension_defaults_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![trimmed_name, &clean_parent, &resolved_label, &ext_json, now],
        )?;

        Ok(GroupRecord {
            name: trimmed_name.to_owned(),
            parent_name: clean_parent,
            label: resolved_label,
            extension_defaults: clean_exts,
            created_at: now,
        })
    }

    /// Renames a group and atomically updates child `parent_name` references and profile `group_name` references.
    pub fn rename_group(
        &self,
        old_name: &str,
        new_name: &str,
        new_label: Option<&str>,
    ) -> Result<GroupRecord, StoreError> {
        let old_trimmed = old_name.trim();
        let new_trimmed = new_name.trim();
        if new_trimmed.is_empty() {
            return Err(StoreError::InvalidInput(
                "new group name must not be empty".to_owned(),
            ));
        }

        let mut conn = self.lock()?;
        let existing: GroupRecord = conn
            .query_row(
                "SELECT name, parent_name, label, extension_defaults_json, created_at
                 FROM groups WHERE name = ?1",
                params![old_trimmed],
                row_to_group,
            )
            .optional()?
            .ok_or_else(|| StoreError::NotFound(format!("group '{old_trimmed}'")))?;

        if old_trimmed != new_trimmed {
            let target_exists: bool = conn
                .query_row(
                    "SELECT 1 FROM groups WHERE name = ?1",
                    params![new_trimmed],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if target_exists {
                return Err(StoreError::InvalidInput(format!(
                    "group '{new_trimmed}' already exists"
                )));
            }
        }

        let resolved_label = match new_label {
            Some(l) if !l.trim().is_empty() => l.trim().to_owned(),
            _ if existing.label == old_trimmed => new_trimmed.to_owned(),
            _ => existing.label.clone(),
        };

        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE groups SET name = ?2, label = ?3 WHERE name = ?1",
            params![old_trimmed, new_trimmed, &resolved_label],
        )?;
        if old_trimmed != new_trimmed {
            tx.execute(
                "UPDATE groups SET parent_name = ?2 WHERE parent_name = ?1",
                params![old_trimmed, new_trimmed],
            )?;
            tx.execute(
                "UPDATE profiles SET group_name = ?2 WHERE group_name = ?1",
                params![old_trimmed, new_trimmed],
            )?;
        }
        tx.commit()?;

        Ok(GroupRecord {
            name: new_trimmed.to_owned(),
            parent_name: existing.parent_name,
            label: resolved_label,
            extension_defaults: existing.extension_defaults,
            created_at: existing.created_at,
        })
    }

    /// Deletes a group if it has no child subgroups and moves its profiles to ungrouped (`group_name = ''`).
    pub fn delete_group(&self, name: &str) -> Result<(), StoreError> {
        let trimmed = name.trim();
        let mut conn = self.lock()?;

        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM groups WHERE name = ?1",
                params![trimmed],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound(format!("group '{trimmed}'")));
        }

        let child_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM groups WHERE parent_name = ?1",
            params![trimmed],
            |row| row.get(0),
        )?;
        if child_count > 0 {
            return Err(StoreError::GroupHasChildren(trimmed.to_owned()));
        }

        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE profiles SET group_name = '' WHERE group_name = ?1 AND trashed_at = 0",
            params![trimmed],
        )?;
        tx.execute("DELETE FROM groups WHERE name = ?1", params![trimmed])?;
        tx.commit()?;

        Ok(())
    }

    // ========================================================================
    // Launches
    // ========================================================================

    /// Inserts or updates a persisted launch record for a profile.
    pub fn upsert_launch(&self, record: &LaunchRecord) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO launches (
                profile_id, pid, debug_port, relay_port, ws_url, started_at,
                binary_path, binary_sha256, user_data_dir,
                persona_digest, persona_json, headless
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(profile_id) DO UPDATE SET
                pid = excluded.pid,
                debug_port = excluded.debug_port,
                relay_port = excluded.relay_port,
                ws_url = excluded.ws_url,
                started_at = excluded.started_at,
                binary_path = excluded.binary_path,
                binary_sha256 = excluded.binary_sha256,
                user_data_dir = excluded.user_data_dir,
                persona_digest = excluded.persona_digest,
                persona_json = excluded.persona_json,
                headless = excluded.headless",
            params![
                &record.profile_id,
                i64::from(record.pid),
                i64::from(record.debug_port),
                record.relay_port.map(i64::from),
                &record.ws_url,
                record.started_at,
                &record.binary_path,
                &record.binary_sha256,
                &record.user_data_dir,
                &record.persona_digest,
                &record.persona_json,
                bool_to_int(record.headless),
            ],
        )?;
        Ok(())
    }

    /// Fetches a persisted launch record by `profile_id`.
    pub fn get_launch(&self, profile_id: &str) -> Result<Option<LaunchRecord>, StoreError> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT profile_id, pid, debug_port, relay_port, ws_url, started_at,
                    binary_path, binary_sha256, user_data_dir,
                    persona_digest, persona_json, headless
             FROM launches WHERE profile_id = ?1",
            params![profile_id],
            row_to_launch,
        )
        .optional()
        .map_err(StoreError::Sqlite)
    }

    /// Lists all active/provisional launch records.
    pub fn list_launches(&self) -> Result<Vec<LaunchRecord>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT profile_id, pid, debug_port, relay_port, ws_url, started_at,
                    binary_path, binary_sha256, user_data_dir,
                    persona_digest, persona_json, headless
             FROM launches ORDER BY started_at ASC",
        )?;
        let rows = stmt.query_map([], row_to_launch)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Removes the launch record for `profile_id` (no-op if absent).
    pub fn delete_launch(&self, profile_id: &str) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM launches WHERE profile_id = ?1",
            params![profile_id],
        )?;
        Ok(())
    }

    /// Updates `last_open_at` on a profile to the current epoch millisecond timestamp.
    pub fn touch_last_open(&self, profile_id: &str) -> Result<i64, StoreError> {
        let conn = self.lock()?;
        let now = now_ms();
        let changed = conn.execute(
            "UPDATE profiles SET last_open_at = ?2 WHERE id = ?1",
            params![profile_id, now],
        )?;
        if changed == 0 {
            return Err(StoreError::NotFound(format!("profile '{profile_id}'")));
        }
        Ok(now)
    }

    // ========================================================================
    // Extensions
    // ========================================================================

    /// Lists all installed Chromium extensions.
    pub fn list_extensions(&self) -> Result<Vec<ExtensionRecord>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, extension_id, load_dir, source, created_at
             FROM extensions ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ExtensionRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                extension_id: row.get(2)?,
                load_dir: row.get(3)?,
                source: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Inserts or updates an extension record.
    pub fn upsert_extension(&self, ext: &ExtensionRecord) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO extensions (id, name, extension_id, load_dir, source, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                extension_id = excluded.extension_id,
                load_dir = excluded.load_dir,
                source = excluded.source",
            params![
                &ext.id,
                &ext.name,
                &ext.extension_id,
                &ext.load_dir,
                &ext.source,
                ext.created_at,
            ],
        )?;
        Ok(())
    }

    /// Deletes an extension record by `id` and atomically removes dangling references
    /// from all profiles and group extension defaults.
    pub fn delete_extension(&self, id: &str) -> Result<(), StoreError> {
        let mut conn = self.lock()?;
        let now = now_ms();
        let tx = conn.transaction()?;

        tx.execute("DELETE FROM extensions WHERE id = ?1", params![id])?;

        let profile_rows: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT id, extensions_json FROM profiles")?;
            let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut rows = Vec::new();
            for row in mapped {
                rows.push(row?);
            }
            rows
        };

        for (profile_id, extensions_json) in profile_rows {
            let mut exts: Vec<String> = serde_json::from_str(&extensions_json)?;
            let original_len = exts.len();
            exts.retain(|ext_id| ext_id != id);
            if exts.len() != original_len {
                let updated_json = serde_json::to_string(&exts)?;
                tx.execute(
                    "UPDATE profiles SET extensions_json = ?2, updated_at = ?3 WHERE id = ?1",
                    params![&profile_id, &updated_json, now],
                )?;
            }
        }

        let group_rows: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT name, extension_defaults_json FROM groups")?;
            let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut rows = Vec::new();
            for row in mapped {
                rows.push(row?);
            }
            rows
        };

        for (group_name, defaults_json) in group_rows {
            let mut defaults: Vec<String> = serde_json::from_str(&defaults_json)?;
            let original_len = defaults.len();
            defaults.retain(|ext_id| ext_id != id);
            if defaults.len() != original_len {
                let updated_json = serde_json::to_string(&defaults)?;
                tx.execute(
                    "UPDATE groups SET extension_defaults_json = ?2 WHERE name = ?1",
                    params![&group_name, &updated_json],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    // ========================================================================
    // Settings
    // ========================================================================

    /// Reads global [`AppSettings`], returning defaults populated with `default_data_dir` if absent.
    pub fn get_settings(&self, default_data_dir: &str) -> Result<AppSettings, StoreError> {
        let conn = self.lock()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                params![SETTINGS_KEY_APP],
                |row| row.get(0),
            )
            .optional()?;

        match raw {
            Some(json) => {
                let mut settings: AppSettings = serde_json::from_str(&json)?;
                if settings.data_dir.trim().is_empty() {
                    settings.data_dir = default_data_dir.to_owned();
                }
                Ok(settings)
            }
            None => Ok(AppSettings {
                data_dir: default_data_dir.to_owned(),
                ..AppSettings::default()
            }),
        }
    }

    /// Persists global [`AppSettings`].
    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), StoreError> {
        let conn = self.lock()?;
        let json = serde_json::to_string(settings)?;
        conn.execute(
            "INSERT INTO settings (key, value_json) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            params![SETTINGS_KEY_APP, &json],
        )?;
        Ok(())
    }

    // ========================================================================
    // Async Jobs
    // ========================================================================

    /// Inserts a newly queued asynchronous scenario job.
    pub fn create_job(&self, job: &JobRecord) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO jobs (
                id, profile_id, status, steps_json, result_json, error,
                created_at, started_at, finished_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                &job.id,
                &job.profile_id,
                job.status.as_str(),
                &job.steps_json,
                &job.result_json,
                &job.error,
                job.created_at,
                job.started_at,
                job.finished_at,
            ],
        )?;
        Ok(())
    }

    /// Loads a job by ID.
    pub fn get_job(&self, job_id: &str) -> Result<Option<JobRecord>, StoreError> {
        let conn = self.lock()?;
        let row = conn
            .query_row(
                "SELECT id, profile_id, status, steps_json, result_json, error,
                        created_at, started_at, finished_at
                 FROM jobs WHERE id = ?1",
                params![job_id],
                row_to_job,
            )
            .optional()?;
        Ok(row)
    }

    /// Lists recent jobs ordered newest first.
    pub fn list_jobs(&self, limit: usize) -> Result<Vec<JobRecord>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, profile_id, status, steps_json, result_json, error,
                    created_at, started_at, finished_at
             FROM jobs ORDER BY created_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 500) as i64], row_to_job)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    /// Updates job status, timestamps, and optional result/error payload.
    pub fn update_job_status(
        &self,
        job_id: &str,
        status: JobStatus,
        result_json: Option<&str>,
        error: Option<&str>,
        started_at: Option<i64>,
        finished_at: Option<i64>,
    ) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE jobs
             SET status = ?2,
                 result_json = COALESCE(?3, result_json),
                 error = ?4,
                 started_at = COALESCE(?5, started_at),
                 finished_at = COALESCE(?6, finished_at)
             WHERE id = ?1",
            params![
                job_id,
                status.as_str(),
                result_json,
                error,
                started_at,
                finished_at,
            ],
        )?;
        Ok(())
    }

    /// Counts jobs currently in `queued` or `running` status.
    pub fn count_active_jobs(&self) -> Result<(usize, usize), StoreError> {
        let conn = self.lock()?;
        let queued: i64 = conn.query_row(
            "SELECT COUNT(*) FROM jobs WHERE status = 'queued'",
            [],
            |r| r.get(0),
        )?;
        let running: i64 = conn.query_row(
            "SELECT COUNT(*) FROM jobs WHERE status = 'running'",
            [],
            |r| r.get(0),
        )?;
        Ok((queued.max(0) as usize, running.max(0) as usize))
    }

    /// Marks stale `queued`/`running` jobs left over from a previous server crash as `failed`.
    pub fn fail_stale_jobs(&self) -> Result<usize, StoreError> {
        let conn = self.lock()?;
        let changed = conn.execute(
            "UPDATE jobs
             SET status = 'failed',
                 error = 'server restarted before job completed',
                 finished_at = ?1
             WHERE status IN ('queued', 'running')",
            params![now_ms()],
        )?;
        Ok(changed)
    }

    // ========================================================================
    // MCP Connections (encrypted OAuth + per-profile gateway tokens)
    // ========================================================================

    /// Fetches the persisted MCP connection record for a profile, if any.
    pub fn get_mcp_connection(
        &self,
        profile_id: &str,
    ) -> Result<Option<McpConnectionRecord>, StoreError> {
        let conn = self.lock()?;
        conn.query_row(
            "SELECT profile_id, mcp_url, status, issuer, authorization_endpoint,
                    token_endpoint, registration_endpoint, resource_url, scopes,
                    client_id, client_secret_enc, access_token_enc, refresh_token_enc,
                    access_token_expires_at, gateway_token_enc, gateway_token_sha256,
                    last_error, updated_at, user_agent
             FROM mcp_connections
             WHERE profile_id = ?1",
            params![profile_id],
            row_to_mcp_connection,
        )
        .optional()
        .map_err(StoreError::Sqlite)
    }

    /// Inserts or replaces a profile's MCP connection record.
    pub fn upsert_mcp_connection(&self, rec: &McpConnectionRecord) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO mcp_connections (
                profile_id, mcp_url, status, issuer, authorization_endpoint,
                token_endpoint, registration_endpoint, resource_url, scopes,
                client_id, client_secret_enc, access_token_enc, refresh_token_enc,
                access_token_expires_at, gateway_token_enc, gateway_token_sha256,
                last_error, updated_at, user_agent
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9,
                ?10, ?11, ?12, ?13,
                ?14, ?15, ?16,
                ?17, ?18, ?19
             )
             ON CONFLICT(profile_id) DO UPDATE SET
                mcp_url = excluded.mcp_url,
                status = excluded.status,
                issuer = excluded.issuer,
                authorization_endpoint = excluded.authorization_endpoint,
                token_endpoint = excluded.token_endpoint,
                registration_endpoint = excluded.registration_endpoint,
                resource_url = excluded.resource_url,
                scopes = excluded.scopes,
                client_id = excluded.client_id,
                client_secret_enc = excluded.client_secret_enc,
                access_token_enc = excluded.access_token_enc,
                refresh_token_enc = excluded.refresh_token_enc,
                access_token_expires_at = excluded.access_token_expires_at,
                gateway_token_enc = excluded.gateway_token_enc,
                gateway_token_sha256 = excluded.gateway_token_sha256,
                last_error = excluded.last_error,
                updated_at = excluded.updated_at,
                user_agent = excluded.user_agent",
            params![
                &rec.profile_id,
                &rec.mcp_url,
                &rec.status,
                &rec.issuer,
                &rec.authorization_endpoint,
                &rec.token_endpoint,
                &rec.registration_endpoint,
                &rec.resource_url,
                &rec.scopes,
                &rec.client_id,
                &rec.client_secret_enc,
                &rec.access_token_enc,
                &rec.refresh_token_enc,
                rec.access_token_expires_at,
                &rec.gateway_token_enc,
                &rec.gateway_token_sha256,
                &rec.last_error,
                rec.updated_at,
                &rec.user_agent,
            ],
        )?;
        Ok(())
    }

    /// Updates encrypted OAuth tokens and connection status atomically.
    /// When `refresh_token_enc` is `None`, the existing refresh token is preserved.
    #[allow(clippy::too_many_arguments)]
    pub fn update_mcp_tokens(
        &self,
        profile_id: &str,
        access_token_enc: &str,
        refresh_token_enc: Option<&str>,
        access_token_expires_at: Option<i64>,
        gateway_token_enc: Option<&str>,
        gateway_token_sha256: Option<&str>,
        status: &str,
        last_error: Option<&str>,
    ) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE mcp_connections
             SET access_token_enc = ?2,
                 refresh_token_enc = COALESCE(?3, refresh_token_enc),
                 access_token_expires_at = ?4,
                 gateway_token_enc = COALESCE(?5, gateway_token_enc),
                 gateway_token_sha256 = COALESCE(?6, gateway_token_sha256),
                 status = ?7,
                 last_error = ?8,
                 updated_at = ?9
             WHERE profile_id = ?1",
            params![
                profile_id,
                access_token_enc,
                refresh_token_enc,
                access_token_expires_at,
                gateway_token_enc,
                gateway_token_sha256,
                status,
                last_error,
                Utc::now().timestamp(),
            ],
        )?;
        Ok(())
    }

    /// Updates the status and `last_error` of a profile's MCP connection.
    pub fn update_mcp_status(
        &self,
        profile_id: &str,
        status: &str,
        last_error: Option<&str>,
    ) -> Result<(), StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "UPDATE mcp_connections
             SET status = ?2,
                 last_error = ?3,
                 updated_at = ?4
             WHERE profile_id = ?1",
            params![profile_id, status, last_error, Utc::now().timestamp()],
        )?;
        Ok(())
    }

    /// Rotates the per-profile encrypted gateway token and its SHA-256 digest.
    pub fn update_mcp_gateway_token(
        &self,
        profile_id: &str,
        gateway_token_enc: &str,
        gateway_token_sha256: &str,
    ) -> Result<bool, StoreError> {
        let conn = self.lock()?;
        let changed = conn.execute(
            "UPDATE mcp_connections
             SET gateway_token_enc = ?2,
                 gateway_token_sha256 = ?3,
                 updated_at = ?4
             WHERE profile_id = ?1",
            params![
                profile_id,
                gateway_token_enc,
                gateway_token_sha256,
                Utc::now().timestamp()
            ],
        )?;
        Ok(changed > 0)
    }

    /// Deletes a profile's MCP connection record (including all OAuth & gateway tokens).
    pub fn delete_mcp_connection(&self, profile_id: &str) -> Result<bool, StoreError> {
        let conn = self.lock()?;
        let changed = conn.execute(
            "DELETE FROM mcp_connections WHERE profile_id = ?1",
            params![profile_id],
        )?;
        Ok(changed > 0)
    }
}

/// Persisted per-profile MCP OAuth + gateway state stored in `mcp_connections`.
///
/// All encrypted fields and token hashes are masked in `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct McpConnectionRecord {
    pub profile_id: String,
    pub mcp_url: String,
    pub status: String,
    pub issuer: Option<String>,
    pub authorization_endpoint: Option<String>,
    pub token_endpoint: Option<String>,
    pub registration_endpoint: Option<String>,
    pub resource_url: Option<String>,
    pub scopes: Option<String>,
    pub client_id: Option<String>,
    pub client_secret_enc: Option<String>,
    pub access_token_enc: Option<String>,
    pub refresh_token_enc: Option<String>,
    pub access_token_expires_at: Option<i64>,
    pub gateway_token_enc: Option<String>,
    pub gateway_token_sha256: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: i64,
    pub user_agent: Option<String>,
}

impl std::fmt::Debug for McpConnectionRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpConnectionRecord")
            .field("profile_id", &self.profile_id)
            .field("mcp_url", &self.mcp_url)
            .field("status", &self.status)
            .field("issuer", &self.issuer)
            .field("client_id", &self.client_id)
            .field("user_agent", &self.user_agent)
            .field("has_client_secret", &self.client_secret_enc.is_some())
            .field("has_access_token", &self.access_token_enc.is_some())
            .field("has_refresh_token", &self.refresh_token_enc.is_some())
            .field("access_token_expires_at", &self.access_token_expires_at)
            .field("has_gateway_token", &self.gateway_token_enc.is_some())
            .field("last_error", &self.last_error)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

fn row_to_mcp_connection(row: &Row<'_>) -> rusqlite::Result<McpConnectionRecord> {
    Ok(McpConnectionRecord {
        profile_id: row.get(0)?,
        mcp_url: row.get(1)?,
        status: row.get(2)?,
        issuer: row.get(3)?,
        authorization_endpoint: row.get(4)?,
        token_endpoint: row.get(5)?,
        registration_endpoint: row.get(6)?,
        resource_url: row.get(7)?,
        scopes: row.get(8)?,
        client_id: row.get(9)?,
        client_secret_enc: row.get(10)?,
        access_token_enc: row.get(11)?,
        refresh_token_enc: row.get(12)?,
        access_token_expires_at: row.get(13)?,
        gateway_token_enc: row.get(14)?,
        gateway_token_sha256: row.get(15)?,
        last_error: row.get(16)?,
        updated_at: row.get(17)?,
        user_agent: row.get(18)?,
    })
}

fn row_to_job(row: &Row<'_>) -> rusqlite::Result<JobRecord> {
    let status_raw: String = row.get(2)?;
    Ok(JobRecord {
        id: row.get(0)?,
        profile_id: row.get(1)?,
        status: JobStatus::from_db_str(&status_raw),
        steps_json: row.get(3)?,
        result_json: row.get(4)?,
        error: row.get(5)?,
        created_at: row.get(6)?,
        started_at: row.get(7)?,
        finished_at: row.get(8)?,
    })
}

// ============================================================================
// Internal SQL & Filesystem Helpers
// ============================================================================

const PROFILE_SELECT_COLS: &str = "
    rowid, id, custom_no, name, group_name, tags_json, notes,
    proxy_json, proxy_error, last_proxy_check_json,
    fingerprint_json, fp_expected_json, fp_observed_json, fp_verdict_json,
    webrtc_policy, keep_open, extensions_json,
    trashed_at, created_at, updated_at, last_open_at
";

fn proxy_error_from_check(result: &ProxyCheckResult) -> Option<String> {
    if result.status == ProxyStatus::Failed && is_fatal_proxy_failure(result.failure_reason) {
        let msg = result.diagnostic_message.trim();
        if !msg.is_empty() {
            Some(msg.to_owned())
        } else {
            Some(result.failure_reason.map_or_else(
                || "Ошибка проверки прокси".to_owned(),
                |r| r.user_message_ru().to_owned(),
            ))
        }
    } else {
        None
    }
}

fn profile_row_exists(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM profiles WHERE id = ?1", params![id], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(found.is_some())
}

fn encode_proxy_json(
    proxy: Option<&ProxySpec>,
    crypto: Option<&McpCrypto>,
) -> Result<Option<String>, StoreError> {
    let Some(spec) = proxy else {
        return Ok(None);
    };
    let plain = serde_json::to_string(spec)?;
    match crypto {
        Some(c) => {
            let encrypted = c
                .encrypt(&plain)
                .map_err(|e| StoreError::Encryption(e.to_string()))?;
            Ok(Some(format!("{PROXY_ENC_PREFIX}{encrypted}")))
        }
        None => Ok(Some(plain)),
    }
}

fn decode_proxy_json(
    raw: Option<&str>,
    crypto: Option<&McpCrypto>,
) -> Result<Option<ProxySpec>, StoreError> {
    let Some(raw_str) = raw else {
        return Ok(None);
    };
    let plain = if let Some(inner) = raw_str.strip_prefix(PROXY_ENC_PREFIX) {
        let Some(c) = crypto else {
            return Err(StoreError::Encryption(
                "encrypted proxy_json (enc:v1:...) found in database, but ANTIDEBOT_ENCRYPTION_KEY is not configured"
                    .to_owned(),
            ));
        };
        c.decrypt(inner)
            .map_err(|e| StoreError::Encryption(format!("failed to decrypt proxy_json: {e}")))?
    } else {
        raw_str.to_owned()
    };
    let spec: ProxySpec = serde_json::from_str(&plain)?;
    Ok(Some(spec))
}

fn fetch_profile_by_id(
    conn: &Connection,
    id: &str,
    crypto: Option<&McpCrypto>,
) -> Result<Option<Profile>, StoreError> {
    let sql = format!("SELECT {PROFILE_SELECT_COLS} FROM profiles WHERE id = ?1");
    let raw_opt = conn
        .query_row(&sql, params![id], row_to_raw_profile)
        .optional()
        .map_err(StoreError::Sqlite)?;
    raw_opt.map(|r| r.into_profile(crypto)).transpose()
}

struct RawProfileRow {
    serial: i64,
    id: String,
    custom_no: Option<String>,
    name: String,
    group_name: String,
    tags: Vec<String>,
    notes: String,
    proxy_json: Option<String>,
    proxy_error: Option<String>,
    last_proxy_check: Option<ProxyCheckResult>,
    fingerprint: FingerprintConfig,
    fp_expected: Option<ObservedFingerprint>,
    fp_observed: Option<ObservedFingerprint>,
    fp_verdict: Option<FingerprintVerdict>,
    webrtc_policy: WebRtcPolicy,
    keep_open: bool,
    extensions: Vec<String>,
    trashed_at: i64,
    created_at: i64,
    updated_at: i64,
    last_open_at: Option<i64>,
}

impl RawProfileRow {
    fn into_profile(self, crypto: Option<&McpCrypto>) -> Result<Profile, StoreError> {
        let proxy = decode_proxy_json(self.proxy_json.as_deref(), crypto)?;
        Ok(Profile {
            id: self.id,
            serial: self.serial,
            custom_no: self.custom_no,
            name: self.name,
            group_name: self.group_name,
            tags: self.tags,
            notes: self.notes,
            proxy,
            proxy_error: self.proxy_error,
            last_proxy_check: self.last_proxy_check,
            fingerprint: self.fingerprint,
            fp_expected: self.fp_expected,
            fp_observed: self.fp_observed,
            fp_verdict: self.fp_verdict,
            webrtc_policy: self.webrtc_policy,
            keep_open: self.keep_open,
            extensions: self.extensions,
            trashed_at: self.trashed_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_open_at: self.last_open_at,
        })
    }
}

fn row_to_raw_profile(row: &Row<'_>) -> rusqlite::Result<RawProfileRow> {
    let serial: i64 = row.get(0)?;
    let id: String = row.get(1)?;
    let custom_no: Option<String> = row.get(2)?;
    let name: String = row.get(3)?;
    let group_name: String = row.get(4)?;
    let tags_json: String = row.get(5)?;
    let notes: String = row.get(6)?;
    let proxy_json: Option<String> = row.get(7)?;
    let proxy_error: Option<String> = row.get(8)?;
    let last_proxy_check_json: Option<String> = row.get(9)?;
    let fingerprint_json: String = row.get(10)?;
    let fp_expected_json: Option<String> = row.get(11)?;
    let fp_observed_json: Option<String> = row.get(12)?;
    let fp_verdict_json: Option<String> = row.get(13)?;
    let webrtc_policy_str: String = row.get(14)?;
    let keep_open: i64 = row.get(15)?;
    let extensions_json: String = row.get(16)?;
    let trashed_at: i64 = row.get(17)?;
    let created_at: i64 = row.get(18)?;
    let updated_at: i64 = row.get(19)?;
    let last_open_at: Option<i64> = row.get(20)?;

    let tags: Vec<String> = parse_json_col(&tags_json, 5)?;
    let last_proxy_check: Option<ProxyCheckResult> = last_proxy_check_json
        .as_deref()
        .map(|s| parse_json_col(s, 9))
        .transpose()?;
    let fingerprint: FingerprintConfig = parse_json_col(&fingerprint_json, 10)?;
    let fp_expected: Option<ObservedFingerprint> = fp_expected_json
        .as_deref()
        .map(|s| parse_json_col(s, 11))
        .transpose()?;
    let fp_observed: Option<ObservedFingerprint> = fp_observed_json
        .as_deref()
        .map(|s| parse_json_col(s, 12))
        .transpose()?;
    let fp_verdict: Option<FingerprintVerdict> = fp_verdict_json
        .as_deref()
        .map(|s| parse_json_col(s, 13))
        .transpose()?;
    let webrtc_policy = deserialize_webrtc_policy(&webrtc_policy_str);
    let extensions: Vec<String> = parse_json_col(&extensions_json, 16)?;

    Ok(RawProfileRow {
        serial,
        id,
        custom_no,
        name,
        group_name,
        tags,
        notes,
        proxy_json,
        proxy_error,
        last_proxy_check,
        fingerprint,
        fp_expected,
        fp_observed,
        fp_verdict,
        webrtc_policy,
        keep_open: keep_open != 0,
        extensions,
        trashed_at,
        created_at,
        updated_at,
        last_open_at,
    })
}

fn row_to_group(row: &Row<'_>) -> rusqlite::Result<GroupRecord> {
    let ext_json: String = row.get(3)?;
    let extension_defaults: Vec<String> = parse_json_col(&ext_json, 3)?;
    Ok(GroupRecord {
        name: row.get(0)?,
        parent_name: row.get(1)?,
        label: row.get(2)?,
        extension_defaults,
        created_at: row.get(4)?,
    })
}

fn row_to_launch(row: &Row<'_>) -> rusqlite::Result<LaunchRecord> {
    let pid_i64: i64 = row.get(1)?;
    let debug_port_i64: i64 = row.get(2)?;
    let relay_port_i64: Option<i64> = row.get(3)?;
    let headless_i64: i64 = row.get(11)?;
    Ok(LaunchRecord {
        profile_id: row.get(0)?,
        pid: u32::try_from(pid_i64).unwrap_or(0),
        debug_port: u16::try_from(debug_port_i64).unwrap_or(0),
        relay_port: relay_port_i64.and_then(|v| u16::try_from(v).ok()),
        ws_url: row.get(4)?,
        started_at: row.get(5)?,
        binary_path: row.get(6)?,
        binary_sha256: row.get(7)?,
        user_data_dir: row.get(8)?,
        persona_digest: row.get(9)?,
        persona_json: row.get(10)?,
        headless: headless_i64 != 0,
    })
}

fn parse_json_col<T: serde::de::DeserializeOwned>(
    raw: &str,
    col_idx: usize,
) -> rusqlite::Result<T> {
    serde_json::from_str(raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(
            col_idx,
            rusqlite::types::Type::Text,
            Box::new(err),
        )
    })
}

fn ensure_group_exists(conn: &Connection, name: &str, now: i64) -> Result<(), StoreError> {
    conn.execute(
        "INSERT OR IGNORE INTO groups (name, parent_name, label, extension_defaults_json, created_at)
         VALUES (?1, NULL, ?1, '[]', ?2)",
        params![name, now],
    )?;
    Ok(())
}

fn copy_profile_dir_excluding(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_name = entry.file_name();
        if let Some(name_str) = file_name.to_str() {
            if is_excluded_clone_entry(name_str) {
                continue;
            }
        }

        // `DirEntry::file_type` uses `lstat` on Unix and does NOT follow symlinks.
        let ft = entry.file_type()?;
        let src_path = entry.path();
        let dst_path = dst.join(&file_name);

        if ft.is_dir() {
            copy_profile_dir_excluding(&src_path, &dst_path)?;
        } else if ft.is_file() {
            std::fs::copy(&src_path, &dst_path)?;
        }
        // Symlinks and special files (e.g. sockets) are skipped for safety.
    }
    Ok(())
}

/// Removes a file, symlink, or directory tree at `path`; a missing path is not an error.
fn remove_path_any(path: &Path) -> Result<(), std::io::Error> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn is_excluded_clone_entry(name: &str) -> bool {
    CLONE_EXCLUDED_NAMES.contains(&name)
}

fn serialize_webrtc_policy(policy: WebRtcPolicy) -> Result<String, StoreError> {
    let quoted = serde_json::to_string(&policy)?;
    Ok(quoted.trim_matches('"').to_owned())
}

fn deserialize_webrtc_policy(raw: &str) -> WebRtcPolicy {
    match raw {
        "disable_non_proxied_udp" => WebRtcPolicy::DisableNonProxiedUdp,
        "default_public_interface_only" => WebRtcPolicy::DefaultPublicInterfaceOnly,
        "disabled" => WebRtcPolicy::Disabled,
        _ => WebRtcPolicy::DisableNonProxiedUdp,
    }
}

fn clean_opt_string(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn clean_string_list(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn bool_to_int(v: bool) -> i64 {
    if v {
        1
    } else {
        0
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        PlatformOs, ProxyScheme, ProxyStatus, RedactedString, ThemePreference,
    };
    use std::path::PathBuf;
    use uuid::Uuid;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "antidebrowser-{prefix}-{}",
                Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn store_is_send_and_sync_for_tauri_state() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Store>();
    }

    #[test]
    fn file_store_sets_wal_mode_and_survives_reopen() {
        let tmp = TempDirGuard::new("store-wal");
        let db_path = tmp.path().join("nested/antidebrowser.sqlite");

        {
            let store = Store::open(&db_path).expect("open file store");
            let mode: String = {
                let conn = store.lock().unwrap();
                conn.query_row("PRAGMA journal_mode;", [], |row| row.get(0))
                    .unwrap()
            };
            assert_eq!(mode.to_lowercase(), "wal");

            store
                .create_profile(
                    ProfileCreateInput {
                        id: Some("p_aabbccddeeff".to_owned()),
                        name: "Persisted Profile".to_owned(),
                        ..ProfileCreateInput::default()
                    },
                    136,
                    8,
                )
                .unwrap();
        }

        // Reopen existing DB: idempotent migrations and preserved rows.
        let reopened = Store::open(&db_path).expect("reopen file store");
        let p = reopened
            .get_profile("p_aabbccddeeff")
            .unwrap()
            .expect("profile should persist");
        assert_eq!(p.name, "Persisted Profile");
        assert_eq!(p.serial, 1);
    }

    #[test]
    fn profile_crud_preserves_rowid_stability_and_supports_filtering() {
        let store = Store::open_in_memory().unwrap();

        let p1 = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_111111111111".to_owned()),
                    custom_no: Some("ACC-01".to_owned()),
                    name: "Alpha Ads".to_owned(),
                    group_name: "Clients".to_owned(),
                    tags: vec!["google".to_owned(), "warm".to_owned(), "google".to_owned()],
                    notes: "High trust account".to_owned(),
                    proxy: Some(ProxySpec {
                        scheme: ProxyScheme::Socks5,
                        host: "eu-proxy.example.com".to_owned(),
                        port: 1080,
                        username: "usr".to_owned(),
                        password: RedactedString::new("secret"),
                    }),
                    platform_os: Some(PlatformOs::MacOs),
                    keep_open: true,
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        let original_serial = p1.serial;
        assert_eq!(p1.tags, vec!["google", "warm"]);

        // create_profile with an existing ID must be rejected instead of overwriting the profile.
        let duplicate_err = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_111111111111".to_owned()),
                    custom_no: Some("ACC-01".to_owned()),
                    name: "Alpha Ads v2".to_owned(),
                    group_name: "Clients".to_owned(),
                    tags: vec!["google".to_owned(), "warm".to_owned()],
                    notes: "High trust account".to_owned(),
                    proxy: p1.proxy.clone(),
                    platform_os: Some(PlatformOs::MacOs),
                    keep_open: true,
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap_err();
        assert!(matches!(duplicate_err, StoreError::AlreadyExists(ref id) if id == "p_111111111111"));
        let p1_after_duplicate = store.get_profile(&p1.id).unwrap().unwrap();
        assert_eq!(p1_after_duplicate.serial, original_serial);
        assert_eq!(p1_after_duplicate.name, p1.name);

        // Update must also preserve serial.
        let p1_updated = store
            .update_profile(
                &p1.id,
                ProfileUpdateInput {
                    notes: Some("Updated notes for search".to_owned()),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert_eq!(p1_updated.serial, original_serial);

        let _p2 = store
            .create_profile(
                ProfileCreateInput {
                    name: "Beta Social".to_owned(),
                    group_name: "Personal".to_owned(),
                    tags: vec!["meta".to_owned()],
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        // Filter by query across name, notes, tags, group_name, proxy host, custom_no.
        for q in [
            "alpha",
            "updated notes",
            "warm",
            "clients",
            "eu-proxy.example.com",
            "acc-01",
        ] {
            let found = store
                .list_profiles(&ProfileListFilter {
                    query: Some(q.to_owned()),
                    ..ProfileListFilter::default()
                })
                .unwrap();
            assert_eq!(found.len(), 1, "query '{q}' should match p1");
            assert_eq!(found[0].id, p1.id);
        }

        // Filter by keep_open_only and tag.
        let keep_open = store.list_keep_open_profiles().unwrap();
        assert_eq!(keep_open.len(), 1);
        assert_eq!(keep_open[0].id, p1.id);

        let by_tag = store
            .list_profiles(&ProfileListFilter {
                tag: Some("META".to_owned()),
                ..ProfileListFilter::default()
            })
            .unwrap();
        assert_eq!(by_tag.len(), 1);
        assert_eq!(by_tag[0].name, "Beta Social");
    }

    #[test]
    fn trash_restore_and_purge_enforce_safety_invariants() {
        let tmp = TempDirGuard::new("store-trash");
        let profiles_root = tmp.path().join("profiles");
        let store = Store::open_in_memory().unwrap();

        let p = store
            .create_profile(
                ProfileCreateInput {
                    name: "Disposable".to_owned(),
                    group_name: "TempGroup".to_owned(),
                    keep_open: true,
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let profile_dir = resolve_profile_dir(&profiles_root, &p.id).unwrap();
        std::fs::create_dir_all(profile_dir.join("Default")).unwrap();
        std::fs::write(profile_dir.join("Default/Cookies"), b"cookie-bytes").unwrap();

        // Trash resets keep_open, preserves user_data_dir, hides from default list.
        let trashed = store.trash_profile(&p.id).unwrap();
        assert!(trashed.trashed_at > 0);
        assert!(!trashed.keep_open);
        assert!(profile_dir.join("Default/Cookies").exists());
        assert!(store
            .list_profiles(&ProfileListFilter::default())
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .list_profiles(&ProfileListFilter {
                    trashed_only: true,
                    ..ProfileListFilter::default()
                })
                .unwrap()
                .len(),
            1
        );

        // Editing a trashed profile is forbidden!
        let edit_err = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    name: Some("Should Fail".to_owned()),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap_err();
        assert!(matches!(edit_err, StoreError::ProfileTrashed(_)));

        // Delete the group while profile is trashed, then restore: restore must re-register the group!
        store.delete_group("TempGroup").unwrap();
        assert!(!store
            .list_groups()
            .unwrap()
            .iter()
            .any(|g| g.name == "TempGroup"));

        let restored = store.restore_profile(&p.id).unwrap();
        assert_eq!(restored.trashed_at, 0);
        assert_eq!(restored.group_name, "TempGroup");
        assert!(store
            .list_groups()
            .unwrap()
            .iter()
            .any(|g| g.name == "TempGroup"));

        // Move back to trash before purge check.
        store.trash_profile(&p.id).unwrap();

        // Add a launch record for p to verify purge cleans both launches & profiles.
        store
            .upsert_launch(&LaunchRecord {
                profile_id: p.id.clone(),
                pid: 1234,
                debug_port: 9333,
                relay_port: Some(18080),
                ws_url: "ws://127.0.0.1:9333/devtools/browser/1".to_owned(),
                started_at: 1000,
                binary_path: "/bin/chromium".to_owned(),
                binary_sha256: "abc".to_owned(),
                user_data_dir: profile_dir.to_string_lossy().into_owned(),
                persona_digest: "deadbeef".to_owned(),
                persona_json: "{}".to_owned(),
                headless: false,
            })
            .unwrap();

        // Purge blocked when profile is busy/running.
        let busy_err = store.purge_profile(&p.id, &profiles_root, true).unwrap_err();
        assert!(matches!(busy_err, StoreError::ProfileBusy(_)));
        assert!(profile_dir.exists());

        // Purge succeeds when not blocked: removes user_data_dir, launches, and profile.
        store.purge_profile(&p.id, &profiles_root, false).unwrap();
        assert!(!profile_dir.exists());
        assert!(store.get_profile(&p.id).unwrap().is_none());
        assert!(store.get_launch(&p.id).unwrap().is_none());
    }

    #[test]
    fn clone_profile_supports_settings_only_and_session_data_excluding_locks_and_caches() {
        let tmp = TempDirGuard::new("store-clone");
        let profiles_root = tmp.path().join("profiles");
        let store = Store::open_in_memory().unwrap();

        let src = store
            .create_profile(
                ProfileCreateInput {
                    name: "Master Profile".to_owned(),
                    group_name: "Team".to_owned(),
                    tags: vec!["vip".to_owned()],
                    notes: "Keep cookies".to_owned(),
                    keep_open: true,
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        // Populate realistic user_data_dir including excluded locks & caches.
        let src_dir = resolve_profile_dir(&profiles_root, &src.id).unwrap();
        std::fs::create_dir_all(src_dir.join("Default/Network")).unwrap();
        std::fs::create_dir_all(src_dir.join("Default/GPUCache")).unwrap();
        std::fs::create_dir_all(src_dir.join("Default/Service Worker/CacheStorage")).unwrap();
        std::fs::create_dir_all(src_dir.join("Default/Code Cache")).unwrap();
        std::fs::create_dir_all(src_dir.join("Default/Cache")).unwrap();
        std::fs::create_dir_all(src_dir.join("GrShaderCache")).unwrap();
        std::fs::create_dir_all(src_dir.join("component_crx_cache")).unwrap();

        std::fs::write(src_dir.join("Default/Network/Cookies"), b"session-cookie").unwrap();
        std::fs::write(src_dir.join("Default/Preferences"), b"{}").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("hostname-99999", src_dir.join("SingletonLock")).unwrap();
        #[cfg(not(unix))]
        std::fs::write(src_dir.join("SingletonLock"), b"lock").unwrap();
        std::fs::write(src_dir.join("SingletonCookie"), b"cookie").unwrap();
        std::fs::write(src_dir.join("Default/GPUCache/data_0"), b"gpu").unwrap();
        std::fs::write(
            src_dir.join("Default/Service Worker/CacheStorage/blob"),
            b"sw",
        )
        .unwrap();
        std::fs::write(src_dir.join("Default/Code Cache/js"), b"cc").unwrap();
        std::fs::write(src_dir.join("Default/Cache/http"), b"c").unwrap();
        std::fs::write(src_dir.join("GrShaderCache/shader"), b"s").unwrap();

        // 1. SettingsOnly clone: works even when running, does not copy user_data_dir, gets new seed!
        let clone_settings = store
            .clone_profile(
                &src.id,
                None,
                CloneMode::SettingsOnly,
                &profiles_root,
                true,
                136,
                8,
            )
            .unwrap();
        assert_ne!(clone_settings.id, src.id);
        assert_ne!(clone_settings.fingerprint.seed, src.fingerprint.seed);
        assert_eq!(clone_settings.name, "Master Profile (Copy)");
        assert!(!clone_settings.keep_open);
        assert_eq!(clone_settings.trashed_at, 0);
        assert_eq!(clone_settings.group_name, "Team");
        assert_eq!(clone_settings.tags, vec!["vip"]);
        assert!(!resolve_profile_dir(&profiles_root, &clone_settings.id)
            .unwrap()
            .exists());

        // 2. WithSessionData clone while running -> ProfileBusy!
        let busy = store
            .clone_profile(
                &src.id,
                Some("Running Clone".to_owned()),
                CloneMode::WithSessionData,
                &profiles_root,
                true,
                136,
                8,
            )
            .unwrap_err();
        assert!(matches!(busy, StoreError::ProfileBusy(_)));

        // 3. WithSessionData clone while stopped -> copies session files, skips locks & caches!
        let clone_session = store
            .clone_profile(
                &src.id,
                Some("Full Clone".to_owned()),
                CloneMode::WithSessionData,
                &profiles_root,
                false,
                136,
                8,
            )
            .unwrap();
        assert_ne!(clone_session.id, src.id);
        assert_ne!(clone_session.fingerprint.seed, src.fingerprint.seed);
        assert_eq!(clone_session.name, "Full Clone");
        assert!(!clone_session.keep_open);

        let dst_dir = resolve_profile_dir(&profiles_root, &clone_session.id).unwrap();
        assert_eq!(
            std::fs::read(dst_dir.join("Default/Network/Cookies")).unwrap(),
            b"session-cookie"
        );
        assert_eq!(std::fs::read(dst_dir.join("Default/Preferences")).unwrap(), b"{}");

        // Excluded files/dirs must NOT exist in clone!
        assert!(!dst_dir.join("SingletonLock").exists());
        assert!(!dst_dir.join("SingletonCookie").exists());
        assert!(!dst_dir.join("Default/GPUCache").exists());
        // Service Worker registrations are session data and must survive cloning.
        assert!(dst_dir.join("Default/Service Worker/CacheStorage/blob").exists());
        assert!(!dst_dir.join("Default/Code Cache").exists());
        assert!(!dst_dir.join("Default/Cache").exists());
        assert!(!dst_dir.join("GrShaderCache").exists());
        assert!(!dst_dir.join("component_crx_cache").exists());
    }

    #[test]
    fn groups_hierarchy_rename_and_delete_protection_work() {
        let store = Store::open_in_memory().unwrap();

        let parent = store
            .create_group("Work", None, Some("Work Folder"), vec!["ext1".to_owned()])
            .unwrap();
        assert_eq!(parent.name, "Work");
        let child = store
            .create_group("Work/Ads", Some("Work"), None, vec![])
            .unwrap();
        assert_eq!(child.parent_name.as_deref(), Some("Work"));

        let prof = store
            .create_profile(
                ProfileCreateInput {
                    name: "Ad Account".to_owned(),
                    group_name: "Work".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        // Deleting parent with children must fail.
        let del_err = store.delete_group("Work").unwrap_err();
        assert!(matches!(del_err, StoreError::GroupHasChildren(_)));

        // Rename parent updates both child.parent_name and profile.group_name.
        store
            .rename_group("Work", "Agency", Some("Agency Root"))
            .unwrap();
        let groups = store.list_groups().unwrap();
        let child_after = groups.iter().find(|g| g.name == "Work/Ads").unwrap();
        assert_eq!(child_after.parent_name.as_deref(), Some("Agency"));
        assert_eq!(
            store.get_profile(&prof.id).unwrap().unwrap().group_name,
            "Agency"
        );

        // Delete leaf child, then delete parent -> profile becomes ungrouped ("").
        store.delete_group("Work/Ads").unwrap();
        store.delete_group("Agency").unwrap();
        assert_eq!(store.get_profile(&prof.id).unwrap().unwrap().group_name, "");
    }

    #[test]
    fn proxy_check_attestation_launches_extensions_and_settings_round_trip() {
        let store = Store::open_in_memory().unwrap();
        let p = store
            .create_profile(
                ProfileCreateInput {
                    name: "Ops Profile".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let check = ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "OK".to_owned(),
            exit_ip: Some("203.0.113.42".to_owned()),
            direct_ip: Some("198.51.100.1".to_owned()),
            rotating: false,
            latency_ms: Some(115),
            geo: None,
            attempts: vec![],
            checked_at: 1_700_000_000_000,
            udp_supported: None,
        };
        let p = store.save_proxy_check(&p.id, &check).unwrap();
        assert_eq!(p.last_proxy_check.as_ref(), Some(&check));

        let obs = ObservedFingerprint {
            canvas: Some("c1".to_owned()),
            audio: Some("a1".to_owned()),
            platform: Some("MacIntel".to_owned()),
            ..ObservedFingerprint::default()
        };
        let verdict = FingerprintVerdict {
            matched: true,
            mismatches: vec![],
            checked_at: 1_700_000_000_123,
        };
        let p = store
            .save_fingerprint_attestation(&p.id, Some(&obs), Some(&obs), Some(&verdict))
            .unwrap();
        assert_eq!(p.fp_verdict.as_ref(), Some(&verdict));

        let ts = store.touch_last_open(&p.id).unwrap();
        assert_eq!(store.get_profile(&p.id).unwrap().unwrap().last_open_at, Some(ts));

        // Extensions CRUD
        let ext = ExtensionRecord {
            id: "ext_ublock".to_owned(),
            name: "uBlock Origin".to_owned(),
            extension_id: "cjpalhdlnbpafiamejdnhcphjbkeiagm".to_owned(),
            load_dir: "/tmp/ext/ublock".to_owned(),
            source: "cws".to_owned(),
            created_at: 100,
        };
        store.upsert_extension(&ext).unwrap();
        assert_eq!(store.list_extensions().unwrap(), vec![ext.clone()]);
        store.delete_extension(&ext.id).unwrap();
        assert!(store.list_extensions().unwrap().is_empty());

        // Settings defaults & save
        let defaults = store.get_settings("/Users/test/AppSupport").unwrap();
        assert_eq!(defaults.data_dir, "/Users/test/AppSupport");
        assert_eq!(defaults.theme, ThemePreference::System);

        let updated_settings = AppSettings {
            theme: ThemePreference::Dark,
            active_runtime_id: Some("cft-136".to_owned()),
            custom_chromium_path: Some("/Applications/Chromium.app".to_owned()),
            auto_start_keep_open: false,
            default_webrtc_policy: WebRtcPolicy::DefaultPublicInterfaceOnly,
            data_dir: "/Users/test/CustomData".to_owned(),
        };
        store.save_settings(&updated_settings).unwrap();
        assert_eq!(
            store.get_settings("/Users/test/AppSupport").unwrap(),
            updated_settings
        );
    }

    #[test]
    fn delete_extension_removes_dangling_references_from_profiles() {
        let store = Store::open_in_memory().unwrap();

        let ext_a = ExtensionRecord {
            id: "ext_alpha".to_owned(),
            name: "Alpha Extension".to_owned(),
            extension_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            load_dir: "/tmp/ext/alpha".to_owned(),
            source: "webstore:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
            created_at: 100,
        };
        let ext_b = ExtensionRecord {
            id: "ext_beta".to_owned(),
            name: "Beta Extension".to_owned(),
            extension_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            load_dir: "/tmp/ext/beta".to_owned(),
            source: "zip:/tmp/beta.zip".to_owned(),
            created_at: 200,
        };
        store.upsert_extension(&ext_a).unwrap();
        store.upsert_extension(&ext_b).unwrap();

        store
            .create_group(
                "Marketing",
                None,
                None,
                vec![ext_a.id.clone(), ext_b.id.clone()],
            )
            .unwrap();

        let p_both = store
            .create_profile(
                ProfileCreateInput {
                    name: "Both Extensions".to_owned(),
                    group_name: "Marketing".to_owned(),
                    extensions: vec![ext_a.id.clone(), ext_b.id.clone()],
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let p_only_a = store
            .create_profile(
                ProfileCreateInput {
                    name: "Only Alpha".to_owned(),
                    extensions: vec![ext_a.id.clone()],
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let p_only_b = store
            .create_profile(
                ProfileCreateInput {
                    name: "Only Beta".to_owned(),
                    extensions: vec![ext_b.id.clone()],
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let p_trashed = store
            .create_profile(
                ProfileCreateInput {
                    name: "Trashed Alpha".to_owned(),
                    extensions: vec![ext_a.id.clone(), ext_b.id.clone()],
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        store.trash_profile(&p_trashed.id).unwrap();

        // Deleting ext_a must remove its ID from every profile and group default.
        store.delete_extension(&ext_a.id).unwrap();

        let remaining_exts = store.list_extensions().unwrap();
        assert_eq!(remaining_exts, vec![ext_b.clone()]);

        assert_eq!(
            store.get_profile(&p_both.id).unwrap().unwrap().extensions,
            vec![ext_b.id.clone()]
        );
        assert!(store
            .get_profile(&p_only_a.id)
            .unwrap()
            .unwrap()
            .extensions
            .is_empty());
        assert_eq!(
            store.get_profile(&p_only_b.id).unwrap().unwrap().extensions,
            vec![ext_b.id.clone()]
        );
        assert_eq!(
            store.get_profile(&p_trashed.id).unwrap().unwrap().extensions,
            vec![ext_b.id.clone()]
        );

        let group = store
            .list_groups()
            .unwrap()
            .into_iter()
            .find(|g| g.name == "Marketing")
            .unwrap();
        assert_eq!(group.extension_defaults, vec![ext_b.id]);
    }

    #[test]
    fn update_profile_resets_last_proxy_check_on_proxy_change_and_preserves_on_notes_update() {
        let store = Store::open_in_memory().unwrap();

        let proxy_a = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "de-proxy.example.com".to_owned(),
            port: 1080,
            username: "user1".to_owned(),
            password: RedactedString::new("pass1"),
        };

        let p = store
            .create_profile(
                ProfileCreateInput {
                    name: "GeoIP Profile".to_owned(),
                    proxy: Some(proxy_a.clone()),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();

        let check = ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "OK".to_owned(),
            exit_ip: Some("91.64.218.73".to_owned()),
            direct_ip: None,
            rotating: false,
            latency_ms: Some(70),
            geo: None,
            attempts: vec![],
            checked_at: 1_700_000_000_000,
            udp_supported: None,
        };
        let p = store.save_proxy_check(&p.id, &check).unwrap();
        assert_eq!(p.last_proxy_check.as_ref(), Some(&check));

        // Updating only notes must preserve last_proxy_check.
        let p_notes = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    notes: Some("Updated comment".to_owned()),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert_eq!(p_notes.last_proxy_check.as_ref(), Some(&check));

        // Updating with equivalent proxy identity (uppercase host) must preserve last_proxy_check.
        let proxy_a_upper = ProxySpec {
            host: "DE-PROXY.EXAMPLE.COM".to_owned(),
            ..proxy_a.clone()
        };
        let p_same = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    proxy: Some(proxy_a_upper),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert_eq!(p_same.last_proxy_check.as_ref(), Some(&check));

        // Changing password/host/port/scheme changes proxy_identity_key -> must reset last_proxy_check.
        let proxy_b = ProxySpec {
            password: RedactedString::new("pass2"),
            ..proxy_a
        };
        let p_changed = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    proxy: Some(proxy_b),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert!(p_changed.last_proxy_check.is_none());

        // Saving check again and then clearing proxy -> must also reset last_proxy_check.
        store.save_proxy_check(&p.id, &check).unwrap();
        let p_cleared = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    clear_proxy: true,
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert!(p_cleared.proxy.is_none());
        assert!(p_cleared.last_proxy_check.is_none());
    }

    fn sample_proxy() -> ProxySpec {
        ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "de-proxy.example.com".to_owned(),
            port: 1080,
            username: "user1".to_owned(),
            password: RedactedString::new("pass1"),
        }
    }

    fn sample_check(exit_ip: &str) -> ProxyCheckResult {
        ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "OK".to_owned(),
            exit_ip: Some(exit_ip.to_owned()),
            direct_ip: None,
            rotating: false,
            latency_ms: Some(70),
            geo: None,
            attempts: vec![],
            checked_at: 1_700_000_000_000,
            udp_supported: None,
        }
    }

    #[test]
    fn update_profile_resets_attestation_when_fingerprint_changes() {
        let store = Store::open_in_memory().unwrap();
        let p = store
            .create_profile(
                ProfileCreateInput {
                    name: "Attested".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        let observed = ObservedFingerprint {
            timezone: Some("Europe/Berlin".to_owned()),
            ..ObservedFingerprint::default()
        };
        let verdict = FingerprintVerdict {
            matched: true,
            mismatches: vec![],
            checked_at: 1,
        };
        store
            .save_fingerprint_attestation(&p.id, Some(&observed), Some(&observed), Some(&verdict))
            .unwrap();

        // Same fingerprint re-sent (e.g. editor save without changes) keeps the baseline.
        let same = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    fingerprint: Some(p.fingerprint.clone()),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert!(same.fp_expected.is_some());
        assert!(same.fp_verdict.is_some());

        let mut changed_fp = p.fingerprint.clone();
        changed_fp.timezone = "Asia/Tokyo".to_owned();
        let changed = store
            .update_profile(
                &p.id,
                ProfileUpdateInput {
                    fingerprint: Some(changed_fp),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert!(changed.fp_expected.is_none());
        assert!(changed.fp_observed.is_none());
        assert!(changed.fp_verdict.is_none());

        let reloaded = store.get_profile(&p.id).unwrap().unwrap();
        assert!(reloaded.fp_expected.is_none());
        assert!(reloaded.fp_observed.is_none());
        assert!(reloaded.fp_verdict.is_none());
    }

    #[test]
    fn last_proxy_check_is_saved_atomically_with_create_and_proxy_change() {
        let store = Store::open_in_memory().unwrap();
        let check_a = sample_check("91.64.218.73");
        let created = store
            .create_profile(
                ProfileCreateInput {
                    name: "Checked".to_owned(),
                    proxy: Some(sample_proxy()),
                    last_proxy_check: Some(check_a.clone()),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        assert_eq!(created.last_proxy_check.as_ref(), Some(&check_a));

        // Proxy change resets the old check, but the check sent with the new proxy wins.
        let check_b = sample_check("203.0.113.7");
        let proxy_b = ProxySpec {
            host: "nl-proxy.example.com".to_owned(),
            ..sample_proxy()
        };
        let updated = store
            .update_profile(
                &created.id,
                ProfileUpdateInput {
                    proxy: Some(proxy_b),
                    last_proxy_check: Some(check_b.clone()),
                    ..ProfileUpdateInput::default()
                },
            )
            .unwrap();
        assert_eq!(updated.last_proxy_check.as_ref(), Some(&check_b));
        assert_eq!(
            store.get_profile(&created.id).unwrap().unwrap().last_proxy_check,
            Some(check_b)
        );

        // A check without any proxy is meaningless and is not stored.
        let direct = store
            .create_profile(
                ProfileCreateInput {
                    name: "Direct".to_owned(),
                    last_proxy_check: Some(check_a),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        assert!(direct.last_proxy_check.is_none());
    }

    #[test]
    fn purge_profile_removes_directory_without_leftovers() {
        let tmp = TempDirGuard::new("store-purge-atomic");
        let profiles_root = tmp.path().join("profiles");
        let store = Store::open_in_memory().unwrap();
        let p = store
            .create_profile(
                ProfileCreateInput {
                    name: "Purge Me".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        let dir = resolve_profile_dir(&profiles_root, &p.id).unwrap();
        std::fs::create_dir_all(dir.join("Default")).unwrap();
        std::fs::write(dir.join("Default/Cookies"), b"c").unwrap();

        store.purge_profile(&p.id, &profiles_root, false).unwrap();

        assert!(store.get_profile(&p.id).unwrap().is_none());
        assert!(!dir.exists());
        assert!(!dir.with_file_name(format!("{}.deleting", p.id)).exists());
    }

    #[test]
    fn list_profiles_skips_a_corrupt_row_instead_of_failing_entirely() {
        let store = Store::open_in_memory().unwrap();
        let good = store
            .create_profile(
                ProfileCreateInput {
                    name: "Healthy".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        let broken = store
            .create_profile(
                ProfileCreateInput {
                    name: "Broken".to_owned(),
                    ..ProfileCreateInput::default()
                },
                136,
                8,
            )
            .unwrap();
        store
            .lock()
            .unwrap()
            .execute(
                "UPDATE profiles SET fingerprint_json = '{not json' WHERE id = ?1",
                params![&broken.id],
            )
            .unwrap();

        let listed = store.list_profiles(&ProfileListFilter::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, good.id);
    }

    #[test]
    fn migrate_adds_user_agent_column_to_legacy_mcp_connections_table() {
        let tmp = TempDirGuard::new("store-mcp-ua-migrate");
        let db_path = tmp.path().join("legacy.sqlite");

        // Create a pre-v0.2.3 database with `mcp_connections` lacking `user_agent`.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE profiles (
                    id TEXT PRIMARY KEY,
                    custom_no TEXT,
                    name TEXT NOT NULL,
                    group_name TEXT NOT NULL DEFAULT '',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    notes TEXT NOT NULL DEFAULT '',
                    proxy_json TEXT,
                    proxy_error TEXT,
                    last_proxy_check_json TEXT,
                    fingerprint_seed INTEGER NOT NULL,
                    platform_os TEXT NOT NULL,
                    screen_width INTEGER NOT NULL,
                    screen_height INTEGER NOT NULL,
                    hardware_concurrency INTEGER NOT NULL,
                    locale TEXT NOT NULL,
                    timezone TEXT NOT NULL,
                    timezone_manual INTEGER NOT NULL DEFAULT 0,
                    stealth_ext_enabled INTEGER NOT NULL DEFAULT 1,
                    fingerprint_json TEXT NOT NULL,
                    fp_expected_json TEXT,
                    fp_observed_json TEXT,
                    fp_verdict_json TEXT,
                    webrtc_policy TEXT NOT NULL DEFAULT 'disable_non_proxied_udp',
                    keep_open INTEGER NOT NULL DEFAULT 0,
                    extensions_json TEXT NOT NULL DEFAULT '[]',
                    trashed_at INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    last_open_at INTEGER
                );
                CREATE TABLE mcp_connections (
                    profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
                    mcp_url TEXT NOT NULL,
                    status TEXT NOT NULL,
                    issuer TEXT,
                    authorization_endpoint TEXT,
                    token_endpoint TEXT,
                    registration_endpoint TEXT,
                    resource_url TEXT,
                    scopes TEXT,
                    client_id TEXT,
                    client_secret_enc TEXT,
                    access_token_enc TEXT,
                    refresh_token_enc TEXT,
                    access_token_expires_at INTEGER,
                    gateway_token_enc TEXT,
                    gateway_token_sha256 TEXT,
                    last_error TEXT,
                    updated_at INTEGER NOT NULL
                );
                INSERT INTO profiles (
                    id, name, fingerprint_seed, platform_os, screen_width, screen_height,
                    hardware_concurrency, locale, timezone, fingerprint_json, created_at, updated_at
                ) VALUES (
                    'p_legacy_mcp', 'Legacy', 42, 'linux', 1920, 1080,
                    4, 'en-US', 'UTC', '{}', 1000, 1000
                );
                INSERT INTO mcp_connections (
                    profile_id, mcp_url, status, client_id, updated_at
                ) VALUES (
                    'p_legacy_mcp', 'https://mcp.example.com/v1', 'connected', 'legacy-client', 1000
                );",
            )
            .unwrap();
        }

        // Opening Store runs idempotent migration and preserves existing row with `user_agent: None`.
        let store = Store::open(&db_path).expect("migrate legacy db");
        let existing = store
            .get_mcp_connection("p_legacy_mcp")
            .unwrap()
            .expect("legacy mcp row preserved");
        assert_eq!(existing.client_id.as_deref(), Some("legacy-client"));
        assert_eq!(existing.user_agent, None);

        // Saving `user_agent` works and survives reopening (second migrate() is a no-op).
        let mut updated = existing;
        updated.user_agent = Some("Desktop Client/1.0".to_owned());
        store.upsert_mcp_connection(&updated).unwrap();
        drop(store);

        let reopened = Store::open(&db_path).expect("reopen migrated db");
        let persisted = reopened
            .get_mcp_connection("p_legacy_mcp")
            .unwrap()
            .expect("row after reopen");
        assert_eq!(
            persisted.user_agent.as_deref(),
            Some("Desktop Client/1.0")
        );
    }

    #[test]
    fn transparent_proxy_json_encryption_supports_legacy_plaintext_and_fail_closed_without_key() {
        let tmp = TempDirGuard::new("store-proxy-enc");
        let db_path = tmp.path().join("enc.sqlite");
        let key_a = McpCrypto::from_bytes([0x11u8; 32]);
        let key_b = McpCrypto::from_bytes([0x22u8; 32]);

        let secret_proxy = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "secret-isp-proxy.example.net".to_owned(),
            port: 1080,
            username: "isp_user_42".to_owned(),
            password: RedactedString::new("ultra_secret_pw_999"),
        };

        // 1. Legacy plaintext DB (no key): writes plaintext and reads cleanly
        {
            let plain_store = Store::open(&db_path).unwrap();
            let p = plain_store
                .create_profile(
                    ProfileCreateInput {
                        id: Some("p_legacy_plain".to_owned()),
                        name: "Legacy Plain".to_owned(),
                        proxy: Some(secret_proxy.clone()),
                        ..ProfileCreateInput::default()
                    },
                    159,
                    8,
                )
                .unwrap();
            assert_eq!(p.proxy.as_ref(), Some(&secret_proxy));

            let raw_col: String = plain_store
                .lock()
                .unwrap()
                .query_row(
                    "SELECT proxy_json FROM profiles WHERE id = 'p_legacy_plain'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(raw_col.starts_with('{'), "without key, proxy_json stays plaintext JSON");
        }

        // 2. Reopen with encryption key: reads legacy plaintext transparently, writes enc:v1:... for new/updated rows
        {
            let enc_store = Store::open_with_crypto(&db_path, Some(key_a.clone())).unwrap();
            let legacy = enc_store
                .get_profile("p_legacy_plain")
                .unwrap()
                .expect("legacy plaintext row readable with key");
            assert_eq!(legacy.proxy.as_ref(), Some(&secret_proxy));

            // Updating legacy row transparently upgrades proxy_json to enc:v1:...
            let upgraded = enc_store
                .update_profile(
                    "p_legacy_plain",
                    ProfileUpdateInput {
                        notes: Some("upgraded".to_owned()),
                        ..ProfileUpdateInput::default()
                    },
                )
                .unwrap();
            assert_eq!(upgraded.proxy.as_ref(), Some(&secret_proxy));

            // New profile also writes enc:v1:...
            let enc_prof = enc_store
                .create_profile(
                    ProfileCreateInput {
                        id: Some("p_encrypted".to_owned()),
                        name: "Encrypted".to_owned(),
                        proxy: Some(secret_proxy.clone()),
                        ..ProfileCreateInput::default()
                    },
                    159,
                    8,
                )
                .unwrap();
            assert_eq!(enc_prof.proxy.as_ref(), Some(&secret_proxy));

            for pid in ["p_legacy_plain", "p_encrypted"] {
                let raw_col: String = enc_store
                    .lock()
                    .unwrap()
                    .query_row(
                        "SELECT proxy_json FROM profiles WHERE id = ?1",
                        params![pid],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert!(
                    raw_col.starts_with("enc:v1:"),
                    "expected enc:v1:... prefix for {pid}, got {raw_col}"
                );
                assert!(!raw_col.contains("secret-isp-proxy"));
                assert!(!raw_col.contains("isp_user_42"));
                assert!(!raw_col.contains("ultra_secret_pw_999"));
            }
        }

        // 3. Opening encrypted DB without key -> clear StoreError::Encryption
        {
            let no_key_store = Store::open(&db_path).unwrap();
            let err = no_key_store.get_profile("p_encrypted").unwrap_err();
            assert!(
                matches!(err, StoreError::Encryption(ref msg) if msg.contains("ANTIDEBOT_ENCRYPTION_KEY")),
                "missing key must return clear StoreError::Encryption, got: {err:?}"
            );
        }

        // 4. Opening encrypted DB with wrong key -> clear StoreError::Encryption
        {
            let wrong_key_store = Store::open_with_crypto(&db_path, Some(key_b)).unwrap();
            let err = wrong_key_store.get_profile("p_encrypted").unwrap_err();
            assert!(
                matches!(err, StoreError::Encryption(_)),
                "wrong key must return StoreError::Encryption, got: {err:?}"
            );
        }
    }

    #[test]
    fn save_proxy_check_if_matching_rejects_stale_proxy_and_quarantines_only_fatal_errors() {
        use crate::models::ProxyFailureReason;

        let store = Store::open_in_memory().unwrap();
        let proxy_a = sample_proxy();
        let proxy_b = ProxySpec {
            host: "nl-proxy.example.com".to_owned(),
            ..proxy_a.clone()
        };
        let p = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_atomic_check".to_owned()),
                    name: "Atomic Check".to_owned(),
                    proxy: Some(proxy_a.clone()),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();

        assert!(!store
            .save_proxy_check_if_matching(&p.id, &proxy_b, &sample_check("9.9.9.9"))
            .unwrap());
        assert!(store.get_profile(&p.id).unwrap().unwrap().last_proxy_check.is_none());

        let timeout_check = ProxyCheckResult {
            status: ProxyStatus::Failed,
            failure_reason: Some(ProxyFailureReason::Timeout),
            diagnostic_message: "Timeout reaching de-proxy.example.com".to_owned(),
            exit_ip: None,
            direct_ip: None,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts: Vec::new(),
            checked_at: 1000,
            udp_supported: None,
        };
        assert!(store
            .save_proxy_check_if_matching(&p.id, &proxy_a, &timeout_check)
            .unwrap());
        let after_timeout = store.get_profile(&p.id).unwrap().unwrap();
        assert!(
            after_timeout.proxy_error.is_none(),
            "transient Timeout must NOT quarantine profile"
        );
        assert!(!after_timeout
            .last_proxy_check
            .as_ref()
            .unwrap()
            .diagnostic_message
            .contains("de-proxy.example.com"));

        let dns_check = ProxyCheckResult {
            failure_reason: Some(ProxyFailureReason::DnsFailed),
            ..timeout_check.clone()
        };
        assert!(store
            .save_proxy_check_if_matching(&p.id, &proxy_a, &dns_check)
            .unwrap());
        assert!(store.get_profile(&p.id).unwrap().unwrap().proxy_error.is_none());

        for fatal in [
            ProxyFailureReason::AuthenticationFailed,
            ProxyFailureReason::PaymentRequired,
            ProxyFailureReason::ForbiddenByProxy,
            ProxyFailureReason::ProxyBypassed,
        ] {
            let fatal_check = ProxyCheckResult {
                failure_reason: Some(fatal),
                diagnostic_message: format!("Fatal {fatal:?}"),
                ..timeout_check.clone()
            };
            assert!(store
                .save_proxy_check_if_matching(&p.id, &proxy_a, &fatal_check)
                .unwrap());
            assert!(
                store.get_profile(&p.id).unwrap().unwrap().proxy_error.is_some(),
                "fatal {fatal:?} MUST set proxy_error quarantine"
            );
        }

        assert!(store
            .save_proxy_check_if_matching(&p.id, &proxy_a, &sample_check("198.51.100.1"))
            .unwrap());
        assert!(store.get_profile(&p.id).unwrap().unwrap().proxy_error.is_none());
    }
}
