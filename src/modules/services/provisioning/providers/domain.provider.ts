import { ServiceType } from '../../types/enums';
import type { IProvisioningProvider, ProvisioningContext, ProvisioningResult } from '../types';
import { DomainLifecycleStatus, DomainOperationType, DomainTransferStatus } from '../../models/domain-details.model';
import { DOMAIN_CONFIG } from '../../../domain/domain.config';
import { getEffectiveDefaultNameserversForProvision } from '../../../domain/domain-system-settings.service';
import { domainRegistrarService } from '../../../domain/registrar/domain-registrar.service';
import { buildRegistrant, buildStoredContact } from '../../../domain/registrant-contact.util';
import { openSecret, sealSecret } from '../../../../utils/encryption';
import logger from '../../../../utils/logger';
import { normalizeDomainFqdn } from '../../../domain/utils/domain-display';

export class DomainProvisioningProvider implements IProvisioningProvider {
    readonly type = ServiceType.DOMAIN;

    async provision(ctx: ProvisioningContext): Promise<ProvisioningResult> {
        const { orderItem, client } = ctx;
        const config = orderItem?.configSnapshot || {};
        const rawFqdn = String(config.domainName || '').trim() || 'unknown.com';
        const domainName = normalizeDomainFqdn(rawFqdn) || rawFqdn.toLowerCase();
        const isTransfer = orderItem?.actionType === 'TRANSFER';

        try {
            const fromOrder =
                Array.isArray(config.nameservers) && config.nameservers.length >= 2
                    ? (config.nameservers as string[]).map((n) => String(n).trim().toLowerCase()).filter(Boolean)
                    : [];
            const fallbackNs = await getEffectiveDefaultNameserversForProvision();
            const nameservers = fromOrder.length >= 2 ? fromOrder : fallbackNs.length >= 2 ? fallbackNs : [];
            const contacts = config.contacts && typeof config.contacts === 'object' ? config.contacts : undefined;

            // Register in the customer's name. An incomplete profile must not block a paid domain, so it
            // then uses the registrar account's default contact and says so on the domain record.
            const { contact: registrant, missing } = buildRegistrant(client);
            if (!registrant) {
                logger.warn(`[Domain] ${domainName}: customer profile is missing ${missing.join(', ')}; using the registrar default contact`);
            }
            const contactNote = registrant ? '' : ` (registrar default contact used, customer profile is missing: ${missing.join(', ')})`;
            const eppCode = openSecret(config.eppCode);

            let remoteId: string;
            let registrarName: string;
            if (isTransfer) {
                const res = await domainRegistrarService.transferDomain({
                    domain: domainName,
                    authCode: eppCode,
                    registrant,
                    currency: 'USD',
                }, config.registrar);
                remoteId = res.remoteId;
                registrarName = res.registrar;
            } else {
                const res = await domainRegistrarService.registerDomain({
                    domain: domainName,
                    years: config.years ?? config.period ?? 1,
                    registrant,
                    currency: 'USD',
                }, config.registrar);
                remoteId = res.remoteId;
                registrarName = res.registrar;
                if (nameservers.length >= 2) {
                    await domainRegistrarService.saveNameservers(domainName, nameservers, registrarName);
                }
            }

            const tld = (config.tld || '.com').toString().toLowerCase().replace(/^\./, '') || 'com';
            const sld = domainName.replace(new RegExp(`\\.${tld}$`, 'i'), '') || domainName.split('.')[0] || 'unknown';

            const storedContact = buildStoredContact(client);
            const details: Record<string, unknown> = {
                domainName,
                sld,
                tld,
                registrar: registrarName || DOMAIN_CONFIG.defaultRegistrar,
                operationType: isTransfer ? DomainOperationType.TRANSFER : DomainOperationType.REGISTER,
                transferStatus: isTransfer ? DomainTransferStatus.PENDING : undefined,
                lifecycleStatus: isTransfer
                    ? DomainLifecycleStatus.PENDING_TRANSFER
                    : DomainLifecycleStatus.PENDING_REGISTRATION,
                lifecycleReason: `${isTransfer ? 'Transfer requested' : 'Registration requested'}${contactNote}`,
                lifecycleUpdatedAt: new Date(),
                eppCodeEncrypted: isTransfer ? sealSecret(eppCode) : undefined,
                contacts: {
                    registrant: storedContact,
                    admin: storedContact,
                    tech: storedContact,
                    billing: storedContact,
                },
                contactsSameAsRegistrant: !contacts,
                nameservers,
                registrarLock: true,
                whoisPrivacy: false,
                dnssecEnabled: false,
                dnsManagementEnabled: false,
                emailForwardingEnabled: false,
                eppStatusCodes: [],
            };

            return {
                success: true,
                remoteId,
                providerName: registrarName || DOMAIN_CONFIG.defaultRegistrar,
                details,
            };
        } catch (err: any) {
            return {
                success: false,
                error: err?.message || 'Domain provisioning failed',
            };
        }
    }
}
