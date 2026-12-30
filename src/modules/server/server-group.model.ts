import mongoose, { Schema, Document } from 'mongoose';
import type { FillType } from './server-picker';

/** Servers and products refer to a group by name. */
export interface IServerGroup extends Document {
    name: string;
    fillType: FillType;
}

const serverGroupSchema = new Schema<IServerGroup>(
    {
        // Commas separate group names in older product data.
        name: { type: String, required: true, unique: true, trim: true, maxlength: 60, match: /^[^,]+$/ },
        fillType: { type: String, enum: ['least-full', 'fill-until-full'], default: 'least-full' },
    },
    { timestamps: true }
);

export default mongoose.model<IServerGroup>('ServerGroup', serverGroupSchema);
