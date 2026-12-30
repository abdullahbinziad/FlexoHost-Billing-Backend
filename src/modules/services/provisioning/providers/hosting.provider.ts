import OrderItem from '../../../order/order-item.model';
import { ServiceType } from '../../types/enums';
import type { IProvisioningProvider, ProvisioningContext, ProvisioningResult } from '../types';
import { orderService } from '../../../order/order.service';

export class HostingProvisioningProvider implements IProvisioningProvider {
    readonly type = ServiceType.HOSTING;

    async provision(ctx: ProvisioningContext): Promise<ProvisioningResult> {
        const { orderItem, order, client } = ctx;
        const clientEmail = (client as any)?.contactEmail || (order as any)?.client?.email || '';
        // Read again: an earlier attempt may have created the account and failed afterwards.
        const freshItem = (await OrderItem.findById(orderItem._id).lean()) || orderItem;

        try {
            const result = await orderService.createHostingAccountForOrderItem(
                freshItem,
                order,
                clientEmail,
                { updateOrderItemMeta: true }
            );

            return {
                success: true,
                remoteId: result.accountUsername,
                providerName: 'whm',
                details: result.details,
                password: result.password,
                packageName: result.whmPackageName,
            };
        } catch (err: any) {
            return {
                success: false,
                error: err?.message || 'Hosting provisioning failed',
            };
        }
    }
}
