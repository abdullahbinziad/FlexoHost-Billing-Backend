import mongoose, { Schema, Document } from 'mongoose';
import { ServiceActionType, ProvisioningJobStatus, SuspensionSource } from '../types/enums';

export interface IServiceActionJob extends Document {
    serviceId: mongoose.Types.ObjectId;
    invoiceId?: mongoose.Types.ObjectId;
    action: ServiceActionType;
    status: ProvisioningJobStatus;
    source?: SuspensionSource;
    reason?: string;
    /** Set while the job is waiting or running, so a service has at most one such job per action. */
    activeKey?: string;
    nextAttemptAt?: Date;
    attempts: number;
    maxAttempts: number;
    lockedAt?: Date;
    lockOwner?: string;
    lastError?: string;
    createdAt: Date;
    updatedAt: Date;
}

const serviceActionJobSchema = new Schema<IServiceActionJob>(
    {
        serviceId: { type: Schema.Types.ObjectId, ref: 'Service', required: true, index: true },
        invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
        source: { type: String, enum: Object.values(SuspensionSource) },
        reason: { type: String },
        activeKey: { type: String },
        nextAttemptAt: { type: Date },
        action: { type: String, enum: Object.values(ServiceActionType), required: true, index: true },
        status: {
            type: String,
            enum: Object.values(ProvisioningJobStatus),
            default: ProvisioningJobStatus.QUEUED,
            required: true,
            index: true
        },
        attempts: { type: Number, default: 0, required: true },
        maxAttempts: { type: Number, default: 6, required: true },
        lockedAt: { type: Date },
        lockOwner: { type: String },
        lastError: { type: String },
    },
    {
        timestamps: true,
    }
);

// Indexes optimized for finding jobs to process
serviceActionJobSchema.index({ status: 1, lockedAt: 1, attempts: 1 });
serviceActionJobSchema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } });

const ServiceActionJob = mongoose.model<IServiceActionJob>('ServiceActionJob', serviceActionJobSchema);
export default ServiceActionJob;
