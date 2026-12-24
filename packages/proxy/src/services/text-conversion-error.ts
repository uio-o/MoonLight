/**
 * 文本协议转换无法保持语义时抛出的显式错误。
 *
 * 转换器不得静默丢弃会影响请求语义的字段；调用方把该错误转换为 400
 * `gateway.invalid_request`，且不触发故障切换或上游出站。
 */
export class ConversionUnsupportedError extends Error {
	readonly field: string;
	readonly reason: string;

	constructor(field: string, reason: string) {
		super(`Cannot convert field "${field}" without losing semantics: ${reason}`);
		this.name = 'ConversionUnsupportedError';
		this.field = field;
		this.reason = reason;
	}
}
