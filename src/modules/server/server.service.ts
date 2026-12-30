import Server from './server.model';
import { IServer } from './server.interface';
import ApiError from '../../utils/apiError';
import { decrypt, isEncrypted, openSecret, sealSecret } from '../../utils/encryption';
import type { WhmApiClient } from '../whm/whm-api-client';
import { buildWhmClient } from './modules/cpanel.module';
import { getServerModule, getVpsModule, normalizeModuleType } from './modules/registry';
import type { ServerModule, ServerPackage, ServerWithCredentials } from './modules/types';
import { serverGroupService } from './server-group.service';
import { describeCriteria, getServerGroupNames, matchServers, pickByCapacity, type ServerCriteria } from './server-picker';

/** Normalize server for API: groups array + never expose token/password. */
function normalizeServerForApi(doc: any): any {
    if (!doc) return doc;
    const obj = doc.toObject ? doc.toObject() : { ...doc };
    const groups = Array.isArray(obj.groups) && obj.groups.length > 0
        ? obj.groups
        : (obj.group ? [obj.group] : ['Web Hosting']);
    if (obj.module) {
        const hasToken = !!obj.module.apiToken;
        const hasPassword = !!obj.module.password;
        delete obj.module.apiToken;
        delete obj.module.password;
        obj.module = { ...obj.module, hasApiToken: hasToken, hasPassword };
    }
    return { ...obj, groups };
}

/** Tokens saved before sealSecret() are either an encrypted blob or plain text. */
function openToken(value: unknown): string {
    return openSecret(value, (raw) => (isEncrypted(raw) ? decrypt(raw) : raw));
}

const WITH_SECRETS = '+module.apiToken +module.password';

class ServerService {
    /**
     * Encrypt the module's secrets for storage. A blank secret in an update means "keep the saved one".
     */
    private sealModule(module: any, saved?: any): any {
        const sealed = { ...module };
        const token = String(module.apiToken || '').trim() || openToken(saved?.apiToken);
        const password = String(module.password || '').trim() || openSecret(saved?.password);
        sealed.apiToken = sealSecret(token);
        sealed.password = sealSecret(password);
        return sealed;
    }

    private async assertModuleAndGroups(data: Partial<IServer>, savedType?: string): Promise<void> {
        // A server imported with an unsupported type can still be edited, just not switched to one.
        if (data.module && data.module.type !== savedType) {
            try {
                getServerModule(data.module.type);
            } catch (err: any) {
                throw new ApiError(400, err.message);
            }
        }
        if (data.groups) await serverGroupService.assertGroupsExist(data.groups);
    }

    /**
     * Server with decrypted credentials, for calls to its panel. Do not expose to a client.
     */
    async getServerWithCredentials(id: string): Promise<ServerWithCredentials | null> {
        const server: any = await Server.findById(id).select(WITH_SECRETS).lean();
        if (!server) return null;
        const module = { ...(server.module || {}) };
        try {
            module.apiToken = openToken(module.apiToken);
            module.password = openSecret(module.password);
        } catch {
            throw new Error(`Server "${server.name}": saved credentials could not be decrypted (check ENCRYPTION_KEY).`);
        }
        return { ...server, module };
    }

    private async getServerAndModule(id: string): Promise<{ server: ServerWithCredentials; module: ServerModule }> {
        const server = await this.getServerWithCredentials(id);
        if (!server) throw new Error('Server not found');
        return { server, module: getServerModule(server.module.type) };
    }

    /**
     * WHM client for a cPanel server. Null for other server types or when credentials are missing.
     */
    async getWhmClient(serverId: string): Promise<WhmApiClient | null> {
        const server = await this.getServerWithCredentials(serverId).catch(() => null);
        if (!server || normalizeModuleType(server.module.type) !== 'cpanel') return null;
        if (!server.module.username || !server.module.apiToken) return null;
        return buildWhmClient(server);
    }

    /**
     * Get WHM client or a clear error message for order/run-module-create.
     */
    async getWhmClientOrError(serverId: string): Promise<{ client: WhmApiClient } | { error: string }> {
        let server: ServerWithCredentials | null;
        try {
            server = await this.getServerWithCredentials(serverId);
        } catch (err: any) {
            return { error: err.message };
        }
        if (!server) {
            return { error: 'Server not found. Check that the selected server exists.' };
        }
        if (normalizeModuleType(server.module.type) !== 'cpanel') {
            return { error: `Server "${server.name}" is not a cPanel server.` };
        }
        if (!server.module.username) {
            return { error: `Server "${server.name}" has no WHM username. Set it in Admin → Servers → Edit server → Module.` };
        }
        if (!server.module.apiToken) {
            return { error: `Server "${server.name}" has no WHM API token. Add token in Admin → Servers → Edit server → Module (API Token).` };
        }
        return { client: buildWhmClient(server) };
    }

    async createServer(serverData: Partial<IServer>, createdBy?: string): Promise<any> {
        if (await Server.findOne({ hostname: serverData.hostname })) {
            throw new ApiError(409, 'Hostname already exists');
        }
        const payload: any = { ...serverData };
        if (payload.group != null) delete payload.group;
        if (!Array.isArray(payload.groups) || payload.groups.length === 0) {
            payload.groups = ['Web Hosting'];
        }
        await this.assertModuleAndGroups(payload);
        if (payload.module) {
            payload.module = this.sealModule(payload.module);
        }
        if (createdBy) payload.createdBy = createdBy;
        const server = await Server.create(payload);
        return normalizeServerForApi(server);
    }

    async getServers(filter: any = {}): Promise<any[]> {
        const list = await Server.find(filter).select(WITH_SECRETS).sort({ createdAt: -1 });
        return list.map(normalizeServerForApi);
    }

    async getServerById(id: string): Promise<any | null> {
        const server = await Server.findById(id).select(WITH_SECRETS);
        return server ? normalizeServerForApi(server) : null;
    }

    async updateServer(id: string, updateData: Partial<IServer>, _actorId?: string): Promise<any | null> {
        const payload: any = { ...updateData };
        if (payload.group != null) delete payload.group;
        const existing: any = await Server.findById(id).select(WITH_SECRETS).lean();
        if (!existing) return null;
        await this.assertModuleAndGroups(payload, existing.module?.type);
        if (payload.module) {
            payload.module = this.sealModule(payload.module, existing?.module);
        }
        const server = await Server.findByIdAndUpdate(id, payload, { new: true, runValidators: true }).select(WITH_SECRETS);
        return server ? normalizeServerForApi(server) : null;
    }

    async deleteServer(id: string): Promise<IServer | null> {
        return Server.findByIdAndDelete(id);
    }

    /**
     * Duplicate an existing server configuration into a new one.
     * Hostname is suffixed with "-copy" (and with numeric suffix if needed) to avoid conflicts.
     * Sensitive credentials (API token / password) are carried over so the clone behaves as a usable template.
     */
    async duplicateServer(id: string, actorId?: string): Promise<any> {
        const existing = await Server.findById(id).select(WITH_SECRETS).lean<any>();
        if (!existing) {
            throw new ApiError(404, 'Server not found');
        }

        const baseHostname = String(existing.hostname || '').trim() || 'cloned-server';
        let newHostname = `${baseHostname}-copy`;
        let counter = 1;
        // Ensure hostname uniqueness
        // eslint-disable-next-line no-constant-condition
        while (true) {
            const taken = await Server.findOne({ hostname: newHostname }).select('_id').lean();
            if (!taken) break;
            counter += 1;
            newHostname = `${baseHostname}-copy-${counter}`;
        }

        const payload: Partial<IServer> = {
            ...(existing as IServer),
        };
        delete (payload as any)._id;
        delete (payload as any).createdAt;
        delete (payload as any).updatedAt;
        // The copy has not been checked or synced yet.
        for (const field of ['lastConnectionCheckAt', 'lastConnectionStatus', 'accountCount', 'accountCountSyncedAt'] as const) {
            delete payload[field];
        }
        payload.module = {
            ...existing.module,
            apiToken: openToken(existing.module?.apiToken),
            password: openSecret(existing.module?.password),
        };
        payload.groups = getServerGroupNames(existing);
        payload.hostname = newHostname;
        payload.name = `${existing.name || baseHostname} (Copy)`;

        const created = await this.createServer(payload, actorId);
        return created;
    }

    /**
     * Test the connection to a server's panel. Updates lastConnectionCheckAt and lastConnectionStatus.
     */
    async testConnection(serverId: string): Promise<{ success: boolean; message?: string; version?: string; error?: string }> {
        let result: { success: boolean; message?: string; version?: string; error?: string };
        try {
            const { server, module } = await this.getServerAndModule(serverId);
            result = { success: true, ...(await module.testConnection(server)) };
        } catch (err: any) {
            result = { success: false, error: err?.message || 'Connection failed' };
        }
        await Server.findByIdAndUpdate(serverId, {
            lastConnectionCheckAt: new Date(),
            lastConnectionStatus: result.success ? 'success' : 'failed',
        });
        return result;
    }

    /** Packages (cPanel) or plans (Virtualizor) configured on a server. */
    async listPackages(serverId: string): Promise<{ packages: ServerPackage[]; error?: string }> {
        try {
            const { server, module } = await this.getServerAndModule(serverId);
            return { packages: await module.listPackages(server) };
        } catch (err: any) {
            return { packages: [], error: err?.message || 'Failed to list packages' };
        }
    }

    /** OS templates a VPS server can install. */
    async listOsTemplates(serverId: string): Promise<{ osTemplates: string[]; error?: string }> {
        try {
            const { server } = await this.getServerAndModule(serverId);
            const vpsModule = getVpsModule(server.module.type);
            if (!vpsModule) return { osTemplates: [], error: 'This server type has no OS templates' };
            return { osTemplates: await vpsModule.listOsTemplates(server) };
        } catch (err: any) {
            return { osTemplates: [], error: err?.message || 'Failed to list OS templates' };
        }
    }

    /** Accounts (cPanel) or VPS (Virtualizor) currently on a server. */
    async getAccountCount(serverId: string): Promise<{ count: number; error?: string }> {
        try {
            const { server, module } = await this.getServerAndModule(serverId);
            return { count: await module.getAccountCount(server) };
        } catch (err: any) {
            return { count: 0, error: err?.message || 'Failed to count accounts' };
        }
    }

    /**
     * Choose a server for a new account. Only considers servers that match the ordered type, location and
     * group, and never one whose account count could not be read.
     */
    async pickServer(criteria: ServerCriteria): Promise<string> {
        const enabled = await Server.find({ isEnabled: true }).lean<any[]>();
        const eligible = matchServers(enabled, criteria);
        if (eligible.length === 0) {
            throw new Error(`No enabled server matches ${describeCriteria(criteria)}. Check Admin → Servers.`);
        }
        const counted = await Promise.all(eligible.map(async (server) => ({
            server,
            maxAccounts: Number(server.maxAccounts ?? 200),
            ...(await this.getAccountCount(String(server._id))),
        })));
        const readable = counted.filter((c) => !c.error);
        if (readable.length === 0) {
            throw new Error(`Account count could not be read for any matching server: ${counted[0].error}`);
        }
        const picked = pickByCapacity(readable, await serverGroupService.getFillType(criteria.groups));
        if (!picked) {
            throw new Error('No matching server has capacity. Increase Max Accounts in Admin → Servers or add another server.');
        }
        return String(picked._id);
    }

    /**
     * Refresh a server's saved account count and package names from its panel.
     */
    async syncAccountCount(serverId: string): Promise<{
        count: number;
        maxAccounts: number;
        syncedAt: string;
        packages: string[];
        packageCount: number;
        packagesSyncedAt: string;
    } | { error: string }> {
        const server = await Server.findById(serverId).lean();
        if (!server) return { error: 'Server not found' };
        const { count, error } = await this.getAccountCount(serverId);
        if (error) return { error };
        const { packages, error: packagesError } = await this.listPackages(serverId);
        if (packagesError) return { error: packagesError };

        const packageNames = Array.from(new Set(packages.map((pkg) => String(pkg.name || '').trim()).filter(Boolean)));
        const now = new Date();
        await Server.findByIdAndUpdate(serverId, {
            accountCount: count,
            accountCountSyncedAt: now,
            whmPackages: packageNames,
            whmPackagesSyncedAt: now,
        });
        return {
            count,
            maxAccounts: server.maxAccounts ?? 200,
            syncedAt: now.toISOString(),
            packages: packageNames,
            packageCount: packageNames.length,
            packagesSyncedAt: now.toISOString(),
        };
    }

    /** Encrypt server passwords that were saved as plain text before passwords were sealed. */
    async sealLegacyPasswords(): Promise<void> {
        const servers = await Server.find({ 'module.password': { $exists: true, $nin: [null, ''] } })
            .select(WITH_SECRETS)
            .lean<any[]>();
        for (const server of servers) {
            const saved = server.module.password;
            const sealed = sealSecret(saved);
            if (!sealed || sealed === saved) continue;
            await Server.updateOne({ _id: server._id, 'module.password': saved }, { $set: { 'module.password': sealed } });
        }
    }
}

export const serverService = new ServerService();
