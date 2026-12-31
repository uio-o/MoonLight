import { GATEWAY_SUPPORTED_BILLING_CURRENCIES } from '@octafuse/core/lib/billing-currency';
import { roundGatewayMoney } from '@octafuse/core/lib/money-precision';

export type WalletQuote = { unit: string | null; rate: number | null; rateUpdatedAt: string | null };
export type ReceiptConversion = {
	version: 1;
	currency: string;
	unit: string;
	originalAmount: number;
	convertedAmount: number;
	direction: 'identity' | 'USD_CNY' | 'CNY_USD';
	rate: number | null;
	rateSource: 'USD_TO_CNY_RATE' | null;
	rateUpdatedAt: string | null;
	credits: number;
	bonus: number;
	unitPrice: number | null;
	convertedUnitPrice: number | null;
};

export const walletCurrencies: readonly string[] = GATEWAY_SUPPORTED_BILLING_CURRENCIES;

export function validWalletAmount(value: number, signed = false) {
	return Number.isFinite(value) && (signed || value >= 0) && Math.abs(value) < 1e9 && roundGatewayMoney(value) === value;
}

export function walletReceiptPreview(unit: string | null, currency: string, credits: number, bonus: number,
	creditsMode: 'converted' | 'manual', conversion: ReceiptConversion | null) {
	return { unit, currency, credits, bonus, creditsMode, conversion };
}

export function walletConversion(amount: number, currency: string, quote: WalletQuote, credits: number, bonus: number): ReceiptConversion | null {
	const { unit } = quote;
	if (!unit || !walletCurrencies.includes(currency) || !walletCurrencies.includes(unit) ||
		![amount, credits, bonus].every(value => validWalletAmount(value))) return null;
	const cross = currency !== unit;
	const rate = cross ? quote.rate : null;
	if (cross && (rate == null || !Number.isFinite(rate) || rate <= 0 || rate >= 100)) return null;
	const direction = !cross ? 'identity' : currency === 'USD' ? 'USD_CNY' : 'CNY_USD';
	const raw = rate == null ? amount : direction === 'USD_CNY' ? amount * rate : amount / rate;
	if (!Number.isFinite(raw) || raw >= 1e9) return null;
	const convertedAmount = roundGatewayMoney(raw);
	if (!validWalletAmount(convertedAmount)) return null;
	const total = roundGatewayMoney(credits + bonus);
	return {
		version: 1, currency, unit, originalAmount: amount, convertedAmount, direction, rate,
		rateSource: cross ? 'USD_TO_CNY_RATE' : null, rateUpdatedAt: cross ? quote.rateUpdatedAt : null,
		credits, bonus, unitPrice: total > 0 ? roundGatewayMoney(amount / total) : null,
		convertedUnitPrice: total > 0 ? roundGatewayMoney(convertedAmount / total) : null,
	};
}
