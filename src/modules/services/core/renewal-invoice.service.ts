import type { ClientSession, Types } from 'mongoose';
import ApiError from '../../../utils/apiError';
import logger from '../../../utils/logger';
import { isDuplicateKeyError, withTransaction } from '../../../utils/transaction';
import { DEFAULT_CURRENCY } from '../../../config/currency.config';
import { auditLogSafe } from '../../activity-log/activity-log.service';
import { InvoiceAction } from '../../billable-item/billable-item.interface';
import BillableItem from '../../billable-item/billable-item.model';
import { settlementService } from '../../billing/settlement.service';
import Client from '../../client/client.model';
import { sendInvoiceCreatedEmail } from '../../invoice/invoice-email.service';
import { IInvoiceDocument, IInvoiceItem, InvoiceItemType, InvoiceStatus } from '../../invoice/invoice.interface';
import Invoice from '../../invoice/invoice.model';
import invoiceService from '../../invoice/invoice.service';
import { TLDModel } from '../../domain/tld/tld.model';
import DomainServiceDetails from '../models/domain-details.model';
import HostingServiceDetails from '../models/hosting-details.model';
import RenewalLedger from '../models/renewal-ledger.model';
import Service from '../service.model';
import { BillingCycle, ServiceStatus, ServiceType } from '../types/enums';
import { addBillingCycleToDate } from '../utils/billing-cycle.util';

interface CreateOptions {
    source: 'cron' | 'manual';
    /** Also put items on this invoice that staff marked "add to next invoice". */
    includeBillableItems?: boolean;
}

const YEARS: Partial<Record<BillingCycle, '1' | '2' | '3'>> = {
    [BillingCycle.ANNUALLY]: '1',
    [BillingCycle.BIENNIALLY]: '2',
    [BillingCycle.TRIENNIALLY]: '3',
};

class RenewalInvoiceService {
    /**
     * One invoice for services of the same customer, currency and due date. The invoice and the
     * record "this period is invoiced" are saved together, so a period is never billed twice or lost.
     * Returns null when another process has already invoiced one of the periods.
     */
    async createForServices(services: any[], options: CreateOptions): Promise<IInvoiceDocument | null> {
        const clientId = services[0].clientId?._id ?? services[0].clientId;
        const currency = services[0].currency || DEFAULT_CURRENCY;
        const client: any = await Client.findById(clientId).lean();
        if (!client) throw new Error(`Client ${clientId} not found`);
        const items = await Promise.all(services.map((service) => this.buildItem(service)));

        let invoice: IInvoiceDocument;
        try {
            invoice = await withTransaction(async (session) => {
                const extra = options.includeBillableItems ? await this.takeBillableItems(clientId, currency, session) : [];
                const created = await invoiceService.createInvoice(
                    {
                        clientId,
                        currency,
                        dueDate: services[0].nextDueDate,
                        billedTo: {
                            companyName: client.companyName || '',
                            customerName: [client.firstName, client.lastName].filter(Boolean).join(' ').trim() || 'Customer',
                            address: client.address?.street || 'N/A',
                            country: client.address?.country || 'N/A',
                        },
                        items: [...items, ...extra.map((entry) => entry.item)],
                    },
                    { session, sendEmail: false }
                );
                for (const service of services) {
                    // Only a period that was waived earlier may be billed again.
                    const reused = await RenewalLedger.findOneAndUpdate(
                        { serviceId: service._id, dueDate: service.nextDueDate, waivedAt: { $type: 'date' }, paidInvoiceId: null },
                        { $set: { invoiceId: created._id }, $unset: { waivedAt: 1 } },
                        { session }
                    );
                    if (!reused) {
                        await RenewalLedger.create(
                            [{ serviceId: service._id, dueDate: service.nextDueDate, invoiceId: created._id }],
                            { session }
                        );
                    }
                }
                if (extra.length > 0) {
                    await BillableItem.updateMany(
                        { _id: { $in: extra.map((entry) => entry.id) } },
                        { $set: { invoiced: true, invoiceId: created._id, invoiceAction: InvoiceAction.DONT_INVOICE }, $inc: { invoiceCount: 1 } },
                        { session }
                    );
                }
                return created;
            });
        } catch (error) {
            if (isDuplicateKeyError(error)) return null;
            throw error;
        }

        auditLogSafe({
            message: `Renewal invoice ${invoice.invoiceNumber} created for ${services.length} service(s)`,
            type: 'invoice_auto_generated',
            category: 'invoice',
            actorType: 'system',
            source: options.source,
            clientId: String(clientId),
            invoiceId: invoice._id.toString(),
            meta: { serviceIds: services.map((service) => String(service._id)) },
        });

        if (invoice.balanceDue <= 0) return settlementService.settleZeroInvoice(invoice._id.toString());
        await sendInvoiceCreatedEmail(invoice, {
            source: options.source,
            emailType: 'renewal_invoice_created',
            bodyPreview: `Renewal invoice ${invoice.invoiceNumber}`,
        }).catch((error: any) => logger.warn(`[Renewal] Invoice email failed: ${error?.message || error}`));
        return invoice;
    }

    /** The invoice a customer has to pay to renew this service now. Created on demand. */
    async getOrCreateForService(serviceId: string): Promise<{ invoice: IInvoiceDocument; reusedExisting: boolean }> {
        const service = await Service.findById(serviceId);
        if (!service) throw new ApiError(404, 'Service not found');

        const open = await this.findOpenInvoice(service);
        if (open) return { invoice: open, reusedExisting: true };

        if (![ServiceStatus.ACTIVE, ServiceStatus.SUSPENDED].includes(service.status)) {
            throw new ApiError(400, `A ${service.status.toLowerCase()} service cannot be renewed`);
        }
        if (service.billingCycle === BillingCycle.ONE_TIME) throw new ApiError(400, 'One-time services are not renewed');

        const created = await this.createForServices([service], { source: 'manual' });
        const invoice = created ?? (await this.findOpenInvoice(service));
        if (!invoice) throw new ApiError(409, 'This period is already invoiced');
        return { invoice, reusedExisting: !created };
    }

    private findOpenInvoice(service: any): Promise<IInvoiceDocument | null> {
        return Invoice.findOne({
            status: { $in: [InvoiceStatus.UNPAID, InvoiceStatus.OVERDUE] },
            $or: [
                { 'items.meta.serviceId': { $in: [service._id, service._id.toString()] } },
                ...(service.invoiceId ? [{ _id: service.invoiceId }] : []),
            ],
        }).sort({ dueDate: 1 }).exec();
    }

    private async buildItem(service: any): Promise<IInvoiceItem> {
        const start = new Date(service.nextDueDate);
        const end = addBillingCycleToDate(start, service.billingCycle as BillingCycle);
        const isDomain = service.type === ServiceType.DOMAIN;
        const domainName = isDomain
            ? (await DomainServiceDetails.findOne({ serviceId: service._id }).select('domainName').lean())?.domainName
            : (await HostingServiceDetails.findOne({ serviceId: service._id }).select('primaryDomain').lean())?.primaryDomain;
        const name = isDomain ? domainName : service.meta?.adminPackageName || service.serviceNumber;

        return {
            type: InvoiceItemType[service.type as keyof typeof InvoiceItemType] ?? InvoiceItemType.HOSTING,
            description: `${service.type} Renewal - ${name || service.serviceNumber || service._id} (${service.billingCycle})${!isDomain && domainName ? ` (${domainName})` : ''}`,
            amount: isDomain ? await this.domainPrice(service, domainName) : Number(service.priceSnapshot?.recurring || 0),
            period: { startDate: start, endDate: end },
            meta: {
                serviceId: service._id,
                orderItemId: service.orderItemId,
                source: 'service_renewal',
                serviceType: service.type,
                domainName: isDomain ? domainName : undefined,
                billingCycle: service.billingCycle,
                renewalDueDate: start,
                renewalPeriodStart: start,
                renewalPeriodEnd: end,
            },
        };
    }

    private async domainPrice(service: any, domainName?: string): Promise<number> {
        if (service.meta?.freeDomain === 'recurring') {
            const hosting = await Service.exists({
                orderId: service.orderId,
                type: ServiceType.HOSTING,
                status: { $in: [ServiceStatus.ACTIVE, ServiceStatus.SUSPENDED] },
            });
            if (hosting) return 0;
        }
        const agreed = Number(service.priceSnapshot?.recurring || 0);
        if (agreed > 0) return agreed;

        const labels = String(domainName || '').toLowerCase().split('.');
        const tlds = labels.slice(1).map((_, index) => `.${labels.slice(index + 1).join('.')}`); // longest first: .com.bd, .bd
        const years = YEARS[service.billingCycle as BillingCycle] ?? '1';
        for (const tld of tlds) {
            const doc: any = await TLDModel.findOne({ tld }).lean();
            const pricing = doc?.pricing?.find((row: any) => row.currency === service.currency)?.[years];
            const price = Number(pricing?.renew || pricing?.register || 0);
            if (price > 0) return price;
        }
        throw new Error(`No renewal price for domain ${domainName || service._id} in ${service.currency}`);
    }

    private async takeBillableItems(
        clientId: Types.ObjectId,
        currency: string,
        session: ClientSession
    ): Promise<Array<{ id: unknown; item: IInvoiceItem }>> {
        const waiting = await BillableItem.find({
            clientId,
            currency,
            invoiced: false,
            invoiceAction: InvoiceAction.ADD_TO_NEXT_INVOICE,
        }).session(session).lean();
        return waiting.map((entry) => ({
            id: entry._id,
            item: {
                type: InvoiceItemType.HOSTING,
                description: entry.description,
                amount: Number(entry.amount || 0),
                meta: { billableItemId: entry._id, source: 'billable_item' },
            },
        }));
    }
}

export const renewalInvoiceService = new RenewalInvoiceService();
