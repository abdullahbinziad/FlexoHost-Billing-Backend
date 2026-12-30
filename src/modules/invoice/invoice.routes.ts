import { Router } from 'express';
import invoiceController from './invoice.controller';
import { protect, restrictTo } from '../../middlewares/auth';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';
import { requireBulkInvoicePermission } from './invoice.permissions';

const router = Router();

// Protect all routes
router.use(protect);

// Routes
router.post('/', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:create'), invoiceController.createInvoice);
router.get('/', restrictTo('superadmin', 'admin', 'staff', 'user', 'client'), staffCan('invoices:list'), invoiceController.getAllInvoices); // Users see their own? Need scope logic in service usually
router.get('/stats', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:stats'), invoiceController.getDashboardStats);
router.post('/bulk-action', restrictTo('superadmin', 'admin', 'staff'), requireBulkInvoicePermission, invoiceController.bulkAction);
router.get('/:id/pdf', restrictTo('superadmin', 'admin', 'staff', 'user', 'client'), staffCan('invoices:read'), invoiceController.getInvoicePdf);
router.get('/:id', restrictTo('superadmin', 'admin', 'staff', 'user', 'client'), staffCan('invoices:read'), invoiceController.getInvoice);
router.patch('/:id/status', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:update_status'), invoiceController.updateStatus);
router.patch('/:id', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:update'), invoiceController.updateInvoice);
router.delete('/:id', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:delete'), invoiceController.deleteInvoice);
router.post('/:id/send-reminder', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:send_reminder'), invoiceController.sendReminder);
router.post('/:id/payments', restrictTo('superadmin', 'admin', 'staff'), staffCan('invoices:add_payment'), invoiceController.addPayment);

export default router;
