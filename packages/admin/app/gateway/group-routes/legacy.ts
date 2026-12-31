import { normalizeModelVendorInput } from "@/lib/model-vendor";
import { providerKindFilterKey } from "@/lib/provider-kind";
import { normalizeRouteGroup } from "@/lib/route-group-ui";
import { readRouteCatalogFilters } from "../routes/route-filter-query";
import { resolveLegacyGroups, type Group, type Catalog } from "./editor";

// Historical group IDs are authoritative. A route_group label is scoped to OctaFuse only.
export function legacySelection(params: URLSearchParams, groups: Group[], catalog: Catalog) {
	const { models, providers } = readRouteCatalogFilters(params);
	const groupId = params.get("group_id");
	const resourceId = params.get("resource_id");
	const query = params.get("q")?.trim();
	const routeId = params.get("route_id");
	const routeGroup = params.get("route_group");
	const kind = params.get("kind");
	const status = params.get("status");
	const terms = query?.toLowerCase().split(/\s+/) ?? [];
	const exactQuery = query && catalog.models.some((model) => model.id === query);
	const modelIds = !models.items.length && exactQuery ? [query] : models.items;
	const hasRouteFilters = !!(
		routeId ||
		routeGroup ||
		status ||
		(kind && kind !== "all") ||
		models.groups.length ||
		providers.groups.length ||
		(query && !exactQuery)
	);
	const routes = (catalog.routes ?? []).filter((route) => {
		if (routeId && route.id !== routeId) return false;
		if (routeGroup && normalizeRouteGroup(route.route_group) !== routeGroup) return false;
		if (status && status !== route.status) return false;
		if (
			kind &&
			kind !== "all" &&
			kind !== route.kind &&
			!(kind === "audio" && ["tts", "asr"].includes(route.kind))
		)
			return false;
		if (
			(modelIds.length || models.groups.length) &&
			!modelIds.includes(route.model_id) &&
			!models.groups.includes(normalizeModelVendorInput(route.vendor))
		)
			return false;
		if (
			(providers.items.length || providers.groups.length) &&
			!providers.items.includes(route.provider_id) &&
			!providers.groups.includes(providerKindFilterKey(route.provider_kind))
		)
			return false;
		const text = [
			route.model_id,
			route.display_name,
			route.provider_name,
			route.provider_model_name,
			route.route_group,
			route.provider_id,
		]
			.join(" ")
			.toLowerCase();
		return terms.every((term) => text.includes(term));
	});
	const candidates = new Map<string, { group: Group; modelId?: string; resourceId?: string }>();
	function collect(
		modelId?: string,
		providerIds = providers.items,
		upstream?: string,
		protocol?: string
	) {
		const refs = catalog.references.filter((ref) => {
			if (resourceId && ref.resource_id !== resourceId) return false;
			const resource = catalog.resources.find((r) => r.id === ref.resource_id);
			if (
				providerIds.length &&
				!providerIds.some((id) => resource?.site_id === id || resource?.provider_id === id)
			)
				return false;
			if (!upstream) return true;
			return catalog.mappings.some(
				(m) =>
					m.gateway_model_id === ref.gateway_model_id &&
					m.resource_id === ref.resource_id &&
					m.upstream_model_name === upstream &&
					(!protocol || m.upstream_protocol === protocol)
			);
		});
		const matched = resolveLegacyGroups(
			groups,
			{ ...catalog, references: refs },
			{ groupId, modelIds: modelId ? [modelId] : [], resourceId, providerIds }
		);
		for (const group of matched) {
			const edges = refs.filter(
				(ref) => ref.group_id === group.id && (!modelId || ref.gateway_model_id === modelId)
			);
			if (!groupId && edges.length) {
				for (const edge of edges)
					candidates.set(JSON.stringify([group.id, edge.gateway_model_id, edge.resource_id]), {
						group,
						modelId: edge.gateway_model_id,
						resourceId: edge.resource_id,
					});
			} else if (!upstream || edges.length)
				candidates.set(JSON.stringify([group.id, modelId]), { group, modelId });
		}
	}
	if (hasRouteFilters && (!groupId || routeId)) {
		for (const r of routes)
			collect(r.model_id, [r.provider_id], r.provider_model_name, r.upstream_protocol);
	} else if (modelIds.length) {
		for (const id of modelIds) collect(id);
	} else if (groupId || resourceId || providers.items.length) collect();
	const choices = [...candidates.values()];
	const automatic =
		choices.length === 1 &&
		modelIds.length <= 1 &&
		providers.items.length <= 1 &&
		(!!groupId ||
			((!hasRouteFilters || (!!routeId && routes.length === 1)) &&
				params.get("source") !== "log" &&
				!params.has("route_group_name")));
	return { choices, routes: groupId ? [] : routes, automatic };
}
