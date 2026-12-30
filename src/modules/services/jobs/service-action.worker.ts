import crypto from 'crypto';
import ServiceActionJob, { IServiceActionJob } from '../models/service-action-job.model';
import ServiceAuditLog, { ServiceAdminAction } from '../models/service-audit-log.model';
import Service from '../service.model';
import Client from '../../client/client.model';
import Invoice from '../../invoice/invoice.model';
import { InvoiceStatus } from '../../invoice/invoice.interface';
import { ProvisioningJobStatus, ServiceActionType, ServiceStatus, ServiceType, SuspensionSource } from '../types/enums';
import { emailProvider, licenseProvider } from '../providers/stubs';
import { hostingDetailsRepository } from '../repositories';
import serviceLifecycleService from '../core/service-lifecycle.service';
import { vpsService } from '../core/vps.service';
import { serverService } from '../../server/server.service';
import * as emailService from '../../email/email.service';
import { eventBus } from '../../events/event-bus';
import { DomainEventType } from '../../events/domain-event.model';
import { auditLogSafe } from '../../activity-log/activity-log.service';
import { adminAlertService } from '../../notification/admin-alert.service';
import { nextAttemptAfter } from '../../../utils/backoff';
import { escapeHtml } from '../../../utils/string.util';
import { withTransaction } from '../../../utils/transaction';
import config from '../../../config';
import logger from '../../../utils/logger';

const STALE_LOCK_MS = 5 * 60 * 1000;
const BATCH_SIZE = 50;

const SERVICE_LABELS: Record<string, string> = {
    [ServiceType.HOSTING]: 'Hosting Service',
    [ServiceType.VPS]: 'VPS',
    [ServiceType.EMAIL]: 'Email Service',
    [ServiceType.LICENSE]: 'License',
    [ServiceType.DOMAIN]: 'Domain',
};

const eventName = (type: string, change: 'suspended' | 'unsuspended' | 'terminated'): string => {
    if (change !== 'terminated') return `service_${change}`;
    if (type === ServiceType.HOSTING) return 'hosting_terminated';
    return type === ServiceType.VPS ? 'vps_terminated' : 'service_terminated';
};

export class ServiceActionWorker {
    async processQueuedJobs(): Promise<number> {
        let processed = 0;
        while (processed < BATCH_SIZE) {
            const job = await this.claim();
            if (!job) break;
            await this.run(job);
            processed += 1;
        }
        return processed;
    }

    private claim(): Promise<IServiceActionJob | null> {
        const now = new Date();
        return ServiceActionJob.findOneAndUpdate(
            {
                $or: [
                    {
                        status: ProvisioningJobStatus.QUEUED,
                        $and: [{ $or: [{ nextAttemptAt: { $lte: now } }, { nextAttemptAt: { $exists: false } }, { nextAttemptAt: null }] }],
                    },
                    { status: ProvisioningJobStatus.RUNNING, lockedAt: { $lt: new Date(now.getTime() - STALE_LOCK_MS) } },
                ],
            },
            {
                $set: { status: ProvisioningJobStatus.RUNNING, lockedAt: now, lockOwner: crypto.randomUUID() },
                $inc: { attempts: 1 },
            },
            { new: true, sort: { createdAt: 1 } }
        ).exec();
    }

    private async run(job: IServiceActionJob): Promise<void> {
        const finish = (status: ProvisioningJobStatus, extra: Record<string, unknown> = {}, keepActive = false) =>
            ServiceActionJob.updateOne(
                { _id: job._id, lockOwner: job.lockOwner },
                { $set: { status, ...extra }, $unset: { lockedAt: 1, lockOwner: 1, ...(!keepActive && { activeKey: 1 }) } }
            );
        try {
            const service = await Service.findById(job.serviceId);
            const skip = service ? await this.reasonToSkip(job, service) : 'Service no longer exists';
            if (!service || skip) {
                await finish(ProvisioningJobStatus.CANCELLED, { lastError: skip });
                return;
            }
            await this.executeOnServer(job, service);
            await this.saveResult(job, service);
            await this.undoLateSuspend(job);
            await finish(ProvisioningJobStatus.SUCCESS);
        } catch (error: any) {
            const lastError = error?.message || 'Unknown error executing action';
            logger.warn(`[ServiceAction] ${job.action} for ${job.serviceId} failed (attempt ${job.attempts}): ${lastError}`);
            const gaveUp = job.attempts >= job.maxAttempts;
            await finish(
                gaveUp ? ProvisioningJobStatus.FAILED : ProvisioningJobStatus.QUEUED,
                { lastError, nextAttemptAt: nextAttemptAfter(job.attempts) },
                !gaveUp
            );
            if (gaveUp) this.alertFailure(job, lastError);
        }
    }

    /** The world may have changed while the job was waiting, for example because the customer paid. */
    private async reasonToSkip(job: IServiceActionJob, service: any): Promise<string | undefined> {
        if ([ServiceStatus.TERMINATED, ServiceStatus.CANCELLED].includes(service.status)) return `Service is ${service.status}`;
        if (job.action === ServiceActionType.UNSUSPEND) {
            return service.status === ServiceStatus.SUSPENDED ? undefined : `Service is ${service.status}`;
        }
        if (job.action === ServiceActionType.SUSPEND) {
            if (service.status !== ServiceStatus.ACTIVE) return `Service is ${service.status}`;
            if (job.source !== SuspensionSource.ADMIN && job.invoiceId) {
                const invoice = await Invoice.findById(job.invoiceId).select('status').lean();
                if (!invoice || invoice.status === InvoiceStatus.PAID || (invoice.status === InvoiceStatus.CANCELLED && job.source === SuspensionSource.BILLING)) {
                    return 'Invoice is no longer due';
                }
            }
            return undefined;
        }
        // Terminating for non-payment is only right while the service is still suspended for it.
        if (job.source && job.source !== SuspensionSource.ADMIN && service.status !== ServiceStatus.SUSPENDED) {
            return `Service is ${service.status}`;
        }
        return undefined;
    }

    private async executeOnServer(job: IServiceActionJob, service: any): Promise<void> {
        const remoteId = service.provisioning?.remoteId;
        switch (service.type) {
            case ServiceType.HOSTING:
                return this.executeHostingAction(job, service);
            case ServiceType.VPS:
                return vpsService.applyLifecycleAction(service._id.toString(), job.action);
            case ServiceType.EMAIL:
                if (!remoteId) return;
                if (job.action === ServiceActionType.SUSPEND) await emailProvider.suspendPlan(remoteId);
                if (job.action === ServiceActionType.UNSUSPEND) await emailProvider.restorePlan(remoteId);
                if (job.action === ServiceActionType.TERMINATE) await emailProvider.cancelPlan(remoteId);
                return;
            case ServiceType.LICENSE:
                if (!remoteId) return;
                if (job.action === ServiceActionType.UNSUSPEND) await licenseProvider.enableLicense(remoteId);
                else await licenseProvider.disableLicense(remoteId);
                return;
            default: // domains, SSL: nothing to do on a server
        }
    }

    private async executeHostingAction(job: IServiceActionJob, service: any): Promise<void> {
        const details = await hostingDetailsRepository.findByServiceId(service._id.toString());
        const username = details?.accountUsername;
        if (!details?.serverId && !username) {
            logger.warn(`[ServiceAction] Hosting service ${service._id} is not linked to a server; only the status changes.`);
            return;
        }
        if (!details?.serverId || !username) {
            throw new Error('Hosting service has no linked server or cPanel username');
        }
        const client = await serverService.getWhmClient(details.serverId.toString());
        if (!client) throw new Error(`WHM client unavailable for server ${details.serverId}. Configure API token in Admin → Servers.`);

        if (job.action === ServiceActionType.SUSPEND) await client.suspendAccount(username, job.reason || 'Automated Suspension');
        else if (job.action === ServiceActionType.UNSUSPEND) await client.unsuspendAccount(username);
        else await client.terminateAccount(username);
        logger.info(`[ServiceAction] WHM ${job.action} ${username} for service ${service._id}`);
    }

    private async saveResult(job: IServiceActionJob, service: any): Promise<void> {
        const now = new Date();
        const before = { status: service.status, suspendedAt: service.suspendedAt, reason: service.meta?.suspendReason };
        const set: Record<string, unknown> = {};
        const unset: Record<string, 1> = {};
        let change: 'suspended' | 'unsuspended' | 'terminated';

        if (job.action === ServiceActionType.SUSPEND) {
            change = 'suspended';
            Object.assign(set, {
                status: ServiceStatus.SUSPENDED,
                suspendedAt: now,
                'meta.suspensionSource': job.source ?? SuspensionSource.ADMIN,
                'meta.suspendReason': job.reason || 'Automated suspension',
            });
            if (job.source === SuspensionSource.TRIAL) set['meta.trialSuspendedAt'] = now.toISOString();
            unset['meta.autoSuspendAt'] = 1; // otherwise lifting the suspension would only last until the next run
        } else if (job.action === ServiceActionType.UNSUSPEND) {
            change = 'unsuspended';
            Object.assign(set, { status: ServiceStatus.ACTIVE, 'meta.unsuspendedAt': now });
            Object.assign(unset, { suspendedAt: 1, 'meta.suspendReason': 1, 'meta.suspensionSource': 1, 'meta.trialSuspendedAt': 1 });
        } else {
            change = 'terminated';
            Object.assign(set, { status: ServiceStatus.TERMINATED, terminatedAt: now });
            unset['meta.autoTerminateAt'] = 1;
        }

        await withTransaction(async (session) => {
            await Service.updateOne({ _id: service._id }, { $set: set, ...(Object.keys(unset).length && { $unset: unset }) }, { session });
            await ServiceAuditLog.create(
                [
                    {
                        clientId: service.clientId,
                        serviceId: service._id,
                        action: ServiceAdminAction[job.action],
                        beforeSnapshot: before,
                        afterSnapshot: { status: set.status, reason: job.reason, invoiceId: job.invoiceId },
                    },
                ],
                { session }
            );
            if (change === 'terminated') {
                await eventBus.publish(DomainEventType.SERVICE_ENDED, service._id, { reason: job.reason }, session);
            }
        });
        eventBus.kick();

        auditLogSafe({
            message: `Service ${service.serviceNumber || service._id} ${change}${job.reason ? `: ${job.reason}` : ''}`,
            type: eventName(service.type, change) as any,
            category: 'service',
            actorType: 'system',
            source: 'cron',
            clientId: service.clientId?.toString(),
            serviceId: service._id.toString(),
            invoiceId: job.invoiceId?.toString(),
        });
        if (change !== 'unsuspended') {
            this.emailCustomer(change, service, job, String(set['meta.suspendReason'] || job.reason || service.meta?.suspendReason || 'Unpaid invoice'))
                .catch((error) => logger.warn(`[ServiceAction] ${change} email failed: ${error?.message || error}`));
        }
    }

    /** The customer may pay in the seconds in which the server suspends the account. */
    private async undoLateSuspend(job: IServiceActionJob): Promise<void> {
        if (job.action !== ServiceActionType.SUSPEND || job.source === SuspensionSource.ADMIN || !job.invoiceId) return;
        const invoice = await Invoice.findById(job.invoiceId).select('status').lean();
        if (invoice?.status === InvoiceStatus.PAID) await serviceLifecycleService.onInvoicePaidUnsuspend(invoice._id as any);
    }

    private alertFailure(job: IServiceActionJob, lastError: string): void {
        const message = `${job.action} failed for service ${job.serviceId}: ${lastError}`;
        adminAlertService.notify({
            permission: 'notifications:service_alerts',
            category: 'service',
            severity: 'high',
            source: 'cron',
            title: `Service action failed - ${job.action}`,
            message,
            linkPath: '/admin/automation',
            linkLabel: 'Open automation monitor',
            serviceId: job.serviceId?.toString(),
            invoiceId: job.invoiceId?.toString(),
            email: { subject: `[Service Alert] ${job.action} failed`, html: `<p>${escapeHtml(message)}</p>`, text: message },
            meta: { action: job.action, jobId: String(job._id), error: lastError },
        }).catch((error: any) => logger.warn('[ServiceAction] Admin failure alert failed:', error?.message || error));
    }

    private async emailCustomer(change: 'suspended' | 'terminated', service: any, job: IServiceActionJob, reason: string): Promise<void> {
        const client: any = await Client.findById(service.clientId)
            .select('contactEmail firstName lastName user')
            .populate('user', 'email')
            .lean();
        const to = client?.contactEmail || client?.user?.email;
        if (!to) return;

        const baseUrl = config.frontendUrl.replace(/\/$/, '');
        const common = {
            customerName: [client.firstName, client.lastName].filter(Boolean).join(' ').trim() || 'Customer',
            serviceName: SERVICE_LABELS[service.type] || 'Service',
            serviceIdentifier: service.serviceNumber || String(service._id),
            supportUrl: `${baseUrl}/tickets/new`,
        };
        await emailService.sendTemplatedEmail({
            to,
            templateKey: change === 'suspended' ? 'service.suspended' : 'service.terminated',
            props: change === 'suspended'
                ? { ...common, suspensionReason: reason, restoreActionUrl: job.invoiceId ? `${baseUrl}/invoices/${job.invoiceId}` : `${baseUrl}/hosting` }
                : { ...common, terminationReason: reason, restoreInfoUrl: `${baseUrl}/hosting` },
            logContext: {
                clientId: client._id?.toString(),
                serviceId: service._id?.toString(),
                source: 'system',
                actorType: 'system',
                emailType: `service.${change}`,
                bodyPreview: `Service ${change}: ${common.serviceIdentifier}`,
            },
        } as any);
    }
}

export default new ServiceActionWorker();
