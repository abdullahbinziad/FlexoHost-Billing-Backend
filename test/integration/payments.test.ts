import Client from '../../src/modules/client/client.model';
import clientService from '../../src/modules/client/client.service';
import { reconciliationService } from '../../src/modules/billing/reconciliation.service';
import ReconciliationIssue from '../../src/modules/billing/reconciliation-issue.model';
import { settlementService } from '../../src/modules/billing/settlement.service';
import DomainEvent from '../../src/modules/events/domain-event.model';
import { InvoiceStatus } from '../../src/modules/invoice/invoice.interface';
import Invoice from '../../src/modules/invoice/invoice.model';
import invoiceService from '../../src/modules/invoice/invoice.service';
import LedgerEntry from '../../src/modules/ledger/ledger-entry.model';
import PaymentAttempt from '../../src/modules/payment/payment-attempt.model';
import paymentService from '../../src/modules/payment/payment.service';
import serviceLifecycleService from '../../src/modules/services/core/service-lifecycle.service';
import PaymentTransaction from '../../src/modules/transaction/transaction.model';
import { walletService } from '../../src/modules/wallet/wallet.service';
import { createClient, createHosting, createInvoice, daysFromNow, fresh, gatewayAnswers, settle, useDatabase, useWhm } from './helpers/world';

useDatabase();
afterEach(async () => {
    await settle();
    jest.restoreAllMocks();
});

let trx = 0;
const pay = (invoice: any, amount: number, currency = 'BDT') => {
    const tranId = `TRX_${invoice._id}_${(trx += 1)}`;
    gatewayAnswers(tranId, amount, currency);
    return paymentService.handlePaymentSuccess({ tran_id: tranId }).then((result) => ({ ...result, tranId }));
};
const credit = async (clientId: unknown, currency = 'BDT') => (await walletService.getBalance(clientId, currency)) / 100;

describe('gateway payments', () => {
    it('pays the invoice once, also when redirect and IPN arrive together', async () => {
        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 1000);
        const tranId = `TRX_${invoice._id}_9001`;
        gatewayAnswers(tranId, 1000);
        const results = await Promise.all([1, 2, 3, 4].map(() => paymentService.handlePaymentSuccess({ tran_id: tranId })));

        expect(results.filter((result) => result.message === 'Already processed')).toHaveLength(3);
        expect(await fresh(invoice)).toMatchObject({ status: 'PAID', credit: 1000, balanceDue: 0 });
        expect(await PaymentTransaction.countDocuments({ invoiceId: invoice._id })).toBe(1);
        expect(await LedgerEntry.countDocuments({ invoiceId: invoice._id })).toBe(1);
        expect(await credit(client._id)).toBe(0);
    });

    it('keeps money of a second payment as account credit', async () => {
        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 1000);
        await pay(invoice, 1000);
        const second = await pay(invoice, 1000);
        expect(second).toMatchObject({ outcome: 'credited', creditedToWallet: 1000 });
        expect(await fresh(invoice)).toMatchObject({ status: 'PAID', credit: 1000 });
        expect(await credit(client._id)).toBe(1000);
    });

    it('records partial, larger, wrong-currency and late payments instead of refusing them', async () => {
        const { client } = await createClient();
        const partial = await createInvoice(client._id, 1000);
        expect(await pay(partial, 400)).toMatchObject({ outcome: 'partial' });
        expect(await fresh(partial)).toMatchObject({ status: 'UNPAID', balanceDue: 600 });
        expect(await pay(partial, 700)).toMatchObject({ outcome: 'paid', creditedToWallet: 100 });

        const foreign = await createInvoice(client._id, 1000);
        const usd = { invoiceId: foreign._id.toString(), amount: 10, currency: 'USD', gateway: 'manual', source: 'manual' as const };
        expect(await settlementService.recordPayment(usd)).toMatchObject({ outcome: 'credited' });
        expect(await credit(client._id, 'USD')).toBe(10);
        expect(await fresh(foreign)).toMatchObject({ status: 'UNPAID', balanceDue: 1000 });

        await settlementService.cancelInvoice(foreign._id.toString());
        expect(await pay(foreign, 1000)).toMatchObject({ outcome: 'credited' });
        expect(await fresh(foreign)).toMatchObject({ status: 'CANCELLED' });
        expect(await credit(client._id)).toBe(1100);
    });

    it('does not start a payment for a closed invoice', async () => {
        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 1000);
        await settlementService.cancelInvoice(invoice._id.toString());
        await expect(paymentService.payInvoice(invoice._id.toString(), undefined, client._id.toString())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('finds a payment whose callback was lost, and gives up after three days', async () => {
        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 800);
        const attempt = (tranId: string) => PaymentAttempt.create({
            gateway: 'sslcommerz', tranId, invoiceId: invoice._id, clientId: client._id, amount: 800, currency: 'BDT', nextCheckAt: daysFromNow(-1),
        } as any);
        const tranId = `TRX_${invoice._id}_9002`;
        await attempt(tranId);
        gatewayAnswers(tranId, 800);
        expect(await paymentService.checkOpenAttempts()).toMatchObject({ checked: 1, recovered: 1 });
        expect(await fresh(invoice)).toMatchObject({ status: 'PAID' });
        expect(await PaymentAttempt.findOne({ tranId }).lean()).toMatchObject({ status: 'SUCCESS' });

        const unpaid = `TRX_${invoice._id}_9003`;
        await attempt(unpaid);
        gatewayAnswers(unpaid, 800, 'BDT', 'FAILED');
        expect(await paymentService.checkOpenAttempts()).toMatchObject({ checked: 1, recovered: 0, expired: 0 });
        expect(await paymentService.checkOpenAttempts(daysFromNow(4))).toMatchObject({ expired: 1 });
    });
});

describe('follow-up work', () => {
    it('is repeated after a failure, without repeating what already worked', async () => {
        const { client } = await createClient();
        const world = await useWhm();
        const { service, username } = await createHosting(client._id, world, {
            status: 'SUSPENDED', suspendedAt: new Date(), nextDueDate: daysFromNow(-10), meta: { suspensionSource: 'BILLING' },
        });
        const invoice = await createInvoice(client._id, 500, { meta: { serviceId: service._id, renewalDueDate: service.nextDueDate } });
        const broken = jest.spyOn(serviceLifecycleService, 'onInvoicePaidUnsuspend').mockRejectedValueOnce(new Error('database went away'));

        await pay(invoice, 500);
        await settle();
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        const renewedUntil = (await fresh(service)).nextDueDate;
        expect(renewedUntil.getTime()).toBeGreaterThan(service.nextDueDate.getTime());

        broken.mockRestore();
        await DomainEvent.updateMany({ status: 'PENDING' }, { $set: { nextAttemptAt: new Date() } });
        await settle();
        expect(await fresh(service)).toMatchObject({ status: 'ACTIVE', nextDueDate: renewedUntil });
        expect(world.whm.accounts.get(username)!.suspended).toBe(false);
    });
});

describe('staff changes', () => {
    it('writes a payment for "mark paid" and takes it back for "mark unpaid"', async () => {
        const { client } = await createClient();
        const world = await useWhm();
        const { service } = await createHosting(client._id, world);
        const invoice = await createInvoice(client._id, 500, { meta: { serviceId: service._id, renewalDueDate: service.nextDueDate } });
        const invoiceId = invoice._id.toString();

        await invoiceService.updateInvoiceStatus(invoiceId, InvoiceStatus.PAID);
        await settle();
        expect(await PaymentTransaction.countDocuments({ invoiceId, type: 'CHARGE' })).toBe(1);
        expect((await fresh(service)).nextDueDate.getTime()).toBeGreaterThan(service.nextDueDate.getTime());

        await invoiceService.updateInvoiceStatus(invoiceId, InvoiceStatus.UNPAID);
        await settle();
        expect(await fresh(invoice)).toMatchObject({ status: 'UNPAID', credit: 0, balanceDue: 500 });
        expect((await fresh(service)).nextDueDate).toEqual(service.nextDueDate);
        expect(await credit(client._id)).toBe(0); // no real money had arrived

        await invoiceService.updateInvoiceStatus(invoiceId, InvoiceStatus.PAID);
        await settle();
        expect((await fresh(service)).nextDueDate.getTime()).toBeGreaterThan(service.nextDueDate.getTime());
    });

    it('moves real money to account credit when a paid invoice is cancelled, and can spend it again', async () => {
        const { client } = await createClient();
        const first = await createInvoice(client._id, 1000);
        await pay(first, 1000);
        await invoiceService.updateInvoiceStatus(first._id.toString(), InvoiceStatus.CANCELLED);
        expect(await credit(client._id)).toBe(1000);

        const second = await createInvoice(client._id, 1500);
        expect(await settlementService.payFromWallet(second._id.toString())).toMatchObject({ outcome: 'partial', applied: 1000 });
        expect(await credit(client._id)).toBe(0);
        await expect(settlementService.payFromWallet(second._id.toString())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('never spends the same credit twice', async () => {
        const { client } = await createClient({ accountCreditBalance: 600, accountCreditCurrency: 'BDT' });
        const invoices = await Promise.all([1, 2, 3].map(() => createInvoice(client._id, 600)));
        const results = await Promise.allSettled(invoices.map((invoice) => settlementService.payFromWallet(invoice._id.toString())));
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(await credit(client._id)).toBe(0);
        expect((await Client.findById(client._id).lean())!.accountCreditBalance).toBe(0);
    });

    it('does not relabel credit when the currency of a client changes', async () => {
        const { client } = await createClient({ accountCreditBalance: 500, accountCreditCurrency: 'BDT' });
        await clientService.updateClient(client._id.toString(), { accountCreditCurrency: 'USD' } as any);
        expect(await Client.findById(client._id).lean()).toMatchObject({ accountCreditCurrency: 'USD', accountCreditBalance: 0 });
        await clientService.updateClient(client._id.toString(), { accountCreditCurrency: 'BDT' } as any);
        expect(await Client.findById(client._id).lean()).toMatchObject({ accountCreditCurrency: 'BDT', accountCreditBalance: 500 });
    });

    it('keeps issued invoices in the books and protects paid amounts', async () => {
        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 1000);
        const invoiceId = invoice._id.toString();
        await expect(invoiceService.updateInvoice(invoiceId, { credit: 1000 } as any)).rejects.toMatchObject({ statusCode: 400 });
        await expect(invoiceService.addPayment(invoiceId, { amount: 5000 })).rejects.toMatchObject({ statusCode: 400 });
        await invoiceService.addPayment(invoiceId, { amount: 1000, paymentMethod: 'manual', transactionId: 'BANK-1' });
        await expect(invoiceService.deleteInvoice(invoiceId)).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            invoiceService.updateInvoice(invoiceId, { items: [{ type: 'HOSTING', description: 'Hosting', amount: 1 }] } as any)
        ).rejects.toMatchObject({ statusCode: 400 });

        const open = await createInvoice(client._id, 200);
        await invoiceService.deleteInvoice(open._id.toString());
        expect(await fresh(open)).toMatchObject({ status: 'CANCELLED', archivedAt: expect.any(Date) });
        const listed: any = await invoiceService.getInvoices({ clientId: client._id } as any, {} as any);
        expect(listed.results.map((entry: any) => entry._id.toString())).toEqual([invoiceId]);
    });
});

describe('daily check', () => {
    it('finds nothing after all of the above and reports a changed amount', async () => {
        await settle();
        expect(await ReconciliationIssue.countDocuments()).toBe(0);
        const clean = await reconciliationService.run();
        expect(await ReconciliationIssue.find().lean()).toEqual([]);
        expect(clean.open).toBe(0);

        const { client } = await createClient();
        const invoice = await createInvoice(client._id, 1000);
        await pay(invoice, 400);
        await Invoice.collection.updateOne({ _id: invoice._id }, { $set: { credit: 900 } });
        expect(await reconciliationService.run()).toMatchObject({ open: 1, found: 1 });
        await Invoice.collection.updateOne({ _id: invoice._id }, { $set: { credit: 400 } });
        expect(await reconciliationService.run()).toMatchObject({ open: 0, resolved: 1 });
    });
});
