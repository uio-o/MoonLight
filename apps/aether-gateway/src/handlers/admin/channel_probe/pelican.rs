use super::*;
use crate::channel_probe::{
    pelican::{OUTPUT_TOKENS, PROMPT},
    pelican_schedule,
};
use aether_data_contracts::repository::{
    channel_probe::PelicanChange, global_models::AdminProviderModelListQuery,
};

pub(super) async fn rescore(
    state: &AdminAppState<'_>,
    id: &str,
) -> Result<Response<Body>, GatewayError> {
    let Some(repo) = state.app().data.channel_probe_run_repository() else {
        return Ok(build_error(StatusCode::SERVICE_UNAVAILABLE, "数据层不可用"));
    };
    let Some(original) = state.app().pelican_artwork(id).await? else {
        return Ok(build_error(StatusCode::NOT_FOUND, "原作不可用或已到期清理"));
    };
    let (detail, reason) =
        tokio::task::spawn_blocking(move || crate::channel_probe::pelican::assess(&original))
            .await
            .map_err(|error| GatewayError::Internal(error.to_string()))?;
    match repo
        .update_pelican_score(id, detail, reason)
        .await
        .map_err(|error| GatewayError::Internal(error.to_string()))?
    {
        Some(run) => Ok(Json(run).into_response()),
        None => Ok(build_error(
            StatusCode::CONFLICT,
            "评分已更新或原作已到期清理",
        )),
    }
}

pub(super) async fn estimated_cost(
    state: &AdminAppState<'_>,
    target: &Value,
    requests: usize, input_tokens: usize, output_tokens: u32,
) -> Result<Option<f64>, GatewayError> {
    use aether_admin::provider::models::{
        admin_provider_model_effective_input_price, admin_provider_model_effective_output_price,
    };
    let input_tokens = input_tokens as f64;
    let mut query = AdminProviderModelListQuery {
        provider_id: target["channel"].as_str().unwrap_or_default().into(),
        is_active: None,
        limit: 100,
        offset: 0,
    };
    loop {
        let page = state.list_admin_provider_models(&query).await?;
        if let Some(model) = page
            .iter()
            .find(|m| target["model"] == m.provider_model_name.as_str())
        {
            let fixed = model
                .price_per_request
                .or(model.global_model_default_price_per_request);
            let token_cost = admin_provider_model_effective_input_price(model)
                .zip(admin_provider_model_effective_output_price(model))
                .map(|(input, output)| {
                    (input * input_tokens + output * f64::from(output_tokens)) / 1_000_000.0
                });
            return Ok(match (fixed.map(|fee| fee * requests as f64), token_cost) {
                (Some(fee), Some(tokens)) => Some(fee + tokens),
                (None, tokens) => tokens,
                (fee, None)
                    if model.tiered_pricing.is_none()
                        && model.global_model_default_tiered_pricing.is_none() =>
                {
                    fee
                }
                _ => None,
            });
        }
        if page.len() < query.limit {
            return Ok(None);
        }
        query.offset += page.len();
    }
}

pub(super) async fn handle(
    state: &AdminAppState<'_>,
    path: &str,
    kind: &str,
    body: Option<&Bytes>,
) -> Result<Response<Body>, GatewayError> {
    let id = path.split('/').nth(5).unwrap_or_default();
    let Some(repo) = state.app().data.channel_probe_run_repository() else {
        return Ok(build_error(StatusCode::SERVICE_UNAVAILABLE, "数据层不可用"));
    };
    let Some(snapshot) = repo
        .pelican_state(id)
        .await
        .map_err(|e| GatewayError::Internal(e.to_string()))?
    else {
        return Ok(build_error(StatusCode::NOT_FOUND, "模型目标不存在"));
    };
    if kind == "pelican_state" {
        return Ok(Json(snapshot).into_response());
    }
    let Some(input) = body.and_then(|b| serde_json::from_slice::<Value>(b).ok()) else {
        return Ok(build_error(StatusCode::BAD_REQUEST, "缺少排程设置"));
    };
    if kind == "pelican_save" && input["disable"] == true {
        if !repo
            .change_pelican(id, &snapshot, PelicanChange::Configure(None))
            .await
            .map_err(|e| GatewayError::Internal(e.to_string()))?
        {
            return Ok(build_error(StatusCode::CONFLICT, "设置已变化"));
        }
        return Ok(Json(json!({"enabled":false})).into_response());
    }
    let draft = &input["config"];
    let source = draft["source"].as_str().unwrap_or("independent");
    let mut config = json!({"source":draft["source"],"freq":draft["freq"],"interval_n":1,"week_days":draft["week_days"],"at_time":draft["at_time"],"paused":false});
    let mut effective_schedule = config.clone();
    if source != "independent" {
        let schedule = match source {
            "channel" => &snapshot["channel_schedule"],
            "model" => &snapshot["model_schedule"],
            _ => return Ok(build_error(StatusCode::BAD_REQUEST, "未知排程来源")),
        };
        if schedule.is_null() {
            return Ok(build_error(StatusCode::BAD_REQUEST, "所选排程不可用"));
        }
        if let Err(reason) =
            pelican_schedule::adopt_followed_schedule(&mut config, draft, schedule, source)
        {
            return Ok(build_error(StatusCode::BAD_REQUEST, &reason));
        }
        effective_schedule = schedule.clone();
    }
    let (cadence, monthly_runs) = match pelican_schedule::effective(&snapshot, &config) {
        Ok(result) => result,
        Err(reason) => return Ok(build_error(StatusCode::BAD_REQUEST, reason)),
    };
    let unit = estimated_cost(state, &snapshot, 1, PROMPT.len(), OUTPUT_TOKENS).await?;
    let mut quote = json!({"target":snapshot,"config":config,"frequency":cadence.describe(),"monthly_runs":monthly_runs,"unit_usd":unit,"monthly_usd":unit.map(|price|price*monthly_runs),"input_token_budget":PROMPT.len(),"output_token_budget":OUTPUT_TOKENS});
    quote["schedule_source"] = source.into();
    quote["effective_schedule"] = effective_schedule.clone();
    use sha2::{Digest, Sha256};
    let fingerprint = format!("{:x}", Sha256::digest(quote.to_string().as_bytes()));
    if kind == "pelican_quote" {
        let mut result = quote;
        result["fingerprint"] = fingerprint.into();
        return Ok(Json(result).into_response());
    }
    if input["quote"]["fingerprint"].as_str() != Some(&fingerprint) {
        return Ok(build_error(
            StatusCode::CONFLICT,
            "费用或排程已变化，请重新确认",
        ));
    }
    if kind == "pelican_run" {
        let current = &snapshot["config"];
        if current["paused"] != false
            || current["source"] != config["source"]
            || current["freq"] != config["freq"]
            || current["week_days"] != config["week_days"]
            || current["at_time"] != config["at_time"]
        {
            return Ok(build_error(StatusCode::CONFLICT, "先确认并保存当前排程"));
        }
        if !pelican_schedule::dispatch(state.app(), &snapshot, ChannelProbeTrigger::Manual).await? {
            return Ok(build_error(
                StatusCode::CONFLICT,
                "排程已变化或最近 24 小时已派发",
            ));
        }
    } else {
        config["confirmed_at"] = now_unix_secs().into();
        config["revision"] = uuid::Uuid::new_v4().to_string().into();
        if !repo
            .change_pelican(id, &snapshot, PelicanChange::Configure(Some(config)))
            .await
            .map_err(|e| GatewayError::Internal(e.to_string()))?
        {
            return Ok(build_error(StatusCode::CONFLICT, "设置已变化，请重新确认"));
        }
    }
    Ok(
        Json(json!({"ok":true,"schedule_source":source,"effective_schedule":effective_schedule}))
            .into_response(),
    )
}
