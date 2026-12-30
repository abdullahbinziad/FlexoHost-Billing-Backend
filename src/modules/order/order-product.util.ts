import type { ClientSession } from 'mongoose';
import ApiError from '../../utils/apiError';
import Product from '../product/product.model';
import OrderItem from './order-item.model';

/** Reserve stock inside the order transaction. A product without a stock number is unlimited. */
export async function takeStock(product: any, qty: number, session: ClientSession): Promise<void> {
    if (typeof product?.stock !== 'number') return;
    const taken = await Product.updateOne(
        { _id: product._id, stock: { $gte: qty } },
        { $inc: { stock: -qty } },
        { session }
    );
    if (taken.modifiedCount === 0) throw new ApiError(409, `${product.name} is out of stock`);
}

/** Give reserved stock back when an ordered service is cancelled before it was set up. */
export async function releaseStock(orderItemId: unknown, direction: 1 | -1 = 1): Promise<void> {
    const item: any = await OrderItem.findById(orderItemId).select('productId qty').lean();
    if (!item?.productId) return;
    await Product.updateOne(
        { _id: item.productId, stock: { $type: 'number', ...(direction < 0 && { $gte: item.qty || 1 }) } },
        { $inc: { stock: direction * (item.qty || 1) } }
    );
}

const normalizeTerm = (value: unknown): string => String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
const normalizeTld = (value: unknown): string => String(value ?? '').trim().toLowerCase().replace(/^\.?/, '.');

/**
 * Does this product include the domain for free? Only a new one-year registration together with
 * the hosting, for the billing cycles and extensions chosen in the product settings.
 */
export function getFreeDomainType(
    product: any,
    billingCycle: string | undefined,
    tld: string,
    period: string,
    isRegister: boolean
): 'once' | 'recurring' | undefined {
    const rule = product?.freeDomain;
    if (!rule?.enabled || !['once', 'recurring'].includes(rule.type)) return undefined;
    if (!isRegister || period !== '1') return undefined;
    if (!(rule.paymentTerms || []).some((term: unknown) => normalizeTerm(term) === normalizeTerm(billingCycle))) return undefined;
    if (!(rule.tlds || []).some((entry: unknown) => normalizeTld(entry) === normalizeTld(tld))) return undefined;
    return rule.type;
}
