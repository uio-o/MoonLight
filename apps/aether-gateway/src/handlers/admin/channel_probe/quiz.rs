use super::*;
use crate::channel_probe::{
    pelican_schedule,
    quiz::{self, BANK, OUTPUT_TOKENS},
};
use sha2::{Digest, Sha256};

pub(super) async fn handle(
    state: &AdminAppState<'_>,
    path: &str,
    kind: &str,
    body: Option<&Bytes>,
) -> Result<Response<Body>, GatewayError> {
    let id = path.split('/').nth(5).unwrap_or_default();
    let app = state.app();
    let Some(repo) = app.data.channel_probe_run_repository() else {
        return Ok(build_error(StatusCode::SERVICE_UNAVAILABLE, "数据层不可用"));
    };
    let Some(target) = app
        .find_channel_probe_target(id)
        .await?
        .filter(|target| target.is_model_kind())
    else {
        return Ok(build_error(StatusCode::NOT_FOUND, "模型目标不存在"));
    };
    let current = repo
        .quiz_config(id)
        .await
        .map_err(|err| GatewayError::Internal(err.to_string()))?;
    let identity = json!({"id":id,"channel":target.channel_id,"model":target.model_name,"endpoint":target.endpoint_id,"key":target.key_id,"enabled":target.enabled});
    if kind == "quiz_state" {
        let history = app
            .list_channel_probe_runs(ChannelProbeRunQuery {
                target_id: Some(id.into()),
                kind: Some("quiz".into()),
                limit: 30,
                ..Default::default()
            })
            .await?;
        let catalog: Vec<_> = BANK
            .questions
            .iter()
            .map(|question| json!({"id":question.id,"question":question.question}))
            .collect();
        let mut paused = false;
        if let Some(config) = &current {
            let source = config["follow"].as_str().unwrap_or("independent");
            paused = config["version"] != BANK.version
                || (source != "independent"
                    && quiz::followed_schedule(app, id, source).await?
                        != config["approved_schedule"]);
        }
        return Ok(Json(json!({"paused":paused,"target":identity,"config":current,"version":BANK.version,"catalog":catalog,"history":history})).into_response());
    }
    let Some(input) = body.and_then(|raw| serde_json::from_slice::<Value>(raw).ok()) else {
        return Ok(build_error(StatusCode::BAD_REQUEST, "缺少设置"));
    };
    if kind == "quiz_save" && input["disable"] == true {
        let saved = repo
            .set_quiz_config(id, current.as_ref(), None)
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))?;
        return Ok(if saved {
            Json(json!({"enabled":false})).into_response()
        } else {
            build_error(StatusCode::CONFLICT, "模型设置已变化")
        });
    }
    let draft = &input["config"];
    let mut config = json!({"source":"independent","freq":draft["freq"],"at_time":draft["at_time"],"week_days":draft["week_days"],"interval_n":1,"version":BANK.version,"tier":draft["tier"],"threshold":draft["threshold"],"ids":if draft["tier"]=="custom" {draft["ids"].clone()} else {Value::Null}});
    let source = draft["follow"].as_str().unwrap_or("independent");
    config["follow"] = source.into();
    let mut effective_schedule = config.clone();
    if source != "independent" {
        let schedule = quiz::followed_schedule(app, id, source).await?;
        if schedule.is_null() {
            return Ok(build_error(StatusCode::BAD_REQUEST, "所选排程不可用"));
        }
        if let Err(reason) =
            pelican_schedule::adopt_followed_schedule(&mut config, draft, &schedule, source)
        {
            return Ok(build_error(StatusCode::BAD_REQUEST, &reason));
        }
        config["approved_schedule"] = schedule.clone();
        effective_schedule = schedule;
    }
    if !matches!(draft["threshold"].as_u64(), Some(1..=100)) {
        return Ok(build_error(StatusCode::BAD_REQUEST, "阈值应为 1 到 100"));
    }
    let selected = match quiz::questions(&config) {
        Ok(items) => items,
        Err(reason) => return Ok(build_error(StatusCode::BAD_REQUEST, reason)),
    };
    let (cadence, monthly_runs) =
        match pelican_schedule::effective_with_limit(&identity, &config, 24.0) {
            Ok(values) => values,
            Err(reason) => return Ok(build_error(StatusCode::BAD_REQUEST, reason)),
        };
    let requests = selected.len();
    let input_tokens = selected
        .iter()
        .map(|question| question.prompt().len())
        .sum();
    let output_tokens = OUTPUT_TOKENS * requests as u32;
    let fee =
        super::pelican::estimated_cost(state, &identity, requests, input_tokens, output_tokens)
            .await?;
    let mut quote = json!({"target":identity,"config":config,"frequency":cadence.describe(),"requests":requests,"monthly_requests":monthly_runs * requests as f64,"unit_usd":fee,"monthly_usd":fee.map(|value|value*monthly_runs),"input_budget":input_tokens,"output_budget":output_tokens});
    quote["schedule_source"] = source.into();
    quote["effective_schedule"] = effective_schedule.clone();
    let fingerprint = format!(
        "{:x}",
        Sha256::digest(
            json!([
                quote,
                current,
                kind == "quiz_run" || input["intent"] == "run"
            ])
            .to_string()
            .as_bytes()
        )
    );
    if kind == "quiz_quote" {
        quote["fingerprint"] = fingerprint.into();
        return Ok(Json(quote).into_response());
    }
    if input["fingerprint"] != fingerprint {
        return Ok(build_error(
            StatusCode::CONFLICT,
            "排程或价格已变化，请重新核对",
        ));
    }
    if kind == "quiz_run" {
        let Some(active) = current.as_ref().filter(|active| {
            config
                .as_object()
                .unwrap()
                .iter()
                .all(|(key, value)| &active[key] == value)
        }) else {
            return Ok(build_error(StatusCode::CONFLICT, "请先启用当前设置"));
        };
        if !quiz::dispatch(app, id, active, ChannelProbeTrigger::Manual).await? {
            return Ok(build_error(
                StatusCode::CONFLICT,
                "设置已变化或一小时内已有轮次",
            ));
        }
    } else {
        config["confirmed_at"] = now_unix_secs().into();
        config["last_claim"] = current
            .as_ref()
            .map(|value| value["last_claim"].clone())
            .unwrap_or(Value::Null);
        config["revision"] = uuid::Uuid::new_v4().to_string().into();
        if !repo
            .set_quiz_config(id, current.as_ref(), Some(&config))
            .await
            .map_err(|err| GatewayError::Internal(err.to_string()))?
        {
            return Ok(build_error(StatusCode::CONFLICT, "模型设置已变化"));
        }
    }
    Ok(
        Json(json!({"ok":true,"schedule_source":source,"effective_schedule":effective_schedule}))
            .into_response(),
    )
}
