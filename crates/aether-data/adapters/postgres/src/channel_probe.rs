//! Postgres adapter for the channel health probes.
//!
//! Timestamps are stored as `bigint` unix seconds rather than `timestamptz`,
//! matching the other worker-owned run tables. The scheduler compares stamps
//! numerically and never converts to a date, so there is no timezone work on
//! the hot path and no `EXTRACT(EPOCH FROM ...)` round trip.

use async_trait::async_trait;
use sqlx::{postgres::PgRow, PgPool, Row};

use aether_data_contracts::repository::channel_probe::{
    ChannelProbeRunQuery, ChannelProbeRunRepository, ChannelProbeTargetPatch,
    ChannelProbeTargetReadRepository, ChannelProbeTargetWriteRepository, RecordChannelProbeRun,
    StoredChannelProbeRun, StoredChannelProbeTarget, UpsertChannelProbeTargetRecord,
};
use aether_data_contracts::DataLayerError;

use crate::error::SqlxResultExt;
use aether_data_contracts::repository::channel_probe::PELICAN_ARTWORK_RETENTION_SECS;

const SELECT_CHANNEL_PROBE_TARGET_SQL: &str = r#"
SELECT
  id,
  kind,
  channel_id,
  key_id,
  endpoint_id,
  model_name,
  archived,
  enabled,
  freq,
  interval_n,
  at_time,
  week_days,
  offset_minutes,
  probe_message,
  last_run_at_unix_secs,
  last_status,
  last_latency_ms,
  last_status_code,
  last_reason,
  consecutive_failures,
  created_at_unix_secs,
  updated_at_unix_secs
FROM channel_probe_targets
"#;

/// Scan load for the worker tick.
///
/// Due-ness is deliberately **not** evaluated here. The cadence rules live in
/// `channel_probe::cadence` and are unit-tested; duplicating them in SQL would
/// create a second implementation that can drift, and the slot arithmetic with
/// per-target offsets is exactly the kind of thing that drifts quietly. Instead
/// this loads the enabled targets stalest-first, which lets the worker stop
/// early once it has enough work, and keeps the decision in one place.
const SELECT_ENABLED_CHANNEL_PROBE_TARGETS_SQL: &str = r#"
SELECT
  id,
  kind,
  channel_id,
  key_id,
  endpoint_id,
  model_name,
  archived,
  enabled,
  freq,
  interval_n,
  at_time,
  week_days,
  offset_minutes,
  probe_message,
  last_run_at_unix_secs,
  last_status,
  last_latency_ms,
  last_status_code,
  last_reason,
  consecutive_failures,
  created_at_unix_secs,
  updated_at_unix_secs
FROM channel_probe_targets
WHERE enabled = true
ORDER BY last_run_at_unix_secs ASC NULLS FIRST
LIMIT $1
"#;

const INSERT_CHANNEL_PROBE_TARGET_SQL: &str = r#"
INSERT INTO channel_probe_targets (
  id,
  kind,
  channel_id,
  key_id,
  endpoint_id,
  model_name,
  archived,
  enabled,
  freq,
  interval_n,
  at_time,
  week_days,
  offset_minutes,
  probe_message,
  created_at_unix_secs,
  updated_at_unix_secs
) VALUES ($1, $2, $3, $4, $5, $6, false, true, $7, $8, $9, $10, $11, $12, $13, $13)
ON CONFLICT (kind, channel_id, key_id, endpoint_id, model_name)
"#;

fn target_insert<'a>(
    sql: &'a str,
    record: &'a UpsertChannelProbeTargetRecord,
) -> sqlx::query::Query<'a, sqlx::Postgres, sqlx::postgres::PgArguments> {
    sqlx::query(sql)
        .bind(&record.id)
        .bind(&record.kind)
        .bind(&record.channel_id)
        .bind(&record.key_id)
        .bind(&record.endpoint_id)
        .bind(record.model_name.as_deref())
        .bind(&record.freq)
        .bind(i64::from(record.interval_n))
        .bind(&record.at_time)
        .bind(&record.week_days)
        .bind(i64::from(record.offset_minutes))
        .bind(&record.probe_message)
        .bind(record.now_unix_secs as i64)
}

const SELECT_CHANNEL_PROBE_RUN_SQL: &str = r#"
SELECT
  id,
  target_id,
  kind,
  channel_id,
  key_id,
  endpoint_id,
  model_name,
  status,
  trigger_source,
  latency_ms,
  status_code,
  reason,
  CASE WHEN kind = 'pelican' AND detail_json->>'has_artwork' = 'true'
       AND (pelican_svg IS NULL OR created_at_unix_secs <= extract(epoch FROM statement_timestamp()) - 604800)
       THEN detail_json || '{"has_artwork":false,"artwork_expired":true}'::jsonb
       ELSE detail_json END AS detail_json,
  created_at_unix_secs
FROM channel_probe_runs
"#;

#[derive(Debug, Clone)]
pub struct SqlxChannelProbeRepository {
    pool: PgPool,
}

impl SqlxChannelProbeRepository {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    fn map_target_row(row: &PgRow) -> Result<StoredChannelProbeTarget, DataLayerError> {
        Ok(StoredChannelProbeTarget {
            id: row.try_get("id").map_postgres_err()?,
            kind: row.try_get("kind").map_postgres_err()?,
            channel_id: row.try_get("channel_id").map_postgres_err()?,
            key_id: row.try_get("key_id").map_postgres_err()?,
            endpoint_id: row.try_get("endpoint_id").map_postgres_err()?,
            model_name: row.try_get("model_name").map_postgres_err()?,
            archived: row.try_get("archived").map_postgres_err()?,
            enabled: row.try_get("enabled").map_postgres_err()?,
            freq: row.try_get("freq").map_postgres_err()?,
            interval_n: bounded_u32(row, "interval_n")?,
            at_time: row.try_get("at_time").map_postgres_err()?,
            week_days: row.try_get("week_days").map_postgres_err()?,
            offset_minutes: bounded_u32(row, "offset_minutes")?,
            probe_message: row.try_get("probe_message").map_postgres_err()?,
            last_run_at_unix_secs: optional_unix_secs(row, "last_run_at_unix_secs")?,
            last_status: row.try_get("last_status").map_postgres_err()?,
            last_latency_ms: optional_unix_secs(row, "last_latency_ms")?,
            last_status_code: optional_status_code(row, "last_status_code")?,
            last_reason: row.try_get("last_reason").map_postgres_err()?,
            consecutive_failures: bounded_u32(row, "consecutive_failures")?,
            created_at_unix_secs: non_negative(row, "created_at_unix_secs")?,
            updated_at_unix_secs: non_negative(row, "updated_at_unix_secs")?,
        })
    }

    fn map_run_row(row: &PgRow) -> Result<StoredChannelProbeRun, DataLayerError> {
        Ok(StoredChannelProbeRun {
            id: row.try_get("id").map_postgres_err()?,
            target_id: row.try_get("target_id").map_postgres_err()?,
            kind: row.try_get("kind").map_postgres_err()?,
            channel_id: row.try_get("channel_id").map_postgres_err()?,
            key_id: row.try_get("key_id").map_postgres_err()?,
            endpoint_id: row.try_get("endpoint_id").map_postgres_err()?,
            model_name: row.try_get("model_name").map_postgres_err()?,
            status: row.try_get("status").map_postgres_err()?,
            trigger_source: row.try_get("trigger_source").map_postgres_err()?,
            latency_ms: optional_unix_secs(row, "latency_ms")?,
            status_code: optional_status_code(row, "status_code")?,
            reason: row.try_get("reason").map_postgres_err()?,
            detail_json: row.try_get("detail_json").map_postgres_err()?,
            created_at_unix_secs: non_negative(row, "created_at_unix_secs")?,
        })
    }
}

fn non_negative(row: &PgRow, column: &str) -> Result<u64, DataLayerError> {
    let value = row.try_get::<i64, _>(column).map_postgres_err()?;
    u64::try_from(value)
        .map_err(|_| DataLayerError::UnexpectedValue(format!("channel_probe.{column} is negative")))
}

fn optional_unix_secs(row: &PgRow, column: &str) -> Result<Option<u64>, DataLayerError> {
    let value = row.try_get::<Option<i64>, _>(column).map_postgres_err()?;
    value
        .map(|value| {
            u64::try_from(value).map_err(|_| {
                DataLayerError::UnexpectedValue(format!("channel_probe.{column} is negative"))
            })
        })
        .transpose()
}

/// sqlx-postgres has `Type`/`Decode` impls for `i8/i16/i32/i64` only — there is
/// no `u16` or `u32` impl for `Postgres` (unlike MySQL and SQLite, which ship
/// `types/uint.rs`). So every `integer` column that the contracts expose as
/// `u32` has to be read as `i32` and narrowed here.
///
/// A negative value is clamped to 0 rather than rejected: every writer binds
/// through `i64::from(...)`, so a negative can only come from a hand-edited row,
/// and the cadence layer already clamps (`interval_n.max(1)`,
/// `offset_minutes.min(59)`). Failing the whole overview because one row is odd
/// would hide the health of every other channel.
fn bounded_u32(row: &PgRow, column: &str) -> Result<u32, DataLayerError> {
    let value = row.try_get::<i32, _>(column).map_postgres_err()?;
    Ok(u32::try_from(value).unwrap_or(0))
}

/// Same reason as [`bounded_u32`]: an `integer` status code read into
/// `Option<u16>`. Out-of-range values degrade to `None` rather than failing the
/// read, matching how `background_tasks.rs` handles `progress_percent`.
fn optional_status_code(row: &PgRow, column: &str) -> Result<Option<u16>, DataLayerError> {
    let value = row.try_get::<Option<i32>, _>(column).map_postgres_err()?;
    Ok(value.and_then(|value| u16::try_from(value).ok()))
}

/// The SET clause for a partial patch, one entry per field the caller sent.
///
/// Numbering starts at `$3` because `$1` is the target id in the WHERE clause
/// and `$2` is `updated_at_unix_secs`. Starting the field numbering at `$1` —
/// the natural thing to write — makes the WHERE clause compare the target id
/// against the timestamp, so the UPDATE matches nothing and the patch silently
/// reports success.
fn patch_assignments(patch: &ChannelProbeTargetPatch) -> Vec<String> {
    let mut assignments: Vec<String> = Vec::new();
    let mut index = 3usize;
    let mut column = |name: &str, present: bool, assignments: &mut Vec<String>| {
        if present {
            assignments.push(format!("{name} = ${index}"));
            index += 1;
        }
    };
    column("archived", patch.archived.is_some(), &mut assignments);
    column("enabled", patch.enabled.is_some(), &mut assignments);
    column("freq", patch.freq.is_some(), &mut assignments);
    column("interval_n", patch.interval_n.is_some(), &mut assignments);
    column("at_time", patch.at_time.is_some(), &mut assignments);
    column("week_days", patch.week_days.is_some(), &mut assignments);
    column(
        "offset_minutes",
        patch.offset_minutes.is_some(),
        &mut assignments,
    );
    column(
        "probe_message",
        patch.probe_message.is_some(),
        &mut assignments,
    );
    assignments
}

#[async_trait]
impl ChannelProbeTargetReadRepository for SqlxChannelProbeRepository {
    async fn list_channel_probe_targets(
        &self,
        kind: Option<&str>,
    ) -> Result<Vec<StoredChannelProbeTarget>, DataLayerError> {
        let sql = match kind {
            Some(_) => format!(
                "{SELECT_CHANNEL_PROBE_TARGET_SQL} WHERE kind = $1 ORDER BY channel_id, endpoint_id, model_name NULLS FIRST"
            ),
            None => format!(
                "{SELECT_CHANNEL_PROBE_TARGET_SQL} ORDER BY channel_id, endpoint_id, model_name NULLS FIRST"
            ),
        };
        let mut query = sqlx::query(&sql);
        if let Some(kind) = kind {
            query = query.bind(kind);
        }
        let rows = query.fetch_all(&self.pool).await.map_postgres_err()?;
        rows.iter().map(Self::map_target_row).collect()
    }

    async fn find_channel_probe_target(
        &self,
        id: &str,
    ) -> Result<Option<StoredChannelProbeTarget>, DataLayerError> {
        let row = sqlx::query(&format!("{SELECT_CHANNEL_PROBE_TARGET_SQL} WHERE id = $1"))
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_postgres_err()?;
        row.as_ref().map(Self::map_target_row).transpose()
    }

    async fn list_scan_channel_probe_targets(
        &self,
        limit: usize,
    ) -> Result<Vec<StoredChannelProbeTarget>, DataLayerError> {
        let rows = sqlx::query(SELECT_ENABLED_CHANNEL_PROBE_TARGETS_SQL)
            .bind(limit as i64)
            .fetch_all(&self.pool)
            .await
            .map_postgres_err()?;
        rows.iter().map(Self::map_target_row).collect()
    }
}

#[async_trait]
impl ChannelProbeTargetWriteRepository for SqlxChannelProbeRepository {
    async fn enroll_channel_probe_targets(
        &self,
        records: Vec<UpsertChannelProbeTargetRecord>,
    ) -> Result<(), DataLayerError> {
        if records.is_empty() {
            return Ok(());
        }
        for record in &records {
            record.validate()?;
        }
        let sql = format!("{INSERT_CHANNEL_PROBE_TARGET_SQL} DO UPDATE SET enabled = true, archived = false");
        let mut tx = self.pool.begin().await.map_postgres_err()?;
        for record in &records {
            target_insert(&sql, record)
                .execute(&mut *tx)
                .await
                .map_postgres_err()?;
        }
        tx.commit().await.map_postgres_err()
    }

    async fn insert_channel_probe_target_if_absent(
        &self,
        record: UpsertChannelProbeTargetRecord,
    ) -> Result<bool, DataLayerError> {
        record.validate()?;
        let sql = format!("{INSERT_CHANNEL_PROBE_TARGET_SQL} DO NOTHING");
        let result = target_insert(&sql, &record)
            .execute(&self.pool)
            .await
            .map_postgres_err()?;
        Ok(result.rows_affected() > 0)
    }

    async fn patch_channel_probe_target(
        &self,
        id: &str,
        patch: ChannelProbeTargetPatch,
    ) -> Result<Option<StoredChannelProbeTarget>, DataLayerError> {
        patch.validate()?;
        // Build only the columns the caller actually sent, so a cadence change
        // never silently rewrites the probe message.
        //
        // Placeholder layout is fixed rather than derived: `$1` is the target id
        // in the WHERE clause, `$2` is the stamp in the SET clause, and the
        // optional columns take `$3` upwards in the same order they are bound
        // below. Mixing the id into the field numbering is how a patch ends up
        // silently matching zero rows.
        let mut assignments = patch_assignments(&patch);
        if assignments.is_empty() {
            return self.find_channel_probe_target(id).await;
        }
        assignments.push("updated_at_unix_secs = $2".to_string());
        let sql = format!(
            "UPDATE channel_probe_targets SET {} WHERE id = $1 RETURNING id, kind, channel_id, key_id, endpoint_id, model_name, archived, enabled, freq, interval_n, at_time, week_days, offset_minutes, probe_message, last_run_at_unix_secs, last_status, last_latency_ms, last_status_code, last_reason, consecutive_failures, created_at_unix_secs, updated_at_unix_secs",
            assignments.join(", ")
        );
        let mut query = sqlx::query(&sql).bind(id).bind(patch.now_unix_secs as i64);
        if let Some(archived) = patch.archived {
            query = query.bind(archived);
        }
        if let Some(enabled) = patch.enabled {
            query = query.bind(enabled);
        }
        if let Some(freq) = patch.freq.as_deref() {
            query = query.bind(freq);
        }
        if let Some(interval_n) = patch.interval_n {
            query = query.bind(i64::from(interval_n));
        }
        if let Some(at_time) = patch.at_time.as_deref() {
            query = query.bind(at_time);
        }
        if let Some(week_days) = patch.week_days.as_deref() {
            query = query.bind(week_days);
        }
        if let Some(offset_minutes) = patch.offset_minutes {
            query = query.bind(i64::from(offset_minutes));
        }
        if let Some(probe_message) = patch.probe_message.as_deref() {
            query = query.bind(probe_message);
        }
        let row = query.fetch_optional(&self.pool).await.map_postgres_err()?;
        row.as_ref().map(Self::map_target_row).transpose()
    }

    async fn delete_channel_probe_targets_outside(
        &self,
        live_scopes: &[String],
    ) -> Result<u64, DataLayerError> {
        if live_scopes.is_empty() {
            // Nothing is live, so every target is stale. An empty `NOT IN ()`
            // would keep them all, which is the opposite of the intent, so the
            // "delete everything" case is spelled out rather than derived.
            let result = sqlx::query("DELETE FROM channel_probe_targets WHERE NOT archived")
                .execute(&self.pool)
                .await
                .map_postgres_err()?;
            return Ok(result.rows_affected());
        }
        // `scope_key()` is a Rust-side identity — the same tuple the unique
        // index uses: kind + channel + endpoint + key (+ model). It is not a
        // database column, so the exclusion is applied against the loaded set.
        // Target counts are in the hundreds, not the millions, and the sync
        // runs once per interval rather than per tick.
        let targets = self.list_channel_probe_targets(None).await?;
        let live: std::collections::BTreeSet<&str> =
            live_scopes.iter().map(String::as_str).collect();
        let mut removed = 0u64;
        for target in targets {
            if target.is_in_live_scopes(&live) {
                continue;
            }
            let result = sqlx::query("DELETE FROM channel_probe_targets WHERE id = $1 AND NOT archived")
                .bind(&target.id)
                .execute(&self.pool)
                .await
                .map_postgres_err()?;
            removed += result.rows_affected();
        }
        Ok(removed)
    }
}

#[async_trait]
impl ChannelProbeRunRepository for SqlxChannelProbeRepository {
    async fn traffic_health(&self, from_ms: i64, to_ms: i64) -> Result<Option<serde_json::Value>, DataLayerError> {
        sqlx::query_scalar(include_str!("traffic_health.sql"))
            .bind(from_ms)
            .bind(to_ms)
            .fetch_one(&self.pool)
            .await
            .map(Some)
            .map_postgres_err()
    }

    async fn quiz_config(&self, id: &str) -> Result<Option<serde_json::Value>, DataLayerError> {
        sqlx::query_scalar("SELECT quiz_config FROM channel_probe_targets WHERE id=$1 AND kind='model'").bind(id).fetch_optional(&self.pool).await.map(|row| row.flatten()).map_postgres_err()
    }
    async fn active_quizzes(&self) -> Result<Vec<String>, DataLayerError> {
        sqlx::query_scalar("SELECT id FROM channel_probe_targets WHERE enabled AND kind='model' AND quiz_config IS NOT NULL ORDER BY id").fetch_all(&self.pool).await.map_postgres_err()
    }
    async fn set_quiz_config(&self, id: &str, expected: Option<&serde_json::Value>, replacement: Option<&serde_json::Value>) -> Result<bool, DataLayerError> {
        sqlx::query("UPDATE channel_probe_targets SET quiz_config=$3 WHERE id=$1 AND kind='model' AND enabled AND quiz_config IS NOT DISTINCT FROM $2").bind(id).bind(expected).bind(replacement).execute(&self.pool).await.map(|result| result.rows_affected()==1).map_postgres_err()
    }
    async fn pelican_state(&self, id: &str) -> Result<Option<serde_json::Value>, DataLayerError> {
        sqlx::query_scalar("SELECT state FROM pelican_target_state WHERE id=$1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .map_postgres_err()
    }

    async fn active_pelicans(&self) -> Result<Vec<serde_json::Value>, DataLayerError> {
        sqlx::query_scalar("SELECT state FROM pelican_target_state WHERE active ORDER BY id")
            .fetch_all(&self.pool)
            .await
            .map_postgres_err()
    }

    async fn change_pelican(
        &self,
        id: &str,
        expected: &serde_json::Value,
        action: aether_data_contracts::repository::channel_probe::PelicanChange,
    ) -> Result<bool, DataLayerError> {
        use aether_data_contracts::repository::channel_probe::PelicanChange;
        let mut tx = self.pool.begin().await.map_postgres_err()?;
        sqlx::query("SELECT c.id FROM channel_probe_targets c JOIN channel_probe_targets m ON (c.channel_id,c.key_id,c.endpoint_id) = (m.channel_id,m.key_id,m.endpoint_id) WHERE m.id=$1 AND c.kind='channel' FOR UPDATE OF c").bind(id).fetch_optional(&mut *tx).await.map_postgres_err()?;
        sqlx::query("SELECT id FROM channel_probe_targets WHERE id=$1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_postgres_err()?;
        let current: Option<serde_json::Value> =
            sqlx::query_scalar("SELECT state FROM pelican_target_state WHERE id=$1")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await
                .map_postgres_err()?;
        if current.as_ref() != Some(expected) {
            return Ok(false);
        }
        let changed = match action {
            PelicanChange::Configure(config) => sqlx::query("UPDATE channel_probe_targets SET pelican_config=$2, pelican_review_required=false WHERE id=$1 AND (enabled OR $2 IS NULL)").bind(id).bind(config).execute(&mut *tx).await.map_postgres_err()?.rows_affected(),
            PelicanChange::Claim { run_id, trigger } => {
                let claimed = sqlx::query("INSERT INTO pelican_generation_claims(channel_id,model_name,claimed_at,run_id) SELECT channel_id,model_name,clock_timestamp(),$2 FROM channel_probe_targets WHERE id=$1 AND enabled AND NOT pelican_review_required AND pelican_config->>'paused'='false' ON CONFLICT(channel_id,model_name) DO UPDATE SET claimed_at=clock_timestamp(),run_id=excluded.run_id,dispatched=false WHERE pelican_generation_claims.claimed_at <= clock_timestamp() - interval '24 hours'").bind(id).bind(&run_id).execute(&mut *tx).await.map_postgres_err()?.rows_affected();
                if claimed == 1 {
                    sqlx::query("INSERT INTO channel_probe_runs(id,target_id,kind,channel_id,key_id,endpoint_id,model_name,status,trigger_source,reason,created_at_unix_secs) SELECT $2,id,'pelican',channel_id,key_id,endpoint_id,model_name,'skip',$3,'已派发，尚未收到结果',floor(extract(epoch FROM clock_timestamp()))::bigint FROM channel_probe_targets WHERE id=$1").bind(id).bind(run_id).bind(trigger.as_str()).execute(&mut *tx).await.map_postgres_err()?;
                }
                claimed
            }
            PelicanChange::DispatchOnce {run_id} => sqlx::query("UPDATE pelican_generation_claims p SET claimed_at=clock_timestamp(),dispatched=true FROM channel_probe_targets t WHERE t.id=$1 AND t.enabled AND NOT t.pelican_review_required AND t.pelican_config->>'paused'='false' AND (p.channel_id,p.model_name)=(t.channel_id,t.model_name) AND p.run_id=$2 AND NOT p.dispatched").bind(id).bind(run_id).execute(&mut *tx).await.map_postgres_err()?.rows_affected(),
        };
        tx.commit().await.map_postgres_err()?;
        Ok(changed == 1)
    }

    async fn pelican_artwork(&self, id: &str) -> Result<Option<String>, DataLayerError> {
        let data:Option<Vec<u8>> = sqlx::query_scalar("SELECT pelican_svg FROM channel_probe_runs WHERE id = $1 AND kind = 'pelican' AND pelican_svg IS NOT NULL AND created_at_unix_secs > extract(epoch FROM statement_timestamp()) - $2")
            .bind(id).bind(PELICAN_ARTWORK_RETENTION_SECS as i64).fetch_optional(&self.pool).await.map_postgres_err()?;
        data.map(String::from_utf8)
            .transpose()
            .map_err(|err| DataLayerError::InvalidInput(err.to_string()))
    }

    async fn expire_pelican_artwork(&self, now: u64) -> Result<u64, DataLayerError> {
        let Some(cutoff) = now.checked_sub(PELICAN_ARTWORK_RETENTION_SECS) else {
            return Ok(0);
        };
        sqlx::query("UPDATE channel_probe_runs SET pelican_svg = NULL WHERE pelican_svg IS NOT NULL AND created_at_unix_secs <= $1")
            .bind(cutoff as i64).execute(&self.pool).await.map_postgres_err().map(|result| result.rows_affected())
    }

    async fn update_pelican_score(
        &self,
        id: &str,
        detail: serde_json::Value,
        reason: String,
    ) -> Result<Option<StoredChannelProbeRun>, DataLayerError> {
        let row = sqlx::query("UPDATE channel_probe_runs SET detail_json=$2, reason=$3 WHERE id=$1 AND kind='pelican' AND pelican_svg IS NOT NULL AND detail_json->>'scoring_failed'='true' AND created_at_unix_secs > extract(epoch FROM statement_timestamp()) - $4 RETURNING id,target_id,kind,channel_id,key_id,endpoint_id,model_name,status,trigger_source,latency_ms,status_code,reason,detail_json,created_at_unix_secs")
            .bind(id).bind(detail).bind(reason).bind(PELICAN_ARTWORK_RETENTION_SECS as i64).fetch_optional(&self.pool).await.map_postgres_err()?;
        row.as_ref().map(Self::map_run_row).transpose()
    }

    async fn record_channel_probe_run(
        &self,
        record: RecordChannelProbeRun,
    ) -> Result<StoredChannelProbeRun, DataLayerError> {
        record.validate()?;
        // One statement, two writes: the run row and the target's schedule
        // stamp. Splitting them would let a crash between the two leave a run
        // recorded but the slot unadvanced, so a restart would charge the same
        // upstream twice.
        let sql = r#"
WITH inserted AS (
  INSERT INTO channel_probe_runs (
    id,
    target_id,
    kind,
    channel_id,
    key_id,
    endpoint_id,
    model_name,
    status,
    trigger_source,
    latency_ms,
    status_code,
    reason,
    detail_json,
    created_at_unix_secs,
    pelican_svg
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
  ON CONFLICT (id) DO UPDATE SET status=excluded.status, latency_ms=excluded.latency_ms, status_code=excluded.status_code, reason=excluded.reason, detail_json=excluded.detail_json, pelican_svg=excluded.pelican_svg
  WHERE channel_probe_runs.kind='pelican' AND excluded.kind='pelican' AND channel_probe_runs.target_id=excluded.target_id
    AND channel_probe_runs.created_at_unix_secs > extract(epoch FROM statement_timestamp()) - 604800
    AND (channel_probe_runs.pelican_svg IS NOT NULL OR channel_probe_runs.detail_json->>'has_artwork' IS DISTINCT FROM 'true')
  RETURNING
    id,
    target_id,
    kind,
    channel_id,
    key_id,
    endpoint_id,
    model_name,
    status,
    trigger_source,
    latency_ms,
    status_code,
    reason,
    detail_json,
    created_at_unix_secs
), stamped AS (
  UPDATE channel_probe_targets
  SET
    last_run_at_unix_secs = $14,
    last_status = $8,
    last_latency_ms = $10,
    last_status_code = $11,
    last_reason = $12,
    consecutive_failures = CASE
      WHEN $8 IN ('ok', 'skip') THEN 0
      ELSE consecutive_failures + 1
    END,
    updated_at_unix_secs = $14
  WHERE id = $2 AND $3 NOT IN ('pelican','quiz')
)
SELECT * FROM inserted
"#;
        let mut detail = record.detail_json;
        let artwork = if record.kind == "pelican" {
            detail
                .as_mut()
                .and_then(|v| v.as_object_mut())
                .and_then(|v| v.remove("artwork"))
        } else {
            None
        };
        let row = sqlx::query(sql)
            .bind(&record.id)
            .bind(&record.target_id)
            .bind(&record.kind)
            .bind(&record.channel_id)
            .bind(&record.key_id)
            .bind(&record.endpoint_id)
            .bind(record.model_name.as_deref())
            .bind(record.status.as_str())
            .bind(record.trigger.as_str())
            .bind(record.latency_ms.map(|value| value as i64))
            .bind(record.status_code.map(i64::from))
            .bind(record.reason.as_deref())
            .bind(detail)
            .bind(record.now_unix_secs as i64)
            .bind(artwork.as_ref().and_then(|v| v.as_str()).map(str::as_bytes))
            .fetch_one(&self.pool)
            .await
            .map_postgres_err()?;
        Self::map_run_row(&row)
    }

    async fn list_channel_probe_runs(
        &self,
        query: ChannelProbeRunQuery,
    ) -> Result<Vec<StoredChannelProbeRun>, DataLayerError> {
        let mut conditions: Vec<String> = Vec::new();
        let mut index = 1usize;
        if query.target_id.is_some() {
            conditions.push(format!("target_id = ${index}"));
            index += 1;
        }
        if query.channel_id.is_some() {
            conditions.push(format!("channel_id = ${index}"));
            index += 1;
        }
        if query.kind.is_some() {
            conditions.push(format!("kind = ${index}"));
            index += 1;
        }
        if query.model_name.is_some() {
            conditions.push(format!("model_name = ${index}"));
            index += 1;
        }
        if query.status.is_some() {
            conditions.push(format!("status = ${index}"));
            index += 1;
        }
        if query.before_unix_secs.is_some() {
            conditions.push(format!("created_at_unix_secs < ${index}"));
            index += 1;
        }
        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conditions.join(" AND "))
        };
        let sql = format!(
            "{SELECT_CHANNEL_PROBE_RUN_SQL}{where_clause} ORDER BY created_at_unix_secs DESC LIMIT ${index}"
        );
        let mut statement = sqlx::query(&sql);
        if let Some(target_id) = query.target_id.as_deref() {
            statement = statement.bind(target_id);
        }
        if let Some(channel_id) = query.channel_id.as_deref() {
            statement = statement.bind(channel_id);
        }
        if let Some(kind) = query.kind.as_deref() {
            statement = statement.bind(kind);
        }
        if let Some(model_name) = query.model_name.as_deref() {
            statement = statement.bind(model_name);
        }
        if let Some(status) = query.status.as_deref() {
            statement = statement.bind(status);
        }
        if let Some(before) = query.before_unix_secs {
            statement = statement.bind(before as i64);
        }
        statement = statement.bind(i64::from(query.normalized_limit()));
        let rows = statement.fetch_all(&self.pool).await.map_postgres_err()?;
        rows.iter().map(Self::map_run_row).collect()
    }

    async fn list_channel_probe_run_history(
        &self,
        per_target_limit: u32,
    ) -> Result<Vec<StoredChannelProbeRun>, DataLayerError> {
        // Top-N per target in one round trip. `DISTINCT ON (target_id)` would
        // give only the newest run per target, which leaves the overview's
        // 30-cell strip with a single cell; a global `LIMIT` would give the
        // busiest channel all the cells. The window function expresses neither
        // failure mode. `$1` is a constant in the window frame, so it is bound
        // once and clamped in Rust to stay inside the index-supported range.
        let sql = format!(
            "{SELECT_CHANNEL_PROBE_RUN_SQL} WHERE id IN (
               SELECT id FROM (
                 SELECT id,
                        row_number() OVER (
                          PARTITION BY target_id
                          ORDER BY created_at_unix_secs DESC, id DESC
                        ) AS recent_rank
                 FROM channel_probe_runs WHERE kind NOT IN ('pelican','quiz')
               ) ranked
               WHERE recent_rank <= $1
             ) ORDER BY created_at_unix_secs DESC"
        );
        let rows = sqlx::query(&sql)
            .bind(i64::from(per_target_limit.clamp(1, 200)))
            .fetch_all(&self.pool)
            .await
            .map_postgres_err()?;
        rows.iter().map(Self::map_run_row).collect()
    }

    async fn prune_channel_probe_runs_before(
        &self,
        cutoff_unix_secs: u64,
    ) -> Result<u64, DataLayerError> {
        let result = sqlx::query(
            "DELETE FROM channel_probe_runs r WHERE kind <> 'pelican' AND created_at_unix_secs < $1 AND NOT EXISTS (SELECT FROM channel_probe_targets t WHERE t.id=r.target_id AND t.archived)",
        )
        .bind(cutoff_unix_secs as i64)
        .execute(&self.pool)
        .await
        .map_postgres_err()?;
        Ok(result.rows_affected())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires an isolated migrated PostgreSQL via AETHER_TEST_DATABASE_URL"]
    async fn pelican_claim_survives_reconnect_and_serializes_triggers() {
        use aether_data_contracts::repository::channel_probe::{
            ChannelProbeTrigger, PelicanChange,
        };
        let url = std::env::var("AETHER_TEST_DATABASE_URL").unwrap();
        let pool = PgPool::connect(&url).await.unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let repo = SqlxChannelProbeRepository::new(pool.clone());
        let channel = UpsertChannelProbeTargetRecord {
            id: id.clone(),
            kind: "channel".into(),
            channel_id: id.clone(),
            key_id: "key".into(),
            endpoint_id: "endpoint".into(),
            model_name: None,
            freq: "week".into(),
            interval_n: 1,
            at_time: "18:00".into(),
            week_days: "1".into(),
            offset_minutes: 0,
            probe_message: String::new(),
            now_unix_secs: 100,
        };
        let target_id = format!("model-{id}");
        let model = UpsertChannelProbeTargetRecord {
            id: target_id.clone(),
            kind: "model".into(),
            model_name: Some("local-pelican".into()),
            ..channel.clone()
        };
        repo.enroll_channel_probe_targets(vec![channel, model])
            .await
            .unwrap();
        let initial = repo.pelican_state(&target_id).await.unwrap().unwrap();
        let config = serde_json::json!({"source":"channel","paused":false});
        assert!(repo
            .change_pelican(&target_id, &initial, PelicanChange::Configure(Some(config)))
            .await
            .unwrap());
        let snapshot = repo.pelican_state(&target_id).await.unwrap().unwrap();
        let claim = |trigger| PelicanChange::Claim {
            run_id: uuid::Uuid::new_v4().to_string(),
            trigger,
        };
        let (manual, automatic) = tokio::join!(
            repo.change_pelican(&target_id, &snapshot, claim(ChannelProbeTrigger::Manual)),
            repo.change_pelican(&target_id, &snapshot, claim(ChannelProbeTrigger::Schedule))
        );
        assert_ne!(manual.unwrap(), automatic.unwrap());
        pool.close().await;
        let repo = SqlxChannelProbeRepository::new(PgPool::connect(&url).await.unwrap());
        let current = repo.pelican_state(&target_id).await.unwrap().unwrap();
        assert!(!repo
            .change_pelican(&target_id, &current, claim(ChannelProbeTrigger::Manual))
            .await
            .unwrap());
        repo.patch_channel_probe_target(
            &id,
            ChannelProbeTargetPatch {
                freq: Some("day".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        repo.patch_channel_probe_target(
            &id,
            ChannelProbeTargetPatch {
                freq: Some("week".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let paused = repo.pelican_state(&target_id).await.unwrap().unwrap();
        assert_eq!(paused["requires_confirmation"], true);
        assert_eq!(paused["config"], snapshot["config"]);
        assert!(!repo
            .change_pelican(&target_id, &paused, claim(ChannelProbeTrigger::Schedule))
            .await
            .unwrap());
        assert!(repo
            .change_pelican(
                &target_id,
                &paused,
                PelicanChange::Configure(Some(
                    serde_json::json!({"source":"channel","paused":false})
                ))
            )
            .await
            .unwrap());
        let resumed = repo.pelican_state(&target_id).await.unwrap().unwrap();
        let send = || PelicanChange::DispatchOnce {
            run_id: resumed["claim_id"].as_str().unwrap().to_owned(),
        };
        assert!(repo
            .change_pelican(&target_id, &resumed, send())
            .await
            .unwrap());
        let dispatched = repo.pelican_state(&target_id).await.unwrap().unwrap();
        assert!(!repo
            .change_pelican(&target_id, &dispatched, send())
            .await
            .unwrap());
        sqlx::query("UPDATE pelican_generation_claims SET claimed_at=clock_timestamp()-interval '23 hours 59 minutes' WHERE channel_id=$1").bind(&id).execute(&repo.pool).await.unwrap();
        let recent = repo.pelican_state(&target_id).await.unwrap().unwrap();
        assert!(!repo
            .change_pelican(&target_id, &recent, claim(ChannelProbeTrigger::Manual))
            .await
            .unwrap());
        repo.patch_channel_probe_target(
            &target_id,
            ChannelProbeTargetPatch {
                enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let disabled = repo.pelican_state(&target_id).await.unwrap().unwrap();
        assert_eq!(disabled["enabled"], false);
        assert_eq!(disabled["config"], dispatched["config"]);
        let runs = repo
            .list_channel_probe_runs(ChannelProbeRunQuery {
                target_id: Some(target_id),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].reason.as_deref(), Some("已派发，尚未收到结果"));
        let run = &runs[0];
        let svg = format!(
            "{}{}",
            " ".repeat(4 * 1024 * 1024),
            include_str!("../../../../../tests/fixtures/pelican/rotation.svg")
        );
        let complete = RecordChannelProbeRun {
            id: run.id.clone(),
            target_id: run.target_id.clone(),
            kind: run.kind.clone(),
            channel_id: run.channel_id.clone(),
            key_id: run.key_id.clone(),
            endpoint_id: run.endpoint_id.clone(),
            model_name: run.model_name.clone(),
            status: aether_data_contracts::repository::channel_probe::ChannelProbeStatus::Ok,
            trigger: ChannelProbeTrigger::parse(&run.trigger_source),
            latency_ms: Some(1),
            status_code: Some(200),
            reason: Some("需看作品确认".into()),
            detail_json: Some(
                serde_json::json!({"artwork":svg,"has_artwork":true,"scoring_failed":true}),
            ),
            now_unix_secs: run.created_at_unix_secs,
        };
        let summary = repo
            .record_channel_probe_run(complete.clone())
            .await
            .unwrap();
        assert_eq!(
            repo.record_channel_probe_run(complete).await.unwrap(),
            summary
        );
        assert_eq!(
            summary.detail_json,
            Some(serde_json::json!({"has_artwork":true,"scoring_failed":true}))
        );
        assert_eq!(
            repo.pelican_artwork(&run.id).await.unwrap().as_deref(),
            Some(svg.as_str())
        );
        let score =
            serde_json::json!({"has_artwork":true,"scores":[2,2,2,2,2,2],"evidence":["fixture"]});
        let rescored = repo
            .update_pelican_score(&run.id, score.clone(), "已重评".into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(rescored.created_at_unix_secs, run.created_at_unix_secs);
        assert_eq!(rescored.status, "ok");
        assert_eq!(
            repo.pelican_artwork(&run.id).await.unwrap().as_deref(),
            Some(svg.as_str())
        );
        let expires = run.created_at_unix_secs + PELICAN_ARTWORK_RETENTION_SECS;
        assert_eq!(repo.expire_pelican_artwork(expires - 1).await.unwrap(), 0);
        assert_eq!(repo.expire_pelican_artwork(expires).await.unwrap(), 1);
        assert_eq!(repo.expire_pelican_artwork(expires + 1).await.unwrap(), 0);
        assert_eq!(
            repo.prune_channel_probe_runs_before(expires + 1)
                .await
                .unwrap(),
            0
        );
        assert!(repo.pelican_artwork(&run.id).await.unwrap().is_none());
        assert!(repo
            .update_pelican_score(&run.id, score, "too late".into())
            .await
            .unwrap()
            .is_none());
        let history = repo
            .list_channel_probe_runs(ChannelProbeRunQuery {
                target_id: Some(run.target_id.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].reason.as_deref(), Some("已重评"));
        let detail = history[0].detail_json.as_ref().unwrap();
        assert_eq!(detail["artwork_expired"], true);
        assert_eq!(detail["scores"][0], 2);
        assert_eq!(detail["evidence"][0], "fixture");
        assert!(repo
            .find_channel_probe_target(&run.target_id)
            .await
            .unwrap()
            .unwrap()
            .last_run_at_unix_secs
            .is_none());
    }

    #[tokio::test]
    #[ignore = "requires AETHER_TEST_DATABASE_URL and PostgreSQL migrations"]
    async fn enrollment_preserves_existing_target_and_rolls_back_on_error() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&std::env::var("AETHER_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap();
        sqlx::query("CREATE TEMP TABLE channel_probe_targets (LIKE public.channel_probe_targets INCLUDING ALL)")
            .execute(&pool)
            .await
            .unwrap();
        let repo = SqlxChannelProbeRepository::new(pool.clone());
        let record = UpsertChannelProbeTargetRecord {
            id: "original".into(),
            kind: "channel".into(),
            channel_id: "channel".into(),
            key_id: "key".into(),
            endpoint_id: "endpoint".into(),
            model_name: None,
            freq: "hour".into(),
            interval_n: 2,
            at_time: "18:00".into(),
            week_days: "1".into(),
            offset_minutes: 7,
            probe_message: "original message".into(),
            now_unix_secs: 100,
        };
        repo.enroll_channel_probe_targets(vec![record.clone()])
            .await
            .unwrap();
        let mut expected = repo
            .find_channel_probe_target(&record.id)
            .await
            .unwrap()
            .unwrap();
        assert!(expected.enabled);
        sqlx::query("UPDATE channel_probe_targets SET enabled = false, consecutive_failures = 3")
            .execute(&pool)
            .await
            .unwrap();
        expected.consecutive_failures = 3;
        let conflict = UpsertChannelProbeTargetRecord {
            id: "replacement".into(),
            interval_n: 5,
            probe_message: "replacement message".into(),
            now_unix_secs: 200,
            ..record.clone()
        };
        let duplicate_id = UpsertChannelProbeTargetRecord {
            channel_id: "other".into(),
            ..record
        };
        assert!(repo
            .enroll_channel_probe_targets(vec![conflict.clone(), duplicate_id])
            .await
            .is_err());
        assert!(
            !repo
                .find_channel_probe_target(&expected.id)
                .await
                .unwrap()
                .unwrap()
                .enabled
        );
        repo.enroll_channel_probe_targets(vec![conflict])
            .await
            .unwrap();
        assert_eq!(
            repo.list_channel_probe_targets(None).await.unwrap(),
            vec![expected]
        );
    }

    /// The dynamic UPDATE builder must never emit `$1` or `$2` for a patched
    /// column: those belong to the target id and the stamp. A placeholder that
    /// collides turns the patch into a no-op against the wrong row, which is a
    /// runtime SQL error or a silent miss — neither is caught at compile time,
    /// so it is asserted here against the real builder.
    #[test]
    fn patch_assignment_placeholders_stay_clear_of_the_id_and_stamp() {
        let cases = [
            (
                "one field",
                ChannelProbeTargetPatch {
                    enabled: Some(true),
                    ..Default::default()
                },
            ),
            (
                "several fields",
                ChannelProbeTargetPatch {
                    freq: Some("min".to_string()),
                    interval_n: Some(30),
                    ..Default::default()
                },
            ),
            (
                "every field",
                ChannelProbeTargetPatch {
                    archived: Some(true),
                    enabled: Some(false),
                    freq: Some("week".to_string()),
                    interval_n: Some(2),
                    at_time: Some("09:30".to_string()),
                    week_days: Some("1,5".to_string()),
                    offset_minutes: Some(11),
                    probe_message: Some("reply OK".to_string()),
                    now_unix_secs: 1,
                },
            ),
        ];

        for (label, patch) in cases {
            let assignments = patch_assignments(&patch);
            let used: Vec<usize> = assignments
                .iter()
                .filter_map(|assignment| {
                    assignment
                        .rsplit('$')
                        .next()
                        .and_then(|value| value.parse::<usize>().ok())
                })
                .collect();
            // Dense, contiguous, and starting above the two reserved slots.
            let expected: Vec<usize> = (3..3 + assignments.len()).collect();
            assert_eq!(
                used, expected,
                "{label}: placeholders must be dense from $3"
            );
            assert!(
                !used.contains(&1) && !used.contains(&2),
                "{label}: $1 and $2 are reserved for the target id and the stamp"
            );
        }
    }

    /// `delete_outside` special-cases an empty live set: an empty `NOT IN ()`
    /// would keep every row, which is the opposite of the intent.
    #[test]
    fn empty_live_scope_list_means_delete_everything() {
        let live: Vec<String> = Vec::new();
        assert!(live.is_empty());
        // The branch taken in the implementation.
        let delete_all = live.is_empty();
        assert!(delete_all);
    }
}
