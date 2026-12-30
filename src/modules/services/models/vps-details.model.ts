import mongoose, { Schema, Document } from 'mongoose';

export interface IVpsServiceDetails extends Document {
    serviceId: mongoose.Types.ObjectId;
    provider: string;
    region: string;
    serverId?: mongoose.Types.ObjectId;
    hostname?: string;
    /** Plan name on the server */
    planName?: string;
    plan: {
        cpuCores: number;
        ramMb: number;
        diskGb: number;
    };
    osImage: string;
    ipAddresses: string[];
    instanceRemoteId?: string;
    credentialSecretId?: string;
    /** Encrypted. Saved before the VPS is created, so a retry can still tell the customer the password. */
    rootPasswordSealed?: string;
    createdAt: Date;
    updatedAt: Date;
}

const vpsServiceDetailsSchema = new Schema<IVpsServiceDetails>({
    serviceId: { type: Schema.Types.ObjectId, ref: 'Service_WHMCS', required: true, unique: true },
    provider: { type: String, required: true },
    region: { type: String, required: true },
    serverId: { type: Schema.Types.ObjectId, ref: 'Server' },
    hostname: { type: String },
    planName: { type: String },
    plan: {
        cpuCores: { type: Number, required: true },
        ramMb: { type: Number, required: true },
        diskGb: { type: Number, required: true },
    },
    osImage: { type: String, required: true },
    ipAddresses: { type: [String], default: [] },
    instanceRemoteId: { type: String },
    credentialSecretId: { type: String, select: false }, // Never return safely hidden strings
    rootPasswordSealed: { type: String, select: false },
}, { timestamps: true });

const VpsServiceDetails = mongoose.model<IVpsServiceDetails>('VpsServiceDetails', vpsServiceDetailsSchema);
export default VpsServiceDetails;
