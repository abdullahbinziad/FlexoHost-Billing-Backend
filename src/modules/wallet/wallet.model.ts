import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IWallet extends Document {
    clientId: Types.ObjectId;
    currency: string;
    /** Integer minor units (paisa, cents). Changed only by the wallet service, with a ledger entry. */
    balance: number;
}

const walletSchema = new Schema<IWallet>(
    {
        clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true },
        currency: { type: String, required: true, uppercase: true, trim: true },
        balance: { type: Number, required: true, default: 0, min: 0, validate: Number.isInteger },
    },
    { timestamps: true }
);

walletSchema.index({ clientId: 1, currency: 1 }, { unique: true });

export default mongoose.model<IWallet>('Wallet', walletSchema);
