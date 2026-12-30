import crypto from 'crypto';
import mongoose from 'mongoose';
import { prepareDatabase } from '../../../src/config/startup';
import { registerBillingEventHandlers } from '../../../src/modules/billing/billing-event-handlers';
import Client from '../../../src/modules/client/client.model';
import { eventBus } from '../../../src/modules/events/event-bus';
import { TLDModel } from '../../../src/modules/domain/tld/tld.model';
import invoiceService from '../../../src/modules/invoice/invoice.service';
import httpCall from '../../../src/modules/payment/utils/http.util';
import Product from '../../../src/modules/product/product.model';
import Server from '../../../src/modules/server/server.model';
import { serverService } from '../../../src/modules/server/server.service';
import serviceActionWorker from '../../../src/modules/services/jobs/service-action.worker';
import provisioningWorker from '../../../src/modules/services/jobs/provisioning.worker';
import HostingServiceDetails from '../../../src/modules/services/models/hosting-details.model';
import Service from '../../../src/modules/services/service.model';
import User from '../../../src/modules/user/user.model';

export const DAY = 24 * 60 * 60 * 1000;
export const daysFromNow = (days: number): Date => new Date(Date.now() + days * DAY);
export const id = () => new mongoose.Types.ObjectId();
export const gatewayHttp = httpCall as jest.MockedFunction<typeof httpCall>;

let counter = 0;
const unique = () => `${Date.now().toString(36)}${(counter += 1)}`;

export function useDatabase(): void {
    beforeAll(async () => {
        const uri = new URL(process.env.MONGODB_URI_TEST!);
        uri.pathname = `/flexo_test_${crypto.randomBytes(6).toString('hex')}`;
        await mongoose.connect(uri.toString());
        await prepareDatabase();
        registerBillingEventHandlers();
    });
    afterAll(async () => {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    afterEach(() => gatewayHttp.mockReset());
}

/** An in-memory WHM server. Set `fail` to make the next calls fail. */
export class FakeWhm {
    accounts = new Map<string, { domain: string; suspended: boolean; password: string }>();
    calls: string[] = [];
    fail?: string;
    /** Create the account but report an error, like a request that timed out. */
    loseCreateAnswer = false;

    private step(name: string): void {
        this.calls.push(name);
        if (this.fail) throw new Error(this.fail);
    }
    async createAccount(input: { username: string; domain: string; password: string }) {
        this.step(`create ${input.username}`);
        const taken = this.accounts.has(input.username) || [...this.accounts.values()].some((a) => a.domain === input.domain);
        if (taken) throw new Error('The account already exists');
        this.accounts.set(input.username, { domain: input.domain, suspended: false, password: input.password });
        if (this.loseCreateAnswer) {
            this.loseCreateAnswer = false;
            throw new Error('Request timed out');
        }
        return {};
    }
    async suspendAccount(username: string) {
        this.step(`suspend ${username}`);
        this.accounts.get(username)!.suspended = true;
    }
    async unsuspendAccount(username: string) {
        this.step(`unsuspend ${username}`);
        this.accounts.get(username)!.suspended = false;
    }
    async terminateAccount(username: string) {
        this.step(`terminate ${username}`);
        this.accounts.delete(username);
    }
    async changePassword(username: string, password: string) {
        this.step(`password ${username}`);
        this.accounts.get(username)!.password = password;
    }
    async listAccounts() {
        return [...this.accounts].map(([user, account]) => ({ user, domain: account.domain }));
    }
}

export async function useWhm(): Promise<{ whm: FakeWhm; serverId: string }> {
    const whm = new FakeWhm();
    const server = await Server.create({
        name: `srv-${unique()}`,
        hostname: `srv-${unique()}.example.test`,
        location: 'USA',
        maxAccounts: 100,
        isEnabled: true,
        nameservers: { ns1: 'ns1.example.test', ns2: 'ns2.example.test' },
        module: { type: 'cpanel', username: 'root' },
    } as any);
    const serverId = server._id.toString();
    jest.spyOn(serverService, 'getWhmClient').mockResolvedValue(whm as any);
    jest.spyOn(serverService, 'getWhmClientOrError').mockResolvedValue({ client: whm } as any);
    jest.spyOn(serverService, 'pickServer').mockResolvedValue(serverId as any);
    jest.spyOn(serverService, 'getAccountCount').mockResolvedValue({ count: 0 } as any);
    return { whm, serverId };
}

export async function createClient(extra: Record<string, unknown> = {}) {
    const user = await User.create({ name: 'Test Customer', email: `${unique()}@example.com`, password: 'Passw0rd!Test', role: 'client' } as any);
    const client = await Client.create({
        clientId: counter + Math.floor(Math.random() * 1e8),
        user: user._id,
        firstName: 'Test',
        lastName: 'Customer',
        contactEmail: user.email,
        ...extra,
    } as any);
    return { user, client };
}

export async function createInvoice(clientId: unknown, amount: number, options: { currency?: string; dueDate?: Date; meta?: any; orderId?: unknown } = {}) {
    return invoiceService.createInvoice(
        {
            clientId: clientId as any,
            orderId: options.orderId as any,
            currency: options.currency ?? 'BDT',
            dueDate: options.dueDate ?? daysFromNow(7),
            billedTo: { customerName: 'Test Customer', address: 'Dhaka', country: 'Bangladesh' },
            items: [{ type: 'HOSTING' as any, description: 'Hosting', amount, meta: options.meta }],
        } as any,
        { sendEmail: false }
    );
}

/** A running cPanel service that already exists on the fake server. */
export async function createHosting(clientId: unknown, world: { whm: FakeWhm; serverId: string }, extra: Record<string, unknown> = {}) {
    const username = `u${unique()}`;
    const service = await Service.create({
        serviceNumber: `SVC-${unique()}`,
        clientId,
        orderId: id(),
        orderItemId: id(),
        type: 'HOSTING',
        status: 'ACTIVE',
        billingCycle: 'monthly',
        currency: 'BDT',
        priceSnapshot: { setup: 0, recurring: 500, discount: 0, tax: 0, total: 500, currency: 'BDT' },
        nextDueDate: daysFromNow(3),
        ...extra,
    } as any);
    await HostingServiceDetails.create({
        serviceId: service._id,
        serverId: world.serverId,
        primaryDomain: `${username}.example.test`,
        controlPanel: 'CPANEL',
        packageId: 'starter',
        accountUsername: username,
        resourceLimits: { diskMb: 1, bandwidthMb: 1, inodeLimit: 1 },
    } as any);
    world.whm.accounts.set(username, { domain: `${username}.example.test`, suspended: service.status === 'SUSPENDED', password: 'x' });
    return { service, username };
}

export async function createProduct(extra: Record<string, unknown> = {}) {
    const price = (amount: number) => ({ price: amount, setupFee: 0, renewPrice: amount, enable: true });
    return Product.create({
        name: `Starter ${unique()}`,
        type: 'hosting',
        group: 'Shared',
        description: 'Test',
        paymentType: 'recurring',
        module: { name: 'cpanel', packageName: 'starter', serverGroup: 'default' },
        pricing: ['BDT', 'USD'].map((currency) => ({
            currency,
            monthly: price(500), quarterly: price(1400), semiAnnually: price(2700),
            annually: price(5000), biennially: price(9500), triennially: price(14000),
        })),
        ...extra,
    } as any);
}

export async function createTld(tld = '.com') {
    const year = { register: 1200, renew: 1500, transfer: 1300, enable: true };
    const pricing = ['BDT', 'USD'].map((currency) => ({ currency, '1': year, '2': year, '3': year }));
    return TLDModel.findOneAndUpdate({ tld }, { $setOnInsert: { tld, pricing } }, { upsert: true, new: true });
}

/** What SSLCommerz answers when we ask about a transaction. */
export function gatewayAnswers(tranId: string, amount: number, currency = 'BDT', status = 'VALID'): void {
    gatewayHttp.mockResolvedValue({
        APIConnect: 'DONE',
        element: [{ status, tran_id: tranId, amount: String(amount), currency_type: currency, currency_amount: String(amount), currency: 'BDT', val_id: `v-${tranId}` }],
    } as any);
}

/** Run follow-up work until nothing is left. */
export async function settle(): Promise<void> {
    for (let round = 0; round < 5; round += 1) {
        const done = (await eventBus.drain()) + (await provisioningWorker.processQueuedJobs()) + (await serviceActionWorker.processQueuedJobs());
        if (done === 0) return;
    }
}

export const fresh = async (doc: any): Promise<any> => doc.constructor.findById(doc._id).lean();
