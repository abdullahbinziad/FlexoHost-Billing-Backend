import { firstServerGroups, matchServers, pickByCapacity } from '../server-picker';

const usa = { name: 'usa', location: 'USA', groups: ['Web Hosting'], module: { type: 'cpanel' } };
const bdix = { name: 'bdix', location: 'Bangladesh', groups: ['BDIX Hosting'], module: { type: 'cpanel' } };
const virt = { name: 'virt', location: 'Bangladesh', groups: ['BDIX Hosting'], module: { type: 'virtualizor' } };
const old = { name: 'old', location: 'USA', group: 'Turbo Hosting', groups: [] };
const servers = [usa, bdix, virt, old];
const names = (list: any[]) => list.map((s) => s.name);

describe('matchServers', () => {
    it('never falls back to a server in another location or group', () => {
        expect(matchServers(servers, { moduleType: 'cpanel', location: 'Germany', groups: [] })).toEqual([]);
        expect(matchServers(servers, { moduleType: 'cpanel', location: 'USA', groups: ['BDIX Hosting'] })).toEqual([]);
    });

    it('matches type, location and group together', () => {
        const criteria = { location: 'bangladesh', groups: ['BDIX Hosting'] };
        expect(names(matchServers(servers, { ...criteria, moduleType: 'cpanel' }))).toEqual(['bdix']);
        expect(names(matchServers(servers, { ...criteria, moduleType: 'virtualizor' }))).toEqual(['virt']);
    });

    it('treats "Auto" as any location, and reads the old single group and missing type', () => {
        expect(names(matchServers(servers, { moduleType: 'cpanel', location: 'Auto', groups: [] }))).toEqual(['usa', 'bdix', 'old']);
        expect(names(matchServers(servers, { moduleType: 'cpanel', groups: ['Turbo Hosting'] }))).toEqual(['old']);
    });
});

describe('firstServerGroups', () => {
    it('skips empty sources', () => {
        expect(firstServerGroups([], '', undefined, 'A, B')).toEqual(['A', 'B']);
    });
});

describe('pickByCapacity', () => {
    const candidates = [
        { server: 'full', count: 10, maxAccounts: 10 },
        { server: 'busy', count: 8, maxAccounts: 10 },
        { server: 'empty', count: 1, maxAccounts: 10 },
    ];
    it('follows the fill type and skips full servers', () => {
        expect(pickByCapacity(candidates, 'least-full')).toBe('empty');
        expect(pickByCapacity(candidates, 'fill-until-full')).toBe('busy');
        expect(pickByCapacity([candidates[0]], 'least-full')).toBeUndefined();
    });
});
