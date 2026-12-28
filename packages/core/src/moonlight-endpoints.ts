import { listConversionAdapters } from './adapters/registry';
import { parseProviderEndpoints, resolveUpstreamEndpoint, type ProviderEndpointCapability } from './provider-endpoints';
import { normalizeUpstreamProtocol, type UpstreamProtocol } from './upstream-protocol';
import { isRouteAdapterCompatible } from './route-topology';
import { parsePricingProfile, profileHasImagePerImagePricing } from './db/pricing-profile';
import type { MoonlightRequestProtocol } from './moonlight-routing';

type Mapping = { upstream_model_name: string; upstream_protocol: string; mapping_capabilities: unknown };

export type MoonlightEndpointSource =
	| "mapping_endpoints"
	| "mapping_operation"
	| "protocol_default";

export interface MoonlightEndpoint<Row extends Mapping = Mapping> {
	row: Row;
	protocol: UpstreamProtocol;
	operation: string;
	adapter: string;
	source: MoonlightEndpointSource;
}

const DEFAULT_UPSTREAM_OPERATION: Record<string, string> = {
	openai: 'chat',
	anthropic: 'messages',
	gemini: 'models.generate',
};

export function parseMoonlightObject(value: unknown): Record<string, unknown> | null {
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

/** 一条映射声明了哪些上游端点；缺省按上游协议给一个原生端点。 */
export function moonlightEndpoints<Row extends Mapping>(row: Row): MoonlightEndpoint<Row>[] {
	const caps = parseMoonlightObject(row.mapping_capabilities);
	const declared = caps && Array.isArray(caps.endpoints) ? caps.endpoints : null;
	const build = (
		protocolRaw: unknown,
		operationRaw: unknown,
		adapterRaw: unknown,
		source: MoonlightEndpointSource
	): MoonlightEndpoint<Row> | null => {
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
			source,
			operation,
			adapter: typeof adapterRaw === 'string' && adapterRaw.trim() !== '' ? adapterRaw.trim() : 'passthrough',
		};
	};
	if (declared) {
		const endpoints: MoonlightEndpoint<Row>[] = [];
		for (const entry of declared) {
			if (!entry || typeof entry !== 'object') continue;
			const record = entry as Record<string, unknown>;
			const endpoint = build(record.protocol, record.operation, record.adapter, "mapping_endpoints");
			if (endpoint) endpoints.push(endpoint);
		}
		return endpoints;
	}
	if (caps && typeof caps.upstream_operation === 'string') {
		const endpoint = build(
			row.upstream_protocol,
			caps.upstream_operation,
			caps.adapter,
			"mapping_operation"
		);
		if (endpoint) return [endpoint];
	}
	const fallback = build(row.upstream_protocol, undefined, undefined, "protocol_default");
	return fallback ? [fallback] : [];
}

/** 端点原生可处理的客户端入口。 */
export function moonlightDirectIngress(endpoint: MoonlightEndpoint): MoonlightRequestProtocol | null {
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

export function usableMoonlightEndpoints(provider: { endpoints?: string | null }, providerId: string, endpoint: MoonlightEndpoint) {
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

export function moonlightPricingUnit(json: string | null, image: boolean, edit = false) {
	const profile = parsePricingProfile(json);
	if (!profile) return null;
	if (image && profileHasImagePerImagePricing(profile)) return 'image';
	if (!profile.tiers.length || profile.tiers.some(t => t.input_price < 0 || t.output_price < 0 ||
		(t.cache_read_price ?? 0) < 0 || (t.cache_write_price ?? 0) < 0)) return null;
	if (!image) return 'million_tokens';
	if (profile.image_billing_mode === 'per_image' || profile.tiers.some(t =>
		t.image_output_price == null || (edit && t.image_input_price == null))) return null;
	return 'million_image_tokens';
}

export const MOONLIGHT_TEXT_ADAPTERS = [
	'openai-chat-to-responses',
	'openai-responses-to-chat',
	'messages-chat-bridge',
	'openai-chat-to-messages',
	'openai-responses-to-messages',
	'messages-to-responses',
] as const;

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

/** 通过已注册转换适配器，该端点可以承接的客户端入口。 */
export function moonlightConvertibleIngress(endpoint: MoonlightEndpoint): Array<{ protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }> {
	if (endpoint.adapter !== 'passthrough') return [];
	const out: Array<{ protocol: MoonlightRequestProtocol; adapter: string; requestOperation: string }> = [];
	for (const adapter of listConversionAdapters()) {
		if (!MOONLIGHT_TEXT_ADAPTERS.some(id => id === adapter.id) && !IMAGE_CONVERSION_ADAPTERS.has(adapter.id)) continue;
		if (adapter.upstream.protocol !== endpoint.protocol) continue;
		if (!adapter.upstream.operations.includes(endpoint.operation)) continue;
		const protocol = moonlightRequestProtocolOf(adapter.request.protocol, adapter.request.operation, true);
		if (protocol) out.push({ protocol, adapter: adapter.id, requestOperation: adapter.request.operation });
	}
	return out;
}

/** 代理模型列表和管理端使用相同的入口及成本条件，实际请求还需校验请求体。 */
export function moonlightAvailableIngresses(endpoint: MoonlightEndpoint, allowConversion: boolean, requireCost: boolean, price: string | null) {
	const entries = allowConversion ? moonlightConvertibleIngress(endpoint) : [];
	const direct = moonlightDirectIngress(endpoint);
	if (direct) entries.push({ protocol: direct, requestOperation: endpoint.operation, adapter: endpoint.adapter });
	if (!requireCost) return entries;
	return entries.filter(entry => {
		// An edit requires a reference image on either side of protocol conversion.
		const requiresReference = entry.requestOperation === 'images.edits' || endpoint.operation === 'images.edits';
		return moonlightPricingUnit(price, entry.protocol.endsWith('-images'), requiresReference);
	});
}
