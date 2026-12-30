import mongoose from 'mongoose';
import ApiError from '../../utils/apiError';
import config from '../../config';
import { nextAttemptAfter } from '../../utils/backoff';
import logger from '../../utils/logger';
import { OPEN_INVOICE_STATUSES, PaymentSource, settlementService } from '../billing/settlement.service';
import Client from '../client/client.model';
import Invoice from '../invoice/invoice.model';
import { adminAlertService } from '../notification/admin-alert.service';
import Order from '../order/order.model';
import User from '../user/user.model';
import SslCommerzPayment from './gateways/sslcommerz';
import PaymentAttempt, { PaymentAttemptStatus } from './payment-attempt.model';
import { IPaymentGateway, IPaymentInitData } from './payment.interface';
import { parsePaidAmount } from './payment-validation.util';
import {
    assertSameTransaction,
    invoiceIdFromTransactionId,
    isGatewaySuccessStatus,
    pickGatewayTransaction,
    resolvePaidAmount,
} from './verified-payment.util';

/** How long a payment that was started may still be confirmed by the gateway. */
const ATTEMPT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const GATEWAY_LABELS: Record<string, string> = {
    sslcommerz: 'SSLCommerz (card, mobile banking, net banking)',
};

class PaymentService {
    private gateways: Map<string, IPaymentGateway> = new Map();
    private defaultGateway: string = 'sslcommerz';

    constructor() {
        const { storeId, storePassword, isLive } = config.payment.sslcommerz;

        if (config.env === 'production' && (!storeId || !storePassword)) {
            throw new Error('SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD are required in production');
        }

        const sslCommerz = new SslCommerzPayment(storeId, storePassword, isLive);
        this.gateways.set(sslCommerz.name, sslCommerz);
    }

    private getGateway(name?: string): IPaymentGateway {
        const gatewayName = name || this.defaultGateway;
        const gateway = this.gateways.get(gatewayName);

        if (!gateway) {
            throw new ApiError(400, `Payment gateway ${gatewayName} not configured`);
        }
        return gateway;
    }

    /** Gateways that are really connected. Payment screens show only these. */
    listGateways(): Array<{ id: string; name: string }> {
        return [...this.gateways.keys()].map((id) => ({ id, name: GATEWAY_LABELS[id] ?? id }));
    }

    async initPayment(data: IPaymentInitData, gatewayName?: string): Promise<any> {
        const gateway = this.getGateway(gatewayName);
        return gateway.init(data);
    }

    async validatePayment(data: any, gatewayName?: string): Promise<any> {
        const gateway = this.getGateway(gatewayName);
        return gateway.validate(data);
    }

    /**
     * Ask the gateway itself whether a payment succeeded. The callback body is only used to look
     * the payment up; its status, amount and invoice id are never trusted.
     */
    private async fetchVerifiedTransaction(callback: any, gateway: IPaymentGateway): Promise<Record<string, any> | null> {
        const valId = typeof callback?.val_id === 'string' ? callback.val_id.trim() : '';
        const tranId = typeof callback?.tran_id === 'string' ? callback.tran_id.trim() : '';
        if (!valId && !tranId) return null;

        try {
            if (valId) {
                const validated = pickGatewayTransaction(await gateway.validate({ val_id: valId }));
                if (isGatewaySuccessStatus(validated?.status) || !tranId || !gateway.queryByTransactionId) {
                    return validated;
                }
            }
            if (tranId && gateway.queryByTransactionId) {
                return pickGatewayTransaction(await gateway.queryByTransactionId(tranId));
            }
            return null;
        } catch (error: any) {
            // Do not log the error message: the request URL contains the store password.
            logger.error(`[Payment] Gateway verification request failed (${error?.code || error?.type || error?.name || 'unknown'})`);
            throw new ApiError(502, 'Could not verify the payment with the gateway');
        }
    }

    async payInvoice(invoiceId: string, gatewayName?: string, requesterClientId?: string): Promise<any> {
        const invoice = await Invoice.findById(invoiceId);
        if (!invoice) throw new ApiError(404, 'Invoice not found');

        if (requesterClientId && invoice.clientId?.toString() !== requesterClientId) {
            throw new ApiError(403, 'You do not have permission to pay this invoice');
        }
        if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) {
            throw new ApiError(400, `Invoice is already ${invoice.status.toLowerCase()}`);
        }
        if (invoice.balanceDue <= 0) throw new ApiError(400, 'Nothing to pay on this invoice');

        const client = await Client.findById(invoice.clientId);
        if (!client) throw new ApiError(404, 'Client not found');

        const user = await User.findById(client.user);

        const baseUrl = config.api.fullBaseUrl;

        // `tran_id` is required by SSL. We will use it to link back to the invoice.
        // Format: INV-{invoiceId}-{timestamp}
        const tran_id = `TRX_${invoice._id}_${Date.now()}`;

        const productDesc = invoice.items.length ? invoice.items.map(i => i.description).join(', ') : 'Web Hosting Services';

        const paymentData: IPaymentInitData = {
            total_amount: invoice.balanceDue,
            currency: invoice.currency,
            tran_id: tran_id,
            success_url: `${baseUrl}/payment/success`,
            fail_url: `${baseUrl}/payment/fail`,
            cancel_url: `${baseUrl}/payment/cancel`,
            ipn_url: `${baseUrl}/payment/ipn`,
            cus_name: invoice.billedTo.customerName || 'N/A',
            cus_email: user?.email || 'test@test.com',
            cus_add1: invoice.billedTo.address || 'N/A',
            cus_city: 'Dhaka', // Defaulting as needed, since we only have full address string
            cus_country: invoice.billedTo.country || 'Bangladesh',
            cus_phone: client.phoneNumber || '01711111111',
            shipping_method: 'NO',
            product_name: productDesc.length > 255 ? productDesc.substring(0, 250) + '...' : productDesc,
            product_category: 'Hosting',
            product_profile: 'general',
            value_a: invoice._id.toString(), // Store invoiceId in value_a to easily retrieve it in callback
        };

        const gateway = this.getGateway(gatewayName);
        await PaymentAttempt.create({
            gateway: gateway.name,
            tranId: tran_id,
            invoiceId: invoice._id,
            clientId: invoice.clientId,
            amount: invoice.balanceDue,
            currency: invoice.currency,
            nextCheckAt: nextAttemptAfter(3),
        });
        return gateway.init(paymentData);
    }

    async handlePaymentSuccess(
        validationData: any,
        gatewayName?: string,
        source: PaymentSource = 'webhook'
    ): Promise<any> {
        const gateway = this.getGateway(gatewayName);
        const result = await this.fetchVerifiedTransaction(validationData, gateway);

        if (result && isGatewaySuccessStatus(result.status)) {
            assertSameTransaction(result.tran_id, validationData?.tran_id);
            const transactionId = typeof result.tran_id === 'string' ? result.tran_id.trim() : '';
            if (!transactionId) {
                throw new ApiError(400, 'Gateway transaction ID is missing');
            }
            const invoiceId =
                invoiceIdFromTransactionId(transactionId) ||
                (typeof result.value_a === 'string' ? result.value_a.trim() : '');
            if (!mongoose.isValidObjectId(invoiceId)) {
                throw new ApiError(400, 'Invoice ID not found in transaction data');
            }

            const invoice = await Invoice.findById(invoiceId).select('currency').lean();
            if (!invoice) throw new ApiError(404, 'Invoice not found');

            const gatewayId = gatewayName || this.defaultGateway;
            const paid = resolvePaidAmount(result, invoice.currency);
            const { amount, currency } = parsePaidAmount(paid.amount, paid.currency);

            // From here on the money is real. Whatever state the invoice is in, it gets recorded.
            const settled = await settlementService.recordPayment({
                invoiceId,
                amount,
                currency,
                gateway: gatewayId,
                externalTransactionId: transactionId,
                gatewayPayload: result,
                source,
            });
            await PaymentAttempt.updateOne(
                { gateway: gatewayId, tranId: transactionId },
                { $set: { status: PaymentAttemptStatus.SUCCESS } }
            ).catch((error: any) => logger.warn(`[Payment] Could not close attempt ${transactionId}: ${error?.message || error}`));

            return {
                message: settled.outcome === 'duplicate' ? 'Already processed' : 'Payment successful',
                outcome: settled.outcome,
                creditedToWallet: settled.creditedToWallet,
                invoiceId,
                tran_id: transactionId,
            };
        } else {
            const invoiceId = result?.value_a || validationData?.value_a;
            const { auditLogSafe } = await import('../activity-log/activity-log.service');
            let clientId: string | undefined;
            if (invoiceId) {
                try {
                    const inv = await Invoice.findById(invoiceId).select('clientId invoiceNumber').lean();
                    if (inv) clientId = (inv.clientId as any)?.toString?.();
                } catch {
                    // ignore
                }
            }
            auditLogSafe({
                message: `Payment failed or invalid for invoice ${invoiceId || 'unknown'}`,
                type: 'payment_failed',
                category: 'payment',
                actorType: 'system',
                source: 'webhook',
                status: 'failure',
                severity: 'medium',
                clientId,
                invoiceId: invoiceId ? String(invoiceId) : undefined,
                meta: { gateway: gatewayName || this.defaultGateway, validationStatus: result?.status } as Record<string, unknown>,
            });
            adminAlertService.notify({
                permission: 'notifications:payment_alerts',
                category: 'payment',
                severity: 'high',
                source: 'webhook',
                title: 'Payment failed or invalid',
                message: `Payment validation failed for invoice ${invoiceId || 'unknown'} via ${gatewayName || this.defaultGateway}.`,
                linkPath: invoiceId ? `/admin/billing/invoices/${invoiceId}` : '/admin/billing/transactions',
                linkLabel: invoiceId ? 'View invoice' : 'View transactions',
                clientId,
                invoiceId: invoiceId ? String(invoiceId) : undefined,
                email: {
                    subject: `[Payment Alert] Payment failed for invoice ${invoiceId || 'unknown'}`,
                    html: `<p><strong>Payment failed or invalid</strong></p><p>Invoice: ${invoiceId || 'unknown'}</p><p>Gateway: ${gatewayName || this.defaultGateway}</p><p>Status: ${result?.status || 'unknown'}</p>`,
                    text: `Payment failed or invalid. Invoice: ${invoiceId || 'unknown'}. Gateway: ${gatewayName || this.defaultGateway}. Status: ${result?.status || 'unknown'}.`,
                },
                meta: { gateway: gatewayName || this.defaultGateway, validationStatus: result?.status },
            }).catch((alertErr: any) => {
                logger.warn('[Payment] Admin payment failure alert failed:', alertErr?.message || alertErr);
            });
            throw new ApiError(400, 'Payment validation failed');
        }
    }

    /** Mark an order as paid without a gateway, for testing. Uses the same path as a real payment. */
    async processMockPayment(orderId: string): Promise<any> {
        if (config.env === 'production') {
            throw new ApiError(403, 'Mock payments are disabled in production');
        }
        const order = await Order.findById(orderId).select('invoiceId').lean();
        if (!order) throw new ApiError(404, 'Order not found');
        const invoice = order.invoiceId ? await Invoice.findById(order.invoiceId).lean() : null;
        if (!invoice) throw new ApiError(400, 'Order has no invoice');
        if (!OPEN_INVOICE_STATUSES.includes(invoice.status)) return { message: `Invoice is ${invoice.status}`, orderId };

        if (invoice.balanceDue <= 0) await settlementService.settleZeroInvoice(invoice._id.toString());
        else {
            await settlementService.recordPayment({
                invoiceId: invoice._id.toString(),
                amount: invoice.balanceDue,
                currency: invoice.currency,
                gateway: 'mock',
                externalTransactionId: `MOCK_TRX_${Date.now()}`,
                source: 'system',
            });
        }
        return { message: 'Payment processed successfully', orderId };
    }

    /**
     * Ask the gateway about payments that were started but never reported back, for example because
     * the callback was lost or our server was down.
     */
    async checkOpenAttempts(now: Date = new Date()): Promise<{ checked: number; recovered: number; expired: number }> {
        const result = { checked: 0, recovered: 0, expired: 0 };
        const attempts = await PaymentAttempt.find({ status: PaymentAttemptStatus.OPEN, nextCheckAt: { $lte: now } })
            .sort({ nextCheckAt: 1 })
            .limit(50);
        for (const attempt of attempts) {
            result.checked += 1;
            try {
                const gateway = this.getGateway(attempt.gateway);
                const transaction = await this.fetchVerifiedTransaction({ tran_id: attempt.tranId }, gateway);
                if (transaction && isGatewaySuccessStatus(transaction.status)) {
                    await this.handlePaymentSuccess({ tran_id: attempt.tranId }, attempt.gateway, 'cron');
                    result.recovered += 1;
                    continue;
                }
            } catch (error: any) {
                logger.warn(`[Payment] Check of ${attempt.tranId} failed: ${error?.message || error}`);
            }
            attempt.checks += 1;
            if (now.getTime() - attempt.createdAt.getTime() > ATTEMPT_WINDOW_MS) {
                attempt.status = PaymentAttemptStatus.EXPIRED;
                result.expired += 1;
            } else {
                attempt.nextCheckAt = nextAttemptAfter(attempt.checks + 2, now); // 15 min, 1 h, 3 h, 6 h, ...
            }
            await attempt.save();
        }
        return result;
    }
}

export default new PaymentService();
