/**
 * MoonLight 分组路由 → 代理流水线的路由面（PRD 1.2 R2 / R4）。
 *
 * 从下游 Key 定位获授权的网关分组，按网关模型取出已映射的资源，
 * 用 `planMoonlightResourceAttempts` 按两个协议开关排出候选顺序，
 * 再把每个资源的选定端点还原成流水线既有 `RouteResult`，
 * 使 failover、熔断、用量与请求日志沿用 OctaFuse 原路径。
 *
 * 仅 PostgreSQL 提供 MoonLight 数据；其他驱动返回 `not_moonlight`，走原版解析。
 */
import {
	getBusinessTimezone,
	isMoonlightModelAllowed,
	type MoonlightModelAccessMode,
	getUserChargedCostFactorMode,
	fingerprintProviderApiKey,
	PROVIDER_IMPORT_PENDING_API_KEY,
	isRouteAdapterCompatible,
	listConversionAdapters,
	normalizeUpstreamProtocol,
	parseProviderEndpoints,
	resolveUpstreamEndpoint,
	planMoonlightResourceAttempts,
	type ProviderEndpointCapability,
	type GatewayRepositories,
	type ModelRow,
	type MoonlightRequestProtocol,
	type MoonlightResourceCandidate,
	type RouteStrategyName,
	type UpstreamProtocol,
} from '@octafuse/core';
import { countGeminiReferenceImages } from '@octafuse/core/gemini-image-native';
import { resolveCustomParamsLayers } from '@octafuse/core/provider-custom-params';
import { pricingUnit, type MoonlightPricing } from './moonlight-settlement';
import type { InboundSurface } from './inbound-surfaces';
import type { ModelsKindFilter } from '../lib/model-list-parse';
import type { ApiKeyContext } from '../middleware/auth';
import { GatewayErrorCode, NO_AVAILABLE_ROUTE_MESSAGE, type GatewayErrorCodeValue } from './gateway-error-codes';
import type { LoadedProxyRoutes } from './proxy-pipeline';
import type { RouteResult } from './model-router';
import { convertedTextRequest, TEXT_CONVERSION_DISPATCH } from './egress/openai-text-conversion-driver';
import { ConversionUnsupportedError } from './text-conversion-error';
import {
	geminiImageRequestToOpenAiEdit,
	geminiImageRequestToOpenAi,
	validateOpenAiImageGenerationToGemini,
	validateOpenAiImageEditToGemini,
} from './gemini-openai-image-conversion';

export type MoonlightResolution =
	| { kind: 'not_moonlight' }
	| { kind: 'denied'; status: 400 | 403 | 404; code: GatewayErrorCodeValue; message: string }
	| {
			kind: 'resolved';
			model: ModelRow;
			baseModelId: string;
			effectiveRouteGroup: string;
			loaded: LoadedProxyRoutes;
			/** 选路原因，供请求日志与验收样本核对。 */
			trace: MoonlightRouteTrace;
	  };

export interface MoonlightRouteTrace {
	groupId: string;
	groupName: string;
	gatewayModelId: string;
	gatewayModelName: string;
	requestProtocol: MoonlightRequestProtocol;
	preferRequestProtocol: boolean;
	allowProtocolConversion: boolean;
	selectionStrategy: string;
	stickyResourceId?: string | null;
	/** 有序候选：资源、实际出站端点、直连或转换。 */
	attempts: Array<{
		resourceId: string;
		resourceName: string;
		upstreamModelName: string;
		providerId: string;
		adapter: string;
		upstreamProtocol: string;
		upstreamOperation: string;
		conversion: boolean;
	}>;
	/** 被能力、启停或凭据排除的资源及原因。 */
	skipped: Array<{ resourceId: string; reason: string }>;
}

interface MoonlightKeyAccessRow {
	moonlight_enabled: boolean;
	moonlight_group_id: string | null;
	moonlight_model_access_mode: MoonlightModelAccessMode;
	moonlight_model_ids: string[] | string | null;
	group_name: string | null;
	group_enabled: boolean | null;
	selection_strategy: string | null;
	billing_mode: MoonlightPricing['billingMode'];
	billing_multiplier: string;
	break_even_enabled: boolean;
	sticky_idle_ttl_seconds: number;
	policy_version: number;
	prefer_request_protocol: boolean | null;
	allow_protocol_conversion: boolean | null;
	user_active: boolean;
	authorized: boolean | null;
}

interface MoonlightGatewayModelRow {
	pricing_profile: string | null;
	id: string;
	name: string;
	enabled: boolean;
}

interface MoonlightRouteRow {
	supplier_account_id: string;
	cost_multiplier: string;
	upstream_pricing_profile: string | null;
	priority: number;
	weight: number;
	group_resource_enabled: boolean;
	resource_id: string;
	resource_name: string;
	resource_status: string;
	provider_id: string;
	provider_name: string;
	provider_kind: string;
	custom_params: string | null;
	endpoints: string | null;
	provider_available: boolean;
	api_key: string | null;
	resource_capabilities: unknown;
	mapping_id: string;
	upstream_model_name: string;
	upstream_protocol: string;
	mapping_capabilities: unknown;
}

interface MoonlightEndpoint {
	row: MoonlightRouteRow;
	protocol: UpstreamProtocol;
	operation: string;
	adapter: string;
}

/** 客户端入口协议 → MoonLight 文本协议 ID。 */
export function moonlightTextProtocolOf(
	protocol: UpstreamProtocol,
	operation: string
): MoonlightRequestProtocol | null {
	if (protocol === 'openai' && operation === 'chat') return 'openai-chat';
	if (protocol === 'openai' && operation === 'responses') return 'openai-responses';
	if (protocol === 'anthropic' && operation === 'messages') return 'anthropic-messages';
	return null;
}

/** 客户端入口协议/操作 → MoonLight 请求协议（文本或图片）。 */
export function moonlightRequestProtocolOf(
	protocol: UpstreamProtocol,
	operation: string,
	imageRequest = false
): MoonlightRequestProtocol | null {
	const text = moonlightTextProtocolOf(protocol, operation);
	if (text) return text;
	if (protocol === 'openai' && (operation === 'images.generations' || operation === 'images.edits')) {
		return 'openai-images';
	}
	if (imageRequest && protocol === 'gemini' && operation === 'models.generate') return 'gemini-images';
	return null;
}

const IMAGE_CONVERSION_ADAPTERS = new Set([
	'gemini-image',
	'gemini-to-openai-images',
	'gemini-image-edit',
	'gemini-to-openai-image-edits',
]);

const DEFAULT_UPSTREAM_OPERATION: Record<string, string> = {
	openai: 'chat',
	anthropic: 'messages',
	gemini: 'models.generate',
};

function parseJson(value: unknown): Record<string, unknown> | null {
	if (value == null) return null;
	if (typeof value === 'string') {
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asStringArray(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
	if (typeof value === 'string') {
		try {
			const parsed: unknown = JSON.parse(value);
			return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
		} catch {
			return [];
		}
	}
	return [];
}

/** 一条映射声明了哪些上游端点；缺省按上游协议给一个原生端点。 */
function endpointsOf(row: MoonlightRouteRow): MoonlightEndpoint[] {
	const caps = parseJson(row.mapping_capabilities);
	const declared = caps && Array.isArray(caps.endpoints) ? caps.endpoints : null;
	const build = (protocolRaw: unknown, operationRaw: unknown, adapterRaw: unknown): MoonlightEndpoint | null => {
		if (typeof protocolRaw !== 'string') return null;
		let protocol: UpstreamProtocol;
		try { protocol = normalizeUpstreamProtocol(protocolRaw); } catch { return null; }
		const operation =
			typeof operationRaw === 'string' && operationRaw.trim() !== ''
				? operationRaw.trim()
				: DEFAULT_UPSTREAM_OPERATION[protocol];
		if (!operation) return null;
		return {
			row,
			protocol,
			operation,
			adapter: typeof adapterRaw === 'string' && adapterRaw.trim() !== '' ? adapterRaw.trim() : 'passthrough',
		};
	};
	if (declared) {
		const endpoints: MoonlightEndpoint[] = [];
		for (const entry of declared) {
			if (!entry || typeof entry !== 'object') continue;
			const record = entry as Record<string, unknown>;
			const endpoint = build(record.protocol, record.operation, record.adapter);
			if (endpoint) endpoints.push(endpoint);
		}
		return endpoints;
	}
	if (caps && typeof caps.upstream_operation === 'string') {
		const endpoint = build(row.upstream_protocol, caps.upstream_operation, caps.adapter);
		if (endpoint) return [endpoint];
	}
	const fallback = build(row.upstream_protocol, undefined, undefined);
	return fallback ? [fallback] : [];
}

/** 端点原生可处理的客户端入口。 */
function directIngressOf(endpoint: MoonlightEndpoint): MoonlightRequestProtocol | null {
	if (endpoint.adapter !== 'passthrough') return null;
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'openai',
			requestOperation: 'chat',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'openai-chat';
	}
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'openai',
			requestOperation: 'responses',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'openai-responses';
	}
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'anthropic',
			requestOperation: 'messages',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'anthropic-messages';
	}
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'openai',
			requestOperation: 'images.generations',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'openai-images';
	}
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'openai',
			requestOperation: 'images.edits',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'openai-images';
	}
	if (
		isRouteAdapterCompatible({
			adapter: endpoint.adapter,
			requestProtocol: 'gemini',
			requestOperation: 'models.generate',
			upstreamProtocol: endpoint.protocol,
			upstreamOperation: endpoint.operation,
		})
	) {
		return 'gemini-images';
	}
	return null;
}

/** 通过已注册转换适配器，该端点可以承接的客户端入口。 */
function convertibleIngressOf(endpoint: MoonlightEndpoint): Array<{ protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }> {
	if (endpoint.adapter !== 'passthrough') return [];
	const out: Array<{ protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }> = [];
	for (const adapter of listConversionAdapters()) {
		if (!Object.hasOwn(TEXT_CONVERSION_DISPATCH, adapter.id) && !IMAGE_CONVERSION_ADAPTERS.has(adapter.id)) continue;
		if (adapter.upstream.protocol !== endpoint.protocol) continue;
		if (!adapter.upstream.operations.includes(endpoint.operation)) continue;
		const protocol = moonlightRequestProtocolOf(adapter.request.protocol, adapter.request.operation, true);
		if (protocol) out.push({ protocol, adapter: adapter.id, requestOperation: adapter.request.operation });
	}
	return out;
}

/** 出站前校验转换请求；不可表达的字段抛 ConversionUnsupportedError。 */
function validateConversionRequest(
	adapter: string,
	body: Record<string, unknown>,
	editFields?: Record<string, unknown>,
): void {
	if (Object.hasOwn(TEXT_CONVERSION_DISPATCH, adapter)) {
		convertedTextRequest(adapter, body);
		return;
	}
	if (adapter === 'gemini-image') {
		validateOpenAiImageGenerationToGemini(body);
		return;
	}
	if (adapter === 'gemini-to-openai-images') {
		geminiImageRequestToOpenAi(body);
		return;
	}
	if (adapter === 'gemini-image-edit') {
		validateOpenAiImageEditToGemini(body, editFields);
		return;
	}
	if (adapter === 'gemini-to-openai-image-edits') {
		geminiImageRequestToOpenAiEdit(body);
		return;
	}
	throw new ConversionUnsupportedError('adapter', 'no conversion implementation');
}

function strategyForGroup(selectionStrategy: string | null): RouteStrategyName {
	// MoonLight 的三个取值映射到 OctaFuse 层内策略；主备层级由 routePriority 表达。
	if (selectionStrategy === 'weighted') return 'weighted_round_robin';
	return 'weight_priority';
}

function syntheticModelRow(model: MoonlightGatewayModelRow, requestProtocol: MoonlightRequestProtocol): ModelRow {
	const isImage = requestProtocol === 'openai-images' || requestProtocol === 'gemini-images';
	return {
		id: model.id,
		display_name: model.name,
		vendor: 'moonlight',
		context_window: null,
		max_tokens: null,
		pricing_profile: model.pricing_profile ?? null,
		tags: '[]',
		note: null,
		metadata: null,
		input_modalities: isImage ? '["text","image"]' : '["text"]',
		output_modalities: isImage ? '["image"]' : '["text"]',
		released_at: null,
		route_policy: null,
		created_at: new Date().toISOString(),
	};
}

type PgClient = Extract<GatewayRepositories['client'], { driver: 'postgres' }>;

async function loadKeyAccess(client: PgClient, keyId: string) {
	const accessRows = await client.raw`
		SELECT k.moonlight_enabled, k.moonlight_group_id, k.moonlight_model_access_mode, k.moonlight_model_ids,
			g.name AS group_name, g.enabled AS group_enabled, g.selection_strategy,
			g.prefer_request_protocol, g.allow_protocol_conversion, g.billing_mode, g.billing_multiplier,
			g.break_even_enabled, g.sticky_idle_ttl_seconds, g.policy_version,
			(u.status = 'active') AS user_active,
			(a.user_id IS NOT NULL) AS authorized
		FROM octafuse_gateway.api_keys k
		JOIN octafuse_gateway.users u ON u.id = k.user_id
		LEFT JOIN octafuse_gateway.moonlight_gateway_groups g ON g.id = k.moonlight_group_id
		LEFT JOIN octafuse_gateway.moonlight_user_group_authorizations a
			ON a.user_id = k.user_id AND a.gateway_group_id = k.moonlight_group_id
		WHERE k.id = ${keyId}
	`;
	return accessRows[0] as MoonlightKeyAccessRow | undefined;
}

function hasGroupAccess(access: MoonlightKeyAccessRow): access is MoonlightKeyAccessRow & {
	moonlight_group_id: string;
	group_name: string;
} {
	return Boolean(access.moonlight_group_id && access.group_name && access.group_enabled && access.user_active && access.authorized);
}

function allowsModel(access: MoonlightKeyAccessRow, id: string) {
	return isMoonlightModelAllowed(access.moonlight_model_access_mode, asStringArray(access.moonlight_model_ids), id, access.authorized === true);
}

type ListedRoute = MoonlightRouteRow & Pick<MoonlightGatewayModelRow, 'id' | 'name' | 'pricing_profile'>;

async function loadGroupRoutes(client: PgClient, groupId: string, modelId: string | null) {
	return (await client.raw`
		SELECT gm.id, gm.name, COALESCE(gm.pricing_profile, local_model.pricing_profile) AS pricing_profile,
			p.id AS provider_id, p.name AS provider_name, p.kind AS provider_kind, p.endpoints, p.custom_params,
			(p.status = 'active' AND btrim(auth.secret) NOT IN ('', ${PROVIDER_IMPORT_PENDING_API_KEY})) AS provider_available,
			CASE WHEN ${modelId}::text IS NOT NULL THEN auth.secret END AS api_key,
			gr.priority, gr.weight, (gr.enabled AND site.status = 'active' AND a.status = 'active'
				AND (r.upstream_group_id IS NULL OR ug.status = 'active')) AS group_resource_enabled,
			r.id AS resource_id, r.name AS resource_name, r.status AS resource_status, r.supplier_account_id,
			r.capabilities AS resource_capabilities, r.cost_multiplier,
			COALESCE(m.upstream_pricing_profile, catalog.pricing_profile) AS upstream_pricing_profile,
			m.id AS mapping_id, m.upstream_model_name, m.upstream_protocol, m.capabilities AS mapping_capabilities
		FROM octafuse_gateway.moonlight_gateway_group_resources gr
		JOIN octafuse_gateway.moonlight_resources r ON r.id = gr.resource_id
		JOIN octafuse_gateway.moonlight_supplier_accounts a ON a.id = r.supplier_account_id
		JOIN octafuse_gateway.moonlight_resource_model_mappings m
			ON m.resource_id = r.id AND m.enabled = TRUE
		JOIN octafuse_gateway.moonlight_gateway_models gm ON gm.id = m.gateway_model_id AND gm.enabled
		LEFT JOIN octafuse_gateway.models local_model ON local_model.id = gm.id
		JOIN octafuse_gateway.providers site ON site.id = a.provider_id
		LEFT JOIN octafuse_gateway.moonlight_upstream_groups ug ON ug.id = r.upstream_group_id AND ug.supplier_account_id = a.id
		LEFT JOIN octafuse_gateway.moonlight_resource_credentials rc ON rc.resource_id = r.id
		LEFT JOIN octafuse_gateway.providers p ON p.id = COALESCE(r.credential_ref, CASE WHEN rc.resource_id IS NOT NULL THEN a.provider_id END)
		CROSS JOIN LATERAL (SELECT CASE WHEN rc.resource_id IS NULL THEN p.api_key ELSE rc.api_key END AS secret) auth
		LEFT JOIN octafuse_gateway.models catalog ON catalog.id = m.upstream_model_name
		WHERE gr.gateway_group_id = ${groupId} AND (${modelId}::text IS NULL OR gm.id = ${modelId})
		ORDER BY gr.priority DESC, r.id, m.created_at, m.id
	`) as unknown as ListedRoute[];
}

function usableProviderEndpoints(provider: { endpoints?: string | null }, providerId: string, endpoint: MoonlightEndpoint) {
	const providerEndpoints = parseProviderEndpoints(provider);
	try {
		resolveUpstreamEndpoint(
			endpoint.protocol,
			endpoint.operation as ProviderEndpointCapability,
			providerEndpoints,
			{
				providerId,
				model: endpoint.row.upstream_model_name,
				...(endpoint.protocol === 'gemini' ? { action: 'generateContent' } : {}),
			}
		);
	} catch {
		return null;
	}
	return providerEndpoints;
}

type ListedModel = {
	name: string;
	group: string;
	profile: string | null;
	inbound: InboundSurface[];
};

/** Only null selects the legacy catalogue. A bound key can legitimately have zero models. */
export async function listMoonlightModels(repos: GatewayRepositories, keyId: string, kind: ModelsKindFilter): Promise<ListedModel[] | null> {
	if (repos.client.driver !== 'postgres') return null;
	const access = await loadKeyAccess(repos.client, keyId);
	if (!access?.moonlight_enabled) return null;
	if (!hasGroupAccess(access)) return [];
	const requireCost = access.break_even_enabled || access.billing_mode === 'upstream_cost';
	const models = new Map<string, ListedModel>();
	const rows = await loadGroupRoutes(repos.client, access.moonlight_group_id, null);
	for (const row of rows) {
		if (!row.group_resource_enabled || row.resource_status !== 'active' || !row.provider_available) continue;
		if (!allowsModel(access, row.id)) continue;
		for (const endpoint of endpointsOf(row)) {
			if (!usableProviderEndpoints(row, row.provider_id, endpoint)) continue;
			const direct = directIngressOf(endpoint);
			const entries = access.allow_protocol_conversion ? convertibleIngressOf(endpoint) : [];
			if (direct) entries.push({ protocol: direct, requestOperation: endpoint.operation, adapter: endpoint.adapter });
			for (const entry of entries) {
				const image = entry.protocol === 'openai-images' || entry.protocol === 'gemini-images';
				if (kind !== 'all' && kind !== (image ? 'image' : 'llm')) continue;
				const operation = entry.requestOperation;
				if (requireCost && !pricingUnit(row.upstream_pricing_profile, image, operation === 'images.edits')) continue;
				const protocol = entry.protocol === 'anthropic-messages' ? 'anthropic' : entry.protocol === 'gemini-images' ? 'gemini' : 'openai';
				let model = models.get(row.id);
				if (!model) {
					model = { name: row.name, group: access.group_name, profile: row.pricing_profile, inbound: [] };
					models.set(row.id, model);
				}
				if (!model.inbound.some(surface => surface.protocol === protocol && surface.operation === operation)) {
					model.inbound.push({ protocol, operation });
				}
			}
		}
	}
	return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function buildRouteResult(
	input: {
		row: MoonlightRouteRow;
		endpoint: MoonlightEndpoint;
		adapter: string;
		groupName: string;
		weight: number;
		priority: number;
	}
): RouteResult | null {
	const provider = input.row;
	if (!provider.provider_available || !provider.api_key) return null;
	const providerEndpoints = usableProviderEndpoints(provider, provider.provider_id, input.endpoint);
	if (!providerEndpoints) return null;
	const customParamsLayers = resolveCustomParamsLayers(provider.custom_params, null, input.endpoint.protocol, {
		providerId: provider.provider_id,
		routeId: input.row.mapping_id,
		modelId: input.row.resource_id,
	});
	return {
		targetId: `moonlight:${input.row.mapping_id}:${input.endpoint.protocol}:${input.endpoint.operation}`,
		modelSurfaceId: null,
		routePoolId: null,
		providerId: provider.provider_id,
		providerName: provider.provider_name,
		providerKind: provider.provider_kind ?? '',
		providerModelName: input.row.upstream_model_name,
		upstreamProtocol: input.endpoint.protocol,
		upstreamOperation: input.endpoint.operation,
		adapter: input.adapter,
		providerEndpoints,
		providerApiKey: provider.api_key,
		priceOverrideRaw: null,
		routeMeteredProfileJson: null,
		routeChargedProfileJson: null,
		customParams: customParamsLayers.effective,
		customParamsLayers,
		routeGroup: input.groupName,
		routePriority: input.priority,
		routeWeight: input.weight,
		providerKeyId: provider.resource_id,
		providerKeyLabel: provider.resource_name,
		providerKeyFingerprint: fingerprintProviderApiKey(provider.api_key),
	};
}

/**
 * 解析 MoonLight 路由面。返回 `not_moonlight` 时调用方应回落到 OctaFuse 原解析，
 * 保证既有入口完全兼容。
 */
export async function resolveMoonlightRouteSurface(
	repos: GatewayRepositories,
	input: {
		apiKey: ApiKeyContext;
		rawModelId: string;
		requestProtocol: UpstreamProtocol;
		requestOperation: string;
		body?: unknown;
		imageEditFields?: Record<string, unknown>;
		geminiStreaming?: boolean;
		/** Gemini 的 models.generate 同时用于文本与图片，由调用方声明是否为图片入口。 */
		requestKind?: 'text' | 'image';
	}
): Promise<MoonlightResolution> {
	if (repos.client.driver !== 'postgres') return { kind: 'not_moonlight' };

	const client = repos.client;
	const access = await loadKeyAccess(client, input.apiKey.keyId);
	if (!access || !access.moonlight_enabled) return { kind: 'not_moonlight' };

	const deny = (status: 400 | 403 | 404, code: GatewayErrorCodeValue, message: string): MoonlightResolution => ({
		kind: 'denied',
		status,
		code,
		message,
	});

	if (!hasGroupAccess(access)) {
		return deny(403, GatewayErrorCode.scopeDenied, 'Model not allowed for this key');
	}

	const rawModelId = input.rawModelId.trim();
	const modelRows = await client.raw`
		SELECT id, name, enabled, COALESCE(pricing_profile,
			(SELECT c.pricing_profile FROM octafuse_gateway.models c WHERE c.id = gm.id)) AS pricing_profile
		FROM octafuse_gateway.moonlight_gateway_models gm
		WHERE name = ${rawModelId} OR id = ${rawModelId}
		ORDER BY (name = ${rawModelId}) DESC LIMIT 1
	`;
	const gatewayModel = modelRows[0] as MoonlightGatewayModelRow | undefined;
	if (!gatewayModel || gatewayModel.enabled !== true) {
		return deny(404, GatewayErrorCode.modelNotFound, 'Model not found');
	}

	if (!allowsModel(access, gatewayModel.id)) {
		return deny(403, GatewayErrorCode.scopeDenied, 'Model not allowed for this key');
	}

	const requestProtocol = moonlightRequestProtocolOf(input.requestProtocol, input.requestOperation, input.requestKind === 'image');
	if (!requestProtocol) {
		// MoonLight 只接管三种文本入口与图片入口；其余入口明确拒绝，避免半通不通。
		return deny(404, GatewayErrorCode.noRoute, NO_AVAILABLE_ROUTE_MESSAGE);
	}

	// OpenAI Images 驱动仅能返回 JSON，不能将流式请求降级后出站。
	if (requestProtocol === 'openai-images') {
		const fields = input.imageEditFields ?? (input.body as Record<string, unknown> | undefined);
		const stream = fields?.stream;
		if ((stream !== undefined && stream !== false && stream !== 'false') || fields?.partial_images !== undefined) {
			return deny(400, GatewayErrorCode.invalidRequest, 'OpenAI Images stream and partial_images require streaming support');
		}
	}

	const routeRows = await loadGroupRoutes(client, access.moonlight_group_id, gatewayModel.id);

	const preferRequestProtocol = access.prefer_request_protocol !== false;
	const allowProtocolConversion = access.allow_protocol_conversion !== false;
	const trace: MoonlightRouteTrace = {
		groupId: access.moonlight_group_id,
		groupName: access.group_name,
		gatewayModelId: gatewayModel.id,
		gatewayModelName: gatewayModel.name,
		requestProtocol,
		preferRequestProtocol,
		allowProtocolConversion,
		selectionStrategy: access.selection_strategy ?? 'priority',
		attempts: [],
		skipped: [],
	};

	const affinityKey = [input.apiKey.userId, gatewayModel.id, access.moonlight_group_id, requestProtocol].join('|');
	const affinity = JSON.stringify([gatewayModel.id, requestProtocol, input.requestOperation, access.policy_version]);
	const [timezone, discountMode] = await Promise.all([getBusinessTimezone(repos), getUserChargedCostFactorMode(repos)]);
	const pricing: MoonlightPricing = {
		trace, timezone, discountMode, affinity, attempts: [],
		billingMode: access.billing_mode ?? 'model_price', groupMultiplier: Number(access.billing_multiplier ?? 1),
		breakEven: access.break_even_enabled === true, modelProfile: gatewayModel.pricing_profile ?? null,
	};
	const requireCost = pricing.breakEven || pricing.billingMode === 'upstream_cost';
	const image = requestProtocol === 'openai-images' || requestProtocol === 'gemini-images';
	if (access.selection_strategy === 'sticky_priority') {
		// Reuse the latest successful resource without inserting synthetic IDs into OctaFuse pools.
		const [previous] = await client.raw`
			SELECT calculation_snapshot->>'resourceId' AS resource_id FROM octafuse_gateway.moonlight_settlements
			WHERE gateway_group_id = ${trace.groupId} AND user_id = ${input.apiKey.userId}
				AND calculation_snapshot->>'affinity' = ${affinity} AND calculation_snapshot->>'status' = 'success'
				AND settled_at > now() - make_interval(secs => ${access.sticky_idle_ttl_seconds})
			ORDER BY settled_at DESC LIMIT 1`;
		trace.stickyResourceId = previous?.resource_id ?? null;
	}

	interface Prepared {
		row: MoonlightRouteRow;
		priority: number;
		enabled: boolean;
		healthy: boolean;
		endpoints: MoonlightEndpoint[];
		convertible: Array<{ protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }>;
		route?: RouteResult;
	}
	const hasReference = input.requestOperation === 'images.edits' ||
		(requestProtocol === 'gemini-images' && countGeminiReferenceImages(parseJson(input.body) ?? {}) > 0);
	const prepared = new Map<string, Prepared>();
	for (const row of routeRows) {
		if (requireCost && !pricingUnit(row.upstream_pricing_profile, image, hasReference)) {
			trace.skipped.push({ resourceId: row.resource_id, reason: 'unknown_upstream_price' });
			continue;
		}
		if (prepared.has(row.resource_id)) {
			// 同一资源的多条映射合并为一个候选，端点并集，权重只计一次。
			const existing = prepared.get(row.resource_id)!;
			existing.endpoints.push(...endpointsOf(row));
			continue;
		}
		prepared.set(row.resource_id, {
			row,
			priority: Number(row.priority) || 0,
			// 候选状态来自数据库配置：分组资源启停与资源自身状态（active / disabled / unhealthy）。
			enabled: row.group_resource_enabled === true && row.resource_status !== 'disabled',
			healthy: row.resource_status === 'active',
			endpoints: endpointsOf(row),
			convertible: [],
		});
	}

	for (const entry of prepared.values()) {
		const seenConvertible = new Map<string, { protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }>();
		for (const endpoint of entry.endpoints) {
			for (const option of convertibleIngressOf(endpoint)) {
				const key = `${option.protocol}:${option.requestOperation}`;
				if (!seenConvertible.has(key)) seenConvertible.set(key, option);
			}
		}
		entry.convertible = [...seenConvertible.values()];
	}

	const candidates: MoonlightResourceCandidate[] = [];
	let unsupported: ConversionUnsupportedError | undefined;
	for (const entry of prepared.values()) {
		if (!entry.row.provider_available) {
			trace.skipped.push({ resourceId: entry.row.resource_id, reason: 'missing_credential' });
			continue;
		}
		if (!entry.enabled || !entry.healthy) continue;
		const isImageRequest = requestProtocol === 'openai-images' || requestProtocol === 'gemini-images';
		const direct = entry.endpoints.filter((endpoint) => directIngressOf(endpoint) === requestProtocol
			&& (!isImageRequest || endpoint.operation === input.requestOperation))
			.map((endpoint) => ({ endpoint, adapter: endpoint.adapter }));
		const convertible = allowProtocolConversion ? entry.endpoints.flatMap((endpoint) =>
			convertibleIngressOf(endpoint).filter((option) =>
				option.protocol === requestProtocol && option.requestOperation === input.requestOperation)
				.map(({ adapter }) => ({ endpoint, adapter }))) : [];
		for (const { endpoint, adapter } of [...direct, ...convertible]) {
			const route = buildRouteResult({
				row: endpoint.row, endpoint, adapter, groupName: access.group_name,
				priority: entry.priority, weight: Number(entry.row.weight) || 1,
			});
			if (!route) continue;
			if (adapter !== 'passthrough' && input.body && typeof input.body === 'object') {
				try {
					if (input.geminiStreaming) {
						throw new ConversionUnsupportedError('streamGenerateContent', 'Streaming image conversion requires a native Gemini endpoint');
					}
					validateConversionRequest(adapter, input.body as Record<string, unknown>, input.imageEditFields);
				} catch (error) {
					if (!(error instanceof ConversionUnsupportedError)) throw error;
					unsupported ??= error;
					continue;
				}
			}
			route.priceOverrideRaw = JSON.stringify({ charged_factor: pricing.groupMultiplier });
			route.moonlight = {
				pricing,
				target: {
					resourceId: endpoint.row.resource_id, resourceName: endpoint.row.resource_name,
					supplierAccountId: endpoint.row.supplier_account_id, mappingId: endpoint.row.mapping_id,
					keyFingerprint: route.providerKeyFingerprint,
					providerId: route.providerId, upstreamModel: route.providerModelName,
					protocol: route.upstreamProtocol, operation: route.upstreamOperation, adapter: route.adapter,
					profile: endpoint.row.upstream_pricing_profile ?? null,
					costMultiplier: Number(endpoint.row.cost_multiplier ?? 1),
				},
			};
			entry.route = route;
			break;
		}
		if (!entry.route) continue;
		candidates.push({
			resourceId: entry.row.resource_id,
			priority: entry.priority,
			weight: Number(entry.row.weight) > 0 ? Number(entry.row.weight) : 1,
			enabled: entry.enabled,
			healthy: entry.healthy,
			requestProtocols: entry.route.adapter === 'passthrough' ? [requestProtocol] : [],
			conversionProtocols: entry.route.adapter !== 'passthrough' ? [requestProtocol] : [],
			sticky: entry.row.resource_id === trace.stickyResourceId,
		});
	}

	const plan = planMoonlightResourceAttempts(candidates, {
		requestProtocol,
		preferRequestProtocol,
		allowProtocolConversion,
		strategy: access.selection_strategy === 'weighted' ? 'weighted' : access.selection_strategy === 'sticky_priority' ? 'sticky_priority' : 'priority',
		affinityKey,
	});

	// 请求协议优先时，直连候选整体排在可转换候选之前；
	// 用递减的 routePriority 把顺序固化进 failover 的层序。
	const routes: RouteResult[] = [];
	for (const candidate of plan) {
		const entry = prepared.get(candidate.resourceId);
		if (!entry?.route) continue;
		const route = { ...entry.route, routePriority: plan.length - routes.length };
		routes.push(route);
		trace.attempts.push({
			resourceId: entry.row.resource_id,
			resourceName: entry.row.resource_name,
			upstreamModelName: route.providerModelName,
			providerId: route.providerId,
			adapter: route.adapter,
			upstreamProtocol: route.upstreamProtocol,
			upstreamOperation: route.upstreamOperation,
			conversion: route.adapter !== 'passthrough',
		});
	}
	const plannedIds = new Set(plan.map((candidate) => candidate.resourceId));
	for (const entry of prepared.values()) {
		if (plannedIds.has(entry.row.resource_id)) continue;
		// 未进入计划的资源也要留下原因：启停/健康状态、协议开关或不支持该入口。
		const reason = !entry.enabled
			? 'resource_disabled'
			: !entry.healthy
				? 'resource_unhealthy'
				: !allowProtocolConversion && entry.convertible.some((option) =>
					option.protocol === requestProtocol && option.requestOperation === input.requestOperation)
					? 'protocol_conversion_disabled'
					: 'no_usable_endpoint';
		trace.skipped.push({ resourceId: entry.row.resource_id, reason });
	}

	// Gemini resolves once for ingress detection before it supplies the body. Log only the actual request.
	if (!routes.length && input.body && trace.skipped.some(entry => entry.reason === 'unknown_upstream_price')) {
		await client.raw`INSERT INTO octafuse_gateway.api_key_request_logs
			(id, user_id, api_key_id, user_email, model_id, model_name, request_protocol, request_operation,
			 route_group, route_trace, status, error_message, upstream_attempt_count, upstream_failover_count)
			VALUES (${crypto.randomUUID()}, ${input.apiKey.userId}, ${input.apiKey.keyId}, ${input.apiKey.userEmail},
				${gatewayModel.id}, ${gatewayModel.name}, ${input.requestProtocol}, ${input.requestOperation},
				${trace.groupName}, ${JSON.stringify({ moonlight: trace })}, 'error', 'unknown_upstream_price', 0, 0)`;
	}
	if (!routes.length && unsupported) return deny(400, GatewayErrorCode.invalidRequest, unsupported.message);
	if (!routes.length && input.body && image) {
		const reason = allowProtocolConversion ? 'No compatible image endpoint' : 'No native image endpoint and protocol conversion is disabled';
		return deny(400, GatewayErrorCode.invalidRequest, reason);
	}

	return {
		kind: 'resolved',
		model: syntheticModelRow(gatewayModel, requestProtocol),
		baseModelId: gatewayModel.id,
		effectiveRouteGroup: access.group_name,
		loaded: {
			routes,
			poolStrategy: strategyForGroup(access.selection_strategy),
			poolTierStrategies: null,
			// OctaFuse bindings reference legacy route-pool and target rows with foreign keys.
			stickySurface: null,
		},
		trace,
	};
}
