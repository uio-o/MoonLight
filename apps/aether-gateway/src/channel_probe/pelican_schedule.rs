use super::cadence::{now_unix_secs, ProbeCadence, ProbeFreq};
use super::probe;
use crate::{AppState, GatewayError};
use aether_data_contracts::repository::channel_probe::{ChannelProbeTrigger, PelicanChange};
use serde_json::Value;

pub(crate) const FOLLOWED_SCHEDULE_FIELDS: [&str; 5] = [
    "freq",
    "at_time",
    "week_days",
    "interval_n",
    "offset_minutes",
];

pub(crate) fn adopt_followed_schedule(
    config: &mut Value,
    draft: &Value,
    schedule: &Value,
    source: &str,
) -> Result<(), String> {
    let source_label = match source {
        "channel" => "渠道",
        "model" => "模型",
        _ => "跟随",
    };
    for field in FOLLOWED_SCHEDULE_FIELDS {
        if let Some(submitted) = draft.get(field) {
            if schedule.get(field) != Some(submitted) {
                return Err(format!(
                    "跟随{source_label}排程，{field} 必须与有效排程一致"
                ));
            }
        }
        if let Some(value) = schedule.get(field) {
            config[field] = value.clone();
        }
    }
    Ok(())
}

pub(crate) fn effective(
    state: &Value,
    config: &Value,
) -> Result<(ProbeCadence, f64), &'static str> {
    effective_with_limit(state, config, 1.0)
}

pub(crate) fn effective_with_limit(state: &Value, config: &Value, max_daily_runs: f64) -> Result<(ProbeCadence, f64), &'static str> {
    if state["enabled"] != true {
        return Err("请先启用模型连通");
    }
    let schedule = match config["source"].as_str() {
        Some("independent") => config,
        Some("channel") => &state["channel_schedule"],
        Some("model") => &state["model_schedule"],
        _ => return Err("未知排程来源"),
    };
    let freq = schedule["freq"]
        .as_str()
        .and_then(ProbeFreq::parse)
        .ok_or("排程不可用")?;
    let interval_n =
        u32::try_from(schedule["interval_n"].as_u64().unwrap_or(1)).map_err(|_| "间隔无效")?;
    if interval_n == 0 {
        return Err("间隔无效");
    }
    let time = schedule["at_time"].as_str().ok_or("缺少时间")?;
    if time.len() != 5 || chrono::NaiveTime::parse_from_str(time, "%H:%M").is_err() {
        return Err("时间应为 HH:MM");
    }
    let mut days = Vec::new();
    if freq == ProbeFreq::Week {
        for day in schedule["week_days"].as_str().unwrap_or("").split(',') {
            let value = day
                .trim()
                .parse::<u8>()
                .ok()
                .filter(|d| (1..=7).contains(d))
                .ok_or("请选择星期")?;
            if !days.contains(&value) {
                days.push(value);
            }
        }
    }
    let rate = match freq {
        ProbeFreq::Min => 1440.0 / f64::from(interval_n),
        ProbeFreq::Hour => 24.0 / f64::from(interval_n),
        ProbeFreq::Day => 1.0,
        ProbeFreq::Week => days.len() as f64 / 7.0,
    };
    if rate > max_daily_runs {
        return Err(if max_daily_runs == 1.0 { "鹈鹕检验最快每日一次，请调整排程" } else { "题库检验最快每小时一次" });
    }
    Ok((
        ProbeCadence {
            freq,
            interval_n,
            at_time: time.into(),
            week_days: days,
            offset_minutes: schedule["offset_minutes"].as_u64().unwrap_or(0).min(59) as u32,
        },
        rate * 365.25 / 12.0,
    ))
}

pub(crate) async fn dispatch(
    app: &AppState,
    state: &Value,
    trigger: ChannelProbeTrigger,
) -> Result<bool, GatewayError> {
    let config = &state["config"];
    if config["paused"] != false {
        return Ok(false);
    }
    let Ok((cadence, _)) = effective(state, config) else {
        return Ok(false);
    };
    let now = now_unix_secs();
    let last = state["last_claim"].as_u64().unwrap_or(0);
    if (last > 0 && now < last.saturating_add(86400))
        || (trigger == ChannelProbeTrigger::Schedule
            && !cadence.is_due(
                now,
                last.max(config["confirmed_at"].as_u64().unwrap_or(now)),
            ))
    {
        return Ok(false);
    }
    let Some(id) = state["id"].as_str() else {
        return Ok(false);
    };
    let Some(target) = app.find_channel_probe_target(id).await? else {
        return Ok(false);
    };
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(false);
    };
    let run_id = format!("pelican-{}", uuid::Uuid::new_v4());
    if !repo
        .change_pelican(
            id,
            state,
            PelicanChange::Claim {
                run_id: run_id.clone(),
                trigger,
            },
        )
        .await
        .map_err(|e| GatewayError::Internal(e.to_string()))?
    {
        return Ok(false);
    }
    let outcome = probe::run_model_probe(app, &target, Some((state, &run_id))).await;
    let mut record = outcome.into_record(&target, trigger, now);
    record.kind = "pelican".into();
    record.id = run_id;
    app.record_channel_probe_run(record).await?;
    Ok(true)
}

pub(super) async fn tick(app: &AppState) -> Result<(), GatewayError> {
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(());
    };
    for state in repo
        .active_pelicans()
        .await
        .map_err(|e| GatewayError::Internal(e.to_string()))?
    {
        dispatch(app, &state, ChannelProbeTrigger::Schedule).await?;
    }
    Ok(())
}
