import http from 'http';
import type { AddressInfo } from 'net';
import { virtualizorModule } from '../modules/virtualizor.module';
import type { ServerWithCredentials, VpsPlan } from '../modules/types';

const PASS = 'secret-pass';
let reply: (query: URLSearchParams, body: URLSearchParams) => unknown;
let requests: Array<{ query: URLSearchParams; body: URLSearchParams }>;
let fake: http.Server;
let server: ServerWithCredentials;

beforeAll(async () => {
    fake = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => (raw += chunk));
        req.on('end', () => {
            const query = new URL(req.url!, 'http://x').searchParams;
            const body = new URLSearchParams(raw);
            requests.push({ query, body });
            const result = reply(query, body);
            res.end(typeof result === 'string' ? result : JSON.stringify(result));
        });
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    server = {
        _id: '1',
        hostname: '127.0.0.1',
        module: { type: 'virtualizor', username: 'key', apiToken: PASS, isSecure: false, port: (fake.address() as AddressInfo).port },
    };
});
afterAll(() => new Promise((resolve) => fake.close(resolve)));
beforeEach(() => { requests = []; });

const plan: VpsPlan = {
    name: 'VPS-1', planId: '7', virt: 'kvm', cpuCores: 2, ramMb: 2048, swapMb: 0, diskGb: 40, bandwidthGb: 1000, ipv4Count: 1,
};
const input = {
    plan, osTemplate: 'ubuntu-24.04', hostname: 'svc-1.vps.local', rootPassword: 'RootPass1', customer: { email: 'a@b.c' },
};
const oslist = { kvm: { ubuntu: { 310: { osid: 310, name: 'ubuntu-24.04' } }, debian: { 320: { osid: 320, name: 'debian-12' } } } };

describe('virtualizorModule', () => {
    it('reads plans and OS templates', async () => {
        reply = (q) => (q.get('act') === 'plans'
            ? { plans: { 7: { plid: '7', plan_name: 'VPS-1', virt: 'kvm', cores: '2', ram: '2048', swap: '0', space: '40', bandwidth: '1000', ips: '1' } } }
            : { oslist });
        expect(await virtualizorModule.listPackages(server)).toEqual([plan]);
        expect(await virtualizorModule.listOsTemplates(server)).toEqual(['debian-12', 'ubuntu-24.04']);
        expect(requests[0].query.get('adminapipass')).toBe(PASS);
    });

    it('creates a VPS', async () => {
        reply = (_q, body) => (body.get('addvps')
            ? { newvs: { vpsid: 55, hostname: 'x', ips: { 3: '203.0.113.9' } }, done: 1 }
            : { oslist });
        expect(await virtualizorModule.createVps(server, input)).toEqual({
            remoteId: '55', hostname: 'svc-1.vps.local', ipAddresses: ['203.0.113.9'],
        });
        const sent = requests[1].body;
        expect(sent.get('osid')).toBe('310');
        expect(sent.get('plid')).toBe('7');
        expect(sent.get('rootpass')).toBe('RootPass1');
        expect(sent.get('user_pass')).not.toBe('RootPass1');
    });

    it('fails when the panel reports an error or returns no VPS', async () => {
        reply = (_q, body) => (body.get('addvps') ? { error: { ram: 'Not enough RAM' } } : { oslist });
        await expect(virtualizorModule.createVps(server, input)).rejects.toThrow('Not enough RAM');
        reply = (_q, body) => (body.get('addvps') ? { title: 'Create VPS' } : { oslist });
        await expect(virtualizorModule.createVps(server, input)).rejects.toThrow('did not return the new VPS id');
        reply = () => ({ oslist });
        await expect(virtualizorModule.createVps(server, { ...input, osTemplate: 'none' })).rejects.toThrow('was not found');
    });

    it('finds a VPS by hostname only on an exact match', async () => {
        reply = () => ({ vs: { 5: { vpsid: '5', hostname: 'svc-10.vps.local', ips: [] } } });
        expect(await virtualizorModule.findVps(server, { hostname: 'svc-1.vps.local' })).toBeNull();
        expect((await virtualizorModule.findVps(server, { hostname: 'SVC-10.vps.local' }))?.remoteId).toBe('5');
        expect(await virtualizorModule.findVps(server, {})).toBeNull();
    });

    it('only accepts actions the panel confirms', async () => {
        reply = () => ({ done: true });
        await virtualizorModule.suspend(server, '5');
        expect(requests[0].query.get('suspend')).toBe('5');
        reply = () => ({ title: 'Login' });
        await expect(virtualizorModule.terminate(server, '5')).rejects.toThrow('did not confirm');
    });

    it('never sends an action without a valid VPS id', async () => {
        for (const id of ['', '0', 'undefined', '5,6']) {
            await expect(virtualizorModule.terminate(server, id)).rejects.toThrow('Invalid Virtualizor VPS id');
        }
        expect(requests).toHaveLength(0);
    });

    it('reads the power state', async () => {
        reply = () => ({ status: { 5: { status: 1 }, 6: 0 } });
        expect(await virtualizorModule.getPowerState(server, '5')).toBe('running');
        expect(await virtualizorModule.getPowerState(server, '6')).toBe('stopped');
        expect(await virtualizorModule.getPowerState(server, '7')).toBe('unknown');
    });

    it('explains a rejected login and keeps credentials out of errors', async () => {
        reply = () => '<html>login</html>';
        await expect(virtualizorModule.testConnection(server)).rejects.toThrow('Check the API key');
        const down = { ...server, module: { ...server.module, port: 1 } };
        const error = await virtualizorModule.testConnection(down).catch((e) => e);
        expect(error.message).toContain('ECONNREFUSED');
        expect(error.message).not.toContain(PASS);
    });
});
