import { normalizeModuleType } from './modules/registry';

export type FillType = 'least-full' | 'fill-until-full';

export function parseServerGroups(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
    return list.map((v) => String(v || '').trim()).filter(Boolean);
}

/** First source that names at least one group. An empty list or string means "not set". */
export function firstServerGroups(...sources: unknown[]): string[] {
    for (const source of sources) {
        const groups = parseServerGroups(source);
        if (groups.length > 0) return groups;
    }
    return [];
}

export function getServerGroupNames(server: { groups?: unknown; group?: unknown }): string[] {
    return firstServerGroups(server.groups, server.group);
}

/** "Auto" (admin order form) and an empty value both mean any location. */
export function normalizeLocation(location: unknown): string {
    const value = String(location || '').trim().toLowerCase();
    return value === 'auto' ? '' : value;
}

export interface ServerCriteria {
    moduleType: string;
    location?: unknown;
    groups: string[];
}

/** Servers that satisfy every criterion. Callers must not widen an empty result to other servers. */
export function matchServers<T extends Record<string, any>>(servers: T[], criteria: ServerCriteria): T[] {
    const location = normalizeLocation(criteria.location);
    return servers.filter((server) => {
        if (normalizeModuleType(server.module?.type) !== criteria.moduleType) return false;
        if (location && normalizeLocation(server.location) !== location) return false;
        if (criteria.groups.length === 0) return true;
        const groups = getServerGroupNames(server);
        return groups.length === 0 || criteria.groups.some((g) => groups.includes(g));
    });
}

export function describeCriteria({ moduleType, location, groups }: ServerCriteria): string {
    return [
        `type "${moduleType}"`,
        normalizeLocation(location) && `location "${String(location).trim()}"`,
        groups.length > 0 && `group "${groups.join(', ')}"`,
    ].filter(Boolean).join(', ');
}

export function pickByCapacity<T>(
    candidates: Array<{ server: T; count: number; maxAccounts: number }>,
    fillType: FillType
): T | undefined {
    const free = candidates.filter((c) => c.count < c.maxAccounts);
    free.sort((a, b) => (fillType === 'fill-until-full' ? b.count - a.count : a.count - b.count));
    return free[0]?.server;
}
