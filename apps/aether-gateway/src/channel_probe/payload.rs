//! Admin payload shapes.
//!
//! The payload is deliberately flat and pre-computed: the frontend renders
//! status, cadence text and history cells without doing any arithmetic of its
//! own. Cadence rules live in [`super::cadence`] and are unit-tested there;
//! re-deriving them in TypeScript would create a second implementation that can
//! disagree with the scheduler about whether a target is due.

use aether_data_contracts::repository::channel_probe::{
    ChannelProbeStatus, StoredChannelProbeRun, StoredChannelProbeTarget,
};
use serde::Serialize;

use super::cadence::{ProbeCadence, ProbeFreq};

/// Cells in the history strip. `unknown` is a real state — a target that has
/// never run — and must not be rendered as a failure.
///
/// Cells are ordered newest first: `history[0]` is the most recent run, which is
/// what the page's tooltip reads and what a reader scanning left to right wants
/// to see first.
pub(crate) const HISTORY_CELLS: usize = 30;

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChannelProbeOverview {
    pub(crate) generated_at_unix_secs: u64,
    pub(crate) totals: ChannelProbeTotals,
    pub(crate) targets: Vec<ChannelProbeTargetView>,
    /// Human-readable notes about the two shipped probes, so the page can
    /// explain itself without a separate docs round trip.
    pub(crate) notes: Vec<ChannelProbeNote>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct ChannelProbeTotals {
    pub(crate) channel_total: usize,
    pub(crate) channel_ok: usize,
    pub(crate) channel_warn: usize,
    pub(crate) channel_bad: usize,
    pub(crate) channel_skip: usize,
    pub(crate) channel_unknown: usize,
    pub(crate) model_total: usize,
    pub(crate) model_ok: usize,
    pub(crate) model_warn: usize,
    pub(crate) model_bad: usize,
    pub(crate) model_skip: usize,
    pub(crate) model_unknown: usize,
    /// Worst status across every target, or `unknown` when there is nothing to
    /// report. This is the single number the page header shows.
    pub(crate) worst: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChannelProbeNote {
    pub(crate) kind: &'static str,
    pub(crate) title: String,
    pub(crate) body: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChannelProbeTargetView {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) channel_id: String,
    pub(crate) channel_name: String,
    pub(crate) key_id: String,
    pub(crate) endpoint_id: String,
    pub(crate) model_name: Option<String>,
    pub(crate) archived: bool,
    pub(crate) enabled: bool,
    pub(crate) freq: String,
    pub(crate) interval_n: u32,
    pub(crate) at_time: String,
    pub(crate) week_days: String,
    pub(crate) offset_minutes: u32,
    pub(crate) probe_message: String,
    /// Rendered cadence, e.g. `每 30 分钟` / `每周一、周五 18:00`.
    pub(crate) cadence_text: String,
    /// Whether this tier is an interval or a wall-clock moment. The UI uses it
    /// to decide whether to show the offset field.
    pub(crate) cadence_is_interval: bool,
    pub(crate) last_run_at_unix_secs: Option<u64>,
    pub(crate) last_status: Option<String>,
    pub(crate) last_latency_ms: Option<u64>,
    pub(crate) last_status_code: Option<u16>,
    pub(crate) last_reason: Option<String>,
    pub(crate) consecutive_failures: u32,
    pub(crate) next_due_in_seconds: u64,
    pub(crate) history: Vec<ChannelProbeHistoryCell>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ChannelProbeHistoryCell {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<&'static str>,
    pub(crate) status: &'static str,
    pub(crate) at_unix_secs: u64,
}

/// Builds the overview from the target table and the latest runs.
///
/// `channel_names` maps provider id to display name; a missing entry falls back
/// to the raw id so a deleted channel still renders rather than disappearing.
pub(crate) fn build_overview(
    now_unix_secs: u64,
    targets: Vec<StoredChannelProbeTarget>,
    runs: Vec<StoredChannelProbeRun>,
    channel_names: &std::collections::BTreeMap<String, String>,
) -> ChannelProbeOverview {
    let mut runs_by_target: std::collections::BTreeMap<String, Vec<StoredChannelProbeRun>> =
        std::collections::BTreeMap::new();
    for run in runs {
        runs_by_target
            .entry(run.target_id.clone())
            .or_default()
            .push(run);
    }
    // Runs arrive newest-first from the repository; make that explicit rather
    // than relying on the query, so the strip renders newest→oldest left to
    // right. The page reads `history[0]` as the most recent cell, so this
    // ordering is part of the contract, not an accident.
    for history in runs_by_target.values_mut() {
        history.sort_by_key(|run| std::cmp::Reverse(run.created_at_unix_secs));
    }

    let mut totals = ChannelProbeTotals::default();
    let mut views = Vec::with_capacity(targets.len());
    for target in &targets {
        let cadence = super::worker::cadence_from_target(target);
        let history = build_history(runs_by_target.get(&target.id));
        let status = target.last_status.as_deref().unwrap_or("unknown");
        if !target.archived && target.is_model_kind() {
            totals.model_total += 1;
            match status {
                "ok" => totals.model_ok += 1,
                "warn" => totals.model_warn += 1,
                "bad" => totals.model_bad += 1,
                "skip" => totals.model_skip += 1,
                _ => totals.model_unknown += 1,
            }
        } else if !target.archived {
            totals.channel_total += 1;
            match status {
                "ok" => totals.channel_ok += 1,
                "warn" => totals.channel_warn += 1,
                "bad" => totals.channel_bad += 1,
                "skip" => totals.channel_skip += 1,
                _ => totals.channel_unknown += 1,
            }
        }

        views.push(ChannelProbeTargetView {
            id: target.id.clone(),
            kind: target.kind.clone(),
            channel_id: target.channel_id.clone(),
            channel_name: channel_names
                .get(&target.channel_id)
                .cloned()
                .unwrap_or_else(|| target.channel_id.clone()),
            key_id: target.key_id.clone(),
            endpoint_id: target.endpoint_id.clone(),
            model_name: target.model_name.clone(),
            archived: target.archived,
            enabled: target.enabled,
            freq: target.freq.clone(),
            interval_n: target.interval_n,
            at_time: target.at_time.clone(),
            week_days: target.week_days.clone(),
            offset_minutes: target.offset_minutes,
            probe_message: target.probe_message.clone(),
            cadence_text: cadence.describe(),
            cadence_is_interval: cadence.freq.is_interval(),
            last_run_at_unix_secs: target.last_run_at_unix_secs,
            last_status: target.last_status.clone(),
            last_latency_ms: target.last_latency_ms,
            last_status_code: target.last_status_code,
            last_reason: target.last_reason.clone(),
            consecutive_failures: target.consecutive_failures,
            next_due_in_seconds: cadence
                .seconds_until_next(now_unix_secs, target.last_run_at_unix_secs.unwrap_or(0)),
            history,
        });
    }

    totals.worst = worst_status(&totals);
    ChannelProbeOverview {
        generated_at_unix_secs: now_unix_secs,
        totals,
        targets: views,
        notes: build_notes(),
    }
}

fn build_history(runs: Option<&Vec<StoredChannelProbeRun>>) -> Vec<ChannelProbeHistoryCell> {
    let Some(runs) = runs else {
        return Vec::new();
    };
    runs.iter()
        .take(HISTORY_CELLS)
        .map(|run| ChannelProbeHistoryCell {
            reason: public_skip_reason(run),
            status: status_label(run.status.as_str()),
            at_unix_secs: run.created_at_unix_secs,
        })
        .collect()
}

fn public_skip_reason(run: &StoredChannelProbeRun) -> Option<&'static str> {
    if run.status != "skip" {
        return None;
    }
    let reason = run.reason.as_deref()?;
    if reason.starts_with("端点格式 ") && reason.ends_with(" 暂不支持一句话探针") {
        return Some("端点格式暂不支持一句话探针");
    }
    [
        "模型探针缺少模型名",
        "渠道传输快照不可用，可能密钥或端点已删除",
        "无法构造上游请求地址",
        "上游鉴权不可用，可能是 OAuth 授权已过期",
    ]
    .into_iter()
    .find(|public| *public == reason)
}

fn status_label(raw: &str) -> &'static str {
    match ChannelProbeStatus::parse(raw) {
        Some(ChannelProbeStatus::Ok) => "ok",
        Some(ChannelProbeStatus::Warn) => "warn",
        Some(ChannelProbeStatus::Bad) => "bad",
        Some(ChannelProbeStatus::Skip) => "skip",
        None => "unknown",
    }
}

/// The header number. `bad` beats `warn` beats `unknown`, and `ok` only wins
/// when literally nothing is wrong — including when nothing has run yet.
fn worst_status(totals: &ChannelProbeTotals) -> &'static str {
    if totals.channel_bad > 0 || totals.model_bad > 0 {
        return "bad";
    }
    if totals.channel_warn > 0 || totals.model_warn > 0 {
        return "warn";
    }
    if totals.channel_ok > 0 || totals.model_ok > 0 {
        return "ok";
    }
    "unknown"
}

fn build_notes() -> Vec<ChannelProbeNote> {
    vec![
        ChannelProbeNote {
            kind: "channel",
            title: "第 1 路 · 渠道连通".to_string(),
            body: "拉一次上游模型列表，不点名任何模型，不产生推理费用。回答的是「这把钥匙还能不能用、这个端点还活着吗」——答不了「模型能不能生成」。渠道刚添加、还没勾模型时，它是唯一的信号。列表为空会判为可疑而不是失败：端点通、钥匙过，只是没给目录。".to_string(),
        },
        ChannelProbeNote {
            kind: "model",
            title: "第 2 路 · 模型连通".to_string(),
            body: "发一句「请只回复 OK」，断言回文里含 OK，最多 32 个 token。回答的是「这个模型真的能替我生成内容吗」——路由、模型解析、容量、配额、出词整条路都走一遍。刻意不拉模型列表：列表里有这个名字，不保证它真能生成。".to_string(),
        },
        ChannelProbeNote {
            kind: "schedule",
            title: "关于节奏与错峰".to_string(),
            body: "四档频率：每 N 分钟 / 每 N 小时 / 每天几点 / 每周几几点。同一时刻到点的探针会在供应商那头合成一次请求尖峰，很可能是探针自己把渠道打限流的，所以每个目标都有一个分钟级错峰偏移，默认按目标名字散开。".to_string(),
        },
        ChannelProbeNote {
            kind: "cost",
            title: "探针不花你的配额".to_string(),
            body: "两路探针都绕过了池调度和用量记账，直接走出站请求。监控不应该扰动它监控的东西——否则一次密集探针会改掉路由健康分，还会记进某个用户的账单。".to_string(),
        },
    ]
}

/// Cadence text for a stored cadence, used by the API when echoing a patch.
pub(crate) fn cadence_text(cadence: &ProbeCadence) -> String {
    cadence.describe()
}

/// Whether a stored frequency tier is interval-based.
pub(crate) fn freq_is_interval(freq: &str) -> bool {
    ProbeFreq::parse(freq).is_some_and(ProbeFreq::is_interval)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(id: &str, kind: &str, status: Option<&str>) -> StoredChannelProbeTarget {
        StoredChannelProbeTarget {
            id: id.to_string(),
            kind: kind.to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: if kind == "model" {
                Some("m".to_string())
            } else {
                None
            },
            archived: false,
            enabled: true,
            freq: "hour".to_string(),
            interval_n: 1,
            at_time: "18:00".to_string(),
            week_days: "1".to_string(),
            offset_minutes: 0,
            probe_message: "请只回复 OK".to_string(),
            last_run_at_unix_secs: Some(1_700_000_000),
            last_status: status.map(str::to_string),
            last_latency_ms: None,
            last_status_code: None,
            last_reason: None,
            consecutive_failures: 0,
            created_at_unix_secs: 0,
            updated_at_unix_secs: 0,
        }
    }

    fn run(target_id: &str, status: &str, at: u64) -> StoredChannelProbeRun {
        StoredChannelProbeRun {
            id: format!("run-{target_id}-{at}"),
            target_id: target_id.to_string(),
            kind: "channel".to_string(),
            channel_id: "ch-1".to_string(),
            key_id: "key-1".to_string(),
            endpoint_id: "ep-1".to_string(),
            model_name: None,
            status: status.to_string(),
            trigger_source: "schedule".to_string(),
            latency_ms: Some(100),
            status_code: Some(200),
            reason: None,
            detail_json: None,
            created_at_unix_secs: at,
        }
    }

    #[test]
    fn a_never_run_target_counts_as_unknown_not_as_a_failure() {
        let overview = build_overview(
            1_700_000_000,
            vec![target("a", "channel", None)],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(overview.totals.channel_total, 1);
        assert_eq!(overview.totals.channel_unknown, 1);
        assert_eq!(overview.totals.channel_bad, 0);
        assert_eq!(overview.totals.worst, "unknown");
    }

    #[test]
    fn bad_beats_warn_beats_ok_in_the_header_number() {
        let all_ok = build_overview(
            1_700_000_000,
            vec![
                target("a", "channel", Some("ok")),
                target("b", "model", Some("ok")),
            ],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(all_ok.totals.worst, "ok");

        let with_warn = build_overview(
            1_700_000_000,
            vec![
                target("a", "channel", Some("ok")),
                target("b", "model", Some("warn")),
            ],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(with_warn.totals.worst, "warn");

        let with_bad = build_overview(
            1_700_000_000,
            vec![
                target("a", "channel", Some("ok")),
                target("b", "model", Some("warn")),
                target("c", "channel", Some("bad")),
            ],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(with_bad.totals.worst, "bad");
    }

    #[test]
    fn skip_is_counted_separately_and_does_not_escalate_the_header() {
        let overview = build_overview(
            1_700_000_000,
            vec![
                target("a", "channel", Some("ok")),
                target("b", "model", Some("skip")),
            ],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(overview.totals.model_skip, 1);
        assert_eq!(overview.totals.model_bad, 0);
        assert_eq!(overview.totals.worst, "ok");
    }

    #[test]
    fn history_only_exposes_public_reasons_from_the_same_skip() {
        for (status, reason, expected) in [
            (
                "skip",
                Some("无法构造上游请求地址"),
                Some("无法构造上游请求地址"),
            ),
            (
                "skip",
                Some("端点格式 private 暂不支持一句话探针"),
                Some("端点格式暂不支持一句话探针"),
            ),
            ("skip", None, None),
            ("skip", Some("private diagnostic"), None),
            ("bad", Some("无法构造上游请求地址"), None),
        ] {
            let mut record = run("a", status, 100);
            record.reason = reason.map(str::to_owned);
            let cells = build_history(Some(&vec![record]));
            let json = serde_json::to_value(&cells[0]).unwrap();
            assert_eq!(
                json.get("reason"),
                expected.map(serde_json::Value::from).as_ref()
            );
        }
    }

    #[test]
    fn history_is_newest_first_bounded_and_keeps_the_newest_cells() {
        let mut runs = Vec::new();
        for index in 0..40u64 {
            runs.push(run(
                "a",
                if index % 3 == 0 { "bad" } else { "ok" },
                1_700_000_000 + index,
            ));
        }
        let overview = build_overview(
            1_700_000_100,
            vec![target("a", "channel", Some("ok"))],
            runs,
            &Default::default(),
        );
        let history = &overview.targets[0].history;
        assert_eq!(history.len(), HISTORY_CELLS);
        for pair in history.windows(2) {
            assert!(
                pair[0].at_unix_secs >= pair[1].at_unix_secs,
                "history must read newest to oldest"
            );
        }
        // The cap keeps the *newest* 30, not the oldest 30: a target that has
        // run forty times must show its recent state, not its first day.
        assert_eq!(history[0].at_unix_secs, 1_700_000_039);
        assert_eq!(history[HISTORY_CELLS - 1].at_unix_secs, 1_700_000_010);
    }

    #[test]
    fn an_unknown_stored_status_renders_as_unknown_rather_than_panicking() {
        let overview = build_overview(
            1_700_000_000,
            vec![target("a", "channel", Some("telepathy"))],
            vec![run("a", "telepathy", 1_700_000_000)],
            &Default::default(),
        );
        assert_eq!(overview.totals.channel_unknown, 1);
        assert_eq!(overview.targets[0].history[0].status, "unknown");
    }

    #[test]
    fn a_deleted_channel_still_renders_with_its_raw_id() {
        let overview = build_overview(
            1_700_000_000,
            vec![target("a", "channel", Some("ok"))],
            Vec::new(),
            &Default::default(),
        );
        assert_eq!(overview.targets[0].channel_name, "ch-1");
    }

    #[test]
    fn cadence_text_is_rendered_server_side() {
        let overview = build_overview(
            1_700_000_000,
            vec![target("a", "model", Some("ok"))],
            Vec::new(),
            &Default::default(),
        );
        let view = &overview.targets[0];
        assert_eq!(view.cadence_text, "每 1 小时");
        assert!(view.cadence_is_interval);
    }

    #[test]
    fn the_page_can_explain_both_probes_without_a_docs_round_trip() {
        let overview = build_overview(1_700_000_000, Vec::new(), Vec::new(), &Default::default());
        let kinds: Vec<&str> = overview.notes.iter().map(|n| n.kind).collect();
        assert!(kinds.contains(&"channel"));
        assert!(kinds.contains(&"model"));
        assert!(kinds.contains(&"schedule"));
        assert!(kinds.contains(&"cost"));
    }

    #[test]
    fn freq_is_interval_agrees_with_the_cadence_module() {
        assert!(freq_is_interval("min"));
        assert!(freq_is_interval("hour"));
        assert!(!freq_is_interval("day"));
        assert!(!freq_is_interval("week"));
        assert!(!freq_is_interval("nonsense"));
    }
}
