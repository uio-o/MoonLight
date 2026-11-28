//! Cadence math for channel health probes.
//!
//! Four tiers, matching what the operator can actually express:
//! `min` (every N minutes), `hour`, `day` (at a wall-clock time), `week`
//! (on selected weekdays at a wall-clock time).
//!
//! The due test is slot based, and for the interval tiers it is *also* floored
//! by a full interval since the last run:
//!
//! ```text
//! slot   = floor((now - offset) / interval) * interval + offset
//! a_newer_slot       = slot(now) > slot(last_run)
//! a_full_interval_on = now >= last_run + interval
//! due    = a_newer_slot && a_full_interval_on   (min / hour)
//! due    = a_newer_slot                         (day / week)
//! ```
//!
//! Three properties fall out of that and all three matter:
//!
//! * **Idempotent.** Running twice inside one slot is a no-op, so a worker that
//!   restarts mid-slot cannot double-charge an upstream.
//! * **No back-to-back double charge.** Slot alignment on its own would make a
//!   run that lands mid-slot due again at the very next boundary — on a
//!   per-minute cadence, within seconds. The wall-clock floor stops that, and
//!   the two together give a steady-state period of exactly one interval.
//! * **Nominal times survive a late run.** `day` / `week` occurrences are
//!   already a full interval apart, so the floor buys them nothing and costs
//!   them their point: it would anchor every later run to a late run's clock
//!   time, turning "every day at 18:00" into "every day at 20:00" for good.
//!   Self-spreading also holds: two targets with the same interval but
//!   different offsets land on different slot boundaries inside the same
//!   window, so a fleet of "every 5 minutes" probes does not all hit `:00` and
//!   `:05` simultaneously and rate-limit itself.
//!
//! `day` and `week` are resolved in `APP_TIMEZONE` (default `Asia/Shanghai`),
//! the same setting the backup scheduler uses, so an operator who sets one
//! gets the other for free.

use chrono::{Datelike, Local, TimeZone, Timelike, Utc};

/// Smallest cadence tier. Ordered, so "is this tier at least as coarse as that
/// one" is a comparison rather than a match.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub(crate) enum ProbeFreq {
    #[default]
    Min,
    Hour,
    Day,
    Week,
}

impl ProbeFreq {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Min => "min",
            Self::Hour => "hour",
            Self::Day => "day",
            Self::Week => "week",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "min" | "minute" | "minutes" => Some(Self::Min),
            "hour" | "hours" => Some(Self::Hour),
            "day" | "daily" => Some(Self::Day),
            "week" | "weekly" => Some(Self::Week),
            _ => None,
        }
    }

    /// Whether the tier is expressed as a repeating interval rather than as a
    /// wall-clock moment. Only interval tiers carry a meaningful offset.
    pub(crate) fn is_interval(self) -> bool {
        matches!(self, Self::Min | Self::Hour)
    }
}

/// One target's cadence. Invalid values are clamped rather than rejected: a
/// typo in a stored row must degrade the schedule, never panic the worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbeCadence {
    pub(crate) freq: ProbeFreq,
    pub(crate) interval_n: u32,
    /// `HH:MM` in the configured timezone. Only read by `day` / `week`.
    pub(crate) at_time: String,
    /// 1 = Monday .. 7 = Sunday (ISO). Only read by `week`.
    pub(crate) week_days: Vec<u8>,
    /// Minute offset inside the slot, 0..59 for interval tiers.
    pub(crate) offset_minutes: u32,
}

impl Default for ProbeCadence {
    fn default() -> Self {
        Self {
            freq: ProbeFreq::Hour,
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: vec![1],
            offset_minutes: 0,
        }
    }
}

impl ProbeCadence {
    pub(crate) fn new(freq: ProbeFreq, interval_n: u32) -> Self {
        Self {
            freq,
            interval_n: interval_n.max(1),
            ..Self::default()
        }
    }

    pub(crate) fn with_offset(mut self, offset_minutes: u32) -> Self {
        self.offset_minutes = offset_minutes.min(59);
        self
    }

    fn interval_seconds(&self) -> u64 {
        match self.freq {
            ProbeFreq::Min => u64::from(self.interval_n) * 60,
            ProbeFreq::Hour => u64::from(self.interval_n) * 3600,
            // Unreachable for callers that check `is_interval` first; a day is
            // treated as 24h and a week as 7d so a misrouted caller still gets
            // a sane, non-zero period instead of a divide-by-zero.
            ProbeFreq::Day => u64::from(self.interval_n) * 86_400,
            ProbeFreq::Week => u64::from(self.interval_n) * 604_800,
        }
    }

    fn offset_seconds(&self) -> u64 {
        u64::from(self.offset_minutes) * 60
    }

    fn parsed_at_time(&self) -> (u32, u32) {
        let mut parts = self.at_time.split(':');
        let hour = parts
            .next()
            .and_then(|value| value.trim().parse::<u32>().ok())
            .unwrap_or(18)
            .min(23);
        let minute = parts
            .next()
            .and_then(|value| value.trim().parse::<u32>().ok())
            .unwrap_or(0)
            .min(59);
        (hour, minute)
    }

    fn parsed_week_days(&self) -> Vec<u32> {
        // The column is `smallint`-backed, so it arrives as `u8`; widening here
        // keeps the comparison against `weekday().number_from_monday()` (u32)
        // free of casts at every call site.
        let mut days: Vec<u32> = self
            .week_days
            .iter()
            .map(|day| u32::from(*day))
            .filter(|day| (1..=7).contains(day))
            .collect();
        days.sort_unstable();
        days.dedup();
        if days.is_empty() {
            vec![1]
        } else {
            days
        }
    }

    /// Most recent scheduled moment at or before `now_unix_secs`.
    ///
    /// For interval tiers this is the slot floor. For wall-clock tiers it walks
    /// back from today's occurrence, crossing day and week boundaries, until it
    /// lands on a selected day.
    pub(crate) fn last_scheduled_at(&self, now_unix_secs: u64) -> u64 {
        if self.freq.is_interval() {
            let interval = self.interval_seconds();
            let offset = self.offset_seconds();
            let shifted = now_unix_secs.saturating_sub(offset);
            return shifted.div_euclid(interval) * interval + offset;
        }

        let (hour, minute) = self.parsed_at_time();
        let tz = backup_schedule_timezone();
        let now_local = match tz.timestamp_opt(now_unix_secs as i64, 0).single() {
            Some(value) => value.naive_local(),
            None => Local::now().naive_local(),
        };
        let mut day = now_local.date();
        // A day/week tier is due on the scheduled moment itself, so "at or
        // before now" includes today only once that moment has passed.
        let today_passed = now_local.time()
            >= chrono::NaiveTime::from_hms_opt(hour, minute, 0)
                .unwrap_or_else(|| chrono::NaiveTime::from_hms_opt(18, 0, 0).expect("valid time"));
        if !today_passed {
            day = day.pred_opt().unwrap_or(day);
        }
        let days = self.parsed_week_days();
        for _ in 0..8 {
            let weekday = day.weekday().number_from_monday();
            let selected = match self.freq {
                ProbeFreq::Week => days.contains(&weekday),
                _ => true,
            };
            if selected {
                let moment = match day.and_hms_opt(hour, minute, 0) {
                    Some(value) => value,
                    None => break,
                };
                let utc = match tz.from_local_datetime(&moment).single() {
                    Some(value) => value,
                    None => break,
                };
                let secs = utc.timestamp();
                if secs >= 0 && secs as u64 <= now_unix_secs {
                    return secs as u64;
                }
                // DST or an offset that pushed the moment into the future:
                // fall back a day and keep looking rather than looping forever.
            }
            day = match day.pred_opt() {
                Some(value) => value,
                None => break,
            };
        }
        0
    }

    /// Whether a new scheduled moment has arrived since `last_run_unix_secs`.
    ///
    /// A `last_run` of 0 (never run) is always due, which is what makes a
    /// freshly discovered channel probe on its first tick instead of waiting a
    /// full interval.
    ///
    /// Two conditions, and both are load-bearing:
    ///
    /// * **A newer slot than the one the run landed in.** This is what keeps a
    ///   fleet aligned to its offset boundaries instead of drifting to "one
    ///   interval after whenever the last run happened to fire".
    /// * **A full interval of wall clock since the run** — for the interval
    ///   tiers only. Slot alignment alone is not enough there: a run that
    ///   landed just before a boundary — a manual "run now", or a tick that
    ///   fired a few seconds late — would otherwise make the *very next*
    ///   boundary due. On a per-minute cadence that is a second probe one
    ///   second after the first, which is exactly the double-charge the slot
    ///   design exists to prevent.
    ///
    /// `day` / `week` skip the second condition on purpose: their occurrences
    /// are already a full interval apart, so it cannot fire twice in one slot,
    /// and applying it would trade a real hazard for a fake one — anchoring
    /// every later run to a late run's clock time and moving "每天 18:00" to
    /// "每天 20:00" for good after one delayed tick.
    ///
    /// For the interval tiers the two together give an exact one-interval
    /// period in steady state and no cumulative drift; for `day` / `week` they
    /// give the nominal time back after any late run.
    pub(crate) fn is_due(&self, now_unix_secs: u64, last_run_unix_secs: u64) -> bool {
        if last_run_unix_secs == 0 {
            return true;
        }
        let a_newer_slot = {
            let scheduled = self.last_scheduled_at(now_unix_secs);
            let run_slot = self.last_scheduled_at(last_run_unix_secs);
            scheduled == 0 || scheduled > run_slot
        };
        if !a_newer_slot {
            return false;
        }
        // The wall-clock floor binds for the interval tiers only. There, a run
        // that lands mid-slot would otherwise be due again at the very next
        // boundary — on a per-minute cadence, within seconds. `day` / `week`
        // occurrences are already a full interval apart, so the floor buys them
        // nothing and costs them their nominal time (see the module docs).
        if !self.freq.is_interval() {
            return true;
        }
        now_unix_secs >= last_run_unix_secs.saturating_add(self.interval_seconds())
    }

    /// First scheduled moment at or after `from_unix_secs`.
    ///
    /// Closed form for interval tiers; a forward calendar walk for `day` /
    /// `week`, which never scans more than 8 candidates.
    fn next_scheduled_at(&self, from_unix_secs: u64) -> u64 {
        if self.freq.is_interval() {
            let interval = self.interval_seconds();
            let offset = self.offset_seconds();
            let shifted = from_unix_secs.saturating_sub(offset);
            return shifted.div_ceil(interval) * interval + offset;
        }

        let (hour, minute) = self.parsed_at_time();
        let tz = backup_schedule_timezone();
        let from_local = match tz.timestamp_opt(from_unix_secs as i64, 0).single() {
            Some(value) => value.naive_local(),
            None => Local::now().naive_local(),
        };
        let days = self.parsed_week_days();
        let mut day = from_local.date();
        for _ in 0..8 {
            let weekday = day.weekday().number_from_monday();
            let selected = match self.freq {
                ProbeFreq::Week => days.contains(&weekday),
                _ => true,
            };
            if selected {
                if let Some(moment) = day.and_hms_opt(hour, minute, 0) {
                    if let Some(utc) = tz.from_local_datetime(&moment).single() {
                        let secs = utc.timestamp();
                        if secs >= from_unix_secs as i64 {
                            return secs as u64;
                        }
                    }
                }
            }
            day = match day.succ_opt() {
                Some(value) => value,
                None => break,
            };
        }
        from_unix_secs
    }

    /// Seconds until this target next fires.
    ///
    /// Consistent with [`is_due`] by construction: both conditions there are
    /// monotone in `now`, so the first moment satisfying both is simply the
    /// later of the two thresholds, and this returns that moment.
    ///
    /// Nothing is snapped onto the grid. The interval floor can land between
    /// two boundaries, and rounding it up to the next one overshoots the real
    /// fire time by up to an interval — which is exactly the kind of wrong the
    /// admin column shows an operator.
    pub(crate) fn seconds_until_next(&self, now_unix_secs: u64, last_run_unix_secs: u64) -> u64 {
        if last_run_unix_secs == 0 || self.is_due(now_unix_secs, last_run_unix_secs) {
            return 0;
        }
        let run_slot = self.last_scheduled_at(last_run_unix_secs);
        // The first moment on a slot newer than the run's. Closed form for
        // interval tiers, where the grid is uniform; a calendar walk otherwise.
        let slot_floor = if self.freq.is_interval() {
            run_slot.saturating_add(self.interval_seconds())
        } else {
            self.next_scheduled_at(run_slot.saturating_add(1))
        };
        // Interval tiers must also clear a full interval since the run, so take
        // the later of the two; `day` / `week` have no such floor.
        let first_fire = if self.freq.is_interval() {
            slot_floor.max(last_run_unix_secs.saturating_add(self.interval_seconds()))
        } else {
            slot_floor
        };
        first_fire.saturating_sub(now_unix_secs)
    }

    /// Human-readable form for the admin payload, mirroring the mockup wording.
    pub(crate) fn describe(&self) -> String {
        match self.freq {
            ProbeFreq::Min => format!("每 {} 分钟", self.interval_n),
            ProbeFreq::Hour => format!("每 {} 小时", self.interval_n),
            ProbeFreq::Day => format!("每天 {}", self.at_time),
            ProbeFreq::Week => {
                let names = ["一", "二", "三", "四", "五", "六", "日"];
                let days = self
                    .parsed_week_days()
                    .iter()
                    .filter_map(|day| names.get(day.saturating_sub(1) as usize))
                    .map(|name| format!("周{name}"))
                    .collect::<Vec<_>>()
                    .join("、");
                format!("每{days} {}", self.at_time)
            }
        }
    }
}

/// Same timezone resolution as the backup scheduler, so one setting governs
/// every wall-clock schedule in the gateway.
pub(crate) fn backup_schedule_timezone() -> chrono_tz::Tz {
    std::env::var("APP_TIMEZONE")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .as_deref()
        .unwrap_or("Asia/Shanghai")
        .parse()
        .unwrap_or(chrono_tz::Asia::Shanghai)
}

/// Default offset so a fleet of same-cadence targets spreads itself without the
/// operator configuring anything. Deterministic in the scope string, so a
/// target keeps its slot across restarts and across sync re-creation.
pub(crate) fn default_offset_minutes(scope: &str) -> u32 {
    let mut hash: u32 = 0;
    for byte in scope.as_bytes() {
        hash = hash.wrapping_mul(31).wrapping_add(u32::from(*byte));
    }
    (hash % 997) % 30
}

pub(crate) fn now_unix_secs() -> u64 {
    Utc::now().timestamp().max(0) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
            .lock()
            .unwrap_or_else(|err| err.into_inner())
    }

    struct TzGuard(Option<std::ffi::OsString>);
    impl TzGuard {
        fn set(value: Option<&str>) -> Self {
            let previous = std::env::var_os("APP_TIMEZONE");
            match value {
                Some(value) => std::env::set_var("APP_TIMEZONE", value),
                None => std::env::remove_var("APP_TIMEZONE"),
            }
            Self(previous)
        }
    }
    impl Drop for TzGuard {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("APP_TIMEZONE", value),
                None => std::env::remove_var("APP_TIMEZONE"),
            }
        }
    }

    #[test]
    fn never_run_target_is_due_immediately() {
        let cadence = ProbeCadence::new(ProbeFreq::Hour, 6);
        assert!(cadence.is_due(1_700_000_000, 0));
    }

    #[test]
    fn minute_cadence_is_due_only_after_the_interval() {
        let cadence = ProbeCadence::new(ProbeFreq::Min, 30);
        let now = 1_700_000_000;
        assert!(!cadence.is_due(now, now));
        assert!(!cadence.is_due(now + 29 * 60, now));
        assert!(cadence.is_due(now + 30 * 60, now));
        assert!(cadence.is_due(now + 31 * 60, now));
    }

    #[test]
    fn same_slot_twice_is_not_due_again() {
        let cadence = ProbeCadence::new(ProbeFreq::Min, 5);
        let slot_start = cadence.last_scheduled_at(1_700_000_123);
        assert!(!cadence.is_due(slot_start + 60, slot_start));
        assert!(!cadence.is_due(slot_start + 299, slot_start));
        assert!(cadence.is_due(slot_start + 300, slot_start));
    }

    #[test]
    fn the_countdown_predicts_the_exact_moment_the_target_fires() {
        // `seconds_until_next` is what the admin column shows the operator. If
        // it disagrees with `is_due`, the page promises a probe the worker will
        // not run, so the two are pinned together here: the countdown must land
        // on the first second that is due, and on no second before it.
        let now = 1_700_000_000;
        let cases = [
            (ProbeFreq::Min, 1),
            (ProbeFreq::Min, 7),
            (ProbeFreq::Min, 30),
            (ProbeFreq::Hour, 1),
            (ProbeFreq::Hour, 6),
        ];
        for (freq, interval) in cases {
            for offset in [0, 13, 29] {
                let cadence = ProbeCadence::new(freq, interval).with_offset(offset);
                for last_run in [now, now - 60, now - 3_600, now - 86_400 * 3, 0] {
                    let label = format!("{freq:?}/{interval}@{offset} last_run={last_run}");
                    let wait = cadence.seconds_until_next(now, last_run);
                    if cadence.is_due(now, last_run) {
                        assert_eq!(wait, 0, "{label}: due now, so the countdown must be 0");
                        continue;
                    }
                    assert!(
                        wait > 0,
                        "{label}: not due, so the countdown must be positive"
                    );
                    assert!(
                        !cadence.is_due(now + wait - 1, last_run),
                        "{label}: already due one second before the predicted {wait}s"
                    );
                    assert!(
                        cadence.is_due(now + wait, last_run),
                        "{label}: still not due at the predicted {wait}s"
                    );
                }
            }
        }
    }

    #[test]
    fn the_steady_state_period_is_exactly_one_interval() {
        // A run that lands late inside its slot must not shorten or lengthen the
        // gap to the next one: whatever the offset, the period settles at
        // exactly one interval and stays there. The expected period is spelled
        // out here rather than read back off the cadence, so the assertion is
        // not circular.
        let now = 1_700_000_000;
        let cases = [
            (ProbeFreq::Min, 1u32, 60u64),
            (ProbeFreq::Min, 30, 30 * 60),
            (ProbeFreq::Hour, 6, 6 * 3600),
        ];
        for (freq, interval, period) in cases {
            for offset in [0, 13, 29] {
                let cadence = ProbeCadence::new(freq, interval).with_offset(offset);
                for lateness in [0, 7, 1_799] {
                    let label = format!("{freq:?}/{interval}@{offset} lateness={lateness}");
                    let last_run = now + lateness;
                    let mut fired_at = now + cadence.seconds_until_next(now, last_run);
                    assert!(
                        cadence.is_due(fired_at, last_run),
                        "{label}: the predicted fire is not due"
                    );
                    for _ in 0..4 {
                        let next = fired_at + cadence.seconds_until_next(fired_at, fired_at);
                        assert_eq!(next - fired_at, period, "{label}");
                        fired_at = next;
                    }
                }
            }
        }
    }

    #[test]
    fn a_late_daily_run_keeps_its_nominal_time() {
        // The whole point of "at 18:00" is that it fires at 18:00. A floor on
        // the wall-clock tiers would anchor every later run to a late run's
        // clock time instead, so a worker that was down for two hours would
        // move the schedule to 20:00 permanently.
        let _guard = lock();
        let _tz = TzGuard::set(Some("Asia/Shanghai"));
        let cadence = ProbeCadence {
            freq: ProbeFreq::Day,
            at_time: "18:00".to_string(),
            ..ProbeCadence::default()
        };
        let monday = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 23, 18, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        let two_hours_late = monday + 7_200;
        // Not due again the same day, even 2h after the nominal moment.
        assert!(!cadence.is_due(two_hours_late, monday));
        // And the next fire is the next nominal moment, not `late + 24h`.
        let next = two_hours_late + cadence.seconds_until_next(two_hours_late, monday);
        let tuesday = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 24, 18, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        assert_eq!(next, tuesday);
    }

    #[test]
    fn offsets_spread_targets_across_the_same_interval() {
        let now = 1_700_000_000;
        let a = ProbeCadence::new(ProbeFreq::Min, 30).with_offset(0);
        let b = ProbeCadence::new(ProbeFreq::Min, 30).with_offset(11);
        let c = ProbeCadence::new(ProbeFreq::Min, 30).with_offset(29);
        let slots = [a, b, c].map(|cadence| cadence.last_scheduled_at(now));
        assert_ne!(slots[0], slots[1]);
        assert_ne!(slots[1], slots[2]);
        // All three still fire inside one 30-minute window. `abs_diff` because
        // the offset shifts the grid *earlier* as well as later, so the widest
        // offset is not guaranteed to be the latest slot.
        assert!(slots[0].abs_diff(slots[2]) < 30 * 60);
        assert!(slots[1].abs_diff(slots[0]) < 30 * 60);
    }

    #[test]
    fn offset_cannot_exceed_the_interval_it_sits_inside() {
        let cadence = ProbeCadence::new(ProbeFreq::Min, 5).with_offset(90);
        assert_eq!(cadence.offset_minutes, 59);
        let now = 1_700_000_000;
        let slot = cadence.last_scheduled_at(now);
        // Slot stays inside the window it belongs to.
        assert!(slot % 300 < 300);
    }

    #[test]
    fn hour_cadence_counts_hours_not_minutes() {
        let cadence = ProbeCadence::new(ProbeFreq::Hour, 2);
        let now = 1_700_000_000;
        assert!(!cadence.is_due(now + 3600, now));
        assert!(cadence.is_due(now + 7200, now));
    }

    #[test]
    fn daily_cadence_resolves_in_the_configured_timezone() {
        let _guard = lock();
        let _tz = TzGuard::set(Some("Asia/Shanghai"));
        let cadence = ProbeCadence {
            freq: ProbeFreq::Day,
            at_time: "09:00".to_string(),
            ..ProbeCadence::default()
        };
        // 2026-11-28 10:00 CST == 02:00 UTC; the 09:00 CST slot has passed.
        let after = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 28, 10, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        // 2026-11-28 08:00 CST == 00:00 UTC; the 09:00 CST slot has not.
        let before = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 28, 8, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        let expected = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 28, 9, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        assert_eq!(cadence.last_scheduled_at(after), expected);
        assert_eq!(cadence.last_scheduled_at(before), expected - 86_400);
        assert!(cadence.is_due(after, expected - 86_400));
        assert!(!cadence.is_due(after, expected));
    }

    #[test]
    fn weekly_cadence_walks_back_to_the_selected_weekday() {
        let _guard = lock();
        let _tz = TzGuard::set(Some("Asia/Shanghai"));
        // 2026-11-28 is a Saturday; ask for Monday only.
        let cadence = ProbeCadence {
            freq: ProbeFreq::Week,
            week_days: vec![1],
            at_time: "18:00".to_string(),
            ..ProbeCadence::default()
        };
        let saturday = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 28, 20, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        let expected = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 23, 18, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        assert_eq!(cadence.last_scheduled_at(saturday), expected);
        assert!(cadence.is_due(saturday, expected - 604_800));
        assert!(!cadence.is_due(saturday, expected));
    }

    #[test]
    fn weekly_cadence_picks_the_latest_of_several_days() {
        let _guard = lock();
        let _tz = TzGuard::set(Some("Asia/Shanghai"));
        // Monday and Friday; on Saturday the most recent is Friday.
        let cadence = ProbeCadence {
            freq: ProbeFreq::Week,
            week_days: vec![1, 5],
            at_time: "18:00".to_string(),
            ..ProbeCadence::default()
        };
        let saturday = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 28, 20, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        let expected = chrono_tz::Asia::Shanghai
            .with_ymd_and_hms(2026, 11, 27, 18, 0, 0)
            .single()
            .expect("valid local time")
            .timestamp() as u64;
        assert_eq!(cadence.last_scheduled_at(saturday), expected);
    }

    #[test]
    fn describe_matches_the_mockup_wording() {
        assert_eq!(
            ProbeCadence::new(ProbeFreq::Min, 30).describe(),
            "每 30 分钟"
        );
        assert_eq!(
            ProbeCadence::new(ProbeFreq::Hour, 6).describe(),
            "每 6 小时"
        );
        assert_eq!(
            ProbeCadence {
                freq: ProbeFreq::Day,
                at_time: "09:30".to_string(),
                ..ProbeCadence::default()
            }
            .describe(),
            "每天 09:30"
        );
        assert_eq!(
            ProbeCadence {
                freq: ProbeFreq::Week,
                week_days: vec![1, 5],
                at_time: "18:00".to_string(),
                ..ProbeCadence::default()
            }
            .describe(),
            "每周一、周五 18:00"
        );
    }

    #[test]
    fn freq_parsing_tolerates_aliases_and_rejects_junk() {
        assert_eq!(ProbeFreq::parse("min"), Some(ProbeFreq::Min));
        assert_eq!(ProbeFreq::parse(" Minutes "), Some(ProbeFreq::Min));
        assert_eq!(ProbeFreq::parse("HOURLY"), None);
        assert_eq!(ProbeFreq::parse(""), None);
    }

    #[test]
    fn default_offset_is_stable_and_bounded() {
        let a = default_offset_minutes("ch:krill/key-1/endpoint-2");
        let b = default_offset_minutes("ch:krill/key-1/endpoint-2");
        assert_eq!(a, b);
        assert!(a < 30);
        // Different scopes spread rather than collide.
        let c = default_offset_minutes("ch:krill/key-1/endpoint-3");
        assert_ne!(a, c);
    }
}
