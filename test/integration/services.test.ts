import { InvoiceAction, RecurUnit } from '../../src/modules/billable-item/billable-item.interface';
import { billableItemService } from '../../src/modules/billable-item/billable-item.service';
import BillableItem from '../../src/modules/billable-item/billable-item.model';
import { settlementService } from '../../src/modules/billing/settlement.service';
import { updateBillingSettings } from '../../src/modules/billing-settings/billing-settings.service';
import Invoice from '../../src/modules/invoice/invoice.model';
import { renewalInvoiceService } from '../../src/modules/services/core/renewal-invoice.service';
import serviceAdminService from '../../src/modules/services/core/service-admin.service';
import serviceClientService from '../../src/modules/services/core/service-client.service';
import invoiceReminderScheduler from '../../src/modules/services/jobs/invoice-reminder.scheduler';
import serviceRenewalScheduler from '../../src/modules/services/jobs/service-renewal.scheduler';
import DomainServiceDetails from '../../src/modules/services/models/domain-details.model';
import ServiceActionJob from '../../src/modules/services/models/service-action-job.model';
import { ServiceAdminAction } from '../../src/modules/services/models/service-audit-log.model';
import Service from '../../src/modules/services/service.model';
import { createClient, createHosting, createInvoice, createTld, daysFromNow, fresh, settle, useDatabase, useWhm } from './helpers/world';

useDatabase();
let world: Awaited<ReturnType<typeof useWhm>>;
beforeEach(async () => { world = await useWhm(); });
afterEach(() => jest.restoreAllMocks());

const payFully = async (invoice: any) => {
    const current = await fresh(invoice);
    await settlementService.recordPayment({ invoiceId: String(current._id), amount: current.balanceDue, currency: current.currency, gateway: 'manual', source: 'manual' });
    await settle();
};
const renewalOf = (service: any) => Invoice.findOne({ 'items.meta.serviceId': service._id }).sort({ createdAt: -1 });
const enforce = async () => { await serviceRenewalScheduler.processOverdueEnforcements(); await settle(); };
const overdue = (client: any, service: any, days = -20) =>
    createInvoice(client._id, 500, { dueDate: daysFromNow(days), meta: { serviceId: service._id, renewalDueDate: daysFromNow(days) } });

describe('renewal', () => {
    it('bills a period once, also when two workers run together, and moves the date after payment', async () => {
        const { client } = await createClient();
        const { service } = await createHosting(client._id, world);
        await Promise.all([serviceRenewalScheduler.processRenewals(), serviceRenewalScheduler.processRenewals()]);
        await serviceRenewalScheduler.processRenewals();
        expect(await Invoice.countDocuments({ clientId: client._id })).toBe(1);
        await payFully(await renewalOf(service));
        const next = (await fresh(service)).nextDueDate;
        expect(Math.round((next.getTime() - service.nextDueDate.getTime()) / 86400000)).toBeGreaterThanOrEqual(28);
    });

    it('goes on with the next period after a renewal invoice was cancelled', async () => {
        const { client } = await createClient();
        const { service } = await createHosting(client._id, world);
        await serviceRenewalScheduler.processRenewals();
        const invoice = (await renewalOf(service))!;
        await settlementService.cancelInvoice(invoice._id.toString());
        await settle();
        const moved = (await fresh(service)).nextDueDate;
        expect(moved.getTime()).toBeGreaterThan(service.nextDueDate.getTime());

        await Service.updateOne({ _id: service._id }, { $set: { nextDueDate: daysFromNow(2) } });
        await serviceRenewalScheduler.processRenewals();
        expect(await Invoice.countDocuments({ clientId: client._id, status: 'UNPAID' })).toBe(1);

        // Reopening the first one keeps the later period as it is.
        await settlementService.reopenInvoice(invoice._id.toString());
        await settle();
        expect((await fresh(service)).nextDueDate.getTime()).toBeGreaterThan(service.nextDueDate.getTime() - 2 * 86400000);
    });

    it('puts waiting billable items on the next invoice and invoices recurring ones once', async () => {
        const { client } = await createClient();
        const { service } = await createHosting(client._id, world);
        const base = { clientId: client._id, unitType: 'qty', hoursOrQty: 1, amount: 250, currency: 'BDT', dueDate: daysFromNow(-1) };
        const waiting = await BillableItem.create({ ...base, description: 'Migration', invoiceAction: InvoiceAction.ADD_TO_NEXT_INVOICE } as any);
        await serviceRenewalScheduler.processRenewals();
        expect((await renewalOf(service))!.total).toBe(750);
        expect(await fresh(waiting)).toMatchObject({ invoiced: true });

        const recurring = await billableItemService.create({
            ...base, clientId: client._id.toString(), unitType: 'qty', description: 'Backup', invoiceAction: InvoiceAction.RECUR,
            recurEvery: 1, recurUnit: RecurUnit.MONTH,
        });
        expect(await billableItemService.processRecurringDueItems()).toMatchObject({ createdInvoices: 1, failed: 0 });
        expect(await billableItemService.processRecurringDueItems()).toMatchObject({ createdInvoices: 0 });
        expect((await fresh(recurring)).dueDate.getTime()).toBeGreaterThan(Date.now());
    });

    it('creates the renewal invoice on demand and only for the owner', async () => {
        const { client } = await createClient();
        const other = await createClient();
        const { service } = await createHosting(client._id, world, { nextDueDate: daysFromNow(100) });
        const serviceId = service._id.toString();
        await expect(serviceClientService.assertOwned(other.client._id.toString(), serviceId)).rejects.toMatchObject({ statusCode: 404 });
        const first = await renewalInvoiceService.getOrCreateForService(serviceId);
        const second = await renewalInvoiceService.getOrCreateForService(serviceId);
        expect(second).toMatchObject({ reusedExisting: true });
        expect(second.invoice._id).toEqual(first.invoice._id);
    });

    it('bills a domain with the price of its extension when no price was agreed', async () => {
        const { client } = await createClient();
        await createTld('.com');
        const { service } = await createHosting(client._id, world, {
            type: 'DOMAIN', billingCycle: 'annually', priceSnapshot: { setup: 0, recurring: 0, discount: 0, tax: 0, total: 0, currency: 'BDT' },
        });
        const contact = { firstName: 'A', lastName: 'B', email: 'a@example.test', phone: '+8801', address1: 'x', city: 'x', state: 'x', postcode: '1', country: 'BD' };
        await DomainServiceDetails.create({
            serviceId: service._id, domainName: 'example-test.com', sld: 'example-test', tld: 'com', registrar: 'dynadot', operationType: 'REGISTER',
            contacts: { registrant: contact, admin: contact, tech: contact, billing: contact }, nameservers: ['a.test', 'b.test'],
        } as any);
        await serviceRenewalScheduler.processRenewals();
        expect((await renewalOf(service))!.total).toBe(1500);
    });
});

describe('suspension', () => {
    it('changes the status only after the server confirmed, and retries', async () => {
        const { client } = await createClient();
        const { service, username } = await createHosting(client._id, world);
        await overdue(client, service);
        world.whm.fail = 'WHM is down';
        await enforce();
        expect(await fresh(service)).toMatchObject({ status: 'ACTIVE' });
        world.whm.fail = undefined;
        await ServiceActionJob.updateMany({ status: 'QUEUED' }, { $set: { nextAttemptAt: new Date() } });
        await settle();
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        expect(world.whm.accounts.get(username)!.suspended).toBe(true);
    });

    it('comes back only when nothing overdue is left, and can be suspended again for the same invoice', async () => {
        const { client } = await createClient();
        const { service, username } = await createHosting(client._id, world);
        const first = await overdue(client, service);
        const second = await overdue(client, service, -15);
        await enforce();
        await payFully(first);
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        await payFully(second);
        expect(await fresh(service)).toMatchObject({ status: 'ACTIVE' });

        await settlementService.reopenInvoice(second._id.toString());
        await enforce();
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        expect(world.whm.calls.filter((call) => call === `suspend ${username}`)).toHaveLength(2);
    });

    it('does not lift a suspension by staff when an invoice is paid', async () => {
        const { client, user } = await createClient();
        const { service, username } = await createHosting(client._id, world);
        const invoice = await overdue(client, service, 5);
        await serviceAdminService.performAction(service._id.toString(), ServiceAdminAction.SUSPEND, user._id.toString());
        await settle();
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        await payFully(invoice);
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED' });
        expect(world.whm.accounts.get(username)!.suspended).toBe(true);
    });

    it('ends a service with auto-renew off after its paid time, without an invoice', async () => {
        const { client } = await createClient();
        const { service } = await createHosting(client._id, world);
        await serviceClientService.setAutoRenew(client._id.toString(), service._id.toString(), false);
        await serviceRenewalScheduler.processRenewals();
        expect(await renewalOf(service)).toBeNull();
        await Service.updateOne({ _id: service._id }, { $set: { nextDueDate: daysFromNow(-20) } });
        await enforce();
        expect(await fresh(service)).toMatchObject({ status: 'SUSPENDED', meta: { suspensionSource: 'EXPIRED' } });
    });
});

describe('late fee', () => {
    it('is converted to the currency of the invoice and added once', async () => {
        const { client } = await createClient();
        await updateBillingSettings({ overdueExtraChargeDays: 1, overdueExtraChargeAmount: 120, overdueExtraChargeType: 'fixed', overdueExtraChargeCurrency: 'BDT', exchangeRateBdt: 120 });
        const bdt = await createInvoice(client._id, 500, { dueDate: daysFromNow(-3) });
        const usd = await createInvoice(client._id, 10, { dueDate: daysFromNow(-3), currency: 'USD' });
        await invoiceReminderScheduler.processReminders();
        await invoiceReminderScheduler.processReminders();
        expect(await fresh(bdt)).toMatchObject({ total: 620, balanceDue: 620 });
        const { total } = await fresh(usd);
        expect(total).toBeGreaterThan(10.5);
        expect(total).toBeLessThan(12);
        await updateBillingSettings({ overdueExtraChargeAmount: 0 });
    });
});

describe('termination', () => {
    it('cancels what the customer no longer has to pay', async () => {
        const { client, user } = await createClient();
        const { service, username } = await createHosting(client._id, world);
        const invoice = await overdue(client, service, 5);
        await serviceAdminService.performAction(service._id.toString(), ServiceAdminAction.TERMINATE, user._id.toString());
        await settle();
        expect(await fresh(service)).toMatchObject({ status: 'TERMINATED' });
        expect(world.whm.accounts.has(username)).toBe(false);
        expect(await fresh(invoice)).toMatchObject({ status: 'CANCELLED' });
    });
});
