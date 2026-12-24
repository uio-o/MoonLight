/**
 * Gemini generateContent 图片请求 → OpenAI Images generations 的兼容转换（PRD 1.2 C2）。
 *
 * 首期只覆盖非流式文生图：Gemini 客户端提交 contents 文本与 generationConfig，
 * 网关转成 OpenAI Images JSON 发往已映射的上游；响应中的 b64_json 再还原成 Gemini candidates。
 * 参考图编辑、Mask、流式与无法映射的尺寸/比例在出站前明确拒绝。
 */
import { ConversionUnsupportedError } from './text-conversion-error';
import type { NormalizedImageEditRequest } from './egress/openai-images-driver';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkFields(value: Json, allowed: readonly string[], path: string): void {
	for (const field of Object.keys(value)) {
		if (!allowed.includes(field)) {
			throw new ConversionUnsupportedError(`${path}${field}`, 'not supported by Gemini to OpenAI Images conversion');
		}
	}
}

const OPENAI_SIZES: Record<string, string> = {
	'1:1': '1024x1024',
	'3:2': '1536x1024',
	'2:3': '1024x1536',
};

function promptFromContents(contents: unknown): string {
	if (!Array.isArray(contents) || contents.length === 0) {
		throw new ConversionUnsupportedError('contents', 'expected at least one content entry');
	}
	const texts: string[] = [];
	for (const rawContent of contents) {
		const content = rawContent as Json;
		if (!isRecord(content)) throw new ConversionUnsupportedError('contents', 'expected content objects');
		checkFields(content, ['role', 'parts'], 'contents.');
		if (!Array.isArray(content.parts)) throw new ConversionUnsupportedError('contents.parts', 'expected parts');
		for (const rawPart of content.parts) {
			if (!isRecord(rawPart)) throw new ConversionUnsupportedError('contents.parts', 'expected part objects');
			if (typeof rawPart.text === 'string') {
				texts.push(rawPart.text);
				continue;
			}
			if (rawPart.inlineData !== undefined || rawPart.inline_data !== undefined) {
				throw new ConversionUnsupportedError(
					'contents.parts.inlineData',
					'reference image editing is not supported by Gemini to OpenAI Images conversion'
				);
			}
			if (rawPart.fileData !== undefined || rawPart.file_data !== undefined) {
				throw new ConversionUnsupportedError(
					'contents.parts.fileData',
					'file reference images are not supported by Gemini to OpenAI Images conversion'
				);
			}
			throw new ConversionUnsupportedError('contents.parts', 'unsupported Gemini content part');
		}
	}
	const prompt = texts.join('\n').trim();
	if (!prompt) throw new ConversionUnsupportedError('contents', 'prompt is required');
	return prompt;
}

function imageConfigFromGenerationConfig(value: unknown): { size?: string; n: number } {
	if (value === undefined) return { n: 1 };
	const config = value as Json;
	if (!isRecord(config)) throw new ConversionUnsupportedError('generationConfig', 'expected an object');
	checkFields(config, ['responseModalities', 'candidateCount', 'imageConfig'], 'generationConfig.');
	if (config.responseModalities !== undefined) {
		if (!Array.isArray(config.responseModalities) || !config.responseModalities.includes('IMAGE')) {
			throw new ConversionUnsupportedError('generationConfig.responseModalities', 'IMAGE output is required');
		}
	}
	let n = 1;
	if (config.candidateCount !== undefined) {
		if (typeof config.candidateCount !== 'number' || !Number.isInteger(config.candidateCount) || config.candidateCount < 1) {
			throw new ConversionUnsupportedError('generationConfig.candidateCount', 'expected a positive integer');
		}
		n = config.candidateCount;
	}
	let size: string | undefined;
	if (config.imageConfig !== undefined) {
		const imageConfig = config.imageConfig as Json;
		if (!isRecord(imageConfig)) throw new ConversionUnsupportedError('generationConfig.imageConfig', 'expected an object');
		checkFields(imageConfig, ['aspectRatio', 'imageSize'], 'generationConfig.imageConfig.');
		if (imageConfig.imageSize !== undefined) {
			const tier = typeof imageConfig.imageSize === 'string' ? imageConfig.imageSize.toUpperCase() : '';
			if (tier !== '1K' && tier !== '2K') {
				throw new ConversionUnsupportedError(
					'generationConfig.imageConfig.imageSize',
					'OpenAI Images conversion supports only 1K or 2K output'
				);
			}
		}
		if (imageConfig.aspectRatio !== undefined) {
			const ratio = typeof imageConfig.aspectRatio === 'string' ? imageConfig.aspectRatio : '';
			size = OPENAI_SIZES[ratio];
			if (!size) {
				throw new ConversionUnsupportedError(
					'generationConfig.imageConfig.aspectRatio',
					'OpenAI Images conversion supports only 1:1, 3:2, or 2:3'
				);
			}
		} else if (imageConfig.imageSize !== undefined) {
			size = '1024x1024';
		}
	}
	return { size, n };
}

/** Gemini generateContent 请求体 → OpenAI Images generations 请求体（不含 model）。 */
export function geminiImageRequestToOpenAi(body: Json): Json {
	checkFields(body, ['contents', 'generationConfig', 'model'], '');
	if (body.model !== undefined && typeof body.model !== 'string') {
		throw new ConversionUnsupportedError('model', 'expected a string');
	}
	const prompt = promptFromContents(body.contents);
	const { size, n } = imageConfigFromGenerationConfig(body.generationConfig);
	const out: Json = { prompt, n, response_format: 'b64_json' };
	if (size) out.size = size;
	return out;
}

/** 转换前校验：错误统一为 ConversionUnsupportedError，便于选路阶段跳过不兼容资源。 */
export function validateGeminiToOpenAiImageRequest(body: Json): void {
	geminiImageRequestToOpenAi(body);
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

/** OpenAI Images 非流式响应 → Gemini generateContent 响应。 */
export function openAiImageResponseToGemini(payload: Json, model?: string | null): Json {
	const data = Array.isArray(payload.data) ? payload.data : [];
	const parts: Json[] = [];
	for (const raw of data) {
		const item = isRecord(raw) ? raw : {};
		const b64 = item.b64_json;
		if (typeof b64 !== 'string' || b64.trim() === '') {
			throw new ConversionUnsupportedError('data', 'OpenAI Images response did not include base64 image data');
		}
		parts.push({ inlineData: { mimeType: 'image/png', data: b64.trim() } });
	}
	if (parts.length === 0) {
		throw new ConversionUnsupportedError('data', 'OpenAI Images response did not include any image');
	}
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

/* ------------------------------------------------------------------ *
 * 参考图编辑：OpenAI Images edits ↔ Gemini generateContent
 * ------------------------------------------------------------------ */

const OPENAI_EDIT_SIZE_TO_GEMINI: Record<string, { aspectRatio: string; imageSize: string }> = {
	'1024x1024': { aspectRatio: '1:1', imageSize: '1K' },
	'1536x1024': { aspectRatio: '3:2', imageSize: '1K' },
	'1024x1536': { aspectRatio: '2:3', imageSize: '1K' },
};

const GEMINI_EDIT_RATIO_TO_OPENAI_SIZE: Record<string, string> = {
	'1:1': '1024x1024',
	'3:2': '1536x1024',
	'2:3': '1024x1536',
};

function dataUrlToInlineData(value: string): { mimeType: string; data: string } {
	const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(value);
	if (!match) {
		throw new ConversionUnsupportedError(
			'image',
			'reference image must be a base64 data URL for Gemini image edit conversion'
		);
	}
	const mimeType = match[1]!.trim().toLowerCase();
	if (!mimeType.startsWith('image/')) {
		throw new ConversionUnsupportedError('image', 'reference image must be an image data URL');
	}
	return { mimeType, data: match[2]!.trim() };
}

function referenceImagesFromOpenAiEdit(edit: NormalizedImageEditRequest): Array<{ mimeType: string; data: string }> {
	if (edit.payloadMode === 'json') {
		const raw = edit.jsonBody?.images ?? edit.jsonBody?.image;
		if (raw == null) throw new ConversionUnsupportedError('images', 'a reference image is required');
		const items = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
		if (!items) throw new ConversionUnsupportedError('images', 'expected a data URL or an array of data URLs');
		if (items.length !== 1) {
			throw new ConversionUnsupportedError('images', 'Gemini image edit conversion supports exactly one reference image');
		}
		const url = items[0];
		if (typeof url !== 'string') throw new ConversionUnsupportedError('images', 'expected a data URL string');
		return [dataUrlToInlineData(url.trim())];
	}
	if (edit.images.length !== 1) {
		throw new ConversionUnsupportedError('images', 'Gemini image edit conversion supports exactly one reference image');
	}
	const image = edit.images[0]!;
	return [{ mimeType: image.mimeType, data: Buffer.from(image.bytes).toString('base64') }];
}

/** 校验 OpenAI Images edits 请求能否等价转换为 Gemini generateContent 参考图编辑。 */
export function openAiImageEditToGeminiBody(edit: NormalizedImageEditRequest): Json {
	if (edit.mask) throw new ConversionUnsupportedError('mask', 'mask is not supported by Gemini image edit conversion');
	if (edit.n !== 1) throw new ConversionUnsupportedError('n', 'Gemini image edit conversion supports only one output image');
	if (edit.background !== undefined && edit.background !== 'auto') {
		throw new ConversionUnsupportedError('background', 'Gemini image edit conversion does not support background selection');
	}
	if (edit.quality !== undefined && edit.quality !== 'auto') {
		throw new ConversionUnsupportedError('quality', 'Gemini image edit conversion does not support quality selection');
	}
	if (edit.response_format !== undefined && edit.response_format !== 'b64_json') {
		throw new ConversionUnsupportedError('response_format', 'Gemini image edit conversion returns base64 image data only');
	}
	if (edit.output_format !== undefined && edit.output_format !== 'png') {
		throw new ConversionUnsupportedError('output_format', 'Gemini image edit conversion supports only png output');
	}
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
	const images = referenceImagesFromOpenAiEdit(edit);
	let imageConfig: Json | undefined;
	if (edit.size !== undefined && edit.size !== '' && edit.size.toLowerCase() !== 'auto') {
		imageConfig = OPENAI_EDIT_SIZE_TO_GEMINI[edit.size.trim().toLowerCase()];
		if (!imageConfig) {
			throw new ConversionUnsupportedError(
				'size',
				'Gemini image edit conversion supports only 1024x1024, 1536x1024, or 1024x1536'
			);
		}
	}
	return {
		contents: [{
			role: 'user',
			parts: [
				{ text: prompt },
				...images.map((image) => ({ inlineData: { mimeType: image.mimeType, data: image.data } })),
			],
		}],
		generationConfig: {
			responseModalities: ['TEXT', 'IMAGE'],
			...(imageConfig ? { imageConfig } : {}),
		},
	};
}

export function validateOpenAiImageEditToGemini(edit: unknown): void {
	if (edit == null || typeof edit !== 'object' || Array.isArray(edit)) {
		throw new ConversionUnsupportedError('edit', 'expected an image edit request');
	}
	openAiImageEditToGeminiBody(edit as NormalizedImageEditRequest);
}

export interface OpenAiImageEditSpec {
	prompt: string;
	image: { mimeType: string; data: string };
	size?: string;
}

/** Gemini generateContent 参考图编辑请求 → OpenAI Images edits 规格。 */
export function geminiImageRequestToOpenAiEdit(body: Json): OpenAiImageEditSpec {
	checkFields(body, ['contents', 'generationConfig', 'model'], '');
	if (!Array.isArray(body.contents) || body.contents.length === 0) {
		throw new ConversionUnsupportedError('contents', 'expected at least one content entry');
	}
	const texts: string[] = [];
	const images: Array<{ mimeType: string; data: string }> = [];
	for (const rawContent of body.contents) {
		if (!isRecord(rawContent)) throw new ConversionUnsupportedError('contents', 'expected content objects');
		checkFields(rawContent, ['role', 'parts'], 'contents.');
		if (!Array.isArray(rawContent.parts)) throw new ConversionUnsupportedError('contents.parts', 'expected parts');
		for (const rawPart of rawContent.parts) {
			if (!isRecord(rawPart)) throw new ConversionUnsupportedError('contents.parts', 'expected part objects');
			if (typeof rawPart.text === 'string') {
				texts.push(rawPart.text);
				continue;
			}
			const inline = rawPart.inlineData ?? rawPart.inline_data;
			if (inline !== undefined) {
				if (!isRecord(inline)) throw new ConversionUnsupportedError('contents.parts.inlineData', 'expected inline data');
				const mimeType = inline.mimeType ?? inline.mime_type;
				const data = inline.data;
				if (typeof mimeType !== 'string' || typeof data !== 'string' || !mimeType.startsWith('image/') || data.trim() === '') {
					throw new ConversionUnsupportedError('contents.parts.inlineData', 'expected base64 image inline data');
				}
				images.push({ mimeType, data: data.trim() });
				continue;
			}
			if (rawPart.fileData !== undefined || rawPart.file_data !== undefined) {
				throw new ConversionUnsupportedError('contents.parts.fileData', 'file reference images are not supported');
			}
			throw new ConversionUnsupportedError('contents.parts', 'unsupported Gemini content part');
		}
	}
	if (images.length === 0) {
		throw new ConversionUnsupportedError('contents.parts.inlineData', 'a reference image is required for image edit conversion');
	}
	if (images.length > 1) {
		throw new ConversionUnsupportedError('contents.parts.inlineData', 'multiple reference images are not supported by OpenAI Images edit conversion');
	}
	const prompt = texts.join('\n').trim();
	if (!prompt) throw new ConversionUnsupportedError('contents', 'prompt is required');
	let size: string | undefined;
	if (body.generationConfig !== undefined) {
		const config = body.generationConfig as Json;
		if (!isRecord(config)) throw new ConversionUnsupportedError('generationConfig', 'expected an object');
		checkFields(config, ['responseModalities', 'candidateCount', 'imageConfig'], 'generationConfig.');
		if (config.responseModalities !== undefined) {
			if (!Array.isArray(config.responseModalities) || !config.responseModalities.includes('IMAGE')) {
				throw new ConversionUnsupportedError('generationConfig.responseModalities', 'IMAGE output is required');
			}
		}
		if (config.candidateCount !== undefined && config.candidateCount !== 1) {
			throw new ConversionUnsupportedError('generationConfig.candidateCount', 'OpenAI Images edit conversion supports only one output image');
		}
		if (config.imageConfig !== undefined) {
			const imageConfig = config.imageConfig as Json;
			if (!isRecord(imageConfig)) throw new ConversionUnsupportedError('generationConfig.imageConfig', 'expected an object');
			checkFields(imageConfig, ['aspectRatio', 'imageSize'], 'generationConfig.imageConfig.');
			if (imageConfig.imageSize !== undefined) {
				const tier = typeof imageConfig.imageSize === 'string' ? imageConfig.imageSize.toUpperCase() : '';
				if (tier !== '1K') {
					throw new ConversionUnsupportedError('generationConfig.imageConfig.imageSize', 'OpenAI Images edit conversion supports only 1K output');
				}
			}
			if (imageConfig.aspectRatio !== undefined) {
				const ratio = typeof imageConfig.aspectRatio === 'string' ? imageConfig.aspectRatio : '';
				size = GEMINI_EDIT_RATIO_TO_OPENAI_SIZE[ratio];
				if (!size) {
					throw new ConversionUnsupportedError(
						'generationConfig.imageConfig.aspectRatio',
						'OpenAI Images edit conversion supports only 1:1, 3:2, or 2:3'
					);
				}
			} else if (imageConfig.imageSize !== undefined) {
				size = '1024x1024';
			}
		}
	}
	return { prompt, image: images[0]!, ...(size ? { size } : {}) };
}

export function validateGeminiToOpenAiImageEditRequest(body: Json): void {
	geminiImageRequestToOpenAiEdit(body);
}
