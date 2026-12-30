import mongoose from 'mongoose';
import Service from '../service.model';
import Invoice from '../../invoice/invoice.model';
import RenewalLedger from '../models/renewal-ledger.model';
import DomainServiceDetails from '../models/domain-details.model';
import DomainRenewalJob from '../models/domain-renewal-job.model';
import { ServiceStatus, ServiceActionType, ProvisioningJobStatus, BillingCycle, ServiceType } from '../types/enums';
import { addBillingCycles, addBillingCycleToDate } from '../utils/billing-cycle.util';
import { InvoiceStatus } from '../../invoice/invoice.interface';
import { getBillingSettings } from '../../billing-settings/billing-settings.service';
import { adminAlertService } from '../../notification/admin-alert.service';
import { auditLogSafe } from '../../activity-log/activity-log.service';
import { withTransaction } from '../../../utils/transaction';
import logger from '../../../utils/logger';
import serviceNotificationService from './service-notification.service';
import { enqueueServiceAction } from './service-action-queue';
import { getSuspensionSource, isLiftedByPayment } from './suspension.util';

const OPEN_STATUSES = [InvoiceStatus.UNPAID, InvoiceStatus.OVERDUE];

/** What an invoice line says about the service period it renews. */
interface RenewalLine {
    serviceId: string;
    dueDate?: Date;
    meta: Record<string, any>;
}

function renewalLines(invoice: any): RenewalLine[] {
    return (invoice.items || [])
        .filter((item: any) => item.meta?.serviceId)
        .map((item: any) => {
            const dueDate = item.meta.renewalDueDate ? new Date(item.meta.renewalDueDate) : undefined;
            return {
                serviceId: item.meta.serviceId.toString(),
                dueDate: dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : undefined,
                meta: item.meta,
            };
        });
}

/** Last moment before a due date counts as "past the grace period". */
export async function getSuspendCutoff(now: Date = new Date()): Promise<Date> {
    const { daysBeforeSuspend } = await getBillingSettings();
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - (daysBeforeSuspend ?? 5));
    return cutoff;
}

export class ServiceLifecycleService {
    /** Switch services back on that were suspended for non-payment, unless they still owe something else. */
    async onInvoicePaidUnsuspend(invoiceId: string | mongoose.Types.ObjectId): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).lean().exec();
        if (!invoice || invoice.status !== InvoiceStatus.PAID) return;

        const serviceIds = renewalLines(invoice).map((line) => line.serviceId);
        const services = await Service.find({
            status: { $in: [ServiceStatus.SUSPENDED, ServiceStatus.ACTIVE] },
            $or: [{ _id: { $in: serviceIds } }, { invoiceId: invoice._id }],
        });
        const cutoff = await getSuspendCutoff();

        for (const service of services) {
            if (service.status === ServiceStatus.ACTIVE) {
                // A suspend may be running on the server right now; the worker checks the invoice before it starts.
                continue;
            }
            if (!isLiftedByPayment(getSuspensionSource(service))) continue;
            const stillOverdue = await Invoice.exists({
                'items.meta.serviceId': { $in: [service._id, service._id.toString()] },
                status: { $in: OPEN_STATUSES },
                dueDate: { $lte: cutoff },
            });
            if (stillOverdue) continue;

            await enqueueServiceAction({
                serviceId: service._id as mongoose.Types.ObjectId,
                invoiceId: invoice._id,
                action: ServiceActionType.UNSUSPEND,
                reason: `Invoice ${invoice.invoiceNumber} paid`,
            });
        }
    }

    /** A trial that gets paid becomes a normal service; its first period starts at the payment. */
    async convertTrialServicesForPaidInvoice(invoiceId: string | mongoose.Types.ObjectId): Promise<{ converted: number }> {
        const invoice = await Invoice.findById(invoiceId).lean().exec();
        if (!invoice || invoice.status !== InvoiceStatus.PAID) return { converted: 0 };

        const services = await Service.find({
            type: ServiceType.HOSTING,
            'meta.trialProvisioned': true,
            'meta.provisionedWithoutPayment': true,
            $or: [{ invoiceId: invoice._id }, ...(invoice.orderId ? [{ orderId: invoice.orderId }] : [])],
        } as any);
        const paidAt = invoice.paidAt ?? new Date();

        for (const service of services) {
            await Service.updateOne(
                { _id: service._id },
                {
                    $set: {
                        nextDueDate: addBillingCycleToDate(paidAt, service.billingCycle as BillingCycle),
                        'meta.trialConvertedAt': paidAt,
                        'meta.trialConvertedInvoiceId': invoice._id.toString(),
                        'meta.trialProvisioned': false,
                        'meta.provisionedWithoutPayment': false,
                        'meta.lastPaidInvoiceId': invoice._id.toString(),
                        'meta.lastPaidAt': paidAt,
                        'meta.trialOriginalNextDueDate': service.nextDueDate,
                    },
                    $unset: { graceUntil: 1 },
                }
            );
            auditLogSafe({
                message: `Trial service ${service._id} converted after invoice ${invoice.invoiceNumber} was paid`,
                type: 'service_activated',
                category: 'service',
                actorType: 'system',
                source: 'system',
                clientId: service.clientId?.toString(),
                serviceId: service._id.toString(),
                invoiceId: invoice._id.toString(),
            });
        }
        return { converted: services.length };
    }

    /** The first period runs from the payment, not from the day the order was placed. */
    async startFirstPeriod(invoiceId: string | mongoose.Types.ObjectId): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).lean().exec();
        if (!invoice?.orderId || invoice.status !== InvoiceStatus.PAID) return;
        const paidAt = invoice.paidAt ?? new Date();

        const services = await Service.find({
            orderId: invoice.orderId,
            status: { $in: [ServiceStatus.PENDING, ServiceStatus.PROVISIONING, ServiceStatus.FAILED] },
            'meta.firstPaidAt': { $exists: false },
        });
        for (const service of services) {
            await Service.updateOne(
                { _id: service._id, 'meta.firstPaidAt': { $exists: false } },
                {
                    $set: {
                        nextDueDate: addBillingCycleToDate(paidAt, service.billingCycle as BillingCycle),
                        'meta.firstPaidAt': paidAt,
                    },
                }
            );
        }
    }

    /** Move the due date forward for every service on a paid renewal invoice. Safe to repeat. */
    async applyRenewalPayment(invoiceId: string | mongoose.Types.ObjectId): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).lean().exec();
        if (!invoice || invoice.status !== InvoiceStatus.PAID || (invoice.balanceDue ?? 0) > 0) return;

        for (const line of renewalLines(invoice)) {
            const service = await Service.findById(line.serviceId);
            if (!service) continue;
            const ended = service.status === ServiceStatus.CANCELLED
                || (service.status === ServiceStatus.TERMINATED && service.type !== ServiceType.DOMAIN);
            if (ended) {
                await this.reportUnusableRenewal(service, invoice);
                continue;
            }

            const renewed = await withTransaction(async (session) => {
                const fresh = (await Service.findById(service._id).session(session))!;
                const dueDate = line.dueDate ?? fresh.nextDueDate;
                const entry = await RenewalLedger.findOne(
                    line.dueDate
                        ? { serviceId: fresh._id, dueDate }
                        : { serviceId: fresh._id, $or: [{ dueDate }, { paidInvoiceId: invoice._id }] }
                ).session(session);
                const nextDueDate = addBillingCycleToDate(entry?.dueDate ?? dueDate, fresh.billingCycle as BillingCycle);
                if (entry?.paidInvoiceId) {
                    return { first: false, mine: entry.paidInvoiceId.equals(invoice._id as any), from: entry.dueDate, until: nextDueDate };
                }

                const paid = { paidAt: new Date(), paidInvoiceId: invoice._id };
                if (entry) {
                    entry.set({ ...paid, waivedAt: undefined });
                    await entry.save({ session });
                } else {
                    await RenewalLedger.create([{ serviceId: fresh._id, dueDate, invoiceId: invoice._id, ...paid }], { session });
                }
                if (nextDueDate > fresh.nextDueDate) fresh.nextDueDate = nextDueDate;
                fresh.graceUntil = undefined;
                fresh.meta = { ...(fresh.meta || {}), lastPaidInvoiceId: invoice._id.toString(), lastPaidAt: new Date() };
                if (fresh.type === ServiceType.DOMAIN && [ServiceStatus.SUSPENDED, ServiceStatus.TERMINATED].includes(fresh.status)) {
                    fresh.status = ServiceStatus.ACTIVE; // the registrar decides whether the domain still exists
                    fresh.suspendedAt = undefined;
                    fresh.terminatedAt = undefined;
                }
                await fresh.save({ session });
                return { first: true, mine: true, from: dueDate, until: nextDueDate };
            });

            // Repeated on a retry too: the registrar job has its own idempotency key.
            if (renewed.mine && service.type === ServiceType.DOMAIN) {
                const current = await Service.findById(service._id);
                await this.processPaidDomainRenewal(current, invoice, line.meta, renewed.from, renewed.until);
            }
            if (!renewed.first) continue;

            auditLogSafe({
                message: `Service ${service.serviceNumber || service._id} renewed until ${renewed.until.toISOString().slice(0, 10)}`,
                type: 'service_renewed',
                category: 'service',
                actorType: 'system',
                source: 'system',
                clientId: service.clientId?.toString(),
                serviceId: service._id.toString(),
                invoiceId: invoice._id.toString(),
            });
            serviceNotificationService.sendTemplateForService({
                serviceId: service._id.toString(),
                templateKey: 'service.renewed',
                source: 'system',
                previousDueDate: renewed.from,
                nextDueDate: renewed.until,
                invoiceNumber: invoice.invoiceNumber,
            }).catch((error: any) => logger.warn(`[Renewal] Email failed for ${service._id}: ${error?.message || error}`));
        }
    }

    /** A payment was taken back: the renewed period is unpaid again. */
    async revertRenewalPayment(invoiceId: string | mongoose.Types.ObjectId): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).select('status').lean();
        if (!invoice || invoice.status === InvoiceStatus.PAID) return; // paid again in the meantime
        for (const { _id } of await RenewalLedger.find({ paidInvoiceId: invoiceId }).select('_id').lean()) {
            await withTransaction(async (session) => {
                const entry = await RenewalLedger.findOne({ _id, paidInvoiceId: invoiceId }).session(session);
                if (!entry) return;
                const service = await Service.findById(entry.serviceId).session(session);
                if (service && service.type !== ServiceType.DOMAIN) { // a registered year cannot be given back
                    const renewedUntil = addBillingCycleToDate(entry.dueDate, service.billingCycle as BillingCycle);
                    if (service.nextDueDate.getTime() === renewedUntil.getTime()) {
                        service.nextDueDate = entry.dueDate;
                        await service.save({ session });
                    }
                }
                entry.set({ paidAt: undefined, paidInvoiceId: undefined });
                await entry.save({ session });
            });
        }
    }

    /**
     * A renewal invoice was cancelled: that period is not billed, and billing goes on with the next one.
     * Domains keep their date, because an unpaid domain really does expire at the registrar.
     */
    async waiveCancelledRenewal(invoiceId: string | mongoose.Types.ObjectId, now: Date = new Date()): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).select('status').lean();
        if (invoice && invoice.status !== InvoiceStatus.CANCELLED) return; // reopened in the meantime
        const entries = await RenewalLedger.find({ invoiceId, paidInvoiceId: null, waivedAt: null }).select('_id').lean();
        for (const { _id } of entries) {
            await withTransaction(async (session) => {
                const entry = await RenewalLedger.findOne({ _id, paidInvoiceId: null, waivedAt: null }).session(session);
                if (!entry) return;
                entry.waivedAt = now;
                await entry.save({ session });

                const service = await Service.findById(entry.serviceId).session(session);
                if (!service || service.type === ServiceType.DOMAIN) return;
                if ([ServiceStatus.TERMINATED, ServiceStatus.CANCELLED].includes(service.status)) return;
                if (service.nextDueDate.getTime() !== entry.dueDate.getTime()) return;
                // Go past today at once: an old cancelled invoice must not produce a row of back-dated ones.
                let steps = 1;
                let next = addBillingCycles(entry.dueDate, service.billingCycle as BillingCycle, steps);
                while (next <= now && steps < 120) {
                    steps += 1;
                    next = addBillingCycles(entry.dueDate, service.billingCycle as BillingCycle, steps);
                }
                service.nextDueDate = next;
                await service.save({ session });
            });
        }
    }

    /** Staff opened a cancelled renewal invoice again: bill that period after all. */
    async restoreWaivedRenewal(invoiceId: string | mongoose.Types.ObjectId): Promise<void> {
        const invoice = await Invoice.findById(invoiceId).select('status').lean();
        if (!invoice || invoice.status === InvoiceStatus.CANCELLED) return;
        const entries = await RenewalLedger.find({ invoiceId, waivedAt: { $type: 'date' } }).select('_id').lean();
        for (const { _id } of entries) {
            await withTransaction(async (session) => {
                const entry = await RenewalLedger.findOne({ _id, waivedAt: { $type: 'date' } }).session(session);
                if (!entry) return;
                entry.set({ waivedAt: undefined });
                await entry.save({ session });
                const billedLater = await RenewalLedger.exists({ serviceId: entry.serviceId, dueDate: { $gt: entry.dueDate } }).session(session);
                const service = await Service.findById(entry.serviceId).session(session);
                if (!service || service.type === ServiceType.DOMAIN || billedLater) return;
                service.nextDueDate = entry.dueDate;
                await service.save({ session });
            });
        }
    }

    private async reportUnusableRenewal(service: any, invoice: any): Promise<void> {
        if (service.meta?.renewalSkippedInvoiceId === invoice._id.toString()) return;
        const reason = `Service is ${service.status}`;
        await Service.updateOne(
            { _id: service._id },
            {
                $set: {
                    'meta.renewalSkippedReason': reason,
                    'meta.renewalSkippedInvoiceId': invoice._id.toString(),
                    'meta.renewalSkippedAt': new Date(),
                },
            }
        );
        const message = `Invoice ${invoice.invoiceNumber} was paid, but service ${service.serviceNumber || service._id} is ${service.status.toLowerCase()} and was not renewed. Restore the service or give the money back.`;
        adminAlertService.notify({
            permission: 'notifications:service_alerts',
            category: 'service',
            severity: 'high',
            source: 'system',
            title: 'Paid invoice for an ended service',
            message,
            linkPath: `/admin/billing/invoices/${invoice._id}`,
            linkLabel: 'View invoice',
            clientId: service.clientId?.toString(),
            serviceId: service._id.toString(),
            invoiceId: invoice._id.toString(),
            email: { subject: '[Action needed] Paid invoice for an ended service', html: `<p>${message}</p>`, text: message },
        }).catch((error: any) => logger.warn(`[Renewal] Alert failed: ${error?.message || error}`));
    }

    private yearsFromBillingCycle(cycle: BillingCycle): number {
        if (cycle === BillingCycle.BIENNIALLY) return 2;
        if (cycle === BillingCycle.TRIENNIALLY) return 3;
        return 1;
    }

    private async processPaidDomainRenewal(
        svc: any,
        invoice: any,
        itemMeta: Record<string, any>,
        renewedFrom: Date,
        renewedUntil: Date
    ): Promise<void> {
        const details = await DomainServiceDetails.findOne({ serviceId: svc._id }).exec();
        if (!details?.domainName) {
            svc.meta = svc.meta || {};
            svc.meta.domainRenewalStatus = 'failed';
            svc.meta.domainRenewalError = 'Domain details not found';
            await svc.save();
            return;
        }

        if (details.expiresAt && new Date(details.expiresAt).getTime() >= renewedUntil.getTime()) {
            svc.meta = svc.meta || {};
            svc.meta.domainRenewalStatus = 'already_current';
            svc.meta.domainRenewalInvoiceId = invoice._id.toString();
            await svc.save();
            return;
        }

        try {
            const years = this.yearsFromBillingCycle(svc.billingCycle as BillingCycle);
            const idempotencyKey = `domain-renewal:${svc._id.toString()}:${invoice._id.toString()}:${renewedFrom.toISOString()}`;
            const job = await DomainRenewalJob.findOneAndUpdate(
                { idempotencyKey },
                {
                    $setOnInsert: {
                        serviceId: svc._id,
                        domainDetailsId: details._id,
                        invoiceId: invoice._id,
                        clientId: svc.clientId,
                        domainName: details.domainName,
                        registrar: details.registrar,
                        years,
                        currency: svc.currency,
                        renewedFrom,
                        renewedUntil,
                        status: ProvisioningJobStatus.QUEUED,
                        attempts: 0,
                        maxAttempts: 3,
                        idempotencyKey,
                    },
                },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            ).exec();

            const shouldRequeueFailed = job.status === ProvisioningJobStatus.FAILED;
            if (shouldRequeueFailed) {
                job.status = ProvisioningJobStatus.QUEUED;
                job.attempts = 0;
                job.lastError = undefined;
                job.lockedAt = undefined;
                job.lockOwner = undefined;
                await job.save();
            }

            svc.provisioning = svc.provisioning || {};
            svc.meta = svc.meta || {};
            svc.meta.domainRenewalStatus = 'queued';
            svc.meta.domainRenewalJobId = job._id.toString();
            svc.meta.domainRenewalInvoiceId = invoice._id.toString();
            svc.meta.domainRenewedFrom = renewedFrom.toISOString();
            svc.meta.domainRenewedUntil = renewedUntil.toISOString();
            svc.meta.domainRenewalOrderItemId = itemMeta.orderItemId;
            await svc.save();

            auditLogSafe({
                message: `Domain renewal queued for ${details.domainName} after invoice ${invoice.invoiceNumber} was paid`,
                type: 'domain_renewed',
                category: 'domain',
                actorType: 'system',
                source: 'system',
                clientId: (svc.clientId as any)?.toString(),
                serviceId: svc._id.toString(),
                invoiceId: invoice._id.toString(),
                meta: {
                    domain: details.domainName,
                    years,
                    registrar: details.registrar,
                    jobId: job._id.toString(),
                },
            });
        } catch (err: any) {
            svc.provisioning = svc.provisioning || {};
            svc.provisioning.lastError = err?.message || 'Registrar renewal failed';
            svc.meta = svc.meta || {};
            svc.meta.domainRenewalStatus = 'failed';
            svc.meta.domainRenewalInvoiceId = invoice._id.toString();
            svc.meta.domainRenewalError = err?.message || 'Registrar renewal failed';
            svc.meta.domainRenewalFailedAt = new Date();
            await svc.save();

            auditLogSafe({
                message: `Domain renewal failed for ${details.domainName}: ${err?.message || 'Unknown error'}`,
                type: 'domain_renewed',
                category: 'domain',
                actorType: 'system',
                source: 'system',
                status: 'failure',
                severity: 'high',
                clientId: (svc.clientId as any)?.toString(),
                serviceId: svc._id.toString(),
                invoiceId: invoice._id.toString(),
                meta: { domain: details.domainName },
            });
        }
    }
}

export default new ServiceLifecycleService();
