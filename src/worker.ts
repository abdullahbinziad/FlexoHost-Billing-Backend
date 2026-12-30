import mongoose from 'mongoose';
import connectDB from './config/database';
import { prepareDatabase } from './config/startup';
import { startJobs, stopJobs } from './modules/services/jobs/start-jobs';
import logger from './utils/logger';

/**
 * Background process: renewals, suspensions, setup on the servers, emails after payments.
 * Run it next to the API with RUN_JOBS_IN_API=false. Several workers can run side by side.
 */
async function startWorker(): Promise<void> {
    await connectDB();
    await prepareDatabase();
    startJobs();
    logger.info('⚙️  Worker is running');
}

async function shutDown(code: number): Promise<void> {
    await stopJobs();
    await mongoose.connection.close();
    process.exit(code);
}

process.on('SIGTERM', () => void shutDown(0));
process.on('unhandledRejection', (error) => {
    logger.error('[Worker] Unhandled rejection:', error);
    void shutDown(1);
});

startWorker().catch((error) => {
    logger.error('[Worker] Failed to start:', error);
    process.exit(1);
});
