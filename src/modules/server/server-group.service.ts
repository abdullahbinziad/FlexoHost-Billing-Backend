import mongoose from 'mongoose';
import ApiError from '../../utils/apiError';
import Product from '../product/product.model';
import ServerGroup, { type IServerGroup } from './server-group.model';
import Server from './server.model';
import { getServerGroupNames, parseServerGroups, type FillType } from './server-picker';

/** Group names that were fixed in the code before groups could be managed. */
const ORIGINAL_GROUPS = ['Web Hosting', 'BDIX Hosting', 'Turbo Hosting', 'Ecommerce Hosting', 'VPS', 'BDIX Vps'];

interface GroupInput {
    name?: string;
    fillType?: FillType;
    /** Ids of the servers that belong to the group */
    servers?: string[];
}

class ServerGroupService {
    /** First start after groups became editable: create the ones already in use. */
    async ensureGroups(): Promise<void> {
        if (await ServerGroup.exists({})) return;
        const servers = await Server.find().select('groups group').lean<any[]>();
        const names = new Set([...ORIGINAL_GROUPS, ...servers.flatMap(getServerGroupNames)]);
        await ServerGroup.insertMany(Array.from(names).map((name) => ({ name })), { ordered: false });
    }

    async list(): Promise<Array<{ id: string; name: string; fillType: FillType; servers: string[] }>> {
        const [groups, servers] = await Promise.all([
            ServerGroup.find().sort({ createdAt: 1, _id: 1 }).lean<any[]>(),
            Server.find().select('groups group').lean<any[]>(),
        ]);
        return groups.map((group) => ({
            id: String(group._id),
            name: group.name,
            fillType: group.fillType,
            servers: servers.filter((s) => getServerGroupNames(s).includes(group.name)).map((s) => String(s._id)),
        }));
    }

    async create({ name, fillType, servers }: GroupInput) {
        const trimmed = String(name || '').trim();
        if (!trimmed || trimmed.includes(',')) throw new ApiError(400, 'Group name is required and cannot contain a comma');
        if (await ServerGroup.exists({ name: trimmed })) throw new ApiError(409, 'A group with this name already exists');
        const group = await ServerGroup.create({ name: trimmed, fillType });
        if (servers) await this.setMembers(trimmed, servers);
        return this.getOne(String(group._id));
    }

    /** The name cannot change, because servers, products and past orders refer to it. */
    async update(id: string, { name, fillType, servers }: GroupInput) {
        const group = await this.find(id);
        if (name !== undefined && String(name).trim() !== group.name) {
            throw new ApiError(400, 'A server group cannot be renamed. Create a new group instead.');
        }
        if (fillType) group.fillType = fillType;
        await group.save();
        if (servers) await this.setMembers(group.name, servers);
        return this.getOne(id);
    }

    async remove(id: string): Promise<void> {
        const group = await this.find(id);
        const [servers, products] = await Promise.all([
            Server.find().select('groups group').lean<any[]>(),
            Product.find().select('module.serverGroup').lean<any[]>(),
        ]);
        const serverCount = servers.filter((s) => getServerGroupNames(s).includes(group.name)).length;
        const productCount = products.filter((p) => parseServerGroups(p.module?.serverGroup).includes(group.name)).length;
        if (serverCount + productCount > 0) {
            throw new ApiError(409, `This group is used by ${serverCount} server(s) and ${productCount} product(s). Move them first.`);
        }
        await group.deleteOne();
    }

    async assertGroupsExist(names: string[]): Promise<void> {
        const known = new Set((await ServerGroup.find({ name: { $in: names } }).select('name').lean()).map((g) => g.name));
        const missing = names.filter((name) => !known.has(name));
        if (missing.length > 0) throw new ApiError(400, `Unknown server group: ${missing.join(', ')}`);
    }

    async getFillType(groups: string[]): Promise<FillType> {
        if (groups.length === 0) return 'least-full';
        const group = await ServerGroup.findOne({ name: groups[0] }).select('fillType').lean();
        return group?.fillType ?? 'least-full';
    }

    private async find(id: string): Promise<IServerGroup> {
        const group = mongoose.isValidObjectId(id) ? await ServerGroup.findById(id) : null;
        if (!group) throw new ApiError(404, 'Server group not found');
        return group;
    }

    private async getOne(id: string) {
        return (await this.list()).find((group) => group.id === id);
    }

    private async setMembers(name: string, serverIds: string[]): Promise<void> {
        const wanted = new Set(serverIds.map(String));
        const servers = await Server.find().select('name groups group').lean<any[]>();
        const changes = servers.flatMap((server) => {
            const current = getServerGroupNames(server);
            const isMember = current.includes(name);
            if (wanted.has(String(server._id)) === isMember) return [];
            const groups = isMember ? current.filter((g) => g !== name) : [...current, name];
            // A server without a group would accept orders of every group.
            if (groups.length === 0) {
                throw new ApiError(400, `"${server.name}" is in no other group. Add it to another group first.`);
            }
            return [{ id: server._id, groups }];
        });
        for (const { id, groups } of changes) {
            await Server.updateOne({ _id: id }, { $set: { groups }, $unset: { group: 1 } });
        }
    }
}

export const serverGroupService = new ServerGroupService();
