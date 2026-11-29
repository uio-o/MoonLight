//! Channel health probes — 渠道检验.
//!
//! Four independent schedules were designed; this module ships the first two,
//! because they are the two that answer "is my gateway actually working right
//! now" and they are nearly free:
//!
//! | 路 | kind | What it asks | Cost |
//! |---|---|---|---|
//! | 1 | `channel` | Is this key accepted and this endpoint alive? | one model-list fetch, no inference billed |
//! | 2 | `model` | Can this model actually produce output for me? | one short round trip, capped at 32 tokens |
//!
//! The remaining two (题库检验 and 鹈鹕检验) are deliberately absent rather than
//! stubbed: a quiz bank needs ~23 hand-written questions with deterministic
//! checkers, and the pelican run costs real money per execution. Both are
//! content problems, not code problems, and neither belongs in a half-built
//! state.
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
pub(crate) mod probe;
pub(crate) mod worker;

pub(crate) use cadence::ProbeCadence;
pub(crate) use worker::{
    cadence_from_target, default_probe_message, spawn_channel_probe_worker,
    ChannelProbeWorkerConfig,
};
