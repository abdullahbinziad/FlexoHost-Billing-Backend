import logger from '../../../utils/logger';
import { registerBillingEventHandlers } from '../../billing/billing-event-handlers';
import { eventBus } from '../../events/event-bus';
import { automationScheduler } from './automation.scheduler';

/** Start the scheduled tasks and the follow-up work of billing events in this process. */
export function startJobs(): void {
    registerBillingEventHandlers();
    eventBus.start();
    automationScheduler.start();
    logger.info('[Jobs] Background jobs started in this process');
}

export async function stopJobs(): Promise<void> {
    automationScheduler.stop();
    await eventBus.stop();
}
