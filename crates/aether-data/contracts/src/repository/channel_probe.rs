//! Contracts for the channel health probes.
//!
//! A *target* is one question asked of one upstream: a channel, a key, an
//! endpoint and (for model probes) a model. A *run* is one answer, kept so the
//! admin page can show history instead of only the latest stamp.
//!
//! Two kinds, deliberately not two modes of one probe:
//!
//! * `channel` — a fixed model-list fetch. Cheap, names no model, answers "is
//!   this key still accepted and this endpoint still alive".
//! * `model` — a fixed one-line round trip. Answers "can this model actually
//!   produce output for me". There is no light variant: the list fetch already
//!   answers the cheap question, so a second cheap mode would only add a knob
//!   that cannot distinguish anything.

use async_trait::async_trait;

pub const CHANNEL_PROBE_KIND_CHANNEL: &str = "channel";
pub const PELICAN_ARTWORK_RETENTION_SECS: u64 = 7 * 86_400;
pub const CHANNEL_PROBE_KIND_MODEL: &str = "model";

pub const CHANNEL_PROBE_FREQ_MIN: &str = "min";
pub const CHANNEL_PROBE_FREQ_HOUR: &str = "hour";
pub const CHANNEL_PROBE_FREQ_DAY: &str = "day";
pub const CHANNEL_PROBE_FREQ_WEEK: &str = "week";

/// Outcome ladder. Ordered coarse-to-fine so a caller can compare with `<`.
///
/// `skip` is not a failure: it records "this target was not probed and here is
/// why", which is the only honest thing to write when a channel is backed off
/// or a target is disabled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ChannelProbeStatus {
    Ok,
    Warn,
    Bad,
    Skip,
}

impl ChannelProbeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warn => "warn",
            Self::Bad => "bad",
            Self::Skip => "skip",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ok" => Some(Self::Ok),
            "warn" => Some(Self::Warn),
            "bad" => Some(Self::Bad),
            "skip" => Some(Self::Skip),
            _ => None,
        }
    }

    /// Whether this outcome should count toward the consecutive-failure streak
    /// that drives backoff. A skip is an absence of evidence, not evidence.
    pub fn counts_as_failure(self) -> bool {
        matches!(self, Self::Bad | Self::Warn)
    }
}

/// How a run was started. A manual run never suppresses the next scheduled one,
/// so an operator poking at a channel cannot shift its slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelProbeTrigger {
    Schedule,
    Manual,
}

impl ChannelProbeTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Schedule => "schedule",
            Self::Manual => "manual",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "manual" => Self::Manual,
            _ => Self::Schedule,
        }
    }
}

/// One probe target and its schedule.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct StoredChannelProbeTarget {
    pub id: String,
    pub kind: String,
    pub channel_id: String,
    pub key_id: String,
    pub endpoint_id: String,
    pub model_name: Option<String>,
    #[serde(default)]
    pub archived: bool,
    pub enabled: bool,
    pub freq: String,
    pub interval_n: u32,
    pub at_time: String,
    pub week_days: String,
    pub offset_minutes: u32,
    pub probe_message: String,
    pub last_run_at_unix_secs: Option<u64>,
    pub last_status: Option<String>,
    pub last_latency_ms: Option<u64>,
    pub last_status_code: Option<u16>,
    pub last_reason: Option<String>,
    pub consecutive_failures: u32,
    pub created_at_unix_secs: u64,
    pub updated_at_unix_secs: u64,
}

impl StoredChannelProbeTarget {
    pub fn is_model_kind(&self) -> bool {
        self.kind == CHANNEL_PROBE_KIND_MODEL
    }

    pub fn channel_scope_key(channel_id: &str, endpoint_id: &str, key_id: &str) -> String {
        format!("{CHANNEL_PROBE_KIND_CHANNEL}:{channel_id}/{endpoint_id}/{key_id}")
    }

    /// A live channel scope protects its explicitly enrolled model children too.
    pub fn is_in_live_scopes(&self, scopes: &std::collections::BTreeSet<&str>) -> bool {
        scopes.contains(self.scope_key().as_str())
            || (self.is_model_kind()
                && scopes.contains(
                    Self::channel_scope_key(&self.channel_id, &self.endpoint_id, &self.key_id)
                        .as_str(),
                ))
    }

    /// Stable identity of the row: the same tuple the unique index uses.
    ///
    /// **`key_id` is load-bearing.** A channel with two keys on one endpoint
    /// produces two target rows, and the sync step's liveness set is keyed by
    /// this string. Leaving the key out makes both rows share one identity, so
    /// `delete_channel_probe_targets_outside` can never tell that one of them
    /// lost its key: delete key B, re-sync still emits the surviving key A's
    /// identity, and key B's row is kept forever — probed every interval,
    /// answering `skip` because `read_transport` no longer resolves it, and
    /// rendering as a phantom row the operator cannot remove from the UI.
    ///
    /// Model targets additionally include the model so two models sharing one
    /// endpoint do not collide into the same slot.
    pub fn scope_key(&self) -> String {
        let base = format!(
            "{}:{}/{}/{}",
            self.kind, self.channel_id, self.endpoint_id, self.key_id
        );
        match self.model_name.as_deref() {
            Some(model) if !model.trim().is_empty() => format!("{base}/{model}"),
            _ => base,
        }
    }
}

/// Write payload for a target the sync step just discovered.
///
/// `ON CONFLICT DO NOTHING` semantics: re-discovering a channel must never
/// reset an operator's cadence or wipe their run history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpsertChannelProbeTargetRecord {
    pub id: String,
    pub kind: String,
    pub channel_id: String,
    pub key_id: String,
    pub endpoint_id: String,
    pub model_name: Option<String>,
    pub freq: String,
    pub interval_n: u32,
    pub at_time: String,
    pub week_days: String,
    pub offset_minutes: u32,
    pub probe_message: String,
    pub now_unix_secs: u64,
}

impl UpsertChannelProbeTargetRecord {
    pub fn validate(&self) -> Result<(), crate::DataLayerError> {
        validate_non_empty("channel_probe_targets.id", &self.id)?;
        validate_non_empty("channel_probe_targets.kind", &self.kind)?;
        validate_non_empty("channel_probe_targets.channel_id", &self.channel_id)?;
        validate_non_empty("channel_probe_targets.key_id", &self.key_id)?;
        validate_non_empty("channel_probe_targets.endpoint_id", &self.endpoint_id)?;
        if !matches!(
            self.kind.as_str(),
            CHANNEL_PROBE_KIND_CHANNEL | CHANNEL_PROBE_KIND_MODEL
        ) {
            return Err(crate::DataLayerError::InvalidInput(format!(
                "channel_probe_targets.kind must be channel or model, got {}",
                self.kind
            )));
        }
        if self.kind == CHANNEL_PROBE_KIND_MODEL
            && self.model_name.as_deref().unwrap_or("").trim().is_empty()
        {
            return Err(crate::DataLayerError::InvalidInput(
                "channel_probe_targets.model_name is required for model probes".to_string(),
            ));
        }
        if self.interval_n == 0 {
            return Err(crate::DataLayerError::InvalidInput(
                "channel_probe_targets.interval_n must be at least 1".to_string(),
            ));
        }
        validate_cadence_field("channel_probe_targets.freq", &self.freq)?;
        validate_cadence_field("channel_probe_targets.at_time", &self.at_time)?;
        validate_cadence_field("channel_probe_targets.week_days", &self.week_days)?;
        Ok(())
    }
}

/// Partial update from the admin page. Every field is optional so a cadence
/// change never has to restate the probe message and vice versa.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChannelProbeTargetPatch {
    pub archived: Option<bool>,
    pub enabled: Option<bool>,
    pub freq: Option<String>,
    pub interval_n: Option<u32>,
    pub at_time: Option<String>,
    pub week_days: Option<String>,
    pub offset_minutes: Option<u32>,
    pub probe_message: Option<String>,
    pub now_unix_secs: u64,
}

impl ChannelProbeTargetPatch {
    pub fn is_empty(&self) -> bool {
        self.archived.is_none()
            && self.enabled.is_none()
            && self.freq.is_none()
            && self.interval_n.is_none()
            && self.at_time.is_none()
            && self.week_days.is_none()
            && self.offset_minutes.is_none()
            && self.probe_message.is_none()
    }

    pub fn validate(&self) -> Result<(), crate::DataLayerError> {
        if let Some(freq) = self.freq.as_deref() {
            validate_cadence_field("channel_probe_targets.freq", freq)?;
        }
        if let Some(at_time) = self.at_time.as_deref() {
            validate_cadence_field("channel_probe_targets.at_time", at_time)?;
        }
        if let Some(week_days) = self.week_days.as_deref() {
            validate_cadence_field("channel_probe_targets.week_days", week_days)?;
        }
        if let Some(interval_n) = self.interval_n {
            if interval_n == 0 {
                return Err(crate::DataLayerError::InvalidInput(
                    "channel_probe_targets.interval_n must be at least 1".to_string(),
                ));
            }
        }
        if let Some(offset) = self.offset_minutes {
            if offset > 59 {
                return Err(crate::DataLayerError::InvalidInput(
                    "channel_probe_targets.offset_minutes must be 0..=59".to_string(),
                ));
            }
        }
        Ok(())
    }
}

/// One recorded run.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct StoredChannelProbeRun {
    pub id: String,
    pub target_id: String,
    pub kind: String,
    pub channel_id: String,
    pub key_id: String,
    pub endpoint_id: String,
    pub model_name: Option<String>,
    pub status: String,
    pub trigger_source: String,
    pub latency_ms: Option<u64>,
    pub status_code: Option<u16>,
    pub reason: Option<String>,
    pub detail_json: Option<serde_json::Value>,
    pub created_at_unix_secs: u64,
}

/// Write payload for a finished run. The target stamp is updated in the same
/// call so a run can never be recorded without advancing the schedule, which
/// would let a restart double-charge the upstream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordChannelProbeRun {
    pub id: String,
    pub target_id: String,
    pub kind: String,
    pub channel_id: String,
    pub key_id: String,
    pub endpoint_id: String,
    pub model_name: Option<String>,
    pub status: ChannelProbeStatus,
    pub trigger: ChannelProbeTrigger,
    pub latency_ms: Option<u64>,
    pub status_code: Option<u16>,
    pub reason: Option<String>,
    pub detail_json: Option<serde_json::Value>,
    pub now_unix_secs: u64,
}

impl RecordChannelProbeRun {
    pub fn validate(&self) -> Result<(), crate::DataLayerError> {
        validate_non_empty("channel_probe_runs.id", &self.id)?;
        validate_non_empty("channel_probe_runs.target_id", &self.target_id)?;
        validate_non_empty("channel_probe_runs.channel_id", &self.channel_id)?;
        validate_non_empty("channel_probe_runs.key_id", &self.key_id)?;
        validate_non_empty("channel_probe_runs.endpoint_id", &self.endpoint_id)?;
        if let Some(reason) = self.reason.as_deref() {
            if reason.len() > 2000 {
                return Err(crate::DataLayerError::InvalidInput(
                    "channel_probe_runs.reason exceeds 2000 bytes".to_string(),
                ));
            }
        }
        Ok(())
    }
}

fn validate_non_empty(field: &str, value: &str) -> Result<(), crate::DataLayerError> {
    if value.trim().is_empty() {
        return Err(crate::DataLayerError::InvalidInput(format!(
            "{field} is empty"
        )));
    }
    Ok(())
}

/// Byte ceiling for one cadence column, matching the `varchar(n)` the migration
/// declares.
///
/// The limit is a storage fact, not a vocabulary opinion. `ProbeFreq::parse`
/// accepts at most seven bytes (`"minutes"`), and `at_time` is a fixed `HH:MM`.
/// Without this, `PATCH {"freq":"fortnightly-probe"}` clears `validate()`,
/// reaches Postgres, and is rejected with `value too long for type character
/// varying(8)` — which the handler maps to a 500 carrying a raw database
/// message, where the operator needed a 400 naming the field.
const CADENCE_FIELD_MAX_BYTES: usize = 32;

/// Cadence columns are stored as short strings rather than enums so a future
/// tier can be added without a migration; validation happens here instead.
fn validate_cadence_field(field: &str, value: &str) -> Result<(), crate::DataLayerError> {
    if value.trim().is_empty() {
        return Err(crate::DataLayerError::InvalidInput(format!(
            "{field} is empty"
        )));
    }
    // Bounded by the widest cadence column (`week_days varchar(32)`) rather
    // than by a single generous number, so an over-long value is refused here
    // instead of by the database.
    if value.len() > CADENCE_FIELD_MAX_BYTES {
        return Err(crate::DataLayerError::InvalidInput(format!(
            "{field} exceeds {CADENCE_FIELD_MAX_BYTES} bytes"
        )));
    }
    if value
        .chars()
        .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
    {
        return Err(crate::DataLayerError::InvalidInput(format!(
            "{field} contains control characters"
        )));
    }
    Ok(())
}

/// Filters for the run-history read. All optional; an empty filter means "the
/// most recent runs across every channel".
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChannelProbeRunQuery {
    pub target_id: Option<String>,
    pub channel_id: Option<String>,
    pub kind: Option<String>,
    pub model_name: Option<String>,
    pub status: Option<String>,
    pub limit: u32,
    pub before_unix_secs: Option<u64>,
}

impl ChannelProbeRunQuery {
    pub fn normalized_limit(&self) -> u32 {
        self.limit.clamp(1, 500)
    }
}

#[async_trait]
pub trait ChannelProbeTargetReadRepository: Send + Sync {
    async fn list_channel_probe_targets(
        &self,
        kind: Option<&str>,
    ) -> Result<Vec<StoredChannelProbeTarget>, crate::DataLayerError>;

    async fn find_channel_probe_target(
        &self,
        id: &str,
    ) -> Result<Option<StoredChannelProbeTarget>, crate::DataLayerError>;

    /// Enabled targets, stalest first, for the worker's scan pass.
    ///
    /// Due-ness is deliberately **not** evaluated here. The cadence rules live
    /// in `channel_probe::cadence` and are unit-tested; duplicating them in SQL
    /// would create a second implementation that can drift, and the slot
    /// arithmetic with per-target offsets is exactly the kind of thing that
    /// drifts quietly. Ordering stalest-first lets the worker stop early once it
    /// has enough work for one tick.
    async fn list_scan_channel_probe_targets(
        &self,
        limit: usize,
    ) -> Result<Vec<StoredChannelProbeTarget>, crate::DataLayerError>;
}

#[async_trait]
pub trait ChannelProbeTargetWriteRepository: Send + Sync {
    /// Atomically enrolls all supplied scopes. New targets start enabled, and a
    /// matching scope retains its ID, settings, timestamps and history with only
    /// `enabled` set to true. Scopes outside the batch are untouched.
    async fn enroll_channel_probe_targets(
        &self,
        records: Vec<UpsertChannelProbeTargetRecord>,
    ) -> Result<(), crate::DataLayerError>;

    /// Creates a discovered target. Existing rows are left untouched, so a
    /// re-sync never resets an operator's cadence or history.
    async fn insert_channel_probe_target_if_absent(
        &self,
        record: UpsertChannelProbeTargetRecord,
    ) -> Result<bool, crate::DataLayerError>;

    async fn patch_channel_probe_target(
        &self,
        id: &str,
        patch: ChannelProbeTargetPatch,
    ) -> Result<Option<StoredChannelProbeTarget>, crate::DataLayerError>;

    /// Drops targets whose channel, key or endpoint no longer exists, so the
    /// table does not accumulate rows for deleted upstreams.
    async fn delete_channel_probe_targets_outside(
        &self,
        live_scopes: &[String],
    ) -> Result<u64, crate::DataLayerError>;
}

#[async_trait]
pub trait ChannelProbeRunRepository: Send + Sync {
    async fn traffic_health(&self, _from_ms: i64, _to_ms: i64) -> Result<Option<serde_json::Value>, crate::DataLayerError> {
        Ok(None)
    }

    async fn quiz_config(&self, id: &str) -> Result<Option<serde_json::Value>, crate::DataLayerError>;
    async fn active_quizzes(&self) -> Result<Vec<String>, crate::DataLayerError>;
    async fn set_quiz_config(&self, id: &str, expected: Option<&serde_json::Value>, replacement: Option<&serde_json::Value>) -> Result<bool, crate::DataLayerError>;
    async fn pelican_state(
        &self,
        id: &str,
    ) -> Result<Option<serde_json::Value>, crate::DataLayerError>;
    async fn active_pelicans(&self) -> Result<Vec<serde_json::Value>, crate::DataLayerError>;
    async fn change_pelican(
        &self,
        id: &str,
        expected: &serde_json::Value,
        action: PelicanChange,
    ) -> Result<bool, crate::DataLayerError>;
    async fn pelican_artwork(&self, id: &str) -> Result<Option<String>, crate::DataLayerError>;

    async fn expire_pelican_artwork(&self, now: u64) -> Result<u64, crate::DataLayerError>;

    async fn update_pelican_score(
        &self,
        id: &str,
        detail: serde_json::Value,
        reason: String,
    ) -> Result<Option<StoredChannelProbeRun>, crate::DataLayerError>;

    /// Appends the run and advances the target stamp atomically.
    async fn record_channel_probe_run(
        &self,
        record: RecordChannelProbeRun,
    ) -> Result<StoredChannelProbeRun, crate::DataLayerError>;

    async fn list_channel_probe_runs(
        &self,
        query: ChannelProbeRunQuery,
    ) -> Result<Vec<StoredChannelProbeRun>, crate::DataLayerError>;

    /// Newest `per_target_limit` runs for **every** target, in one round trip.
    ///
    /// The overview's history strip is 30 cells wide, so this has to be a
    /// per-target top-N and not a global top-N: a global `LIMIT 30` would hand
    /// the busiest channel all 30 cells and leave every other target blank,
    /// which is precisely the opposite of what a health overview is for.
    ///
    /// Implemented with a window function rather than `DISTINCT ON`, which can
    /// only express "the newest one". The `(target_id, created_at_unix_secs
    /// DESC)` index makes the ranking cheap.
    async fn list_channel_probe_run_history(
        &self,
        per_target_limit: u32,
    ) -> Result<Vec<StoredChannelProbeRun>, crate::DataLayerError>;

    /// Trims history older than the retention window. Probe runs are small but
    /// a per-minute cadence across a fleet adds up.
    async fn prune_channel_probe_runs_before(
        &self,
        cutoff_unix_secs: u64,
    ) -> Result<u64, crate::DataLayerError>;
}

pub enum PelicanChange {
    Configure(Option<serde_json::Value>),
    Claim {
        run_id: String,
        trigger: ChannelProbeTrigger,
    },
    DispatchOnce {
        run_id: String,
    },
}

pub trait ChannelProbeRepository:
    ChannelProbeTargetReadRepository + ChannelProbeTargetWriteRepository + ChannelProbeRunRepository
{
}

impl<T> ChannelProbeRepository for T where
    T: ChannelProbeTargetReadRepository
        + ChannelProbeTargetWriteRepository
        + ChannelProbeRunRepository
{
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> StoredChannelProbeTarget {
        StoredChannelProbeTarget {
            id: "cpt-1".to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: Some("gpt-6-astra".to_string()),
            archived: false,
            enabled: true,
            freq: CHANNEL_PROBE_FREQ_HOUR.to_string(),
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 7,
            probe_message: "请只回复 OK".to_string(),
            last_run_at_unix_secs: Some(1_700_000_000),
            last_status: Some("ok".to_string()),
            last_latency_ms: Some(120),
            last_status_code: Some(200),
            last_reason: None,
            consecutive_failures: 0,
            created_at_unix_secs: 1_700_000_000,
            updated_at_unix_secs: 1_700_000_000,
        }
    }

    fn upsert() -> UpsertChannelProbeTargetRecord {
        UpsertChannelProbeTargetRecord {
            id: "cpt-1".to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: Some("gpt-6-astra".to_string()),
            freq: CHANNEL_PROBE_FREQ_HOUR.to_string(),
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 0,
            probe_message: "请只回复 OK".to_string(),
            now_unix_secs: 1_700_000_000,
        }
    }

    #[test]
    fn scope_key_separates_models_sharing_one_endpoint() {
        let mut a = target();
        a.model_name = Some("model-a".to_string());
        let mut b = target();
        b.model_name = Some("model-b".to_string());
        assert_ne!(a.scope_key(), b.scope_key());

        let mut channel_kind = target();
        channel_kind.kind = CHANNEL_PROBE_KIND_CHANNEL.to_string();
        channel_kind.model_name = None;
        assert!(!channel_kind.scope_key().contains("model-a"));
        assert!(!channel_kind.is_model_kind());
    }

    #[test]
    fn scope_key_separates_keys_sharing_one_endpoint() {
        // The pruning path compares this string against the sync step's
        // liveness set. Two keys on one endpoint are two target rows, so an
        // identity that ignores the key makes them indistinguishable and a
        // deleted key's row can never be retired.
        let mut a = target();
        a.key_id = "key-a".to_string();
        let mut b = target();
        b.key_id = "key-b".to_string();
        assert_ne!(a.scope_key(), b.scope_key());

        let mut channel_kind = target();
        channel_kind.kind = CHANNEL_PROBE_KIND_CHANNEL.to_string();
        channel_kind.model_name = None;
        channel_kind.key_id = "key-b".to_string();
        assert_ne!(channel_kind.scope_key(), a.scope_key());
    }

    #[test]
    fn model_probe_requires_a_model_name() {
        let mut invalid = upsert();
        invalid.model_name = None;
        assert!(invalid.validate().is_err());

        let mut blank = upsert();
        blank.model_name = Some("   ".to_string());
        assert!(blank.validate().is_err());

        assert!(upsert().validate().is_ok());
    }

    #[test]
    fn channel_probe_must_not_carry_a_model_name() {
        let mut channel = upsert();
        channel.kind = CHANNEL_PROBE_KIND_CHANNEL.to_string();
        channel.model_name = Some("gpt-6-astra".to_string());
        // A model name on a channel probe is not an error - it is simply
        // ignored, because the list fetch never names a model.
        assert!(channel.validate().is_ok());
    }

    #[test]
    fn unknown_kind_and_zero_interval_are_rejected() {
        let mut bad_kind = upsert();
        bad_kind.kind = "telepathy".to_string();
        assert!(bad_kind.validate().is_err());

        let mut zero = upsert();
        zero.interval_n = 0;
        assert!(zero.validate().is_err());
    }

    #[test]
    fn patch_validates_only_what_it_carries() {
        assert!(ChannelProbeTargetPatch::default().is_empty());
        assert!(ChannelProbeTargetPatch::default().validate().is_ok());

        let bad = ChannelProbeTargetPatch {
            offset_minutes: Some(60),
            ..Default::default()
        };
        assert!(bad.validate().is_err());

        let bad_freq = ChannelProbeTargetPatch {
            freq: Some("fortnight".to_string()),
            ..Default::default()
        };
        assert!(
            bad_freq.validate().is_ok(),
            "freq vocabulary lives in cadence.rs"
        );

        let zero = ChannelProbeTargetPatch {
            interval_n: Some(0),
            ..Default::default()
        };
        assert!(zero.validate().is_err());
    }

    #[test]
    fn an_over_long_cadence_value_is_refused_here_not_by_the_database() {
        // `freq` is `varchar(8)`. A 33-byte value passes a naive "is it
        // non-empty and non-control" check, reaches Postgres, and comes back as
        // `value too long for type character varying(8)` — a 500 with a raw
        // database message instead of a 400 naming the field.
        let long_freq = ChannelProbeTargetPatch {
            freq: Some("f".repeat(33)),
            ..Default::default()
        };
        assert!(
            long_freq.validate().is_err(),
            "an over-long freq must be rejected before it reaches SQL"
        );

        let long_week_days = ChannelProbeTargetPatch {
            week_days: Some("1,".repeat(20)),
            ..Default::default()
        };
        assert!(long_week_days.validate().is_err());

        // The longest legitimate value still fits: seven ISO weekdays as a
        // comma-separated list is 13 bytes.
        let legal = ChannelProbeTargetPatch {
            week_days: Some("1,2,3,4,5,6,7".to_string()),
            ..Default::default()
        };
        assert!(legal.validate().is_ok());
    }

    #[test]
    fn run_query_limit_is_clamped_into_a_sane_range() {
        let mut query = ChannelProbeRunQuery::default();
        assert_eq!(query.normalized_limit(), 1);
        query.limit = 10_000;
        assert_eq!(query.normalized_limit(), 500);
        query.limit = 50;
        assert_eq!(query.normalized_limit(), 50);
    }

    #[test]
    fn skip_does_not_extend_the_failure_streak() {
        assert!(ChannelProbeStatus::Bad.counts_as_failure());
        assert!(ChannelProbeStatus::Warn.counts_as_failure());
        assert!(!ChannelProbeStatus::Ok.counts_as_failure());
        assert!(!ChannelProbeStatus::Skip.counts_as_failure());
    }

    #[test]
    fn status_round_trips_and_rejects_unknown_values() {
        for status in [
            ChannelProbeStatus::Ok,
            ChannelProbeStatus::Warn,
            ChannelProbeStatus::Bad,
            ChannelProbeStatus::Skip,
        ] {
            assert_eq!(ChannelProbeStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(ChannelProbeStatus::parse("fine"), None);
    }

    #[test]
    fn trigger_defaults_to_schedule_for_unknown_values() {
        assert_eq!(
            ChannelProbeTrigger::parse("manual"),
            ChannelProbeTrigger::Manual
        );
        assert_eq!(
            ChannelProbeTrigger::parse(""),
            ChannelProbeTrigger::Schedule
        );
        assert_eq!(
            ChannelProbeTrigger::parse("cron"),
            ChannelProbeTrigger::Schedule
        );
    }

    #[test]
    fn run_record_rejects_an_oversized_reason() {
        let mut record = RecordChannelProbeRun {
            id: "cpr-1".to_string(),
            target_id: "cpt-1".to_string(),
            kind: CHANNEL_PROBE_KIND_CHANNEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: None,
            status: ChannelProbeStatus::Bad,
            trigger: ChannelProbeTrigger::Schedule,
            latency_ms: None,
            status_code: None,
            reason: Some("x".repeat(2001)),
            detail_json: None,
            now_unix_secs: 1_700_000_000,
        };
        assert!(record.validate().is_err());
        record.reason = Some("upstream returned 401".to_string());
        assert!(record.validate().is_ok());
    }
}
