export interface HostingAccountRequest {
    domain: string;
    packageId: string;
    serverLocation?: string;
}

export interface IHostingPanelProvider {
    createAccount(req: HostingAccountRequest): Promise<{ remoteId: string, username: string, ip: string, nameservers: string[] }>;
    suspendAccount(remoteId: string, reason?: string): Promise<boolean>;
    unsuspendAccount(remoteId: string): Promise<boolean>;
    terminateAccount(remoteId: string): Promise<boolean>;
}

export interface EmailTenantRequest {
    domain: string;
    mailboxCount: number;
}

export interface IEmailProvider {
    createTenantOrPlan(req: EmailTenantRequest): Promise<{ remoteId: string }>;
    suspendPlan(remoteId: string): Promise<boolean>;
    restorePlan(remoteId: string): Promise<boolean>;
    cancelPlan(remoteId: string): Promise<boolean>;
}

export interface LicenseIssueRequest {
    productName: string;
}

export interface ILicenseProvider {
    issueLicense(req: LicenseIssueRequest): Promise<{ remoteId: string, licenseKey: string }>;
    disableLicense(remoteId: string): Promise<boolean>;
    enableLicense(remoteId: string): Promise<boolean>;
}
