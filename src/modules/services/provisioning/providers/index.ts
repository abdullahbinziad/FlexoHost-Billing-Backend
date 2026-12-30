import { provisioningProviderRegistry } from '../provider-registry';
import { DomainProvisioningProvider } from './domain.provider';
import { HostingProvisioningProvider } from './hosting.provider';

/**
 * Register the provisioning providers that talk to a real system.
 * VPS, SSL, email and license have no real integration yet (their providers only return fake
 * data), so they are left out and those orders are set up manually by staff.
 * Call once at app bootstrap (e.g. from services module index or app.ts).
 */
export function registerProvisioningProviders(): void {
    provisioningProviderRegistry.register(new DomainProvisioningProvider());
    provisioningProviderRegistry.register(new HostingProvisioningProvider());
}

export { DomainProvisioningProvider } from './domain.provider';
export { HostingProvisioningProvider } from './hosting.provider';
export { VpsProvisioningProvider } from './vps.provider';
export { EmailProvisioningProvider } from './email.provider';
export { LicenseProvisioningProvider } from './license.provider';
