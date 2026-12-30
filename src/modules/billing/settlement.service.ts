import type { ClientSession } from 'mongoose';
import ApiError from '../../utils/apiError';
import { fromMinor, normalizeCurrency, toMinor } from '../../utils/money';
import { isDuplicateKeyError, withTransaction } from '../../utils/transaction';
import { DomainEventType } from '../events/domain-event.model';
import { eventBus } from '../events/event-bus';
import { buildInvoiceFxSnapshot, buildPaymentFxSnapshot } from '../exchange-rate/fx.service';
import { IInvoiceDocument, InvoiceStatus } from '../invoice/invoice.interface';
import Invoice from '../invoice/invoice.model';
import { LedgerAccount, LedgerEntryType, LedgerLine } from '../ledger/ledger-entry.model';
import { credit, debit, ledgerService } from '../ledger/ledger.service';
import { OrderStatus } from '../order/order.interface';
import Order from '../order/order.model';
import { TransactionStatus, TransactionType } from '../transaction/transaction.interface';
import PaymentTransaction from '../transaction/transaction.model';
import { walletService } from '../wallet/wallet.service';

export type PaymentSource = 'webhook' | 'manual' | 'system' | 'cron';

export const WALLET_GATEWAY = 'wallet';
export const OPEN_INVOICE_STATUSES = [InvoiceStatus.UNPAID, InvoiceStatus.OVERDUE];

export interface PaymentInput {
    invoiceId: string;
    amount: number;
    currency: string;
    gateway: string;
    externalTransactionId?: string;
    paymentDate?: Date;
    gatewayPayload?: unknown;
    actorUserId?: string;
    source: PaymentSource;
    /** Receipt email to the customer. On by default. */
    sendEmail?: boolean;
    /** Manual payments larger than the balance are most likely typing mistakes. */
    rejectOverpayment?: boolean;
}

export interface PaymentResult {
    outcome: 'paid' | 'partial' | 'credited' | 'duplicate';
    invoice: IInvoiceDocument;
    /** Decimal amounts in the payment currency. */
    applied: number;
    creditedToWallet: number;
}

const isOpen = (invoice: IInvoiceDocument): boolean => OPEN_INVOICE_STATUSES.includes(invoice.status);

/**
 * The only code that may change whether an invoice is paid. Every payment, whatever its source,
 * is saved in one transaction together with its ledger entry, the invoice and the follow-up event.
 */
class SettlementService {
    /** Record money that was received. Anything the invoice does not need goes to the customer's wallet. */
    async recordPayment(input: PaymentInput): Promise<PaymentResult> {
        const currency = normalizeCurrency(input.currency);
        const paidMinor = toMinor(input.amount);
        if (paidMinor <= 0) throw new ApiError(400, 'Payment amount must be greater than zero');
        const externalTransactionId = input.externalTransactionId?.trim() || undefined;

        const target = await Invoice.findById(input.invoiceId).select('clientId').lean();
        if (!target) throw new ApiError(404, 'Invoice not found');
        await walletService.ensure(target.clientId, currency);

        const paymentDate = input.paymentDate ?? new Date();
        const { snapshot, isLegacy } = await buildPaymentFxSnapshot(fromMinor(paidMinor), currency, paymentDate);

        const alreadyRecorded = (session?: ClientSession) =>
            externalTransactionId
                ? PaymentTransaction.findOne({ gateway: input.gateway, externalTransactionId }).session(session ?? null).lean()
                : null;
        const duplicate = async (): Promise<PaymentResult> => ({
            outcome: 'duplicate',
            invoice: (await Invoice.findById(input.invoiceId))!,
            applied: 0,
            creditedToWallet: 0,
        });

        let result: PaymentResult;
        try {
            result = await withTransaction<PaymentResult>(async (session) => {
                if (await alreadyRecorded(session)) return duplicate();

                const invoice = (await Invoice.findById(input.invoiceId).session(session))!;
                const usable = isOpen(invoice) && normalizeCurrency(invoice.currency) === currency;
                const balance = usable ? toMinor(invoice.balanceDue) : 0;
                if (input.rejectOverpayment && paidMinor > balance) {
                    throw new ApiError(400, 'Payment amount cannot exceed balance due');
                }
                const applied = Math.min(paidMinor, balance);
                const surplus = paidMinor - applied;

                const [transaction] = await PaymentTransaction.create(
                    [
                        {
                            invoiceId: invoice._id,
                            orderId: invoice.orderId,
                            clientId: invoice.clientId,
                            gateway: input.gateway,
                            type: TransactionType.CHARGE,
                            status: TransactionStatus.SUCCESS,
                            amount: fromMinor(paidMinor),
                            appliedAmount: fromMinor(applied),
                            currency,
                            paymentDate,
                            fxSnapshot: snapshot,
                            fxSnapshotLegacy: isLegacy,
                            externalTransactionId,
                            gatewayPayload: input.gatewayPayload,
                            recordedManually: input.source === 'manual',
                        },
                    ],
                    { session }
                );

                const lines: LedgerLine[] = [debit(LedgerAccount.CASH, input.gateway, paidMinor)];
                if (applied > 0) {
                    await ledgerService.ensureInvoiceOpening(invoice, toMinor(invoice.credit), session);
                    lines.push(credit(LedgerAccount.INVOICE, invoice._id, applied));
                }
                if (surplus > 0) lines.push(await walletService.adjustBalance(invoice.clientId, currency, surplus, session));
                await ledgerService.post(
                    {
                        key: `payment:${transaction._id}`,
                        type: LedgerEntryType.PAYMENT,
                        clientId: invoice.clientId,
                        currency,
                        invoiceId: invoice._id,
                        transactionId: transaction._id,
                        actorUserId: input.actorUserId,
                        lines,
                    },
                    session
                );

                await this.applyToInvoice(invoice, applied, input.gateway, session, {
                    transactionId: transaction._id,
                    externalTransactionId,
                });
                await eventBus.publish(
                    DomainEventType.PAYMENT_RECEIVED,
                    invoice._id,
                    {
                        transactionId: String(transaction._id),
                        externalTransactionId,
                        gateway: input.gateway,
                        amount: fromMinor(paidMinor),
                        applied: fromMinor(applied),
                        creditedToWallet: fromMinor(surplus),
                        currency,
                        source: input.source,
                        sendEmail: input.sendEmail !== false,
                        invoicePaid: invoice.status === InvoiceStatus.PAID && applied > 0,
                    },
                    session
                );

                return {
                    outcome: applied === 0 ? 'credited' : invoice.status === InvoiceStatus.PAID ? 'paid' : 'partial',
                    invoice,
                    applied: fromMinor(applied),
                    creditedToWallet: fromMinor(surplus),
                };
            });
        } catch (error) {
            // The success redirect and the IPN can arrive together; the unique index lets only one through.
            if (isDuplicateKeyError(error) && (await alreadyRecorded())) return duplicate();
            throw error;
        }
        eventBus.kick();
        return result;
    }

    /** Pay an open invoice from the customer's account credit, as far as the credit goes. */
    async payFromWallet(invoiceId: string, actorUserId?: string): Promise<PaymentResult> {
        const target = await Invoice.findById(invoiceId).select('clientId currency').lean();
        if (!target) throw new ApiError(404, 'Invoice not found');
        await walletService.ensure(target.clientId, target.currency);
        const available = await walletService.getBalance(target.clientId, target.currency);

        const result = await withTransaction<PaymentResult>(async (session) => {
            const invoice = (await Invoice.findById(invoiceId).session(session))!;
            if (!isOpen(invoice)) throw new ApiError(400, `Invoice is ${invoice.status.toLowerCase()}`);
            const applied = Math.min(available, toMinor(invoice.balanceDue));
            if (applied <= 0) throw new ApiError(400, 'No account credit available for this invoice');

            const currency = normalizeCurrency(invoice.currency);
            const [transaction] = await PaymentTransaction.create(
                [
                    {
                        invoiceId: invoice._id,
                        orderId: invoice.orderId,
                        clientId: invoice.clientId,
                        gateway: WALLET_GATEWAY,
                        // Not a CHARGE: the money was already counted when it came into the wallet.
                        type: TransactionType.CREDIT,
                        status: TransactionStatus.SUCCESS,
                        amount: fromMinor(applied),
                        appliedAmount: fromMinor(applied),
                        currency,
                        paymentDate: new Date(),
                    },
                ],
                { session }
            );
            await ledgerService.ensureInvoiceOpening(invoice, toMinor(invoice.credit), session);
            await ledgerService.post(
                {
                    key: `wallet-payment:${transaction._id}`,
                    type: LedgerEntryType.WALLET_TO_INVOICE,
                    clientId: invoice.clientId,
                    currency,
                    invoiceId: invoice._id,
                    transactionId: transaction._id,
                    actorUserId,
                    lines: [
                        await walletService.adjustBalance(invoice.clientId, currency, -applied, session),
                        credit(LedgerAccount.INVOICE, invoice._id, applied),
                    ],
                },
                session
            );
            await this.applyToInvoice(invoice, applied, WALLET_GATEWAY, session, { transactionId: transaction._id });
            return {
                outcome: invoice.status === InvoiceStatus.PAID ? 'paid' : 'partial',
                invoice,
                applied: fromMinor(applied),
                creditedToWallet: 0,
            };
        });
        eventBus.kick();
        return result;
    }

    /** Close an invoice that has nothing to pay (free product, full discount). */
    async settleZeroInvoice(invoiceId: string): Promise<IInvoiceDocument> {
        const invoice = await withTransaction(async (session) => {
            const doc = await Invoice.findById(invoiceId).session(session);
            if (!doc) throw new ApiError(404, 'Invoice not found');
            if (isOpen(doc) && toMinor(doc.balanceDue) === 0) await this.applyToInvoice(doc, 0, doc.paymentMethod, session);
            return doc;
        });
        eventBus.kick();
        return invoice;
    }

    /**
     * Take a payment off an invoice again. Payments that staff typed in are cancelled. Money that
     * really arrived (gateway, wallet, older credit) moves to the customer's wallet, never disappears.
     */
    async reopenInvoice(invoiceId: string, options: { status?: InvoiceStatus; actorUserId?: string } = {}): Promise<IInvoiceDocument> {
        const status = options.status ?? InvoiceStatus.UNPAID;
        const target = await Invoice.findById(invoiceId).select('clientId currency').lean();
        if (!target) throw new ApiError(404, 'Invoice not found');
        await walletService.ensure(target.clientId, target.currency);

        const invoice = await withTransaction(async (session) => {
            const doc = (await Invoice.findById(invoiceId).session(session))!;
            const previous = doc.status;
            if (previous === status) return doc;

            if (previous === InvoiceStatus.PAID || status === InvoiceStatus.CANCELLED) {
                await this.releaseCredit(doc, session, options.actorUserId);
            }
            doc.status = status;
            if (status === InvoiceStatus.CANCELLED) doc.cancelledAt = new Date();
            else doc.cancelledAt = undefined;
            doc.paidAt = undefined;
            await this.saveInvoice(doc, session);

            const payload = { previousStatus: previous, status };
            if (previous === InvoiceStatus.PAID) await eventBus.publish(DomainEventType.INVOICE_UNPAID, doc._id, payload, session);
            if (status === InvoiceStatus.CANCELLED) await eventBus.publish(DomainEventType.INVOICE_CANCELLED, doc._id, payload, session);
            if (previous === InvoiceStatus.CANCELLED) await eventBus.publish(DomainEventType.INVOICE_REOPENED, doc._id, payload, session);
            return doc;
        });
        eventBus.kick();
        return invoice;
    }

    cancelInvoice(invoiceId: string, actorUserId?: string): Promise<IInvoiceDocument> {
        return this.reopenInvoice(invoiceId, { status: InvoiceStatus.CANCELLED, actorUserId });
    }

    private async releaseCredit(invoice: IInvoiceDocument, session: ClientSession, actorUserId?: string): Promise<void> {
        const creditMinor = toMinor(invoice.credit);
        if (creditMinor === 0) return;
        await ledgerService.ensureInvoiceOpening(invoice, creditMinor, session);

        const manual = await PaymentTransaction.find({
            invoiceId: invoice._id,
            type: TransactionType.CHARGE,
            status: TransactionStatus.SUCCESS,
            recordedManually: true,
            reversedAt: { $exists: false },
        }).session(session);

        const currency = normalizeCurrency(invoice.currency);
        const lines: LedgerLine[] = [debit(LedgerAccount.INVOICE, invoice._id, creditMinor)];
        let left = creditMinor;
        for (const transaction of manual) {
            const minor = Math.min(left, toMinor(transaction.appliedAmount ?? transaction.amount));
            if (minor <= 0) continue;
            left -= minor;
            transaction.reversedAt = new Date();
            await transaction.save({ session });
            lines.push(credit(LedgerAccount.CASH, transaction.gateway, minor));
            await PaymentTransaction.create(
                [
                    {
                        invoiceId: invoice._id,
                        orderId: invoice.orderId,
                        clientId: invoice.clientId,
                        gateway: transaction.gateway,
                        type: TransactionType.REVERSAL,
                        status: TransactionStatus.SUCCESS,
                        amount: fromMinor(minor),
                        currency,
                        paymentDate: new Date(),
                    },
                ],
                { session }
            );
        }
        if (left > 0) lines.push(await walletService.adjustBalance(invoice.clientId, currency, left, session));

        const release = (invoice.releaseCount ?? 0) + 1;
        invoice.releaseCount = release;
        invoice.credit = 0;
        await ledgerService.post(
            {
                key: `release:${invoice._id}:${release}`,
                type: left > 0 ? LedgerEntryType.INVOICE_TO_WALLET : LedgerEntryType.PAYMENT_REVERSAL,
                clientId: invoice.clientId,
                currency,
                invoiceId: invoice._id,
                actorUserId,
                lines,
            },
            session
        );
    }

    private async applyToInvoice(
        invoice: IInvoiceDocument,
        applied: number,
        method: string | undefined,
        session: ClientSession,
        transaction: { transactionId?: unknown; externalTransactionId?: string } = {}
    ): Promise<void> {
        if (!isOpen(invoice)) return;
        const credited = toMinor(invoice.credit) + applied;
        invoice.credit = fromMinor(credited);
        if (applied > 0 && method) invoice.paymentMethod = method;

        const paid = credited >= toMinor(invoice.total);
        if (paid) {
            invoice.status = InvoiceStatus.PAID;
            invoice.paidAt = new Date();
        } else if (applied === 0) {
            return;
        }
        await this.saveInvoice(invoice, session);
        if (!paid) return;

        if (invoice.orderId) {
            const order: any = await Order.findById(invoice.orderId).session(session);
            if (order) {
                if ([OrderStatus.DRAFT, OrderStatus.PENDING_PAYMENT, OrderStatus.ON_HOLD].includes(order.status)) {
                    order.status = OrderStatus.PROCESSING;
                }
                order.paidAt = invoice.paidAt;
                order.meta = {
                    ...(order.meta || {}),
                    paymentMethod: method,
                    transactionId: transaction.externalTransactionId ?? transaction.transactionId?.toString(),
                };
                await order.save({ session });
            }
        }
        await eventBus.publish(DomainEventType.INVOICE_PAID, invoice._id, { orderId: invoice.orderId?.toString() }, session);
    }

    private async saveInvoice(invoice: IInvoiceDocument, session: ClientSession): Promise<void> {
        await invoice.validate(); // recalculates the balance before the snapshot is built
        const { snapshot, isLegacy } = await buildInvoiceFxSnapshot(invoice);
        invoice.fxSnapshot = snapshot;
        invoice.fxSnapshotLegacy = isLegacy;
        invoice.baseCurrency = snapshot.baseCurrency;
        invoice.totalInBase = snapshot.totalInBase;
        invoice.balanceDueInBase = snapshot.balanceDueInBase;
        await invoice.save({ session });
    }
}

export const settlementService = new SettlementService();
