import mongoose, { Document, Schema } from 'mongoose';

export enum DomainEventType {
    /** Money arrived for an invoice, whatever it was used for. */
    PAYMENT_RECEIVED = 'payment.received',
    /** The invoice has nothing left to pay. */
    INVOICE_PAID = 'invoice.paid',
    /** A paid invoice was opened or cancelled again. */
    INVOICE_UNPAID = 'invoice.unpaid',
    INVOICE_CANCELLED = 'invoice.cancelled',
    INVOICE_REOPENED = 'invoice.reopened',
    SERVICE_ENDED = 'service.ended',
}

export enum DomainEventStatus {
    PENDING = 'PENDING',
    PROCESSING = 'PROCESSING',
    DONE = 'DONE',
    /** Gave up after the last retry. Staff can run it again. */
    DEAD = 'DEAD',
}

export interface IDomainEvent extends Document {
    type: DomainEventType;
    aggregateId: string;
    payload: Record<string, any>;
    status: DomainEventStatus;
    /** Handlers that already finished, so a retry only runs the ones that failed. */
    completedHandlers: string[];
    attempts: number;
    nextAttemptAt: Date;
    lockedAt?: Date;
    lockOwner?: string;
    lastError?: string;
    completedAt?: Date;
    createdAt: Date;
}

const domainEventSchema = new Schema<IDomainEvent>(
    {
        type: { type: String, enum: Object.values(DomainEventType), required: true },
        aggregateId: { type: String, required: true, index: true },
        payload: { type: Schema.Types.Mixed, default: {} },
        status: { type: String, enum: Object.values(DomainEventStatus), default: DomainEventStatus.PENDING },
        completedHandlers: { type: [String], default: [] },
        attempts: { type: Number, default: 0 },
        nextAttemptAt: { type: Date, default: Date.now },
        lockedAt: Date,
        lockOwner: String,
        lastError: String,
        completedAt: Date,
    },
    { timestamps: true, minimize: false }
);

domainEventSchema.index({ status: 1, nextAttemptAt: 1 });
domainEventSchema.index({ completedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

export default mongoose.model<IDomainEvent>('DomainEvent', domainEventSchema);
