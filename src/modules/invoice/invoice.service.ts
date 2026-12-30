import Invoice from './invoice.model';
import { IInvoice, IInvoiceDocument, InvoiceStatus, InvoiceItemType } from './invoice.interface';
import ApiError from '../../utils/apiError';
import { getNextSequence, formatSequenceId } from '../../models/counter.model';
import { buildSort, getPagination } from '../../utils/pagination';
import { BASE_REPORTING_CURRENCY } from '../../config/currency.config';
import { buildInvoiceFxSnapshot, fallbackToBase, getRateFromBaseToDisplay } from '../exchange-rate/fx.service';
import { sendInvoiceCreatedEmail, sendInvoiceReminderEmail, sendPaymentSuccessEmail } from './invoice-email.service';
import { OPEN_INVOICE_STATUSES, settlementService } from '../billing/settlement.service';
import { roundMoney } from '../../utils/money';
import type { ClientSession } from 'mongoose';

interface CreateInvoiceOptions {
    session?: ClientSession;
    sendEmail?: boolean;
}

type BulkInvoiceAction = 'mark_paid' | 'mark_unpaid' | 'mark_cancelled' | 'send_reminder';

interface BulkInvoiceActionInput {
    invoiceIds: string[];
    action: BulkInvoiceAction;
    paymentMethod?: string;
    paymentDate?: string;
    transactionIdPrefix?: string;
    sendEmail?: boolean;
    reminderTemplate?: string;
}

interface BulkInvoiceActionResult {
    invoiceId: string;
    invoiceNumber?: string;
    status: 'success' | 'skipped' | 'failed';
    message: string;
}

/** Issued amounts change only while the invoice is open, and paid money never by typing a number. */
function assertAmountsEditable(invoice: IInvoiceDocument, updates: Partial<IInvoice>): void {
    if (updates.credit !== undefined && roundMoney(updates.credit) !== roundMoney(invoice.credit)) {
        throw new ApiError(400, 'Use "Add payment" to change the paid amount');
    }
    if (OPEN_INVOICE_STATUSES.includes(invoice.status)) {
        if (updates.currency && updates.currency !== invoice.currency && invoice.credit > 0) {
            throw new ApiError(400, 'The currency cannot change after a payment');
        }
        if (updates.items) {
            const total = updates.items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0) - (invoice.discount ?? 0);
            if (roundMoney(Math.max(0, total)) < roundMoney(invoice.credit)) {
                throw new ApiError(400, 'The new total is lower than what is already paid');
            }
        }
        return;
    }
    const shape = (items: any[] = []) =>
        JSON.stringify(items.map((item) => [item.type || 'HOSTING', item.description || '', roundMoney(item.amount)]));
    const itemsChanged = updates.items && shape(updates.items) !== shape(invoice.items);
    const currencyChanged = updates.currency && updates.currency !== invoice.currency;
    if (itemsChanged || currencyChanged) {
        throw new ApiError(400, `Amounts of a ${invoice.status.toLowerCase()} invoice cannot be changed. Mark it unpaid first.`);
    }
}

class InvoiceService {
    /**
     * Set historical FX snapshot at invoice date and sync totalInBase/balanceDueInBase. Never use current rate.
     */
    async setInvoiceFxSnapshot(invoice: IInvoiceDocument, options: { session?: ClientSession } = {}): Promise<void> {
        const { snapshot, isLegacy } = await buildInvoiceFxSnapshot({
            invoiceDate: invoice.invoiceDate,
            currency: invoice.currency,
            subTotal: invoice.subTotal,
            total: invoice.total,
            balanceDue: invoice.balanceDue,
        });
        invoice.fxSnapshot = snapshot;
        invoice.fxSnapshotLegacy = isLegacy;
        invoice.baseCurrency = snapshot.baseCurrency;
        invoice.totalInBase = snapshot.totalInBase;
        invoice.balanceDueInBase = snapshot.balanceDueInBase;
        await invoice.save(options.session ? { session: options.session } : undefined);
    }

    /**
     * Generate a sequential invoice number: INV-000001, INV-000002, ...
     */
    private async generateInvoiceNumber(): Promise<string> {
        const seq = await getNextSequence('invoice');
        return formatSequenceId('INV', seq);
    }

    /**
     * Create a new invoice
     * @param invoiceData Partial invoice data
     * @returns Created invoice document
     */
    async createInvoice(
        invoiceData: Partial<IInvoice>,
        options: CreateInvoiceOptions = {}
    ): Promise<IInvoiceDocument> {
        // Calculate totals first to ensure validation passes or simple overwrite
        const subTotal = roundMoney(invoiceData.items?.reduce((acc, item) => acc + item.amount, 0) || 0);
        const discount = roundMoney(invoiceData.discount);
        const total = roundMoney(Math.max(0, subTotal - discount));
        if (invoiceData.credit) throw new ApiError(400, 'Create the invoice first, then add the payment');
        const balanceDue = total;

        const invoiceNumber = await this.generateInvoiceNumber();

        const invoice = options.session
            ? await new Invoice({
                ...invoiceData,
                invoiceNumber,
                status: InvoiceStatus.UNPAID,
                subTotal,
                discount,
                total,
                balanceDue,
            }).save({ session: options.session })
            : await Invoice.create({
                ...invoiceData,
                invoiceNumber,
                status: InvoiceStatus.UNPAID,
                subTotal,
                discount,
                total,
                balanceDue,
            });

        await this.setInvoiceFxSnapshot(invoice, { session: options.session });

        if ((options.sendEmail ?? true) && !invoice.orderId && !options.session) {
            await sendInvoiceCreatedEmail(invoice, { source: 'system' }).catch(() => undefined);
        }

        return invoice;
    }

    /**
     * "Delete" for staff. An issued invoice stays in the books: it is cancelled and hidden from the
     * lists, so its number and history are never lost.
     */
    async deleteInvoice(id: string, actorUserId?: string): Promise<void> {
        const invoice = await this.getInvoiceById(id);
        if (invoice.status === InvoiceStatus.PAID) {
            throw new ApiError(400, 'A paid invoice cannot be deleted. Mark it unpaid first.');
        }
        if (invoice.status !== InvoiceStatus.CANCELLED) await settlementService.cancelInvoice(id, actorUserId);
        await Invoice.updateOne({ _id: id }, { $set: { archivedAt: new Date() } });
    }

    /**
     * Get invoice by ID
     * @param id Invoice ID
     * @returns Invoice document
     */
    async getInvoiceById(id: string): Promise<IInvoiceDocument> {
        const invoice = await Invoice.findById(id);
        if (!invoice) {
            throw new ApiError(404, 'Invoice not found');
        }
        return invoice;
    }

    /**
     * Get invoice by Invoice Number
     * @param invoiceNumber Invoice Number
     * @returns Invoice document
     */
    async getInvoiceByNumber(invoiceNumber: string): Promise<IInvoiceDocument> {
        const invoice = await Invoice.findOne({ invoiceNumber });
        if (!invoice) {
            throw new ApiError(404, 'Invoice not found');
        }
        return invoice;
    }

    /** Change the status by hand. "Paid" records a manual payment for the open balance. */
    async updateInvoiceStatus(id: string, status: InvoiceStatus, actorUserId?: string): Promise<IInvoiceDocument> {
        const invoice = await this.getInvoiceById(id);
        if (invoice.status === status) return invoice;

        if (status !== InvoiceStatus.PAID) return settlementService.reopenInvoice(id, { status, actorUserId });

        if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) {
            throw new ApiError(400, 'A cancelled invoice cannot be paid. Mark it unpaid first.');
        }
        if (invoice.balanceDue <= 0) return settlementService.settleZeroInvoice(id);
        const result = await settlementService.recordPayment({
            invoiceId: id,
            amount: invoice.balanceDue,
            currency: invoice.currency,
            gateway: 'manual',
            source: 'manual',
            actorUserId,
        });
        return result.invoice;
    }

    /**
     * Update invoice (items, billedTo, dates, credit) - admin only
     */
    async updateInvoice(id: string, updates: Partial<Pick<IInvoice, 'billedTo' | 'invoiceDate' | 'dueDate' | 'items' | 'credit' | 'currency'>>): Promise<IInvoiceDocument> {
        const invoice = await this.getInvoiceById(id);
        const changesMoney = Boolean(updates.items || updates.currency) || updates.credit !== undefined;
        if (changesMoney) assertAmountsEditable(invoice, updates);

        if (updates.billedTo) {
            if (updates.billedTo.companyName !== undefined) invoice.billedTo.companyName = updates.billedTo.companyName;
            if (updates.billedTo.customerName !== undefined) invoice.billedTo.customerName = updates.billedTo.customerName;
            if (updates.billedTo.address !== undefined) invoice.billedTo.address = updates.billedTo.address;
            if (updates.billedTo.country !== undefined) invoice.billedTo.country = updates.billedTo.country;
        }
        if (updates.invoiceDate) invoice.invoiceDate = new Date(updates.invoiceDate);
        if (updates.dueDate) invoice.dueDate = new Date(updates.dueDate);
        if (updates.items && Array.isArray(updates.items)) {
            invoice.items = updates.items.map((item: any) => ({
                type: item.type || InvoiceItemType.HOSTING,
                description: item.description || '',
                amount: Number(item.amount) || 0,
                period: item.period?.startDate && item.period?.endDate
                    ? {
                        startDate: new Date(item.period.startDate),
                        endDate: new Date(item.period.endDate),
                    }
                    : undefined,
                meta: item.meta,
            }));
        }
        if (updates.currency) invoice.currency = updates.currency;

        await invoice.validate();
        await this.setInvoiceFxSnapshot(invoice);
        return invoice;
    }

    /**
     * Send a reminder/notification email for a single invoice (admin only)
     * @param template Optional template type (invoice-payment-reminder, first-overdue-notice, etc.)
     */
    async sendReminder(id: string, template?: string): Promise<{ sent: boolean; message: string }> {
        const invoice = await Invoice.findById(id)
            .populate({ path: 'clientId', select: 'contactEmail user', populate: { path: 'user', select: 'email' } })
            .lean();
        if (!invoice) {
            throw new ApiError(404, 'Invoice not found');
        }
        if (invoice.status === InvoiceStatus.PAID || invoice.status === InvoiceStatus.CANCELLED) {
            return { sent: false, message: 'Cannot send reminder for paid or cancelled invoice' };
        }

        const client = invoice.clientId as any;
        const email = client?.contactEmail || client?.user?.email;
        if (!email) {
            return { sent: false, message: 'No email found for client' };
        }

        const invNum = (invoice as any).invoiceNumber || 'Invoice';
        const templateMap: Record<string, { subject: string; template: string }> = {
            'invoice-created': { subject: `Invoice ${invNum} Created`, template: 'invoice-created' },
            'invoice-payment-reminder': { subject: `Invoice ${invNum} Due - Payment Reminder`, template: 'invoice-pre-reminder' },
            'first-overdue-notice': { subject: `Invoice ${invNum} - First Overdue Notice`, template: 'invoice-overdue-1' },
            'second-overdue-notice': { subject: `Invoice ${invNum} - Second Overdue Notice`, template: 'invoice-overdue-2' },
            'third-overdue-notice': { subject: `Invoice ${invNum} - Third Overdue Notice`, template: 'invoice-overdue-3' },
            'invoice-payment-confirmation': { subject: `Payment Received - Invoice ${invNum}`, template: 'invoice-payment-confirmation' },
            'invoice-modified': { subject: `Invoice ${invNum} Modified`, template: 'invoice-modified' },
        };
        const selected = templateMap[template || ''] || templateMap['invoice-payment-reminder'];
        const result = selected.template === 'invoice-created' || selected.template === 'invoice-modified'
            ? await sendInvoiceCreatedEmail(invoice as any, {
                source: 'manual',
                emailType: selected.template,
                bodyPreview: `Invoice ${invoice.invoiceNumber}`,
            })
            : selected.template === 'invoice-payment-confirmation'
                ? await sendPaymentSuccessEmail(invoice as any, {
                    source: 'manual',
                    transactionId: 'N/A',
                    amountPaid: invoice.total ?? 0,
                    paymentMethodLabel: invoice.paymentMethod || 'Manual',
                })
                : await sendInvoiceReminderEmail(invoice as any, selected.template, { source: 'manual' });
        const sent = Boolean(result.success);
        return { sent, message: sent ? 'Reminder sent successfully' : 'Failed to send reminder' };
    }

    /** Record a payment that staff received outside the gateway (bank transfer, cash). */
    async addPayment(
        id: string,
        data: {
            date?: string;
            amount: number;
            paymentMethod?: string;
            transactionFees?: number;
            transactionId?: string;
            sendEmail?: boolean;
        },
        actorUserId?: string
    ): Promise<IInvoiceDocument> {
        const invoice = await this.getInvoiceById(id);
        if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) {
            throw new ApiError(400, `Invoice is already ${invoice.status.toLowerCase()}`);
        }
        const paymentDate = data.date ? new Date(data.date) : new Date();
        if (Number.isNaN(paymentDate.getTime())) throw new ApiError(400, 'Invalid payment date');

        const result = await settlementService.recordPayment({
            invoiceId: id,
            amount: Number(data.amount) || 0,
            currency: invoice.currency,
            gateway: data.paymentMethod?.trim() || 'manual',
            externalTransactionId: data.transactionId,
            paymentDate,
            gatewayPayload: { date: data.date, transactionFees: data.transactionFees },
            source: 'manual',
            sendEmail: data.sendEmail,
            rejectOverpayment: true,
            actorUserId,
        });
        if (result.outcome === 'duplicate') {
            throw new ApiError(409, 'This transaction ID is already recorded for this payment method');
        }
        return result.invoice;
    }

    async bulkAction(input: BulkInvoiceActionInput, actorUserId?: string): Promise<{
        action: BulkInvoiceAction;
        total: number;
        successCount: number;
        skippedCount: number;
        failedCount: number;
        results: BulkInvoiceActionResult[];
    }> {
        const ids = Array.from(new Set((input.invoiceIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
        if (ids.length === 0) {
            throw new ApiError(400, 'At least one invoice is required');
        }
        if (ids.length > 100) {
            throw new ApiError(400, 'Bulk action is limited to 100 invoices at a time');
        }

        const results: BulkInvoiceActionResult[] = [];

        for (const invoiceId of ids) {
            try {
                const invoice = await this.getInvoiceById(invoiceId);
                const invoiceNumber = invoice.invoiceNumber;

                if (input.action === 'send_reminder') {
                    const result = await this.sendReminder(invoiceId, input.reminderTemplate);
                    results.push({
                        invoiceId,
                        invoiceNumber,
                        status: result.sent ? 'success' : 'skipped',
                        message: result.message,
                    });
                    continue;
                }

                if (input.action === 'mark_paid') {
                    if (invoice.status === InvoiceStatus.PAID) {
                        results.push({ invoiceId, invoiceNumber, status: 'skipped', message: 'Invoice is already paid' });
                        continue;
                    }
                    if (invoice.status === InvoiceStatus.CANCELLED) {
                        results.push({ invoiceId, invoiceNumber, status: 'skipped', message: 'Cancelled invoices cannot be paid in bulk' });
                        continue;
                    }
                    const amount = Number(invoice.balanceDue ?? invoice.total ?? 0);
                    if (amount <= 0) {
                        await this.updateInvoiceStatus(invoiceId, InvoiceStatus.PAID, actorUserId);
                    } else {
                        await this.addPayment(invoiceId, {
                            date: input.paymentDate || new Date().toISOString(),
                            amount,
                            paymentMethod: input.paymentMethod || 'Bulk manual payment',
                            transactionId: input.transactionIdPrefix
                                ? `${input.transactionIdPrefix}-${invoice.invoiceNumber}`
                                : undefined,
                            sendEmail: input.sendEmail,
                        }, actorUserId);
                    }
                    results.push({ invoiceId, invoiceNumber, status: 'success', message: 'Invoice marked as paid' });
                    continue;
                }

                if (input.action === 'mark_unpaid') {
                    if (invoice.status === InvoiceStatus.UNPAID) {
                        results.push({ invoiceId, invoiceNumber, status: 'skipped', message: 'Invoice is already unpaid' });
                        continue;
                    }
                    await this.updateInvoiceStatus(invoiceId, InvoiceStatus.UNPAID, actorUserId);
                    results.push({ invoiceId, invoiceNumber, status: 'success', message: 'Invoice marked as unpaid' });
                    continue;
                }

                if (input.action === 'mark_cancelled') {
                    if (invoice.status === InvoiceStatus.CANCELLED) {
                        results.push({ invoiceId, invoiceNumber, status: 'skipped', message: 'Invoice is already cancelled' });
                        continue;
                    }
                    await this.updateInvoiceStatus(invoiceId, InvoiceStatus.CANCELLED, actorUserId);
                    results.push({ invoiceId, invoiceNumber, status: 'success', message: 'Invoice marked as cancelled' });
                    continue;
                }

                results.push({ invoiceId, invoiceNumber, status: 'failed', message: 'Unsupported bulk action' });
            } catch (err: any) {
                results.push({
                    invoiceId,
                    status: 'failed',
                    message: err?.message || 'Bulk action failed',
                });
            }
        }

        return {
            action: input.action,
            total: results.length,
            successCount: results.filter((r) => r.status === 'success').length,
            skippedCount: results.filter((r) => r.status === 'skipped').length,
            failedCount: results.filter((r) => r.status === 'failed').length,
            results,
        };
    }

    /**
     * Get all invoices with pagination and filters
     */
    async getInvoices(
        filters: any,
        options: { page?: number | string; limit?: number | string; sortBy?: string; sortOrder?: 'asc' | 'desc' } = {}
    ) {
        const { page, limit, sortBy = 'createdAt', sortOrder = 'desc' } = options;
        const { page: safePage, limit: safeLimit, skip } = getPagination({ page, limit });
        const sort = buildSort(sortBy, sortOrder);

        if (filters.archivedAt === undefined) filters = { ...filters, archivedAt: null };
        const invoices = await Invoice.find(filters).sort(sort).skip(skip).limit(safeLimit);
        const totalCounts = await Invoice.countDocuments(filters);

        return {
            results: invoices,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.ceil(totalCounts / safeLimit),
            totalResults: totalCounts,
        };
    }

    /**
     * Aggregated sales stats in base (reporting) currency. Uses only stored base amounts (no recalc with current rate).
     * Optional displayCurrency: converts base totals for display only via current rate.
     */
    async getDashboardStats(options?: { displayCurrency?: string }): Promise<{
        baseCurrency: string;
        totalRevenueInBase: number;
        unpaidInBase: number;
        paidCount: number;
        unpaidCount: number;
        hasLegacyData: boolean;
        displayCurrency?: string;
        displayFxRate?: number;
        displayTotals?: { totalRevenue: number; unpaid: number };
    }> {
        // Sums run in the database. Rows without a stored base amount (old data) come back per currency.
        const sum = async (statuses: InvoiceStatus[], amount: 'total' | 'balanceDue') => {
            const inBase = { $ifNull: [`$${amount}InBase`, `$fxSnapshot.${amount}InBase`] };
            const rows = await Invoice.aggregate([
                { $match: { status: { $in: statuses } } },
                { $project: { currency: 1, amount: `$${amount}`, inBase } },
                {
                    $group: {
                        _id: { $cond: [{ $isNumber: '$inBase' }, null, '$currency'] },
                        count: { $sum: 1 },
                        inBase: { $sum: '$inBase' },
                        amount: { $sum: '$amount' },
                    },
                },
            ]);
            return rows.reduce(
                (acc, row) => ({
                    count: acc.count + row.count,
                    total: acc.total + (row._id === null ? row.inBase : fallbackToBase(row.amount, row._id)),
                    legacy: acc.legacy || row._id !== null,
                }),
                { count: 0, total: 0, legacy: false }
            );
        };
        const [paid, unpaid] = await Promise.all([
            sum([InvoiceStatus.PAID], 'total'),
            sum(OPEN_INVOICE_STATUSES, 'balanceDue'),
        ]);
        const totalRevenueInBase = paid.total;
        const unpaidInBase = unpaid.total;
        const hasLegacyData = paid.legacy || unpaid.legacy;

        const round2 = (n: number) => Math.round(n * 100) / 100;
        const result: {
            baseCurrency: string;
            totalRevenueInBase: number;
            unpaidInBase: number;
            paidCount: number;
            unpaidCount: number;
            hasLegacyData: boolean;
            displayCurrency?: string;
            displayFxRate?: number;
            displayTotals?: { totalRevenue: number; unpaid: number };
        } = {
            baseCurrency: BASE_REPORTING_CURRENCY,
            totalRevenueInBase: round2(totalRevenueInBase),
            unpaidInBase: round2(unpaidInBase),
            paidCount: paid.count,
            unpaidCount: unpaid.count,
            hasLegacyData,
        };

        const displayCurrency = options?.displayCurrency?.trim();
        if (displayCurrency && displayCurrency !== BASE_REPORTING_CURRENCY) {
            const rate = getRateFromBaseToDisplay(displayCurrency);
            result.displayCurrency = displayCurrency;
            result.displayFxRate = rate;
            result.displayTotals = {
                totalRevenue: round2(totalRevenueInBase * rate),
                unpaid: round2(unpaidInBase * rate),
            };
        }

        return result;
    }
}

export default new InvoiceService();
