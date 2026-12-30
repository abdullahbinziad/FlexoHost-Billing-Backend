import type { Types } from 'mongoose';
import { isDuplicateKeyError } from '../../../utils/transaction';
import ServiceActionJob, { IServiceActionJob } from '../models/service-action-job.model';
import { ProvisioningJobStatus, ServiceActionType, SuspensionSource } from '../types/enums';

interface EnqueueInput {
    serviceId: Types.ObjectId | string;
    action: ServiceActionType;
    invoiceId?: unknown;
    source?: SuspensionSource;
    reason?: string;
}

const REPLACES: Record<ServiceActionType, ServiceActionType[]> = {
    [ServiceActionType.SUSPEND]: [ServiceActionType.UNSUSPEND],
    [ServiceActionType.UNSUSPEND]: [ServiceActionType.SUSPEND, ServiceActionType.TERMINATE],
    [ServiceActionType.TERMINATE]: [ServiceActionType.SUSPEND, ServiceActionType.UNSUSPEND],
};

export const serviceActionKey = (serviceId: unknown, action: ServiceActionType): string => `${serviceId}:${action}`;

/**
 * Ask for a suspend, unsuspend or terminate on the server. The service status in our database
 * changes only after the server confirmed it (see the action worker).
 * Returns null when the same action is already waiting.
 */
export async function enqueueServiceAction(input: EnqueueInput): Promise<IServiceActionJob | null> {
    await ServiceActionJob.updateMany(
        { serviceId: input.serviceId, action: { $in: REPLACES[input.action] }, status: ProvisioningJobStatus.QUEUED },
        { $set: { status: ProvisioningJobStatus.CANCELLED, lastError: `Replaced by ${input.action}` }, $unset: { activeKey: 1 } }
    );
    try {
        return await ServiceActionJob.create({ ...input, activeKey: serviceActionKey(input.serviceId, input.action) } as any);
    } catch (error) {
        if (isDuplicateKeyError(error)) return null;
        throw error;
    }
}
