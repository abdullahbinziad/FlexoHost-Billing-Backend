const MINUTE = 60_000;
const STEPS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE, 3 * 60 * MINUTE, 6 * 60 * MINUTE];

/** When to try again after the given number of failed attempts (1 = the first failure). */
export const nextAttemptAfter = (attempts: number, now: Date = new Date()): Date =>
    new Date(now.getTime() + STEPS[Math.min(Math.max(attempts, 1), STEPS.length) - 1]);
