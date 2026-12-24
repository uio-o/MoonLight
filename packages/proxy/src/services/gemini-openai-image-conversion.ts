/** MoonLight C2：非流式单图生成和单参考图编辑的双向转换。 */
import { ConversionUnsupportedError } from './text-conversion-error';
import type { NormalizedImageEditRequest } from './egress/openai-images-driver';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkFields(value: Json, allowed: readonly string[], path: string): void {
	for (const field of Object.keys(value)) {
		if (!allowed.includes(field)) {
			throw new ConversionUnsupportedError(`${path}${field}`, 'unsupported field for image conversion');
		}
	}
}

// 仅接受两种协议都能表达的尺寸组合，避免按最近比例或长边近似换算。
const OPENAI_SIZES = new Map([
	['1:1', '1024x1024'],
	['3:2', '1536x1024'],
	['2:3', '1024x1536'],
]);
const GEMINI_RATIOS = new Map(Array.from(OPENAI_SIZES, ([ratio, size]) => [size, ratio]));

function imageConfigFromGenerationConfig(config: unknown): string | undefined {
	if (config === undefined) return;
	if (!isRecord(config)) throw new ConversionUnsupportedError('generationConfig', 'expected an object');
	checkFields(config, ['responseModalities', 'candidateCount', 'imageConfig'], 'generationConfig.');
	const modalities = config.responseModalities;
	if (modalities !== undefined && (!Array.isArray(modalities) || modalities.length !== 1 || modalities[0] !== 'IMAGE')) {
		throw new ConversionUnsupportedError('generationConfig.responseModalities', 'only IMAGE output is supported');
	}
	if (config.candidateCount !== undefined && config.candidateCount !== 1) {
		throw new ConversionUnsupportedError('generationConfig.candidateCount', 'OpenAI Images conversion supports only one output image');
	}
	const image = config.imageConfig;
	if (image === undefined) return;
	if (!isRecord(image)) throw new ConversionUnsupportedError('generationConfig.imageConfig', 'expected an object');
	checkFields(image, ['aspectRatio', 'imageSize'], 'generationConfig.imageConfig.');
	if (image.imageSize !== undefined && image.imageSize !== '1K') {
		throw new ConversionUnsupportedError('generationConfig.imageConfig.imageSize', 'OpenAI Images conversion supports only 1K output');
	}
	if (image.aspectRatio === undefined) return image.imageSize ? '1024x1024' : undefined;
	const size = typeof image.aspectRatio === 'string' && OPENAI_SIZES.get(image.aspectRatio);
	if (!size) {
		throw new ConversionUnsupportedError('generationConfig.imageConfig.aspectRatio', 'OpenAI Images conversion supports only 1:1, 3:2, or 2:3');
	}
	return size;
}

function geminiImageInput(body: Json) {
	checkFields(body, ['contents', 'generationConfig', 'model'], '');
	if (body.model !== undefined && typeof body.model !== 'string') {
		throw new ConversionUnsupportedError('model', 'expected a string');
	}
	if (!Array.isArray(body.contents) || body.contents.length !== 1 || !isRecord(body.contents[0])) {
		throw new ConversionUnsupportedError('contents', 'OpenAI Images requires a single user turn');
	}
	const content = body.contents[0];
	checkFields(content, ['role', 'parts'], 'contents.');
	if (content.role !== undefined && content.role !== 'user') {
		throw new ConversionUnsupportedError('contents.role', 'only a user turn can be represented by OpenAI Images');
	}
	if (!Array.isArray(content.parts)) throw new ConversionUnsupportedError('contents.parts', 'expected parts');
	const texts: string[] = [];
	let image: OpenAiImageEditSpec['image'] | undefined;
	for (const part of content.parts) {
		if (!isRecord(part)) throw new ConversionUnsupportedError('contents.parts', 'expected part objects');
		if (typeof part.text === 'string') {
			checkFields(part, ['text'], 'contents.parts.');
			texts.push(part.text);
			continue;
		}
		const field = 'inlineData' in part ? 'inlineData' : 'inline_data';
		checkFields(part, [field], 'contents.parts.');
		const inline = part[field];
		if (!isRecord(inline)) throw new ConversionUnsupportedError('contents.parts.inlineData', 'expected inline data');
		const mimeField = 'mimeType' in inline ? 'mimeType' : 'mime_type';
		checkFields(inline, [mimeField, 'data'], 'contents.parts.inlineData.');
		const mimeType = inline[mimeField];
		if (typeof mimeType !== 'string' || !/^image\/(png|jpe?g|webp)$/i.test(mimeType) || typeof inline.data !== 'string' || !inline.data.trim()) {
			throw new ConversionUnsupportedError('contents.parts.inlineData', 'expected base64 PNG, JPEG or WebP image data');
		}
		if (image) throw new ConversionUnsupportedError('contents.parts.inlineData', 'multiple reference images are not supported');
		image = { mimeType, data: inline.data.trim() };
	}
	const prompt = texts.join('\n').trim();
	if (!prompt) throw new ConversionUnsupportedError('contents', 'prompt is required');
	return { prompt, image, size: imageConfigFromGenerationConfig(body.generationConfig) };
}

export function geminiImageRequestToOpenAi(body: Json): Json {
	const { prompt, image, size } = geminiImageInput(body);
	if (image) throw new ConversionUnsupportedError('contents.parts.inlineData', 'reference image editing requires an edits endpoint');
	return { prompt, n: 1, response_format: 'b64_json', ...(size ? { size } : {}) };
}

export interface OpenAiImageEditSpec {
	prompt: string;
	image: { mimeType: string; data: string };
	size?: string;
}

export function geminiImageRequestToOpenAiEdit(body: Json): OpenAiImageEditSpec {
	const { prompt, image, size } = geminiImageInput(body);
	if (!image) throw new ConversionUnsupportedError('contents.parts.inlineData', 'a reference image is required for image edit conversion');
	return { prompt, image, ...(size ? { size } : {}) };
}

function usageMetadataFromOpenAi(usage: unknown): Json | null {
	if (!isRecord(usage)) return null;
	const input = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
	const output = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
	const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {};
	const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
	const textInput = typeof inputDetails.text_tokens === 'number' ? inputDetails.text_tokens : 0;
	const imageInput = typeof inputDetails.image_tokens === 'number' ? inputDetails.image_tokens : 0;
	const textOutput = typeof outputDetails.text_tokens === 'number' ? outputDetails.text_tokens : 0;
	const imageOutput = typeof outputDetails.image_tokens === 'number' ? outputDetails.image_tokens : 0;
	const promptTokensDetails: Json[] = [];
	if (textInput > 0) promptTokensDetails.push({ modality: 'TEXT', tokenCount: textInput });
	if (imageInput > 0) promptTokensDetails.push({ modality: 'IMAGE', tokenCount: imageInput });
	const candidatesTokensDetails: Json[] = [];
	if (textOutput > 0) candidatesTokensDetails.push({ modality: 'TEXT', tokenCount: textOutput });
	if (imageOutput > 0) candidatesTokensDetails.push({ modality: 'IMAGE', tokenCount: imageOutput });
	const total = typeof usage.total_tokens === 'number' ? usage.total_tokens : input + output;
	const out: Json = {
		promptTokenCount: input,
		candidatesTokenCount: output,
		totalTokenCount: total,
	};
	if (promptTokensDetails.length > 0) out.promptTokensDetails = promptTokensDetails;
	if (candidatesTokensDetails.length > 0) out.candidatesTokensDetails = candidatesTokensDetails;
	return out;
}

const GEMINI_ERROR_STATUS: Record<number, string> = {
	400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND',
	408: 'DEADLINE_EXCEEDED', 409: 'ABORTED', 422: 'INVALID_ARGUMENT', 429: 'RESOURCE_EXHAUSTED',
	499: 'CANCELLED', 500: 'INTERNAL', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED',
};

export function geminiImageError(code: number, message: string) {
	return { error: { code, message, status: GEMINI_ERROR_STATUS[code] ?? 'UNKNOWN' } };
}

/** OpenAI Images 非流式响应 → Gemini generateContent 响应。 */
export function openAiImageResponseToGemini(payload: Json, model?: string | null): Json {
	const data = Array.isArray(payload.data) ? payload.data : [];
	if (data.length !== 1) throw new ConversionUnsupportedError('data', 'expected exactly one OpenAI output image');
	const b64 = isRecord(data[0]) && data[0].b64_json;
	if (typeof b64 !== 'string' || b64.trim() === '') {
		throw new ConversionUnsupportedError('data', 'OpenAI Images response did not include base64 image data');
	}
	const format = payload.output_format ?? 'png';
	if (format !== 'png' && format !== 'jpeg' && format !== 'webp') {
		throw new ConversionUnsupportedError('output_format', 'unknown OpenAI image format');
	}
	const parts = [{ inlineData: { mimeType: 'image/' + format, data: b64.trim() } }];
	const usageMetadata = usageMetadataFromOpenAi(payload.usage);
	const out: Json = {
		candidates: [{
			index: 0,
			content: { role: 'model', parts },
			finishReason: 'STOP',
		}],
		...(usageMetadata ? { usageMetadata } : {}),
	};
	if (model) out.modelVersion = model;
	return out;
}

/** 把 OpenAI Images 响应的 usage 还原为 Gemini usageMetadata（供计费解析）。 */
export function openAiImageUsageMetadata(payload: Json): Json | null {
	return usageMetadataFromOpenAi(payload.usage);
}

const OPENAI_IMAGE_FIELDS = ['model', 'prompt', 'n', 'size', 'quality', 'background', 'output_format', 'response_format', 'stream', 'image'];

function geminiOutputOptions(body: Json) {
	if (body.n !== undefined && body.n !== 1 && body.n !== '1') {
		throw new ConversionUnsupportedError('n', 'Gemini image conversion supports only one output image');
	}
	for (const field of ['quality', 'background']) {
		if (body[field] !== undefined && body[field] !== 'auto') {
			throw new ConversionUnsupportedError(field, 'Gemini image conversion does not support this selection');
		}
	}
	if (body.response_format !== undefined && body.response_format !== 'b64_json') {
		throw new ConversionUnsupportedError('response_format', 'Gemini image conversion returns base64 image data only');
	}
	if (body.output_format !== undefined && body.output_format !== 'png') {
		throw new ConversionUnsupportedError('output_format', 'Gemini image conversion supports only png output');
	}
	if (body.size === undefined || body.size === 'auto') return;
	const aspectRatio = typeof body.size === 'string' && GEMINI_RATIOS.get(body.size.toLowerCase());
	if (!aspectRatio) {
		throw new ConversionUnsupportedError('size', 'Gemini image conversion supports only 1024x1024, 1536x1024, or 1024x1536');
	}
	return { aspectRatio, imageSize: '1K' };
}

/** 只在 MoonLight 候选预检中约束原版生成适配器，原版仍可使用扩展参数。 */
export function validateOpenAiImageGenerationToGemini(body: Json): void {
	checkFields(body, OPENAI_IMAGE_FIELDS, '');
	if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new ConversionUnsupportedError('prompt', 'prompt is required');
	geminiOutputOptions(body);
	if (body.image !== undefined) singleDataUrl(body.image);
}

function dataUrlToInlineData(value: string): { mimeType: string; data: string } {
	const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(value);
	if (!match) {
		throw new ConversionUnsupportedError(
			'image',
			'reference image must be a base64 data URL for Gemini image conversion'
		);
	}
	const mimeType = match[1]!.trim().toLowerCase();
	if (!/^image\/(png|jpe?g|webp)$/.test(mimeType) || !match[2]!.trim()) {
		throw new ConversionUnsupportedError('image', 'reference image must be an image data URL');
	}
	return { mimeType, data: match[2]!.trim() };
}

function singleDataUrl(raw: unknown) {
	const items = Array.isArray(raw) ? raw : [raw];
	if (items.length !== 1 || typeof items[0] !== 'string') {
		throw new ConversionUnsupportedError('image', 'Gemini image conversion requires exactly one reference image data URL');
	}
	return dataUrlToInlineData(items[0].trim());
}

function referenceImageFromOpenAiEdit(edit: NormalizedImageEditRequest) {
	if (edit.payloadMode === 'json') {
		return singleDataUrl(edit.jsonBody?.images ?? edit.jsonBody?.image);
	}
	if (edit.images.length !== 1) {
		throw new ConversionUnsupportedError('images', 'Gemini image edit conversion supports exactly one reference image');
	}
	const image = edit.images[0]!;
	return { mimeType: image.mimeType, data: Buffer.from(image.bytes).toString('base64') };
}

/** 校验 OpenAI Images edits 请求能否等价转换为 Gemini generateContent 参考图编辑。 */
export function openAiImageEditToGeminiBody(edit: NormalizedImageEditRequest): Json {
	if (edit.mask) throw new ConversionUnsupportedError('mask', 'mask is not supported by Gemini image edit conversion');
	const imageConfig = geminiOutputOptions(edit);
	if (edit.output_compression !== undefined) {
		throw new ConversionUnsupportedError('output_compression', 'Gemini image edit conversion does not support output compression');
	}
	if (edit.moderation !== undefined) throw new ConversionUnsupportedError('moderation', 'Gemini image edit conversion does not support moderation');
	if (edit.user !== undefined) throw new ConversionUnsupportedError('user', 'Gemini image edit conversion does not support user');
	if (edit.extra && Object.keys(edit.extra).length > 0) {
		const field = Object.keys(edit.extra)[0]!;
		throw new ConversionUnsupportedError(field, 'Gemini image edit conversion does not support this field');
	}
	const prompt = edit.prompt.trim();
	if (!prompt) throw new ConversionUnsupportedError('prompt', 'prompt is required');
	const image = referenceImageFromOpenAiEdit(edit);
	return {
		contents: [{
			role: 'user',
			parts: [
				{ text: prompt },
				{ inlineData: image },
			],
		}],
		generationConfig: {
			responseModalities: ['TEXT', 'IMAGE'],
			...(imageConfig ? { imageConfig } : {}),
		},
	};
}

export function validateOpenAiImageEditToGemini(edit: unknown, fields?: Json): void {
	// 归一化可能合并多种图片字段，或跳过 JSON 遮罩等参数，须先检查原始输入。
	if (fields) {
		checkFields(fields, [...OPENAI_IMAGE_FIELDS, 'images', 'image[]'], '');
		geminiOutputOptions(fields);
		const references = ['image', 'images', 'image[]'].filter((key) => key in fields);
		if (references.length !== 1) throw new ConversionUnsupportedError('image', 'expected one reference image field');
		const raw = fields[references[0]!];
		if (Array.isArray(raw) && raw.length !== 1) {
			throw new ConversionUnsupportedError('image', 'expected one reference image');
		}
	}
	if (edit == null || typeof edit !== 'object' || Array.isArray(edit)) {
		throw new ConversionUnsupportedError('edit', 'expected an image edit request');
	}
	openAiImageEditToGeminiBody(edit as NormalizedImageEditRequest);
}
