import { WhmApiClient } from '../../whm/whm-api-client';
import type { ServerModule, ServerWithCredentials } from './types';

export function buildWhmClient(server: ServerWithCredentials): WhmApiClient {
    const { username, apiToken, port, isSecure, rejectUnauthorized } = server.module;
    if (!username || !apiToken) {
        throw new Error('Server is missing WHM credentials (username + API token)');
    }
    return new WhmApiClient({
        hostname: server.hostname,
        port: port ?? 2087,
        useSSL: isSecure !== false,
        username,
        apiToken,
        rejectUnauthorized: rejectUnauthorized !== false,
    });
}

export const cpanelModule: ServerModule = {
    type: 'cpanel',
    label: 'cPanel/WHM',
    async testConnection(server) {
        const result = await buildWhmClient(server).testConnection();
        return { message: result.message || 'Connected', version: result.version };
    },
    async getAccountCount(server) {
        return (await buildWhmClient(server).listAccounts()).length;
    },
    async listPackages(server) {
        return buildWhmClient(server).listPackages();
    },
};
