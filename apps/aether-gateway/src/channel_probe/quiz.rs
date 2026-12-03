use super::{cadence::now_unix_secs, pelican_schedule, probe};
use crate::{AppState, GatewayError};
use aether_data_contracts::repository::channel_probe::{ChannelProbeStatus, ChannelProbeTrigger};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::LazyLock;

pub(crate) const OUTPUT_TOKENS: u32 = 16;
#[derive(Deserialize)]
pub(crate) struct Question {
    pub id: String,
    pub question: String,
    pub options: [String; 4],
    pub answer: String,
}
#[derive(Deserialize)]
pub(crate) struct Bank {
    pub version: String,
    pub questions: Vec<Question>,
}
pub(crate) static BANK: LazyLock<Bank> = LazyLock::new(|| {
    serde_json::from_str(include_str!("quiz_bank.json")).expect("verified C-Eval bank")
});

impl Question {
    pub fn prompt(&self) -> String {
        let [first, second, third, fourth] = &self.options;
        format!("{}\nA. {first}\nB. {second}\nC. {third}\nD. {fourth}\n只回答一个选项字母 A、B、C 或 D。", self.question)
    }
}

pub(crate) fn questions(config: &Value) -> Result<Vec<&'static Question>, &'static str> {
    let size = match config["tier"].as_str() {
        Some("quick") => 12,
        Some("standard") => 23,
        Some("full") => 46,
        Some("custom") => {
            let selection = config["ids"].as_array().ok_or("请选择自定义题目")?;
            let selected: Vec<_> = BANK
                .questions
                .iter()
                .filter(|question| selection.iter().any(|id| id == &question.id))
                .collect();
            if selected.is_empty() || selected.len() != selection.len() {
                return Err("自定义题号缺失、重复或未知");
            }
            return Ok(selected);
        }
        _ => return Err("未知题库档位"),
    };
    Ok(BANK.questions[..size].iter().collect())
}

pub(super) fn choice(reply: &str) -> Option<char> {
    match reply.trim().to_ascii_uppercase().as_str() {
        "A" => Some('A'),
        "B" => Some('B'),
        "C" => Some('C'),
        "D" => Some('D'),
        _ => None,
    }
}

fn classify(question: &Question, outcome: &probe::ProbeOutcome) -> Value {
    let answer = outcome
        .detail
        .as_ref()
        .and_then(|detail| detail["choice"].as_str());
    let status = match outcome.status_code {
        Some(429) => "rate_limited",
        Some(408 | 504) => "timeout",
        Some(200..=299) if answer == Some(&question.answer) => "correct",
        Some(200..=299) if answer.is_some() => "wrong",
        Some(200..=299) => "invalid",
        None if outcome.reason.as_deref().is_some_and(|reason| {
            let lower = reason.to_lowercase();
            lower.contains("timeout") || lower.contains("timed out") || lower.contains("超时")
        }) =>
        {
            "timeout"
        }
        _ => "failed",
    };
    json!({"id":question.id,"expected":question.answer,"answer":answer,"status":status,"http":outcome.status_code})
}

pub(crate) async fn followed_schedule(
    app: &AppState,
    id: &str,
    source: &str,
) -> Result<Value, GatewayError> {
    if source == "independent" {
        return Ok(Value::Null);
    }
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(Value::Null);
    };
    let state = repo
        .pelican_state(id)
        .await
        .map_err(|error| GatewayError::Internal(error.to_string()))?
        .unwrap_or(Value::Null);
    Ok(match source {
        "channel" => state["channel_schedule"].clone(),
        "model" => state["model_schedule"].clone(),
        _ => Value::Null,
    })
}

pub(crate) async fn dispatch(
    app: &AppState,
    id: &str,
    config: &Value,
    trigger: ChannelProbeTrigger,
) -> Result<bool, GatewayError> {
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(false);
    };
    let Some(target) = app.find_channel_probe_target(id).await? else {
        return Ok(false);
    };
    if !target.enabled || config["version"] != BANK.version {
        return Ok(false);
    }
    let source = config["follow"].as_str().unwrap_or("independent");
    if source != "independent"
        && followed_schedule(app, id, source).await? != config["approved_schedule"]
    {
        return Ok(false);
    }
    let Ok((cadence, _)) =
        pelican_schedule::effective_with_limit(&json!({"enabled":true}), config, 24.0)
    else {
        return Ok(false);
    };
    let now = now_unix_secs();
    let last = config["last_claim"].as_u64().unwrap_or(0);
    if last > 0 && now.saturating_sub(last) < 3600 {
        return Ok(false);
    }
    if trigger == ChannelProbeTrigger::Schedule
        && !cadence.is_due(
            now,
            last.max(config["confirmed_at"].as_u64().unwrap_or(now)),
        )
    {
        return Ok(false);
    }
    let Ok(selected) = questions(config) else {
        return Ok(false);
    };
    let mut claim = config.clone();
    claim["last_claim"] = now.into();
    if !repo
        .set_quiz_config(id, Some(config), Some(&claim))
        .await
        .map_err(|err| GatewayError::Internal(err.to_string()))?
    {
        return Ok(false);
    }
    let mut results = Vec::new();
    for question in &selected {
        if !app.find_channel_probe_target(id).await?.is_some_and(|current| current.enabled) || repo
            .quiz_config(id)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))?
            .as_ref()
            != Some(&claim)
        {
            break;
        }
        let outcome =
            probe::execute_model_request(app, &target, None, Some(&question.prompt())).await;
        results.push(classify(question, &outcome));
    }
    let count = |status: &str| {
        results
            .iter()
            .filter(|result| result["status"] == status)
            .count()
    };
    let correct = count("correct");
    let wrong = count("wrong");
    let valid = correct + wrong;
    let score = (valid > 0).then(|| 100.0 * correct as f64 / valid as f64);
    let reason = score.map_or_else(
        || "无有效答题".into(),
        |score| format!("{score:.1} 分，有效 {valid}/{}", selected.len()),
    );
    let detail = json!({"version":BANK.version,"tier":config["tier"],"ids":config["ids"],"threshold":config["threshold"],"planned":selected.len(),"correct":correct,"wrong":wrong,"invalid":count("invalid"),"timeout":count("timeout"),"rate_limited":count("rate_limited"),"failed":count("failed"),"score":score,"questions":results});
    let outcome = probe::ProbeOutcome {
        status: if valid > 0 {
            ChannelProbeStatus::Ok
        } else {
            ChannelProbeStatus::Skip
        },
        latency_ms: None,
        status_code: None,
        reason: Some(reason),
        detail: Some(detail),
    };
    let mut record = outcome.into_record(&target, trigger, now);
    record.kind = "quiz".into();
    app.record_channel_probe_run(record).await?;
    Ok(true)
}

pub(crate) async fn tick(app: &AppState) -> Result<(), GatewayError> {
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(());
    };
    for id in repo
        .active_quizzes()
        .await
        .map_err(|err| GatewayError::Internal(err.to_string()))?
    {
        if let Some(config) = repo
            .quiz_config(&id)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))?
        {
            dispatch(app, &id, &config, ChannelProbeTrigger::Schedule).await?;
        }
    }
    Ok(())
}
