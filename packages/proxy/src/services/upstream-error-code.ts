/**
 * 上游非 2xx → `upstream.*` 错误码（供 materializeNonOkResponse 写响应头与脱敏）。
 */
import { isGcpServiceAccountJson } from '@octafuse/core';
import { geminiImageError } from './gemini-openai-image-conversion';
import {
	GATEWAY_ERROR_CODE_HEADER,
	type GatewayErrorCodeValue,
} from './gateway-error-codes';
import {
	buildSanitizedProviderUnavailableBody,
	normalizeUpstreamError,
	type NormalizedUpstreamError,
} from './upstream-error-normalizer';

/** Keep bounded native image diagnostics only for a direct credential and a complete,
 * non-reflecting JSON payload. A service account sends a different token on the wire. */
function imageErrorBody(prefix: string, credential: string): string | null {
	if (!credential || isGcpServiceAccountJson(credential)) return null;
	try {
		const body = JSON.parse(prefix, (key, value) => {
			if (key.includes(credential) || (typeof value === 'string' && value.includes(credential))) {
				throw new Error('Reflected credential');
			}
			return value;
		});
		if (!body?.error || typeof body.error !== 'object') return null;
		const json = JSON.stringify({ error: body.error });
		return json.includes(credential) || json.includes(encodeURIComponent(credential)) ? null : json;
	} catch {
		return null;
	}
}

/** An unexpected redirect or bodyless status cannot be forwarded as a JSON failure. */
export function moonlightFailureStatus(status: number): number {
	return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
}

/** Only a locally classified error can carry this metadata. Never trust upstream headers. */
export class MoonlightFailureResponse extends Response {
	readonly classification: NormalizedUpstreamError;

	constructor(status: number, classification: NormalizedUpstreamError, image?: {
		prefix: string; credential: string; gemini: boolean;
	}) {
		const safeStatus = moonlightFailureStatus(status);
		if (safeStatus !== status) {
			classification = normalizeUpstreamError({ status: safeStatus, bodyText: '' });
		}
		const code = classification.clientCode;
		const message = `Upstream request failed (${code})`;
		const statusCode = classification.clientStatus;
		const type = statusCode === 429 ? 'rate_limit_error' : statusCode < 500 ? 'invalid_request_error' : 'server_error';
		const fallback = image?.gemini ? geminiImageError(statusCode, message) : { error: { code, message, type } };
		const detail = safeStatus === status && image && !classification.sanitizeClientBody ? imageErrorBody(image.prefix, image.credential) : null;
		super(detail ?? JSON.stringify(fallback), {
			status: safeStatus,
			headers: { 'Content-Type': 'application/json' },
		});
		this.classification = classification;
	}
}

export function classifyUpstreamErrorCode(
	status: number,
	contentType: string | null,
	bodyText: string
): GatewayErrorCodeValue {
	return normalizeUpstreamError({ status, contentType, bodyText }).internalCode;
}

/**
 * 给已重建的非 2xx Response 打上 `X-OctaFuse-Error-Code`（必要时执行风控 400 归一与供应商故障按协议 503 脱敏）。
 * 若响应本身已携带 `X-OctaFuse-Error-Code`（如 `gateway.*` / `circuit.*`），保留原头与原体，绝不覆写。
 */
export function withUpstreamErrorCodeHeader(
	response: Response,
	errorBodyText: string,
	options?: { requestProtocol?: string | null; classification?: NormalizedUpstreamError }
): Response {
	const existingCode = response.headers.get(GATEWAY_ERROR_CODE_HEADER)?.trim();
	if (existingCode) {
		return new Response(errorBodyText, {
			status: response.status,
			statusText: response.statusText,
			headers: new Headers(response.headers),
		});
	}

	const normalized = options?.classification ?? normalizeUpstreamError({
		status: response.status,
		contentType: response.headers.get('content-type'),
		bodyText: errorBodyText,
	});
	const headers = new Headers(response.headers);
	headers.set(GATEWAY_ERROR_CODE_HEADER, normalized.clientCode);

	if (normalized.sanitizeClientBody) {
		headers.set('Content-Type', 'application/json');
		headers.delete('content-length');
		return new Response(buildSanitizedProviderUnavailableBody(options?.requestProtocol), {
			status: normalized.clientStatus,
			headers,
		});
	}

	return new Response(errorBodyText, {
		status: normalized.clientStatus,
		statusText: normalized.clientStatus === response.status ? response.statusText : '',
		headers,
	});
}
