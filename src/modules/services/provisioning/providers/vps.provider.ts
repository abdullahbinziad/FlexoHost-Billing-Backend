import crypto from 'crypto';
import Product from '../../../product/product.model';
import Server from '../../../server/server.model';
import { getVpsModule } from '../../../server/modules/registry';
import { firstServerGroups } from '../../../server/server-picker';
import { serverService } from '../../../server/server.service';
import { openSecret, sealSecret } from '../../../../utils/encryption';
import { vpsDetailsRepository } from '../../repositories';
import { ServiceType } from '../../types/enums';
import type { IProvisioningProvider, ProvisioningContext, ProvisioningResult } from '../types';

/** Letters and digits only, so every panel and OS accepts it. */
function generateRootPassword(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    const body = Array.from({ length: 17 }, () => chars[crypto.randomInt(chars.length)]).join('');
    return `${body}Aa7`;
}

/** Built from the service number, so it is unique and a retry finds the VPS it already created. */
export function buildVpsHostname(serviceNumber: string, domain?: string): string {
    const label = serviceNumber.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!label) throw new Error('Service has no number');
    const base = String(domain || '').trim().toLowerCase();
    return `${label}.${/^([a-z0-9-]+\.)+[a-z0-9-]{2,}$/.test(base) ? base : 'vps.local'}`;
}

export class VpsProvisioningProvider implements IProvisioningProvider {
    readonly type = ServiceType.VPS;

    async provision(ctx: ProvisioningContext): Promise<ProvisioningResult> {
        try {
            return await this.createOrAdopt(ctx);
        } catch (err: any) {
            return { success: false, error: err?.message || 'VPS provisioning failed' };
        }
    }

    private async createOrAdopt({ orderItem, client, service }: ProvisioningContext): Promise<ProvisioningResult> {
        const config = orderItem?.configSnapshot || {};
        const product: any = await Product.findById(orderItem?.productId).lean();
        const vpsModule = getVpsModule(product?.module?.name);
        if (!vpsModule) throw new Error('This product has no automatic VPS setup. Create the VPS by hand.');

        const planName = String(product.module.packageName || '').trim();
        if (!planName) throw new Error(`Product "${product.name}" has no VPS plan. Set it in Admin → Products.`);
        const osTemplate = config.osTemplate || product.module.osTemplates?.[0];
        if (!osTemplate) throw new Error(`Product "${product.name}" has no OS template. Set it in Admin → Products.`);

        const serviceId = String(service._id);
        const saved = await vpsDetailsRepository.findWithPassword(serviceId);

        // A retry must use the server of the first try, or it could create a second VPS elsewhere.
        const serverId = saved?.serverId
            ? String(saved.serverId)
            : await serverService.pickServer({
                moduleType: vpsModule.type,
                location: config.serverLocation,
                groups: firstServerGroups(config.serverGroups, config.serverGroup, product.module.serverGroup),
            });
        const server = await serverService.getServerWithCredentials(serverId);
        if (!server) throw new Error('The selected server no longer exists');
        const location = (await Server.findById(serverId).select('location').lean())?.location || 'Unknown';

        const plan = (await vpsModule.listPackages(server)).find((p) => p.name === planName);
        if (!plan) throw new Error(`Plan "${planName}" was not found on server "${server.name}"`);

        const hostname = saved?.hostname || buildVpsHostname(String(service.serviceNumber || ''), config.primaryDomain);
        const rootPassword = openSecret(saved?.rootPasswordSealed) || generateRootPassword();
        const details = {
            provider: vpsModule.type,
            serverId: server._id as any,
            region: location,
            hostname,
            planName,
            plan: { cpuCores: plan.cpuCores, ramMb: plan.ramMb, diskGb: plan.diskGb },
            osImage: osTemplate,
            rootPasswordSealed: sealSecret(rootPassword),
        };
        await vpsDetailsRepository.upsertByServiceId(serviceId, details);

        const vps = await vpsModule.findVps(server, { hostname })
            ?? await vpsModule.createVps(server, {
                plan,
                osTemplate,
                hostname,
                rootPassword,
                customer: {
                    email: this.requireEmail(client),
                    firstName: client?.firstName,
                    lastName: client?.lastName,
                },
            });

        return {
            success: true,
            remoteId: vps.remoteId,
            providerName: vpsModule.type,
            details: { ...details, instanceRemoteId: vps.remoteId, ipAddresses: vps.ipAddresses },
        };
    }

    private requireEmail(client: any): string {
        const email = String(client?.contactEmail || '').trim();
        if (!email) throw new Error('The customer has no contact email, which the VPS panel needs');
        return email;
    }
}
