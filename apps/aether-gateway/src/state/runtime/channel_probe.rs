use aether_data::repository::channel_probe::{
    ChannelProbeRunQuery, ChannelProbeTargetPatch, RecordChannelProbeRun, StoredChannelProbeRun,
    StoredChannelProbeTarget, UpsertChannelProbeTargetRecord,
};

use crate::{AppState, GatewayError};

impl AppState {
    pub(crate) async fn traffic_health(&self, from_ms: i64, to_ms: i64) -> Result<Option<serde_json::Value>, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else { return Ok(None) };
        repository.traffic_health(from_ms, to_ms).await.map_err(|err| GatewayError::Internal(err.to_string()))
    }

    /// Whether this deployment has anywhere to record probe results.
    ///
    /// The worker asks this before it schedules itself: a memory-backed or test
    /// deployment has no probe tables, and spinning a worker that can only fail
    /// would fill the logs with warnings nobody can act on.
    pub(crate) fn has_channel_probe_target_writer(&self) -> bool {
        self.data.has_channel_probe_target_writer()
    }

    /// Whether probe targets can be read back. Separate from the writer check
    /// because a deployment may legitimately have one without the other.
    pub(crate) fn has_channel_probe_target_reader(&self) -> bool {
        self.data.has_channel_probe_target_reader()
    }

    pub(crate) async fn list_channel_probe_targets(
        &self,
        kind: Option<&str>,
    ) -> Result<Vec<StoredChannelProbeTarget>, GatewayError> {
        let Some(repository) = self.data.channel_probe_target_reader() else {
            return Ok(Vec::new());
        };
        repository
            .list_channel_probe_targets(kind)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn find_channel_probe_target(
        &self,
        id: &str,
    ) -> Result<Option<StoredChannelProbeTarget>, GatewayError> {
        let Some(repository) = self.data.channel_probe_target_reader() else {
            return Ok(None);
        };
        repository
            .find_channel_probe_target(id)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn list_scan_channel_probe_targets(
        &self,
        limit: usize,
    ) -> Result<Vec<StoredChannelProbeTarget>, GatewayError> {
        let Some(repository) = self.data.channel_probe_target_reader() else {
            return Ok(Vec::new());
        };
        repository
            .list_scan_channel_probe_targets(limit)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn enroll_channel_probe_targets(
        &self,
        records: Vec<UpsertChannelProbeTargetRecord>,
    ) -> Result<(), GatewayError> {
        self.data
            .enroll_channel_probe_targets(records)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn patch_channel_probe_target(
        &self,
        id: &str,
        patch: ChannelProbeTargetPatch,
    ) -> Result<Option<StoredChannelProbeTarget>, GatewayError> {
        let Some(repository) = self.data.channel_probe_target_writer() else {
            return Ok(None);
        };
        repository
            .patch_channel_probe_target(id, patch)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn delete_channel_probe_targets_outside(
        &self,
        live_scopes: &[String],
    ) -> Result<u64, GatewayError> {
        let Some(repository) = self.data.channel_probe_target_writer() else {
            return Ok(0);
        };
        repository
            .delete_channel_probe_targets_outside(live_scopes)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn record_channel_probe_run(
        &self,
        record: RecordChannelProbeRun,
    ) -> Result<StoredChannelProbeRun, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else {
            // A run with nowhere to land cannot be faked: the stamp that keeps
            // the slot from being charged twice would be lost, so the caller
            // has to see the failure rather than an invented success.
            return Err(GatewayError::Internal(
                "渠道检验数据层不可用，无法记录探测结果".to_string(),
            ));
        };
        repository
            .record_channel_probe_run(record)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn pelican_artwork(&self, id: &str) -> Result<Option<String>, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else {
            return Err(GatewayError::Internal("渠道检验数据层不可用".into()));
        };
        repository
            .pelican_artwork(id)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn list_channel_probe_runs(
        &self,
        query: ChannelProbeRunQuery,
    ) -> Result<Vec<StoredChannelProbeRun>, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else {
            return Ok(Vec::new());
        };
        repository
            .list_channel_probe_runs(query)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    /// Newest `per_target_limit` runs for every target, for the overview's
    /// history strip.
    pub(crate) async fn list_channel_probe_run_history(
        &self,
        per_target_limit: u32,
    ) -> Result<Vec<StoredChannelProbeRun>, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else {
            return Ok(Vec::new());
        };
        repository
            .list_channel_probe_run_history(per_target_limit)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }

    pub(crate) async fn prune_channel_probe_runs_before(
        &self,
        cutoff_unix_secs: u64,
    ) -> Result<u64, GatewayError> {
        let Some(repository) = self.data.channel_probe_run_repository() else {
            return Ok(0);
        };
        repository
            .prune_channel_probe_runs_before(cutoff_unix_secs)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))
    }
}
