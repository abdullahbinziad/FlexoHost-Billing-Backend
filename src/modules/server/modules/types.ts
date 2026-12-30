/** Server document as plain object with its credentials decrypted. Never send it to a client. */
export interface ServerWithCredentials {
    _id: unknown;
    name?: string;
    hostname: string;
    ipAddress?: string;
    module: {
        type?: string;
        username?: string;
        password?: string;
        apiToken?: string;
        isSecure?: boolean;
        port?: number;
        rejectUnauthorized?: boolean;
    };
}

export interface ServerPackage {
    name: string;
    [key: string]: unknown;
}

/** What every server type must be able to do, whatever panel it runs. */
export interface ServerModule {
    readonly type: string;
    readonly label: string;
    testConnection(server: ServerWithCredentials): Promise<{ message: string; version?: string }>;
    getAccountCount(server: ServerWithCredentials): Promise<number>;
    listPackages(server: ServerWithCredentials): Promise<ServerPackage[]>;
}

export type VpsPowerAction = 'start' | 'stop' | 'restart' | 'poweroff';
export type VpsPowerState = 'running' | 'stopped' | 'suspended' | 'unknown';

export interface VpsInstance {
    remoteId: string;
    hostname: string;
    ipAddresses: string[];
}

export interface VpsPlan extends ServerPackage {
    planId: string;
    virt: string;
    cpuCores: number;
    ramMb: number;
    swapMb: number;
    diskGb: number;
    bandwidthGb: number;
    ipv4Count: number;
}

export interface CreateVpsInput {
    plan: VpsPlan;
    osTemplate: string;
    hostname: string;
    rootPassword: string;
    customer: { email: string; firstName?: string; lastName?: string };
}

/** A server module that sells virtual machines. */
export interface VpsServerModule extends ServerModule {
    listPackages(server: ServerWithCredentials): Promise<VpsPlan[]>;
    listOsTemplates(server: ServerWithCredentials): Promise<string[]>;
    createVps(server: ServerWithCredentials, input: CreateVpsInput): Promise<VpsInstance>;
    findVps(server: ServerWithCredentials, by: { hostname?: string; remoteId?: string }): Promise<VpsInstance | null>;
    getPowerState(server: ServerWithCredentials, remoteId: string): Promise<VpsPowerState>;
    power(server: ServerWithCredentials, remoteId: string, action: VpsPowerAction): Promise<void>;
    suspend(server: ServerWithCredentials, remoteId: string): Promise<void>;
    unsuspend(server: ServerWithCredentials, remoteId: string): Promise<void>;
    terminate(server: ServerWithCredentials, remoteId: string): Promise<void>;
}
