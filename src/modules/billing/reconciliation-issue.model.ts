import mongoose, { Document, Schema } from 'mongoose';

export enum ReconciliationIssueKind {
    INVOICE_LEDGER = 'INVOICE_LEDGER',
    WALLET_LEDGER = 'WALLET_LEDGER',
    PAID_WITHOUT_LEDGER = 'PAID_WITHOUT_LEDGER',
    PAID_NOT_DELIVERED = 'PAID_NOT_DELIVERED',
    PAID_NOT_RENEWED = 'PAID_NOT_RENEWED',
    FOLLOW_UP_FAILED = 'FOLLOW_UP_FAILED',
}

export interface IReconciliationIssue extends Document {
    kind: ReconciliationIssueKind;
    refId: string;
    message: string;
    linkPath?: string;
    status: 'OPEN' | 'RESOLVED';
    lastSeenAt: Date;
    resolvedAt?: Date;
    createdAt: Date;
}

const reconciliationIssueSchema = new Schema<IReconciliationIssue>(
    {
        kind: { type: String, enum: Object.values(ReconciliationIssueKind), required: true },
        refId: { type: String, required: true },
        message: { type: String, required: true },
        linkPath: String,
        status: { type: String, enum: ['OPEN', 'RESOLVED'], default: 'OPEN' },
        lastSeenAt: { type: Date, required: true },
        resolvedAt: Date,
    },
    { timestamps: true }
);

reconciliationIssueSchema.index({ kind: 1, refId: 1 }, { unique: true });
reconciliationIssueSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model<IReconciliationIssue>('ReconciliationIssue', reconciliationIssueSchema);
