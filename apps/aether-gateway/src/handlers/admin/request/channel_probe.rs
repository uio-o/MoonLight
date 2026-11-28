//! `AdminAppState` forwarders for the channel probe surface.
//!
//! The probe handlers live outside `handlers/admin/`, so they cannot reach the
//! `pub(super)`-scoped `request` module directly. Everything they need is
//! re-exported through `crate::admin_api`; these forwarders keep the data-layer
//! decisions in one place instead of scattering `app.data...` calls through the
//! handlers.

use aether_data::repository::channel_probe::{
    ChannelProbeRunQuery, ChannelProbeTargetPatch, RecordChannelProbeRun, StoredChannelProbeRun,
    StoredChannelProbeTarget,
};

use crate::GatewayError;

use super::state::AdminAppState;

impl AdminAppState<'_> {
    pub(crate) fn has_channel_probe_target_reader(&self) -> bool {
        self.app().has_channel_probe_target_reader()
    }

    pub(crate) fn has_channel_probe_target_writer(&self) -> bool {
        self.app().has_channel_probe_target_writer()
    }

    pub(crate) async fn list_channel_probe_targets(
        &self,
        kind: Option<&str>,
    ) -> Result<Vec<StoredChannelProbeTarget>, GatewayError> {
        self.app().list_channel_probe_targets(kind).await
    }

    pub(crate) async fn find_channel_probe_target(
        &self,
        id: &str,
    ) -> Result<Option<StoredChannelProbeTarget>, GatewayError> {
        self.app().find_channel_probe_target(id).await
    }

    pub(crate) async fn patch_channel_probe_target(
        &self,
        id: &str,
        patch: ChannelProbeTargetPatch,
    ) -> Result<Option<StoredChannelProbeTarget>, GatewayError> {
        self.app().patch_channel_probe_target(id, patch).await
    }

    pub(crate) async fn record_channel_probe_run(
        &self,
        record: RecordChannelProbeRun,
    ) -> Result<StoredChannelProbeRun, GatewayError> {
        self.app().record_channel_probe_run(record).await
    }

    pub(crate) async fn list_channel_probe_runs(
        &self,
        query: ChannelProbeRunQuery,
    ) -> Result<Vec<StoredChannelProbeRun>, GatewayError> {
        self.app().list_channel_probe_runs(query).await
    }

    pub(crate) async fn list_channel_probe_run_history(
        &self,
        per_target_limit: u32,
    ) -> Result<Vec<StoredChannelProbeRun>, GatewayError> {
        self.app()
            .list_channel_probe_run_history(per_target_limit)
            .await
    }
}
