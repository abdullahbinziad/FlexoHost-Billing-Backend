import type { ClientSession, Types } from 'mongoose';
import LedgerEntry, { LedgerAccount, LedgerEntryType, LedgerLine } from './ledger-entry.model';

export const walletRef = (clientId: unknown, currency: string): string => `${String(clientId)}:${currency}`;

export const debit = (account: LedgerAccount, ref: unknown, minor: number): LedgerLine => ({
    account,
    ref: String(ref),
    debit: minor,
    credit: 0,
});
export const credit = (account: LedgerAccount, ref: unknown, minor: number): LedgerLine => ({
    account,
    ref: String(ref),
    debit: 0,
    credit: minor,
});

interface PostInput {
    key: string;
    type: LedgerEntryType;
    clientId: Types.ObjectId | string;
    currency: string;
    lines: LedgerLine[];
    invoiceId?: unknown;
    transactionId?: unknown;
    actorUserId?: unknown;
    note?: string;
}

class LedgerService {
    async post(input: PostInput, session: ClientSession): Promise<void> {
        const lines = input.lines.filter((line) => line.debit > 0 || line.credit > 0);
        await LedgerEntry.create([{ ...input, lines } as any], { session });
    }

    /** Net credit of an account in minor units. */
    async balance(account: LedgerAccount, ref: unknown, session?: ClientSession): Promise<number> {
        const [row] = await LedgerEntry.aggregate([
            { $match: { lines: { $elemMatch: { account, ref: String(ref) } } } },
            { $unwind: '$lines' },
            { $match: { 'lines.account': account, 'lines.ref': String(ref) } },
            { $group: { _id: null, total: { $sum: { $subtract: ['$lines.credit', '$lines.debit'] } } } },
        ]).session(session ?? null);
        return row?.total ?? 0;
    }

    /**
     * Invoices paid (partly) before the ledger existed get one opening entry the first time new
     * money touches them, so their ledger total still equals `invoice.credit`.
     */
    async ensureInvoiceOpening(invoice: any, creditMinor: number, session: ClientSession): Promise<void> {
        if (creditMinor <= 0) return;
        const exists = await LedgerEntry.exists({
            lines: { $elemMatch: { account: LedgerAccount.INVOICE, ref: String(invoice._id) } },
        }).session(session);
        if (exists) return;
        await this.post(
            {
                key: `opening:invoice:${invoice._id}`,
                type: LedgerEntryType.OPENING,
                clientId: invoice.clientId,
                currency: invoice.currency,
                invoiceId: invoice._id,
                lines: [
                    debit(LedgerAccount.ADJUSTMENT, 'opening', creditMinor),
                    credit(LedgerAccount.INVOICE, invoice._id, creditMinor),
                ],
            },
            session
        );
    }
}

export const ledgerService = new LedgerService();
