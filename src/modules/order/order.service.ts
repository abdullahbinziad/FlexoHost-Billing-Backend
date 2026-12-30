import crypto from 'crypto';
import mongoose from 'mongoose';
import config from '../../config';
import { DEFAULT_CURRENCY } from '../../config/currency.config';
import Order from './order.model';
import OrderItem from './order-item.model';
import Service from '../services/service.model';
import { getNextSequence, formatSequenceId } from '../../models/counter.model';
import Product from '../product/product.model';
import Client from '../client/client.model';
import Server from '../server/server.model';
import { firstServerGroups, parseServerGroups } from '../server/server-picker';
import { chooseOsTemplate } from '../product/os-template.util';
import { serverService } from '../server/server.service';
import invoiceService from '../invoice/invoice.service';
import Invoice from '../invoice/invoice.model';
import { buildInvoicePdfAttachment, sendInvoiceCreatedEmail } from '../invoice/invoice-email.service';
import notificationService from '../notification/notification.service';
import { adminAlertService } from '../notification/admin-alert.service';
import * as emailService from '../email/email.service';
import { buildCustomEmailHtml } from '../email/build-custom-email';
import { promotionService } from '../promotion/promotion.service';
import { OrderStatus } from './order.interface';
import { DomainActionType } from './order-item.interface';
import { TLDModel } from '../domain/tld/tld.model';
import { ProvisioningJobStatus, ServiceType, ServiceStatus, normalizeBillingCycle } from '../services/types/enums';
import { ControlPanelType } from '../services/models/hosting-details.model';
import logger from '../../utils/logger';
import { escapeRegex } from '../../utils/string.util';
import { affiliateService } from '../affiliate/affiliate.service';
import { AffiliateReferralSource } from '../affiliate/affiliate.types';
import { getBillingSettings } from '../billing-settings/billing-settings.service';
import { SUPPORTED_CURRENCIES } from '../../config/currency.config';
import { InvoiceStatus } from '../invoice/invoice.interface';
import { settlementService } from '../billing/settlement.service';
import { getFreeDomainType, releaseStock, takeStock } from './order-product.util';
import ProvisioningJob from '../services/models/provisioning-job.model';
import { serviceRepository } from '../services/repositories';
import { getDetailPersister } from '../services/provisioning/detail-persisters';
import { provisioningProviderRegistry } from '../services/provisioning/provider-registry';
import { registerProvisioningProviders } from '../services/provisioning/providers';
import { computeInitialNextDueDate } from '../services/utils/billing-cycle.util';
import { encrypt, sealSecret } from '../../utils/encryption';
import { getCyclePricing, getRenewalPrice } from './order-pricing.util';
import type { WhmApiClient } from '../whm/whm-api-client';
import serviceNotificationService from '../services/core/service-notification.service';

/** Only methods that really work. Add a gateway here once it is connected. */
const DEFAULT_PAYMENT_METHODS = [
    { id: 'sslcommerz', name: 'SSLCommerz' },
    { id: 'manual', name: 'Manual / Bank Transfer' },
];
let provisioningProvidersRegistered = false;

function ensureProvisioningProvidersRegistered(): void {
    if (!provisioningProvidersRegistered) {
        registerProvisioningProviders();
        provisioningProvidersRegistered = true;
    }
}

/** Result of creating one hosting account (for runModuleCreate and provisioning provider). */
export interface CreateHostingAccountResult {
    serverId: string;
    accountUsername: string;
    primaryDomain: string;
    whmPackageName: string;
    /** Shape for HostingServiceDetails persistence */
    details: Record<string, unknown>;
    /** True when WHM createAccount was called this run; false when returning existing meta only */
    actuallyCreated?: boolean;
    /** Transient password for welcome email only; never persisted to DB */
    password?: string;
}

/** Generate a strong random password for new cPanel/WHM accounts (alphanumeric + safe symbols). */
function generateHostingAccountPassword(): string {
    const length = 16;
    const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%&*';
    const bytes = crypto.randomBytes(length);
    let result = '';
    for (let i = 0; i < length; i++) {
        result += charset[bytes[i] % charset.length];
    }
    return result;
}

function normalizeCodeSafe(value: unknown): string {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

/** Match WHM listaccts domain field to our primary domain (createacct can succeed after HTTP timeout). */
function normalizeHostingDomainForMatch(d: string): string {
    return String(d || '')
        .replace(/^www\./i, '')
        .split('/')[0]
        .trim()
        .toLowerCase();
}

function buildCpanelUsername(primaryDomain: string, chosenUsername?: string): string {
    const raw = String(chosenUsername || primaryDomain || '')
        .replace(/^www\./i, '')
        .split('/')[0]
        .split('.')[0]
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
    let base = raw || 'user';
    if (!/^[a-z]/.test(base)) {
        const firstLetter = base.match(/[a-z]/)?.[0];
        base = firstLetter ? `${firstLetter}${base.replace(/^[^a-z]+/, '')}` : `u${base}`;
    }
    base = base.replace(/[^a-z0-9]/g, '').slice(0, 12) || 'user';
    if (!/^[a-z]/.test(base)) base = `u${base}`.slice(0, 12);
    if (chosenUsername) return base.slice(0, 16);
    const suffix = Math.floor(100 + Math.random() * 900).toString();
    return `${base.slice(0, Math.max(1, 16 - suffix.length))}${suffix}`;
}

function assertValidCpanelUsername(username: string): void {
    if (!/^[a-z][a-z0-9]{0,15}$/.test(username)) {
        throw new Error('cPanel username must start with a letter and contain only lowercase letters/numbers, max 16 characters');
    }
}

/**
 * After createacct errors (timeout or "already exists"), confirm whether WHM actually has the account.
 */
async function findCpanelUsernameOnServerAfterCreateFailure(
    whmClient: WhmApiClient,
    primaryDomain: string,
    expectedUsername: string
): Promise<string | null> {
    try {
        const accts = await whmClient.listAccounts();
        const targetDom = normalizeHostingDomainForMatch(primaryDomain);
        const expectLower = String(expectedUsername || '').trim().toLowerCase();
        for (const a of accts || []) {
            const row = a as Record<string, unknown>;
            const dom = normalizeHostingDomainForMatch(String(row.domain ?? row.servername ?? ''));
            const user = String(row.user ?? row.username ?? '').trim();
            if (!user) continue;
            // Both must match. An account with this domain but another user name belongs to someone else.
            if (targetDom && dom === targetDom && user.toLowerCase() === expectLower) return user;
        }
    } catch (e: any) {
        logger.warn(`[Hosting] listAccounts during reconcile failed: ${e?.message || e}`);
    }
    return null;
}

class OrderService {
    /** Get order config for admin new order: server locations, payment methods, currencies */
    async getOrderConfig(): Promise<{
        serverLocations: Array<{ id: string; name: string }>;
        paymentMethods: Array<{ id: string; name: string }>;
        supportedCurrencies: string[];
    }> {
        const locations = await Server.distinct('location').lean();
        const serverLocations = (locations || []).length > 0
            ? locations.map((loc: string) => ({ id: loc, name: loc }))
            : [
                { id: 'Auto', name: 'Auto' },
                { id: 'USA', name: 'USA' },
                { id: 'Malaysia', name: 'Malaysia' },
                { id: 'Singapore', name: 'Singapore' },
                { id: 'Bangladesh', name: 'Bangladesh' },
                { id: 'Germany', name: 'Germany' },
                { id: 'Finland', name: 'Finland' },
            ];
        return {
            serverLocations,
            paymentMethods: DEFAULT_PAYMENT_METHODS,
            supportedCurrencies: [...SUPPORTED_CURRENCIES],
        };
    }

    // -------------------------
    // YOUR EXISTING METHODS
    // -------------------------
    async createOrder(payload: any, currentUserId?: string, isAdminContext?: boolean) {
        if (!currentUserId) {
            throw new Error('Authentication required to create order');
        }

        const session = await mongoose.startSession();
        session.startTransaction();
        let committed = false;

        try {
            // 1. Identify Client and User
            let clientId: mongoose.Types.ObjectId;
            let userId: mongoose.Types.ObjectId;

            if (payload.client?.type === 'admin_selected' && isAdminContext) {
                // Admin creating order for any client. clientId is Client document _id.
                const requestedClientId = payload.client?.clientId;
                if (!requestedClientId) throw new Error('Client is required for admin order creation');
                const clientDoc = await Client.findById(requestedClientId).session(session);
                if (!clientDoc) throw new Error('Client not found');
                clientId = clientDoc._id as mongoose.Types.ObjectId;
                userId = clientDoc.user as mongoose.Types.ObjectId;
            } else if (payload.client?.type === 'existing') {
                // The frontend sends user.id as payload.client.clientId. Must match authenticated user.
                const requestedUserId = payload.client?.clientId;
                if (!requestedUserId || String(requestedUserId) !== String(currentUserId)) {
                    throw new Error('Client identity must match authenticated user');
                }
                userId = new mongoose.Types.ObjectId(requestedUserId);
                const clientDoc = await Client.findOne({ user: userId }).session(session);
                if (!clientDoc) throw new Error('Client not found');
                clientId = clientDoc._id as mongoose.Types.ObjectId;
            } else {
                // type === 'new' or default: use authenticated user
                userId = new mongoose.Types.ObjectId(currentUserId);
                const clientDoc = await Client.findOne({ user: userId }).session(session);
                if (!clientDoc) throw new Error('Client record missing for user');
                clientId = clientDoc._id as mongoose.Types.ObjectId;
            }

            const currency = payload.currency || DEFAULT_CURRENCY;
            const billingCycle = payload.billingCycle
                ? normalizeBillingCycle(payload.billingCycle)
                : undefined;
            const requiresProduct = Boolean(payload.productId);
            const isStandaloneDomainOrder = !requiresProduct && (
                payload.domain?.action === 'register' || payload.domain?.action === 'transfer'
            );

            if (!requiresProduct && !isStandaloneDomainOrder) {
                throw new Error('Product not found. Please try again.');
            }

            let product: any = null;
            let total = 0;
            let subtotal = 0;

            // Prepare Order Items
            const orderItemsPayloads: any[] = [];
            const invoiceItemsPayloads: any[] = [];

            if (requiresProduct) {
                // 2. Resolve Product and Pricing (Hosting / Product-backed checkout)
                product = await Product.findById(payload.productId).session(session);
                if (!product) throw new Error('Product not found');
                if (!billingCycle) throw new Error('Billing cycle is required');

                const currencyPricing = product.pricing?.find((p: any) => p.currency === currency);
                if (!currencyPricing && product.paymentType !== 'free') {
                    throw new Error(`Pricing not available for currency: ${currency}`);
                }

                const cyclePricing = getCyclePricing(currencyPricing, billingCycle);
                if (product.paymentType !== 'free' && !cyclePricing?.enable) {
                    throw new Error(`Billing cycle ${billingCycle} not enabled for this product`);
                }

                let hostingSubtotal = cyclePricing?.price || 0;
                let hostingSetupFee = cyclePricing?.setupFee || 0;
                let hostingRecurring = getRenewalPrice(cyclePricing?.renewPrice, hostingSubtotal);
                const productPriceOverride = payload.productPriceOverride != null
                    ? parseFloat(String(payload.productPriceOverride))
                    : NaN;
                if (isAdminContext && !Number.isNaN(productPriceOverride) && productPriceOverride >= 0) {
                    hostingSubtotal = productPriceOverride;
                    hostingSetupFee = 0;
                    hostingRecurring = productPriceOverride;
                }
                const qty = Math.max(1, parseInt(String(payload.qty || 1), 10) || 1);
                const hostingTotalSingle = hostingSubtotal + hostingSetupFee;
                const hostingTotal = hostingTotalSingle * qty;
                await takeStock(product, qty, session);

                total = hostingTotal;
                subtotal = hostingSubtotal * qty;

                // Add Hosting Item: store chosen domain as primaryDomain (for cPanel / provisioning).
                // Source: Use Owned Domain, Register, or Transfer at checkout.
                const primaryDomainRaw = payload.domain?.ownDomain?.domainName ||
                    payload.domain?.registration?.domainName ||
                    payload.domain?.transfer?.domainName;
                const primaryDomain = typeof primaryDomainRaw === 'string' && primaryDomainRaw.trim()
                    ? primaryDomainRaw.trim()
                    : '';
                const hostingConfigSnapshot: any = {
                    serverLocation: payload.serverLocation,
                    serverGroup: product.module?.serverGroup,
                    serverGroups: parseServerGroups((product as any)?.module?.serverGroups ?? product.module?.serverGroup),
                    primaryDomain,
                    ...(product.type === 'vps' && {
                        osTemplate: chooseOsTemplate((product as any).module?.osTemplates, payload.osTemplate),
                    }),
                    /** Exact WHM package name from product module (used for provisioning + admin UI). */
                    whmPackageName: (product as any)?.module?.packageName
                        ? String((product as any).module.packageName).trim()
                        : '',
                };

                orderItemsPayloads.push({
                    clientId,
                    type: product.type.toUpperCase() as any, // e.g., HOSTING
                    productId: product._id,
                    nameSnapshot: product.name,
                    billingCycle: billingCycle as any,
                    qty,
                    pricingSnapshot: {
                        setup: hostingSetupFee * qty,
                        recurring: hostingRecurring * qty,
                        discount: 0,
                        tax: 0,
                        total: hostingTotal,
                        currency
                    },
                    configSnapshot: hostingConfigSnapshot
                });

                invoiceItemsPayloads.push({
                    type: product.type.toUpperCase() as any,
                    description: (() => {
                        const cycleLabel = `${product.name} - ${billingCycle}`;
                        const domainLabel = primaryDomain ? ` (${primaryDomain})` : '';
                        const qtyLabel = qty > 1 ? ` (×${qty})` : '';
                        return `${cycleLabel}${domainLabel}${qtyLabel}`;
                    })(),
                    amount: hostingTotal,
                    meta: { type: 'HOSTING' }
                });
            }

            // 3. Resolve Domain Pricing (if applicable)
            if (payload.domain?.action === 'register' || payload.domain?.action === 'transfer') {
                const isRegister = payload.domain.action === 'register';
                const domainData = isRegister ? payload.domain.registration : payload.domain.transfer;

                if (!domainData || !domainData.tld || !domainData.domainName) {
                    throw new Error('Incomplete domain data provided');
                }

                const tld = domainData.tld.startsWith('.') ? domainData.tld : `.${domainData.tld}`;
                const period = String(domainData.period || 1) as "1" | "2" | "3";

                const tldDoc = await TLDModel.findOne({ tld }).session(session);
                if (!tldDoc) throw new Error(`TLD ${tld} not supported`);

                const currPricing = tldDoc.pricing.find(p => p.currency === currency);
                const periodPricing = currPricing ? (currPricing as any)[period] : null;

                if (!periodPricing || !periodPricing.enable) {
                    throw new Error(`Pricing not available for ${period} year(s) in currency ${currency} for TLD ${tld}`);
                }

                let domainPrice = isRegister ? periodPricing.register : periodPricing.transfer;
                const domainRecurring = getRenewalPrice(periodPricing.renew, domainPrice);
                const freeDomain = getFreeDomainType(product, billingCycle, tld, period, isRegister);
                if (freeDomain) domainPrice = 0;
                const domainPriceOverride = domainData.priceOverride != null
                    ? parseFloat(String(domainData.priceOverride))
                    : NaN;
                if (isAdminContext && !Number.isNaN(domainPriceOverride) && domainPriceOverride >= 0) {
                    domainPrice = domainPriceOverride;
                }

                total += domainPrice;
                subtotal += domainPrice;

                // Determine matching enum for domain period
                const domainBillingCycle = period === "1" ? "annually" : period === "2" ? "biennially" : "triennially";

                orderItemsPayloads.push({
                    clientId,
                    type: ServiceType.DOMAIN,
                    actionType: isRegister ? DomainActionType.REGISTER : DomainActionType.TRANSFER,
                    nameSnapshot: `${domainData.domainName}`,
                    billingCycle: domainBillingCycle,
                    qty: 1,
                    pricingSnapshot: {
                        setup: 0,
                        recurring: domainRecurring,
                        discount: 0,
                        tax: 0,
                        total: domainPrice,
                        currency
                    },
                    configSnapshot: {
                        domainName: domainData.domainName,
                        tld: tld,
                        period: parseInt(period),
                        years: parseInt(period),
                        eppCode: isRegister ? undefined : sealSecret(domainData.eppCode),
                        ...(freeDomain && { freeDomain }),
                    }
                });

                invoiceItemsPayloads.push({
                    type: ServiceType.DOMAIN,
                    description: `Domain ${isRegister ? 'Registration' : 'Transfer'} - ${domainData.domainName} (${period} Year)${freeDomain ? ' - free with hosting' : ''}`,
                    amount: domainPrice,
                    meta: { type: 'DOMAIN' }
                });
            }

            // 3b. Apply coupon if provided
            let discountTotal = 0;
            let appliedPromotionId: string | null = null;
            let appliedAffiliateReferralCode: string | null = null;

            const couponCode = typeof payload.coupon === 'string' ? payload.coupon : payload.coupon?.code;
            if (couponCode) {
                const isFirstOrder = (await Order.countDocuments({ clientId }).session(session)) === 0;
                const productIds = product?._id ? [product._id.toString()] : [];
                const productTypes = product?.type ? [product.type] : [];
                const productBillingCycle = product && billingCycle ? billingCycle : undefined;

                const domainTlds: string[] = [];
                let domainBillingCycle: string | undefined;
                if (payload.domain?.action === 'register' || payload.domain?.action === 'transfer') {
                    const domainData = payload.domain.action === 'register'
                        ? payload.domain.registration
                        : payload.domain.transfer;
                    if (domainData?.tld) {
                        domainTlds.push(domainData.tld.startsWith('.') ? domainData.tld : `.${domainData.tld}`);
                    }
                    const period = String(domainData?.period || 1);
                    domainBillingCycle = period === '1' ? 'annually' : period === '2' ? 'biennially' : 'triennially';
                }

                const couponResult = await promotionService.validateCoupon({
                    code: couponCode,
                    subtotal: total,
                    currency,
                    clientId: clientId.toString(),
                    productIds,
                    productTypes,
                    productBillingCycle,
                    domainTlds,
                    domainBillingCycle,
                    isFirstOrder,
                });

                if (!couponResult.valid) {
                    throw new Error(couponResult.error || 'Invalid coupon code');
                }
                discountTotal = couponResult.discountAmount ?? 0;
                appliedPromotionId = couponResult.promotion?._id?.toString() ?? null;
                appliedAffiliateReferralCode = couponResult.source === 'affiliate'
                    ? (couponResult.code || couponCode).toUpperCase()
                    : null;
            }

            total = Math.max(0, total - discountTotal);

            // 4. Generate IDs
            const orderSeq = await getNextSequence('order');
            const orderId = formatSequenceId('ORD', orderSeq);
            const orderNumber = Math.floor(1000000000 + Math.random() * 9000000000).toString();

            // Admin may override initial status (only when admin context)
            const validStatuses = Object.values(OrderStatus);
            const requestedStatus = payload.status && isAdminContext && validStatuses.includes(payload.status)
                ? payload.status
                : OrderStatus.PENDING_PAYMENT;

            // 5. Create Order
            const [order] = await Order.create([{
                orderId,
                orderNumber,
                clientId,
                userId,
                status: requestedStatus,
                currency,
                subtotal,
                discountTotal,
                taxTotal: 0,
                total,
                meta: {
                    billingCycle,
                    serverLocation: payload.serverLocation,
                    coupon: payload.coupon,
                    referral: payload.referral,
                    promotionId: appliedPromotionId,
                    affiliateReferralCode: appliedAffiliateReferralCode,
                }
            }], { session, ordered: true });

            // 6. Create Order Items
            const createdOrderItems = await OrderItem.create(
                orderItemsPayloads.map((item) => ({ ...item, orderId: order._id })),
                { session, ordered: true }
            );

            // 6b. Create pending services immediately so clients/admin can see ordered services before payment.
            for (const orderItem of createdOrderItems as any[]) {
                const svcSeq = await getNextSequence('service');
                const billingCycle = normalizeBillingCycle(orderItem.billingCycle);
                const cfg = orderItem.configSnapshot || {};
                const serviceMeta: Record<string, string> = {};
                if (orderItem.productId) {
                    serviceMeta.adminPackageProductId = orderItem.productId.toString();
                }
                if (orderItem.nameSnapshot) {
                    serviceMeta.adminPackageName = String(orderItem.nameSnapshot).trim();
                }
                if (cfg.freeDomain) serviceMeta.freeDomain = String(cfg.freeDomain);
                const itemType = String(orderItem.type || '').toUpperCase();
                if (itemType === 'HOSTING') {
                    if (cfg.serverLocation) {
                        const loc = String(cfg.serverLocation).trim();
                        serviceMeta.orderedServerLocation = loc;
                    }
                    if (cfg.serverGroup) {
                        serviceMeta.orderedServerGroup = String(cfg.serverGroup).trim();
                    }
                    if (cfg.whmPackageName) {
                        serviceMeta.orderedWhmPackage = String(cfg.whmPackageName).trim();
                    }
                }

                await serviceRepository.create({
                    serviceNumber: formatSequenceId('SVC', svcSeq),
                    clientId: clientId as any,
                    userId: userId as any,
                    orderId: order._id as any,
                    orderItemId: orderItem._id as any,
                    invoiceId: undefined,
                    type: (typeof orderItem.type === 'string' ? orderItem.type.toUpperCase() : orderItem.type) as any,
                    status: ServiceStatus.PENDING,
                    billingCycle,
                    currency,
                    priceSnapshot: {
                        setup: Number(orderItem?.pricingSnapshot?.setup || 0),
                        recurring: Number(orderItem?.pricingSnapshot?.recurring || orderItem?.pricingSnapshot?.total || 0),
                        discount: Number(orderItem?.pricingSnapshot?.discount || 0),
                        tax: Number(orderItem?.pricingSnapshot?.tax || 0),
                        total: Number(orderItem?.pricingSnapshot?.total || 0),
                        currency,
                    },
                    autoRenew: billingCycle !== 'one-time',
                    nextDueDate: computeInitialNextDueDate(new Date(), billingCycle),
                    meta: Object.keys(serviceMeta).length > 0 ? serviceMeta : undefined,
                } as any);
            }

            const skipInvoice = isAdminContext && payload.generateInvoice === false;
            let invoice: any = null;

            if (!skipInvoice) {
                // 7. Create Invoice
                const clientDoc = await Client.findById(clientId).session(session);
                invoiceItemsPayloads.forEach(item => item.meta.orderId = order._id); // tag logic

                const billingSettings = await getBillingSettings();
                const invoiceDueDays = billingSettings.invoiceDueDays ?? 7;

                invoice = await invoiceService.createInvoice(
                    {
                        clientId,
                        orderId: order._id as any,
                        currency,
                        dueDate: new Date(Date.now() + invoiceDueDays * 24 * 60 * 60 * 1000),
                        billedTo: {
                            customerName: `${clientDoc?.firstName || 'Customer'} ${clientDoc?.lastName || ''}`.trim(),
                            address: clientDoc?.address?.street || 'Address',
                            country: clientDoc?.address?.country || 'Country'
                        },
                        items: invoiceItemsPayloads,
                        discount: discountTotal,
                        paymentMethod: payload.paymentMethod
                    },
                    {
                        session,
                        sendEmail: false,
                    }
                );

                // Notify user about new invoice
                await notificationService.create({
                    userId,
                    clientId,
                    category: 'billing',
                    title: `New invoice ${invoice.invoiceNumber} created`,
                    message: `An invoice has been created for your order #${order.orderId}.`,
                    linkPath: `/invoices/${invoice._id.toString()}`,
                    linkLabel: 'View invoice',
                    meta: {
                        invoiceId: invoice._id.toString(),
                        orderId: order._id.toString(),
                    },
                });

                // Update order with invoiceId
                order.invoiceId = invoice._id as any;
                await order.save({ session });
                await Service.updateMany(
                    { orderId: order._id },
                    { $set: { invoiceId: invoice._id } },
                    { session }
                );
            }

            // Record promotion usage for analytics (inside transaction) - even when invoice is skipped
            if (appliedPromotionId && discountTotal > 0) {
                await promotionService.recordUsage(
                    appliedPromotionId,
                    clientId.toString(),
                    order._id.toString(),
                    discountTotal,
                    session
                );
            }

            await session.commitTransaction();
            committed = true;

            // Nothing to pay (free product, full discount): go straight to the setup.
            if (invoice && invoice.balanceDue <= 0) {
                invoice = await settlementService.settleZeroInvoice(invoice._id.toString());
            }

            const { auditLogSafe } = await import('../activity-log/activity-log.service');
            auditLogSafe({
                message: `Order ${order.orderNumber} created`,
                type: 'order_created',
                category: 'order',
                actorType: currentUserId ? 'user' : 'system',
                actorId: currentUserId,
                targetType: 'order',
                targetId: order._id.toString(),
                source: 'manual',
                clientId: clientId.toString(),
                orderId: order._id.toString(),
                ...(invoice && { invoiceId: invoice._id.toString() }),
            });
            adminAlertService.notify({
                permission: 'notifications:order_alerts',
                category: 'order',
                severity: 'medium',
                source: isAdminContext ? 'manual' : 'system',
                title: `New order ${order.orderNumber}`,
                message: `A new order was created for ${currency} ${order.total}.`,
                linkPath: `/admin/orders/${order._id.toString()}`,
                linkLabel: 'View order',
                clientId: clientId.toString(),
                orderId: order._id.toString(),
                invoiceId: invoice?._id?.toString?.(),
                meta: {
                    orderNumber: order.orderNumber,
                    currency,
                    total: order.total,
                    itemCount: orderItemsPayloads.length,
                },
            }).catch((error: any) => {
                logger.warn('[Order] Admin order alert failed:', error?.message || error);
            });

            const trackedReferralCode = typeof payload.referral === 'string' && payload.referral.trim()
                ? payload.referral
                : appliedAffiliateReferralCode;
            const referralSource = appliedAffiliateReferralCode && (!payload.referral || normalizeCodeSafe(payload.referral) === appliedAffiliateReferralCode)
                ? AffiliateReferralSource.COUPON
                : AffiliateReferralSource.CODE;
            if (trackedReferralCode && invoice) {
                affiliateService.trackReferralAttribution({
                    buyerClientId: clientId.toString(),
                    orderId: order._id.toString(),
                    invoiceId: invoice._id.toString(),
                    referralCode: trackedReferralCode,
                    source: referralSource,
                }).catch((error: any) => {
                    logger.warn('[Affiliate] Failed to track order referral attribution:', error?.message || error);
                });
            }

            const clientForEmail = await Client.findById(clientId)
                .select('contactEmail firstName lastName')
                .populate('user', 'email')
                .lean();
            const clientEmail = (clientForEmail as any)?.contactEmail || (clientForEmail as any)?.user?.email || '';
            const customerName = clientForEmail
                ? `${(clientForEmail as any).firstName || ''} ${(clientForEmail as any).lastName || ''}`.trim() || 'Customer'
                : 'Customer';
            const baseUrl = config.frontendUrl;

            const shouldSendEmail = payload.sendEmail !== false && Boolean(clientEmail);
            if (!clientEmail) {
                logger.warn(`[Order] No email for client ${clientId}; skipping order confirmation and invoice emails for order ${order.orderNumber}`);
            } else if (payload.sendEmail === false) {
                logger.info(`[Order] sendEmail=false; skipping order confirmation and invoice emails for order ${order.orderNumber}`);
            }

            if (shouldSendEmail) {
                try {
                    const orderConfirmResult = await emailService.sendTemplatedEmail({
                        to: clientEmail,
                        templateKey: 'order.confirmation',
                        props: {
                            customerName,
                            orderNumber: order.orderNumber,
                            orderDate: new Date().toLocaleDateString(),
                            items: orderItemsPayloads.map((p: any) => ({
                                name: p.nameSnapshot,
                                type: p.type || 'Service',
                                billingCycle: normalizeBillingCycle(p.billingCycle),
                                quantity: p.qty || 1,
                                price: String(p.pricingSnapshot?.total ?? 0),
                            })),
                            subtotal: String(invoice?.subTotal ?? order.subtotal ?? 0),
                            tax: '0',
                            total: String(invoice?.total ?? order.total ?? 0),
                            currency: currency,
                            paymentStatus: 'Pending Payment',
                            clientAreaUrl: `${baseUrl}/client`,
                            supportUrl: `${baseUrl}/support`,
                        },
                        attachments: invoice ? await buildInvoicePdfAttachment(invoice) : undefined,
                    });
                    if (!orderConfirmResult.success) {
                        logger.warn(`[Order] Order confirmation email failed for ${clientEmail}: ${orderConfirmResult.error}`);
                    }
                } catch (e: any) {
                    logger.warn('[Order] Order confirmation email error:', e?.message || e);
                }
                if (invoice) {
                    try {
                        const invoiceCreatedResult = await sendInvoiceCreatedEmail(invoice, {
                            source: isAdminContext ? 'manual' : 'system',
                            orderId: order._id.toString(),
                        });
                        if (!invoiceCreatedResult.success) {
                            logger.warn(`[Order] Invoice created email failed for ${clientEmail}: ${invoiceCreatedResult.error}`);
                        }
                    } catch (e: any) {
                        logger.warn('[Order] Invoice created email error:', e?.message || e);
                    }
                }
            }

            return {
                id: order._id,
                orderId: order.orderId,
                orderNumber: order.orderNumber,
                ...(invoice && { invoiceId: invoice._id }),
            };

        } catch (error) {
            if (!committed) await session.abortTransaction();
            throw error;
        } finally {
            session.endSession();
        }
    }

    async finalizeOrderIfProvisioned(orderId: string) {
        const order = await Order.findById(orderId);
        if (!order) return;

        if (order.status !== OrderStatus.PROCESSING) return;
        const services = await Service.find({ orderId: order._id }).select('status').lean();
        const waiting = services.some((service) =>
            [ServiceStatus.PENDING, ServiceStatus.PROVISIONING, ServiceStatus.FAILED].includes(service.status)
        );
        if (services.length === 0 || waiting) return;
        order.status = OrderStatus.ACTIVE;
        await order.save();
    }

    async getOrders(filter: any, options: { page?: number; limit?: number } = {}) {
        const query: any = {};
        const page = Math.max(Number(options.page) || 1, 1);
        const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100);
        const skip = (page - 1) * limit;

        if (filter.clientId) query.clientId = filter.clientId;
        if (filter.userId) query.userId = filter.userId;

        // Exclude soft-deleted orders
        query.$and = query.$and || [];
        query.$and.push({
            $or: [{ 'meta.deleted': { $ne: true } }, { 'meta.deleted': { $exists: false } }],
        });

        if (filter.status) {
            const normalizedStatus = String(filter.status).trim().toLowerCase();
            if (normalizedStatus === 'active') query.status = OrderStatus.ACTIVE;
            else if (normalizedStatus === 'cancelled') query.status = OrderStatus.CANCELLED;
            else if (normalizedStatus === 'fraud') query.status = OrderStatus.FRAUD;
            else if (normalizedStatus === 'pending') {
                query.status = {
                    $in: [
                        OrderStatus.DRAFT,
                        OrderStatus.PENDING_PAYMENT,
                        OrderStatus.PROCESSING,
                        OrderStatus.ON_HOLD,
                    ],
                };
            }
        }

        if (filter.paymentStatus) {
            const normalizedPaymentStatus = String(filter.paymentStatus).trim().toUpperCase();
            const matchingInvoices = await Invoice.find({ status: normalizedPaymentStatus }).select('_id').lean();
            if (matchingInvoices.length === 0) {
                return { results: [], page, limit, totalPages: 0, totalResults: 0 };
            }
            query.invoiceId = { $in: matchingInvoices.map((invoice: any) => invoice._id) };
        }

        if (filter.search && String(filter.search).trim()) {
            const rawSearch = String(filter.search).trim();
            const escapedSearch = escapeRegex(rawSearch);
            const searchRegex = new RegExp(escapedSearch, 'i');
            const orConditions: any[] = [
                { orderId: searchRegex },
                { orderNumber: searchRegex },
            ];

            if (mongoose.Types.ObjectId.isValid(rawSearch)) {
                const objectId = new mongoose.Types.ObjectId(rawSearch);
                orConditions.push(
                    { _id: objectId },
                    { userId: objectId },
                    { clientId: objectId },
                    { invoiceId: objectId }
                );
            }

            const matchingClients = await Client.find({
                $or: [
                    { firstName: searchRegex },
                    { lastName: searchRegex },
                    { companyName: searchRegex },
                    { contactEmail: searchRegex },
                    { phoneNumber: searchRegex },
                    {
                        $expr: {
                            $regexMatch: {
                                input: {
                                    $trim: {
                                        input: {
                                            $concat: [
                                                { $ifNull: ['$firstName', ''] },
                                                ' ',
                                                { $ifNull: ['$lastName', ''] },
                                            ],
                                        },
                                    },
                                },
                                regex: escapedSearch,
                                options: 'i',
                            },
                        },
                    },
                ],
            })
                .select('_id')
                .lean();

            if (matchingClients.length > 0) {
                orConditions.push({ clientId: { $in: matchingClients.map((client: any) => client._id) } });
            }

            const matchingInvoices = await Invoice.find({ invoiceNumber: searchRegex }).select('_id').lean();
            if (matchingInvoices.length > 0) {
                orConditions.push({ invoiceId: { $in: matchingInvoices.map((invoice: any) => invoice._id) } });
            }

            query.$or = orConditions;
        }

        const [orders, totalResults]: [any[], number] = await Promise.all([
            Order.find(query)
                .populate('clientId', 'firstName lastName contactEmail')
                .populate('invoiceId', 'paymentMethod total status')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Order.countDocuments(query),
        ]);

        const results = orders.map((order) => ({
            _id: order._id,
            orderId: order.orderId,
            orderNumber: order.orderNumber,
            clientId: order.clientId?._id || order.clientId,
            client: {
                name: order.clientId ? `${order.clientId.firstName} ${order.clientId.lastName}`.trim() : 'N/A',
                email: order.clientId?.contactEmail || 'N/A',
            },
            date: order.createdAt,
            invoice: {
                paymentMethod: order.invoiceId?.paymentMethod || 'N/A',
                total: order.invoiceId?.total || 0,
            },
            paymentStatus: order.invoiceId?.status || 'N/A',
            currency: order.currency || DEFAULT_CURRENCY,
            status: order.status,
        }));

        return {
            results,
            page,
            limit,
            totalPages: Math.ceil(totalResults / limit),
            totalResults,
        };
    }

    // -------------------------
    // ✅ NEW METHODS
    // -------------------------

    private ensureObjectId(id: string, label = 'ID') {
        if (!mongoose.Types.ObjectId.isValid(id)) {
            const err = new Error(`Invalid ${label}`);
            (err as any).statusCode = 400;
            throw err;
        }
        return new mongoose.Types.ObjectId(id);
    }

    // minimal order fetch for ownership checks
    async getOrderBasic(orderId: string) {
        const _id = this.ensureObjectId(orderId, 'Order ID');
        return Order.findById(_id).select('_id userId clientId').lean();
    }

    // ✅ order items only
    async getOrderItemsByOrderId(orderId: string) {
        const _id = this.ensureObjectId(orderId, 'Order ID');
        return OrderItem.find({ orderId: _id }).sort({ createdAt: 1 }).lean();
    }

    // ✅ fetch full order details
    async getOrder(orderId: string) {
        return this.getOrderWithItems(orderId);
    }

    /** Update order status. Admin/staff only. Cancelling also closes the invoice and the services that are not set up yet. */
    async updateOrderStatus(orderId: string, status: OrderStatus, actorUserId?: string) {
        const _id = this.ensureObjectId(orderId, 'Order ID');
        if (!Object.values(OrderStatus).includes(status)) throw new Error('Invalid order status');
        const order = await Order.findById(_id);
        if (!order) throw new Error('Order not found');

        const ended = [OrderStatus.CANCELLED, OrderStatus.FRAUD];
        const wasEnded = ended.includes(order.status);
        order.status = status;
        await order.save();
        if (ended.includes(status)) await this.closeCancelledOrder(order, actorUserId);
        else if (wasEnded) await this.reopenCancelledOrder(order, actorUserId);
        return this.getOrderWithItems(orderId);
    }

    private async closeCancelledOrder(order: any, actorUserId?: string): Promise<void> {
        const pending = [ServiceStatus.PENDING, ServiceStatus.PROVISIONING, ServiceStatus.FAILED];
        const services = await Service.find({ orderId: order._id }).lean();
        for (const service of services.filter((entry) => pending.includes(entry.status))) {
            const cancelled = await Service.updateOne(
                { _id: service._id, status: { $in: pending } },
                { $set: { status: ServiceStatus.CANCELLED, cancelledAt: new Date(), 'meta.cancelledWithOrder': true } }
            );
            if (cancelled.modifiedCount > 0) await releaseStock(service.orderItemId);
        }
        await ProvisioningJob.updateMany(
            { orderId: order._id, status: ProvisioningJobStatus.QUEUED },
            { $set: { status: ProvisioningJobStatus.CANCELLED, lastError: 'Order cancelled' } }
        );

        const invoice = order.invoiceId ? await Invoice.findById(order.invoiceId).select('status invoiceNumber').lean() : null;
        if (invoice && [InvoiceStatus.UNPAID, InvoiceStatus.OVERDUE].includes(invoice.status)) {
            await settlementService.cancelInvoice(order.invoiceId.toString(), actorUserId);
        }

        // Switching off a running service or giving money back is a decision for staff.
        const running = services.filter((entry) => [ServiceStatus.ACTIVE, ServiceStatus.SUSPENDED].includes(entry.status));
        const open = [
            running.length > 0 && `${running.length} service(s) are still running: ${running.map((entry) => entry.serviceNumber || entry._id).join(', ')}`,
            invoice?.status === InvoiceStatus.PAID && `invoice ${invoice.invoiceNumber} is paid`,
        ].filter(Boolean);
        if (open.length === 0) return;
        const message = `Order ${order.orderNumber} was cancelled, but ${open.join(' and ')}. Please check what to do.`;
        adminAlertService.notify({
            permission: 'notifications:order_alerts',
            category: 'order',
            severity: 'medium',
            source: 'manual',
            title: `Cancelled order ${order.orderNumber} needs a check`,
            message,
            linkPath: `/admin/orders/${order._id}`,
            linkLabel: 'View order',
            clientId: order.clientId?.toString(),
            orderId: order._id.toString(),
        }).catch((error: any) => logger.warn(`[Order] Alert failed: ${error?.message || error}`));
    }

    private async reopenCancelledOrder(order: any, actorUserId?: string): Promise<void> {
        const services = await Service.find({ orderId: order._id, status: ServiceStatus.CANCELLED, 'meta.cancelledWithOrder': true }).lean();
        for (const service of services) {
            await Service.updateOne(
                { _id: service._id },
                { $set: { status: ServiceStatus.PENDING }, $unset: { cancelledAt: 1, 'meta.cancelledWithOrder': 1 } }
            );
            await releaseStock(service.orderItemId, -1);
        }
        const invoice = order.invoiceId ? await Invoice.findById(order.invoiceId).select('status').lean() : null;
        if (services.length > 0 && invoice?.status === InvoiceStatus.CANCELLED) {
            await settlementService.reopenInvoice(order.invoiceId.toString(), { actorUserId });
        }
    }

    private async bulkUpdateOrderStatus(orderIds: string[], status: OrderStatus, actorUserId?: string) {
        const ids = orderIds.map((id) => this.ensureObjectId(id, 'Order ID').toString());
        let updated = 0;
        for (const id of ids) {
            const order = await Order.findById(id).select('status').lean();
            if (!order || order.status === status) continue;
            await this.updateOrderStatus(id, status, actorUserId);
            updated += 1;
        }
        return { updated, total: ids.length };
    }

    /** Bulk cancel orders, with their open invoices and pending services. */
    async bulkCancelOrders(orderIds: string[], actorUserId?: string) {
        return this.bulkUpdateOrderStatus(orderIds, OrderStatus.CANCELLED, actorUserId);
    }

    /** Bulk accept orders (set status to ACTIVE). */
    async bulkAcceptOrders(orderIds: string[], actorUserId?: string) {
        return this.bulkUpdateOrderStatus(orderIds, OrderStatus.ACTIVE, actorUserId);
    }

    /** Bulk delete orders: cancel them and hide them from the lists. */
    async bulkDeleteOrders(orderIds: string[], actorUserId?: string) {
        await this.bulkUpdateOrderStatus(orderIds, OrderStatus.CANCELLED, actorUserId);
        const result = await Order.updateMany(
            { _id: { $in: orderIds } },
            { $set: { 'meta.deleted': true, 'meta.deletedAt': new Date() } }
        );
        return { deleted: result.modifiedCount, total: orderIds.length };
    }

    /** Bulk send message (email) to clients of selected orders. One email per unique client. */
    async bulkSendMessage(
        orderIds: string[],
        subject: string,
        message: string,
        _actorUserId: string
    ): Promise<{ sent: number; failed: number; total: number }> {
        const ids = orderIds.map((id) => this.ensureObjectId(id, 'Order ID'));
        const orders = await Order.find({ _id: { $in: ids } }).select('clientId').lean();
        const clientIds = [...new Set(orders.map((o: any) => o.clientId?.toString()).filter(Boolean))];
        const clientObjectIds = clientIds.map((id) => new mongoose.Types.ObjectId(id));
        const clients = await Client.find({ _id: { $in: clientObjectIds } })
            .populate('user', 'email')
            .lean();

        let sent = 0;
        let failed = 0;
        const senderLabel = 'Support Team';

        for (const client of clients) {
            const c = client as any;
            const email = c.contactEmail || c.user?.email;
            if (!email) {
                failed++;
                continue;
            }
            const clientName = [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Client';
            const html = buildCustomEmailHtml({ clientName, message: message || '', senderLabel });
            const result = await emailService.sendEmail({
                to: email,
                subject: subject || 'Message from Support',
                text: message,
                html,
            });
            if (result.success) sent++;
            else failed++;
        }

        return { sent, failed, total: clients.length };
    }

    // ✅ order + items (single query using $lookup)
    async getOrderWithItems(orderId: string) {
        const _id = this.ensureObjectId(orderId, 'Order ID');

        const result = await Order.aggregate([
            { $match: { _id } },

            // join order items
            {
                $lookup: {
                    from: 'orderitems', // collection name (mongoose pluralizes)
                    localField: '_id',
                    foreignField: 'orderId',
                    as: 'items',
                },
            },

            // optional: sort items inside result
            {
                $addFields: {
                    items: {
                        $sortArray: { input: '$items', sortBy: { createdAt: 1 } },
                    },
                },
            },

            // optional: populate user/client basic data (if needed)
            {
                $lookup: {
                    from: 'users',
                    localField: 'userId',
                    foreignField: '_id',
                    as: 'user',
                },
            },
            { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },

            {
                $lookup: {
                    from: 'clients',
                    localField: 'clientId',
                    foreignField: '_id',
                    as: 'client',
                },
            },
            { $unwind: { path: '$client', preserveNullAndEmptyArrays: true } },

            {
                $lookup: {
                    from: 'invoices',
                    localField: 'invoiceId',
                    foreignField: '_id',
                    as: 'invoice',
                },
            },
            { $unwind: { path: '$invoice', preserveNullAndEmptyArrays: true } },

            // Include all necessary data for details view while keeping it structured
            {
                $project: {
                    _id: 1,
                    orderId: 1,
                    orderNumber: 1,
                    status: 1,
                    currency: 1,
                    subtotal: 1,
                    discountTotal: 1,
                    taxTotal: 1,
                    total: 1,
                    date: '$createdAt',
                    userId: 1,
                    meta: 1,
                    client: {
                        _id: '$client._id',
                        firstName: '$client.firstName',
                        lastName: '$client.lastName',
                        name: { $concat: ['$client.firstName', ' ', '$client.lastName'] },
                        email: '$client.contactEmail',
                        companyName: '$client.companyName',
                        phoneNumber: '$client.phoneNumber',
                        address: '$client.address',
                    },
                    invoice: {
                        _id: '$invoice._id',
                        invoiceNumber: '$invoice.invoiceNumber',
                        paymentMethod: '$invoice.paymentMethod',
                        total: '$invoice.total',
                        status: '$invoice.status',
                        dueDate: '$invoice.dueDate',
                    },
                    paymentStatus: '$invoice.status',
                    items: 1,
                },
            },
        ]);

        const orderData = result[0] || null;
        if (!orderData?.items?.length) return orderData;

        const orderItemIds = orderData.items.map((i: any) => i._id);
        const services = await Service.find({ orderItemId: { $in: orderItemIds } })
            .select('orderItemId status provisioning')
            .lean();
        const serviceByOrderItemId = new Map(services.map((s: any) => [s.orderItemId.toString(), s]));

        orderData.items = orderData.items.map((item: any) => {
            const sid = item._id?.toString();
            const service = sid ? serviceByOrderItemId.get(sid) : null;
            const { meta, ...rest } = item;
            const safeMeta = meta ? { ...meta } : {};
            delete safeMeta.password;
            return {
                ...rest,
                meta: Object.keys(safeMeta).length ? safeMeta : undefined,
                username: meta?.accountUsername ?? null,
                domain: item.configSnapshot?.primaryDomain ?? item.configSnapshot?.domain ?? item.domain ?? null,
                provisioningStatus: service?.status ?? null,
                provisioningError: service?.provisioning?.lastError ?? null,
                provisioningUpdatedAt: service?.updatedAt ?? null,
            };
        });

        return orderData;
    }

    /**
     * Create a single cPanel account for an order item (shared by runModuleCreate and provisioning worker).
     * Picks server by location + product server group, creates account via WHM, optionally updates order item meta.
     */
    async createHostingAccountForOrderItem(
        orderItem: any,
        _order: any,
        clientEmail: string,
        options: {
            serverId?: string;
            whmPackage?: string;
            username?: string;
            password?: string;
            primaryDomainOverride?: string;
            updateOrderItemMeta?: boolean;
            sendWelcomeEmail?: boolean;
            forceCreate?: boolean;
        } = {}
    ): Promise<CreateHostingAccountResult> {
        const {
            serverId: chosenServerId,
            whmPackage: chosenPackage,
            username: chosenUsername,
            password: chosenPassword,
            primaryDomainOverride,
            updateOrderItemMeta = true,
            forceCreate = false,
        } = options;

        const existingMeta = orderItem?.meta;
        if (!forceCreate && existingMeta?.accountUsername) {
            const primaryDomain = String(orderItem?.configSnapshot?.primaryDomain ?? orderItem?.configSnapshot?.domain ?? '').trim();
            const whmPackageName = existingMeta.whmPackage || '';
            return {
                serverId: existingMeta.serverId,
                accountUsername: existingMeta.accountUsername,
                primaryDomain: primaryDomain || 'unknown',
                whmPackageName,
                details: {
                    primaryDomain: primaryDomain || 'unknown',
                    serverId: existingMeta.serverId,
                    controlPanel: ControlPanelType.CPANEL,
                    packageId: orderItem?.productId?.toString() || '',
                    accountUsername: existingMeta.accountUsername,
                    accountRemoteId: existingMeta.accountUsername,
                    assignedIp: undefined,
                    nameservers: [],
                    resourceLimits: { diskMb: 10000, bandwidthMb: 100000, inodeLimit: 100000 },
                    sslEnabled: true,
                    dedicatedIp: false,
                },
                actuallyCreated: false,
            };
        }

        const config = orderItem?.configSnapshot || {};
        const primaryDomain = String(primaryDomainOverride || config.primaryDomain || config.domain || '').trim();
        if (!primaryDomain) {
            throw new Error('Primary domain is required for cPanel account creation');
        }
        const product = await Product.findById(orderItem?.productId).lean();
        const groups = firstServerGroups(
            config.serverGroups,
            config.serverGroup,
            (product as any)?.module?.serverGroups,
            (product as any)?.module?.serverGroup
        );
        const defaultPackageName = (product as any)?.module?.packageName || '';
        const whmPackageName = chosenPackage || defaultPackageName;

        let serverId = chosenServerId;
        if (!serverId) {
            serverId = await serverService.pickServer({ moduleType: 'cpanel', location: config.serverLocation, groups });
        }
        if (!serverId) {
            throw new Error('No server selected for hosting account');
        }

        // Hard safety check: even when server is manually/chosen provided, do not allow provisioning on full servers.
        const selectedServer = await Server.findById(serverId).select('name hostname maxAccounts').lean();
        if (!selectedServer) {
            throw new Error('Selected server not found');
        }
        const { count: selectedCount, error: selectedCountError } = await serverService.getAccountCount(serverId);
        if (selectedCountError) {
            throw new Error(
                `Could not verify account count for selected server ${selectedServer.name || selectedServer.hostname || serverId}: ${selectedCountError}`
            );
        }
        const selectedMax = Number((selectedServer as any).maxAccounts ?? 200);
        if (selectedCount >= selectedMax) {
            throw new Error(
                `Selected server is at capacity (${selectedCount}/${selectedMax}). Please choose a server with available capacity.`
            );
        }

        const whmResult = await serverService.getWhmClientOrError(serverId);
        if ('error' in whmResult) {
            throw new Error(whmResult.error);
        }
        const whmClient = whmResult.client;

        // Keep the name of the first attempt, so a retry recognises an account that was created after all.
        let username = chosenUsername || !existingMeta?.pendingUsername
            ? buildCpanelUsername(primaryDomain, chosenUsername)
            : existingMeta.pendingUsername;
        assertValidCpanelUsername(username);
        if (orderItem?._id) {
            await OrderItem.updateOne({ _id: orderItem._id }, { $set: { 'meta.pendingUsername': username } });
        }

        const password = chosenPassword || generateHostingAccountPassword();
        let passwordIsKnown = true;
        const email = clientEmail || `admin@${primaryDomain}`;
        try {
            await whmClient.createAccount({
                username,
                domain: primaryDomain,
                plan: whmPackageName || 'default',
                email,
                password,
            });
        } catch (createErr: any) {
            const msg = String(createErr?.message ?? createErr ?? '');
            const timedOut =
                msg.includes('timed out') ||
                msg.includes('AbortError') ||
                createErr?.name === 'AbortError';
            const maybeAlreadyThere =
                /already\s+exists|not\s+available|duplicate|account\s+already/i.test(msg) ||
                /\(\s*XID\s*[^\)]*\)\s*.+\bexists\b/i.test(msg);

            let reconciled: string | null = null;
            if (timedOut || maybeAlreadyThere) {
                reconciled = await findCpanelUsernameOnServerAfterCreateFailure(
                    whmClient,
                    primaryDomain,
                    username
                );
            }

            if (reconciled) {
                username = reconciled.slice(0, 16);
                // Our own earlier attempt created it, maybe with another password. Set the one we are going to send.
                // An account that staff named by hand may already be in use, so leave that one alone.
                if (chosenUsername) passwordIsKnown = false;
                else await whmClient.changePassword(username, password);
                logger.info(
                    `[Hosting] Reconciled cPanel account after WHM create error (${msg.slice(0, 120)}): domain=${primaryDomain} user=${username}`
                );
                try {
                    const { auditLogSafe } = await import('../activity-log/activity-log.service');
                    auditLogSafe({
                        message: `cPanel account reconciled after WHM API error for ${primaryDomain} (${username})`,
                        type: 'hosting_provisioned',
                        category: 'service',
                        actorType: 'system',
                        source: 'system',
                        meta: { serverId, primaryDomain, accountUsername: username, reconciledAfterWhmError: true },
                    });
                } catch {
                    /* optional */
                }
            } else {
                throw createErr;
            }
        }

        if (updateOrderItemMeta && orderItem?._id) {
            await OrderItem.findByIdAndUpdate(orderItem._id, {
                $set: {
                    meta: {
                        serverId,
                        accountUsername: username,
                        whmPackage: whmPackageName,
                        /* password intentionally omitted - never persist credentials */
                    },
                },
            });
        }

        const nameservers: string[] = [];
        let serverLocationForDetails: string | undefined;
        try {
            const serverDoc = await Server.findById(serverId).select('nameservers location').lean();
            const ns = (serverDoc as any)?.nameservers;
            if ((serverDoc as any)?.location) {
                serverLocationForDetails = String((serverDoc as any).location);
            }
            if (ns) {
                if (ns.ns1) nameservers.push(ns.ns1);
                if (ns.ns2) nameservers.push(ns.ns2);
                if (ns.ns3) nameservers.push(ns.ns3);
                if (ns.ns4) nameservers.push(ns.ns4);
                if (ns.ns5) nameservers.push(ns.ns5);
            }
        } catch (_) { /* optional */ }

        const details: Record<string, unknown> = {
            primaryDomain,
            serverId,
            serverLocation: serverLocationForDetails,
            controlPanel: ControlPanelType.CPANEL,
            packageId: orderItem?.productId?.toString() || '',
            accountUsername: username,
            accountRemoteId: username,
            assignedIp: undefined,
            nameservers,
            resourceLimits: { diskMb: 10000, bandwidthMb: 100000, inodeLimit: 100000 },
            sslEnabled: true,
            dedicatedIp: false,
        };

        return { serverId, accountUsername: username, primaryDomain, whmPackageName, details, actuallyCreated: true, password: passwordIsKnown ? password : undefined };
    }

    /**
     * Run module create for hosting items: pick server (by location + group, fill until full),
     * create cPanel account via WHM, optionally send welcome email.
     * Body: { items: [{ itemIndex, serverId?, whmPackage?, username?, password?, runModuleCreate, sendWelcomeEmail }] }
     */
    async runModuleCreate(orderId: string, body: { items: Array<{
        itemIndex: number;
        orderItemId?: string;
        serverId?: string;
        whmPackage?: string;
        username?: string;
        password?: string;
        registrar?: string;
        runModuleCreate?: boolean;
        sendWelcomeEmail?: boolean;
        allowUnpaidTrial?: boolean;
        trialDays?: number;
    }> }, _userId?: string) {
        ensureProvisioningProvidersRegistered();
        const order = await this.getOrderWithItems(orderId);
        if (!order) throw new Error('Order not found');

        const orderDoc = await Order.findById(orderId).select('invoiceId').lean();
        const invoiceId = (order as any).invoiceId ?? orderDoc?.invoiceId;
        const invoice = invoiceId
            ? await Invoice.findById(invoiceId).select('status balanceDue').lean()
            : null;
        const invoicePaid = Boolean(invoice && invoice.status === InvoiceStatus.PAID && (invoice.balanceDue ?? 0) <= 0);

        const items = await this.getOrderItemsByOrderId(orderId);
        let clientEmail = (order as any).client?.email || '';
        if (!clientEmail) {
            const orderDoc = await Order.findById(orderId).select('clientId').lean();
            const clientDoc = orderDoc?.clientId ? await Client.findById(orderDoc.clientId).select('contactEmail').lean() : null;
            clientEmail = clientDoc?.contactEmail || '';
        }
        const results: Array<{ itemIndex: number; success: boolean; orderItemId?: string; serverId?: string; accountUsername?: string; error?: string; created?: boolean }> = [];

        for (const spec of body.items || []) {
            const { itemIndex, orderItemId: specOrderItemId, serverId: chosenServerId, whmPackage: chosenPackage, username: chosenUsername, password: chosenPassword, registrar: chosenRegistrar, runModuleCreate, sendWelcomeEmail, allowUnpaidTrial, trialDays } = spec;
            const item = specOrderItemId
                ? items.find((i: any) => String(i._id) === String(specOrderItemId))
                : items[itemIndex];
            if (!item || ![ServiceType.HOSTING, ServiceType.DOMAIN].includes((item as any).type)) {
                results.push({ itemIndex, success: false, error: 'Item not found or not provisionable' });
                continue;
            }
            if (!runModuleCreate) {
                results.push({ itemIndex, success: true });
                continue;
            }
            const isHostingItem = (item as any).type === ServiceType.HOSTING;
            const isTrialProvision = !invoicePaid && isHostingItem && allowUnpaidTrial === true;
            if (!invoicePaid && !isTrialProvision) {
                results.push({
                    itemIndex,
                    orderItemId: String((item as any)._id || ''),
                    success: false,
                    error: isHostingItem
                        ? 'Invoice is unpaid. Enable trial provisioning to create hosting before payment.'
                        : 'Invoice must be fully paid before domain/module provisioning.',
                });
                continue;
            }

            try {
                if ((item as any).type === ServiceType.HOSTING) {
                    const created = await this.createHostingAccountForOrderItem(
                        item,
                        order,
                        clientEmail,
                        {
                            serverId: chosenServerId,
                            whmPackage: chosenPackage,
                            username: chosenUsername,
                            password: chosenPassword,
                            updateOrderItemMeta: true,
                            sendWelcomeEmail: !!sendWelcomeEmail,
                        }
                    );
                    let service = await serviceRepository.findByOrderItemId((item as any)._id.toString());
                    if (!service) {
                        const svcSeq = await getNextSequence('service');
                        const billingCycle = normalizeBillingCycle((item as any).billingCycle);
                        service = await serviceRepository.create({
                            serviceNumber: formatSequenceId('SVC', svcSeq),
                            clientId: (order as any).clientId,
                            userId: (order as any).userId,
                            orderId: (order as any)._id,
                            orderItemId: (item as any)._id,
                            invoiceId: invoiceId as any,
                            type: ServiceType.HOSTING,
                            status: ServiceStatus.PROVISIONING,
                            billingCycle,
                            currency: (order as any).currency || DEFAULT_CURRENCY,
                            priceSnapshot: {
                                setup: Number((item as any)?.pricingSnapshot?.setup || 0),
                                recurring: Number((item as any)?.pricingSnapshot?.recurring || (item as any)?.pricingSnapshot?.total || 0),
                                discount: Number((item as any)?.pricingSnapshot?.discount || 0),
                                tax: Number((item as any)?.pricingSnapshot?.tax || 0),
                                total: Number((item as any)?.pricingSnapshot?.total || 0),
                                currency: (order as any).currency || DEFAULT_CURRENCY,
                            },
                            autoRenew: true,
                            nextDueDate: computeInitialNextDueDate(new Date(), billingCycle),
                        } as any);
                    }
                    const persister = getDetailPersister(ServiceType.HOSTING);
                    if (persister && created.details && Object.keys(created.details).length > 0) {
                        await persister((service as any)._id, created.details);
                    }
                    const serverDoc = created.serverId
                        ? await Server.findById(created.serverId).select('location').lean()
                        : null;
                    const itemCfg = (item as any)?.configSnapshot || {};
                    const prevMeta = ((service as any).meta || {}) as Record<string, unknown>;
                    const nextMeta: Record<string, unknown> = {
                        ...prevMeta,
                        lastModuleUsername: created.accountUsername,
                        lastModuleServerId: created.serverId,
                        lastModuleServerGroup: String(itemCfg.serverGroup || '').trim() || undefined,
                        lastModuleServerLocation:
                            (serverDoc as any)?.location
                                ? String((serverDoc as any).location)
                                : String(itemCfg.serverLocation || '').trim() || undefined,
                        lastModuleWhmPackage: String(created.whmPackageName || '').trim() || undefined,
                        lastModuleUsedAt: new Date().toISOString(),
                    };
                    if (created.password) {
                        nextMeta.lastModulePasswordEncrypted = encrypt(created.password);
                        nextMeta.lastModulePasswordUpdatedAt = new Date().toISOString();
                    }
                    if (isTrialProvision) {
                        const safeTrialDays = Math.min(Math.max(Number(trialDays) || 7, 1), 60);
                        const trialEndsAt = new Date(Date.now() + safeTrialDays * 24 * 60 * 60 * 1000);
                        nextMeta.trialProvisioned = true;
                        nextMeta.provisionedWithoutPayment = true;
                        nextMeta.trialProvisionedAt = new Date().toISOString();
                        nextMeta.trialDays = safeTrialDays;
                        nextMeta.trialEndsAt = trialEndsAt.toISOString();
                    }
                    await serviceRepository.updateStatus((service as any)._id.toString(), ServiceStatus.ACTIVE, {
                        suspendedAt: null as any,
                        terminatedAt: null as any,
                        cancelledAt: null as any,
                        provisioning: {
                            provider: 'whm',
                            remoteId: created.accountUsername,
                            lastSyncedAt: new Date(),
                        } as any,
                        meta: nextMeta,
                    } as any);
                    if (sendWelcomeEmail) {
                        serviceNotificationService.sendTemplateForService({
                            serviceId: (service as any)._id.toString(),
                            templateKey: 'service.hosting_account_created',
                            source: 'manual',
                            password: created.password,
                        }).catch((error: any) => {
                            logger.warn(`[Order] Hosting module notification failed for service ${(service as any)._id}: ${error?.message || error}`);
                        });
                    }
                    const { auditLogSafe } = await import('../activity-log/activity-log.service');
                    auditLogSafe({
                        message: created.actuallyCreated !== false ? `Hosting module created for order ${orderId}: ${created.accountUsername}@${created.primaryDomain}` : `Hosting module linked for order ${orderId}`,
                        type: 'module_created',
                        category: 'service',
                        actorType: _userId ? 'user' : 'system',
                        actorId: _userId,
                        source: 'manual',
                        targetType: 'order',
                        targetId: orderId,
                        clientId: (order as any).clientId?.toString?.(),
                        orderId,
                        meta: { serverId: created.serverId, accountUsername: created.accountUsername, primaryDomain: created.primaryDomain, actuallyCreated: created.actuallyCreated } as Record<string, unknown>,
                    });
                    results.push({
                        itemIndex,
                        success: true,
                        orderItemId: String((item as any)._id || ''),
                        serverId: created.serverId,
                        accountUsername: created.accountUsername,
                        created: created.actuallyCreated !== false,
                    });
                    continue;
                }

                const clientDoc = await Client.findById((order as any).clientId).lean();
                const adjustedConfig = { ...(item as any).configSnapshot };
                if (chosenRegistrar && typeof chosenRegistrar === 'string') {
                    adjustedConfig.registrar = chosenRegistrar;
                    await OrderItem.findByIdAndUpdate((item as any)._id, { $set: { configSnapshot: adjustedConfig } });
                }
                const domainOrderItem = { ...(item as any), configSnapshot: adjustedConfig };

                let service = await serviceRepository.findByOrderItemId((item as any)._id.toString());
                if (!service) {
                    const svcSeq = await getNextSequence('service');
                    const billingCycle = normalizeBillingCycle((item as any).billingCycle);
                    service = await serviceRepository.create({
                        serviceNumber: formatSequenceId('SVC', svcSeq),
                        clientId: (order as any).clientId,
                        userId: (order as any).userId,
                        orderId: (order as any)._id,
                        orderItemId: (item as any)._id,
                        invoiceId: invoiceId as any,
                        type: ServiceType.DOMAIN,
                        status: ServiceStatus.PROVISIONING,
                        billingCycle,
                        currency: (order as any).currency || DEFAULT_CURRENCY,
                        priceSnapshot: {
                            setup: 0,
                            recurring: (item as any).pricingSnapshot?.recurring || (item as any).pricingSnapshot?.total || 0,
                            discount: 0,
                            tax: 0,
                            total: (item as any).pricingSnapshot?.total || 0,
                            currency: (order as any).currency || DEFAULT_CURRENCY,
                        },
                        autoRenew: true,
                        nextDueDate: computeInitialNextDueDate(new Date(), billingCycle),
                    } as any);
                }

                const provider = provisioningProviderRegistry.get(ServiceType.DOMAIN);
                if (!provider) throw new Error('Domain provisioning provider not available');
                const provisionResult = await provider.provision({
                    order,
                    orderItem: domainOrderItem,
                    client: clientDoc,
                    service,
                    reprovision: service.status === ServiceStatus.PROVISIONING || service.status === ServiceStatus.FAILED,
                });
                if (!provisionResult.success) {
                    throw new Error(provisionResult.error || 'Domain module action failed');
                }

                const persister = getDetailPersister(ServiceType.DOMAIN);
                if (persister && provisionResult.details && Object.keys(provisionResult.details).length > 0) {
                    await persister((service as any)._id, provisionResult.details);
                }
                await serviceRepository.updateStatus((service as any)._id.toString(), ServiceStatus.ACTIVE, {
                    suspendedAt: null as any,
                    terminatedAt: null as any,
                    provisioning: {
                        provider: provisionResult.providerName || adjustedConfig.registrar || 'registrar',
                        remoteId: provisionResult.remoteId ?? undefined,
                        lastSyncedAt: new Date(),
                    } as any,
                } as any);

                const { auditLogSafe } = await import('../activity-log/activity-log.service');
                auditLogSafe({
                    message: `Domain module ${domainOrderItem.actionType === 'TRANSFER' ? 'transfer' : 'registration'} completed for ${(domainOrderItem.configSnapshot?.domainName || 'domain')}`,
                    type: domainOrderItem.actionType === 'TRANSFER' ? 'domain_transferred' : 'domain_registered',
                    category: 'domain',
                    actorType: _userId ? 'user' : 'system',
                    actorId: _userId,
                    source: 'manual',
                    targetType: 'order',
                    targetId: orderId,
                    clientId: (order as any).clientId?.toString?.(),
                    orderId,
                    serviceId: (service as any)._id?.toString?.(),
                    meta: { registrar: chosenRegistrar || adjustedConfig.registrar } as Record<string, unknown>,
                });
                results.push({
                    itemIndex,
                    success: true,
                    created: true,
                });
            } catch (err: any) {
                results.push({
                    itemIndex,
                    success: false,
                    error: err?.message || 'Hosting account creation failed',
                });
            }
        }

        await this.finalizeOrderIfProvisioned(orderId);
        return { results };
    }
}

export const orderService = new OrderService();
