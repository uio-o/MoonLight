import type { RouteResult } from '../model-router';
import { sanitizeRewrappedHeaders } from './response-headers';

// Only walk control envelopes. Model output, tool arguments and image bytes are opaque.
const envelopeFields = new Set(['response', 'message', 'choices', 'candidates']);
const diagnosticFields = new Set([
	'error', 'errors', 'error_description', 'details', 'incomplete_details', 'metadata', 'headers',
	'usage', 'usageMetadata', 'usage_metadata',
]);
const traceFields = new Set([
	'id', 'responseId', 'requestId', 'request_id', 'message', 'system_fingerprint', 'status',
]);
const protocolStatuses = new Set([
	'completed', 'failed', 'incomplete', 'in_progress', 'cancelled', 'queued',
	'UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'INVALID_ARGUMENT', 'PERMISSION_DENIED', 'UNAUTHENTICATED',
	'INTERNAL', 'NOT_FOUND', 'DEADLINE_EXCEEDED', 'CANCELLED', 'UNKNOWN',
]);
const errorTypes = new Set([
	'error', 'response.failed', 'server_error', 'api_error', 'overloaded_error', 'rate_limit_error',
	'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
]);

// Keep the discriminators used by the first-event scanner and image token pricing.
function isProtocolValue(key: string, value: string): boolean {
	if (key === 'type') return errorTypes.has(value);
	if (key === 'modality') return /^(TEXT|IMAGE|AUDIO|VIDEO|DOCUMENT)$/i.test(value.trim());
	if (key === 'status' && protocolStatuses.has(value)) return true;
	return (key === 'status' || key === 'code') && /^[45]\d\d$/.test(value);
}

/** Scrub the wire credential before the first-event scanner, usage parser and client
 * see the same SSE bytes. A service account's wire token differs from its JSON. */
export function protectMoonlightStream(
	response: Response,
	route: RouteResult,
	secret: string,
	streamRequested = false,
): Response {
	if (!route.moonlight && !route.targetId?.startsWith('moonlight:')) return response;
	if (!response.ok || !response.body || !secret) return response;
	if (!streamRequested && response.headers.get('content-type')?.includes('application/json')) return response;
	const encoded = encodeURIComponent(secret);
	function redact(text: string): string {
		const clean = text.replaceAll(secret, '[redacted]');
		return encoded === secret ? clean : clean.replaceAll(encoded, '[redacted]');
	}
	const headers = sanitizeRewrappedHeaders(response.headers);
	for (const [name, value] of response.headers) {
		if (redact(value) === value) continue;
		// The MIME type selects the driver. A short credential can match "text" or "event".
		if (name === 'content-type' && value.startsWith('text/event-stream')) headers.set(name, 'text/event-stream');
		else headers.delete(name);
	}

	function sanitizeData(data: string, errorEvent: boolean): string {
		if (!data || data.trim() === '[DONE]') return data;
		let event: unknown;
		try {
			event = JSON.parse(data);
		} catch {
			// Some upstreams emit consecutive complete JSON lines without a blank separator.
			if (data.includes('\n')) return data.split('\n').map(line => sanitizeData(line, errorEvent)).join('\n');
			return redact(data);
		}
		if (typeof event === 'string' && errorEvent) return JSON.stringify(redact(event));
		if (!event || typeof event !== 'object') return data;

		let changed = false;
		function scrub(object: object, diagnostic = false) {
			if (Array.isArray(object) && !diagnostic) {
				for (const entry of object) if (entry && typeof entry === 'object') scrub(entry);
				return;
			}
			const fields = object as Record<string, unknown>;
			const failed = fields.type === 'error' || fields.type === 'response.failed' || (object === event && errorEvent);
			for (const [key, value] of Object.entries(fields)) {
				const sensitive = diagnostic || diagnosticFields.has(key);
				if (value && typeof value === 'object') {
					if (sensitive || envelopeFields.has(key)) scrub(value, sensitive);
					continue;
				}
				if (typeof value !== 'string') continue;
				if (!sensitive && !traceFields.has(key) && !(failed && (key === 'code' || key === 'param'))) continue;
				if (isProtocolValue(key, value)) continue;
				const clean = redact(value);
				if (value !== clean) {
					fields[key] = clean;
					changed = true;
				}
			}
		}
		scrub(event);
		return changed ? JSON.stringify(event) : data;
	}

	function sanitizeFrame(frame: string): string {
		if (!frame.includes('\\') && !frame.includes(secret) && !frame.includes(encoded)) return frame;
		const lines = frame.split(/\r\n|\r|\n/);
		const data: string[] = [];
		let errorEvent = false;
		for (const line of lines) {
			if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
			if (line.startsWith('event:')) errorEvent = errorTypes.has(line.slice(6).trim());
		}
		const payload = data.join('\n');
		const clean = sanitizeData(payload, errorEvent);
		// Preserve event names, retry values, line endings and untouched data verbatim.
		let index = 0;
		const replacement = clean.split('\n');
		return frame.replace(/[^\r\n]+/g, line => {
			if (line.startsWith('id:')) return 'id:' + redact(line.slice(3));
			if (line.startsWith(':')) return ':' + redact(line.slice(1));
			if (line.startsWith('data:') && clean !== payload) {
				const part = replacement[index++];
				return part === undefined ? ':' : 'data: ' + part;
			}
			return line;
		});
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let pending = '';
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				while (true) {
					const { value, done } = await reader.read();
					const chunk = decoder.decode(value, { stream: !done });
					// An SSE event can span several data lines. Scan only the new bytes and
					// the possible split boundary, even for multi-megabyte Gemini images.
					const boundary = /\r?\n\r?\n|\r\r/g;
					boundary.lastIndex = Math.max(0, pending.length - 3);
					pending += chunk;
					let start = 0;
					let output = '';
					for (const match of pending.matchAll(boundary)) {
						output += sanitizeFrame(pending.slice(start, match.index)) + match[0];
						start = match.index + match[0].length;
					}
					pending = pending.slice(start);
					if (done) output += sanitizeFrame(pending);
					if (!done && !output) continue;
					if (output) controller.enqueue(encoder.encode(output));
					if (done) controller.close();
					return;
				}
			} catch (error) {
				controller.error(new Error(redact(error instanceof Error ? error.message : String(error))));
			}
		},
		cancel: reason => reader.cancel(reason),
	});
	return new Response(body, { status: response.status, headers });
}
