use super::*;
use crate::channel_probe::quiz::BANK;
use crate::tests::usage::sample_local_openai_candidate_row;
use aether_data::repository::{
    candidate_selection::InMemoryMinimalCandidateSelectionReadRepository,
    channel_probe::{
        ChannelProbeRunRepository, ChannelProbeTargetPatch, ChannelProbeTargetReadRepository,
        ChannelProbeTargetWriteRepository, InMemoryChannelProbeRepository,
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

#[test]
fn followed_deep_schedules_reject_conflicts_over_http() {
    std::thread::Builder::new()
        .stack_size(24 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(followed_deep_schedules_reject_conflicts())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn followed_deep_schedules_reject_conflicts() {
    use crate::tests::usage::sample_local_openai_candidate_row;
    use aether_data::repository::candidate_selection::InMemoryMinimalCandidateSelectionReadRepository;

    const DEVICE: &str = "device-followed-schedules";
    let hits = Arc::new(AtomicUsize::new(0));
    let upstream_hits = hits.clone();
    let (upstream, upstream_handle) = start_server(Router::new().fallback(move || {
        let hits = upstream_hits.clone();
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            StatusCode::SERVICE_UNAVAILABLE
        }
    }))
    .await;
    let row = sample_local_openai_candidate_row();
    let provider = &row.provider_id;
    let catalog = InMemoryProviderCatalogReadRepository::seed(
        vec![sample_provider(provider, "Followed schedule fixture", 1)],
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
    let probes = Arc::new(InMemoryChannelProbeRepository::default());
    let data = GatewayDataState::with_provider_catalog_and_minimal_candidate_selection_for_tests(
        Arc::new(catalog),
        Arc::new(InMemoryMinimalCandidateSelectionReadRepository::seed(vec![
            row.clone(),
        ])),
    )
    .with_encryption_key_for_tests(DEVELOPMENT_ENCRYPTION_KEY)
    .with_channel_probe_targets_for_tests(probes.clone());
    let state = AppState::new().unwrap().with_data_state_for_tests(data);
    let token = issue_test_admin_access_token(&state, DEVICE).await;
    let (url, server) = start_server(build_router_with_state(state)).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |method, path: String| {
        client
            .request(method, path)
            .bearer_auth(&token)
            .header("x-client-device-id", DEVICE)
    };
    let enrollment = json!({"channel_id":provider,"endpoint_id":row.endpoint_id,"key_id":row.key_id,"models":[row.model_provider_model_name]});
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
    let targets = probes.list_channel_probe_targets(None).await.unwrap();
    let channel_target = targets
        .iter()
        .find(|target| target.kind == "channel")
        .unwrap();
    let model_target = targets
        .iter()
        .find(|target| target.kind == "model")
        .unwrap();
    let channel_schedule =
        json!({"freq":"day","interval_n":1,"at_time":"09:15","week_days":"2","offset_minutes":5});
    let model_schedule = json!({"freq":"week","interval_n":1,"at_time":"20:45","week_days":"1,3","offset_minutes":10});
    probes
        .patch_channel_probe_target(
            &channel_target.id,
            ChannelProbeTargetPatch {
                freq: Some("day".into()),
                interval_n: Some(1),
                at_time: Some("09:15".into()),
                week_days: Some("2".into()),
                offset_minutes: Some(5),
                now_unix_secs: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
    probes
        .patch_channel_probe_target(
            &model_target.id,
            ChannelProbeTargetPatch {
                freq: Some("week".into()),
                interval_n: Some(1),
                at_time: Some("20:45".into()),
                week_days: Some("1,3".into()),
                offset_minutes: Some(10),
                now_unix_secs: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();

    for kind in ["quiz", "pelican"] {
        let base = format!(
            "{url}/api/admin/channel-probe/targets/{}/{kind}",
            model_target.id
        );
        let read_config = || {
            let send = request(reqwest::Method::GET, base.clone()).send();
            async move {
                send.await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap()["config"]
                    .clone()
            }
        };
        // Normal UI payloads: deepConfigForRequest keeps the full independent
        // schedule, then omits hidden schedule fields after a followed switch.
        let independent = if kind == "quiz" {
            json!({"follow":"independent","tier":"quick","threshold":80,"ids":null,"freq":"day","at_time":"18:00","week_days":"1","interval_n":1,"offset_minutes":0})
        } else {
            json!({"source":"independent","freq":"day","at_time":"18:00","week_days":"1","interval_n":1,"offset_minutes":0})
        };
        let independent_quote: Value = request(reqwest::Method::POST, format!("{base}/quote"))
            .json(&json!({"config":independent,"intent":"save"}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(independent_quote["schedule_source"], "independent");
        let independent_save_body = if kind == "quiz" {
            json!({"config":independent_quote["config"],"fingerprint":independent_quote["fingerprint"]})
        } else {
            json!({"config":independent_quote["config"],"quote":independent_quote})
        };
        request(reqwest::Method::PUT, base.clone())
            .json(&independent_save_body)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        // Exercise independent -> channel -> model using the same serialized
        // request bodies as the settings components and route editor.
        for source in ["channel", "model"] {
            let schedule = if source == "channel" {
                &channel_schedule
            } else {
                &model_schedule
            };
            let omitted = if kind == "quiz" {
                json!({"follow":source,"tier":"quick","threshold":80,"ids":null})
            } else {
                json!({"source":source})
            };
            let omitted_quote: Value = request(reqwest::Method::POST, format!("{base}/quote"))
                .json(&json!({"config":omitted,"intent":"save"}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(omitted_quote["schedule_source"], source);
            assert_eq!(omitted_quote["effective_schedule"], *schedule);
            for field in [
                "freq",
                "at_time",
                "week_days",
                "interval_n",
                "offset_minutes",
            ] {
                assert_eq!(omitted_quote["config"][field], schedule[field]);
            }
            let omitted_save_config = if kind == "quiz" {
                json!({"follow":source,"tier":"quick","threshold":80,"ids":null})
            } else {
                json!({"source":source})
            };
            let omitted_save_body = if kind == "quiz" {
                json!({"config":omitted_save_config,"fingerprint":omitted_quote["fingerprint"]})
            } else {
                let mut save_quote = omitted_quote.clone();
                save_quote["config"] = omitted_save_config;
                let config = save_quote["config"].clone();
                json!({"config":config,"quote":save_quote})
            };
            let omitted_saved: Value = request(reqwest::Method::PUT, base.clone())
                .json(&omitted_save_body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(omitted_saved["schedule_source"], source);
            assert_eq!(omitted_saved["effective_schedule"], *schedule);

            let matching = if kind == "quiz" {
                json!({"follow":source,"tier":"quick","threshold":80,"ids":null,"freq":schedule["freq"],"at_time":schedule["at_time"],"week_days":schedule["week_days"],"interval_n":schedule["interval_n"],"offset_minutes":schedule["offset_minutes"]})
            } else {
                json!({"source":source,"freq":schedule["freq"],"at_time":schedule["at_time"],"week_days":schedule["week_days"],"interval_n":schedule["interval_n"],"offset_minutes":schedule["offset_minutes"]})
            };
            let quote: Value = request(reqwest::Method::POST, format!("{base}/quote"))
                .json(&json!({"config":matching,"intent":"save"}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(quote["schedule_source"], source);
            assert_eq!(quote["effective_schedule"], *schedule);
            let save_body = if kind == "quiz" {
                json!({"config":quote["config"],"fingerprint":quote["fingerprint"]})
            } else {
                json!({"config":quote["config"],"quote":quote})
            };
            let saved: Value = request(reqwest::Method::PUT, base.clone())
                .json(&save_body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(saved["ok"], true);
            assert_eq!(saved["schedule_source"], source);
            assert_eq!(saved["effective_schedule"], *schedule);
            let before = read_config().await;
            for field in [
                "freq",
                "at_time",
                "week_days",
                "interval_n",
                "offset_minutes",
            ] {
                assert_eq!(before[field], schedule[field]);
            }

            let mut mismatched = matching.clone();
            mismatched["freq"] = if schedule["freq"] == "day" {
                "hour".into()
            } else {
                "day".into()
            };
            let rejected_quote = request(reqwest::Method::POST, format!("{base}/quote"))
                .json(&json!({"config":mismatched,"intent":"save"}))
                .send()
                .await
                .unwrap();
            assert_eq!(rejected_quote.status(), StatusCode::BAD_REQUEST);
            assert!(rejected_quote
                .text()
                .await
                .unwrap()
                .contains("必须与有效排程一致"));
            let rejected_save = if kind == "quiz" {
                json!({"config":mismatched,"fingerprint":"must-not-be-used"})
            } else {
                json!({"config":mismatched,"quote":{"fingerprint":"must-not-be-used"}})
            };
            let rejected_save = request(reqwest::Method::PUT, base.clone())
                .json(&rejected_save)
                .send()
                .await
                .unwrap();
            assert_eq!(rejected_save.status(), StatusCode::BAD_REQUEST);
            assert!(rejected_save
                .text()
                .await
                .unwrap()
                .contains("必须与有效排程一致"));
            assert_eq!(read_config().await, before);
        }
    }
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    server.abort();
    upstream_handle.abort();
}
