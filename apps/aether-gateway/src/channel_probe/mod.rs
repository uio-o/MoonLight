//! Channel health probes — 渠道检验.
//!
//! Connectivity targets and the opt-in model artwork check share the run store.
//!
//! | 路 | kind | What it asks | Cost |
//! |---|---|---|---|
//! | 1 | `channel` | Is this key accepted and this endpoint alive? | one model-list fetch, no inference billed |
//! | 2 | `model` | Can this model actually produce output for me? | one short round trip, capped at 32 tokens |
//!
//! | 4 | `pelican` | Can this model draw an animated pelican riding a bicycle? | one generation with a 4096-token output budget and local streaming XML analysis |
//!
//! Pelican configuration belongs to the enrolled model. Its run history and
//! daily dispatch reservation are independent of connectivity stamps.
//!
//! ## What a probe is not
//!
//! A probe is not user traffic. It bypasses the pool scheduler and the usage
//! ledger, so monitoring cannot perturb routing health scores or consume a
//! user's quota. See [`probe`] for why that matters more than it sounds.
//!
//! ## Status ladder
//!
//! `ok` / `warn` / `bad` / `skip`. `skip` is not a failure — it records "this
//! target was not probed, and here is why", which is the only honest thing to
//! write when a channel's OAuth has expired or a target was disabled. Treating
//! a skip as a failure would make the consecutive-failure streak lie.

pub(crate) mod cadence;
pub(crate) mod candidates;
pub(crate) mod payload;
pub(crate) mod pelican;
pub(crate) mod pelican_schedule;
pub(crate) mod probe;
pub(crate) mod quiz;
pub(crate) mod worker;

pub(crate) use cadence::ProbeCadence;
pub(crate) use worker::{
    cadence_from_target, default_probe_message, spawn_channel_probe_worker,
    ChannelProbeWorkerConfig,
};
