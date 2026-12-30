import { getVpsModule } from '../../server/modules/registry';
import type { ServerWithCredentials, VpsPowerAction, VpsPowerState, VpsServerModule } from '../../server/modules/types';
import { serverService } from '../../server/server.service';
import ApiError from '../../../utils/apiError';
import { openSecret } from '../../../utils/encryption';
import { serviceRepository, vpsDetailsRepository } from '../repositories';
import { ServiceActionType, ServiceStatus, ServiceType } from '../types/enums';

export const VPS_POWER_ACTIONS: readonly VpsPowerAction[] = ['start', 'stop', 'restart', 'poweroff'];

interface LinkedVps {
    server: ServerWithCredentials;
    module: VpsServerModule;
    remoteId: string;
    ipAddresses: string[];
}

class VpsService {
    /** Null when the VPS was set up by hand and no server is linked to it. */
    private async getLinkedVps(serviceId: string): Promise<LinkedVps | null> {
        const details = await vpsDetailsRepository.findByServiceId(serviceId);
        if (!details?.serverId || !details.instanceRemoteId) return null;
        const server = await serverService.getServerWithCredentials(String(details.serverId));
        if (!server) throw new Error('The server of this VPS no longer exists in Admin → Servers');
        const module = getVpsModule(server.module.type);
        if (!module) throw new Error(`Server "${server.name}" is not a VPS server`);
        return { server, module, remoteId: details.instanceRemoteId, ipAddresses: details.ipAddresses };
    }

    /**
     * Suspend, unsuspend or terminate on the server. A VPS without a linked server fails, so that
     * automation alerts staff. Staff themselves may pass allowUnlinked to only change our record.
     */
    async applyLifecycleAction(
        serviceId: string,
        action: ServiceActionType,
        { allowUnlinked = false } = {}
    ): Promise<void> {
        const vps = await this.getLinkedVps(serviceId);
        if (!vps) {
            if (allowUnlinked) return;
            throw new Error(`This VPS is not linked to a server. ${action} it by hand in the VPS panel.`);
        }
        const { module, server, remoteId } = vps;
        if (action === ServiceActionType.SUSPEND) await module.suspend(server, remoteId);
        else if (action === ServiceActionType.UNSUSPEND) await module.unsuspend(server, remoteId);
        else if (action === ServiceActionType.TERMINATE) await module.terminate(server, remoteId);
        else throw new Error(`Unsupported VPS action: ${action}`);
    }

    /** The customer's own active VPS. Throws for other customers' services and suspended ones. */
    private async getActiveVps(clientId: string, serviceId: string): Promise<LinkedVps> {
        const service = await this.getOwnedService(clientId, serviceId);
        if (service.status !== ServiceStatus.ACTIVE) throw new ApiError(409, 'This VPS is not active');
        const vps = await this.getLinkedVps(serviceId);
        if (!vps) throw new ApiError(409, 'This VPS cannot be controlled from here. Please contact support.');
        return vps;
    }

    private async getOwnedService(clientId: string, serviceId: string) {
        const service = await serviceRepository.findById(serviceId);
        if (!service || service.type !== ServiceType.VPS || String(service.clientId) !== clientId) {
            throw new ApiError(404, 'VPS not found');
        }
        return service;
    }

    async power(clientId: string, serviceId: string, action: VpsPowerAction): Promise<void> {
        const { module, server, remoteId } = await this.getActiveVps(clientId, serviceId);
        await module.power(server, remoteId, action);
    }

    async getStatus(clientId: string, serviceId: string): Promise<{ powerState: VpsPowerState; ipAddresses: string[] }> {
        const { module, server, remoteId, ipAddresses } = await this.getActiveVps(clientId, serviceId);
        const powerState = await module.getPowerState(server, remoteId);
        if (ipAddresses.length > 0) return { powerState, ipAddresses };

        // The panel may assign the IP only after the create call has returned.
        const found = await module.findVps(server, { remoteId });
        if (found?.ipAddresses.length) {
            await vpsDetailsRepository.updateByServiceId(serviceId, { ipAddresses: found.ipAddresses });
        }
        return { powerState, ipAddresses: found?.ipAddresses ?? [] };
    }

    async revealRootPassword(clientId: string, serviceId: string): Promise<string> {
        await this.getOwnedService(clientId, serviceId);
        const details = await vpsDetailsRepository.findWithPassword(serviceId);
        const password = openSecret(details?.rootPasswordSealed);
        if (!password) throw new ApiError(404, 'No root password is saved for this VPS');
        return password;
    }
}

export const vpsService = new VpsService();
