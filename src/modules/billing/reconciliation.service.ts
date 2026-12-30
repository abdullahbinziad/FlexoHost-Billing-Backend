import { fromMinor, toMinor } from '../../utils/money';
import logger from '../../utils/logger';
import { escapeHtml } from '../../utils/string.util';
import DomainEvent, { DomainEventStatus } from '../events/domain-event.model';
import { InvoiceStatus } from '../invoice/invoice.interface';
import Invoice from '../invoice/invoice.model';
import LedgerEntry, { LedgerAccount } from '../ledger/ledger-entry.model';
import { walletRef } from '../ledger/ledger.service';
import { adminAlertService } from '../notification/admin-alert.service';
import RenewalLedger from '../services/models/renewal-ledger.model';
import Service from '../services/service.model';
import { ServiceStatus } from '../services/types/enums';
import Wallet from '../wallet/wallet.model';
import ReconciliationIssue, { ReconciliationIssueKind } from './reconciliation-issue.model';

interface Finding {
    kind: ReconciliationIssueKind;
    refId: string;
    message: string;
    linkPath?: string;
}

const HOUR = 60 * 60 * 1000;
const invoiceLink = (id: unknown) => `/admin/billing/invoices/${id}`;

/**
 * Daily check that the money, the invoices and the services tell the same story. It only reports;
 * staff decide what to do. A finding closes itself once the next run no longer sees it.
 */
class ReconciliationService {
    async run(now: Date = new Date()): Promise<{ open: number; found: number; resolved: number }> {
        const findings = [
            ...(await this.checkInvoiceLedger()),
            ...(await this.checkWallets()),
            ...(await this.checkPaidWithoutLedger()),
            ...(await this.checkNotDelivered(now)),
            ...(await this.checkNotRenewed(now)),
            ...(await this.checkFailedEvents()),
        ];

        const fresh: Finding[] = [];
        for (const finding of findings) {
            const before = await ReconciliationIssue.findOneAndUpdate(
                { kind: finding.kind, refId: finding.refId },
                { $set: { ...finding, status: 'OPEN', lastSeenAt: now }, $unset: { resolvedAt: 1 } },
                { upsert: true, new: false }
            ).lean();
            if (before?.status !== 'OPEN') fresh.push(finding);
        }
        const resolved = await ReconciliationIssue.updateMany(
            { status: 'OPEN', lastSeenAt: { $lt: now } },
            { $set: { status: 'RESOLVED', resolvedAt: now } }
        );
        if (fresh.length > 0) this.alert(fresh);
        return { open: findings.length, found: fresh.length, resolved: resolved.modifiedCount };
    }

    private balances(account: LedgerAccount) {
        return LedgerEntry.aggregate<{ _id: string; total: number }>([
            { $match: { 'lines.account': account } },
            { $unwind: '$lines' },
            { $match: { 'lines.account': account } },
            { $group: { _id: '$lines.ref', total: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
        ]).allowDiskUse(true).cursor({ batchSize: 500 });
    }

    private async checkInvoiceLedger(): Promise<Finding[]> {
        const findings: Finding[] = [];
        const compare = async (batch: Array<{ _id: string; total: number }>) => {
            const invoices = await Invoice.find({ _id: { $in: batch.map((row) => row._id) } })
                .select('invoiceNumber credit currency')
                .lean();
            const byId = new Map(invoices.map((invoice) => [invoice._id.toString(), invoice]));
            for (const row of batch) {
                const invoice = byId.get(row._id);
                if (invoice && toMinor(invoice.credit) === row.total) continue;
                findings.push({
                    kind: ReconciliationIssueKind.INVOICE_LEDGER,
                    refId: row._id,
                    message: invoice
                        ? `Invoice ${invoice.invoiceNumber} shows ${invoice.credit} ${invoice.currency} paid, the ledger says ${fromMinor(row.total)}.`
                        : `Invoice ${row._id} is missing, but the ledger has ${fromMinor(row.total)} for it.`,
                    linkPath: invoice ? invoiceLink(row._id) : undefined,
                });
            }
        };
        let batch: Array<{ _id: string; total: number }> = [];
        for await (const row of this.balances(LedgerAccount.INVOICE)) {
            batch.push(row);
            if (batch.length === 500) {
                await compare(batch);
                batch = [];
            }
        }
        if (batch.length > 0) await compare(batch);
        return findings;
    }

    private async checkWallets(): Promise<Finding[]> {
        const ledger = new Map<string, number>();
        for await (const row of this.balances(LedgerAccount.WALLET)) ledger.set(row._id, row.total);
        const findings: Finding[] = [];
        for await (const wallet of Wallet.find().lean().cursor()) {
            const expected = ledger.get(walletRef(wallet.clientId, wallet.currency)) ?? 0;
            if (expected === wallet.balance) continue;
            findings.push({
                kind: ReconciliationIssueKind.WALLET_LEDGER,
                refId: walletRef(wallet.clientId, wallet.currency),
                message: `Account credit is ${fromMinor(wallet.balance)} ${wallet.currency}, the ledger says ${fromMinor(expected)}.`,
                linkPath: `/admin/clients/${wallet.clientId}`,
            });
        }
        return findings;
    }

    /** `paidAt` exists only since the ledger does, so older invoices are not reported. */
    private async checkPaidWithoutLedger(): Promise<Finding[]> {
        const invoices = await Invoice.aggregate<{ _id: any; invoiceNumber: string }>([
            { $match: { status: InvoiceStatus.PAID, paidAt: { $type: 'date' }, total: { $gt: 0 } } },
            { $lookup: { from: LedgerEntry.collection.name, localField: '_id', foreignField: 'invoiceId', as: 'entries', pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }] } },
            { $match: { entries: { $size: 0 } } },
            { $project: { invoiceNumber: 1 } },
            { $limit: 500 },
        ]);
        return invoices.map((invoice) => ({
            kind: ReconciliationIssueKind.PAID_WITHOUT_LEDGER,
            refId: String(invoice._id),
            message: `Invoice ${invoice.invoiceNumber} is paid, but no payment is recorded for it.`,
            linkPath: invoiceLink(invoice._id),
        }));
    }

    private async checkNotDelivered(now: Date): Promise<Finding[]> {
        const services = await Service.find({
            status: { $in: [ServiceStatus.PENDING, ServiceStatus.PROVISIONING, ServiceStatus.FAILED] },
            'meta.firstPaidAt': { $lte: new Date(now.getTime() - 6 * HOUR) },
        }).select('serviceNumber type status orderId').limit(500).lean();
        return services.map((service) => ({
            kind: ReconciliationIssueKind.PAID_NOT_DELIVERED,
            refId: service._id.toString(),
            message: `${service.type} ${service.serviceNumber || service._id} is paid but still ${service.status.toLowerCase()}.`,
            linkPath: `/admin/orders/${service.orderId}`,
        }));
    }

    private async checkNotRenewed(now: Date): Promise<Finding[]> {
        const entries = await RenewalLedger.aggregate<{ _id: any; invoice: any; serviceId: any }>([
            { $match: { paidInvoiceId: null, waivedAt: null } },
            { $lookup: { from: Invoice.collection.name, localField: 'invoiceId', foreignField: '_id', as: 'invoice' } },
            { $unwind: '$invoice' },
            { $match: { 'invoice.status': InvoiceStatus.PAID, 'invoice.updatedAt': { $lte: new Date(now.getTime() - HOUR) } } },
            { $limit: 500 },
        ]);
        return entries.map((entry) => ({
            kind: ReconciliationIssueKind.PAID_NOT_RENEWED,
            refId: String(entry._id),
            message: `Renewal invoice ${entry.invoice.invoiceNumber} is paid, but the service was not renewed.`,
            linkPath: invoiceLink(entry.invoice._id),
        }));
    }

    private async checkFailedEvents(): Promise<Finding[]> {
        const events = await DomainEvent.find({ status: DomainEventStatus.DEAD }).limit(500).lean();
        return events.map((event) => ({
            kind: ReconciliationIssueKind.FOLLOW_UP_FAILED,
            refId: String(event._id),
            message: `Follow-up work for ${event.type} failed: ${event.lastError || 'unknown error'}`,
            linkPath: event.type === 'service.ended' ? undefined : invoiceLink(event.aggregateId),
        }));
    }

    private alert(findings: Finding[]): void {
        const list = findings.slice(0, 20).map((finding) => finding.message);
        const title = `${findings.length} billing mismatch(es) found`;
        adminAlertService.notify({
            permission: 'notifications:payment_alerts',
            category: 'payment',
            severity: 'high',
            source: 'cron',
            title,
            message: list.slice(0, 3).join(' '),
            linkPath: '/admin/billing/reconciliation',
            linkLabel: 'View list',
            email: {
                subject: `[Billing check] ${title}`,
                html: `<p>${title}</p><ul>${list.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`,
                text: list.join('\n'),
            },
        }).catch((error: any) => logger.warn(`[Reconciliation] Alert failed: ${error?.message || error}`));
    }
}

export const reconciliationService = new ReconciliationService();
