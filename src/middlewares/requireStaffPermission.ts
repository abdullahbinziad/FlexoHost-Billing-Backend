import { Response, NextFunction } from 'express';
import { AuthRequest } from './auth';
import { requirePermission } from './requirePermission';

/**
 * For routes shared by clients and staff. Staff need the permission; clients pass through
 * because the controller limits them to their own records.
 */
export const requireStaffPermission = (permission: string) => {
    const check = requirePermission(permission);
    return (req: AuthRequest, res: Response, next: NextFunction) => {
        if (req.user && req.user.role !== 'staff') return next();
        return check(req, res, next);
    };
};
