import Role from '../../modules/role/role.model';
import { requireStaffPermission } from '../requireStaffPermission';

const run = (user: any, permissions: string[] = []) => {
    jest.spyOn(Role, 'findById').mockReturnValue({ lean: async () => ({ permissions }) } as any);
    // Resolves with whatever reaches next(): undefined = allowed, an error = denied.
    return new Promise<any>((resolve) => {
        requireStaffPermission('invoices:update_status')({ user } as any, {} as any, resolve);
    });
};

describe('requireStaffPermission', () => {
    afterEach(() => jest.restoreAllMocks());

    it('blocks staff without a role or without the permission', async () => {
        expect(await run({ role: 'staff' })).toMatchObject({ statusCode: 403 });
        expect(await run({ role: 'staff', roleId: 'r' }, ['invoices:read'])).toMatchObject({ statusCode: 403 });
    });

    it('allows staff with the permission, admins and clients', async () => {
        expect(await run({ role: 'staff', roleId: 'r' }, ['invoices:full'])).toBeUndefined();
        expect(await run({ role: 'admin' })).toBeUndefined();
        expect(await run({ role: 'client' })).toBeUndefined();
    });
});
