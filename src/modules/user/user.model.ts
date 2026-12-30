import mongoose, { Schema } from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import config from '../../config';
import { IUser } from './user.interface';
import { USER_ROLES, MAX_LOGIN_ATTEMPTS, LOCK_TIME } from './user.const';

const userSchema = new Schema<IUser>(
    {
        email: {
            type: String,
            required: [true, 'Email is required'],
            unique: true,
            lowercase: true,
            trim: true,
            match: [
                /^\w+([-.]?\w+)*@\w+([-.]?\w+)*(\.\w{2,3})+$/,
                'Please provide a valid email',
            ],
        },
        password: {
            type: String,
            required: function (this: any) { return !this.googleId && (this.provider === 'local' || !this.provider); },
            minlength: [8, 'Password must be at least 8 characters'],
            select: false,
        },
        googleId: {
            type: String,
            unique: true,
            sparse: true,
            select: false,
        },
        provider: {
            type: String,
            enum: ['local', 'google', 'facebook', 'github'],
            default: 'local',
        },
        providerId: {
            type: String,
            sparse: true,
            select: false,
        },
        role: {
            type: String,
            enum: Object.values(USER_ROLES),
            default: USER_ROLES.USER,
        },
        roleId: {
            type: Schema.Types.ObjectId,
            ref: 'Role',
            default: null,
        },
        active: {
            type: Boolean,
            default: true,
            select: false,
        },
        verified: {
            type: Boolean,
            default: false,
        },
        verificationToken: {
            type: String,
            select: false,
        },
        verificationTokenExpires: {
            type: Date,
            select: false,
        },
        passwordChangedAt: {
            type: Date,
            select: false,
        },
        passwordResetToken: {
            type: String,
            select: false,
        },
        passwordResetExpires: {
            type: Date,
            select: false,
        },
        loginAttempts: {
            type: Number,
            default: 0,
            select: false,
        },
        lockUntil: {
            type: Date,
            select: false,
        },
        refreshToken: {
            type: String,
            select: false,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

// Indexes

userSchema.index({ role: 1 });
userSchema.index({ roleId: 1 });
userSchema.index({ active: 1 });
// Only accounts linked to an external provider have a providerId. A sparse compound index still
// covers email/password users (provider is always set), so it would allow only one of them.
export const USER_PROVIDER_INDEX = {
    name: 'provider_1_providerId_1',
    unique: true,
    partialFilterExpression: { providerId: { $type: 'string' } },
};
userSchema.index({ provider: 1, providerId: 1 }, USER_PROVIDER_INDEX);

// Pre-save middleware to hash password (skip for social-only users with no password)
userSchema.pre('save', async function (next) {
    if (!this.isModified('password')) return next();
    if (!this.password) return next();

    // Hash password
    this.password = await bcrypt.hash(this.password, config.security.bcryptSaltRounds);

    // Set passwordChangedAt
    if (!this.isNew) {
        this.passwordChangedAt = new Date(Date.now() - 1000);
    }

    next();
});

// Instance method to compare passwords
userSchema.methods.comparePassword = async function (
    candidatePassword: string
): Promise<boolean> {
    return await bcrypt.compare(candidatePassword, this.password);
};

// Instance method to check if password was changed after JWT was issued
userSchema.methods.changedPasswordAfter = function (JWTTimestamp: number): boolean {
    if (this.passwordChangedAt) {
        const changedTimestamp = Math.floor(this.passwordChangedAt.getTime() / 1000);
        return JWTTimestamp < changedTimestamp;
    }
    return false;
};

// Instance method to create password reset token
userSchema.methods.createPasswordResetToken = function (): string {
    const resetToken = crypto.randomBytes(32).toString('hex');

    this.passwordResetToken = crypto
        .createHash('sha256')
        .update(resetToken)
        .digest('hex');

    this.passwordResetExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    return resetToken;
};

// Instance method to create verification token
userSchema.methods.createVerificationToken = function (): string {
    const verificationToken = crypto.randomBytes(32).toString('hex');

    this.verificationToken = crypto
        .createHash('sha256')
        .update(verificationToken)
        .digest('hex');

    this.verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    return verificationToken;
};

// Instance method to increment login attempts
userSchema.methods.incrementLoginAttempts = async function (): Promise<void> {
    // If lock has expired, reset attempts
    if (this.lockUntil && this.lockUntil < new Date()) {
        await this.updateOne({
            $set: { loginAttempts: 1 },
            $unset: { lockUntil: 1 },
        });
        return;
    }

    const updates: any = { $inc: { loginAttempts: 1 } };

    // Lock account after max attempts
    if (this.loginAttempts + 1 >= MAX_LOGIN_ATTEMPTS && !this.lockUntil) {
        updates.$set = { lockUntil: new Date(Date.now() + LOCK_TIME) };
    }

    await this.updateOne(updates);
};

// Instance method to reset login attempts
userSchema.methods.resetLoginAttempts = async function (): Promise<void> {
    await this.updateOne({
        $set: { loginAttempts: 0 },
        $unset: { lockUntil: 1 },
    });
};

// Instance method to check if account is locked
userSchema.methods.isLocked = function (): boolean {
    return !!(this.lockUntil && this.lockUntil > new Date());
};

// Query middleware to exclude inactive users by default
userSchema.pre(/^find/, function (this: any, next) {
    // Allow bypassing the default "active" filter for admin operations
    const options = this.getOptions ? this.getOptions() : {};
    const filter = this.getFilter ? this.getFilter() : {};

    if (options?.includeInactive) {
        return next();
    }

    // If the query already specifies `active`, don't override it.
    if (filter && Object.prototype.hasOwnProperty.call(filter, 'active')) {
        return next();
    }

    this.where({ active: { $ne: false } });
    next();
});

const User = mongoose.model<IUser>('User', userSchema);

export default User;
