//! Channel probe data-layer wiring.
//!
//! The accessors hand back the repository handles the deployment actually has.
//! A memory-backed deployment has none of them, which is why every caller has
//! to decide what "no probe store" means for its own answer rather than
//! inheriting a silent empty list from here.

use std::sync::Arc;

use aether_data::repository::channel_probe::{
    ChannelProbeRunRepository, ChannelProbeTargetReadRepository, ChannelProbeTargetWriteRepository,
    UpsertChannelProbeTargetRecord,
};
use aether_data::DataLayerError;

use super::GatewayDataState;

impl GatewayDataState {
    pub(crate) async fn enroll_channel_probe_targets(
        &self,
        records: Vec<UpsertChannelProbeTargetRecord>,
    ) -> Result<(), DataLayerError> {
        if records.is_empty() {
            return Ok(());
        }
        let writer = self.channel_probe_target_writer.as_ref().ok_or_else(|| {
            DataLayerError::InvalidConfiguration(
                "channel probe target writer unavailable".to_string(),
            )
        })?;
        writer.enroll_channel_probe_targets(records).await
    }

    pub(crate) fn channel_probe_target_reader(
        &self,
    ) -> Option<Arc<dyn ChannelProbeTargetReadRepository>> {
        self.channel_probe_target_reader.clone()
    }

    pub(crate) fn channel_probe_target_writer(
        &self,
    ) -> Option<Arc<dyn ChannelProbeTargetWriteRepository>> {
        self.channel_probe_target_writer.clone()
    }

    pub(crate) fn channel_probe_run_repository(
        &self,
    ) -> Option<Arc<dyn ChannelProbeRunRepository>> {
        self.channel_probe_run_repository.clone()
    }
}
