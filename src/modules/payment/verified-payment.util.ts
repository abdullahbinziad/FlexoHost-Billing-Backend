import ApiError from '../../utils/apiError';

/**
 * Helpers that interpret the gateway's own (server-to-server) answer.
 * Never pass callback/IPN request data here: anyone on the internet can send that.
 */

const SUCCESS_STATUSES = ['VALID', 'VALIDATED'];

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
const currencyCode = (value: unknown): string => text(value).toUpperCase();

export function isGatewaySuccessStatus(status: unknown): boolean {
    return SUCCESS_STATUSES.includes(text(status).toUpperCase());
}

/**
 * The validation API returns one flat object. The transaction query API returns a list of
 * attempts for the same tran_id, where an earlier attempt may have failed.
 */
export function pickGatewayTransaction(payload: any): Record<string, any> | null {
    if (!payload || typeof payload !== 'object') return null;
    if (Array.isArray(payload.element)) {
        const attempts = payload.element.filter((row: any) => row && typeof row === 'object');
        return attempts.find((row: any) => isGatewaySuccessStatus(row.status)) ?? attempts[0] ?? null;
    }
    return payload;
}

/** Invoice id embedded in the transaction id we generated (TRX_{invoiceId}_{timestamp}). */
export function invoiceIdFromTransactionId(tranId: unknown): string {
    const match = /^TRX_([a-f\d]{24})_\d+$/i.exec(text(tranId));
    return match ? match[1] : '';
}

/**
 * Amount and currency the customer paid. SSLCommerz settles in BDT (`amount`/`currency`) and
 * reports what we originally requested in `currency_amount`/`currency_type`.
 */
export function resolvePaidAmount(
    transaction: Record<string, any>,
    invoiceCurrency: string
): { amount: unknown; currency: string } {
    const expected = currencyCode(invoiceCurrency);
    if (currencyCode(transaction.currency_type) === expected && text(transaction.currency_amount)) {
        return { amount: transaction.currency_amount, currency: expected };
    }
    return {
        amount: transaction.amount,
        currency: currencyCode(transaction.currency) || currencyCode(transaction.currency_type),
    };
}

/** Throws unless the verified transaction belongs to the transaction the callback was about. */
export function assertSameTransaction(verifiedTranId: unknown, callbackTranId: unknown): void {
    const claimed = text(callbackTranId);
    if (claimed && claimed !== text(verifiedTranId)) {
        throw new ApiError(400, 'Transaction ID does not match the verified payment');
    }
}
