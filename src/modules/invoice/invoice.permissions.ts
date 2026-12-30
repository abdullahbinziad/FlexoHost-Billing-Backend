import { Response, NextFunction } from 'express';
import { AuthRequest } from '../../middlewares/auth';
import { requireStaffPermission } from '../../middlewares/requireStaffPermission';

/** A bulk action needs the same permission as doing it on one invoice. */
export const requireBulkInvoicePermission = (req: AuthRequest, res: Response, next: NextFunction) => {
    const permission = req.body?.action === 'send_reminder' ? 'invoices:send_reminder' : 'invoices:update_status';
    return requireStaffPermission(permission)(req, res, next);
};
