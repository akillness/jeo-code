use std::collections::HashSet;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::auth::write_file_atomic_private;

pub const DEFAULT_DISCORD_API_BASE: &str = "https://discord.com/api/v10";

fn default_platform() -> String {
    "discord".to_string()
}

fn default_true() -> bool {
    true
}

fn default_api_base_url() -> String {
    DEFAULT_DISCORD_API_BASE.to_string()
}

fn default_fleet_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotConfig {
    pub id: String,
    #[serde(default = "default_platform")]
    pub platform: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub token_env: Option<String>,
    #[serde(default)]
    pub token_file: Option<String>,
    #[serde(default)]
    pub allowed_user_ids: Vec<String>,
    #[serde(default)]
    pub allowed_channel_ids: Vec<String>,
    #[serde(default)]
    pub allow_dm: bool,
    #[serde(default = "default_true")]
    pub mention_only: bool,
    #[serde(default)]
    pub gateway_url: Option<String>,
    #[serde(default = "default_api_base_url")]
    pub api_base_url: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub config_path: Option<String>,
    #[serde(default)]
    pub worker_command: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetConfig {
    #[serde(default = "default_fleet_version")]
    pub version: u32,
    #[serde(default)]
    pub bots: Vec<BotConfig>,
}

impl Default for FleetConfig {
    fn default() -> Self {
        Self {
            version: 1,
            bots: Vec::new(),
        }
    }
}

pub fn load_fleet(path: &Path) -> io::Result<FleetConfig> {
    let raw = fs::read_to_string(path)?;
    serde_json::from_str(&raw)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("invalid fleet json: {e}")))
}

pub fn save_fleet(path: &Path, fleet: &FleetConfig) -> io::Result<()> {
    let data = serde_json::to_vec_pretty(fleet)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    write_file_atomic_private(path, &data)
}

/// Secret wrapper that never exposes its contents via `Debug` or `Display`.
#[derive(Clone)]
pub struct BotToken(String);

impl BotToken {
    pub fn new(raw: String) -> Self {
        Self(raw)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for BotToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BotToken([REDACTED])")
    }
}

impl fmt::Display for BotToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

pub const DEFAULT_TOKEN_ENV_FALLBACKS: &[&str] = &[
    "JEO_DISCORD_BOT_TOKEN",
    "JEOPI_DISCORD_BOT_TOKEN",
    "DISCORD_BOT_TOKEN",
];

pub fn expand_tilde_with_home(raw: &str, home: Option<&str>) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(home_dir) = home.filter(|h| !h.is_empty()) {
        if trimmed == "~" {
            return PathBuf::from(home_dir);
        }
        if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            return PathBuf::from(home_dir).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    let home = std::env::var("HOME").ok();
    expand_tilde_with_home(raw, home.as_deref())
}

fn candidate_token_env_names(cfg: &BotConfig) -> Vec<String> {
    let mut names = Vec::with_capacity(DEFAULT_TOKEN_ENV_FALLBACKS.len() + 1);
    if let Some(explicit) = cfg.token_env.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        names.push(explicit.to_string());
    }
    for &fallback in DEFAULT_TOKEN_ENV_FALLBACKS {
        if !names.iter().any(|n| n == fallback) {
            names.push(fallback.to_string());
        }
    }
    names
}

fn lookup_env_with_alias<F>(name: &str, get_env: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(direct) = get_env(name) {
        let trimmed = direct.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let alias = if let Some(rest) = name.strip_prefix("JEO_") {
        Some(format!("JEOPI_{rest}"))
    } else {
        name.strip_prefix("JEOPI_").map(|rest| format!("JEO_{rest}"))
    };
    if let Some(alias_name) = alias {
        if let Some(val) = get_env(&alias_name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub fn resolve_token_with_env<F>(cfg: &BotConfig, get_env: F) -> Result<BotToken, String>
where
    F: Fn(&str) -> Option<String>,
{
    // Match TS `discord-bridge.ts`: resolve tokenEnv (with JEO_ <-> JEOPI_ alias and fallbacks)
    // BEFORE tokenFile (with leading `~/` expansion).
    for env_name in candidate_token_env_names(cfg) {
        if let Some(val) = lookup_env_with_alias(&env_name, &get_env) {
            return Ok(BotToken::new(val));
        }
    }

    let home = get_env("HOME");
    if let Some(file) = cfg.token_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let path = expand_tilde_with_home(file, home.as_deref());
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read token file for bot '{}': {e}", cfg.id))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(format!("token file for bot '{}' is empty", cfg.id));
        }
        return Ok(BotToken::new(trimmed.to_string()));
    }

    if let Some(home_dir) = home.filter(|h| !h.is_empty()) {
        let default_file = PathBuf::from(home_dir)
            .join(".jeo")
            .join("discord")
            .join("discord-token");
        if let Ok(raw) = fs::read_to_string(&default_file) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Ok(BotToken::new(trimmed.to_string()));
            }
        }
    }

    Err(format!(
        "bot '{}' must configure either tokenEnv or tokenFile",
        cfg.id
    ))
}

pub fn resolve_token(cfg: &BotConfig) -> Result<BotToken, String> {
    resolve_token_with_env(cfg, |name| std::env::var(name).ok())
}

impl FleetConfig {
    pub fn token_env_names(&self) -> Vec<String> {
        let mut names = Vec::new();
        for bot in &self.bots {
            if let Some(env_name) = bot.token_env.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                if !names.iter().any(|n| n == env_name) {
                    names.push(env_name.to_string());
                }
            }
        }
        names
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllowDecision {
    Allow,
    Drop(&'static str),
}

#[derive(Debug, Clone)]
pub struct Allowlist {
    allowed_user_ids: HashSet<String>,
    allowed_channel_ids: HashSet<String>,
    allow_dm: bool,
    mention_only: bool,
}

impl Allowlist {
    pub fn compile(cfg: &BotConfig) -> Self {
        Self {
            allowed_user_ids: cfg
                .allowed_user_ids
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            allowed_channel_ids: cfg
                .allowed_channel_ids
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            allow_dm: cfg.allow_dm,
            mention_only: cfg.mention_only,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn check_message(
        &self,
        author_id: &str,
        author_is_bot: bool,
        self_bot_id: &str,
        channel_id: &str,
        parent_channel_id: Option<&str>,
        is_dm: bool,
        mentioned: bool,
    ) -> AllowDecision {
        if author_is_bot || (!self_bot_id.is_empty() && author_id == self_bot_id) {
            return AllowDecision::Drop("bot_author");
        }
        if is_dm && !self.allow_dm {
            return AllowDecision::Drop("dm_disabled");
        }
        if self.allowed_user_ids.is_empty() || !self.allowed_user_ids.contains(author_id) {
            return AllowDecision::Drop("user_not_allowed");
        }
        if !is_dm && !self.allowed_channel_ids.is_empty() {
            let direct_match = self.allowed_channel_ids.contains(channel_id);
            let parent_match = parent_channel_id.is_some_and(|p| self.allowed_channel_ids.contains(p));
            if !direct_match && !parent_match {
                return AllowDecision::Drop("channel_not_allowed");
            }
        }
        if !is_dm && self.mention_only && !mentioned {
            return AllowDecision::Drop("mention_required");
        }
        AllowDecision::Allow
    }

    pub fn has_channel_allowlist(&self) -> bool {
        !self.allowed_channel_ids.is_empty()
    }

    pub fn is_channel_allowed(&self, channel_id: &str) -> bool {
        self.allowed_channel_ids.contains(channel_id)
    }

    pub fn check_interaction(
        &self,
        user_id: &str,
        channel_id: &str,
        parent_channel_id: Option<&str>,
        is_dm: bool,
    ) -> AllowDecision {
        if is_dm && !self.allow_dm {
            return AllowDecision::Drop("dm_disabled");
        }
        if self.allowed_user_ids.is_empty() || !self.allowed_user_ids.contains(user_id) {
            return AllowDecision::Drop("user_not_allowed");
        }
        if !is_dm && !self.allowed_channel_ids.is_empty() {
            let direct_match = self.allowed_channel_ids.contains(channel_id);
            let parent_match = parent_channel_id.is_some_and(|p| self.allowed_channel_ids.contains(p));
            if !direct_match && !parent_match {
                return AllowDecision::Drop("channel_not_allowed");
            }
        }
        AllowDecision::Allow
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_cfg() -> BotConfig {
        BotConfig {
            id: "alpha".to_string(),
            platform: "discord".to_string(),
            enabled: true,
            token_env: None,
            token_file: None,
            allowed_user_ids: vec!["u1".to_string()],
            allowed_channel_ids: vec!["c1".to_string()],
            allow_dm: false,
            mention_only: true,
            gateway_url: None,
            api_base_url: DEFAULT_DISCORD_API_BASE.to_string(),
            model: None,
            cwd: None,
            config_path: None,
            worker_command: None,
        }
    }

    #[test]
    fn allowlist_checks_all_rules() {
        let al = Allowlist::compile(&sample_cfg());
        assert_eq!(
            al.check_message("u1", true, "bot", "c1", None, false, true),
            AllowDecision::Drop("bot_author")
        );
        assert_eq!(
            al.check_message("bot", false, "bot", "c1", None, false, true),
            AllowDecision::Drop("bot_author")
        );
        assert_eq!(
            al.check_message("u1", false, "bot", "dm1", None, true, true),
            AllowDecision::Drop("dm_disabled")
        );
        assert_eq!(
            al.check_message("u2", false, "bot", "c1", None, false, true),
            AllowDecision::Drop("user_not_allowed")
        );
        assert_eq!(
            al.check_message("u1", false, "bot", "c2", None, false, true),
            AllowDecision::Drop("channel_not_allowed")
        );
        assert_eq!(
            al.check_message("u1", false, "bot", "thread1", Some("c1"), false, true),
            AllowDecision::Allow
        );
        assert_eq!(
            al.check_message("u1", false, "bot", "c1", None, false, false),
            AllowDecision::Drop("mention_required")
        );
        assert_eq!(
            al.check_interaction("u1", "c1", None, false),
            AllowDecision::Allow
        );
        assert_eq!(
            al.check_interaction("u2", "c1", None, false),
            AllowDecision::Drop("user_not_allowed")
        );
    }

    #[test]
    fn token_redacts_in_debug_and_display() {
        let tok = BotToken::new("super-secret-value".to_string());
        assert!(!format!("{tok:?}").contains("super-secret"));
        assert!(!format!("{tok}").contains("super-secret"));
    }

    #[test]
    fn resolve_token_prefers_env_and_alias_before_tilde_file() {
        let dir = std::env::temp_dir().join(format!("jeo-botd-cfg-tok-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let tok_file = dir.join("discord.tok");
        fs::write(&tok_file, "file-secret-token\n").unwrap();

        let mut cfg = sample_cfg();
        cfg.token_env = Some("JEO_DISCORD_BOT_TOKEN".to_string());
        cfg.token_file = Some("~/discord.tok".to_string());
        let home = dir.to_string_lossy().to_string();

        // 1. Direct token_env wins over token_file.
        let tok = resolve_token_with_env(&cfg, |k| match k {
            "JEO_DISCORD_BOT_TOKEN" => Some("env-direct".to_string()),
            "HOME" => Some(home.clone()),
            _ => None,
        })
        .unwrap();
        assert_eq!(tok.expose(), "env-direct");

        // 2. JEOPI_ alias satisfies JEO_ token_env and wins over token_file.
        let tok = resolve_token_with_env(&cfg, |k| match k {
            "JEOPI_DISCORD_BOT_TOKEN" => Some("env-alias".to_string()),
            "HOME" => Some(home.clone()),
            _ => None,
        })
        .unwrap();
        assert_eq!(tok.expose(), "env-alias");

        // 3. Reverse alias: JEO_ satisfies JEOPI_ token_env.
        cfg.token_env = Some("JEOPI_CUSTOM_BOT_TOKEN".to_string());
        let tok = resolve_token_with_env(&cfg, |k| match k {
            "JEO_CUSTOM_BOT_TOKEN" => Some("env-rev-alias".to_string()),
            "HOME" => Some(home.clone()),
            _ => None,
        })
        .unwrap();
        assert_eq!(tok.expose(), "env-rev-alias");

        // 4. Fallback DISCORD_BOT_TOKEN wins over token_file when explicit env is absent.
        cfg.token_env = Some("MISSING_CUSTOM_TOKEN".to_string());
        let tok = resolve_token_with_env(&cfg, |k| match k {
            "DISCORD_BOT_TOKEN" => Some("env-fallback".to_string()),
            "HOME" => Some(home.clone()),
            _ => None,
        })
        .unwrap();
        assert_eq!(tok.expose(), "env-fallback");

        // 5. Falls back to `~/discord.tok` expanded via HOME when no env vars are set.
        let tok = resolve_token_with_env(&cfg, |k| match k {
            "HOME" => Some(home.clone()),
            _ => None,
        })
        .unwrap();
        assert_eq!(tok.expose(), "file-secret-token");

        let _ = fs::remove_dir_all(&dir);
    }
}
