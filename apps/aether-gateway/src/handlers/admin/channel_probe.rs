//! Admin routes for the channel health probes — `渠道检验`.
//!
//! Route shape mirrors the pool admin surface: a read-only overview, a target
//! list, a per-target patch, a run history, and an explicit "run now" for the
//! case where an operator just changed something and does not want to wait a
//! whole interval to find out whether it worked.
//!
//! No SQL lives here — the architecture test bans it under `handlers/`. Every
//! read and write goes through the repository traits.

use axum::{
    body::{Body, Bytes},
    http::{self, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use aether_data_contracts::repository::channel_probe::{
    ChannelProbeRunQuery, ChannelProbeTargetPatch, ChannelProbeTrigger,
};

use crate::channel_probe::{
    cadence::{default_offset_minutes, now_unix_secs},
    candidates::{list_candidates, Candidate},
    default_probe_message, payload, probe,
};
use crate::handlers::admin::request::{AdminAppState, AdminRequestContext};
use crate::GatewayError;
use aether_data_contracts::repository::channel_probe::{
    UpsertChannelProbeTargetRecord, CHANNEL_PROBE_FREQ_HOUR, CHANNEL_PROBE_KIND_CHANNEL,
    CHANNEL_PROBE_KIND_MODEL,
};

const CHANNEL_PROBE_ROUTE_FAMILY: &str = "channel_probe";
mod pelican;
mod quiz;
const CHANNEL_PROBE_READER_UNAVAILABLE_DETAIL: &str = "渠道检验数据层不可用";

pub(crate) async fn maybe_build_local_admin_channel_probe_response(
    state: &AdminAppState<'_>,
    request_context: &AdminRequestContext<'_>,
    request_body: Option<&Bytes>,
) -> Result<Option<Response<Body>>, GatewayError> {
    let Some(decision) = request_context.decision() else {
        return Ok(None);
    };
    if decision.route_family.as_deref() != Some(CHANNEL_PROBE_ROUTE_FAMILY) {
        return Ok(None);
    }
    let Some(kind) = decision.route_kind.as_deref() else {
        return Ok(None);
    };
    let path = request_context.path().trim_end_matches('/');
    let method = request_context.method();

    let response = match kind {
        "quiz_state" | "quiz_save" | "quiz_quote" | "quiz_run" => quiz::handle(state,path,kind,request_body).await?,
        "pelican_state" | "pelican_save" | "pelican_quote" | "pelican_run" => {
            pelican::handle(state, path, kind, request_body).await?
        }
        "pelican_artwork" if method == http::Method::GET => {
            let id = path.rsplit('/').nth(1).unwrap_or_default();
            match state.app().pelican_artwork(id).await? {
                Some(svg) => (
                    [(http::header::CACHE_CONTROL, "no-store")],
                    Json(json!({ "svg": svg })),
                )
                    .into_response(),
                None => build_error(StatusCode::NOT_FOUND, "原作不可用或已到期清理"),
            }
        }
        "pelican_rescore" if method == http::Method::POST => {
            let id = path.rsplit('/').nth(1).unwrap_or_default();
            pelican::rescore(state, id).await?
        }
        "candidates" if method == http::Method::GET => {
            Json(json!({"candidates":list_candidates(state).await?})).into_response()
        }
        "enroll" if method == http::Method::POST => enroll(state, request_body).await?,
        "traffic_health" if method == http::Method::GET => {
            let query = request_context.query_string();
            let stamp = |key| query_param(query, key).and_then(|value| value.parse::<i64>().ok());
            let Some((from, to)) = stamp("from_ms").zip(stamp("to_ms")).filter(|&(from, to)| {
                from >= 0 && to > from && to - from <= 72 * 3_600_000 && to <= 253402300799000
            }) else { return Ok(Some(build_error(StatusCode::BAD_REQUEST, "无效的统计时间窗"))) };
            match state.app().traffic_health(from, to).await? {
                Some(summary) => Json(summary).into_response(),
                None => build_error(StatusCode::SERVICE_UNAVAILABLE, "真实流量统计不可用"),
            }
        }
        "overview" if method == http::Method::GET => {
            build_channel_probe_overview_response(state).await?
        }
        "list_targets" if method == http::Method::GET => {
            build_channel_probe_targets_response(state).await?
        }
        "list_runs" if method == http::Method::GET => {
            build_channel_probe_runs_response(state, request_context).await?
        }
        // The three per-target routes share the path tail, so the id is lifted
        // out once here rather than re-parsed in each arm.
        "target_detail" | "patch_target" | "run_target" => {
            let Some(target_id) = target_id_from_path(path) else {
                return Ok(Some(build_error(StatusCode::BAD_REQUEST, "目标 ID 无效")));
            };
            match kind {
                "target_detail" if method == http::Method::GET => {
                    build_channel_probe_target_response(state, &target_id).await?
                }
                "patch_target" if method == http::Method::PATCH || method == http::Method::PUT => {
                    patch_channel_probe_target_response(state, &target_id, request_body).await?
                }
                "run_target" if method == http::Method::POST => {
                    run_channel_probe_target_response(state, &target_id).await?
                }
                _ => return Ok(None),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(response))
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    channel_id: String,
    key_id: String,
    endpoint_id: String,
    models: std::collections::BTreeSet<String>,
    #[serde(default)]
    model_only: bool,
}

fn selected_records(
    input: Enrollment,
    choices: &[Candidate],
) -> Option<Vec<UpsertChannelProbeTargetRecord>> {
    let scope = choices.iter().find(|s| {
        s.channel_id == input.channel_id
            && s.key_id == input.key_id
            && s.endpoint_id == input.endpoint_id
    })?;
    if !input.models.iter().all(|name| scope.models.contains(name)) {
        return None;
    }
    let now = now_unix_secs();
    Some(
        std::iter::once(None).filter(|_| !input.model_only)
            .chain(input.models.into_iter().map(Some))
            .map(|model_name| {
                let kind = if model_name.is_some() {
                    CHANNEL_PROBE_KIND_MODEL
                } else {
                    CHANNEL_PROBE_KIND_CHANNEL
                };
                let mut identity = format!(
                    "{kind}:{}/{}/{}",
                    scope.channel_id, scope.endpoint_id, scope.key_id
                );
                if let Some(model) = &model_name {
                    identity.push('/');
                    identity.push_str(model);
                }
                UpsertChannelProbeTargetRecord {
                    id: format!("probe-target-{}", uuid::Uuid::new_v4()),
                    kind: kind.into(),
                    channel_id: scope.channel_id.clone(),
                    key_id: scope.key_id.clone(),
                    endpoint_id: scope.endpoint_id.clone(),
                    model_name,
                    freq: CHANNEL_PROBE_FREQ_HOUR.into(),
                    interval_n: 1,
                    at_time: "18:00".into(),
                    week_days: "1".into(),
                    offset_minutes: default_offset_minutes(&identity),
                    probe_message: default_probe_message(),
                    now_unix_secs: now,
                }
            })
            .collect(),
    )
}

async fn enroll(
    state: &AdminAppState<'_>,
    body: Option<&Bytes>,
) -> Result<Response<Body>, GatewayError> {
    let Some(input) = body.and_then(|b| serde_json::from_slice::<Enrollment>(b).ok()) else {
        return Ok(build_error(StatusCode::BAD_REQUEST, "无效的检验目标请求"));
    };
    if !state.app().has_channel_probe_target_writer() {
        return Ok(build_error(
            StatusCode::SERVICE_UNAVAILABLE,
            CHANNEL_PROBE_READER_UNAVAILABLE_DETAIL,
        ));
    }
    let Some(records) = selected_records(input, &list_candidates(state).await?) else {
        return Ok(build_error(
            StatusCode::BAD_REQUEST,
            "所选渠道、密钥、端点或模型不兼容",
        ));
    };
    state.app().enroll_channel_probe_targets(records).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn build_channel_probe_overview_response(
    state: &AdminAppState<'_>,
) -> Result<Response<Body>, GatewayError> {
    if !state.has_channel_probe_target_reader() {
        return Ok(build_error(
            StatusCode::SERVICE_UNAVAILABLE,
            CHANNEL_PROBE_READER_UNAVAILABLE_DETAIL,
        ));
    }
    let now = crate::channel_probe::cadence::now_unix_secs();
    // 30 cells wide, one row per target. A single global "latest run per
    // target" read would leave every strip one cell deep.
    let (targets, runs) = tokio::join!(
        state.list_channel_probe_targets(None),
        state.list_channel_probe_run_history(payload::HISTORY_CELLS as u32),
    );
    let targets = targets?;
    let runs = runs.unwrap_or_default();

    // Channel display names come from the catalog so the page shows "Krill"
    // rather than a provider uuid. A catalog read failure must not take the
    // overview down with it: the raw id is a perfectly usable fallback.
    let channel_names = load_channel_names(state).await;
    let overview = payload::build_overview(now, targets, runs, &channel_names);
    Ok(Json(overview).into_response())
}

async fn build_channel_probe_targets_response(
    state: &AdminAppState<'_>,
) -> Result<Response<Body>, GatewayError> {
    if !state.has_channel_probe_target_reader() {
        return Ok(build_error(
            StatusCode::SERVICE_UNAVAILABLE,
            CHANNEL_PROBE_READER_UNAVAILABLE_DETAIL,
        ));
    }
    let now = crate::channel_probe::cadence::now_unix_secs();
    let targets = state.list_channel_probe_targets(None).await?;
    let channel_names = load_channel_names(state).await;
    let overview = payload::build_overview(now, targets, Vec::new(), &channel_names);
    Ok(Json(json!({ "targets": overview.targets })).into_response())
}

async fn build_channel_probe_target_response(
    state: &AdminAppState<'_>,
    target_id: &str,
) -> Result<Response<Body>, GatewayError> {
    let Some(target) = state.find_channel_probe_target(target_id).await? else {
        return Ok(build_error(StatusCode::NOT_FOUND, "检验目标不存在"));
    };
    let runs = state
        .list_channel_probe_runs(ChannelProbeRunQuery {
            target_id: Some(target_id.to_string()),
            channel_id: None,
            kind: None,
            model_name: None,
            status: None,
            limit: payload::HISTORY_CELLS as u32,
            before_unix_secs: None,
        })
        .await
        .unwrap_or_default();
    let channel_names = load_channel_names(state).await;
    let now = crate::channel_probe::cadence::now_unix_secs();
    let overview = payload::build_overview(now, vec![target], runs, &channel_names);
    let Some(view) = overview.targets.into_iter().next() else {
        return Ok(build_error(StatusCode::NOT_FOUND, "检验目标不存在"));
    };
    Ok(Json(view).into_response())
}

/// Applies a cadence / enable / message patch.
///
/// Validation happens in the record's own `validate()` and again in the
/// repository, so a malformed body is rejected before it reaches SQL. An unknown
/// target is a 404 rather than a silent no-op: an operator who patched the wrong
/// id should find out.
async fn patch_channel_probe_target_response(
    state: &AdminAppState<'_>,
    target_id: &str,
    request_body: Option<&Bytes>,
) -> Result<Response<Body>, GatewayError> {
    let Some(body) = request_body else {
        return Ok(build_error(StatusCode::BAD_REQUEST, "缺少请求体"));
    };
    let parsed: Value = serde_json::from_slice(body).map_err(|error| {
        GatewayError::client(
            StatusCode::BAD_REQUEST,
            format!("请求体不是合法 JSON: {error}"),
        )
    })?;
    let archived = parsed.get("archived").and_then(Value::as_bool);
    let enabled = parsed.get("enabled").and_then(Value::as_bool);
    let patch = ChannelProbeTargetPatch {
        archived: archived.or_else(|| enabled.filter(|value| *value).map(|_| false)),
        enabled: if archived == Some(true) { Some(false) } else { enabled },
        freq: parsed
            .get("freq")
            .and_then(Value::as_str)
            .map(str::to_string),
        interval_n: parsed
            .get("interval_n")
            .and_then(Value::as_u64)
            .map(|value| value.min(u32::MAX as u64) as u32),
        at_time: parsed
            .get("at_time")
            .and_then(Value::as_str)
            .map(str::to_string),
        week_days: parsed
            .get("week_days")
            .and_then(Value::as_str)
            .map(str::to_string),
        offset_minutes: parsed
            .get("offset_minutes")
            .and_then(Value::as_u64)
            .map(|value| value.min(u32::MAX as u64) as u32),
        probe_message: parsed
            .get("probe_message")
            .and_then(Value::as_str)
            .map(str::to_string),
        now_unix_secs: crate::channel_probe::cadence::now_unix_secs(),
    };
    if patch.is_empty() {
        return Ok(build_error(StatusCode::BAD_REQUEST, "没有需要更新的字段"));
    }
    let Some(updated) = state.patch_channel_probe_target(target_id, patch).await? else {
        return Ok(build_error(StatusCode::NOT_FOUND, "检验目标不存在"));
    };
    let channel_names = load_channel_names(state).await;
    let now = crate::channel_probe::cadence::now_unix_secs();
    let overview = payload::build_overview(now, vec![updated], Vec::new(), &channel_names);
    let Some(view) = overview.targets.into_iter().next() else {
        return Ok(build_error(StatusCode::NOT_FOUND, "检验目标不存在"));
    };
    Ok(Json(view).into_response())
}

/// Runs one probe immediately and records it.
///
/// A manual run never suppresses the next scheduled one: the stamp is advanced,
/// so the slot this run consumed will not fire again, but the following slot
/// still will. An operator poking at a channel cannot shift its schedule.
async fn run_channel_probe_target_response(
    state: &AdminAppState<'_>,
    target_id: &str,
) -> Result<Response<Body>, GatewayError> {
    let Some(target) = state.find_channel_probe_target(target_id).await? else {
        return Ok(build_error(StatusCode::NOT_FOUND, "检验目标不存在"));
    };
    if !target.enabled || target.archived {
        return Ok(build_error(StatusCode::CONFLICT, "该路线已暂停或移出"));
    }
    let app = state.app();
    let outcome = probe::run_probe(app, &target).await;
    let record = outcome.into_record(
        &target,
        ChannelProbeTrigger::Manual,
        crate::channel_probe::cadence::now_unix_secs(),
    );
    let stored = state.record_channel_probe_run(record).await?;
    Ok(Json(json!({
        "run": stored,
        "status": stored.status,
    }))
    .into_response())
}

/// Query params are read one at a time rather than through a deserializer, the
/// same way the rest of the admin surface does it. A malformed value degrades to
/// "not supplied" instead of failing the whole request — a typo in `limit`
/// should not stop an operator from seeing their run history.
fn query_param<'a>(query: Option<&'a str>, name: &str) -> Option<&'a str> {
    let query = query?;
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        if parts.next()? == name {
            return parts.next();
        }
    }
    None
}

fn optional_param(query: Option<&str>, name: &str) -> Option<String> {
    query_param(query, name)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

async fn build_channel_probe_runs_response(
    state: &AdminAppState<'_>,
    request_context: &AdminRequestContext<'_>,
) -> Result<Response<Body>, GatewayError> {
    let query = request_context.query_string();
    let limit = query_param(query, "limit")
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(100);
    let runs = state
        .list_channel_probe_runs(ChannelProbeRunQuery {
            target_id: optional_param(query, "target_id"),
            channel_id: optional_param(query, "channel_id"),
            kind: optional_param(query, "kind"),
            model_name: optional_param(query, "model_name"),
            status: optional_param(query, "status"),
            limit,
            before_unix_secs: None,
        })
        .await?;
    Ok(Json(json!({ "runs": runs })).into_response())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// `/api/admin/channel-probe/targets/<id>` and `.../<id>/run` both end in a
/// segment that is the target id, so the id is taken from the path tail.
fn target_id_from_path(path: &str) -> Option<String> {
    let tail = path.trim_end_matches('/').strip_prefix("/api/admin/channel-probe/targets/")?;
    let id = tail.strip_suffix("/run").unwrap_or(tail);
    (!id.is_empty() && !id.contains('/')).then(|| id.to_owned())
}

async fn load_channel_names(
    state: &AdminAppState<'_>,
) -> std::collections::BTreeMap<String, String> {
    let mut names = std::collections::BTreeMap::new();
    if let Ok(providers) = state.list_provider_catalog_providers(false).await {
        for provider in providers {
            names.insert(provider.id.clone(), provider.name.clone());
        }
    }
    names
}

fn build_error(status: StatusCode, detail: &str) -> Response<Body> {
    (status, Json(json!({ "error": detail }))).into_response()
}

/// `GatewayError::Client` with an explicit status, so a bad operator request
/// surfaces as a 4xx the page can show rather than a 500.
trait GatewayErrorClientExt {
    fn client(status: StatusCode, message: String) -> Self;
}

impl GatewayErrorClientExt for GatewayError {
    fn client(status: StatusCode, message: String) -> Self {
        Self::Client { status, message }
    }
}

#[cfg(test)]
mod enrollment_tests {
    use super::*;
    #[test]
    fn enroll_only_the_explicit_selection_in_one_configured_scope() {
        let choices = [Candidate {
            channel_id: "p".into(),
            key_id: "k".into(),
            endpoint_id: "e".into(),
            label: "Key".into(),
            channel_name: "Provider".into(),
            models: vec!["a".into(), "b".into()],
        }];
        let select = |key: &str, models: Value| {
            selected_records(
                serde_json::from_value(
                    json!({"channel_id":"p","key_id":key,"endpoint_id":"e","models":models}),
                )
                .unwrap(),
                &choices,
            )
        };
        assert!(serde_json::from_value::<Enrollment>(
            json!({"channel_id":"p","key_id":"k","endpoint_id":"e"})
        )
        .is_err());
        assert_eq!(select("k", json!([])).unwrap()[0].model_name, None);
        assert_eq!(select("k", json!([])).unwrap().len(), 1);
        let records = select("k", json!(["b", "b"])).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[1].model_name.as_deref(), Some("b"));
        assert!(select("other", json!([])).is_none());
        assert!(select("k", json!(["b", "other"])).is_none());
    }
}
