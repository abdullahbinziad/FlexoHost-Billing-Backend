import Service from '../service.model';
import Invoice from '../../invoice/invoice.model';
import { InvoiceStatus } from '../../invoice/invoice.interface';
import RenewalLedger from '../models/renewal-ledger.model';
import { BillingCycle, ServiceActionType, ServiceStatus, ServiceType, SuspensionSource } from '../types/enums';
import { DEFAULT_CURRENCY } from '../../../config/currency.config';
import { getBillingSettings } from '../../billing-settings/billing-settings.service';
import { renewalInvoiceService } from '../core/renewal-invoice.service';
import serviceLifecycleService, { getSuspendCutoff } from '../core/service-lifecycle.service';
import { enqueueServiceAction } from '../core/service-action-queue';
import logger from '../../../utils/logger';

/** One invoice combines services of the same customer, currency and due day. */
function groupKey(service: any): string {
    const day = new Date(service.nextDueDate);
    day.setHours(0, 0, 0, 0);
    return `${service.clientId}:${service.currency || DEFAULT_CURRENCY}:${day.toISOString()}`;
}

export class ServiceRenewalScheduler {
    /** Create renewal invoices for active services that are due within the lead time. */
    async processRenewals() {
        const { renewalLeadDays } = await getBillingSettings();
        const until = new Date();
        until.setDate(until.getDate() + (renewalLeadDays ?? 7));

        const due = await Service.find({
            status: ServiceStatus.ACTIVE,
            autoRenew: true,
            billingCycle: { $ne: BillingCycle.ONE_TIME },
            nextDueDate: { $lte: until },
        }).lean();

        const groups = new Map<string, any[]>();
        let skippedAlreadyInvoiced = 0;
        for (const service of due) {
            if (await this.isAlreadyInvoiced(service)) {
                skippedAlreadyInvoiced += 1;
                continue;
            }
            const key = groupKey(service);
            groups.set(key, [...(groups.get(key) ?? []), service]);
        }

        let invoicesCreated = 0;
        let itemsCreated = 0;
        let failed = 0;
        for (const services of groups.values()) {
            try {
                const invoice = await renewalInvoiceService.createForServices(services, { source: 'cron', includeBillableItems: true });
                if (!invoice) continue;
                invoicesCreated += 1;
                itemsCreated += services.length;
            } catch (error: any) {
                // One broken service must not stop billing for everyone else.
                failed += 1;
                logger.error(`[Renewal] Invoice for services ${services.map((s) => s.serviceNumber || s._id).join(', ')} failed: ${error?.message || error}`);
            }
        }
        logger.info(`[Renewal] Due: ${due.length}, invoices: ${invoicesCreated}, failed: ${failed}`);
        return { servicesFound: due.length, invoicesCreated, itemsCreated, skippedAlreadyInvoiced, failed };
    }

    /** Also repairs periods that older versions left behind: paid but not moved on, or stuck on a cancelled invoice. */
    private async isAlreadyInvoiced(service: any): Promise<boolean> {
        const entry = await RenewalLedger.findOne({ serviceId: service._id, dueDate: service.nextDueDate }).lean();
        if (!entry) return false;
        if (entry.paidInvoiceId || entry.waivedAt) return true;

        const invoice = await Invoice.findById(entry.invoiceId).select('status').lean();
        if (invoice?.status === InvoiceStatus.PAID) await serviceLifecycleService.applyRenewalPayment(entry.invoiceId);
        else if (!invoice || invoice.status === InvoiceStatus.CANCELLED) {
            await serviceLifecycleService.waiveCancelledRenewal(entry.invoiceId);
        }
        return true; // a moved due date is picked up by the next run
    }

    /**
     * Ask for suspension of services that are unpaid past the grace period, whose paid time ran
     * out without renewal, or that staff scheduled. Domains are never suspended: they simply expire.
     */
    async processOverdueEnforcements(): Promise<number> {
        const now = new Date();
        const cutoff = await getSuspendCutoff(now);
        let queued = 0;
        const suspend = async (service: any, source: SuspensionSource, reason: string, invoiceId?: unknown) => {
            if (await enqueueServiceAction({ serviceId: service._id, action: ServiceActionType.SUSPEND, source, reason, invoiceId })) queued += 1;
        };

        const overdue = Invoice.find({
            status: { $in: [InvoiceStatus.UNPAID, InvoiceStatus.OVERDUE] },
            dueDate: { $lte: cutoff },
            'items.meta.serviceId': { $exists: true },
        }).select('invoiceNumber items.meta').lean().cursor();
        for await (const invoice of overdue) {
            const services = await Service.find({
                _id: { $in: invoice.items.map((item) => item.meta?.serviceId).filter(Boolean) },
                status: ServiceStatus.ACTIVE,
                type: { $ne: ServiceType.DOMAIN },
            }).select('_id').lean();
            for (const service of services) {
                await suspend(service, SuspensionSource.BILLING, `Overdue unpaid invoice: ${invoice.invoiceNumber}`, invoice._id);
            }
        }

        const expired = await Service.find({
            status: ServiceStatus.ACTIVE,
            autoRenew: false,
            type: { $ne: ServiceType.DOMAIN },
            billingCycle: { $ne: BillingCycle.ONE_TIME },
            nextDueDate: { $lte: cutoff },
        }).select('_id').lean();
        for (const service of expired) {
            await suspend(service, SuspensionSource.EXPIRED, 'Paid period ended and auto-renew is off');
        }

        const scheduled = await Service.find({
            status: ServiceStatus.ACTIVE,
            'meta.autoSuspendAt': { $type: 'string', $lte: now.toISOString() },
        }).select('_id').lean();
        for (const service of scheduled) {
            await suspend(service, SuspensionSource.ADMIN, 'Scheduled by staff');
        }
        return queued;
    }
}

export default new ServiceRenewalScheduler();
