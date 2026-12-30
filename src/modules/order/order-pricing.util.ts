import type { ICurrencyPricing, IPricingDetail } from '../product/product.interface';

type PricingCycleKey = Exclude<keyof ICurrencyPricing, 'currency'>;

const PRICING_KEYS: Record<string, PricingCycleKey> = {
    monthly: 'monthly',
    quarterly: 'quarterly',
    semiannually: 'semiAnnually',
    annually: 'annually',
    biennially: 'biennially',
    triennially: 'triennially',
};

/** Services store "semiannually" while product pricing uses "semiAnnually". */
export function getPricingCycleKey(billingCycle: unknown): PricingCycleKey | undefined {
    return PRICING_KEYS[String(billingCycle ?? '').trim().toLowerCase()];
}

export function getCyclePricing(currencyPricing: any, billingCycle: unknown): IPricingDetail | undefined {
    const key = getPricingCycleKey(billingCycle);
    return key ? currencyPricing?.[key] : undefined;
}

/**
 * Price charged on renewal. The product form saves 0 when no renewal price was entered,
 * so 0 means "renews at the normal price".
 */
export function getRenewalPrice(renewPrice: unknown, regularPrice: unknown): number {
    const renewal = Number(renewPrice);
    if (Number.isFinite(renewal) && renewal > 0) return renewal;
    const regular = Number(regularPrice);
    return Number.isFinite(regular) && regular > 0 ? regular : 0;
}
