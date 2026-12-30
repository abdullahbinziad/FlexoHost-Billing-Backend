import { Request, Response } from 'express';
import ApiError from '../../../utils/apiError';
import logger from '../../../utils/logger';
import { auditLogSafe } from '../../activity-log/activity-log.service';
import { requireClientAccess } from '../../client-access-grant/require-client-access';
import { VPS_POWER_ACTIONS, vpsService } from '../core/vps.service';

type Handler = (clientId: string, serviceId: string, req: Request) => Promise<Record<string, unknown>>;

const withVpsAccess = (requiredPermission: 'view' | 'manage', handler: Handler) =>
    async (req: Request, res: Response): Promise<void> => {
        const { clientId, serviceId } = req.params;
        try {
            const access = await requireClientAccess(req, res, clientId, { serviceId, requiredPermission });
            if (!access) return;
            res.status(200).json({ success: true, data: await handler(access.clientId, serviceId, req) });
        } catch (error: any) {
            logger.warn(`[VPS] ${req.method} ${req.path} failed: ${error?.message || error}`);
            // Other errors describe our servers, which is for staff only.
            const isForCustomer = error instanceof ApiError;
            res.status(isForCustomer ? error.statusCode : 502).json({
                success: false,
                message: isForCustomer
                    ? error.message
                    : 'The VPS panel could not complete the request. Please try again or contact support.',
            });
        }
    };

function audit(req: Request, clientId: string, serviceId: string, message: string, type: 'vps_rebooted' | 'other'): void {
    auditLogSafe({
        message,
        type,
        category: 'service',
        actorType: 'user',
        actorId: (req as any).user?._id?.toString?.(),
        source: 'manual',
        targetType: 'service',
        targetId: serviceId,
        clientId,
        serviceId,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
    });
}

export const getVpsStatus = withVpsAccess('view', (clientId, serviceId) => vpsService.getStatus(clientId, serviceId));

export const powerVps = withVpsAccess('manage', async (clientId, serviceId, req) => {
    const action = VPS_POWER_ACTIONS.find((a) => a === req.body?.action);
    if (!action) throw new ApiError(400, `action must be one of: ${VPS_POWER_ACTIONS.join(', ')}`);
    await vpsService.power(clientId, serviceId, action);
    audit(req, clientId, serviceId, `VPS ${action} requested`, action === 'restart' ? 'vps_rebooted' : 'other');
    return { action };
});

export const revealVpsRootPassword = withVpsAccess('manage', async (clientId, serviceId, req) => {
    const password = await vpsService.revealRootPassword(clientId, serviceId);
    audit(req, clientId, serviceId, 'VPS root password viewed', 'other');
    return { password };
});
