import { cpanelModule } from './cpanel.module';
import { virtualizorModule } from './virtualizor.module';
import type { ServerModule, VpsServerModule } from './types';

/** To support a new kind of server, write its module and add it here. */
const modules: Record<string, ServerModule> = {
    [cpanelModule.type]: cpanelModule,
    [virtualizorModule.type]: virtualizorModule,
};

const vpsModules: Record<string, VpsServerModule> = { [virtualizorModule.type]: virtualizorModule };

/** Servers saved before the module type existed are cPanel. */
export const normalizeModuleType = (type: unknown): string => String(type || 'cpanel').trim().toLowerCase();

export function getServerModule(type: unknown): ServerModule {
    const key = normalizeModuleType(type);
    const found = Object.prototype.hasOwnProperty.call(modules, key) ? modules[key] : undefined;
    if (!found) throw new Error(`Server type "${key}" is not supported yet`);
    return found;
}

export function getVpsModule(type: unknown): VpsServerModule | null {
    const key = String(type || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(vpsModules, key) ? vpsModules[key] : null;
}
