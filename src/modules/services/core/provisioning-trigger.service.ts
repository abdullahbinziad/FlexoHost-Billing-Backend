import mongoose from 'mongoose';
import Invoice from '../../invoice/invoice.model';
import { InvoiceStatus } from '../../invoice/invoice.interface';
import Order from '../../order/order.model';
import { OrderStatus } from '../../order/order.interface';
import { provisioningJobRepository, serviceRepository } from '../repositories';
import { ProvisioningJobStatus, ServiceStatus, ServiceType } from '../types/enums';
import OrderItem from '../../order/order-item.model';
import Product from '../../product/product.model';
import { getVpsModule, normalizeModuleType } from '../../server/modules/registry';
import provisioningWorker from '../jobs/provisioning.worker';
import logger from '../../../utils/logger';
import { adminAlertService } from '../../notification/admin-alert.service';

/** Paid item without an automatic provider (SSL, a product with module "none", ...): keep it pending and tell staff. */
async function flagForManualSetup(orderItemId: string, serviceType: string, order: any, invoice: any): Promise<void> {
    const service: any = await serviceRepository.findByOrderItemId(orderItemId);
    if (!service || service.status !== ServiceStatus.PENDING || service.meta?.awaitingManualSetup) return;

    const serviceId = service._id.toString();
    await serviceRepository.updateStatus(serviceId, ServiceStatus.PENDING, {
        meta: { ...(service.meta || {}), awaitingManualSetup: true },
    } as any);
    const message = `${serviceType} service ${service.serviceNumber} (order ${order.orderNumber}) is paid and needs manual setup.`;
    adminAlertService.notify({
        permission: 'notifications:service_alerts',
        category: 'service',
        severity: 'high',
        source: 'system',
        title: `${serviceType} needs manual setup`,
        message,
        linkPath: `/admin/orders/${order._id.toString()}`,
        linkLabel: 'View order',
        clientId: invoice.clientId?.toString?.(),
        serviceId,
        orderId: order._id.toString(),
        invoiceId: invoice._id.toString(),
        email: { subject: `[Action needed] ${serviceType} needs manual setup`, html: `<p>${message}</p>`, text: message },
    }).catch((error: any) => {
        logger.warn('[Provisioning] Manual setup alert failed:', error?.message || error);
    });
}

/** Server module of the ordered product. Items without a product or module are cPanel hosting. */
async function getProductModule(item: any): Promise<string> {
    const product: any = item.productId
        ? await Product.findById(item.productId).select('module.name').lean()
        : null;
    return normalizeModuleType(product?.module?.name);
}

/** Registering a domain twice costs money, so a failed registration waits for staff. The others can be repeated safely. */
const MAX_ATTEMPTS: Partial<Record<ServiceType, number>> = { [ServiceType.DOMAIN]: 1 };

/**
 * An invoice is fully paid: queue the setup of everything that was ordered. The provisioning
 * worker does the slow part and retries it. Safe to call more than once.
 */
export const handleInvoicePaid = async (invoiceId: string | mongoose.Types.ObjectId) => {
    let createdJobs = 0;
    let skippedJobs = 0;
    let manualSetups = 0;

    const invoice = await Invoice.findById(invoiceId).exec();
    if (!invoice) throw new Error(`Invoice not found: ${invoiceId}`);
    if (invoice.status !== InvoiceStatus.PAID || (invoice.balanceDue ?? 0) > 0 || !invoice.orderId) {
        return { createdJobs, skippedJobs, manualSetups };
    }

    const order = await Order.findById(invoice.orderId).exec();
    if (!order) throw new Error(`Order not found: ${invoice.orderId}`);
    if ([OrderStatus.CANCELLED, OrderStatus.FRAUD].includes(order.status)) {
        alertPaidCancelledOrder(order, invoice);
        return { createdJobs, skippedJobs, manualSetups };
    }

    for (const item of await OrderItem.find({ orderId: order._id }).exec()) {
        const orderItemId = item._id.toString();
        const serviceType = String((item as any).type).toUpperCase() as ServiceType;
        const module = await getProductModule(item);

        const automatic = serviceType === ServiceType.DOMAIN
            || (serviceType === ServiceType.HOSTING && module === 'cpanel')
            || (serviceType === ServiceType.VPS && Boolean(getVpsModule(module)));
        if (!automatic) {
            manualSetups++;
            await flagForManualSetup(orderItemId, serviceType, order, invoice);
            continue;
        }

        const existing = await serviceRepository.findByOrderItemId(orderItemId);
        if (existing && ![ServiceStatus.PENDING, ServiceStatus.PROVISIONING, ServiceStatus.FAILED].includes(existing.status)) {
            skippedJobs++; // already set up, for example a trial that is now paid
            continue;
        }

        const idempotencyKey = `${invoiceId}:${orderItemId}`;
        const job = await provisioningJobRepository.findByIdempotencyKey(idempotencyKey);
        if (job?.status === ProvisioningJobStatus.SUCCESS || job?.status === ProvisioningJobStatus.RUNNING) {
            skippedJobs++;
            continue;
        }
        if (job) {
            await provisioningJobRepository.forceRequeueNow(job._id.toString(), 0);
        } else {
            await provisioningJobRepository.create({
                clientId: invoice.clientId as any,
                orderId: order._id as any,
                orderItemId: orderItemId as any,
                invoiceId: invoice._id as any,
                serviceType,
                status: ProvisioningJobStatus.QUEUED,
                attempts: 0,
                maxAttempts: MAX_ATTEMPTS[serviceType] ?? 5,
                idempotencyKey,
            });
        }
        createdJobs++;
    }

    if (createdJobs > 0) {
        provisioningWorker.processQueuedJobs().catch((error: any) => {
            logger.error(`[Provisioning] Worker failed: ${error?.message || error}`);
        });
    } else {
        const { orderService } = await import('../../order/order.service');
        await orderService.finalizeOrderIfProvisioned(order._id.toString());
    }
    return { createdJobs, skippedJobs, manualSetups };
};

function alertPaidCancelledOrder(order: any, invoice: any): void {
    const message = `Order ${order.orderNumber} is ${order.status.toLowerCase()}, but its invoice ${invoice.invoiceNumber} was paid. Nothing was set up. Reopen the order or give the money back.`;
    adminAlertService.notify({
        permission: 'notifications:order_alerts',
        category: 'order',
        severity: 'high',
        source: 'system',
        title: 'Payment for a cancelled order',
        message,
        linkPath: `/admin/orders/${order._id}`,
        linkLabel: 'View order',
        clientId: invoice.clientId?.toString(),
        orderId: order._id.toString(),
        invoiceId: invoice._id.toString(),
        email: { subject: '[Action needed] Payment for a cancelled order', html: `<p>${message}</p>`, text: message },
    }).catch((error: any) => logger.warn(`[Provisioning] Alert failed: ${error?.message || error}`));
}
