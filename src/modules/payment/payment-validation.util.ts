import ApiError from '../../utils/apiError';
import { normalizeCurrency, roundMoney } from '../../utils/money';

/** Reads the amount and currency from the gateway's verified answer. */
export function parsePaidAmount(rawAmount: unknown, rawCurrency: unknown): { amount: number; currency: string } {
    const value = Number(rawAmount);
    if (!Number.isFinite(value) || roundMoney(value) <= 0) {
        throw new ApiError(400, 'Invalid payment amount received from gateway');
    }
    const currency = normalizeCurrency(rawCurrency);
    if (!currency) throw new ApiError(400, 'Invalid payment currency received from gateway');
    return { amount: roundMoney(value), currency };
}
