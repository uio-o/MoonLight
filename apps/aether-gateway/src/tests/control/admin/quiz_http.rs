use super::*;
use crate::channel_probe::quiz::BANK;
use crate::tests::usage::sample_local_openai_candidate_row;
use aether_data::repository::{
    candidate_selection::InMemoryMinimalCandidateSelectionReadRepository,
    channel_probe::{
        ChannelProbeRunRepository, ChannelProbeTargetReadRepository, InMemoryChannelProbeRepository,
    },
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn quiz_http_local_rounds() {
    std::thread::Builder::new()
        .stack_size(24 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(local_rounds())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn local_rounds() {
    let priced = std::env::var_os("QUIZ_WITH_PRICES").is_some();
    let hits = Arc::new(AtomicUsize::new(0));
    let upstream_hits = hits.clone();
    let (upstream, upstream_handle) = start_server(Router::new().fallback(
        move |axum::Json(body): axum::Json<Value>| {
            let hits = upstream_hits.clone();
            async move {
                assert_eq!(body["messages"].as_array().unwrap().len(), 1);
                let prompt = body["messages"][0]["content"].as_str().unwrap();
                let (index, question) = BANK
                    .questions
                    .iter()
                    .enumerate()
                    .find(|(_, question)| question.prompt() == prompt)
                    .unwrap();
                let sequence = hits.fetch_add(1, Ordering::SeqCst);
                let (status, reply) = if sequence >= 81 {
                    (StatusCode::TOO_MANY_REQUESTS, "")
                } else {
                    match index % 4 {
                        0 => (StatusCode::OK, question.answer.as_str()),
                        1 => (
                            StatusCode::OK,
                            if question.answer == "A" { "B" } else { "A" },
                        ),
                        2 => (StatusCode::TOO_MANY_REQUESTS, ""),
                        _ => (StatusCode::GATEWAY_TIMEOUT, ""),
                    }
                };
                (
                    status,
                    axum::Json(json!({"choices":[{"message":{"content":reply}}]})),
                )
            }
        },
    ))
    .await;
    let row = sample_local_openai_candidate_row();
    let provider = &row.provider_id;
    let catalog = InMemoryProviderCatalogReadRepository::seed(
        vec![sample_provider(provider, "Quiz fixture", 1)],
        vec![sample_endpoint(
            &row.endpoint_id,
            provider,
            "openai:chat",
            &upstream,
        )],
        vec![sample_bound_key(
            &row.key_id,
            provider,
            "openai:chat",
            "test-only",
        )],
    );
    let enrollment = json!({"channel_id":provider,"endpoint_id":row.endpoint_id,"key_id":row.key_id,"models":[row.model_provider_model_name]});
    let probes = Arc::new(InMemoryChannelProbeRepository::default());
    let price_model = crate::tests::control::sample_admin_provider_model(
        "quiz-price",
        provider,
        "quiz-global",
        &row.model_provider_model_name,
    );
    let data = GatewayDataState::with_provider_catalog_and_minimal_candidate_selection_for_tests(
        Arc::new(catalog),
        Arc::new(InMemoryMinimalCandidateSelectionReadRepository::seed(vec![
            row,
        ])),
    )
    .with_encryption_key_for_tests(DEVELOPMENT_ENCRYPTION_KEY)
    .with_channel_probe_targets_for_tests(probes.clone());
    let data = if priced {
        data.with_global_model_reader(Arc::new(
            aether_data::repository::global_models::InMemoryGlobalModelReadRepository::seed(
                Vec::new(),
            )
            .with_admin_provider_models([price_model]),
        ))
    } else {
        data
    };
    let state = AppState::new().unwrap().with_data_state_for_tests(data);
    let token = issue_test_admin_access_token(&state, "quiz-local").await;
    let (url, server) = start_server(build_router_with_state(state.clone())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |method, path: String| {
        client
            .request(method, path)
            .bearer_auth(&token)
            .header("x-client-device-id", "quiz-local")
    };
    request(
        reqwest::Method::POST,
        format!("{url}/api/admin/channel-probe/enroll"),
    )
    .json(&enrollment)
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    let target = probes
        .list_channel_probe_targets(Some("model"))
        .await
        .unwrap()
        .remove(0);
    let base = format!("{url}/api/admin/channel-probe/targets/{}/quiz", target.id);
    let read = || async {
        request(reqwest::Method::GET, base.clone())
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    for (tier, size) in [("quick", 12), ("standard", 23), ("full", 46), ("custom", 1)] {
        let draft = json!({"tier":tier,"ids":[BANK.questions[0].id],"threshold":80,"freq":"day","at_time":"18:00","week_days":"1"});
        let preview = |intent: &'static str| {
            let send = request(reqwest::Method::POST, format!("{base}/quote"))
                .json(&json!({"config":draft,"intent":intent}))
                .send();
            async move {
                send.await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()
            }
        };
        let before = hits.load(Ordering::SeqCst);
        let quote = preview("save").await;
        assert!(read().await["config"].is_null());
        assert_eq!(hits.load(Ordering::SeqCst), before);
        assert_eq!(quote["requests"], size);
        assert_eq!(quote["monthly_requests"], size as f64 * 365.25 / 12.0);
        if priced {
            let expected = 0.02 * size as f64
                + (3.0 * quote["input_budget"].as_u64().unwrap() as f64
                    + 15.0 * quote["output_budget"].as_u64().unwrap() as f64)
                    / 1_000_000.0;
            assert!((quote["unit_usd"].as_f64().unwrap() - expected).abs() < 1e-8);
            assert!(
                (quote["monthly_usd"].as_f64().unwrap() - expected * 365.25 / 12.0).abs() < 1e-8
            );
        } else {
            assert!(quote["unit_usd"].is_null())
        }
        println!(
            "quote {tier} round_usd={} month_usd={}",
            quote["unit_usd"], quote["monthly_usd"]
        );
        request(reqwest::Method::PUT, base.clone())
            .json(&quote)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), before);
        if tier == "custom" {
            let config = probes.quiz_config(&target.id).await.unwrap().unwrap();
            let mut due = config.clone();
            due["confirmed_at"] = 1.into();
            assert!(probes
                .set_quiz_config(&target.id, Some(&config), Some(&due))
                .await
                .unwrap());
            crate::channel_probe::quiz::tick(&state).await.unwrap();
            crate::channel_probe::quiz::tick(&state).await.unwrap();
        } else {
            let confirmed = preview("run").await;
            request(reqwest::Method::POST, format!("{base}/run"))
                .json(&confirmed)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
        assert_eq!(hits.load(Ordering::SeqCst) - before, size);
        let state = read().await;
        let run = state["history"]
            .as_array()
            .unwrap()
            .iter()
            .find(|run| run["detail_json"]["tier"] == tier)
            .unwrap();
        let detail = &run["detail_json"];
        assert_eq!(detail["questions"].as_array().unwrap().len(), size);
        if size == 1 {
            assert!(detail["score"].is_null());
            assert_eq!(run["reason"], "无有效答题")
        } else {
            assert_eq!(detail["correct"], size.div_ceil(4));
            assert_eq!(detail["wrong"], (size + 2) / 4);
            assert_eq!(detail["timeout"], size / 4);
            assert_eq!(detail["rate_limited"], (size + 1) / 4);
            assert_eq!(detail["score"], 50.0);
        }
        println!("tier={tier} http_requests={size} month={} correct={} wrong={} timeout={} limited={} score={} reason={}",quote["monthly_requests"],detail["correct"],detail["wrong"],detail["timeout"],detail["rate_limited"],detail["score"],run["reason"]);
        request(reqwest::Method::PUT, base.clone())
            .json(&json!({"disable":true}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
    }
    assert_eq!(read().await["history"].as_array().unwrap().len(), 4);
    if let Some(output) = std::env::var_os("QUIZ_BROWSER_EVIDENCE") {
        let mut browser = std::process::Command::new("python");
        browser
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../tests/quiz/page.py"
            ))
            .env("QUIZ_GATEWAY", url)
            .env("QUIZ_TOKEN", token)
            .env("QUIZ_BROWSER_EVIDENCE", output);
        assert!(tokio::task::spawn_blocking(move || browser.status())
            .await
            .unwrap()
            .unwrap()
            .success());
        assert_eq!(hits.load(Ordering::SeqCst), 82);
    }
    server.abort();
    upstream_handle.abort();
}
