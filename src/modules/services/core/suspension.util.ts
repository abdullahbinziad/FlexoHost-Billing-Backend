import { SuspensionSource } from '../types/enums';

/** Suspensions saved before the source was stored are recognised by the reason text we used. */
export function getSuspensionSource(service: any): SuspensionSource {
    const stored = service?.meta?.suspensionSource;
    if (Object.values(SuspensionSource).includes(stored)) return stored;
    const reason = String(service?.meta?.suspendReason || '');
    if (reason.startsWith('Overdue unpaid invoice')) return SuspensionSource.BILLING;
    if (reason.startsWith('Trial expired')) return SuspensionSource.TRIAL;
    return SuspensionSource.ADMIN;
}

export const isLiftedByPayment = (source: SuspensionSource): boolean => source !== SuspensionSource.ADMIN;
