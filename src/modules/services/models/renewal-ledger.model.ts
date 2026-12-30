import mongoose, { Schema, Document } from 'mongoose';

export interface IRenewalLedger extends Document {
    serviceId: mongoose.Types.ObjectId;
    dueDate: Date;
    invoiceId: mongoose.Types.ObjectId;
    paidAt?: Date;
    paidInvoiceId?: mongoose.Types.ObjectId;
    /** Staff cancelled the invoice: this period is not billed, the next one is. */
    waivedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const renewalLedgerSchema = new Schema<IRenewalLedger>(
    {
        serviceId: { type: Schema.Types.ObjectId, ref: 'Service_WHMCS', required: true },
        dueDate: { type: Date, required: true },
        invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true },
        paidAt: { type: Date },
        paidInvoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
        waivedAt: { type: Date },
    },
    {
        timestamps: true,
    }
);

// Idempotency: Ensure exactly one ledger entry per service cycle due date
renewalLedgerSchema.index({ invoiceId: 1 });
renewalLedgerSchema.index({ serviceId: 1, dueDate: 1 }, { unique: true });

export default mongoose.model<IRenewalLedger>('RenewalLedger', renewalLedgerSchema);
