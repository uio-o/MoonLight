import {
	moonlightAvailableIngresses, moonlightEndpoints, PROVIDER_IMPORT_PENDING_API_KEY,
	usableMoonlightEndpoints, type GatewayRepositories,
} from '@octafuse/core';
import { badRequest, notFound } from './errors';

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;
type Group = {
	id: string; local_name: string | null; local_id: string | null; site: string; account: string; account_name: string; name: string; external_id: string;
	version: string; ignored: boolean; removed: boolean; disabled: boolean; balance: boolean; unknown: boolean;
	failure: { code: string; scope: string } | null; last_success: string | null; first_snapshot: string;
};
type Link = {
	id: string; resource: string; resource_id: string; current: boolean; disabled: boolean; valid: boolean;
	quota: boolean; unhealthy: boolean; mapping_id: string | null; model: string | null; mapped: boolean;
	upstream_model_name: string; upstream_protocol: string; mapping_capabilities: unknown; endpoints: string | null;
	provider_id: string; gateway: string | null; enabled: boolean; require_cost: boolean; price: string | null;
	gateway_id: string | null; allow_protocol_conversion: boolean;
};

function activeRoute(link: Link) {
	return link.enabled && moonlightEndpoints(link).some(endpoint => {
		if (!usableMoonlightEndpoints(link, link.provider_id, endpoint)) return false;
		return moonlightAvailableIngresses(endpoint, link.allow_protocol_conversion, link.require_cost, link.price).length > 0;
	});
}

function classify(group: Group, links: Link[], routes: boolean, signals: Map<string, Set<string>>) {
	const warnings = new Set<string>();
	if (group.balance) warnings.add('lowBalance');
	const current = links.filter(link => link.current);
	const valid = current.filter(link => !link.disabled && link.valid);
	const mapped = valid.filter(link => link.mapped);
	const active = new Set(group.disabled || group.removed ? [] : mapped.filter(link => !link.unhealthy && activeRoute(link)));
	if (!group.removed && current.length !== links.length) warnings.add('bindingChanged');
	for (const link of current) {
		if (link.quota) warnings.add('quota_exhausted');
		if (link.unhealthy) warnings.add('unhealthy');
		for (const signal of signals.get(link.resource_id) ?? []) warnings.add(signal);
	}
	const references = routes ? links.map(link => ({ resource: link.resource, model: link.model, upstream: link.upstream_model_name,
		gateway: link.gateway, gateway_id: link.gateway_id, mapping_id: link.mapping_id, active: active.has(link) })) : [];
	let status = 'missing';
	if (group.removed) status = 'removed';
	else if (group.ignored) status = 'ignored';
	else if (group.disabled || (current.length && current.every(link => link.disabled))) status = 'disabled';
	else if (group.failure || group.unknown) status = 'unknown';
	else if (active.size) status = 'used';
	else if (mapped.some(link => link.unhealthy && activeRoute(link))) status = 'unknown';
	else if (mapped.length) status = 'unrouted';
	else if (valid.length) status = 'unmapped';
	const resource_id = (mapped[0] ?? valid[0] ?? current[0])?.resource_id;
	return { ...group, resource_id, status, unused: ['missing', 'unmapped', 'unrouted'].includes(status), references, warnings: [...warnings] };
}

export async function discoveryGroups(client: PgClient, site: string | null, query: Record<string, string>, routes: boolean) {
	const page = Number(query.page ?? 1);
	const search = (query.q ?? '').trim().toLowerCase();
	if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || search.length > 512 ||
		!['all', 'unused'].includes(query.view ?? 'unused') ||
		!['all', 'missing', 'unmapped', 'unrouted', 'removed', 'ignored', 'disabled', 'unknown', 'used'].includes(query.status ?? 'all')) {
		throw badRequest('Invalid discovery filter');
	}
	return client.raw.begin('isolation level repeatable read read only', async sql => {
		if (site !== null) {
			const [provider] = await sql`SELECT id FROM octafuse_gateway.providers WHERE id = ${site}`;
			if (!provider) throw notFound('Provider not found');
		}
		const filter = site === null ? sql`` : sql`AND a.provider_id = ${site}`;
		// Historical associations live on keys. Resolve them once for both rows and links.
		const localGroups = sql`WITH local_groups AS (
			SELECT ug.*, ug.xmin::text AS version, COALESCE(group_link.id, (
				SELECT remote.id FROM octafuse_gateway.moonlight_resources child
				JOIN octafuse_gateway.moonlight_discovery_items binding ON binding.resource_id = child.id
					AND binding.account_id = ug.supplier_account_id AND binding.kind = 'key'
				JOIN octafuse_gateway.moonlight_discovery_items remote ON remote.account_id = binding.account_id
					AND remote.kind = 'group' AND remote.external_id = binding.linked_group_key
				WHERE child.upstream_group_id = ug.id ORDER BY remote.id LIMIT 1
			)) AS remote_id
			FROM octafuse_gateway.moonlight_upstream_groups ug
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = ug.supplier_account_id
			LEFT JOIN octafuse_gateway.moonlight_discovery_items group_link ON group_link.local_group_id = ug.id AND group_link.account_id = a.id
			WHERE TRUE ${filter}
		)`;
		const groups = await sql<Group[]>`${localGroups}
			SELECT g.id, local.name AS local_name, local.id AS local_id, FALSE AS manual, g.xmin::text AS version, g.external_id, g.metadata->>'name' AS name,
			a.provider_id AS site, a.id AS account, a.name AS account_name, g.ignored, g.first_snapshot,
			g.removed_at IS NOT NULL AS removed, a.last_discovered_at AS last_success,
			(a.status = 'disabled' OR p.status = 'disabled' OR local.status IS NOT DISTINCT FROM 'disabled') AS disabled,
			(a.status = 'error' OR (g.metadata->>'modelCount' IS NULL AND g.metadata->>'modelState' IS DISTINCT FROM 'unsupported')) AS unknown,
			(d.summary->'balance'->>'value')::numeric <= 0 AS balance,
			CASE WHEN d.running AND d.attempted_at <= now() - interval '75 seconds'
				THEN jsonb_build_object('scope','account','code','timeout') ELSE d.failure END AS failure
			FROM octafuse_gateway.moonlight_discovery_items g
			JOIN octafuse_gateway.moonlight_discovery_accounts d ON d.account_id = g.account_id
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = g.account_id
			JOIN octafuse_gateway.providers p ON p.id = a.provider_id
			LEFT JOIN local_groups local ON local.remote_id = g.id AND local.supplier_account_id = a.id
			WHERE g.kind = 'group' ${filter}
			UNION ALL SELECT ug.id, NULL, ug.id, TRUE, ug.version, ug.external_id, ug.name, a.provider_id, a.id, a.name, ug.ignored,
				NULL, FALSE, NULL, (a.status = 'disabled' OR p.status = 'disabled' OR ug.status = 'disabled'),
				a.status = 'error', FALSE, NULL
			FROM local_groups ug
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = ug.supplier_account_id
			JOIN octafuse_gateway.providers p ON p.id = a.provider_id
			WHERE ug.remote_id IS NULL
			ORDER BY account_name, name, id`;
		const links = await sql<Link[]>`${localGroups}
			SELECT COALESCE(ug.remote_id, ug.id) AS id, r.name AS resource, r.id AS resource_id,
			(k.id IS NULL OR (k.removed_at IS NULL AND k.group_key = k.linked_group_key)) AS current,
			(r.status = 'disabled' OR ug.status = 'disabled' OR p.status = 'disabled') AS disabled,
			r.status = 'unhealthy' AS unhealthy,
			(k.metadata->>'status' = 'quota_exhausted' OR (k.metadata->>'unlimited' = 'false' AND (k.metadata->>'remaining')::numeric <= 0)) AS quota,
			(p.status = 'active' AND (k.id IS NULL OR (k.metadata->>'status') IN ('active','quota_exhausted'))
				AND (k.id IS NULL OR (k.metadata->>'expires')::numeric = -1 OR (k.metadata->>'expires')::numeric > EXTRACT(EPOCH FROM now()))
				AND btrim(CASE WHEN rc.resource_id IS NULL THEN p.api_key ELSE rc.api_key END) NOT IN ('',${PROVIDER_IMPORT_PENDING_API_KEY})) AS valid,
			p.id AS provider_id, p.endpoints, m.id AS mapping_id, gm.name AS model, m.upstream_protocol,
			m.upstream_model_name, m.capabilities AS mapping_capabilities,
			(m.enabled AND gm.enabled AND (k.metadata->>'modelLimitsEnabled' IS DISTINCT FROM 'true'
				OR m.upstream_model_name = ANY(string_to_array(k.metadata->>'modelLimits', ',')))) AS mapped,
			gg.id AS gateway_id, gg.name AS gateway, COALESCE(gmp.allow_protocol_conversion, gg.allow_protocol_conversion) AS allow_protocol_conversion, (gr.enabled AND gg.enabled) AS enabled,
			(gg.break_even_enabled OR gg.billing_mode = 'upstream_cost') AS require_cost,
			COALESCE(m.upstream_pricing_profile, catalog.pricing_profile) AS price
			FROM octafuse_gateway.moonlight_resources r
			JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
			JOIN local_groups ug ON ug.id = r.upstream_group_id AND ug.supplier_account_id = a.id
			LEFT JOIN octafuse_gateway.moonlight_discovery_items k ON k.resource_id = r.id AND k.account_id = a.id AND k.kind = 'key'
			LEFT JOIN octafuse_gateway.moonlight_resource_credentials rc ON rc.resource_id = r.id
			LEFT JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, CASE WHEN rc.resource_id IS NOT NULL THEN a.provider_id END)
			LEFT JOIN octafuse_gateway.moonlight_resource_model_mappings m ON m.resource_id = r.id
			LEFT JOIN octafuse_gateway.moonlight_gateway_models gm ON gm.id = m.gateway_model_id
			LEFT JOIN octafuse_gateway.models catalog ON catalog.id = m.upstream_model_name
			LEFT JOIN octafuse_gateway.moonlight_effective_group_model_resources gr ON gr.resource_id = r.id AND gr.gateway_model_id = m.gateway_model_id
			LEFT JOIN octafuse_gateway.moonlight_gateway_groups gg ON gg.id = gr.gateway_group_id
			LEFT JOIN octafuse_gateway.moonlight_group_models gmp ON gmp.gateway_group_id = gr.gateway_group_id AND gmp.gateway_model_id = gr.gateway_model_id
			WHERE r.resource_kind = 'api_key' ${filter} ORDER BY r.id, m.id, gg.id`;
		const signals = new Map<string, Set<string>>();
		if (site && routes && links.length) {
			const recent = await sql`SELECT DISTINCT event->>'resourceId' AS resource,
				CASE WHEN event->>'status' = '429' THEN 'limited' ELSE 'circuit' END AS reason
				FROM octafuse_gateway.moonlight_settlements s
				CROSS JOIN LATERAL jsonb_array_elements(COALESCE(calculation_snapshot->'attempts','[]') || COALESCE(calculation_snapshot->'skipped','[]')) event
				WHERE s.settled_at >= now() - interval '15 minutes' AND (event->>'status' = '429' OR event->>'reason' = 'circuit_open')
				AND event->>'resourceId' IN ${sql([...new Set(links.map(link => link.resource_id))])}`;
			for (const signal of recent) {
				if (!signals.has(signal.resource)) signals.set(signal.resource, new Set());
				signals.get(signal.resource)!.add(signal.reason);
			}
		}
		const byGroup = Map.groupBy(links, link => link.id);
		const items = groups.map(group => classify(group, byGroup.get(group.id) ?? [], routes && !!site, signals));
		const counts = new Map<string, number>();
		for (const item of items) counts.set(item.site, (counts.get(item.site) ?? 0) + Number(item.unused));
		if (!site) return Object.fromEntries(counts);
		const accounts = new Map(groups.map(group => [group.account, group.account_name]));
		const matching = items.filter(item => (!query.account || item.account === query.account) &&
			(!query.status || query.status === 'all' || item.status === query.status) &&
			[item.name, item.external_id, item.account_name, item.local_name, item.local_id].some(value => value?.toLowerCase().includes(search)));
		const unused = matching.filter(item => item.unused);
		const filtered = query.view === 'all' ? matching : unused;
		const current = Math.min(page, Math.max(1, Math.ceil(filtered.length / 20)));
		return { items: filtered.slice((current - 1) * 20, current * 20), accounts: [...accounts], page: current, page_size: 20,
			total: filtered.length, unused: unused.length, total_groups: matching.length };
	});
}
