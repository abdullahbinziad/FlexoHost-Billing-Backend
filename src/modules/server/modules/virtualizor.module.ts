import crypto from 'crypto';
import type {
    CreateVpsInput, ServerWithCredentials, VpsInstance, VpsPlan, VpsPowerAction, VpsPowerState, VpsServerModule,
} from './types';
import { readVirtualizorError, VirtualizorClient } from './virtualizor.client';

const PAGE_SIZE = 500;
const CREATE_TIMEOUT_MS = 60_000;

const num = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};

/** Lists come back as arrays or as maps keyed by id. */
const rows = (value: unknown): any[] =>
    value && typeof value === 'object' ? Object.values(value as object).filter((r) => r && typeof r === 'object') : [];

function toIps(value: unknown): string[] {
    if (!value) return [];
    const list = typeof value === 'object' ? Object.values(value as object) : [value];
    return list.map((ip: any) => String(ip?.ip ?? ip).trim()).filter((ip) => /^[0-9a-f.:]+$/i.test(ip));
}

function toDiskGb(space: any): number {
    if (space && typeof space === 'object') {
        return Object.values(space).reduce((sum: number, disk: any) => sum + num(disk?.size ?? disk), 0) as number;
    }
    return num(space);
}

export function toVpsPlan(row: any): VpsPlan {
    return {
        name: String(row.plan_name || '').trim(),
        planId: String(row.plid),
        virt: String(row.virt || 'kvm'),
        cpuCores: num(row.cores),
        ramMb: num(row.ram),
        swapMb: num(row.swap ?? row.swapram),
        diskGb: toDiskGb(row.space),
        bandwidthGb: num(row.bandwidth),
        ipv4Count: num(row.ips),
    };
}

export function toVpsInstance(row: any): VpsInstance {
    return {
        remoteId: String(row.vpsid),
        hostname: String(row.hostname || '').trim().toLowerCase(),
        ipAddresses: toIps(row.ips),
    };
}

/** OS templates are nested by virtualization and distro, so collect every entry that has an id and a name. */
export function collectOsTemplates(node: unknown, found = new Map<string, string>()): Map<string, string> {
    if (!node || typeof node !== 'object') return found;
    const entry = node as any;
    if (entry.osid !== undefined && entry.name) {
        found.set(String(entry.name).trim(), String(entry.osid));
        return found;
    }
    for (const child of Object.values(entry)) collectOsTemplates(child, found);
    return found;
}

async function listAll(client: VirtualizorClient, act: string, key: string): Promise<any[]> {
    const all = new Map<string, any>();
    for (let page = 1; page <= 100; page++) {
        const batch = rows(await client.read({ act, page, reslen: PAGE_SIZE }, key));
        const before = all.size;
        for (const row of batch) all.set(String(row.vpsid ?? row.plid), row);
        // Stop on the last page, or when a server that ignores paging repeats itself.
        if (batch.length < PAGE_SIZE || all.size === before) break;
    }
    return Array.from(all.values());
}

const listVps = (server: ServerWithCredentials) => listAll(new VirtualizorClient(server), 'vs', 'vs');

async function osTemplates(server: ServerWithCredentials): Promise<Map<string, string>> {
    return collectOsTemplates(await new VirtualizorClient(server).read({ act: 'addvs' }, 'oslist'));
}

function requireId(remoteId: string): string {
    // An empty or odd id must never reach an action that can delete a VPS.
    if (!/^[1-9]\d*$/.test(String(remoteId))) throw new Error('Invalid Virtualizor VPS id');
    return String(remoteId);
}

export const virtualizorModule: VpsServerModule = {
    type: 'virtualizor',
    label: 'Virtualizor',

    async testConnection(server) {
        const plans = await this.listPackages(server);
        return { message: `Connected. ${plans.length} plan(s) found.` };
    },

    async getAccountCount(server) {
        return (await listVps(server)).length;
    },

    async listPackages(server) {
        const plans = await listAll(new VirtualizorClient(server), 'plans', 'plans');
        return plans.map(toVpsPlan).filter((plan) => plan.name);
    },

    async listOsTemplates(server) {
        return Array.from((await osTemplates(server)).keys()).sort((a, b) => a.localeCompare(b));
    },

    async findVps(server, by) {
        const hostname = by.hostname?.toLowerCase();
        const match = (await listVps(server)).map(toVpsInstance).find(
            (vps) => (by.remoteId ? vps.remoteId === by.remoteId : Boolean(hostname) && vps.hostname === hostname)
        );
        return match ?? null;
    },

    async createVps(server, input: CreateVpsInput) {
        const osid = (await osTemplates(server)).get(input.osTemplate);
        if (!osid) throw new Error(`OS template "${input.osTemplate}" was not found on ${server.name || server.hostname}`);

        const { plan, customer } = input;
        const data = await new VirtualizorClient(server).request({ act: 'addvs' }, {
            addvps: 1,
            node_select: 1,
            virt: plan.virt,
            plid: plan.planId,
            osid,
            hostname: input.hostname,
            rootpass: input.rootPassword,
            user_email: customer.email,
            // Only used if this email has no Virtualizor user yet. Kept separate from the root password.
            user_pass: crypto.randomBytes(18).toString('base64url'),
            fname: customer.firstName || '',
            lname: customer.lastName || '',
            // Sent as well as the plan, because the API can replace missing values with its own defaults.
            'space[0][size]': plan.diskGb,
            ram: plan.ramMb,
            swapram: plan.swapMb,
            bandwidth: plan.bandwidthGb,
            cores: plan.cpuCores,
            num_ips: plan.ipv4Count || 1,
        }, CREATE_TIMEOUT_MS);

        const error = readVirtualizorError(data);
        if (error) throw new Error(error);
        const created = data.newvs ?? data.vs_info;
        if (!num(created?.vpsid)) throw new Error('Virtualizor did not return the new VPS id');
        return { ...toVpsInstance(created), hostname: input.hostname };
    },

    async getPowerState(server, remoteId): Promise<VpsPowerState> {
        const id = requireId(remoteId);
        const all = await new VirtualizorClient(server).read({ act: 'vs', vs_status: id }, 'status');
        const entry = all?.[id];
        const status = String(entry?.status ?? entry ?? '');
        return ({ '0': 'stopped', '1': 'running', '2': 'suspended' } as const)[status as '0' | '1' | '2'] ?? 'unknown';
    },

    async power(server, remoteId, action: VpsPowerAction) {
        await new VirtualizorClient(server).act({ act: 'vs', action, serid: 0, vpsid: requireId(remoteId) });
    },
    async suspend(server, remoteId) {
        await new VirtualizorClient(server).act({ act: 'vs', suspend: requireId(remoteId) });
    },
    async unsuspend(server, remoteId) {
        await new VirtualizorClient(server).act({ act: 'vs', unsuspend: requireId(remoteId) });
    },
    async terminate(server, remoteId) {
        await new VirtualizorClient(server).act({ act: 'vs', delete: requireId(remoteId) });
    },
};
