/**
 * Money helpers. Amounts are stored as decimals in the older collections and as integer
 * minor units (paisa, cents) in the ledger and wallets, so sums never pick up float noise.
 */
export const roundMoney = (value: unknown): number => fromMinor(toMinor(value));

export function toMinor(value: unknown): number {
    const amount = Number(value ?? 0);
    if (!Number.isFinite(amount)) throw new Error('Invalid money amount');
    return Math.sign(amount) * Math.round(Math.abs(amount) * 100 + 1e-6);
}

export const fromMinor = (minor: number): number => minor / 100;

export const normalizeCurrency = (value: unknown): string =>
    typeof value === 'string' ? value.trim().toUpperCase() : '';
