import Invoice from '../../src/modules/invoice/invoice.model';
import { OrderStatus } from '../../src/modules/order/order.interface';
import Order from '../../src/modules/order/order.model';
import { orderService } from '../../src/modules/order/order.service';
import Product from '../../src/modules/product/product.model';
import { settlementService } from '../../src/modules/billing/settlement.service';
import ProvisioningJob from '../../src/modules/services/models/provisioning-job.model';
import Service from '../../src/modules/services/service.model';
import { createClient, createProduct, createTld, daysFromNow, fresh, settle, useDatabase, useWhm } from './helpers/world';

useDatabase();
let world: Awaited<ReturnType<typeof useWhm>>;
beforeEach(async () => { world = await useWhm(); });
afterEach(() => jest.restoreAllMocks());

let n = 0;
async function placeOrder(product: any, extra: Record<string, unknown> = {}, customer?: any) {
    const { user } = customer ?? (await createClient());
    const domainName = `shop${(n += 1)}${Date.now().toString(36)}.com`;
    await orderService.createOrder(
        {
            productId: product._id.toString(), billingCycle: 'monthly', currency: 'BDT', client: { type: 'existing', clientId: user._id.toString() },
            domain: { action: 'use-owned', ownDomain: { domainName } }, paymentMethod: 'sslcommerz', ...extra,
        },
        user._id.toString()
    );
    const order = (await Order.findOne({ userId: user._id }).sort({ createdAt: -1 }))!;
    return { order, user, domainName, invoice: (await Invoice.findById(order.invoiceId))! };
}
const pay = async (invoice: any) => {
    await settlementService.recordPayment({ invoiceId: invoice._id.toString(), amount: invoice.balanceDue, currency: 'BDT', gateway: 'sslcommerz', externalTransactionId: `T${invoice._id}`, source: 'webhook' });
    await settle();
};
const serviceOf = (order: any, type = 'HOSTING') => Service.findOne({ orderId: order._id, type }).lean();
const retryNow = async () => { await ProvisioningJob.updateMany({ status: 'QUEUED' }, { $set: { nextAttemptAt: new Date() } }); await settle(); };

describe('paid order', () => {
    it('is set up, starts its period at the payment and becomes active', async () => {
        const { order, invoice, domainName } = await placeOrder(await createProduct());
        await Service.updateMany({ orderId: order._id }, { $set: { nextDueDate: daysFromNow(5) } }); // paid long after ordering
        await pay(invoice);
        expect(await serviceOf(order)).toMatchObject({ status: 'ACTIVE' });
        expect((await serviceOf(order))!.nextDueDate.getTime()).toBeGreaterThan(daysFromNow(27).getTime());
        expect([...world.whm.accounts.values()].map((account) => account.domain)).toEqual([domainName]);
        expect(await fresh(order)).toMatchObject({ status: 'ACTIVE' });
    });

    it('stays in processing while WHM fails and is finished by a retry', async () => {
        const { order, invoice } = await placeOrder(await createProduct());
        world.whm.fail = 'WHM is down';
        await pay(invoice);
        expect((await fresh(order)).status).toBe('PROCESSING');
        expect((await serviceOf(order))!.status).not.toBe('ACTIVE');
        world.whm.fail = undefined;
        await retryNow();
        expect(await serviceOf(order)).toMatchObject({ status: 'ACTIVE' });
        expect((await fresh(order)).status).toBe('ACTIVE');
    });

    it('recognises its own account after a lost answer', async () => {
        const { order, invoice } = await placeOrder(await createProduct());
        world.whm.loseCreateAnswer = true;
        await pay(invoice);
        await retryNow();
        expect(await serviceOf(order)).toMatchObject({ status: 'ACTIVE' });
        expect(world.whm.accounts.size).toBe(1);
    });

    it('never takes over an account of somebody else with the same domain', async () => {
        const { order, invoice, domainName } = await placeOrder(await createProduct());
        world.whm.accounts.set('someoneelse', { domain: domainName, suspended: false, password: 'secret' });
        await pay(invoice);
        await retryNow();
        expect((await serviceOf(order))!.status).not.toBe('ACTIVE');
        expect(world.whm.accounts.get('someoneelse')!.password).toBe('secret');
    });
});

describe('cancelled order', () => {
    it('closes the invoice and services, gives stock back, and can be opened again', async () => {
        const product = await createProduct({ stock: 1 });
        const { order, invoice } = await placeOrder(product);
        expect((await fresh(product)).stock).toBe(0);
        await expect(placeOrder(product)).rejects.toThrow(/out of stock/);

        await orderService.updateOrderStatus(order._id.toString(), OrderStatus.CANCELLED);
        await settle();
        expect(await fresh(invoice)).toMatchObject({ status: 'CANCELLED' });
        expect(await serviceOf(order)).toMatchObject({ status: 'CANCELLED' });
        expect((await fresh(product)).stock).toBe(1);

        await orderService.updateOrderStatus(order._id.toString(), OrderStatus.PENDING_PAYMENT);
        await settle();
        expect(await fresh(invoice)).toMatchObject({ status: 'UNPAID' });
        expect(await serviceOf(order)).toMatchObject({ status: 'PENDING' });
        expect((await fresh(product)).stock).toBe(0);
    });

    it('sells the last item only once', async () => {
        const product = await createProduct({ stock: 1 });
        const customers = await Promise.all([1, 2, 3].map(() => createClient()));
        const results = await Promise.allSettled(customers.map((customer) => placeOrder(product, {}, customer)));
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect((await Product.findById(product._id).lean())!.stock).toBe(0);
    });
});

describe('prices', () => {
    const registration = (domainName: string, period = 1) => ({ action: 'register', registration: { domainName, tld: '.com', period } });

    it('gives the domain for free only for the chosen cycle', async () => {
        await createTld('.com');
        const product = await createProduct({ freeDomain: { enabled: true, type: 'once', paymentTerms: ['Annually'], tlds: ['.com'] } });
        const yearly = await placeOrder(product, { billingCycle: 'annually', domain: registration('free-one.com') });
        expect(yearly.invoice.total).toBe(5000);
        expect((await serviceOf(yearly.order, 'DOMAIN'))).toMatchObject({ meta: { freeDomain: 'once' }, priceSnapshot: { recurring: 1500 } });
        const monthly = await placeOrder(product, { domain: registration('not-free.com') });
        expect(monthly.invoice.total).toBe(1700);
        const twoYears = await placeOrder(product, { billingCycle: 'annually', domain: registration('two-years.com', 2) });
        expect(twoYears.invoice.total).toBe(6200);
        const movedIn = await placeOrder(product, { billingCycle: 'annually', domain: { action: 'transfer', transfer: { domainName: 'moved-in.com', tld: '.com', eppCode: 'EPP-1' } } });
        expect(movedIn.invoice.total).toBe(5000);
    });

    it('sets up an order that costs nothing', async () => {
        const zero = { price: 0, setupFee: 0, renewPrice: 0, enable: true };
        const product = await createProduct({
            paymentType: 'free',
            pricing: [{ currency: 'BDT', monthly: zero, quarterly: zero, semiAnnually: zero, annually: zero, biennially: zero, triennially: zero }],
        });
        const { order, invoice } = await placeOrder(product);
        await settle();
        expect(await fresh(invoice)).toMatchObject({ status: 'PAID' });
        expect(await serviceOf(order)).toMatchObject({ status: 'ACTIVE' });
    });
});
