import User, { USER_PROVIDER_INDEX } from './user.model';
import logger from '../../utils/logger';

/**
 * MongoDB keeps an existing index when only its options change. Replace the old sparse index,
 * which blocks a second email/password signup, with the partial one from the schema.
 */
export async function ensureUserProviderIndex(): Promise<void> {
    await User.init().catch(() => undefined); // fails while the old index is still there

    const indexes = await User.collection.indexes();
    const current = indexes.find((index) => index.name === USER_PROVIDER_INDEX.name);
    if (current?.partialFilterExpression) return;

    if (current) await User.collection.dropIndex(USER_PROVIDER_INDEX.name);
    await User.collection.createIndex({ provider: 1, providerId: 1 }, USER_PROVIDER_INDEX);
    await User.createIndexes();
    logger.info('[Database] Rebuilt users provider index');
}
