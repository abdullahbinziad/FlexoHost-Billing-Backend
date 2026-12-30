import { BillingCycle } from '../types/enums';

const MONTHS: Record<BillingCycle, number> = {
    [BillingCycle.MONTHLY]: 1,
    [BillingCycle.QUARTERLY]: 3,
    [BillingCycle.SEMIANNUALLY]: 6,
    [BillingCycle.ANNUALLY]: 12,
    [BillingCycle.BIENNIALLY]: 24,
    [BillingCycle.TRIENNIALLY]: 36,
    [BillingCycle.ONE_TIME]: 0,
};

/** Add whole billing cycles. A date the target month does not have becomes its last day (31 Jan → 28 Feb). */
export function addBillingCycles(date: Date, cycle: BillingCycle, count: number): Date {
    const next = new Date(date);
    const day = next.getDate();
    next.setDate(1);
    next.setMonth(next.getMonth() + (MONTHS[cycle] ?? 0) * count);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return next;
}

export const addBillingCycleToDate = (date: Date, cycle: BillingCycle): Date => addBillingCycles(date, cycle, 1);

export function computeInitialNextDueDate(startDate: Date, cycle: BillingCycle): Date {
    return addBillingCycleToDate(startDate, cycle);
}
