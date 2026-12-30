import mongoose from 'mongoose';
import type { ClientSession } from 'mongoose';
import logger from '../../utils/logger';
import { withTransaction } from '../../utils/transaction';
import { settlementService } from '../billing/settlement.service';
import { sendInvoiceCreatedEmail } from '../invoice/invoice-email.service';
import invoiceService from '../invoice/invoice.service';
import BillableItem from './billable-item.model';
import Client from '../client/client.model';
import { IInvoiceDocument, InvoiceItemType } from '../invoice/invoice.interface';
import { getBillingSettings } from '../billing-settings/billing-settings.service';
import { auditLogSafe } from '../activity-log/activity-log.service';
import { InvoiceAction, RecurUnit } from './billable-item.interface';
import { escapeRegex } from '../../utils/escapeRegex';
import { DEFAULT_CURRENCY } from '../../config/currency.config';

export class BillableItemService {
    private addRecurInterval(base: Date, every: number, unit: RecurUnit): Date {
        const next = new Date(base);
        const step = Math.max(1, Number(every || 1));
        if (unit === RecurUnit.DAY) next.setDate(next.getDate() + step);
        else if (unit === RecurUnit.WEEK) next.setDate(next.getDate() + step * 7);
        else {
            const day = next.getDate();
            next.setMonth(next.getMonth() + (unit === RecurUnit.YEAR ? step * 12 : step));
            if (next.getDate() !== day) next.setDate(0); // 31 January + 1 month is the last day of February
        }
        return next;
    }

    async create(data: {
        clientId: string;
        productId?: string;
        description: string;
        unitType: 'hours' | 'qty';
        hoursOrQty: number;
        amount: number;
        invoiceAction: string;
        dueDate: Date;
        recurEvery?: number;
        recurUnit?: string;
        recurCount?: number;
        currency: string;
    }) {
        const client = await Client.findById(data.clientId);
        if (!client) throw new Error('Client not found');

        const item = await BillableItem.create({
            clientId: new mongoose.Types.ObjectId(data.clientId),
            productId: data.productId ? new mongoose.Types.ObjectId(data.productId) : undefined,
            description: data.description,
            unitType: data.unitType || 'hours',
            hoursOrQty: data.hoursOrQty ?? 0,
            amount: data.amount ?? 0,
            invoiceAction: data.invoiceAction || InvoiceAction.DONT_INVOICE,
            dueDate: data.dueDate,
            recurEvery: data.recurEvery,
            recurUnit: data.recurUnit,
            recurCount: data.recurCount ?? 0,
            invoiceCount: 0,
            invoiced: false,
            currency: data.currency || 'USD',
        });

        return item;
    }

    async list(params: {
        page?: number;
        limit?: number;
        search?: string;
        clientId?: string;
        invoiced?: boolean;
        invoiceAction?: string;
        recurring?: boolean;
    }) {
        const page = Math.max(1, params.page || 1);
        const limit = Math.min(100, Math.max(1, params.limit || 20));
        const skip = (page - 1) * limit;

        const query: Record<string, unknown> = {};

        if (params.clientId) query.clientId = new mongoose.Types.ObjectId(params.clientId);
        if (params.invoiced !== undefined) query.invoiced = params.invoiced;
        if (params.invoiceAction) query.invoiceAction = params.invoiceAction;
        if (params.recurring) {
            query.invoiceAction = InvoiceAction.RECUR;
        }

        if (params.search?.trim()) {
            const escaped = escapeRegex(params.search.trim());
            query.$or = [
                { description: { $regex: escaped, $options: 'i' } },
            ];
        }

        const [items, total] = await Promise.all([
            BillableItem.find(query)
                .populate('clientId', 'firstName lastName companyName contactEmail')
                .populate('productId', 'name')
                .sort({ dueDate: 1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            BillableItem.countDocuments(query),
        ]);

        return {
            results: items,
            page,
            limit,
            totalPages: Math.ceil(total / limit) || 1,
            totalResults: total,
        };
    }

    async getById(id: string) {
        const item = await BillableItem.findById(id)
            .populate('clientId', 'firstName lastName companyName contactEmail')
            .populate('productId', 'name')
            .lean();
        if (!item) throw new Error('Billable item not found');
        return item;
    }

    async update(id: string, data: Partial<{
        description: string;
        unitType: 'hours' | 'qty';
        hoursOrQty: number;
        amount: number;
        invoiceAction: string;
        dueDate: Date;
        recurEvery: number;
        recurUnit: string;
        recurCount: number;
        currency: string;
    }>) {
        const item = await BillableItem.findByIdAndUpdate(
            id,
            { $set: data },
            { new: true, runValidators: true }
        )
            .populate('clientId', 'firstName lastName companyName contactEmail')
            .populate('productId', 'name');
        if (!item) throw new Error('Billable item not found');
        return item;
    }

    async delete(id: string) {
        const item = await BillableItem.findByIdAndDelete(id);
        if (!item) throw new Error('Billable item not found');
        return item;
    }

    async bulkUpdateInvoiceAction(ids: string[], action: string) {
        const result = await BillableItem.updateMany(
            { _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } },
            { $set: { invoiceAction: action } }
        );
        return result;
    }

    async bulkDelete(ids: string[]) {
        const result = await BillableItem.deleteMany({
            _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
        });
        return result;
    }

    /** Invoice every item that is due. Item and invoice are saved together, so nothing is billed twice. */
    async processRecurringDueItems(source: 'cron' | 'manual' = 'cron') {
        const now = new Date();
        const { invoiceDueDays } = await getBillingSettings();
        const dueItems = await BillableItem.find({
            dueDate: { $lte: now },
            invoiced: { $ne: true },
            invoiceAction: { $in: [InvoiceAction.RECUR, InvoiceAction.INVOICE_ON_CRON] },
        }).select('_id').lean();

        const result = { processed: dueItems.length, createdInvoices: 0, skippedExisting: 0, failed: 0 };
        for (const { _id } of dueItems) {
            try {
                const invoice = await withTransaction((session) => this.invoiceDueItem(_id, now, invoiceDueDays ?? 7, session));
                if (!invoice) {
                    result.skippedExisting += 1;
                    continue;
                }
                result.createdInvoices += 1;
                auditLogSafe({
                    message: `Billable item ${_id} invoiced as ${invoice.invoiceNumber}`,
                    type: 'invoice_auto_generated',
                    category: 'invoice',
                    actorType: 'system',
                    source,
                    clientId: String(invoice.clientId),
                    invoiceId: String(invoice._id),
                    meta: { billableItemId: String(_id) },
                });
                if (invoice.balanceDue <= 0) {
                    await settlementService.settleZeroInvoice(invoice._id.toString());
                    continue;
                }
                await sendInvoiceCreatedEmail(invoice, { source }).catch((error: any) =>
                    logger.warn(`[BillableItem] Invoice email failed: ${error?.message || error}`)
                );
            } catch (error: any) {
                result.failed += 1;
                logger.error(`[BillableItem] ${_id} could not be invoiced: ${error?.message || error}`);
            }
        }
        return result;
    }

    private async invoiceDueItem(
        itemId: unknown,
        now: Date,
        invoiceDueDays: number,
        session: ClientSession
    ): Promise<IInvoiceDocument | null> {
        const item = await BillableItem.findById(itemId).session(session);
        if (!item || item.invoiced || item.dueDate > now) return null;
        const client: any = await Client.findById(item.clientId).session(session).lean();
        if (!client) throw new Error('Client not found');

        const dueDate = new Date(now);
        dueDate.setDate(dueDate.getDate() + Math.max(0, invoiceDueDays));
        const invoice = await invoiceService.createInvoice(
            {
                clientId: item.clientId as any,
                currency: item.currency || DEFAULT_CURRENCY,
                dueDate,
                billedTo: {
                    companyName: client.companyName || '',
                    customerName: [client.firstName, client.lastName].filter(Boolean).join(' ').trim() || 'Customer',
                    address: client.address?.street || 'N/A',
                    country: client.address?.country || 'N/A',
                },
                items: [
                    {
                        type: InvoiceItemType.HOSTING,
                        description: item.description,
                        amount: Number(item.amount || 0),
                        meta: { billableItemId: item._id, source: 'billable_item_recurring' },
                    },
                ],
            },
            { session, sendEmail: false }
        );

        item.invoiceCount = Number(item.invoiceCount || 0) + 1;
        const limit = Number(item.recurCount || 0);
        const again = item.invoiceAction === InvoiceAction.RECUR && (limit === 0 || item.invoiceCount < limit);
        if (again) {
            item.dueDate = this.addRecurInterval(item.dueDate, Number(item.recurEvery || 1), (item.recurUnit as RecurUnit) || RecurUnit.MONTH);
        } else {
            item.invoiced = true;
            item.invoiceId = invoice._id as any;
            item.invoiceAction = InvoiceAction.DONT_INVOICE;
        }
        await item.save({ session });
        return invoice;
    }
}

export const billableItemService = new BillableItemService();
