import type { UsageFromStream } from './proxy';

const TOKENS_PER_MILLION = 1_000_000;

/**
 * 根据 token 数量与模型单价（每百万 token）计算原始成本；纯本地计算，不采用上游账单字段。
 */
export function computeMeteredCost(
	usage: UsageFromStream,
	input_price: number | null,
	output_price: number | null,
	cache_read_price: number | null,
	cache_write_price: number | null
): number {
	const inputPrice = input_price ?? 0;
	const outputPrice = output_price ?? 0;
	const cacheReadPrice = cache_read_price ?? inputPrice;
	const cacheWritePrice = cache_write_price ?? inputPrice;
	const regularInput = usage.input_tokens - usage.cache_read_tokens - usage.cache_write_tokens;
	return (
		(regularInput * inputPrice +
			usage.cache_read_tokens * cacheReadPrice +
			usage.cache_write_tokens * cacheWritePrice +
			usage.output_tokens * outputPrice) /
		TOKENS_PER_MILLION
	);
}
