import logger from '../../utils/logger';
import { escapeHtml } from '../../utils/string.util';
import { auditLogSafe } from '../activity-log/activity-log.service';
import { affiliateService } from '../affiliate/affiliate.service';
import Client from '../client/client.model';
import { DomainEventType, IDomainEvent } from '../events/domain-event.model';
import { eventBus } from '../events/event-bus';
import { sendPaymentSuccessEmail } from '../invoice/invoice-email.service';
import { InvoiceStatus } from '../invoice/invoice.interface';
import Invoice from '../invoice/invoice.model';
import { adminAlertService } from '../notification/admin-alert.service';
import notificationService from '../notification/notification.service';
import { handleInvoicePaid } from '../services/core';
import serviceLifecycleService from '../services/core/service-lifecycle.service';
import Service from '../services/service.model';
import { ServiceStatus } from '../services/types/enums';
import { OPEN_INVOICE_STATUSES, settlementService } from './settlement.service';

const METHOD_LABELS: Record<string, string> = { sslcommerz: 'Card / Mobile Banking', manual: 'Manual payment', mock: 'Mock payment' };

const isPaid = async (invoiceId: string): Promise<boolean> =>
    Boolean(await Invoice.exists({ _id: invoiceId, status: InvoiceStatus.PAID }));

async function notifyPaymentReceived(event: IDomainEvent): Promise<void> {
    const { amount, currency, gateway, creditedToWallet, externalTransactionId, source, sendEmail } = event.payload;
    const invoice = await Invoice.findById(event.aggregateId).lean();
    if (!invoice) return;
    const clientId = invoice.clientId?.toString();
    const label = METHOD_LABELS[gateway] ?? gateway;
    const walletNote = creditedToWallet > 0 ? ` ${creditedToWallet} ${currency} was added to the account credit.` : '';

    auditLogSafe({
        message: `Payment received for invoice ${invoice.invoiceNumber} via ${gateway}: ${amount} ${currency}.${walletNote}`,
        type: 'payment_received',
        category: 'payment',
        actorType: 'system',
        source,
        clientId,
        invoiceId: event.aggregateId,
        status: 'success',
        meta: { gateway, creditedToWallet },
    });

    const client = await Client.findById(invoice.clientId).select('user').lean();
    if (client?.user) {
        await notificationService.create({
            userId: client.user as any,
            clientId: invoice.clientId as any,
            category: 'billing',
            title: `Payment received for Invoice ${invoice.invoiceNumber}`,
            message: `We received your payment of ${amount} ${currency} via ${label}.${walletNote}`,
            linkPath: `/invoices/${event.aggregateId}`,
            linkLabel: 'View invoice',
            meta: { invoiceId: event.aggregateId, tran_id: externalTransactionId },
        });
    }

    // Money we could not use for the invoice (paid twice, cancelled meanwhile) deserves a look.
    const title = creditedToWallet > 0 ? 'Payment added to customer credit' : 'Payment received';
    const message = `Payment of ${amount} ${currency} for ${invoice.invoiceNumber} was received via ${label}.${walletNote}`;
    adminAlertService.notify({
        permission: 'notifications:payment_alerts',
        category: 'payment',
        severity: creditedToWallet > 0 ? 'high' : 'medium',
        source,
        title: `${title} - ${invoice.invoiceNumber}`,
        message,
        linkPath: `/admin/billing/invoices/${event.aggregateId}`,
        linkLabel: 'View invoice',
        clientId,
        invoiceId: event.aggregateId,
        orderId: invoice.orderId?.toString(),
        meta: { gateway, amount, currency, creditedToWallet },
        ...(creditedToWallet > 0 && { email: { subject: `[Payment] ${title}`, html: `<p>${escapeHtml(message)}</p>`, text: message } }),
    }).catch((error: any) => logger.warn(`[Payment] Admin alert failed: ${error?.message || error}`));

    if (!sendEmail) return;
    const sent = await sendPaymentSuccessEmail(event.aggregateId, {
        transactionId: externalTransactionId || 'N/A',
        amountPaid: amount,
        paymentDate: event.createdAt,
        paymentMethodLabel: label,
        source: source === 'cron' ? 'system' : source,
    });
    if (!sent?.success) logger.warn(`[Payment] Receipt for ${invoice.invoiceNumber} was not sent: ${sent?.error}`);
}

/** Nobody should be asked to pay for a service that has ended. */
async function closeInvoicesOfEndedService(serviceId: string): Promise<void> {
    const service = await Service.findById(serviceId).select('status invoiceId').lean();
    if (service && ![ServiceStatus.TERMINATED, ServiceStatus.CANCELLED].includes(service.status)) return;

    const invoices = await Invoice.find({
        status: { $in: OPEN_INVOICE_STATUSES },
        'items.meta.serviceId': { $in: [serviceId, ...(service ? [service._id] : [])] },
    }).lean();
    for (const invoice of invoices) {
        const others = invoice.items
            .map((item) => item.meta?.serviceId?.toString())
            .filter((id): id is string => Boolean(id) && id !== serviceId);
        const stillRunning = await Service.countDocuments({
            _id: { $in: others },
            status: { $nin: [ServiceStatus.TERMINATED, ServiceStatus.CANCELLED] },
        });
        if (stillRunning === 0) {
            await settlementService.cancelInvoice(invoice._id.toString());
            continue;
        }
        const message = `Invoice ${invoice.invoiceNumber} is still open and includes a service that has ended, together with ${stillRunning} running service(s). Remove the ended item.`;
        await adminAlertService.notify({
            permission: 'notifications:payment_alerts',
            category: 'payment',
            severity: 'medium',
            source: 'system',
            title: `Invoice ${invoice.invoiceNumber} needs a correction`,
            message,
            linkPath: `/admin/billing/invoices/${invoice._id}`,
            linkLabel: 'View invoice',
            clientId: invoice.clientId?.toString(),
            serviceId,
            invoiceId: invoice._id.toString(),
        });
    }
}

let registered = false;

/** Everything that happens after money moves. Each handler checks the current state and can be repeated. */
export function registerBillingEventHandlers(): void {
    if (registered) return;
    registered = true;
    const { INVOICE_PAID, INVOICE_UNPAID, INVOICE_CANCELLED, INVOICE_REOPENED, PAYMENT_RECEIVED, SERVICE_ENDED } = DomainEventType;

    eventBus.on(PAYMENT_RECEIVED, 'notify', notifyPaymentReceived);

    eventBus.on(INVOICE_PAID, 'convert-trial', (event) => serviceLifecycleService.convertTrialServicesForPaidInvoice(event.aggregateId));
    eventBus.on(INVOICE_PAID, 'start-first-period', (event) => serviceLifecycleService.startFirstPeriod(event.aggregateId));
    eventBus.on(INVOICE_PAID, 'provision', (event) => handleInvoicePaid(event.aggregateId));
    eventBus.on(INVOICE_PAID, 'renew', (event) => serviceLifecycleService.applyRenewalPayment(event.aggregateId));
    eventBus.on(INVOICE_PAID, 'unsuspend', (event) => serviceLifecycleService.onInvoicePaidUnsuspend(event.aggregateId));
    eventBus.on(INVOICE_PAID, 'affiliate', async (event) => {
        if (await isPaid(event.aggregateId)) await affiliateService.processPaidInvoice(event.aggregateId);
    });

    eventBus.on(INVOICE_UNPAID, 'revert-renewal', (event) => serviceLifecycleService.revertRenewalPayment(event.aggregateId));
    eventBus.on(INVOICE_UNPAID, 'affiliate', async (event) => {
        if (await isPaid(event.aggregateId)) return;
        await affiliateService.reverseCommissionsForInvoice(event.aggregateId, `Invoice status changed to ${event.payload.status}`);
    });

    eventBus.on(INVOICE_CANCELLED, 'waive-renewal', async (event) => {
        // Runs after "revert-renewal" even if both events are handled at the same time.
        await serviceLifecycleService.revertRenewalPayment(event.aggregateId);
        await serviceLifecycleService.waiveCancelledRenewal(event.aggregateId);
    });
    eventBus.on(INVOICE_REOPENED, 'restore-renewal', (event) => serviceLifecycleService.restoreWaivedRenewal(event.aggregateId));
    eventBus.on(SERVICE_ENDED, 'close-invoices', (event) => closeInvoicesOfEndedService(event.aggregateId));

    eventBus.setDeadHandler((event) => {
        const message = `Follow-up work for ${event.type} (${event.aggregateId}) failed ${event.attempts} times: ${event.lastError}`;
        adminAlertService.notify({
            permission: 'notifications:payment_alerts',
            category: 'payment',
            severity: 'critical' as any,
            source: 'system',
            title: 'Billing follow-up failed',
            message,
            linkPath: '/admin/automation',
            linkLabel: 'Open automation monitor',
            email: { subject: '[Action needed] Billing follow-up failed', html: `<p>${escapeHtml(message)}</p>`, text: message },
        }).catch((error: any) => logger.warn(`[Events] Alert failed: ${error?.message || error}`));
    });
}
