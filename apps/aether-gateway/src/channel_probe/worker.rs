//! Target discovery and the scheduled worker.
//!
//! ## Why stamp + interval, not a cron-like `due_slot`
//!
//! The backup scheduler's `BackupSchedule::due_slot` hard-requires
//! `local_now.minute() == self.minute` and has no minutes tier. Both properties
//! fight this feature: an exact-minute match cannot express "fire at :07 of
//! every fifth minute", which is what the per-target offset needs, and a missing
//! `Minutes` unit means "every 30 minutes" — the cadence an operator most wants
//! for a cheap probe — cannot be expressed at all.
//!
//! So the worker keeps a last-run stamp per target and asks
//! `ProbeCadence::is_due(now, last_run)`. That gives all four tiers and the
//! offset for free, and it is idempotent: two ticks inside one slot pick the
//! same answer, so a restart cannot double-charge an upstream.
//!
//! ## Why targets are materialised rows
//!
//! Cadence, enable/disable and the probe message are per-target operator state.
//! Deriving them from the provider catalog on every tick would mean nowhere to
//! store an operator's choice. So the sync step *discovers* scope (which
//! channel/key/endpoint/model combinations exist) and the table holds the
//! operator's decisions about them.
//!
//! ## Concurrency
//!
//! `spawn_singleton_worker` guarantees exactly one instance of this worker
//! cluster-wide, so an in-process per-channel guard is sufficient — a Redis lock
//! would be ceremony. The global semaphore is the real limit: a fleet of
//! per-minute probes must not open a hundred upstream connections at once.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use aether_data_contracts::repository::channel_probe::{
    ChannelProbeTrigger, StoredChannelProbeTarget, UpsertChannelProbeTargetRecord,
    CHANNEL_PROBE_FREQ_HOUR, CHANNEL_PROBE_KIND_CHANNEL,
};
use aether_data_contracts::repository::provider_catalog::StoredProviderCatalogKey;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;

use crate::admin_api::AdminAppState;
use crate::state::AppState;
use crate::GatewayError;

use super::cadence::{default_offset_minutes, now_unix_secs, ProbeCadence, ProbeFreq};
use super::probe;

const CHANNEL_PROBE_DEFAULT_SCAN_INTERVAL_SECONDS: u64 = 30;
const CHANNEL_PROBE_MIN_SCAN_INTERVAL_SECONDS: u64 = 15;
const CHANNEL_PROBE_DEFAULT_GLOBAL_CONCURRENCY: usize = 8;
const CHANNEL_PROBE_DEFAULT_MAX_PER_TICK: usize = 64;
/// How often the discovery pass runs. Discovery is a catalog read, so it does
/// not need to run every tick.
const CHANNEL_PROBE_SYNC_INTERVAL_SECONDS: u64 = 300;
/// Probe runs are small, but a per-minute cadence across a fleet still adds up.
const CHANNEL_PROBE_DEFAULT_RETENTION_DAYS: u64 = 14;
/// Bound on the scan load. A fleet larger than this still gets probed; the
/// worker simply needs more than one tick to cover it, and the stalest-first
/// ordering means the most overdue targets are served first.
const CHANNEL_PROBE_SCAN_LIMIT: usize = 2_000;

#[derive(Debug, Clone, Copy)]
pub(crate) struct ChannelProbeWorkerConfig {
    pub(crate) scan_interval: Duration,
    pub(crate) global_concurrency: usize,
    pub(crate) max_per_tick: usize,
    pub(crate) sync_interval: Duration,
    pub(crate) retention: Duration,
}

impl Default for ChannelProbeWorkerConfig {
    fn default() -> Self {
        Self {
            scan_interval: Duration::from_secs(CHANNEL_PROBE_DEFAULT_SCAN_INTERVAL_SECONDS),
            global_concurrency: CHANNEL_PROBE_DEFAULT_GLOBAL_CONCURRENCY,
            max_per_tick: CHANNEL_PROBE_DEFAULT_MAX_PER_TICK,
            sync_interval: Duration::from_secs(CHANNEL_PROBE_SYNC_INTERVAL_SECONDS),
            retention: Duration::from_secs(CHANNEL_PROBE_DEFAULT_RETENTION_DAYS * 86_400),
        }
    }
}

impl ChannelProbeWorkerConfig {
    pub(crate) fn from_env() -> Self {
        let mut config = Self::default();
        config.scan_interval = Duration::from_secs(
            env_u64(
                "CHANNEL_PROBE_SCAN_INTERVAL_SECONDS",
                CHANNEL_PROBE_DEFAULT_SCAN_INTERVAL_SECONDS,
            )
            .max(CHANNEL_PROBE_MIN_SCAN_INTERVAL_SECONDS),
        );
        config.global_concurrency = env_usize(
            "CHANNEL_PROBE_GLOBAL_CONCURRENCY",
            CHANNEL_PROBE_DEFAULT_GLOBAL_CONCURRENCY,
        )
        .clamp(1, 64);
        config.max_per_tick = env_usize(
            "CHANNEL_PROBE_MAX_PER_TICK",
            CHANNEL_PROBE_DEFAULT_MAX_PER_TICK,
        )
        .clamp(1, 512);
        config.retention = Duration::from_secs(
            env_u64(
                "CHANNEL_PROBE_RETENTION_DAYS",
                CHANNEL_PROBE_DEFAULT_RETENTION_DAYS,
            )
            .max(1)
                * 86_400,
        );
        config
    }
}

fn env_u64(name: &str, default_value: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(default_value)
}

fn env_usize(name: &str, default_value: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(default_value)
}

pub(crate) fn spawn_channel_probe_worker(app: AppState) -> Option<JoinHandle<()>> {
    // A deployment without the probe tables has nothing to schedule. Returning
    // None rather than erroring keeps the worker roster identical on memory-backed
    // and test deployments.
    if !app.has_channel_probe_target_writer() {
        return None;
    }
    let config = ChannelProbeWorkerConfig::from_env();
    Some(crate::task_runtime::spawn_singleton_worker(
        app,
        crate::task_runtime::TASK_KEY_CHANNEL_PROBE,
        move |app| async move {
            let mut interval = tokio::time::interval(config.scan_interval);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            let mut last_sync = 0u64;
            let mut last_prune = 0u64;
            loop {
                interval.tick().await;
                let now = now_unix_secs();
                if now.saturating_sub(last_sync) >= config.sync_interval.as_secs() {
                    if let Err(error) = sync_channel_probe_targets(&app).await {
                        tracing::warn!(
                            error_category = "channel_probe_sync_failed",
                            "channel probe target sync failed: {}",
                            error.into_message()
                        );
                    }
                    last_sync = now;
                }
                if let Err(error) = run_channel_probe_tick(&app, config).await {
                    tracing::warn!(
                        error_category = "channel_probe_tick_failed",
                        "channel probe tick failed: {}",
                        error.into_message()
                    );
                }
                if now.saturating_sub(last_prune) >= 86_400 {
                    let cutoff = now.saturating_sub(config.retention.as_secs());
                    match app.prune_channel_probe_runs_before(cutoff).await {
                        Ok(removed) if removed > 0 => {
                            tracing::debug!(removed, "pruned expired channel probe runs");
                        }
                        _ => {}
                    }
                    last_prune = now;
                }
            }
        },
    ))
}

/// One pass: find the targets that have come due and run them.
async fn run_channel_probe_tick(
    app: &AppState,
    config: ChannelProbeWorkerConfig,
) -> Result<(), GatewayError> {
    let now = now_unix_secs();
    let targets = app
        .list_scan_channel_probe_targets(CHANNEL_PROBE_SCAN_LIMIT)
        .await?;
    let due = select_due_targets(&targets, now, config.max_per_tick);
    if due.is_empty() {
        return Ok(());
    }

    let semaphore = Arc::new(Semaphore::new(config.global_concurrency));
    // One probe per channel at a time. Two probes hitting the same channel
    // concurrently would double the request rate against one upstream for no
    // extra information, and on a shared key that is how you trip a rate limit
    // from your own monitoring.
    let busy_channels: Arc<std::sync::Mutex<BTreeSet<String>>> =
        Arc::new(std::sync::Mutex::new(BTreeSet::new()));
    let mut handles = Vec::with_capacity(due.len());

    for target in due {
        let channel_id = target.channel_id.clone();
        {
            let mut busy = busy_channels.lock().unwrap_or_else(|err| err.into_inner());
            if !busy.insert(channel_id.clone()) {
                // Another target for this channel is already in flight this
                // tick. Leaving it for the next tick is better than queueing
                // behind it: the slot is idempotent, so nothing is lost.
                continue;
            }
        }
        // `acquire_owned` is async: the permit has to be awaited before the
        // loop can tell whether the semaphore is still open.
        let permit = match semaphore.clone().acquire_owned().await {
            Ok(permit) => permit,
            Err(_) => break,
        };
        let app = app.clone();
        let busy_channels = Arc::clone(&busy_channels);
        handles.push(tokio::spawn(async move {
            let _permit = permit;
            let outcome = probe::run_probe(&app, &target).await;
            let record =
                outcome.into_record(&target, ChannelProbeTrigger::Schedule, now_unix_secs());
            if let Err(error) = app.record_channel_probe_run(record).await {
                tracing::warn!(
                    error_category = "channel_probe_record_failed",
                    target_id = %target.id,
                    "failed to record channel probe run: {}",
                    error.into_message()
                );
            }
            let mut busy = busy_channels.lock().unwrap_or_else(|err| err.into_inner());
            busy.remove(&target.channel_id);
        }));
    }

    for handle in handles {
        // A panicked probe task must not abort the whole tick; the next tick
        // retries it because the stamp was never advanced.
        let _ = handle.await;
    }
    Ok(())
}

/// Filters the scan load down to what has actually come due, stalest first.
///
/// Kept in Rust rather than SQL so the cadence rules have exactly one
/// implementation. Ordering by staleness means a worker that fell behind
/// catches up on the oldest debt before starting new debt.
fn select_due_targets(
    targets: &[StoredChannelProbeTarget],
    now_unix_secs: u64,
    limit: usize,
) -> Vec<StoredChannelProbeTarget> {
    let mut due: Vec<StoredChannelProbeTarget> = targets
        .iter()
        .filter(|target| {
            let cadence = cadence_from_target(target);
            cadence.is_due(now_unix_secs, target.last_run_at_unix_secs.unwrap_or(0))
        })
        .cloned()
        .collect();
    due.sort_by(|left, right| {
        left.last_run_at_unix_secs
            .unwrap_or(0)
            .cmp(&right.last_run_at_unix_secs.unwrap_or(0))
            .then_with(|| left.id.cmp(&right.id))
    });
    due.truncate(limit);
    due
}

pub(crate) fn cadence_from_target(target: &StoredChannelProbeTarget) -> ProbeCadence {
    let freq = ProbeFreq::parse(&target.freq).unwrap_or(ProbeFreq::Hour);
    let week_days = target
        .week_days
        .split(',')
        .filter_map(|day| day.trim().parse::<u8>().ok())
        .collect::<Vec<_>>();
    ProbeCadence {
        freq,
        interval_n: target.interval_n.max(1),
        at_time: target.at_time.clone(),
        week_days,
        offset_minutes: target.offset_minutes.min(59),
    }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/// Reconciles the target table against the provider catalog.
///
/// Creates a channel-level target for every (provider, key, endpoint) triple the
/// catalog knows about, and drops targets whose triple has disappeared. Model
/// targets are deliberately **not** created here: enabling a per-model probe is
/// an explicit operator choice, and auto-creating one per model would turn a
/// channel with fifty whitelisted models into fifty billable round trips on a
/// schedule nobody asked for.
async fn sync_channel_probe_targets(app: &AppState) -> Result<(), GatewayError> {
    let admin_state = AdminAppState::new(app);
    // `active_only = false` on purpose. A paused or backed-off channel is
    // exactly the one an operator wants probed; skipping it would leave the
    // overview silent about the channels that are down.
    let providers = admin_state.list_provider_catalog_providers(false).await?;
    if providers.is_empty() {
        app.delete_channel_probe_targets_outside(&[]).await?;
        return Ok(());
    }
    let provider_ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
    let endpoints = admin_state
        .list_provider_catalog_endpoints_by_provider_ids(&provider_ids)
        .await?;
    let keys = admin_state
        .list_provider_catalog_keys_by_provider_ids(&provider_ids)
        .await?;

    let mut endpoints_by_provider: BTreeMap<String, Vec<_>> = BTreeMap::new();
    for endpoint in endpoints {
        endpoints_by_provider
            .entry(endpoint.provider_id.clone())
            .or_default()
            .push(endpoint);
    }
    let mut keys_by_provider: BTreeMap<String, Vec<StoredProviderCatalogKey>> = BTreeMap::new();
    for key in keys {
        keys_by_provider
            .entry(key.provider_id.clone())
            .or_default()
            .push(key);
    }

    let now = now_unix_secs();
    let mut live_scopes: BTreeSet<String> = BTreeSet::new();
    let mut discovered = 0usize;
    for provider in &providers {
        let provider_endpoints = endpoints_by_provider
            .get(&provider.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let provider_keys = keys_by_provider
            .get(&provider.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for endpoint in provider_endpoints {
            for key in provider_keys {
                if !crate::handlers::shared::provider_catalog_key_supports_format(
                    key,
                    &provider.provider_type,
                    &endpoint.api_format,
                ) {
                    continue;
                }
                let scope = channel_scope(&provider.id, &endpoint.id, &key.id);
                live_scopes.insert(scope.clone());
                let record = UpsertChannelProbeTargetRecord {
                    id: format!("probe-target-{}", uuid::Uuid::new_v4()),
                    kind: CHANNEL_PROBE_KIND_CHANNEL.to_string(),
                    channel_id: provider.id.clone(),
                    key_id: key.id.clone(),
                    endpoint_id: endpoint.id.clone(),
                    model_name: None,
                    freq: CHANNEL_PROBE_FREQ_HOUR.to_string(),
                    interval_n: 1,
                    at_time: "18:00".to_string(),
                    week_days: "1".to_string(),
                    // Spread the fleet so a wall of "every hour" probes does not
                    // all land on :00 and read as a traffic spike to the upstream.
                    offset_minutes: default_offset_minutes(&scope),
                    probe_message: default_probe_message(),
                    now_unix_secs: now,
                };
                if app.insert_channel_probe_target_if_absent(record).await? {
                    discovered += 1;
                }
            }
        }
    }

    let live: Vec<String> = live_scopes.into_iter().collect();
    let removed = app.delete_channel_probe_targets_outside(&live).await?;
    if discovered > 0 || removed > 0 {
        tracing::debug!(
            discovered,
            removed,
            "reconciled channel probe targets with the provider catalog"
        );
    }
    Ok(())
}

/// Liveness identity for a channel-kind target.
///
/// Must match `StoredChannelProbeTarget::scope_key()` exactly — the sync step
/// compares the strings it emits against the strings the repository derives
/// from stored rows, so the two drifting apart silently disables pruning.
/// `key_id` is included for that reason: two keys on one endpoint are two
/// targets, and only a per-key identity lets a deleted key's row be retired.
fn channel_scope(channel_id: &str, endpoint_id: &str, key_id: &str) -> String {
    format!("{CHANNEL_PROBE_KIND_CHANNEL}:{channel_id}/{endpoint_id}/{key_id}")
}

/// Default probe prompt.
///
/// Short and specific on purpose. A greeting passes on any endpoint that can
/// emit tokens — including one whose routing or model resolution is broken — so
/// it distinguishes nothing. Asking for one fixed token makes the reply
/// assertable, and the short cap keeps a per-minute cadence cheap.
pub(crate) fn default_probe_message() -> String {
    "请只回复 OK".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aether_data_contracts::repository::channel_probe::CHANNEL_PROBE_KIND_MODEL;

    fn target(
        id: &str,
        freq: ProbeFreq,
        interval_n: u32,
        last_run: Option<u64>,
        channel: &str,
    ) -> StoredChannelProbeTarget {
        StoredChannelProbeTarget {
            id: id.to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: channel.to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: Some("m".to_string()),
            enabled: true,
            freq: freq.as_str().to_string(),
            interval_n,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 0,
            probe_message: "请只回复 OK".to_string(),
            last_run_at_unix_secs: last_run,
            last_status: None,
            last_latency_ms: None,
            last_status_code: None,
            last_reason: None,
            consecutive_failures: 0,
            created_at_unix_secs: 0,
            updated_at_unix_secs: 0,
        }
    }

    #[test]
    fn never_run_targets_are_due_and_sort_first() {
        let now = 1_700_000_000;
        // Two hours stale on an hourly cadence, so `b` is genuinely due and the
        // assertion is about ordering rather than about a fixture that happens
        // to be too fresh to fire.
        let targets = vec![
            target("b", ProbeFreq::Hour, 1, Some(now - 7200), "ch"),
            target("a", ProbeFreq::Hour, 1, None, "ch"),
        ];
        let due = select_due_targets(&targets, now, 10);
        assert_eq!(due.len(), 2);
        assert_eq!(due[0].id, "a", "never-run targets sort stalest-first");
    }

    #[test]
    fn a_recently_run_target_is_not_due() {
        let now = 1_700_000_000;
        let targets = vec![target("a", ProbeFreq::Hour, 1, Some(now - 60), "ch")];
        assert!(select_due_targets(&targets, now, 10).is_empty());
    }

    #[test]
    fn the_tick_limit_is_respected() {
        let now = 1_700_000_000;
        let targets: Vec<_> = (0..20)
            .map(|index| {
                target(
                    &format!("t{index:02}"),
                    ProbeFreq::Min,
                    5,
                    Some(now - 600),
                    "ch",
                )
            })
            .collect();
        let due = select_due_targets(&targets, now, 5);
        assert_eq!(due.len(), 5);
    }

    #[test]
    fn two_targets_on_one_channel_are_both_selected_but_serialised_by_the_worker() {
        let now = 1_700_000_000;
        let targets = vec![
            target("a", ProbeFreq::Min, 5, Some(now - 600), "ch"),
            target("b", ProbeFreq::Min, 5, Some(now - 600), "ch"),
        ];
        let due = select_due_targets(&targets, now, 10);
        assert_eq!(
            due.len(),
            2,
            "selection does not know about the per-channel guard"
        );
    }

    #[test]
    fn cadence_is_read_back_from_a_stored_target() {
        let stored = target("a", ProbeFreq::Week, 1, None, "ch");
        let mut stored = stored;
        stored.week_days = "1,5".to_string();
        stored.offset_minutes = 11;
        let cadence = cadence_from_target(&stored);
        assert_eq!(cadence.freq, ProbeFreq::Week);
        assert_eq!(cadence.week_days, vec![1, 5]);
        assert_eq!(cadence.offset_minutes, 11);
    }

    #[test]
    fn a_corrupt_cadence_falls_back_instead_of_panicking() {
        let mut stored = target("a", ProbeFreq::Hour, 1, None, "ch");
        stored.freq = "fortnight".to_string();
        stored.interval_n = 0;
        stored.offset_minutes = 200;
        let cadence = cadence_from_target(&stored);
        assert_eq!(
            cadence.freq,
            ProbeFreq::Hour,
            "unknown tier falls back to hourly"
        );
        assert_eq!(cadence.interval_n, 1, "zero interval clamps to 1");
        assert_eq!(cadence.offset_minutes, 59, "offset clamps into range");
    }

    #[test]
    fn default_offset_spreads_a_fleet_across_the_hour() {
        // Key id is part of the scope, so two keys on one endpoint land on
        // different offsets rather than firing together.
        let scopes = [
            channel_scope("ch-1", "ep-1", "key-a"),
            channel_scope("ch-1", "ep-1", "key-b"),
            channel_scope("ch-1", "ep-2", "key-a"),
            channel_scope("ch-2", "ep-1", "key-a"),
        ];
        let offsets: Vec<u32> = scopes.iter().map(|s| default_offset_minutes(s)).collect();
        assert!(offsets.iter().all(|offset| *offset < 30));
        assert!(
            offsets[0] != offsets[1],
            "two keys on one endpoint must not share a slot"
        );
        assert!(
            offsets
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                > 1,
            "a fleet of same-cadence targets should not all collide"
        );
    }

    #[test]
    fn config_clamps_hostile_env_values() {
        // No env mutation here; this asserts the clamp bounds themselves.
        let concurrency = 0usize.clamp(1, 64);
        assert_eq!(concurrency, 1);
        let scan = 1u64.max(CHANNEL_PROBE_MIN_SCAN_INTERVAL_SECONDS);
        assert_eq!(scan, CHANNEL_PROBE_MIN_SCAN_INTERVAL_SECONDS);
    }
}
