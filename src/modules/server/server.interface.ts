import mongoose, { Document, Model } from 'mongoose';

export interface INameServer {
    ns1: string;
    ns1Ip?: string;
    ns2: string;
    ns2Ip?: string;
    ns3?: string;
    ns3Ip?: string;
    ns4?: string;
    ns4Ip?: string;
    ns5?: string;
    ns5Ip?: string;
}

export interface IServerModule {
    /** A key of the server module registry, e.g. 'cpanel' or 'virtualizor' */
    type: string;
    username: string;
    password?: string;
    apiToken?: string;
    isSecure: boolean;
    port: number;
    isPortOverride?: boolean;
    /** False accepts a self-signed certificate. */
    rejectUnauthorized?: boolean;
}

export interface IServer {
    name: string;
    hostname: string;
    ipAddress?: string;
    assignedIpAddresses?: string; // Stored as newline separated string based on payload
    monthlyCost: number;
    datacenter?: string;
    maxAccounts: number;
    statusAddress?: string;
    isEnabled: boolean;

    location: string;
    /** @deprecated Use groups. Kept for DB backward compatibility. */
    group?: string;
    /** A server can belong to multiple groups */
    /** Names of ServerGroup documents. */
    groups: string[];

    nameservers: INameServer;
    module: IServerModule;
    accessControl: 'unrestricted' | 'restricted';

    lastConnectionCheckAt?: Date;
    lastConnectionStatus?: 'success' | 'failed' | null;
    /** Last known cPanel account count from WHM (display only; provisioning uses live getWhmAccountCount). */
    accountCount?: number;
    accountCountSyncedAt?: Date;
    /** Last synced WHM package names from this server. */
    whmPackages?: string[];
    whmPackagesSyncedAt?: Date;
    createdBy?: mongoose.Types.ObjectId;

    createdAt?: Date;
    updatedAt?: Date;
}

export interface IServerDocument extends IServer, Document {
    createdAt: Date;
    updatedAt: Date;
}

export interface IServerModel extends Model<IServerDocument> { }
