//! The two probes.
//!
//! Both are deliberately thin: they resolve a transport snapshot, build one
//! request, execute it, and turn the answer into a verdict. Everything
//! provider-specific (auth refresh, header shaping, URL construction, proxy
//! selection, timeouts) is delegated to machinery the gateway already runs on
//! the request path, so a probe exercises the same code a real request would.
//!
//! **Why the probes bypass the pool scheduler.** A probe is not user traffic.
//! Routing it through the scheduler would let a probe consume quota, perturb
//! pool scores, and land in the usage ledger — all three of which would make
//! the monitoring distort the thing it monitors. The plan is executed directly
//! through `execute_execution_runtime_sync_plan`, which is the same outbound
//! path minus scheduling and accounting.

use std::collections::BTreeMap;
use std::time::Instant;

use aether_contracts::{ExecutionPlan, RequestBody};
use aether_data_contracts::repository::channel_probe::{
    ChannelProbeStatus, ChannelProbeTrigger, RecordChannelProbeRun, StoredChannelProbeTarget,
};
use aether_data_contracts::repository::provider_catalog::StoredProviderCatalogEndpoint;

use crate::execution_runtime;
use crate::provider_transport::{self, GatewayProviderTransportSnapshot};
use crate::{AppState, GatewayError};

/// Outcome of one probe execution, before it is persisted.
#[derive(Debug, Clone)]
pub(crate) struct ProbeOutcome {
    pub(crate) status: ChannelProbeStatus,
    pub(crate) latency_ms: Option<u64>,
    pub(crate) status_code: Option<u16>,
    pub(crate) reason: Option<String>,
    pub(crate) detail: Option<serde_json::Value>,
}

impl ProbeOutcome {
    fn new(status: ChannelProbeStatus) -> Self {
        Self {
            status,
            latency_ms: None,
            status_code: None,
            reason: None,
            detail: None,
        }
    }

    fn skip(reason: impl Into<String>) -> Self {
        Self::new(ChannelProbeStatus::Skip).with_reason(reason)
    }

    fn with_reason(mut self, reason: impl Into<String>) -> Self {
        self.reason = Some(reason.into());
        self
    }

    fn with_code(mut self, code: u16) -> Self {
        self.status_code = Some(code);
        self
    }

    fn with_detail(mut self, detail: serde_json::Value) -> Self {
        self.detail = Some(detail);
        self
    }

    pub(crate) fn into_record(
        self,
        target: &StoredChannelProbeTarget,
        trigger: ChannelProbeTrigger,
        now_unix_secs: u64,
    ) -> RecordChannelProbeRun {
        RecordChannelProbeRun {
            id: format!("probe-run-{}", uuid::Uuid::new_v4()),
            target_id: target.id.clone(),
            kind: target.kind.clone(),
            channel_id: target.channel_id.clone(),
            key_id: target.key_id.clone(),
            endpoint_id: target.endpoint_id.clone(),
            model_name: target.model_name.clone(),
            status: self.status,
            trigger,
            latency_ms: self.latency_ms,
            status_code: self.status_code,
            reason: self.reason,
            detail_json: self.detail,
            now_unix_secs,
        }
    }
}

/// Runs whichever probe the target asks for.
pub(crate) async fn run_probe(app: &AppState, target: &StoredChannelProbeTarget) -> ProbeOutcome {
    if target.is_model_kind() {
        run_model_probe(app, target, None).await
    } else {
        run_channel_probe(app, target).await
    }
}

// ---------------------------------------------------------------------------
// 第 1 路 — 渠道连通
// ---------------------------------------------------------------------------

/// One fixed model-list fetch. Answers "is this key still accepted and is this
/// endpoint still alive", and nothing else: the list fetch names no model, so it
/// structurally cannot answer "can this model generate".
///
/// A non-empty list is required for `ok`, not just a 200. An endpoint that
/// answers 200 with an empty array is a broken channel wearing a healthy
/// status code, and treating it as healthy is exactly how a dead route stays in
/// rotation.
async fn run_channel_probe(app: &AppState, target: &StoredChannelProbeTarget) -> ProbeOutcome {
    let started = Instant::now();
    let Some(transport) = read_transport(app, target).await else {
        return ProbeOutcome::skip("渠道传输快照不可用，可能密钥或端点已删除");
    };

    let outcome =
        aether_model_fetch::fetch_models_from_transports(app, std::slice::from_ref(&transport))
            .await;

    let latency_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(outcome) => {
            let model_count = outcome.fetched_model_ids.len();
            let detail = serde_json::json!({
                "model_count": model_count,
                "upstream_status": outcome.upstream_status,
                "native_codex_catalog": outcome.native_codex_catalog,
                "errors": outcome.errors.iter().take(3).cloned().collect::<Vec<_>>(),
            });
            if !outcome.has_success {
                let reason = outcome
                    .errors
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "模型列表拉取失败".to_string());
                let mut result = ProbeOutcome::new(ChannelProbeStatus::Bad)
                    .with_reason(reason)
                    .with_detail(detail);
                result.latency_ms = Some(latency_ms);
                if let Some(status) = outcome.upstream_status {
                    result = result.with_code(status);
                }
                return result;
            }
            if model_count == 0 {
                // 200 with nothing in it. Warn rather than bad: the endpoint is
                // reachable and the key is accepted, so the channel is not dead
                // — it is just not serving a catalog, which may be legitimate
                // for some upstreams.
                let mut result = ProbeOutcome::new(ChannelProbeStatus::Warn)
                    .with_reason("上游返回成功但模型列表为空")
                    .with_detail(detail);
                result.latency_ms = Some(latency_ms);
                if let Some(status) = outcome.upstream_status {
                    result = result.with_code(status);
                }
                return result;
            }
            let mut result = ProbeOutcome::new(ChannelProbeStatus::Ok).with_detail(detail);
            result.latency_ms = Some(latency_ms);
            if let Some(status) = outcome.upstream_status {
                result = result.with_code(status);
            }
            result
        }
        Err(error) => {
            let mut result = ProbeOutcome::new(ChannelProbeStatus::Bad)
                .with_reason(error)
                .with_detail(serde_json::json!({ "stage": "fetch" }));
            result.latency_ms = Some(latency_ms);
            result
        }
    }
}

// ---------------------------------------------------------------------------
// 第 2 路 — 模型连通
// ---------------------------------------------------------------------------

/// One fixed "reply with OK only" round trip.
///
/// The assertion is what makes this a real probe. A bare greeting — which is
/// what the admin model test sends — passes on any endpoint that can emit
/// tokens, including one whose routing, model resolution or quota is broken.
/// Asking for a specific short token and checking for it exercises the whole
/// path from request to emitted text.
///
/// The verdict ladder is intentionally asymmetric:
///
/// * 200 + contains OK  → `ok`
/// * 200 + text, no OK  → `warn`. The model generated, so the path works; it
///   just did not follow the instruction. A chatty reply is a capability
///   observation, not an outage.
/// * 200 + empty body   → `bad`. Nothing came back, so generation is broken
///   even though the transport answered.
/// * non-2xx            → `bad`.
pub(super) async fn run_model_probe(
    app: &AppState,
    target: &StoredChannelProbeTarget,
    reservation: Option<(&serde_json::Value, &str)>,
) -> ProbeOutcome {
    execute_model_request(app, target, reservation, None).await
}

pub(super) async fn execute_model_request(
    app: &AppState,
    target: &StoredChannelProbeTarget,
    reservation: Option<(&serde_json::Value, &str)>,
    question: Option<&str>,
) -> ProbeOutcome {
    let pelican = reservation.is_some();
    let Some(model) = target
        .model_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return ProbeOutcome::skip("模型探针缺少模型名");
    };
    let Some(transport) = read_transport(app, target).await else {
        return ProbeOutcome::skip("渠道传输快照不可用，可能密钥或端点已删除");
    };

    let api_format = provider_query_normalized_api_format(&transport.endpoint.api_format);
    let body = if let Some(prompt) = question {
        generation_body(&api_format, model, prompt, super::quiz::OUTPUT_TOKENS)
    } else if pelican {
        generation_body(
            &api_format,
            model,
            super::pelican::PROMPT,
            super::pelican::OUTPUT_TOKENS,
        )
    } else {
        build_probe_request_body(&api_format, model, &target.probe_message)
    };
    let Some(request_body) = body else {
        return ProbeOutcome::skip(format!("端点格式 {api_format} 暂不支持一句话探针"));
    };

    let Some(request_url) = build_probe_url(&transport, &api_format, model) else {
        return ProbeOutcome::skip("无法构造上游请求地址");
    };

    let trace_id = format!("probe-{}", uuid::Uuid::new_v4());
    let admin_state = crate::admin_api::AdminAppState::new(app);
    let static_auth = match api_format.as_str() {
        "openai:chat" | "openai:responses" => {
            provider_transport::auth::resolve_local_openai_bearer_auth(&transport)
        }
        "claude:messages" => provider_transport::auth::resolve_local_standard_auth(&transport),
        "gemini:generate_content" => admin_state.resolve_local_gemini_auth(&transport),
        _ => None,
    };
    let auth = match static_auth {
        Some(auth) => Some(auth),
        None => admin_state
            .resolve_local_oauth_header_auth(&transport)
            .await
            .ok()
            .flatten(),
    };
    let Some((auth_header, auth_value)) = auth else {
        return ProbeOutcome::skip("上游鉴权不可用，可能是 OAuth 授权已过期");
    };

    let mut request_headers = admin_state.build_passthrough_headers_with_auth(
        &axum::http::HeaderMap::new(),
        &auth_header,
        &auth_value,
        &BTreeMap::new(),
    );
    request_headers
        .entry("content-type".to_string())
        .or_insert_with(|| "application/json".to_string());
    provider_transport::ensure_upstream_auth_header(
        &mut request_headers,
        &auth_header,
        &auth_value,
    );

    let plan = ExecutionPlan {
        request_id: trace_id.clone(),
        candidate_id: Some(format!("channel-probe-{}", target.id)),
        provider_name: Some(transport.provider.name.clone()),
        provider_id: transport.provider.id.clone(),
        endpoint_id: transport.endpoint.id.clone(),
        key_id: transport.key.id.clone(),
        method: "POST".to_string(),
        url: request_url,
        headers: request_headers,
        content_type: Some("application/json".to_string()),
        content_encoding: None,
        body: RequestBody::from_json(request_body),
        stream: false,
        client_api_format: "openai:chat".to_string(),
        provider_api_format: api_format.clone(),
        model_name: Some(model.to_string()),
        proxy: admin_state
            .resolve_transport_proxy_snapshot_with_tunnel_affinity(&transport)
            .await,
        transport_profile: admin_state.resolve_transport_profile(&transport),
        timeouts: admin_state.resolve_transport_execution_timeouts(&transport),
    };

    let started = Instant::now();
    if let Some((snapshot, run_id)) = reservation {
        let Some(repo) = app.data.channel_probe_run_repository() else {
            return ProbeOutcome::skip("无法复核派发许可");
        };
        let Ok(Some(mut current)) = repo.pelican_state(&target.id).await else {
            return ProbeOutcome::skip("派发前无法复核排程");
        };
        if current["claim_id"] != run_id {
            return ProbeOutcome::skip("派发许可已失效");
        }
        let expected = current.clone();
        current["claim_id"] = snapshot["claim_id"].clone();
        current["last_claim"] = snapshot["last_claim"].clone();
        if &current != snapshot {
            return ProbeOutcome::skip("排程已变化，已取消派发");
        }
        let action =
            aether_data_contracts::repository::channel_probe::PelicanChange::DispatchOnce {
                run_id: run_id.into(),
            };
        if !matches!(
            repo.change_pelican(&target.id, &expected, action).await,
            Ok(true)
        ) {
            return ProbeOutcome::skip("派发已取消或该许可已使用");
        }
    }
    let result =
        match execution_runtime::execute_execution_runtime_sync_plan(app, Some(&trace_id), &plan)
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let mut outcome = ProbeOutcome::new(ChannelProbeStatus::Bad)
                    .with_reason(error.into_message())
                    .with_detail(serde_json::json!({ "stage": "execute" }));
                outcome.latency_ms = Some(started.elapsed().as_millis() as u64);
                return outcome;
            }
        };
    let latency_ms = started.elapsed().as_millis() as u64;

    let status_code = result.status_code;
    let body_json = result
        .body
        .as_ref()
        .and_then(|body| body.json_body.as_ref())
        .unwrap_or(&serde_json::Value::Null);
    let reply_text = if pelican || question.is_some() {
        extract_pelican_reply(body_json, &api_format)
    } else {
        extract_reply_text(body_json)
    };
    if question.is_some() {
        return ProbeOutcome::new(if (200..300).contains(&status_code) { ChannelProbeStatus::Ok } else { ChannelProbeStatus::Bad })
            .with_code(status_code).with_latency(latency_ms)
            .with_detail(serde_json::json!({"choice": super::quiz::choice(&reply_text)}));
    }
    if pelican {
        if !(200..300).contains(&status_code) || reply_text.trim().is_empty() {
            return ProbeOutcome::new(ChannelProbeStatus::Bad)
                .with_code(status_code)
                .with_latency(latency_ms)
                .with_reason(format!(
                    "生成失败或无作品（HTTP {status_code}），本次未评分"
                ));
        }
        let artwork = std::sync::Arc::new(reply_text);
        let input = artwork.clone();
        let (mut detail, reason) =
            match tokio::task::spawn_blocking(move || super::pelican::assess(&input)).await {
                Ok(result) => result,
                Err(error) => (
                    serde_json::json!({"has_artwork":true,"scoring_failed":true,"coverage":0}),
                    format!("本地评分任务失败：{error}"),
                ),
            };
        detail["artwork"] = std::sync::Arc::unwrap_or_clone(artwork).into();
        return ProbeOutcome::new(ChannelProbeStatus::Ok)
            .with_detail(detail)
            .with_reason(reason)
            .with_code(status_code)
            .with_latency(latency_ms);
    }
    let detail = serde_json::json!({
        "status_code": status_code,
        "reply_chars": reply_text.chars().count(),
        "reply_excerpt": reply_text.chars().take(200).collect::<String>(),
    });

    if status_code >= 400 {
        let reason =
            extract_error_message(&body_json).unwrap_or_else(|| format!("上游返回 {status_code}"));
        return ProbeOutcome::new(ChannelProbeStatus::Bad)
            .with_reason(reason)
            .with_code(status_code)
            .with_detail(detail)
            .with_latency(latency_ms);
    }

    if reply_text.trim().is_empty() {
        return ProbeOutcome::new(ChannelProbeStatus::Bad)
            .with_reason("上游返回成功但响应体中没有可读文本")
            .with_code(status_code)
            .with_detail(detail)
            .with_latency(latency_ms);
    }

    if reply_contains_ok(&reply_text) {
        ProbeOutcome::new(ChannelProbeStatus::Ok)
            .with_code(status_code)
            .with_detail(detail)
            .with_latency(latency_ms)
    } else {
        ProbeOutcome::new(ChannelProbeStatus::Warn)
            .with_reason("模型有响应但未按指令只回复 OK")
            .with_code(status_code)
            .with_detail(detail)
            .with_latency(latency_ms)
    }
}

impl ProbeOutcome {
    fn with_latency(mut self, latency_ms: u64) -> Self {
        self.latency_ms = Some(latency_ms);
        self
    }
}

async fn read_transport(
    app: &AppState,
    target: &StoredChannelProbeTarget,
) -> Option<GatewayProviderTransportSnapshot> {
    let admin_state = crate::admin_api::AdminAppState::new(app);
    // A probe is an explicit health check, so it must not be suppressed by the
    // channel being paused or the endpoint being disabled — that is precisely
    // the state an operator wants to see. The snapshot is mutated locally for
    // this read only and never written back.
    let mut transport = admin_state
        .read_provider_transport_snapshot(&target.channel_id, &target.endpoint_id, &target.key_id)
        .await
        .ok()
        .flatten()?;
    transport.provider.is_active = true;
    transport.endpoint.is_active = true;
    Some(transport)
}

/// Alias normalisation, kept local so the probe does not depend on a
/// handler-private helper.
pub(super) fn provider_query_normalized_api_format(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "openai" | "openai:chat" | "chat" | "chat_completions" => "openai:chat".to_string(),
        "responses" | "openai:responses" => "openai:responses".to_string(),
        "claude" | "claude:messages" | "anthropic" | "messages" => "claude:messages".to_string(),
        "gemini" | "gemini:generate_content" | "generate_content" => {
            "gemini:generate_content".to_string()
        }
        other => other.to_string(),
    }
}

/// Output-token ceiling for one probe round trip.
///
/// The probe only needs a handful of tokens to prove the path works, and an
/// uncapped probe on a per-minute cadence would bill real money for text
/// nobody reads. 32 is comfortably above the single "OK" the probe asserts and
/// comfortably below anything that costs attention.
pub(crate) const PROBE_MAX_OUTPUT_TOKENS: u32 = 32;

/// Builds the minimal request for one round trip.
///
/// Every supported format carries the [`PROBE_MAX_OUTPUT_TOKENS`] cap under its
/// own spelling. The unit test asserts on the serialised body precisely because
/// the field name differs per dialect and a missing cap is silent — the request
/// still succeeds, it just answers expensively.
fn build_probe_request_body(
    api_format: &str,
    model: &str,
    message: &str,
) -> Option<serde_json::Value> {
    generation_body(api_format, model, message, PROBE_MAX_OUTPUT_TOKENS)
}

fn generation_body(
    api_format: &str,
    model: &str,
    message: &str,
    token_limit: u32,
) -> Option<serde_json::Value> {
    let body = match api_format {
        "openai:chat" => serde_json::json!({
            "model": model,
            "messages": [{ "role": "user", "content": message }],
            "max_tokens": token_limit,
            "stream": false,
        }),
        "openai:responses" => serde_json::json!({
            "model": model,
            "input": message,
            "max_output_tokens": token_limit,
            "stream": false,
        }),
        "claude:messages" => serde_json::json!({
            "model": model,
            "messages": [{ "role": "user", "content": message }],
            "max_tokens": token_limit,
            "stream": false,
        }),
        "gemini:generate_content" => serde_json::json!({
            "contents": [{
                "role": "user",
                "parts": [{ "text": message }]
            }],
            // Gemini spells the cap `generationConfig.maxOutputTokens`, not
            // `max_tokens`. Omitting it is not a cosmetic difference: the
            // upstream then applies the model's own default ceiling, which on
            // a per-minute cadence is real money for text nobody reads.
            "generationConfig": { "maxOutputTokens": token_limit }
        }),
        _ => return None,
    };
    Some(body)
}

fn build_probe_url(
    transport: &GatewayProviderTransportSnapshot,
    api_format: &str,
    model: &str,
) -> Option<String> {
    provider_transport::build_transport_request_url(
        transport,
        provider_transport::TransportRequestUrlParams {
            provider_api_format: api_format,
            mapped_model: Some(model),
            upstream_is_stream: false,
            request_query: None,
            kiro_api_region: None,
            api_operation: None,
        },
    )
}

/// Pulls readable text out of a response body regardless of which dialect the
/// upstream answered in.
///
/// Known shapes are tried first because they are precise; the bounded recursive
/// scan is the fallback so a new or unusual format still yields something
/// instead of silently reading as "empty reply", which would report a healthy
/// channel as broken.
fn extract_reply_text(body: &serde_json::Value) -> String {
    if let Some(text) = extract_known_shape(body) {
        return text;
    }
    let mut found = String::new();
    scan_for_text(body, 0, &mut found);
    found
}

fn extract_pelican_reply(body: &serde_json::Value, format: &str) -> String {
    let items = |path| {
        body.pointer(path)
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
    };
    let mut reply = String::new();
    let mut append = |part: &serde_json::Value| {
        if let Some(text) = part.get("text").and_then(serde_json::Value::as_str) {
            reply.push_str(text);
        }
    };
    match format {
        "openai:chat" => {
            return body
                .pointer("/choices/0/message/content")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned()
        }
        "openai:responses" => items("/output")
            .filter(|item| item["type"] == "message")
            .filter_map(|item| item.get("content").and_then(serde_json::Value::as_array))
            .flatten()
            .for_each(&mut append),
        "claude:messages" => items("/content")
            .filter(|part| part["type"] == "text")
            .for_each(&mut append),
        "gemini:generate_content" => items("/candidates/0/content/parts")
            .filter(|part| part["thought"] != true)
            .for_each(&mut append),
        _ => (),
    }
    reply
}

fn extract_known_shape(body: &serde_json::Value) -> Option<String> {
    // OpenAI chat completions.
    if let Some(content) = body
        .pointer("/choices/0/message/content")
        .and_then(serde_json::Value::as_str)
    {
        return Some(content.to_string());
    }
    // OpenAI responses API.
    if let Some(text) = body
        .pointer("/output")
        .and_then(serde_json::Value::as_array)
        .and_then(|items| {
            items.iter().find_map(|item| {
                item.pointer("/content")
                    .and_then(serde_json::Value::as_array)
                    .and_then(|parts| {
                        parts.iter().rev().find_map(|part| {
                            part.get("text")
                                .and_then(serde_json::Value::as_str)
                                .map(str::to_string)
                        })
                    })
            })
        })
    {
        return Some(text);
    }
    // Anthropic messages.
    if let Some(text) = body
        .pointer("/content")
        .and_then(serde_json::Value::as_array)
        .and_then(|parts| {
            parts
                .iter()
                .rev()
                .find_map(|part| part.get("text").and_then(serde_json::Value::as_str))
                .map(str::to_string)
        })
    {
        return Some(text);
    }
    // Gemini generateContent.
    if let Some(text) = body
        .pointer("/candidates/0/content/parts")
        .and_then(serde_json::Value::as_array)
        .and_then(|parts| {
            parts
                .iter()
                .rev()
                .find_map(|part| part.get("text").and_then(serde_json::Value::as_str))
                .map(str::to_string)
        })
    {
        return Some(text);
    }
    None
}

/// Depth- and node-bounded scan for the first plausible text field. The bounds
/// keep a large or adversarial response from turning a probe into a CPU sink.
fn scan_for_text(value: &serde_json::Value, depth: usize, found: &mut String) {
    const MAX_DEPTH: usize = 8;
    const MAX_NODES: usize = 512;
    if depth > MAX_DEPTH || !found.is_empty() {
        return;
    }
    match value {
        serde_json::Value::String(text) if !text.trim().is_empty() => {
            *found = text.clone();
        }
        serde_json::Value::Array(items) => {
            for item in items.iter().take(MAX_NODES) {
                scan_for_text(item, depth + 1, found);
                if !found.is_empty() {
                    return;
                }
            }
        }
        serde_json::Value::Object(map) => {
            // Prefer fields that are named like content.
            for key in [
                "text",
                "content",
                "output",
                "message",
                "delta",
                "completion",
            ] {
                if let Some(child) = map.get(key) {
                    scan_for_text(child, depth + 1, found);
                    if !found.is_empty() {
                        return;
                    }
                }
            }
            for (key, child) in map {
                if matches!(key.as_str(), "text" | "content" | "output" | "message") {
                    continue;
                }
                scan_for_text(child, depth + 1, found);
                if !found.is_empty() {
                    return;
                }
            }
        }
        _ => {}
    }
}

/// Whether the reply satisfies "reply with OK only".
///
/// Substring, case-insensitive, deliberately loose. A strict word-boundary match
/// would reject "OK." and "okay"-style variants that clearly satisfy the
/// instruction, and a false *pass* is the safe direction here: it reports a
/// working channel as working. The failure mode this guards against is an
/// endpoint that emits tokens but no recognisable answer at all.
fn reply_contains_ok(reply: &str) -> bool {
    reply.to_ascii_lowercase().contains("ok")
}

fn extract_error_message(body: &serde_json::Value) -> Option<String> {
    let candidates = [
        body.pointer("/error/message"),
        body.pointer("/error/msg"),
        body.pointer("/message"),
        body.pointer("/detail"),
        body.pointer("/error"),
    ];
    for candidate in candidates {
        if let Some(text) = candidate.and_then(serde_json::Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.chars().take(300).collect());
            }
        }
    }
    None
}

/// Whether a catalog endpoint row is the one a target points at.
///
/// Note this is *not* a drift check: the sync step compares whole
/// `scope_key()` identities, so it notices a moved endpoint as "the old scope
/// vanished and a new one appeared" rather than field by field. This predicate
/// exists for a single endpoint-vs-target lookup and nothing else.
pub(crate) fn endpoint_matches(
    endpoint: &StoredProviderCatalogEndpoint,
    target: &StoredChannelProbeTarget,
) -> bool {
    endpoint.id == target.endpoint_id && endpoint.provider_id == target.channel_id
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ok_assertion_is_case_insensitive_and_punctuation_tolerant() {
        for reply in ["OK", "ok", "Ok.", "OK!", "Sure — OK", " okay "] {
            assert!(reply_contains_ok(reply), "{reply} should pass");
        }
        // A reply that emits tokens but no recognisable answer.
        for reply in ["", "   ", "I cannot help with that.", "错误"] {
            assert!(!reply_contains_ok(reply), "{reply} should fail");
        }
    }

    #[test]
    fn extracts_text_from_every_supported_dialect() {
        let openai = serde_json::json!({
            "choices": [{"message": {"role": "assistant", "content": "OK"}}]
        });
        assert_eq!(extract_reply_text(&openai), "OK");

        let responses = serde_json::json!({
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "OK"}]}]
        });
        assert_eq!(extract_reply_text(&responses), "OK");

        let claude = serde_json::json!({
            "content": [{"type": "text", "text": "OK"}]
        });
        assert_eq!(extract_reply_text(&claude), "OK");

        let gemini = serde_json::json!({
            "candidates": [{"content": {"parts": [{"text": "OK"}]}}]
        });
        assert_eq!(extract_reply_text(&gemini), "OK");
    }

    #[test]
    fn falls_back_to_a_scan_for_unknown_shapes() {
        let odd = serde_json::json!({
            "data": {"nested": {"deep": {"text": "OK"}}}
        });
        assert_eq!(extract_reply_text(&odd), "OK");
    }

    #[test]
    fn an_empty_body_reads_as_an_empty_reply_not_a_crash() {
        assert_eq!(extract_reply_text(&serde_json::Value::Null), "");
        assert_eq!(extract_reply_text(&serde_json::json!({})), "");
        assert_eq!(extract_reply_text(&serde_json::json!([])), "");
    }

    #[test]
    fn the_scan_is_bounded_so_a_huge_body_cannot_stall_the_probe() {
        // A deeply nested chain past MAX_DEPTH must not be walked to the end.
        let mut value = serde_json::json!({"text": "OK"});
        for _ in 0..64 {
            value = serde_json::json!({ "child": value });
        }
        assert_eq!(extract_reply_text(&value), "");
    }

    #[test]
    fn error_messages_are_extracted_from_the_common_shapes() {
        assert_eq!(
            extract_error_message(&serde_json::json!({"error": {"message": "quota exceeded"}})),
            Some("quota exceeded".to_string())
        );
        assert_eq!(
            extract_error_message(&serde_json::json!({"detail": "bad key"})),
            Some("bad key".to_string())
        );
        assert_eq!(extract_error_message(&serde_json::json!({})), None);
    }

    #[test]
    fn api_format_aliases_collapse_to_the_canonical_four() {
        assert_eq!(
            provider_query_normalized_api_format("openai"),
            "openai:chat"
        );
        assert_eq!(
            provider_query_normalized_api_format("chat_completions"),
            "openai:chat"
        );
        assert_eq!(
            provider_query_normalized_api_format("OpenAI:Responses"),
            "openai:responses"
        );
        assert_eq!(
            provider_query_normalized_api_format("anthropic"),
            "claude:messages"
        );
        assert_eq!(
            provider_query_normalized_api_format("gemini"),
            "gemini:generate_content"
        );
        // Unknown formats pass through untouched so the caller can report them.
        assert_eq!(
            provider_query_normalized_api_format("cohere:chat"),
            "cohere:chat"
        );
    }

    #[test]
    fn unsupported_formats_yield_no_request_body_rather_than_a_wrong_one() {
        assert!(build_probe_request_body("openai:chat", "m", "hi").is_some());
        assert!(build_probe_request_body("openai:responses", "m", "hi").is_some());
        assert!(build_probe_request_body("claude:messages", "m", "hi").is_some());
        assert!(build_probe_request_body("gemini:generate_content", "m", "hi").is_some());
        assert!(build_probe_request_body("openai:embedding", "m", "hi").is_none());
        assert!(build_probe_request_body("openai:image", "m", "hi").is_none());
        assert!(build_probe_request_body("", "m", "hi").is_none());
    }

    #[test]
    fn probe_request_body_caps_output_tokens() {
        // The cap is the whole point: an uncapped probe bills real money for
        // text nobody reads.
        for format in [
            "openai:chat",
            "openai:responses",
            "claude:messages",
            "gemini:generate_content",
        ] {
            let body = build_probe_request_body(format, "m", "hi").expect("supported");
            let text = body.to_string();
            assert!(
                text.contains("32"),
                "{format} should cap output at 32 tokens"
            );
        }
    }

    #[test]
    fn the_probe_message_travels_into_the_body() {
        let body = build_probe_request_body("openai:chat", "m", "请只回复 OK").expect("supported");
        assert!(body.to_string().contains("请只回复 OK"));
    }
}
