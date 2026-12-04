use aether_data_contracts::repository::candidates::{
    RequestCandidateStatus, UpsertRequestCandidateRecord,
};
use aether_data_postgres::SqlxRequestCandidateReadRepository;
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

const FROM_MS: i64 = 1_000_000;
const TO_MS: i64 = 2_000_000;

#[derive(Clone, Copy, Debug)]
struct Route<'a> {
    provider: &'a str,
    endpoint: &'a str,
    key: &'a str,
}

struct CandidateInput<'a> {
    request_id: &'a str,
    candidate_index: u32,
    retry_index: u32,
    route: Route<'a>,
    status: RequestCandidateStatus,
    status_code: Option<u16>,
    error_type: Option<&'a str>,
    extra_data: Option<Value>,
    created_at_unix_ms: u64,
}

async fn create_temporary_tables(pool: &PgPool) {
    for statement in [
        r#"
CREATE TEMP TABLE providers (
  id text PRIMARY KEY,
  name text NOT NULL
)
"#,
        r#"
CREATE TEMP TABLE provider_endpoints (
  id text PRIMARY KEY,
  provider_id text NOT NULL,
  api_format text NOT NULL,
  enabled boolean NOT NULL,
  is_active boolean NOT NULL
)
"#,
        r#"
CREATE TEMP TABLE usage_attribution_snapshots (
  request_id text,
  record_kind text
)
"#,
        r#"
CREATE TEMP TABLE usage (
  id text,
  request_id text,
  target_model text,
  model text,
  provider_id text,
  provider_endpoint_id text,
  provider_api_key_id text,
  status text,
  status_code integer,
  failure_origin text,
  failure_stage text,
  failure_reason text,
  is_stream boolean,
  first_byte_time_ms bigint,
  request_metadata jsonb,
  created_at timestamptz
)
"#,
        r#"
CREATE TEMP TABLE request_candidates (
  id text,
  request_id text NOT NULL,
  user_id text,
  api_key_id text,
  username text,
  api_key_name text,
  candidate_index integer NOT NULL,
  retry_index integer NOT NULL,
  provider_id text,
  endpoint_id text,
  key_id text,
  status text NOT NULL,
  skip_reason text,
  is_cached boolean,
  status_code integer,
  error_type text,
  error_message text,
  latency_ms integer,
  concurrent_requests integer,
  extra_data json,
  required_capabilities jsonb,
  created_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (request_id, candidate_index, retry_index)
)
"#,
        r#"
CREATE TEMP TABLE channel_probe_targets (
  kind text,
  channel_id text,
  endpoint_id text,
  key_id text,
  model_name text,
  archived boolean
)
"#,
        r#"
CREATE TEMP TABLE channel_probe_runs (
  kind text,
  status text,
  created_at_unix_secs bigint
)
"#,
    ] {
        sqlx::query(statement)
            .execute(pool)
            .await
            .expect("temporary traffic health table should be created");
    }
}

async fn reset_tables(pool: &PgPool) {
    sqlx::query(
        "TRUNCATE request_candidates, usage, usage_attribution_snapshots, \
         channel_probe_targets, channel_probe_runs, provider_endpoints, providers",
    )
    .execute(pool)
    .await
    .expect("temporary traffic health tables should be reset");
}

async fn insert_route(pool: &PgPool, route: Route<'_>, provider_name: &str) {
    sqlx::query("INSERT INTO providers (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING")
        .bind(route.provider)
        .bind(provider_name)
        .execute(pool)
        .await
        .expect("provider should be inserted");
    sqlx::query(
        "INSERT INTO provider_endpoints (id, provider_id, api_format, enabled, is_active) \
         VALUES ($1, $2, 'openai:chat', true, true) ON CONFLICT (id) DO NOTHING",
    )
    .bind(route.endpoint)
    .bind(route.provider)
    .execute(pool)
    .await
    .expect("provider endpoint should be inserted");
}

async fn insert_usage(
    pool: &PgPool,
    request_id: &str,
    created_at_unix_ms: i64,
    route: Route<'_>,
    target_model: &str,
) {
    sqlx::query(
        r#"
INSERT INTO usage (
  id, request_id, target_model, model, provider_id, provider_endpoint_id,
  provider_api_key_id, status, status_code, failure_origin, failure_stage,
  failure_reason, is_stream, first_byte_time_ms, request_metadata, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, 'completed', 200, NULL, NULL, NULL,
  false, NULL, '{}'::jsonb, TO_TIMESTAMP($8 / 1000.0)
)
"#,
    )
    .bind(format!("usage-{request_id}"))
    .bind(request_id)
    .bind(target_model)
    .bind(format!("requested-{request_id}"))
    .bind(route.provider)
    .bind(route.endpoint)
    .bind(route.key)
    .bind(created_at_unix_ms)
    .execute(pool)
    .await
    .expect("usage row should be inserted");
}

async fn upsert_candidate(
    repository: &SqlxRequestCandidateReadRepository,
    input: CandidateInput<'_>,
) {
    let finished_at_unix_ms = matches!(
        input.status,
        RequestCandidateStatus::Success
            | RequestCandidateStatus::Failed
            | RequestCandidateStatus::Cancelled
    )
    .then_some(input.created_at_unix_ms.saturating_add(1));
    repository
        .upsert(UpsertRequestCandidateRecord {
            id: format!(
                "{request_id}-{candidate_index}-{retry_index}",
                request_id = input.request_id,
                candidate_index = input.candidate_index,
                retry_index = input.retry_index
            ),
            request_id: input.request_id.to_string(),
            user_id: Some("user-1".to_string()),
            api_key_id: Some("api-key-1".to_string()),
            username: None,
            api_key_name: None,
            candidate_index: input.candidate_index,
            retry_index: input.retry_index,
            provider_id: Some(input.route.provider.to_string()),
            endpoint_id: Some(input.route.endpoint.to_string()),
            key_id: Some(input.route.key.to_string()),
            status: input.status,
            skip_reason: None,
            is_cached: Some(false),
            status_code: input.status_code,
            error_type: input.error_type.map(str::to_string),
            error_message: None,
            latency_ms: None,
            concurrent_requests: None,
            extra_data: input.extra_data,
            required_capabilities: None,
            created_at_unix_ms: Some(input.created_at_unix_ms),
            started_at_unix_ms: Some(input.created_at_unix_ms),
            finished_at_unix_ms,
        })
        .await
        .expect("request candidate should be persisted");
}

async fn traffic_health(pool: &PgPool) -> Value {
    sqlx::query_scalar(include_str!("../src/traffic_health.sql"))
        .bind(FROM_MS)
        .bind(TO_MS)
        .fetch_one(pool)
        .await
        .expect("traffic_health.sql should execute")
}

fn route_for<'a>(health: &'a Value, route: Route<'_>, model_name: Option<&str>) -> &'a Value {
    health["routes"]
        .as_array()
        .expect("routes should be an array")
        .iter()
        .find(|candidate| {
            candidate["provider_id"].as_str() == Some(route.provider)
                && candidate["endpoint_id"].as_str() == Some(route.endpoint)
                && candidate["key_id"].as_str() == Some(route.key)
                && candidate["model_name"].as_str() == model_name
        })
        .unwrap_or_else(|| {
            panic!(
                "missing route for provider={} endpoint={} key={} model={model_name:?}: {health}",
                route.provider, route.endpoint, route.key
            )
        })
}

async fn insert_probe_boundaries(pool: &PgPool) {
    for (status, created_at_unix_secs) in [
        ("skip", 999),
        ("ok", 1_000),
        ("bad", 2_000),
        ("warn", 2_001),
    ] {
        sqlx::query(
            "INSERT INTO channel_probe_runs (kind, status, created_at_unix_secs) \
             VALUES ('channel', $1, $2)",
        )
        .bind(status)
        .bind(created_at_unix_secs)
        .execute(pool)
        .await
        .expect("probe run should be inserted");
    }
}

#[tokio::test]
#[ignore = "requires isolated AETHER_TEST_DATABASE_URL; uses connection-local temporary tables"]
async fn live_postgres_traffic_health_attributes_attempt_models_from_candidate_evidence() {
    let database_url = std::env::var("AETHER_TEST_DATABASE_URL").expect("isolated test database");
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("isolated PostgreSQL should connect");
    create_temporary_tables(&pool).await;
    let repository = SqlxRequestCandidateReadRepository::new(pool.clone());

    let route_a = Route {
        provider: "provider-a",
        endpoint: "endpoint-a",
        key: "key-a",
    };
    let route_b = Route {
        provider: "provider-b",
        endpoint: "endpoint-b",
        key: "key-b",
    };

    reset_tables(&pool).await;
    insert_route(&pool, route_a, "Provider A").await;
    insert_route(&pool, route_b, "Provider B").await;
    insert_usage(&pool, "failover", 1_500_000, route_b, "final-client-model").await;
    upsert_candidate(
        &repository,
        CandidateInput {
            request_id: "failover",
            candidate_index: 0,
            retry_index: 0,
            route: route_a,
            status: RequestCandidateStatus::Pending,
            status_code: None,
            error_type: None,
            extra_data: Some(json!({ "mapped_model": "model-a" })),
            created_at_unix_ms: 1_500_000,
        },
    )
    .await;
    upsert_candidate(
        &repository,
        CandidateInput {
            request_id: "failover",
            candidate_index: 0,
            retry_index: 0,
            route: route_a,
            status: RequestCandidateStatus::Pending,
            status_code: None,
            error_type: None,
            extra_data: Some(json!({ "image_progress": { "percent": 50 } })),
            created_at_unix_ms: 1_500_001,
        },
    )
    .await;
    upsert_candidate(
        &repository,
        CandidateInput {
            request_id: "failover",
            candidate_index: 0,
            retry_index: 0,
            route: route_a,
            status: RequestCandidateStatus::Failed,
            status_code: Some(502),
            error_type: Some("upstream5xx"),
            extra_data: None,
            created_at_unix_ms: 1_500_002,
        },
    )
    .await;
    upsert_candidate(
        &repository,
        CandidateInput {
            request_id: "failover",
            candidate_index: 1,
            retry_index: 0,
            route: route_b,
            status: RequestCandidateStatus::Pending,
            status_code: None,
            error_type: None,
            extra_data: Some(json!({ "mapped_model": "model-b" })),
            created_at_unix_ms: 1_500_003,
        },
    )
    .await;
    upsert_candidate(
        &repository,
        CandidateInput {
            request_id: "failover",
            candidate_index: 1,
            retry_index: 0,
            route: route_b,
            status: RequestCandidateStatus::Success,
            status_code: Some(200),
            error_type: None,
            extra_data: None,
            created_at_unix_ms: 1_500_004,
        },
    )
    .await;

    let health = traffic_health(&pool).await;
    assert_eq!(health["requests"]["total"], json!(1));
    assert_eq!(health["requests"]["success"], json!(1));
    assert_eq!(health["attempts"]["total"], json!(2));
    assert_eq!(health["attempts"]["success"], json!(1));
    assert_eq!(health["attempts"]["other_failure"], json!(1));
    assert_eq!(health["attempts"]["same_channel_retries"], json!(0));
    assert_eq!(health["attempts"]["channel_switches"], json!(1));
    assert_eq!(health["routes"].as_array().expect("routes").len(), 2);
    let failed_a = route_for(&health, route_a, Some("model-a"));
    assert_eq!(failed_a["total"], json!(1));
    assert_eq!(failed_a["success"], json!(0));
    assert_eq!(failed_a["failed"], json!(1));
    let succeeded_b = route_for(&health, route_b, Some("model-b"));
    assert_eq!(succeeded_b["total"], json!(1));
    assert_eq!(succeeded_b["success"], json!(1));
    assert_eq!(succeeded_b["failed"], json!(0));
    assert!(health["routes"]
        .as_array()
        .expect("routes")
        .iter()
        .all(|route| route["model_name"] != json!("final-client-model")));

    reset_tables(&pool).await;
    let retry_route = Route {
        provider: "provider-retry",
        endpoint: "endpoint-retry",
        key: "key-retry",
    };
    insert_route(&pool, retry_route, "Retry Provider").await;
    insert_usage(
        &pool,
        "retry",
        1_500_000,
        retry_route,
        "final-request-model",
    )
    .await;
    for (retry_index, model_name, status, status_code, error_type) in [
        (
            0,
            "retry-model-a",
            RequestCandidateStatus::Failed,
            Some(502),
            Some("upstream5xx"),
        ),
        (
            1,
            "retry-model-b",
            RequestCandidateStatus::Success,
            Some(200),
            None,
        ),
    ] {
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id: "retry",
                candidate_index: 0,
                retry_index,
                route: retry_route,
                status: RequestCandidateStatus::Pending,
                status_code: None,
                error_type: None,
                extra_data: Some(json!({ "mapped_model": model_name })),
                created_at_unix_ms: 1_500_000 + u64::from(retry_index) * 10,
            },
        )
        .await;
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id: "retry",
                candidate_index: 0,
                retry_index,
                route: retry_route,
                status,
                status_code,
                error_type,
                extra_data: None,
                created_at_unix_ms: 1_500_001 + u64::from(retry_index) * 10,
            },
        )
        .await;
    }

    let health = traffic_health(&pool).await;
    assert_eq!(health["attempts"]["total"], json!(2));
    assert_eq!(health["attempts"]["success"], json!(1));
    assert_eq!(health["attempts"]["other_failure"], json!(1));
    assert_eq!(health["attempts"]["same_channel_retries"], json!(1));
    assert_eq!(health["attempts"]["channel_switches"], json!(0));
    assert_eq!(
        route_for(&health, retry_route, Some("retry-model-a"))["total"],
        json!(1)
    );
    assert_eq!(
        route_for(&health, retry_route, Some("retry-model-b"))["total"],
        json!(1)
    );

    reset_tables(&pool).await;
    let unknown_route = Route {
        provider: "provider-unknown",
        endpoint: "endpoint-unknown",
        key: "key-unknown",
    };
    insert_route(&pool, unknown_route, "Unknown Provider").await;
    insert_usage(
        &pool,
        "unknown",
        1_500_000,
        unknown_route,
        "must-not-backfill",
    )
    .await;
    for (candidate_index, extra_data, status, status_code, error_type) in [
        (
            0,
            None,
            RequestCandidateStatus::Failed,
            Some(500),
            Some("upstream5xx"),
        ),
        (
            1,
            Some(json!({ "mapped_model": "   " })),
            RequestCandidateStatus::Success,
            Some(200),
            None,
        ),
    ] {
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id: "unknown",
                candidate_index,
                retry_index: 0,
                route: unknown_route,
                status: RequestCandidateStatus::Pending,
                status_code: None,
                error_type: None,
                extra_data,
                created_at_unix_ms: 1_500_000 + u64::from(candidate_index) * 10,
            },
        )
        .await;
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id: "unknown",
                candidate_index,
                retry_index: 0,
                route: unknown_route,
                status,
                status_code,
                error_type,
                extra_data: None,
                created_at_unix_ms: 1_500_001 + u64::from(candidate_index) * 10,
            },
        )
        .await;
    }

    let health = traffic_health(&pool).await;
    assert_eq!(health["routes"].as_array().expect("routes").len(), 1);
    let unknown = route_for(&health, unknown_route, None);
    assert_eq!(unknown["total"], json!(2));
    assert_eq!(unknown["success"], json!(1));
    assert_eq!(unknown["failed"], json!(1));
    assert!(health["routes"]
        .as_array()
        .expect("routes")
        .iter()
        .all(|route| route["model_name"] != json!("must-not-backfill")));

    reset_tables(&pool).await;
    let boundary_route = Route {
        provider: "provider-boundary",
        endpoint: "endpoint-boundary",
        key: "key-boundary",
    };
    insert_route(&pool, boundary_route, "Boundary Provider").await;
    insert_probe_boundaries(&pool).await;
    for (request_id, candidate_time, model_name) in [
        ("candidate-before", FROM_MS - 1, "candidate-before"),
        ("candidate-lo", FROM_MS, "candidate-at-lo"),
        ("candidate-hi", TO_MS, "candidate-at-hi"),
        ("candidate-after", TO_MS + 1, "candidate-after"),
    ] {
        insert_usage(&pool, request_id, 1_500_000, boundary_route, "final-model").await;
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id,
                candidate_index: 0,
                retry_index: 0,
                route: boundary_route,
                status: RequestCandidateStatus::Success,
                status_code: Some(200),
                error_type: None,
                extra_data: Some(json!({ "mapped_model": model_name })),
                created_at_unix_ms: candidate_time as u64,
            },
        )
        .await;
    }

    let health = traffic_health(&pool).await;
    assert_eq!(health["requests"]["total"], json!(4));
    assert_eq!(health["attempts"]["total"], json!(1));
    assert_eq!(health["routes"].as_array().expect("routes").len(), 1);
    assert_eq!(
        route_for(&health, boundary_route, Some("candidate-at-lo"))["total"],
        json!(1)
    );
    assert_eq!(health["probes"]["total"], json!(1));
    assert_eq!(health["probes"]["ok"], json!(1));

    reset_tables(&pool).await;
    insert_route(&pool, boundary_route, "Boundary Provider").await;
    insert_probe_boundaries(&pool).await;
    for (request_id, usage_time, model_name) in [
        ("usage-before", FROM_MS - 1, "usage-before"),
        ("usage-lo", FROM_MS, "usage-at-lo"),
        ("usage-hi", TO_MS, "usage-at-hi"),
        ("usage-after", TO_MS + 1, "usage-after"),
    ] {
        insert_usage(&pool, request_id, usage_time, boundary_route, "final-model").await;
        upsert_candidate(
            &repository,
            CandidateInput {
                request_id,
                candidate_index: 0,
                retry_index: 0,
                route: boundary_route,
                status: RequestCandidateStatus::Success,
                status_code: Some(200),
                error_type: None,
                extra_data: Some(json!({ "mapped_model": model_name })),
                created_at_unix_ms: 1_500_000,
            },
        )
        .await;
    }

    let health = traffic_health(&pool).await;
    assert_eq!(health["requests"]["total"], json!(1));
    assert_eq!(health["requests"]["success"], json!(1));
    assert_eq!(health["attempts"]["total"], json!(4));
    assert_eq!(health["routes"].as_array().expect("routes").len(), 4);
    assert_eq!(health["unknown_source"], json!(0));
    assert_eq!(health["probes"]["total"], json!(1));
    assert_eq!(health["probes"]["ok"], json!(1));

    pool.close().await;
}
