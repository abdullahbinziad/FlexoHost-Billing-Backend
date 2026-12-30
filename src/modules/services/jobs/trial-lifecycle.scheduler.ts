import Invoice from '../../invoice/invoice.model';
import { InvoiceStatus } from '../../invoice/invoice.interface';
import Service from '../service.model';
import { ServiceActionType, ServiceStatus, ServiceType, SuspensionSource } from '../types/enums';
import { enqueueServiceAction } from '../core/service-action-queue';

class TrialLifecycleScheduler {
    async processExpiredTrials(): Promise<{ suspended: number; skippedPaid: number; failed: number }> {
        const now = new Date();
        const services = await Service.find({
            type: ServiceType.HOSTING,
            status: ServiceStatus.ACTIVE,
            'meta.trialProvisioned': true,
            'meta.provisionedWithoutPayment': true,
            'meta.trialSuspendedAt': { $exists: false },
            'meta.trialEndsAt': { $lte: now.toISOString() },
        }).limit(100).exec();

        let suspended = 0;
        let skippedPaid = 0;
        let failed = 0;

        for (const svc of services) {
            try {
                const invoice = svc.invoiceId
                    ? await Invoice.findById(svc.invoiceId).select('status balanceDue invoiceNumber').lean()
                    : null;
                if (invoice && invoice.status === InvoiceStatus.PAID && (invoice.balanceDue ?? 0) <= 0) {
                    skippedPaid++;
                    continue;
                }

                const job = await enqueueServiceAction({
                    serviceId: svc._id as any,
                    invoiceId: svc.invoiceId,
                    action: ServiceActionType.SUSPEND,
                    source: SuspensionSource.TRIAL,
                    reason: 'Trial expired before payment',
                });
                if (!job) continue;
                suspended++;
            } catch {
                failed++;
            }
        }

        return { suspended, skippedPaid, failed };
    }
}

export default new TrialLifecycleScheduler();
