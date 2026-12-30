import mongoose, { Document, Schema, Types } from 'mongoose';

export enum PaymentAttemptStatus {
    /** Sent to the gateway, no confirmed result yet. */
    OPEN = 'OPEN',
    SUCCESS = 'SUCCESS',
    /** The gateway never confirmed it within the check window. */
    EXPIRED = 'EXPIRED',
}

export interface IPaymentAttempt extends Document {
    gateway: string;
    tranId: string;
    invoiceId: Types.ObjectId;
    clientId: Types.ObjectId;
    amount: number;
    currency: string;
    status: PaymentAttemptStatus;
    nextCheckAt: Date;
    checks: number;
    createdAt: Date;
}

/** One row per trip to the gateway, so a lost callback can be found by asking the gateway later. */
const paymentAttemptSchema = new Schema<IPaymentAttempt>(
    {
        gateway: { type: String, required: true },
        tranId: { type: String, required: true },
        invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
        clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
        amount: { type: Number, required: true },
        currency: { type: String, required: true },
        status: { type: String, enum: Object.values(PaymentAttemptStatus), default: PaymentAttemptStatus.OPEN },
        nextCheckAt: { type: Date, required: true },
        checks: { type: Number, default: 0 },
    },
    { timestamps: true }
);

paymentAttemptSchema.index({ gateway: 1, tranId: 1 }, { unique: true });
paymentAttemptSchema.index({ status: 1, nextCheckAt: 1 });

export default mongoose.model<IPaymentAttempt>('PaymentAttempt', paymentAttemptSchema);
