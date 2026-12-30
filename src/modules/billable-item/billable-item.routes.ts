import { Router } from 'express';
import billableItemController from './billable-item.controller';
import { protect, restrictTo } from '../../middlewares/auth';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';

const router = Router();

router.use(protect);
router.use(restrictTo('superadmin', 'admin', 'staff'));

router.post('/', staffCan('invoices:create'), billableItemController.create);
router.get('/', staffCan('invoices:list'), billableItemController.list);
router.get('/:id', staffCan('invoices:read'), billableItemController.getById);
router.patch('/:id', staffCan('invoices:update'), billableItemController.update);
router.delete('/:id', staffCan('invoices:delete'), billableItemController.delete);
router.post('/bulk/invoice-on-cron', staffCan('invoices:update'), billableItemController.bulkInvoiceOnCron);
router.post('/bulk/delete', staffCan('invoices:delete'), billableItemController.bulkDelete);

export default router;
