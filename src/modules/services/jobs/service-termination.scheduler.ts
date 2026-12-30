import Service from '../service.model';
import Invoice from '../../invoice/invoice.model';
import TerminationWarningLog from '../models/termination-warning-log.model';
import { ServiceStatus, ServiceActionType, ServiceType, SuspensionSource } from '../types/enums';
import { enqueueServiceAction } from '../core/service-action-queue';
import { getSuspensionSource, isLiftedByPayment } from '../core/suspension.util';
import { getBillingSettings } from '../../billing-settings/billing-settings.service';
import config from '../../../config';
import * as emailService from '../../email/email.service';
import notificationService from '../../notification/notification.service';
import logger from '../../../utils/logger';
import { auditLogSafe } from '../../activity-log/activity-log.service';

const SERVICE_TYPE_LABELS: Record<string, string> = {
    HOSTING: 'Hosting Service',
    VPS: 'VPS',
    EMAIL: 'Email Service',
    LICENSE: 'License',
    DOMAIN: 'Domain',
};

export class ServiceTerminationScheduler {
    /**
     * Send termination warning emails for suspended services X days before termination.
     */
    async processTerminationWarnings(): Promise<{ warningsSent: number }> {
        const settings = await getBillingSettings();
        const daysBeforeTermination = settings.daysBeforeTermination ?? 30;
        const warningDays = settings.terminationWarningDays ?? [7, 3, 1];
        const daysToCheck = warningDays.filter((d) => d > 0 && d < daysBeforeTermination);
        if (daysToCheck.length === 0) return { warningsSent: 0 };

        const now = new Date();
        const baseUrl = config.frontendUrl.replace(/\/$/, '');

        const suspendedServices = await Service.find({
            status: ServiceStatus.SUSPENDED,
            type: { $ne: ServiceType.DOMAIN },
            suspendedAt: { $exists: true, $ne: null },
        })
            .populate({ path: 'clientId', select: 'contactEmail firstName lastName user', populate: { path: 'user', select: 'email' } })
            .lean()
            .exec();

        let warningsSent = 0;

        for (const svc of suspendedServices) {
            const suspendedAt = svc.suspendedAt ? new Date(svc.suspendedAt) : null;
            if (!suspendedAt || !isLiftedByPayment(getSuspensionSource(svc))) continue;

            const terminationDate = new Date(suspendedAt);
            terminationDate.setDate(terminationDate.getDate() + daysBeforeTermination);

            const msRemaining = terminationDate.getTime() - now.getTime();
            const daysRemaining = Math.ceil(msRemaining / (24 * 60 * 60 * 1000));

            if (!daysToCheck.includes(daysRemaining)) continue;

            const reminderType = `TERMINATION_WARN_${daysRemaining}`;
            const existing = await TerminationWarningLog.findOne({ serviceId: svc._id, reminderType });
            if (existing) continue;

            const client = svc.clientId as any;
            const clientEmail = client?.contactEmail || client?.user?.email;
            if (!clientEmail) {
                logger.warn(`[Termination] No email for service ${svc._id}, skipping warning`);
                continue;
            }

            const customerName = client?.firstName || client?.lastName
                ? `${client?.firstName || ''} ${client?.lastName || ''}`.trim()
                : 'Customer';
            const serviceName = SERVICE_TYPE_LABELS[(svc as any).type] || 'Service';
            const serviceIdentifier = (svc as any).serviceNumber || svc._id?.toString() || 'N/A';
            const terminationReason = (svc as any).meta?.suspendReason || 'Unpaid invoice';

            // Find linked invoice for restore URL
            const invoice = await Invoice.findOne({
                'items.meta.serviceId': svc._id,
                status: { $in: ['UNPAID', 'OVERDUE'] },
            }).lean();
            const restoreActionUrl = invoice
                ? `${baseUrl}/invoices/${invoice._id}/pay`
                : `${baseUrl}/client`;
            const supportUrl = `${baseUrl}/support`;

            try {
                await emailService.sendTemplatedEmail({
                    to: clientEmail,
                    templateKey: 'service.termination_warning',
                    props: {
                        customerName,
                        serviceName,
                        serviceIdentifier,
                        terminationReason,
                        daysRemaining,
                        terminationDate: terminationDate.toLocaleDateString(),
                        restoreActionUrl,
                        supportUrl,
                    },
                    logContext: {
                        clientId: (client._id ?? client)?.toString?.(),
                        serviceId: svc._id?.toString?.(),
                        invoiceId: invoice?._id?.toString?.(),
                        source: 'cron',
                        actorType: 'system',
                        emailType: 'service.termination_warning',
                        bodyPreview: `Termination warning for ${serviceIdentifier}`,
                    },
                });
                const notificationUserId = client?.user?._id || client?.user;
                if (notificationUserId) {
                    await notificationService.create({
                        userId: notificationUserId,
                        clientId: client._id,
                        category: 'service',
                        title: `${serviceName} termination warning`,
                        message: `${serviceIdentifier} may be terminated in ${daysRemaining} day${daysRemaining === 1 ? '' : 's'}.`,
                        linkPath: invoice ? `/invoices/${invoice._id.toString()}` : '/all-services',
                        linkLabel: invoice ? 'View invoice' : 'View services',
                        meta: {
                            serviceId: svc._id?.toString?.(),
                            invoiceId: invoice?._id?.toString?.(),
                            reminderType,
                            daysRemaining,
                        },
                    });
                }

                await TerminationWarningLog.create({ serviceId: svc._id, reminderType });
                warningsSent++;
                auditLogSafe({
                    message: `Termination warning sent to ${customerName} for ${serviceName} (${daysRemaining} days)`,
                    type: 'email_sent',
                    category: 'email',
                    actorType: 'system',
                    source: 'cron',
                    clientId: (client._id ?? client)?.toString?.(),
                    meta: { reminderType, serviceId: svc._id?.toString?.() },
                });
            } catch (err: any) {
                logger.warn(`[Termination] Warning email failed for service ${svc._id}:`, err?.message);
            }
        }

        if (warningsSent > 0) {
            console.log(`[Scheduler] Termination warnings sent: ${warningsSent}`);
        }
        return { warningsSent };
    }

    /** Ask for termination of services that stayed suspended for non-payment too long, or that staff scheduled. */
    async processTerminations(): Promise<number> {
        const { daysBeforeTermination } = await getBillingSettings();
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - (daysBeforeTermination ?? 30));
        let queued = 0;

        const suspended = await Service.find({
            status: ServiceStatus.SUSPENDED,
            type: { $ne: ServiceType.DOMAIN },
            suspendedAt: { $lte: cutoff },
        }).lean();
        for (const service of suspended) {
            const source = getSuspensionSource(service);
            if (!isLiftedByPayment(source)) continue; // abuse cases are for staff to decide
            const job = await enqueueServiceAction({
                serviceId: service._id as any,
                action: ServiceActionType.TERMINATE,
                source,
                reason: service.meta?.suspendReason || 'Prolonged non-payment',
            });
            if (job) queued++;
        }

        const scheduled = await Service.find({
            status: { $in: [ServiceStatus.ACTIVE, ServiceStatus.SUSPENDED, ServiceStatus.PROVISIONING] },
            'meta.autoTerminateAt': { $type: 'string', $lte: new Date().toISOString() },
        }).select('_id').lean();
        for (const service of scheduled) {
            const job = await enqueueServiceAction({
                serviceId: service._id as any,
                action: ServiceActionType.TERMINATE,
                source: SuspensionSource.ADMIN,
                reason: 'Scheduled by staff',
            });
            if (job) queued++;
        }
        return queued;
    }
}

export default new ServiceTerminationScheduler();
