WITH bounds AS (
    SELECT to_timestamp($1::bigint / 1000.0) AS lo, to_timestamp($2::bigint / 1000.0) AS hi
), requests AS (
    SELECT DISTINCT ON (u.request_id) u.request_id, u.status, u.status_code, u.failure_origin, u.failure_stage, u.failure_reason,
        last_failure.upstream_code AS last_upstream_code
    FROM usage u CROSS JOIN bounds
    LEFT JOIN usage_attribution_snapshots attribution ON attribution.request_id = u.request_id
    LEFT JOIN LATERAL (
        SELECT c.extra_data #>> '{upstream_response,status_code}' AS upstream_code
        FROM request_candidates c
        WHERE u.failure_reason = 'candidates_exhausted' AND c.request_id = u.request_id AND c.status IN ('failed','cancelled')
        ORDER BY c.candidate_index DESC,c.retry_index DESC LIMIT 1
    ) last_failure ON true
    WHERE u.created_at >= lo AND u.created_at < hi AND attribution.record_kind IS DISTINCT FROM 'session' AND u.request_id IS NOT NULL
    ORDER BY u.request_id, (u.status IN ('completed','failed','cancelled')) DESC NULLS LAST, u.created_at DESC, u.id DESC
), scoped_candidates AS (
    SELECT c.* FROM request_candidates c, bounds WHERE c.created_at >= lo AND c.created_at < hi
),
-- BEGIN shared candidate dispatch evidence
candidates AS (
    SELECT c.*, extra_data #>> '{upstream_response,status_code}' AS upstream_code,
        lower(error_type) IN ('connect_timeout','connecttimeout','first_byte_timeout','firstbytetimeout','read_timeout','readtimeout','upstream_total_timeout','image_sync_total_timeout') AS timed_out
    FROM scoped_candidates c
    WHERE c.status IN ('pending','streaming','success','failed','cancelled')
      AND c.error_type IS DISTINCT FROM 'gateway_admission_timeout' AND c.error_type IS DISTINCT FROM 'plan_usage_limit_exceeded'
), evidence AS (
    SELECT c.*, (upstream_code IS NOT NULL OR timed_out OR status IN ('streaming','success') OR
        (started_at IS NOT NULL AND (status,lower(error_type)) IN
            (('failed','protocol_error'),('failed','protocolerror'),('cancelled','downstream_disconnect')) AND EXISTS (
            SELECT FROM usage u WHERE u.request_id=c.request_id AND u.is_stream
              AND u.provider_id=c.provider_id AND u.provider_endpoint_id=c.endpoint_id AND u.provider_api_key_id=c.key_id
              AND (u.failure_stage,u.failure_reason) IN (('stream_read','protocol_error'),('delivery','downstream_disconnect'))
              AND u.failure_reason=CASE lower(c.error_type) WHEN 'protocolerror' THEN 'protocol_error' ELSE lower(c.error_type) END
              AND (u.first_byte_time_ms IS NOT NULL OR u.request_metadata->>'provider_response_body_base64_bytes' ~ '^[1-9][0-9]*$')
              AND NOT EXISTS (SELECT FROM request_candidates later WHERE later.request_id=c.request_id
                  AND (later.candidate_index,later.retry_index) > (c.candidate_index,c.retry_index)
                  AND later.status IN ('failed','success','cancelled','streaming'))
        )) OR error_type IN
        ('retryable_upstream_status','upstream4xx','upstream5xx','stream_missing_terminal_event','stream_terminal_error','upstream_response_decode_failed','upstream_response_too_large')) IS TRUE AS dispatched
    FROM candidates c
)
-- END shared candidate dispatch evidence
, ordered_attempts AS (
    SELECT *, lag(provider_id) OVER (PARTITION BY request_id ORDER BY candidate_index,retry_index,id) AS previous_provider
    FROM evidence WHERE dispatched
), observations AS (
    SELECT 'requests' AS kind, CASE
        WHEN status = 'completed' THEN 'success'
        WHEN status IN ('pending','streaming') THEN 'in_progress'
        WHEN status NOT IN ('failed','cancelled') OR status IS NULL THEN 'unknown'
        WHEN (status_code = 429 OR failure_reason = 'upstream_429') AND failure_origin = 'upstream' THEN 'upstream_429'
        WHEN failure_reason = 'candidates_exhausted' AND last_upstream_code = '429' THEN 'upstream_429'
        WHEN status_code = 429 AND failure_stage = 'admission' AND failure_reason IN ('quota_exceeded','local_rate_limit') THEN 'local_limit'
        WHEN failure_reason IN ('connect_timeout','first_byte_timeout','read_timeout','planning_timeout','gateway_admission_timeout','upstream_timeout') THEN 'timeout'
        WHEN failure_reason = 'candidates_exhausted' AND last_upstream_code IS NULL THEN 'unknown'
        WHEN failure_origin IN ('gateway','client','transport','upstream') AND status_code IS DISTINCT FROM 429 THEN 'other_failure'
        ELSE 'unknown' END AS outcome FROM requests
    UNION ALL
    SELECT 'attempts', CASE
        WHEN status = 'success' THEN 'success'
        WHEN status IN ('pending','streaming') THEN 'in_progress'
        WHEN timed_out THEN 'timeout'
        WHEN upstream_code = '429' OR (status_code = 429 AND error_type IN ('retryable_upstream_status','upstream4xx','upstream_error')) THEN 'upstream_429'
        WHEN upstream_code IS NOT NULL OR error_type IS NOT NULL AND status_code IS DISTINCT FROM 429 THEN 'other_failure'
        ELSE 'unknown' END FROM evidence WHERE dispatched
    UNION ALL
    SELECT 'probes', CASE WHEN status IN ('ok','warn','bad','skip') THEN status ELSE 'unknown' END
    FROM channel_probe_runs
    WHERE created_at_unix_secs >= ceil($1::bigint / 1000.0) AND created_at_unix_secs < ceil($2::bigint / 1000.0)
      AND kind IN ('channel','model')
), counts AS (
    SELECT kind, outcome, count(*) AS n FROM observations GROUP BY kind, outcome
), summaries AS (
    SELECT kind, jsonb_object_agg(outcome, n) || jsonb_build_object('total',sum(n)) AS tally FROM counts GROUP BY kind
)
SELECT jsonb_build_object(
    'from_ms',$1::bigint,'to_ms',$2::bigint,
    'requests',coalesce((SELECT tally FROM summaries WHERE kind='requests'),'{"total":0}') ||
        (SELECT jsonb_build_object('failed',count(*) FILTER (WHERE status='failed'),
                                   'cancelled',count(*) FILTER (WHERE status='cancelled')) FROM requests),
    'attempts',coalesce((SELECT tally FROM summaries WHERE kind='attempts'),'{"total":0}') ||
        (SELECT jsonb_build_object('same_channel_retries',count(*) FILTER (WHERE provider_id = previous_provider),
                                   'channel_switches',count(*) FILTER (WHERE provider_id <> previous_provider)) FROM ordered_attempts),
    'requests_without_candidates',(SELECT count(*) FROM requests r WHERE status='completed' AND NOT EXISTS
        (SELECT FROM request_candidates c WHERE c.request_id=r.request_id)),
    'unconfirmed_candidates',(SELECT count(*) FROM evidence WHERE NOT dispatched),
    'probes',coalesce((SELECT tally FROM summaries WHERE kind='probes'),'{"total":0}'))
