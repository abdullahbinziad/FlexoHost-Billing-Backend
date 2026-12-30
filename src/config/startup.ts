import type { Model } from 'mongoose';
import { getBillingSettings } from '../modules/billing-settings/billing-settings.service';
import PaymentAttempt from '../modules/payment/payment-attempt.model';
import ReconciliationIssue from '../modules/billing/reconciliation-issue.model';
import { refreshDomainSystemSettingsCache } from '../modules/domain/domain-system-settings.service';
import DomainEvent from '../modules/events/domain-event.model';
import { setRuntimeBdtRateToBase } from '../modules/exchange-rate/runtime-fx-rate.service';
import Invoice from '../modules/invoice/invoice.model';
import LedgerEntry from '../modules/ledger/ledger-entry.model';
import { serverGroupService } from '../modules/server/server-group.service';
import { serverService } from '../modules/server/server.service';
import RenewalLedger from '../modules/services/models/renewal-ledger.model';
import ServiceActionJob from '../modules/services/models/service-action-job.model';
import PaymentTransaction from '../modules/transaction/transaction.model';
import { ensureUserProviderIndex } from '../modules/user/user-index.migration';
import Wallet from '../modules/wallet/wallet.model';
import logger from '../utils/logger';
import { isDuplicateKeyError } from '../utils/transaction';

/**
 * Payments rely on these unique indexes and transactions cannot create collections on every
 * MongoDB version, so make sure they exist before the first request.
 */
async function ensureBillingIndexes(): Promise<void> {
    const oldActionIndex = 'serviceId_1_action_1_invoiceId_1';
    const actionIndexes = await ServiceActionJob.collection.indexes().catch(() => []);
    if (actionIndexes.some((index) => index.name === oldActionIndex)) {
        await ServiceActionJob.collection.dropIndex(oldActionIndex);
        logger.info('[Database] Dropped the old service action index');
    }

    // Older manual payments stored an empty id, which the unique index would treat as a duplicate.
    await PaymentTransaction.updateMany({ externalTransactionId: '' }, { $unset: { externalTransactionId: 1 } });

    const models: Model<any>[] = [
        LedgerEntry, Wallet, DomainEvent, PaymentAttempt, ReconciliationIssue, PaymentTransaction, ServiceActionJob, RenewalLedger, Invoice,
    ];
    for (const model of models) {
        await model.createCollection();
        try {
            await model.createIndexes();
        } catch (error: any) {
            // Most likely old duplicate rows. The application-level checks still work, but staff must know.
            logger.error(`[Database] Index on ${model.collection.name} failed: ${error?.message || error}`);
        }
    }
}

async function prepareOnce(): Promise<void> {
    await ensureUserProviderIndex();
    await ensureBillingIndexes();
    await serverGroupService.ensureGroups();
    await serverService.sealLegacyPasswords();
    setRuntimeBdtRateToBase((await getBillingSettings()).exchangeRateBdt);
    await refreshDomainSystemSettingsCache();
}

/**
 * Shared by the API and the worker process. Run after the database is connected. On a new
 * database both may create the same first records at once; the one that is late simply looks again.
 */
export async function prepareDatabase(): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await prepareOnce();
        } catch (error) {
            if (!isCreatedMeanwhile(error) || attempt >= 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
    }
}

/** Duplicate key, or an index that another process dropped or is building. */
function isCreatedMeanwhile(error: any): boolean {
    return isDuplicateKeyError(error) || ['IndexNotFound', 'NamespaceExists', 'BackgroundOperationInProgressForNamespace'].includes(error?.codeName);
}
