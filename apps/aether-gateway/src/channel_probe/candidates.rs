//! Model probe choices derived from the local credential-free routing projection.

use std::collections::{BTreeMap, BTreeSet};

use aether_data_contracts::repository::candidate_selection::StoredMinimalCandidateSelectionRow;
use serde::Serialize;

use super::probe::provider_query_normalized_api_format;
use crate::{admin_api::AdminAppState, GatewayError};

const PROBE_FORMATS: [&str; 4] = [
    "openai:chat",
    "openai:responses",
    "claude:messages",
    "gemini:generate_content",
];

#[derive(Debug, Clone, Serialize)]
pub(crate) struct Candidate {
    pub(crate) channel_id: String,
    pub(crate) channel_name: String,
    pub(crate) key_id: String,
    pub(crate) endpoint_id: String,
    pub(crate) label: String,
    pub(crate) models: Vec<String>,
}

pub(crate) async fn list_candidates(
    state: &AdminAppState<'_>,
) -> Result<Vec<Candidate>, GatewayError> {
    let providers = state.list_provider_catalog_providers(false).await?;
    let pooled: BTreeSet<_> = providers
        .iter()
        .filter(|p| {
            p.config
                .as_ref()
                .and_then(|c| c.get("pool_advanced"))
                .is_some()
        })
        .map(|p| p.id.clone())
        .collect();
    let mut scopes = BTreeMap::new();
    for format in PROBE_FORMATS {
        let rows = state
            .app()
            .list_minimal_candidate_selection_rows_for_api_format(format)
            .await?;
        let mut expanded = BTreeSet::new();
        let mut consume = |row: StoredMinimalCandidateSelectionRow| {
            let format = provider_query_normalized_api_format(&row.endpoint_api_format);
            let models = probe_models(&row, &format);
            if !models.is_empty() {
                scopes
                    .entry((row.provider_id, row.key_id, row.endpoint_id, format))
                    .or_insert_with(BTreeSet::new)
                    .extend(models);
            }
        };
        for row in rows {
            if !pooled.contains(&row.provider_id) {
                consume(row);
                continue;
            }
            if !expanded.insert((
                row.provider_id.clone(),
                row.endpoint_id.clone(),
                row.model_id.clone(),
            )) {
                continue;
            }
            // The format query returns a representative key for pooled providers.
            let mut query = aether_data_contracts::repository::candidate_selection::StoredPoolKeyCandidateRowsQuery {
                api_format: format.to_owned(), provider_id: row.provider_id, endpoint_id: row.endpoint_id,
                model_id: row.model_id, selected_provider_model_name: row.model_provider_model_name,
                order: Default::default(), offset: 0, limit: 256,
            };
            loop {
                let page = state
                    .app()
                    .list_pool_key_candidate_rows_for_group(&query)
                    .await?;
                let count = page.len();
                page.into_iter().for_each(&mut consume);
                if count < query.limit as usize {
                    break;
                }
                query.offset = query.offset.checked_add(query.limit).ok_or_else(|| {
                    GatewayError::Internal("probe key pagination overflow".into())
                })?;
            }
        }
    }
    let mut candidates = Vec::new();
    for (format, mut candidate) in configured_scopes(state, &providers).await? {
        if !PROBE_FORMATS.contains(&format.as_str()) {
            continue;
        }
        if let Some(names) = scopes.remove(&(
            candidate.channel_id.clone(),
            candidate.key_id.clone(),
            candidate.endpoint_id.clone(),
            format,
        )) {
            candidate.models = names.into_iter().collect();
        }
        candidates.push(candidate);
    }
    candidates.sort_by(|a, b| {
        (&a.channel_id, &a.key_id, &a.endpoint_id).cmp(&(&b.channel_id, &b.key_id, &b.endpoint_id))
    });
    Ok(candidates)
}

pub(crate) async fn configured_scopes(
    state: &AdminAppState<'_>,
    providers: &[aether_data_contracts::repository::provider_catalog::StoredProviderCatalogProvider],
) -> Result<Vec<(String, Candidate)>, GatewayError> {
    if providers.is_empty() {
        return Ok(Vec::new());
    }
    let provider_ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
    let endpoints = state
        .list_provider_catalog_endpoints_by_provider_ids(&provider_ids)
        .await?;
    let keys = state
        .list_provider_catalog_keys_by_provider_ids(&provider_ids)
        .await?;

    let mut endpoints_by_provider: BTreeMap<String, Vec<_>> = BTreeMap::new();
    for endpoint in endpoints {
        endpoints_by_provider
            .entry(endpoint.provider_id.clone())
            .or_default()
            .push(endpoint);
    }
    let mut keys_by_provider: BTreeMap<String, Vec<_>> = BTreeMap::new();
    for key in keys {
        keys_by_provider
            .entry(key.provider_id.clone())
            .or_default()
            .push(key);
    }

    let mut candidates = Vec::new();
    for provider in providers {
        let provider_endpoints = endpoints_by_provider
            .get(&provider.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let provider_keys = keys_by_provider
            .get(&provider.id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for endpoint in provider_endpoints {
            for key in provider_keys {
                if !crate::handlers::shared::provider_catalog_key_supports_format(
                    key,
                    &provider.provider_type,
                    &endpoint.api_format,
                ) {
                    continue;
                }
                let format = provider_query_normalized_api_format(&endpoint.api_format);
                candidates.push((
                    format.clone(),
                    Candidate {
                        channel_id: provider.id.clone(),
                        channel_name: provider.name.clone(),
                        key_id: key.id.clone(),
                        endpoint_id: endpoint.id.clone(),
                        label: format!("{} · {}", key.name, format),
                        models: Vec::new(),
                    },
                ));
            }
        }
    }
    Ok(candidates)
}

fn probe_models(row: &StoredMinimalCandidateSelectionRow, format: &str) -> BTreeSet<String> {
    if !PROBE_FORMATS.contains(&format)
        || !row.key_supports_api_format(format)
        || !row.model_is_active
        || !row.model_is_available
    {
        return BTreeSet::new();
    }
    aether_scheduler_core::candidate_model_names(row, format)
        .into_iter()
        .filter(|name| {
            !name.trim().is_empty()
                && row
                    .key_allowed_models
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(name))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row() -> StoredMinimalCandidateSelectionRow {
        serde_json::from_value(json!({
            "provider_id":"p", "provider_name":"Provider", "provider_type":"custom", "provider_priority":0, "provider_is_active":true,
            "endpoint_id":"e", "endpoint_api_format":"openai:chat", "endpoint_is_active":true,
            "key_id":"k", "key_name":"key", "key_auth_type":"api_key", "key_is_active":true, "key_internal_priority":0,
            "model_id":"m", "global_model_id":"g", "global_model_name":"public", "model_provider_model_name":"primary",
            "model_is_active":true, "model_is_available":true,
            "model_provider_model_mappings":[{"name":"alias","priority":0,"endpoint_ids":["e"]},{"name":"foreign","priority":0,"endpoint_ids":["other"]}]
        })).unwrap()
    }

    #[test]
    fn whitelist_intersects_configured_names_in_endpoint_scope() {
        let mut row = row();
        assert_eq!(
            probe_models(&row, "openai:chat"),
            BTreeSet::from(["alias".into(), "primary".into()])
        );
        row.key_allowed_models = Some(vec![
            "alias".into(),
            "foreign".into(),
            "unconfigured".into(),
        ]);
        assert_eq!(
            probe_models(&row, "openai:chat"),
            BTreeSet::from(["alias".into()])
        );
        row.key_allowed_models = Some(vec![]);
        assert!(probe_models(&row, "openai:chat").is_empty());
    }

    #[test]
    fn rejects_unsupported_formats_and_incompatible_keys() {
        let mut row = row();
        assert!(probe_models(&row, "openai:image").is_empty());
        row.key_api_formats = Some(vec!["claude:messages".into()]);
        assert!(probe_models(&row, "openai:chat").is_empty());
    }
}
