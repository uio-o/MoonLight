//! Route classification for the channel health probes.
//!
//! Kept in its own family file rather than folded into the observability
//! families: the probe surface has its own permission signature, and burying six
//! more `else if` arms in an already 767-line chain makes the whole thing harder
//! to read for no benefit.

use axum::http;

use super::{classified, ClassifiedRoute};

/// Segments under `/api/admin/channel-probe/`.
const CHANNEL_PROBE_PREFIX: &str = "/api/admin/channel-probe";

/// Segment-aware, not a bare string prefix.
///
/// `/api/admin/channel-probes/overview` shares the first 24 characters with
/// this family and would sail straight through a `starts_with` check — and
/// since this classifier is the last resort for every admin path the earlier
/// families did not claim, it would then answer `overview` for a route that
/// belongs to somebody else.
fn claims_path(normalized_path: &str) -> bool {
    normalized_path == CHANNEL_PROBE_PREFIX
        || normalized_path
            .strip_prefix(CHANNEL_PROBE_PREFIX)
            .is_some_and(|rest| rest.starts_with('/'))
}

pub(super) fn classify_admin_channel_probe_family_route(
    method: &http::Method,
    normalized_path: &str,
    normalized_path_no_trailing: &str,
) -> Option<ClassifiedRoute> {
    if !claims_path(normalized_path) {
        return None;
    }
    // `/api/admin/channel-probe/targets/<id>` is 5 segments; `.../<id>/run` is 6.
    let segments = normalized_path_no_trailing
        .trim_start_matches('/')
        .split('/')
        .filter(|segment| !segment.is_empty())
        .count();

    // 4 = `api`, `admin`, `channel-probe`, and the leaf. The count is over the
    // whole path, not just the family tail — an earlier draft counted only the
    // tail and matched nothing.
    if let Some((id, action)) = normalized_path_no_trailing
        .strip_prefix("/api/admin/channel-probe/runs/")
        .and_then(|tail| tail.split_once('/'))
        .filter(|(id, _)| !id.is_empty())
    {
        let kind = match (method, action) {
            (&http::Method::GET, "artwork") => Some("pelican_artwork"),
            (&http::Method::POST, "rescore") => Some("pelican_rescore"),
            _ => None,
        };
        if let Some(kind) = kind {
            return Some(classified(
                "admin_proxy",
                "channel_probe",
                kind,
                "admin:channel_probe",
                false,
            ));
        }
    }
    if method == http::Method::GET && segments == 4 {
        let tail = tail_segment(normalized_path_no_trailing);
        return Some(match tail {
            "traffic-health" => classified("admin_proxy", "channel_probe", "traffic_health", "admin:channel_probe", false),
            "candidates" => classified(
                "admin_proxy",
                "channel_probe",
                "candidates",
                "admin:channel_probe",
                false,
            ),
            "overview" => classified(
                "admin_proxy",
                "channel_probe",
                "overview",
                "admin:channel_probe",
                false,
            ),
            "targets" => classified(
                "admin_proxy",
                "channel_probe",
                "list_targets",
                "admin:channel_probe",
                false,
            ),
            "runs" => classified(
                "admin_proxy",
                "channel_probe",
                "list_runs",
                "admin:channel_probe",
                false,
            ),
            _ => return None,
        });
    }

    if let Some(tail) =
        normalized_path_no_trailing.strip_prefix("/api/admin/channel-probe/targets/")
    {
        let parts: Vec<_> = tail.split('/').collect();
        let kind = match parts.as_slice() {
            [id, "quiz"] if !id.is_empty() && method == http::Method::GET => Some("quiz_state"),
            [id, "quiz"] if !id.is_empty() && method == http::Method::PUT => Some("quiz_save"),
            [id, "quiz", "quote"] if !id.is_empty() && method == http::Method::POST => Some("quiz_quote"),
            [id, "quiz", "run"] if !id.is_empty() && method == http::Method::POST => Some("quiz_run"),
            [id, "pelican"] if !id.is_empty() && method == http::Method::GET => {
                Some("pelican_state")
            }
            [id, "pelican"] if !id.is_empty() && method == http::Method::PUT => {
                Some("pelican_save")
            }
            [id, "pelican", "quote"] if !id.is_empty() && method == http::Method::POST => {
                Some("pelican_quote")
            }
            [id, "pelican", "run"] if !id.is_empty() && method == http::Method::POST => {
                Some("pelican_run")
            }
            _ => None,
        };
        if let Some(kind) = kind {
            return Some(classified(
                "admin_proxy",
                "channel_probe",
                kind,
                "admin:channel_probe",
                false,
            ));
        }
    }

    if method == http::Method::POST
        && normalized_path_no_trailing == "/api/admin/channel-probe/enroll"
    {
        return Some(classified(
            "admin_proxy",
            "channel_probe",
            "enroll",
            "admin:channel_probe",
            false,
        ));
    }
    if segments == 5 && tail_segment(normalized_path_no_trailing) != "targets" {
        let kind = if method == http::Method::GET {
            "target_detail"
        } else if matches!(*method, http::Method::PATCH | http::Method::PUT) {
            "patch_target"
        } else {
            return None;
        };
        return Some(classified(
            "admin_proxy",
            "channel_probe",
            kind,
            "admin:channel_probe",
            false,
        ));
    }

    if method == http::Method::POST
        && segments == 6
        && tail_segment(normalized_path_no_trailing) == "run"
    {
        return Some(classified(
            "admin_proxy",
            "channel_probe",
            "run_target",
            "admin:channel_probe",
            false,
        ));
    }

    None
}

fn tail_segment(path: &str) -> &str {
    path.rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify(method: http::Method, path: &str) -> Option<ClassifiedRoute> {
        let no_trailing = path.trim_end_matches('/');
        let no_trailing = if no_trailing.is_empty() {
            "/"
        } else {
            no_trailing
        };
        classify_admin_channel_probe_family_route(&method, path, no_trailing)
    }

    fn kind_of(method: http::Method, path: &str) -> Option<String> {
        classify(method, path).map(|route| route.route_kind.to_string())
    }

    #[test]
    fn every_documented_route_classifies() {
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/candidates").as_deref(),
            Some("candidates")
        );
        assert_eq!(
            kind_of(http::Method::POST, "/api/admin/channel-probe/enroll").as_deref(),
            Some("enroll")
        );
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/overview"),
            Some("overview".to_string())
        );
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/targets"),
            Some("list_targets".to_string())
        );
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/runs"),
            Some("list_runs".to_string())
        );
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/targets/abc"),
            Some("target_detail".to_string())
        );
        assert_eq!(
            kind_of(http::Method::PATCH, "/api/admin/channel-probe/targets/abc"),
            Some("patch_target".to_string())
        );
        assert_eq!(
            kind_of(
                http::Method::POST,
                "/api/admin/channel-probe/targets/abc/run"
            ),
            Some("run_target".to_string())
        );
    }

    #[test]
    fn trailing_slashes_do_not_change_the_classification() {
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/overview/"),
            Some("overview".to_string())
        );
        assert_eq!(
            kind_of(http::Method::GET, "/api/admin/channel-probe/targets/"),
            Some("list_targets".to_string())
        );
        assert_eq!(
            kind_of(
                http::Method::POST,
                "/api/admin/channel-probe/targets/abc/run/"
            ),
            Some("run_target".to_string())
        );
    }

    #[test]
    fn other_prefixes_are_left_to_their_own_families() {
        // `channel-probes` is the dangerous one: it shares this family's first
        // 24 characters, and this classifier is the last resort for every admin
        // path the earlier families did not claim, so a bare string prefix
        // would answer for it.
        for path in [
            "/api/admin/pool/overview",
            "/api/admin/channel-probe",
            "/api/admin/channel-probes/overview",
            "/api/admin/channel-probes/targets/abc",
            "/api/admin/channel-probe/targets/abc/extra",
            "/api/public/v1/models",
        ] {
            assert!(
                classify(http::Method::GET, path).is_none(),
                "{path} should not be claimed by this family"
            );
        }
    }

    #[test]
    fn a_write_to_a_read_only_route_does_not_classify() {
        assert!(classify(http::Method::POST, "/api/admin/channel-probe/overview").is_none());
        assert!(classify(http::Method::DELETE, "/api/admin/channel-probe/targets/abc").is_none());
        assert!(classify(
            http::Method::GET,
            "/api/admin/channel-probe/targets/abc/run"
        )
        .is_none());
    }
}
