import mongoose, { Document, Schema, Types } from 'mongoose';

export enum LedgerEntryType {
    OPENING = 'OPENING',
    PAYMENT = 'PAYMENT',
    PAYMENT_REVERSAL = 'PAYMENT_REVERSAL',
    WALLET_CREDIT = 'WALLET_CREDIT',
    WALLET_DEBIT = 'WALLET_DEBIT',
    WALLET_TO_INVOICE = 'WALLET_TO_INVOICE',
    INVOICE_TO_WALLET = 'INVOICE_TO_WALLET',
}

/** Who the money belongs to. `ref` says which invoice, wallet or gateway. */
export enum LedgerAccount {
    /** Money received by us, per payment method. */
    CASH = 'CASH',
    /** Money applied to one invoice. Its credit total must equal `invoice.credit`. */
    INVOICE = 'INVOICE',
    /** Money we hold for a customer. Its credit total must equal the wallet balance. */
    WALLET = 'WALLET',
    /** Credit given without a payment (affiliate earnings, goodwill, old balances). */
    ADJUSTMENT = 'ADJUSTMENT',
}

export interface LedgerLine {
    account: LedgerAccount;
    ref: string;
    debit: number;
    credit: number;
}

export interface ILedgerEntry extends Document {
    /** Makes a repeated posting fail instead of counting the same money twice. */
    key: string;
    type: LedgerEntryType;
    clientId: Types.ObjectId;
    currency: string;
    /** Integer minor units (paisa, cents). Debits equal credits. */
    lines: LedgerLine[];
    invoiceId?: Types.ObjectId;
    transactionId?: Types.ObjectId;
    actorUserId?: Types.ObjectId;
    note?: string;
    createdAt: Date;
}

const amount = { type: Number, required: true, min: 0, default: 0, validate: Number.isInteger };

const ledgerEntrySchema = new Schema<ILedgerEntry>(
    {
        key: { type: String, required: true, unique: true },
        type: { type: String, enum: Object.values(LedgerEntryType), required: true },
        clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
        currency: { type: String, required: true, uppercase: true, trim: true },
        lines: {
            type: [
                new Schema<LedgerLine>(
                    {
                        account: { type: String, enum: Object.values(LedgerAccount), required: true },
                        ref: { type: String, required: true },
                        debit: amount,
                        credit: amount,
                    },
                    { _id: false }
                ),
            ],
            validate: {
                validator: (lines: LedgerLine[]) => {
                    const debit = lines.reduce((sum, line) => sum + line.debit, 0);
                    const credit = lines.reduce((sum, line) => sum + line.credit, 0);
                    return lines.length >= 2 && debit > 0 && debit === credit;
                },
                message: 'Ledger entry is not balanced',
            },
        },
        invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
        transactionId: { type: Schema.Types.ObjectId, ref: 'PaymentTransaction' },
        actorUserId: { type: Schema.Types.ObjectId, ref: 'User' },
        note: { type: String },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

ledgerEntrySchema.index({ clientId: 1, createdAt: -1 });
ledgerEntrySchema.index({ 'lines.account': 1, 'lines.ref': 1 });

// Append-only: mistakes are corrected with a new, opposite entry.
const refuse = function () {
    throw new Error('Ledger entries cannot be changed or deleted');
};
ledgerEntrySchema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete'],
    refuse
);
ledgerEntrySchema.pre('save', function (next) {
    next(this.isNew ? undefined : new Error('Ledger entries cannot be changed or deleted'));
});

export default mongoose.model<ILedgerEntry>('LedgerEntry', ledgerEntrySchema);
