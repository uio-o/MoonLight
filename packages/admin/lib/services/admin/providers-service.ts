/** 管理后台 `providers` CRUD：单键 `api_key` + `status`，`endpoints` JSON 校验与持久化。 */
import type { GatewayRepositories } from '@octafuse/core';
import {
	serializeProviderEndpoints,
	validateAndNormalizeProviderEndpoints,
	type ProviderEndpointsMap,
} from '@octafuse/core/provider-endpoints';
import { parseAndNormalizeProviderCustomParams } from '@octafuse/core/provider-custom-params';
import {
	isPendingProviderImportApiKey,
	maskProviderApiKeyForAdmin,
	PROVIDER_IMPORT_PENDING_API_KEY,
} from '@octafuse/core/db/provider-key-utils';
import { getProviderQuotaAdapter } from '@octafuse/core/provider-quota';
import { getProviderCatalog, type ProviderCatalog } from '@/lib/provider-catalog';
import { providerImportStoredFields } from '@/lib/provider-catalog-pure';
import { loadProviderCatalog, optionalCatalog, requireCurrentCatalog } from '@/lib/catalog/catalog-loader';
import type { CatalogEnv } from '@/lib/catalog/catalog-config';
import { CUSTOM_PROVIDER_KIND, providerNameKindKey, suggestUniqueProviderImportName, type ProviderKindLabels } from '@/lib/provider-kind';
import { badRequest, conflict, notFound } from './errors';
import type {
	AdminCreatedIdOutput,
	AdminProviderMutationInput,
	AdminProviderRow,
	AdminProvidersImportOutput,
} from './types';

function resolveEndpointsFromMutation(body: AdminProviderMutationInput): string | null {
	if (body.endpoints === undefined || body.endpoints === null) {
		return null;
	}
	let map: ProviderEndpointsMap;
	try {
		map = validateAndNormalizeProviderEndpoints(body.endpoints);
	} catch (e) {
		throw badRequest(e instanceof Error ? e.message : 'Invalid endpoints');
	}
	return serializeProviderEndpoints(map);
}

/**
 * 解析 + 校验 `custom_params`（按协议分组的默认 headers/body，无 `force_override`）。
 * `undefined`/`null`/空对象一律视为未配置，返回 `null`；非法头名、受保护头、非法协议 key、超长，统一转 400。
 */
function resolveCustomParamsFromMutation(body: AdminProviderMutationInput): string | null {
	if (body.custom_params === undefined || body.custom_params === null) {
		return null;
	}
	try {
		return parseAndNormalizeProviderCustomParams(body.custom_params);
	} catch (e) {
		throw badRequest(e instanceof Error ? e.message : 'Invalid custom_params');
	}
}

function normalizeProviderStatus(raw: unknown): 'active' | 'disabled' {
	if (raw === 'disabled') return 'disabled';
	if (raw === 'active' || raw === undefined || raw === null || raw === '') return 'active';
	throw badRequest('status must be active or disabled');
}

async function normalizeProviderKind(raw: unknown, required: boolean, env?: CatalogEnv, catalog?: ProviderCatalog): Promise<string> {
	if (raw === undefined || raw === null || String(raw).trim() === '') {
		if (required) throw badRequest('kind is required');
		return '';
	}
	const kind = String(raw).trim();
	if (kind === CUSTOM_PROVIDER_KIND) return kind;
	const current = catalog ?? getProviderCatalog(requireCurrentCatalog(await loadProviderCatalog(env)));
	if (!current.isKnownProviderKind(kind)) {
		throw badRequest('kind must be a known provider template name or __custom__');
	}
	return kind;
}

function isProviderNameKindConflict(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return (
		message.includes('uk_providers_name_kind') ||
		message.includes('unique constraint failed: providers.name') ||
		(message.includes('duplicate') && message.includes('uk_providers_name_kind')) ||
		(message.includes('unique') && message.includes('providers') && message.includes('kind'))
	);
}

async function writeProvider<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (error) {
		if (isProviderNameKindConflict(error)) {
			throw conflict('A provider with this name and type already exists');
		}
		throw error;
	}
}

/** 列表/详情脱敏：明文 `api_key` → masked；图标按已保存的 kind 解析。 */
function enrichProviderRow(provider: AdminProviderRow, catalog: ProviderCatalog | null): AdminProviderRow {
	const plaintext = typeof provider.api_key === 'string' ? provider.api_key : '';
	const presentation = catalog?.resolveStoredProviderPresentation(provider);
	return {
		...provider,
		kind: String(provider.kind ?? ''),
		kind_labels: presentation?.kindLabels ?? undefined,
		kind_descriptions: presentation?.kindDescriptions ?? undefined,
		vendor_key: presentation?.vendorKey ?? 'other',
		icon_key: presentation?.iconKey ?? 'other',
		catalog_links: presentation?.catalogLinks ?? undefined,
		api_key: maskProviderApiKeyForAdmin(plaintext),
		status: provider.status === 'disabled' ? 'disabled' : 'active',
		has_pending_key: isPendingProviderImportApiKey(plaintext),
		routes_count: Number(provider.routes_count ?? 0),
		active_routes_count: Number(provider.active_routes_count ?? 0),
		quota_supported: getProviderQuotaAdapter(provider.kind) != null,
	};
}

/** 供应商列表（脱敏 api_key）。 */
async function readProviderPresentationCatalog(env?: CatalogEnv): Promise<ProviderCatalog | null> {
	const snapshot = await loadProviderCatalog(env).catch(optionalCatalog);
	return snapshot ? getProviderCatalog(snapshot.rows) : null;
}

// The credential badge is independent of whether the provider itself is enabled.
async function withResourceKeyStatus(repos: GatewayRepositories, rows: AdminProviderRow[]) {
	if (repos.client?.driver !== 'postgres' || !rows.length) return rows;
	const sql = repos.client.raw;
	const resources = await sql`SELECT DISTINCT a.provider_id
		FROM octafuse_gateway.moonlight_supplier_accounts a
		JOIN octafuse_gateway.moonlight_resources r ON r.supplier_account_id = a.id
		LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		LEFT JOIN octafuse_gateway.providers endpoint ON endpoint.id = r.credential_ref
		WHERE a.provider_id IN ${sql(rows.map(row => row.id))}
			AND a.status = 'active' AND r.status = 'active'
			AND btrim(COALESCE(c.api_key, endpoint.api_key), ${' \t\n\r\f\v'}) NOT IN ('', ${PROVIDER_IMPORT_PENDING_API_KEY})`;
	const keyed = new Set(resources.map(row => row.provider_id));
	return rows.map(row => ({ ...row, has_resource_key: keyed.has(row.id) }));
}

// Only the provider screens need usage. Other consumers of the provider list have separate permissions.
async function withProviderUsage(repos: GatewayRepositories, rows: AdminProviderRow[], canReadRoutes: boolean | undefined, detail = false) {
	const providers = await withResourceKeyStatus(repos, rows);
	if (repos.client?.driver !== 'postgres' || canReadRoutes === undefined || !rows.length) return providers;
	const sql = repos.client.raw;
	// A resource may belong to one site and still reference another provider's endpoint.
	// The OR matches it once when both IDs coincide. Only explicit credential_ref blocks DELETE.
	// Count configured targets, even when the group or target is temporarily disabled.
	const usage = await sql`WITH resources AS (
		SELECT p.id AS provider_id, r.id AS resource_id, r.name AS resource, a.name AS account,
			site.name AS site, COALESCE(r.credential_ref, a.provider_id) = p.id AS endpoint,
			r.credential_ref IS NOT DISTINCT FROM p.id AS explicit_endpoint,
			r.credential_ref IS NOT DISTINCT FROM p.id AND c.resource_id IS NULL AS inherited
		FROM octafuse_gateway.moonlight_resources r
		JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
		LEFT JOIN octafuse_gateway.moonlight_resource_credentials c ON c.resource_id = r.id
		JOIN octafuse_gateway.providers site ON site.id = a.provider_id
		JOIN octafuse_gateway.providers p ON p.id = a.provider_id OR p.id = r.credential_ref
		WHERE p.id IN ${sql(rows.map(row => row.id))}
	), targets AS (
		SELECT gr.resource_id, gr.gateway_group_id, gr.gateway_model_id, gr.enabled
		FROM octafuse_gateway.moonlight_effective_group_model_resources gr
		JOIN octafuse_gateway.moonlight_group_models gm USING (gateway_group_id, gateway_model_id)
		WHERE ${canReadRoutes} AND gr.resource_id IN (SELECT resource_id FROM resources)
	), refs AS (
		SELECT gr.resource_id, g.id AS group_id, g.name AS group_name, g.enabled AS group_enabled, gr.enabled AS target_enabled,
			m.id AS model_id, m.name AS model
		FROM targets gr
		JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gr.gateway_group_id
		JOIN octafuse_gateway.moonlight_gateway_models m ON m.id = gr.gateway_model_id
		UNION ALL
		-- A dynamic attachment can exist before its first model mapping.
		SELECT gr.resource_id, g.id, g.name, g.enabled, gr.enabled, NULL, NULL
		FROM octafuse_gateway.moonlight_gateway_group_resources gr
		JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = gr.gateway_group_id AND NOT g.model_routing_enabled
		WHERE ${canReadRoutes} AND gr.resource_id IN (SELECT resource_id FROM resources)
			AND NOT EXISTS (SELECT 1 FROM targets t
			WHERE t.gateway_group_id = gr.gateway_group_id AND t.resource_id = gr.resource_id)
	)
	SELECT r.provider_id, count(DISTINCT r.resource_id)::int AS resource_count,
		count(DISTINCT r.resource_id) FILTER (WHERE r.explicit_endpoint)::int AS endpoint_ref_count,
		count(DISTINCT r.resource_id) FILTER (WHERE r.inherited)::int AS inherited_key_count,
		count(DISTINCT refs.group_id)::int AS group_count,
		${detail ? sql`jsonb_agg(to_jsonb(r) - 'provider_id' || jsonb_build_object(
			'group_id', refs.group_id, 'group_name', refs.group_name, 'group_enabled', refs.group_enabled,
			'target_enabled', refs.target_enabled, 'model_id', refs.model_id, 'model', refs.model)
			ORDER BY r.site, r.account, r.resource, r.resource_id, refs.group_name, refs.model)` : sql`NULL`} AS details
	FROM resources r LEFT JOIN refs USING (resource_id) GROUP BY r.provider_id`;
	const wallets = await sql`SELECT DISTINCT a.provider_id FROM octafuse_gateway.moonlight_supplier_accounts a
		JOIN octafuse_gateway.moonlight_supplier_wallets w ON w.account_id = a.id
		WHERE a.provider_id IN ${sql(rows.map(row => row.id))}`;
	const walletSites = new Set(wallets.map(row => row.provider_id));
	const byProvider = new Map(usage.map(row => [row.provider_id, row]));
	return providers.map(provider => {
		const row = byProvider.get(provider.id);
		return { ...provider, usage: {
			resource_count: row?.resource_count ?? 0,
			endpoint_ref_count: row?.endpoint_ref_count ?? 0,
			inherited_key_count: row?.inherited_key_count ?? 0,
			has_wallet: walletSites.has(provider.id),
			group_count: canReadRoutes ? row?.group_count ?? 0 : null,
			references: detail ? row?.details ?? [] : undefined,
		} };
	});
}

export async function listProvidersService(repos: GatewayRepositories, env?: CatalogEnv, canReadRoutes?: boolean): Promise<AdminProviderRow[]> {
	const providers = (await repos.providers.listProviders()) as AdminProviderRow[];
	if (providers.length === 0) return [];
	const catalog = await readProviderPresentationCatalog(env);
	return withProviderUsage(repos, providers.map(provider => enrichProviderRow(provider, catalog)), canReadRoutes);
}

export async function listProviderKindLabelsByKindService(env?: CatalogEnv): Promise<Record<string, ProviderKindLabels>> {
	const catalog = await readProviderPresentationCatalog(env);
	if (!catalog) return {};
	return Object.fromEntries(catalog.listProviderKindChoices().map((choice) => [choice.kind, choice.labels]));
}

/**
 * 创建供应商；可指定 `id`，冲突抛 `conflict`；资源站点可仅配协议地址；协议 endpoints 均可为空。
 */
export async function createProviderService(
	repos: GatewayRepositories,
	body: AdminProviderMutationInput,
	env?: CatalogEnv,
	catalog?: ProviderCatalog
): Promise<AdminCreatedIdOutput & { version?: string }> {
	const customId = String(body.id ?? '').trim();
	const name = String(body.name ?? '');
	const apiKey = String(body.api_key ?? '').trim();
	if (!name) {
		throw badRequest('name is required');
	}
	const endpointsJson = resolveEndpointsFromMutation(body);
	if (!apiKey && !(body.resource_only === true && endpointsJson)) {
		throw badRequest('api_key is required');
	}
	const customParamsJson = resolveCustomParamsFromMutation(body);
	const status = normalizeProviderStatus(body.status);
	const kind = await normalizeProviderKind(body.kind, true, env, catalog);

	const id = customId || crypto.randomUUID();
	if (customId && (await repos.providers.providerIdExists(id))) {
		throw conflict('Provider ID already exists');
	}

	const version = await writeProvider(() =>
		repos.providers.insertProvider({
			id,
			name,
			kind,
			endpoints: endpointsJson,
			note: body.note,
			apiKey,
			status,
			customParams: customParamsJson,
		})
	);

	return version ? { id, version } : { id };
}

/** 单条供应商（脱敏）；不存在抛 `notFound`。 */
export async function getProviderService(repos: GatewayRepositories, id: string, env?: CatalogEnv, canReadRoutes?: boolean): Promise<AdminProviderRow> {
	const provider = await repos.providers.getProviderRowById(id);
	if (!provider) throw notFound('Provider not found');
	const row = enrichProviderRow(provider as AdminProviderRow, await readProviderPresentationCatalog(env));
	const [result] = await withProviderUsage(repos, [row], canReadRoutes, true);
	return result;
}

/** 揭示供应商明文 API Key。 */
export async function revealProviderApiKeyService(
	repos: GatewayRepositories,
	providerId: string
): Promise<{ api_key: string }> {
	const provider = await repos.providers.getProviderRowById(providerId);
	if (!provider) throw notFound('Provider not found');
	const row = await repos.providers.getProviderApiKeyPlaintext(providerId);
	if (!row) throw notFound('Provider not found');
	return { api_key: row.api_key };
}

/**
 * PATCH 供应商；`api_key` 未传 = 不改，显式空串/null = 清空；写 `endpoints`（权威）。
 */
export async function updateProviderService(
	repos: GatewayRepositories,
	id: string,
	body: AdminProviderMutationInput,
	env?: CatalogEnv
): Promise<string | undefined> {
	const existing = await repos.providers.getProviderRowById(id);
	if (!existing) throw notFound('Provider not found');

	const patch: Record<string, unknown> = {};

	if (body.name !== undefined) {
		const name = String(body.name ?? '').trim();
		if (!name) throw badRequest('name cannot be empty');
		patch.name = name;
	}
	if (body.kind !== undefined) {
		patch.kind = await normalizeProviderKind(body.kind, false, env);
	}
	if (body.note !== undefined) {
		patch.note = body.note;
	}
	if ('endpoints' in body) {
		patch.endpoints = resolveEndpointsFromMutation(body);
	}
	if ('custom_params' in body) {
		patch.custom_params = resolveCustomParamsFromMutation(body);
	}
	if (body.status !== undefined) {
		patch.status = normalizeProviderStatus(body.status);
	}
	if (body.api_key !== undefined) {
		patch.api_key = String(body.api_key ?? '').trim();
	}

	if (Object.keys(patch).length === 0) return;

	const expected = body.version;
	if (expected !== undefined && (typeof expected !== 'string' || !expected)) throw badRequest('Invalid provider version');
	return writeProvider(async () => {
		if (repos.providers.updateProviderReturningVersion) {
			const version = await repos.providers.updateProviderReturningVersion(id, patch, expected);
			if (version) return version;
			if (expected) throw conflict('Provider changed. Reload and retry.', 'SUPPLIER_VERSION_CONFLICT');
			throw notFound('Provider not found');
		}
		const updated = await repos.providers.updateProviderByPatch(id, patch);
		if (updated === 0) {
			throw notFound('Provider not found');
		}
	});
}

function providerDeleteConstraint(error: unknown) {
	if (!error || typeof error !== 'object') return;
	const pg = error as { code?: unknown; constraint_name?: unknown; constraint?: unknown };
	if (pg.code === '23503') return pg.constraint_name ?? pg.constraint;
}

function endpointInUse() {
	return conflict(
		'Cannot delete provider: a resource still references this endpoint. Delete the referencing resource first, or disable the provider.',
		'PROVIDER_ENDPOINT_RESOURCE_IN_USE'
	);
}

/**
 * 删除供应商；不存在抛 `notFound`。
 * `model_routes.provider_id` 无 ON DELETE CASCADE，若仍有路由引用则抛 `conflict`（避免 D1/PG 外键失败变 500）。
 */
export async function deleteProviderService(repos: GatewayRepositories, id: string): Promise<void> {
	const referencingRoutes = await repos.routes.listModelRoutesWithJoins({ providerId: id });
	if (referencingRoutes.length > 0) {
		throw conflict(
			`Cannot delete provider: ${referencingRoutes.length} model route(s) still reference it. Delete or reassign those routes first.`,
			'PROVIDER_ROUTE_IN_USE'
		);
	}

	if (repos.client?.driver === 'postgres') {
		const [reference] = await repos.client.raw`SELECT id FROM octafuse_gateway.moonlight_resources WHERE credential_ref = ${id} LIMIT 1`;
		if (reference) {
			throw endpointInUse();
		}
	}

	try {
		const changes = await repos.providers.deleteProviderById(id);
		if (!changes) throw notFound('Provider not found');
	} catch (error) {
		// A reference can be committed between the prechecks and DELETE.
		const constraint = providerDeleteConstraint(error) ?? providerDeleteConstraint(error instanceof Error ? error.cause : undefined);
		if (constraint === 'moonlight_resources_credential_ref_fkey') throw endpointInUse();
		if (constraint === 'model_routes_provider_id_fkey') {
			throw conflict('Cannot delete provider: model routes still reference it.', 'PROVIDER_ROUTE_IN_USE');
		}
		if (constraint === 'moonlight_supplier_wallets_account_id_fkey') {
			throw conflict(
				'Cannot delete provider: MoonLight supplier wallet history must be retained. Disable the provider instead.',
				'PROVIDER_WALLET_HISTORY_RETAINED'
			);
		}
		throw error;
	}
}

/**
 * 从远端目录按 **catalog 键**导入 Provider：
 * 写入占位 `PROVIDER_IMPORT_PENDING_API_KEY`，须在 Admin 中替换为真实密钥。
 * `kind` 写成模板英文名；显示名按 `locale` 取目录文案（中文 / 英文）。同一类型下同名才追加 `(2)` 后缀。介绍不入库。
 */
export async function importProvidersFromStaticPresetsService(
	repos: GatewayRepositories,
	input: { ids: string[]; locale?: string | null },
	env?: CatalogEnv
): Promise<AdminProvidersImportOutput> {
	const uniqueIds = [...new Set((input.ids ?? []).map((x) => String(x).trim()).filter((x) => x.length > 0))];
	if (uniqueIds.length === 0) {
		throw badRequest('ids must be a non-empty array of preset catalog keys');
	}

	if (uniqueIds.some((key) => /^\d+$/.test(key))) {
		throw conflict('Provider catalog keys have changed. Refresh the catalog and try again.');
	}
	const catalog = getProviderCatalog(requireCurrentCatalog(await loadProviderCatalog(env)));
	const presetByKey = new Map(catalog.listStaticProviderImportPresets().map((p) => [p.catalog_key, p]));

	let created = 0;
	const failed: Array<{ id: string; message: string }> = [];

	const existingProviders = await repos.providers.listProviders();
	const existingNameKindKeys = new Set(
		existingProviders.map((provider) => providerNameKindKey(provider.name, String(provider.kind ?? '')))
	);

	for (const catalogKey of uniqueIds) {
		const preset = presetByKey.get(catalogKey);
		try {
			if (!preset) {
				throw badRequest(`Unknown static preset catalog key: ${catalogKey}`);
			}

			const stored = providerImportStoredFields(preset, input.locale);
			if (!stored.kind) {
				throw badRequest(`Static preset catalog key "${catalogKey}": missing name`);
			}

			let name: string;
			try {
				name = suggestUniqueProviderImportName(stored.name, stored.kind, existingNameKindKeys);
			} catch (error) {
				throw badRequest(error instanceof Error ? error.message : 'Unable to allocate unique provider name');
			}

			await createProviderService(repos, {
				name,
				kind: stored.kind,
				endpoints: preset.endpoints,
				api_key: PROVIDER_IMPORT_PENDING_API_KEY,
				status: 'active',
			}, env, catalog);

			existingNameKindKeys.add(providerNameKindKey(name, stored.kind));
			created++;
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			failed.push({ id: catalogKey, message });
		}
	}

	return {
		created,
		updated: 0,
		skipped_existing: [],
		failed,
	};
}
