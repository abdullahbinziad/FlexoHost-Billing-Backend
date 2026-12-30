import type { ClientSession } from 'mongoose';
import ApiError from '../../utils/apiError';
import { fromMinor, normalizeCurrency, toMinor } from '../../utils/money';
import { isDuplicateKeyError, withTransaction } from '../../utils/transaction';
import Client from '../client/client.model';
import LedgerEntry, { LedgerAccount, LedgerEntryType, LedgerLine } from '../ledger/ledger-entry.model';
import { credit, debit, ledgerService, walletRef } from '../ledger/ledger.service';
import Wallet from './wallet.model';

interface WalletMovement {
    key: string;
    clientId: any;
    currency: string;
    minor: number;
    type: LedgerEntryType;
    /** Where the money comes from (credit) or goes to (debit). */
    counterpart: { account: LedgerAccount; ref: unknown };
    invoiceId?: unknown;
    transactionId?: unknown;
    actorUserId?: unknown;
    note?: string;
}

class WalletService {
    /**
     * Create the wallet if it is missing. The credit balance that older versions kept on the
     * client record is taken over once. Call this before opening a transaction.
     */
    async ensure(clientId: any, rawCurrency: string): Promise<void> {
        const currency = normalizeCurrency(rawCurrency);
        if (!currency) throw new ApiError(400, 'Wallet currency is required');
        if (await Wallet.exists({ clientId, currency })) return;

        try {
            await withTransaction(async (session) => {
                const client: any = await Client.findById(clientId)
                    .select('accountCreditBalance accountCreditCurrency')
                    .session(session)
                    .lean();
                const opening = normalizeCurrency(client?.accountCreditCurrency) === currency
                    ? Math.max(0, toMinor(client?.accountCreditBalance))
                    : 0;
                await Wallet.create([{ clientId, currency, balance: opening }], { session });
                if (opening > 0) {
                    await ledgerService.post(
                        {
                            key: `opening:wallet:${walletRef(clientId, currency)}`,
                            type: LedgerEntryType.OPENING,
                            clientId,
                            currency,
                            lines: [
                                debit(LedgerAccount.ADJUSTMENT, 'opening', opening),
                                credit(LedgerAccount.WALLET, walletRef(clientId, currency), opening),
                            ],
                        },
                        session
                    );
                }
            });
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error; // another request created it first
        }
    }

    /** Change a wallet balance only. The caller posts the matching ledger lines in the same transaction. */
    async adjustBalance(clientId: any, rawCurrency: string, delta: number, session: ClientSession): Promise<LedgerLine> {
        const currency = normalizeCurrency(rawCurrency);
        const wallet = await Wallet.findOneAndUpdate(
            { clientId, currency, ...(delta < 0 && { balance: { $gte: -delta } }) },
            { $inc: { balance: delta } },
            { new: true, session }
        );
        if (!wallet) throw new ApiError(400, 'Not enough account credit');

        // Older screens and the affiliate module still read the balance from the client record.
        await Client.updateOne(
            { _id: clientId, accountCreditCurrency: currency },
            { $set: { accountCreditBalance: fromMinor(wallet.balance) } },
            { session }
        );
        const ref = walletRef(clientId, currency);
        return delta > 0 ? credit(LedgerAccount.WALLET, ref, delta) : debit(LedgerAccount.WALLET, ref, -delta);
    }

    async credit(movement: WalletMovement): Promise<void> {
        await this.move(movement, 1);
    }

    async debit(movement: WalletMovement): Promise<void> {
        await this.move(movement, -1);
    }

    private async move(movement: WalletMovement, direction: 1 | -1): Promise<void> {
        const currency = normalizeCurrency(movement.currency);
        if (movement.minor <= 0) return;
        await this.ensure(movement.clientId, currency);
        try {
            await withTransaction(async (session) => {
                if (await LedgerEntry.exists({ key: movement.key }).session(session)) return;
                const walletLine = await this.adjustBalance(movement.clientId, currency, direction * movement.minor, session);
                const { account, ref } = movement.counterpart;
                const otherLine = direction > 0 ? debit(account, ref, movement.minor) : credit(account, ref, movement.minor);
                await ledgerService.post({ ...movement, currency, lines: [walletLine, otherLine] }, session);
            });
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error; // already recorded under this key
        }
    }

    async getBalance(clientId: any, currency: string): Promise<number> {
        await this.ensure(clientId, currency);
        const wallet = await Wallet.findOne({ clientId, currency: normalizeCurrency(currency) }).lean();
        return wallet?.balance ?? 0;
    }

    async getSummary(clientId: any): Promise<{
        balances: Array<{ currency: string; balance: number }>;
        history: Array<{ id: string; date: Date; type: string; currency: string; amount: number; invoiceId?: string; note?: string }>;
    }> {
        const client: any = await Client.findById(clientId).select('accountCreditCurrency').lean();
        if (client?.accountCreditCurrency) await this.ensure(clientId, client.accountCreditCurrency);

        const [wallets, entries] = await Promise.all([
            Wallet.find({ clientId }).sort({ currency: 1 }).lean(),
            LedgerEntry.find({ clientId, 'lines.account': LedgerAccount.WALLET }).sort({ createdAt: -1 }).limit(50).lean(),
        ]);
        return {
            balances: wallets.map((wallet) => ({ currency: wallet.currency, balance: fromMinor(wallet.balance) })),
            history: entries.map((entry) => ({
                id: String(entry._id),
                date: entry.createdAt,
                type: entry.type,
                currency: entry.currency,
                amount: fromMinor(
                    entry.lines
                        .filter((line) => line.account === LedgerAccount.WALLET)
                        .reduce((sum, line) => sum + line.credit - line.debit, 0)
                ),
                invoiceId: entry.invoiceId?.toString(),
                note: entry.note,
            })),
        };
    }
}

export const walletService = new WalletService();
