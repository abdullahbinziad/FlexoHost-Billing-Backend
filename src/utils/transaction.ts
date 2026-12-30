import mongoose, { ClientSession } from 'mongoose';

/**
 * Run `work` in a MongoDB transaction. The driver runs it again after a write conflict, so it
 * must only touch the database through `session` and must not call external services.
 */
export async function withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = await mongoose.startSession();
    try {
        let result!: T;
        await session.withTransaction(async () => {
            result = await work(session);
        });
        return result;
    } finally {
        await session.endSession();
    }
}

export const isDuplicateKeyError = (error: any): boolean => error?.code === 11000;
