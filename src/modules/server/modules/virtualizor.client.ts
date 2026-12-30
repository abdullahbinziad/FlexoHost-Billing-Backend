import fetch from 'node-fetch';
import https from 'https';
import type { ServerWithCredentials } from './types';

const DEFAULT_PORT = 4085;
const DEFAULT_TIMEOUT_MS = 30_000;

export type VirtualizorResponse = Record<string, any>;

/** Virtualizor reports errors as a string, an array or a map of field to message. */
export function readVirtualizorError(data: VirtualizorResponse): string {
    const error = data?.error;
    if (!error) return '';
    if (typeof error === 'string') return error;
    if (typeof error === 'object') {
        return Object.values(error).map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ');
    }
    return 'Virtualizor returned an error';
}

/** Client for the Virtualizor admin API (index.php on the admin panel port). */
export class VirtualizorClient {
    private readonly baseUrl: string;
    private readonly agent?: https.Agent;
    private readonly credentials: { key: string; pass: string };

    constructor(server: ServerWithCredentials) {
        const { username, apiToken, port, isSecure, rejectUnauthorized } = server.module;
        if (!username || !apiToken) {
            throw new Error('Server is missing Virtualizor credentials (API key + API password)');
        }
        const host = String(server.hostname || '').replace(/^https?:\/\//i, '').replace(/[/:].*$/, '').trim();
        if (!host) throw new Error('Server has no hostname');
        const secure = isSecure !== false;
        this.baseUrl = `${secure ? 'https' : 'http'}://${host}:${port || DEFAULT_PORT}/index.php`;
        this.agent = secure ? new https.Agent({ rejectUnauthorized: rejectUnauthorized !== false }) : undefined;
        this.credentials = { key: username.trim(), pass: apiToken.trim() };
    }

    async request(
        query: Record<string, string | number>,
        body?: Record<string, string | number>,
        timeoutMs = DEFAULT_TIMEOUT_MS
    ): Promise<VirtualizorResponse> {
        const params = new URLSearchParams({
            ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
            api: 'json',
            adminapikey: this.credentials.key,
            adminapipass: this.credentials.pass,
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let status = 0;
        let text = '';
        try {
            const res = await fetch(`${this.baseUrl}?${params}`, {
                method: body ? 'POST' : 'GET',
                body: body
                    ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)] as [string, string]))
                    : undefined,
                agent: this.agent,
                // A redirect would send the credentials in the URL to another address.
                redirect: 'error',
                signal: controller.signal as any,
            });
            status = res.status;
            text = await res.text();
        } catch (err: any) {
            // fetch errors quote the URL, which holds the credentials, so only pass on the error code.
            if (err?.name === 'AbortError') throw new Error('Virtualizor request timed out');
            throw new Error(`Could not reach Virtualizor (${err?.code || 'network error'})`);
        } finally {
            clearTimeout(timer);
        }
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = null;
        }
        if (status >= 400 || !data || typeof data !== 'object') {
            throw new Error(
                `Virtualizor gave an unexpected reply (HTTP ${status}). Check the API key, API password and the IPs allowed for them.`
            );
        }
        return data as VirtualizorResponse;
    }

    /** Request that must return `key`. A rejected login returns other JSON, so its absence is a failure. */
    async read(query: Record<string, string | number>, key: string): Promise<any> {
        const data = await this.request(query);
        const error = readVirtualizorError(data);
        if (error) throw new Error(error);
        if (data[key] === undefined) {
            throw new Error(`Virtualizor did not return "${key}". Check the API key, API password and the IPs allowed for them.`);
        }
        return data[key];
    }

    /** Request that changes something. Succeeds only when Virtualizor confirms it. */
    async act(query: Record<string, string | number>): Promise<void> {
        const data = await this.request(query);
        const error = readVirtualizorError(data);
        if (error) throw new Error(error);
        if (!data.done) throw new Error('Virtualizor did not confirm the action');
    }
}
