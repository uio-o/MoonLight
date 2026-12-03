use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

use async_trait::async_trait;

use crate::DataLayerError;
use aether_data_contracts::repository::channel_probe::{
    ChannelProbeRunQuery, ChannelProbeRunRepository, ChannelProbeTargetPatch,
    ChannelProbeTargetReadRepository, ChannelProbeTargetWriteRepository, RecordChannelProbeRun,
    StoredChannelProbeRun, StoredChannelProbeTarget, UpsertChannelProbeTargetRecord,
};

/// Test-only stand-in for the Postgres repository. It mirrors the four
/// invariants the SQL leans on: a target is unique per
/// `(kind, channel_id, key_id, endpoint_id, model_name)`, re-discovering one is
/// a no-op, recording a run also advances the target stamp, and a run cannot
/// outlive the target it belongs to.
#[derive(Debug, Default)]
pub struct InMemoryChannelProbeRepository {
    targets: Mutex<BTreeMap<String, StoredChannelProbeTarget>>,
    runs: Mutex<Vec<StoredChannelProbeRun>>,
    quizzes: Mutex<BTreeMap<String, serde_json::Value>>,
    pelicans: Mutex<PelicanLedger>,
    artworks: Mutex<BTreeMap<String, String>>,
}

use aether_data_contracts::repository::channel_probe::PELICAN_ARTWORK_RETENTION_SECS;

fn current_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn artwork_is_expired(run: &StoredChannelProbeRun, now: u64) -> bool {
    now.saturating_sub(run.created_at_unix_secs) >= PELICAN_ARTWORK_RETENTION_SECS
}

fn mark_artwork_expired(run: &mut StoredChannelProbeRun) {
    if let Some(detail) = run
        .detail_json
        .as_mut()
        .filter(|detail| detail["has_artwork"] == true)
    {
        detail["has_artwork"] = false.into();
        detail["artwork_expired"] = true.into();
    }
}

#[derive(Debug, Default)]
struct PelicanLedger {
    review_required: BTreeSet<String>,
    configs: BTreeMap<String, serde_json::Value>,
    claims: BTreeMap<(String, String), (u64, String, bool)>,
}

fn pelican_snapshot(
    targets: &BTreeMap<String, StoredChannelProbeTarget>,
    ledger: &PelicanLedger,
    id: &str,
) -> Option<serde_json::Value> {
    let model = targets.get(id).filter(|target| target.is_model_kind())?;
    let name = model.model_name.as_ref()?;
    let channel = targets.values().find(|c| {
        c.kind == "channel"
            && c.enabled
            && c.channel_id == model.channel_id
            && c.key_id == model.key_id
            && c.endpoint_id == model.endpoint_id
    });
    let schedule = |target: &StoredChannelProbeTarget| serde_json::json!({"freq":target.freq,"interval_n":target.interval_n,"at_time":target.at_time,"week_days":target.week_days,"offset_minutes":target.offset_minutes});
    let claim = ledger.claims.get(&(model.channel_id.clone(), name.clone()));
    Some(
        serde_json::json!({"id":id,"enabled":model.enabled,"channel":model.channel_id,"key":model.key_id,"endpoint":model.endpoint_id,"model":name,"config":ledger.configs.get(id),"requires_confirmation":ledger.review_required.contains(id),"model_schedule":schedule(model),"channel_schedule":channel.map(schedule),"last_claim":claim.map(|(stamp,_,_)|stamp),"claim_id":claim.map(|(_,id,_)|id)}),
    )
}

fn daily_rate(target: &StoredChannelProbeTarget) -> f64 {
    match target.freq.trim().to_ascii_lowercase().as_str() {
        "min" | "minute" | "minutes" => 1440.0 / f64::from(target.interval_n.max(1)),
        "hour" | "hours" => 24.0 / f64::from(target.interval_n.max(1)),
        "day" | "daily" => 1.0,
        "week" | "weekly" => {
            target
                .week_days
                .split(',')
                .filter_map(|s| s.trim().parse::<u8>().ok())
                .filter(|d| (1..=7).contains(d))
                .collect::<BTreeSet<_>>()
                .len()
                .max(1) as f64
                / 7.0
        }
        _ => 1440.0,
    }
}

impl InMemoryChannelProbeRepository {
    pub fn seed_targets<I>(items: I) -> Self
    where
        I: IntoIterator<Item = StoredChannelProbeTarget>,
    {
        let mut targets = BTreeMap::new();
        for item in items {
            targets.insert(item.id.clone(), item);
        }
        Self {
            targets: Mutex::new(targets),
            runs: Mutex::new(Vec::new()),
            quizzes: Default::default(),
            pelicans: Default::default(),
            artworks: Default::default(),
        }
    }

    pub fn seed_runs<I>(items: I) -> Self
    where
        I: IntoIterator<Item = StoredChannelProbeRun>,
    {
        Self {
            targets: Mutex::new(BTreeMap::new()),
            runs: Mutex::new(items.into_iter().collect()),
            quizzes: Default::default(),
            pelicans: Default::default(),
            artworks: Default::default(),
        }
    }
}

fn run_summary(run: &StoredChannelProbeRun) -> StoredChannelProbeRun {
    let mut summary = run.clone();
    if run.kind == "pelican" && artwork_is_expired(run, current_unix_secs()) {
        mark_artwork_expired(&mut summary);
    }
    summary
}

/// The conflict key of the unique index: a model probe is scoped by model name,
/// a channel probe is not, so `None` only conflicts with `None`.
fn same_scope(target: &StoredChannelProbeTarget, record: &UpsertChannelProbeTargetRecord) -> bool {
    target.kind == record.kind
        && target.channel_id == record.channel_id
        && target.key_id == record.key_id
        && target.endpoint_id == record.endpoint_id
        && target.model_name == record.model_name
}

fn new_enabled_target(record: UpsertChannelProbeTargetRecord) -> StoredChannelProbeTarget {
    StoredChannelProbeTarget {
        id: record.id,
        kind: record.kind,
        channel_id: record.channel_id,
        key_id: record.key_id,
        endpoint_id: record.endpoint_id,
        model_name: record.model_name,
        archived: false,
        enabled: true,
        freq: record.freq,
        interval_n: record.interval_n,
        at_time: record.at_time,
        week_days: record.week_days,
        offset_minutes: record.offset_minutes,
        probe_message: record.probe_message,
        last_run_at_unix_secs: None,
        last_status: None,
        last_latency_ms: None,
        last_status_code: None,
        last_reason: None,
        consecutive_failures: 0,
        created_at_unix_secs: record.now_unix_secs,
        updated_at_unix_secs: record.now_unix_secs,
    }
}

/// Postgres orders by `channel_id, endpoint_id, model_name NULLS FIRST`; the id
/// only breaks ties so the in-memory answer is deterministic rather than
/// insertion-ordered.
fn target_order(target: &StoredChannelProbeTarget) -> (&str, &str, u8, &str, &str) {
    let model = match target.model_name.as_deref() {
        Some(model) if !model.trim().is_empty() => (1, model),
        _ => (0, ""),
    };
    (
        target.channel_id.as_str(),
        target.endpoint_id.as_str(),
        model.0,
        model.1,
        target.id.as_str(),
    )
}

#[async_trait]
impl ChannelProbeTargetReadRepository for InMemoryChannelProbeRepository {
    async fn list_channel_probe_targets(
        &self,
        kind: Option<&str>,
    ) -> Result<Vec<StoredChannelProbeTarget>, DataLayerError> {
        let targets = self.targets.lock().expect("channel probe repository lock");
        let mut listed: Vec<StoredChannelProbeTarget> = targets
            .values()
            .filter(|target| kind.is_none_or(|kind| target.kind == kind))
            .cloned()
            .collect();
        listed.sort_by(|left, right| target_order(left).cmp(&target_order(right)));
        Ok(listed)
    }

    async fn find_channel_probe_target(
        &self,
        id: &str,
    ) -> Result<Option<StoredChannelProbeTarget>, DataLayerError> {
        let targets = self.targets.lock().expect("channel probe repository lock");
        Ok(targets.get(id).cloned())
    }

    async fn list_scan_channel_probe_targets(
        &self,
        limit: usize,
    ) -> Result<Vec<StoredChannelProbeTarget>, DataLayerError> {
        let targets = self.targets.lock().expect("channel probe repository lock");
        let mut listed: Vec<StoredChannelProbeTarget> = targets
            .values()
            .filter(|target| target.enabled)
            .cloned()
            .collect();
        // `Option<u64>` orders `None` before every `Some`, which is exactly the
        // `NULLS FIRST` stalest-first order the worker's scan pass needs.
        listed.sort_by(|left, right| {
            left.last_run_at_unix_secs
                .cmp(&right.last_run_at_unix_secs)
                .then_with(|| left.id.cmp(&right.id))
        });
        listed.truncate(limit);
        Ok(listed)
    }
}

#[async_trait]
impl ChannelProbeTargetWriteRepository for InMemoryChannelProbeRepository {
    async fn enroll_channel_probe_targets(
        &self,
        records: Vec<UpsertChannelProbeTargetRecord>,
    ) -> Result<(), DataLayerError> {
        if records.is_empty() {
            return Ok(());
        }
        let mut targets = self.targets.lock().expect("channel probe repository lock");
        // Stage the batch so a later validation or primary-key error cannot
        // publish earlier inserts or re-enables.
        let mut staged = targets.clone();
        for record in records {
            record.validate()?;
            if let Some(target) = staged
                .values_mut()
                .find(|target| same_scope(target, &record))
            {
                target.enabled = true;
                target.archived = false;
            } else {
                if staged.contains_key(&record.id) {
                    return Err(DataLayerError::Sql(format!(
                        "channel_probe_targets.id {} already exists",
                        record.id
                    )));
                }
                let stored = new_enabled_target(record);
                staged.insert(stored.id.clone(), stored);
            }
        }
        *targets = staged;
        Ok(())
    }

    async fn insert_channel_probe_target_if_absent(
        &self,
        record: UpsertChannelProbeTargetRecord,
    ) -> Result<bool, DataLayerError> {
        record.validate()?;
        let mut targets = self.targets.lock().expect("channel probe repository lock");
        if targets.values().any(|target| same_scope(target, &record)) {
            return Ok(false);
        }
        let stored = new_enabled_target(record);
        targets.insert(stored.id.clone(), stored);
        Ok(true)
    }

    async fn patch_channel_probe_target(
        &self,
        id: &str,
        patch: ChannelProbeTargetPatch,
    ) -> Result<Option<StoredChannelProbeTarget>, DataLayerError> {
        patch.validate()?;
        let mut targets = self.targets.lock().expect("channel probe repository lock");
        let Some(target) = targets.get_mut(id) else {
            return Ok(None);
        };
        if patch.is_empty() {
            return Ok(Some(target.clone()));
        }
        let previous_rate = daily_rate(target);
        if let Some(archived) = patch.archived { target.archived = archived; }
        if let Some(enabled) = patch.enabled {
            target.enabled = enabled;
            if enabled { target.archived = false; }
        }
        if let Some(freq) = patch.freq {
            target.freq = freq;
        }
        if let Some(interval_n) = patch.interval_n {
            target.interval_n = interval_n;
        }
        if let Some(at_time) = patch.at_time {
            target.at_time = at_time;
        }
        if let Some(week_days) = patch.week_days {
            target.week_days = week_days;
        }
        if let Some(offset_minutes) = patch.offset_minutes {
            target.offset_minutes = offset_minutes;
        }
        if let Some(probe_message) = patch.probe_message {
            target.probe_message = probe_message;
        }
        target.updated_at_unix_secs = patch.now_unix_secs;
        let result = target.clone();
        let mut ledger = self.pelicans.lock().unwrap();
        if daily_rate(&result) > previous_rate {
            let mut changed = Vec::new();
            for (child, config) in &ledger.configs {
                if targets.get(child).is_some_and(|c| {
                    c.channel_id == result.channel_id
                        && c.key_id == result.key_id
                        && c.endpoint_id == result.endpoint_id
                }) && ((child == id && config["source"] == "model")
                    || (result.kind == "channel" && config["source"] == "channel"))
                {
                    changed.push(child.clone());
                }
            }
            ledger.review_required.extend(changed);
        }
        Ok(Some(result))
    }

    async fn delete_channel_probe_targets_outside(
        &self,
        live_scopes: &[String],
    ) -> Result<u64, DataLayerError> {
        let live: BTreeSet<&str> = live_scopes.iter().map(String::as_str).collect();
        let mut targets = self.targets.lock().expect("channel probe repository lock");
        let stale: Vec<String> = targets
            .values()
            .filter(|target| !target.archived && !target.is_in_live_scopes(&live))
            .map(|target| target.id.clone())
            .collect();
        let mut removed = 0u64;
        for id in &stale {
            if targets.remove(id).is_some() {
                self.quizzes.lock().unwrap().remove(id);
                removed += 1;
            }
        }
        drop(targets);

        // `ON DELETE CASCADE`: a run whose target is gone has nothing left to
        // describe, and leaving it behind would keep showing a stale stamp in
        // the overview.
        let mut runs = self.runs.lock().expect("channel probe repository lock");
        runs.retain(|run| !stale.contains(&run.target_id));
        self.artworks
            .lock()
            .unwrap()
            .retain(|id, _| runs.iter().any(|run| &run.id == id));
        Ok(removed)
    }
}

#[async_trait]
impl ChannelProbeRunRepository for InMemoryChannelProbeRepository {
    async fn quiz_config(&self, id: &str) -> Result<Option<serde_json::Value>, DataLayerError> {
        Ok(self.quizzes.lock().unwrap().get(id).cloned())
    }
    async fn active_quizzes(&self) -> Result<Vec<String>, DataLayerError> {
        let targets = self.targets.lock().unwrap();
        Ok(self.quizzes.lock().unwrap().keys().filter(|id| targets.get(*id).is_some_and(|target| target.enabled)).cloned().collect())
    }
    async fn set_quiz_config(&self, id: &str, expected: Option<&serde_json::Value>, replacement: Option<&serde_json::Value>) -> Result<bool, DataLayerError> {
        let targets = self.targets.lock().unwrap();
        if !targets.get(id).is_some_and(|target| target.enabled && target.is_model_kind()) { return Ok(false); }
        let mut quizzes = self.quizzes.lock().unwrap();
        if quizzes.get(id) != expected { return Ok(false); }
        if let Some(config) = replacement { quizzes.insert(id.into(), config.clone()); } else { quizzes.remove(id); }
        Ok(true)
    }
    async fn pelican_state(&self, id: &str) -> Result<Option<serde_json::Value>, DataLayerError> {
        let targets = self.targets.lock().unwrap();
        Ok(pelican_snapshot(
            &targets,
            &self.pelicans.lock().unwrap(),
            id,
        ))
    }

    async fn active_pelicans(&self) -> Result<Vec<serde_json::Value>, DataLayerError> {
        let targets = self.targets.lock().unwrap();
        let ledger = self.pelicans.lock().unwrap();
        Ok(ledger
            .configs
            .iter()
            .filter(|(id, c)| targets.get(*id).is_some_and(|t| t.enabled) && c["paused"] == false && !ledger.review_required.contains(*id))
            .filter_map(|(id, _)| pelican_snapshot(&targets, &ledger, id))
            .collect())
    }

    async fn change_pelican(
        &self,
        id: &str,
        expected: &serde_json::Value,
        action: aether_data_contracts::repository::channel_probe::PelicanChange,
    ) -> Result<bool, DataLayerError> {
        use aether_data_contracts::repository::channel_probe::PelicanChange;
        let targets = self.targets.lock().unwrap();
        let mut ledger = self.pelicans.lock().unwrap();
        if pelican_snapshot(&targets, &ledger, id).as_ref() != Some(expected) {
            return Ok(false);
        }
        match action {
            PelicanChange::Configure(None) => {
                ledger.review_required.remove(id);
                ledger.configs.remove(id);
            }
            PelicanChange::Configure(Some(config)) if expected["enabled"] == true => {
                ledger.review_required.remove(id);
                ledger.configs.insert(id.into(), config);
            }
            PelicanChange::Claim { run_id, trigger }
                if expected["enabled"] == true && expected["requires_confirmation"] != true && expected["config"]["paused"] == false =>
            {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                let key = (
                    expected["channel"].as_str().unwrap().into(),
                    expected["model"].as_str().unwrap().into(),
                );
                if ledger
                    .claims
                    .get(&key)
                    .is_some_and(|(last, _, _)| now < last.saturating_add(86400))
                {
                    return Ok(false);
                }
                ledger.claims.insert(key, (now, run_id.clone(), false));
                let target = &targets[id];
                self.runs.lock().unwrap().push(StoredChannelProbeRun {
                    id: run_id,
                    target_id: id.into(),
                    kind: "pelican".into(),
                    channel_id: target.channel_id.clone(),
                    key_id: target.key_id.clone(),
                    endpoint_id: target.endpoint_id.clone(),
                    model_name: target.model_name.clone(),
                    status: "skip".into(),
                    trigger_source: trigger.as_str().into(),
                    latency_ms: None,
                    status_code: None,
                    reason: Some("已派发，尚未收到结果".into()),
                    detail_json: None,
                    created_at_unix_secs: now,
                });
            }
            PelicanChange::DispatchOnce { run_id }
                if expected["enabled"] == true && expected["requires_confirmation"] != true && expected["config"]["paused"] == false =>
            {
                let key = (
                    expected["channel"].as_str().unwrap().into(),
                    expected["model"].as_str().unwrap().into(),
                );
                let Some((stamp, id, sent)) = ledger.claims.get_mut(&key) else {
                    return Ok(false);
                };
                if *sent || *id != run_id {
                    return Ok(false);
                }
                *sent = true;
                *stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
            }
            _ => return Ok(false),
        }
        Ok(true)
    }

    async fn pelican_artwork(&self, id: &str) -> Result<Option<String>, DataLayerError> {
        let runs = self.runs.lock().expect("channel probe repository lock");
        if !runs
            .iter()
            .any(|run| run.id == id && !artwork_is_expired(run, current_unix_secs()))
        {
            return Ok(None);
        }
        Ok(self.artworks.lock().unwrap().get(id).cloned())
    }

    async fn expire_pelican_artwork(&self, now: u64) -> Result<u64, DataLayerError> {
        let mut runs = self.runs.lock().unwrap();
        let mut artworks = self.artworks.lock().unwrap();
        let before = artworks.len();
        for run in runs.iter_mut().filter(|run| artwork_is_expired(run, now)) {
            if artworks.remove(&run.id).is_some() {
                mark_artwork_expired(run);
            }
        }
        Ok((before - artworks.len()) as u64)
    }

    async fn update_pelican_score(
        &self,
        id: &str,
        detail: serde_json::Value,
        reason: String,
    ) -> Result<Option<StoredChannelProbeRun>, DataLayerError> {
        let mut runs = self.runs.lock().unwrap();
        let Some(run) = runs.iter_mut().find(|run| {
            run.id == id
                && run.kind == "pelican"
                && !artwork_is_expired(run, current_unix_secs())
                && run
                    .detail_json
                    .as_ref()
                    .is_some_and(|value| value["scoring_failed"] == true)
        }) else {
            return Ok(None);
        };
        if !self.artworks.lock().unwrap().contains_key(id) {
            return Ok(None);
        }
        run.detail_json = Some(detail);
        run.reason = Some(reason);
        Ok(Some(run.clone()))
    }

    async fn record_channel_probe_run(
        &self,
        record: RecordChannelProbeRun,
    ) -> Result<StoredChannelProbeRun, DataLayerError> {
        record.validate()?;
        let mut stored = StoredChannelProbeRun {
            id: record.id,
            target_id: record.target_id,
            kind: record.kind,
            channel_id: record.channel_id,
            key_id: record.key_id,
            endpoint_id: record.endpoint_id,
            model_name: record.model_name,
            status: record.status.as_str().to_string(),
            trigger_source: record.trigger.as_str().to_string(),
            latency_ms: record.latency_ms,
            status_code: record.status_code,
            reason: record.reason,
            detail_json: record.detail_json,
            created_at_unix_secs: record.now_unix_secs,
        };

        let mut targets = self.targets.lock().expect("channel probe repository lock");
        let Some(target) = targets.get_mut(&stored.target_id) else {
            // The foreign key: a run without its target is an orphan, and the
            // Postgres statement refuses to write one.
            return Err(DataLayerError::Sql(format!(
                "channel_probe_runs.target_id {} does not reference a stored target",
                stored.target_id
            )));
        };
        if stored.kind == "quiz" {
            self.runs.lock().unwrap().push(stored.clone());
            return Ok(stored);
        }
        if stored.kind == "pelican" {
            let mut runs = self.runs.lock().expect("channel probe repository lock");
            let mut artworks = self.artworks.lock().unwrap();
            let existing = runs.iter_mut().find(|run| run.id == stored.id);
            if let Some(run) = existing.as_ref() {
                if run.kind != "pelican"
                    || run.target_id != stored.target_id
                    || artwork_is_expired(run, current_unix_secs())
                    || run
                        .detail_json
                        .as_ref()
                        .is_some_and(|detail| detail["artwork_expired"] == true)
                {
                    return Err(DataLayerError::InvalidInput(
                        "cannot replace this pelican run".into(),
                    ));
                }
                stored.created_at_unix_secs = run.created_at_unix_secs;
            }
            if let Some(serde_json::Value::String(artwork)) = stored
                .detail_json
                .as_mut()
                .and_then(|detail| detail.as_object_mut())
                .and_then(|detail| detail.remove("artwork"))
            {
                artworks.insert(stored.id.clone(), artwork);
            }
            let summary = stored.clone();
            if let Some(existing) = existing {
                *existing = stored;
            } else {
                runs.push(stored);
            }
            return Ok(summary);
        }
        target.last_run_at_unix_secs = Some(stored.created_at_unix_secs);
        target.last_status = Some(stored.status.clone());
        target.last_latency_ms = stored.latency_ms;
        target.last_status_code = stored.status_code;
        target.last_reason = stored.reason.clone();
        target.consecutive_failures = if record.status.counts_as_failure() {
            target.consecutive_failures + 1
        } else {
            0
        };
        target.updated_at_unix_secs = stored.created_at_unix_secs;
        drop(targets);

        let mut runs = self.runs.lock().expect("channel probe repository lock");
        runs.push(stored.clone());
        Ok(stored)
    }

    async fn list_channel_probe_runs(
        &self,
        query: ChannelProbeRunQuery,
    ) -> Result<Vec<StoredChannelProbeRun>, DataLayerError> {
        let runs = self.runs.lock().expect("channel probe repository lock");
        let mut listed: Vec<StoredChannelProbeRun> = runs
            .iter()
            .filter(|run| {
                query
                    .target_id
                    .as_deref()
                    .is_none_or(|target_id| run.target_id == target_id)
            })
            .filter(|run| {
                query
                    .channel_id
                    .as_deref()
                    .is_none_or(|channel_id| run.channel_id == channel_id)
            })
            .filter(|run| query.kind.as_deref().is_none_or(|kind| run.kind == kind))
            .filter(|run| {
                query
                    .model_name
                    .as_deref()
                    .is_none_or(|model_name| run.model_name.as_deref() == Some(model_name))
            })
            .filter(|run| {
                query
                    .status
                    .as_deref()
                    .is_none_or(|status| run.status == status)
            })
            .filter(|run| {
                query
                    .before_unix_secs
                    .is_none_or(|before| run.created_at_unix_secs < before)
            })
            .map(run_summary)
            .collect();
        listed.sort_by(|left, right| {
            right
                .created_at_unix_secs
                .cmp(&left.created_at_unix_secs)
                .then_with(|| left.id.cmp(&right.id))
        });
        listed.truncate(query.normalized_limit() as usize);
        Ok(listed)
    }

    async fn list_channel_probe_run_history(
        &self,
        per_target_limit: u32,
    ) -> Result<Vec<StoredChannelProbeRun>, DataLayerError> {
        // Mirrors the Postgres window query: newest `per_target_limit` runs per
        // target, not the newest `per_target_limit` runs overall. Sorting the
        // whole vector once and then taking a prefix per target is O(n log n)
        // and exact, where a running "keep the newest N" map is not — the map
        // would evict a run that a later, older one should not displace.
        let per_target_limit = per_target_limit.clamp(1, 200) as usize;
        let runs = self.runs.lock().expect("channel probe repository lock");
        let mut ordered: Vec<&StoredChannelProbeRun> =
            runs.iter().filter(|run| !matches!(run.kind.as_str(), "pelican" | "quiz")).collect();
        ordered.sort_by(|left, right| {
            right
                .created_at_unix_secs
                .cmp(&left.created_at_unix_secs)
                .then_with(|| right.id.cmp(&left.id))
        });
        let mut taken: BTreeMap<&str, usize> = BTreeMap::new();
        let mut listed: Vec<StoredChannelProbeRun> = Vec::new();
        for run in ordered {
            let used = taken.entry(run.target_id.as_str()).or_insert(0);
            if *used >= per_target_limit {
                continue;
            }
            *used += 1;
            listed.push(run.clone());
        }
        listed.sort_by(|left, right| {
            right
                .created_at_unix_secs
                .cmp(&left.created_at_unix_secs)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(listed)
    }

    async fn prune_channel_probe_runs_before(
        &self,
        cutoff_unix_secs: u64,
    ) -> Result<u64, DataLayerError> {
        let archived: BTreeSet<_> = self.targets.lock().unwrap().values().filter(|target| target.archived).map(|target| target.id.clone()).collect();
        let mut runs = self.runs.lock().expect("channel probe repository lock");
        let before = runs.len();
        runs.retain(|run| run.kind == "pelican" || archived.contains(&run.target_id) || run.created_at_unix_secs >= cutoff_unix_secs);
        Ok((before - runs.len()) as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::InMemoryChannelProbeRepository;
    use aether_data_contracts::repository::channel_probe::{
        ChannelProbeRunQuery, ChannelProbeRunRepository, ChannelProbeStatus,
        ChannelProbeTargetPatch, ChannelProbeTargetReadRepository,
        ChannelProbeTargetWriteRepository, ChannelProbeTrigger, RecordChannelProbeRun,
        StoredChannelProbeRun, StoredChannelProbeTarget, UpsertChannelProbeTargetRecord,
        CHANNEL_PROBE_FREQ_HOUR, CHANNEL_PROBE_FREQ_MIN, CHANNEL_PROBE_KIND_CHANNEL,
        CHANNEL_PROBE_KIND_MODEL,
    };

    fn upsert(id: &str, kind: &str, model_name: Option<&str>) -> UpsertChannelProbeTargetRecord {
        UpsertChannelProbeTargetRecord {
            id: id.to_string(),
            kind: kind.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: model_name.map(str::to_string),
            freq: CHANNEL_PROBE_FREQ_HOUR.to_string(),
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 7,
            probe_message: "reply OK".to_string(),
            now_unix_secs: 1_700_000_000,
        }
    }

    fn target(id: &str) -> StoredChannelProbeTarget {
        StoredChannelProbeTarget {
            id: id.to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: Some("model-a".to_string()),
            archived: false,
            enabled: true,
            freq: CHANNEL_PROBE_FREQ_HOUR.to_string(),
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 7,
            probe_message: "reply OK".to_string(),
            last_run_at_unix_secs: None,
            last_status: None,
            last_latency_ms: None,
            last_status_code: None,
            last_reason: None,
            consecutive_failures: 0,
            created_at_unix_secs: 1_700_000_000,
            updated_at_unix_secs: 1_700_000_000,
        }
    }

    fn run(
        id: &str,
        target_id: &str,
        status: ChannelProbeStatus,
        at: u64,
    ) -> RecordChannelProbeRun {
        RecordChannelProbeRun {
            id: id.to_string(),
            target_id: target_id.to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: Some("model-a".to_string()),
            status,
            trigger: ChannelProbeTrigger::Schedule,
            latency_ms: Some(120),
            status_code: Some(200),
            reason: None,
            detail_json: None,
            now_unix_secs: at,
        }
    }

    #[tokio::test]
    async fn pelican_artwork_expires_but_its_score_is_retained() {
        let now = super::current_unix_secs();
        let expires = now + super::PELICAN_ARTWORK_RETENTION_SECS;
        let model = target("model");
        let repo = InMemoryChannelProbeRepository::seed_targets([model.clone()]);
        let mut record = run("artwork", "model", ChannelProbeStatus::Ok, now);
        record.kind = "pelican".into();
        record.detail_json = Some(serde_json::json!({ "has_artwork": true, "artwork": "<svg/>" }));
        let stored = repo.record_channel_probe_run(record).await.unwrap();
        assert_eq!(
            stored.detail_json,
            Some(serde_json::json!({ "has_artwork": true }))
        );
        assert_eq!(
            repo.list_channel_probe_runs(Default::default())
                .await
                .unwrap(),
            vec![stored]
        );
        assert_eq!(
            repo.pelican_artwork("artwork").await.unwrap().as_deref(),
            Some("<svg/>")
        );
        assert!(repo
            .list_channel_probe_run_history(30)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            repo.find_channel_probe_target("model").await.unwrap(),
            Some(model)
        );
        assert_eq!(repo.expire_pelican_artwork(expires - 1).await.unwrap(), 0);
        assert_eq!(repo.expire_pelican_artwork(expires).await.unwrap(), 1);
        assert_eq!(repo.expire_pelican_artwork(expires + 1).await.unwrap(), 0);
        repo.prune_channel_probe_runs_before(expires + 1)
            .await
            .unwrap();
        assert!(repo.pelican_artwork("artwork").await.unwrap().is_none());
        let history = repo
            .list_channel_probe_runs(Default::default())
            .await
            .unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(
            history[0].detail_json.as_ref().unwrap()["artwork_expired"],
            true
        );
    }

    #[tokio::test]
    async fn enrollment_is_additive_and_idempotent() {
        let mut existing = StoredChannelProbeTarget {
            enabled: false,
            freq: CHANNEL_PROBE_FREQ_MIN.into(),
            interval_n: 9,
            at_time: "12:30".into(),
            week_days: "2,5".into(),
            offset_minutes: 3,
            probe_message: "custom message".into(),
            last_run_at_unix_secs: Some(200),
            last_status: Some("bad".into()),
            last_latency_ms: Some(31),
            last_status_code: Some(503),
            last_reason: Some("unavailable".into()),
            consecutive_failures: 2,
            created_at_unix_secs: 100,
            updated_at_unix_secs: 200,
            ..target("original")
        };
        let unrelated = StoredChannelProbeTarget {
            enabled: false,
            model_name: Some("model-c".into()),
            ..target("unrelated")
        };
        let repository =
            InMemoryChannelProbeRepository::seed_targets([existing.clone(), unrelated.clone()]);
        let records = vec![
            upsert("alternate", CHANNEL_PROBE_KIND_MODEL, Some("model-a")),
            upsert("new", CHANNEL_PROBE_KIND_MODEL, Some("model-b")),
            upsert("duplicate", CHANNEL_PROBE_KIND_MODEL, Some("model-b")),
        ];
        existing.enabled = true;
        let new = StoredChannelProbeTarget {
            model_name: Some("model-b".into()),
            ..target("new")
        };
        let expected = vec![existing, new, unrelated];
        for batch in [records.clone(), records, Vec::new()] {
            repository
                .enroll_channel_probe_targets(batch)
                .await
                .expect("enroll");
            assert_eq!(
                repository
                    .list_channel_probe_targets(None)
                    .await
                    .expect("list"),
                expected
            );
        }
    }

    #[tokio::test]
    async fn enrolling_the_same_model_keeps_its_recorded_runs_and_schedule() {
        let original = StoredChannelProbeTarget {
            interval_n: 4,
            offset_minutes: 19,
            ..target("original")
        };
        let repository = InMemoryChannelProbeRepository::seed_targets([original]);
        let recorded = repository
            .record_channel_probe_run(run(
                "first",
                "original",
                ChannelProbeStatus::Ok,
                1_700_000_100,
            ))
            .await
            .expect("record");
        let before = repository
            .list_channel_probe_targets(None)
            .await
            .expect("targets");
        repository
            .enroll_channel_probe_targets(vec![upsert(
                "duplicate",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-a"),
            )])
            .await
            .expect("enroll");
        assert_eq!(
            repository
                .list_channel_probe_targets(None)
                .await
                .expect("targets"),
            before
        );
        assert_eq!(
            repository
                .list_channel_probe_run_history(30)
                .await
                .expect("history"),
            vec![recorded]
        );
    }

    #[tokio::test]
    async fn failed_enrollment_rolls_back_reenables_and_inserts() {
        let existing = StoredChannelProbeTarget {
            enabled: false,
            ..target("original")
        };
        let repository = InMemoryChannelProbeRepository::seed_targets([existing.clone()]);
        for failing in [
            upsert("", CHANNEL_PROBE_KIND_MODEL, Some("model-a")),
            upsert("original", CHANNEL_PROBE_KIND_CHANNEL, None),
            upsert("new", CHANNEL_PROBE_KIND_CHANNEL, None),
        ] {
            let batch = vec![
                upsert("alternate", CHANNEL_PROBE_KIND_MODEL, Some("model-a")),
                upsert("new", CHANNEL_PROBE_KIND_MODEL, Some("model-b")),
                failing,
            ];
            assert!(repository
                .enroll_channel_probe_targets(batch)
                .await
                .is_err());
            assert_eq!(
                repository
                    .list_channel_probe_targets(None)
                    .await
                    .expect("list"),
                vec![existing.clone()]
            );
        }
    }

    #[tokio::test]
    async fn a_discovered_target_is_only_created_once() {
        let repository = InMemoryChannelProbeRepository::default();
        assert!(repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-1",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-a")
            ))
            .await
            .expect("first insert"));
        assert!(
            !repository
                .insert_channel_probe_target_if_absent(upsert(
                    "cpt-2",
                    CHANNEL_PROBE_KIND_MODEL,
                    Some("model-a")
                ))
                .await
                .expect("second insert"),
            "the same scope must not be re-created under a new id"
        );

        // A different model on the same endpoint is a different question.
        assert!(repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-3",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-b")
            ))
            .await
            .expect("second model insert"));
        assert!(repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-4",
                CHANNEL_PROBE_KIND_CHANNEL,
                None
            ))
            .await
            .expect("channel probe insert"));

        let listed = repository
            .list_channel_probe_targets(Some(CHANNEL_PROBE_KIND_MODEL))
            .await
            .expect("list");
        assert_eq!(
            listed
                .iter()
                .map(|target| target.id.as_str())
                .collect::<Vec<_>>(),
            vec!["cpt-1", "cpt-3"],
            "the channel probe is filtered out and the two models stay apart"
        );

        let channel_kind = repository
            .list_channel_probe_targets(Some(CHANNEL_PROBE_KIND_CHANNEL))
            .await
            .expect("list");
        assert_eq!(channel_kind.len(), 1);
        assert_eq!(channel_kind[0].id, "cpt-4");
        assert!(
            channel_kind[0].model_name.is_none(),
            "a channel probe never names a model"
        );
    }

    #[tokio::test]
    async fn the_scan_pass_orders_stalest_first_and_skips_disabled_targets() {
        let targets = vec![
            StoredChannelProbeTarget {
                last_run_at_unix_secs: Some(1_700_000_500),
                ..target("cpt-1")
            },
            StoredChannelProbeTarget {
                last_run_at_unix_secs: None,
                ..target("cpt-2")
            },
            StoredChannelProbeTarget {
                last_run_at_unix_secs: Some(1_700_000_100),
                ..target("cpt-3")
            },
            StoredChannelProbeTarget {
                enabled: false,
                last_run_at_unix_secs: None,
                ..target("cpt-4")
            },
        ];
        let repository = InMemoryChannelProbeRepository::seed_targets(targets);

        let scan = repository
            .list_scan_channel_probe_targets(10)
            .await
            .expect("scan");
        assert_eq!(
            scan.iter()
                .map(|target| target.id.as_str())
                .collect::<Vec<_>>(),
            vec!["cpt-2", "cpt-3", "cpt-1"],
            "never-run targets come first, then the stalest, and disabled ones are skipped"
        );

        let limited = repository
            .list_scan_channel_probe_targets(1)
            .await
            .expect("scan");
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].id, "cpt-2");
    }

    #[tokio::test]
    async fn recording_a_run_advances_the_stamp_and_resets_the_streak() {
        let repository = InMemoryChannelProbeRepository::default();
        repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-1",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-a"),
            ))
            .await
            .expect("insert");

        repository
            .record_channel_probe_run(run(
                "cpr-1",
                "cpt-1",
                ChannelProbeStatus::Bad,
                1_700_000_100,
            ))
            .await
            .expect("first run");
        repository
            .record_channel_probe_run(run(
                "cpr-2",
                "cpt-1",
                ChannelProbeStatus::Warn,
                1_700_000_200,
            ))
            .await
            .expect("second run");
        let stamped = repository
            .record_channel_probe_run(run("cpr-3", "cpt-1", ChannelProbeStatus::Ok, 1_700_000_300))
            .await
            .expect("third run");
        assert_eq!(stamped.status, "ok");

        let target = repository
            .find_channel_probe_target("cpt-1")
            .await
            .expect("find")
            .expect("target");
        assert_eq!(target.last_run_at_unix_secs, Some(1_700_000_300));
        assert_eq!(target.last_status.as_deref(), Some("ok"));
        assert_eq!(target.last_latency_ms, Some(120));
        assert_eq!(target.last_status_code, Some(200));
        assert_eq!(target.consecutive_failures, 0);

        repository
            .record_channel_probe_run(run(
                "cpr-4",
                "cpt-1",
                ChannelProbeStatus::Bad,
                1_700_000_400,
            ))
            .await
            .expect("fourth run");
        repository
            .record_channel_probe_run(run(
                "cpr-5",
                "cpt-1",
                ChannelProbeStatus::Skip,
                1_700_000_500,
            ))
            .await
            .expect("fifth run");
        let target = repository
            .find_channel_probe_target("cpt-1")
            .await
            .expect("find")
            .expect("target");
        assert_eq!(
            target.consecutive_failures, 0,
            "a skip is an absence of evidence, not evidence"
        );
    }

    #[tokio::test]
    async fn a_run_without_its_target_is_refused() {
        let repository = InMemoryChannelProbeRepository::default();
        assert!(repository
            .record_channel_probe_run(run(
                "cpr-1",
                "cpt-missing",
                ChannelProbeStatus::Ok,
                1_700_000_100
            ))
            .await
            .is_err());
        assert!(
            repository
                .list_channel_probe_runs(ChannelProbeRunQuery::default())
                .await
                .expect("list")
                .is_empty(),
            "a refused write must not leave a partial run behind"
        );
    }

    #[tokio::test]
    async fn a_patch_only_touches_the_fields_it_carries() {
        let repository = InMemoryChannelProbeRepository::default();
        repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-1",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-a"),
            ))
            .await
            .expect("insert");

        assert!(repository
            .patch_channel_probe_target("cpt-unknown", ChannelProbeTargetPatch::default())
            .await
            .expect("patch")
            .is_none());

        let patched = repository
            .patch_channel_probe_target(
                "cpt-1",
                ChannelProbeTargetPatch {
                    freq: Some(CHANNEL_PROBE_FREQ_MIN.to_string()),
                    now_unix_secs: 1_700_009_999,
                    ..Default::default()
                },
            )
            .await
            .expect("patch")
            .expect("target");
        assert_eq!(patched.freq, CHANNEL_PROBE_FREQ_MIN);
        assert_eq!(
            patched.probe_message, "reply OK",
            "the message must survive"
        );
        assert_eq!(patched.offset_minutes, 7);
        assert_eq!(patched.updated_at_unix_secs, 1_700_009_999);
    }

    #[tokio::test]
    async fn run_history_is_capped_per_target_not_globally() {
        let repository = InMemoryChannelProbeRepository::default();
        // Distinct scopes, not just distinct ids: the unique index is
        // (kind, channel, key, endpoint, model), so two rows sharing a scope
        // are one target and the second insert is a no-op.
        for (target_id, model_name) in [("cpt-1", Some("model-a")), ("cpt-2", Some("model-b"))] {
            repository
                .insert_channel_probe_target_if_absent(upsert(
                    target_id,
                    CHANNEL_PROBE_KIND_MODEL,
                    model_name,
                ))
                .await
                .expect("insert");
        }

        // A busy target and a quiet one. A global top-N would hand every cell
        // to the busy target and the quiet target would render blank — which
        // is the failure this test exists to prevent.
        for index in 0..6u64 {
            repository
                .record_channel_probe_run(run(
                    &format!("cpr-busy-{index}"),
                    "cpt-1",
                    ChannelProbeStatus::Ok,
                    1_700_000_100 + index * 60,
                ))
                .await
                .expect("run");
        }
        repository
            .record_channel_probe_run(run(
                "cpr-quiet",
                "cpt-2",
                ChannelProbeStatus::Bad,
                1_700_000_500,
            ))
            .await
            .expect("run");

        let history = repository
            .list_channel_probe_run_history(3)
            .await
            .expect("history");
        assert_eq!(history.len(), 4, "3 for the busy target plus the quiet one");
        assert!(
            history.iter().any(|run| run.id == "cpr-quiet"),
            "a quiet target must still appear in the history"
        );
        let busy: Vec<&str> = history
            .iter()
            .filter(|run| run.target_id == "cpt-1")
            .map(|run| run.id.as_str())
            .collect();
        assert_eq!(busy, vec!["cpr-busy-5", "cpr-busy-4", "cpr-busy-3"]);
        for pair in history.windows(2) {
            assert!(pair[0].created_at_unix_secs >= pair[1].created_at_unix_secs);
        }
    }

    #[tokio::test]
    async fn run_queries_filter_by_target_id() {
        let repository = InMemoryChannelProbeRepository::default();
        // See the sibling test: the scope, not the id, is the identity.
        for (target_id, model_name) in [("cpt-1", Some("model-a")), ("cpt-2", Some("model-b"))] {
            repository
                .insert_channel_probe_target_if_absent(upsert(
                    target_id,
                    CHANNEL_PROBE_KIND_MODEL,
                    model_name,
                ))
                .await
                .expect("insert");
        }
        for (id, target_id, at) in [
            ("cpr-1", "cpt-1", 1_700_000_100),
            ("cpr-2", "cpt-1", 1_700_000_300),
            ("cpr-3", "cpt-2", 1_700_000_200),
        ] {
            repository
                .record_channel_probe_run(run(id, target_id, ChannelProbeStatus::Ok, at))
                .await
                .expect("run");
        }

        let page = repository
            .list_channel_probe_runs(ChannelProbeRunQuery {
                target_id: Some("cpt-2".to_string()),
                limit: 10,
                ..Default::default()
            })
            .await
            .expect("list");
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].id, "cpr-3");

        let unfiltered = repository
            .list_channel_probe_runs(ChannelProbeRunQuery {
                channel_id: Some("ch-1".to_string()),
                limit: 2,
                ..Default::default()
            })
            .await
            .expect("list");
        assert_eq!(unfiltered.len(), 2);
        assert_eq!(unfiltered[0].id, "cpr-2");
        assert_eq!(unfiltered[1].id, "cpr-3");
    }

    #[tokio::test]
    async fn pruning_drops_older_runs_and_reports_the_count() {
        let base = StoredChannelProbeRun {
            id: "cpr-old".to_string(),
            target_id: "cpt-1".to_string(),
            kind: CHANNEL_PROBE_KIND_MODEL.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: None,
            status: "ok".to_string(),
            trigger_source: "schedule".to_string(),
            latency_ms: None,
            status_code: None,
            reason: None,
            detail_json: None,
            created_at_unix_secs: 1_700_000_000,
        };
        let repository = InMemoryChannelProbeRepository::seed_runs(vec![
            StoredChannelProbeRun {
                id: "cpr-new".to_string(),
                created_at_unix_secs: 1_700_000_900,
                ..base.clone()
            },
            base,
        ]);

        assert_eq!(
            repository
                .prune_channel_probe_runs_before(1_700_000_500)
                .await
                .expect("prune"),
            1
        );
        let listed = repository
            .list_channel_probe_runs(ChannelProbeRunQuery::default())
            .await
            .expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "cpr-new");
    }

    #[tokio::test]
    async fn deleting_outside_the_live_scopes_drops_the_targets_and_their_runs() {
        let repository = InMemoryChannelProbeRepository::default();
        repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-1",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-a"),
            ))
            .await
            .expect("insert");
        repository
            .insert_channel_probe_target_if_absent(upsert(
                "cpt-2",
                CHANNEL_PROBE_KIND_MODEL,
                Some("model-b"),
            ))
            .await
            .expect("insert");
        repository
            .record_channel_probe_run(run("cpr-1", "cpt-1", ChannelProbeStatus::Ok, 1_700_000_100))
            .await
            .expect("run");

        let kept = repository
            .find_channel_probe_target("cpt-1")
            .await
            .expect("find")
            .expect("target");
        let parent = StoredChannelProbeTarget::channel_scope_key(
            &kept.channel_id,
            &kept.endpoint_id,
            &kept.key_id,
        );
        assert_eq!(
            repository
                .delete_channel_probe_targets_outside(&[parent])
                .await
                .expect("prune by parent"),
            0
        );
        assert_eq!(
            repository
                .delete_channel_probe_targets_outside(&[kept.scope_key()])
                .await
                .expect("delete"),
            1
        );
        assert!(repository
            .find_channel_probe_target("cpt-2")
            .await
            .expect("find")
            .is_none());
        assert_eq!(
            repository
                .list_channel_probe_runs(ChannelProbeRunQuery::default())
                .await
                .expect("list")
                .len(),
            1,
            "the surviving target keeps its history"
        );

        assert_eq!(
            repository
                .delete_channel_probe_targets_outside(&[])
                .await
                .expect("delete all"),
            1,
            "an empty live set means nothing is live any more"
        );
    }

    #[tokio::test]
    async fn pruning_retires_the_row_whose_key_disappeared() {
        // Two keys on one endpoint are two target rows sharing a channel and an
        // endpoint. Delete the second key and the next sync emits only the
        // first key's identity — so unless the identity includes the key, the
        // dead row survives, is probed forever, and answers `skip` because
        // `read_transport` no longer resolves it.
        let repository = InMemoryChannelProbeRepository::default();
        for (id, key_id) in [("cpt-key-a", "key-a"), ("cpt-key-b", "key-b")] {
            let mut record = upsert(id, CHANNEL_PROBE_KIND_CHANNEL, None);
            record.key_id = key_id.to_string();
            repository
                .insert_channel_probe_target_if_absent(record)
                .await
                .expect("insert");
        }
        assert_eq!(
            repository
                .list_channel_probe_targets(None)
                .await
                .expect("list")
                .len(),
            2,
            "two keys on one endpoint are two rows, not one"
        );

        // Only key A is still in the catalog.
        let survivor = repository
            .find_channel_probe_target("cpt-key-a")
            .await
            .expect("find")
            .expect("target");
        assert_eq!(
            repository
                .delete_channel_probe_targets_outside(&[survivor.scope_key()])
                .await
                .expect("delete"),
            1
        );
        assert!(repository
            .find_channel_probe_target("cpt-key-b")
            .await
            .expect("find")
            .is_none());
        assert!(repository
            .find_channel_probe_target("cpt-key-a")
            .await
            .expect("find")
            .is_some());
    }
}
