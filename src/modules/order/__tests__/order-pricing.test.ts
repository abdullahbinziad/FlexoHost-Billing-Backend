import { getCyclePricing, getRenewalPrice } from '../order-pricing.util';

const detail = (price: number) => ({ price, setupFee: 0, renewPrice: 0, enable: true });

describe('order pricing', () => {
    it.each(['semiannually', 'semiAnnually'])('finds the six-month price for %s', (cycle) => {
        expect(getCyclePricing({ semiAnnually: detail(600) }, cycle)?.price).toBe(600);
    });

    it('returns nothing for a missing or unknown cycle', () => {
        expect(getCyclePricing({ monthly: detail(1) }, 'annually')).toBeUndefined();
        expect(getCyclePricing({ currency: 'BDT' }, 'currency')).toBeUndefined();
        expect(getCyclePricing(undefined, 'monthly')).toBeUndefined();
    });

    it('renews at renewPrice, or the normal price when it was left at 0', () => {
        expect(getRenewalPrice(5000, 1000)).toBe(5000);
        expect(getRenewalPrice(0, 1000)).toBe(1000);
        expect(getRenewalPrice(undefined, undefined)).toBe(0);
    });
});
