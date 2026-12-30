import { Router } from 'express';
import { protect, restrictTo } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';
import billingController from './billing.controller';

const router = Router();
router.use(protect);

const staffOnly = restrictTo('superadmin', 'admin', 'staff');

router.get('/wallet', staffCan('invoices:read'), billingController.getWallet);
router.post('/wallet/pay', staffCan('invoices:add_payment'), billingController.payFromWallet);

router.get('/reconciliation', staffOnly, requirePermission('dashboard:automation'), billingController.listIssues);
router.get('/events', staffOnly, requirePermission('dashboard:automation'), billingController.listEvents);
router.post('/events/:eventId/retry', staffOnly, requirePermission('dashboard:automation'), billingController.retryEvent);

export default router;
