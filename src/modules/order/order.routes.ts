import express from 'express';
import { orderController } from './order.controller';
import { protect, restrictTo } from '../../middlewares/auth';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';
import { validate } from '../../middlewares/validate';
import { bulkOrderIdsValidation, bulkSendMessageValidation } from './order.validation';

const router = express.Router();

router.get('/config', protect, orderController.getOrderConfig);

router.post(
    '/',
    protect,
    staffCan('orders:create'),
    orderController.createOrder
);

router.get(
    '/',
    protect,
    staffCan('orders:list'),
    orderController.getOrders
);

// Bulk actions - must be before /:id to avoid "bulk" being matched as id
router.post(
    '/bulk/accept',
    protect,
    restrictTo('superadmin', 'admin', 'staff'),
    validate(bulkOrderIdsValidation),
    staffCan('orders:update_status'),
    orderController.bulkAcceptOrders
);
router.post(
    '/bulk/cancel',
    protect,
    restrictTo('superadmin', 'admin', 'staff'),
    validate(bulkOrderIdsValidation),
    staffCan('orders:update_status'),
    orderController.bulkCancelOrders
);
router.post(
    '/bulk/delete',
    protect,
    restrictTo('superadmin', 'admin', 'staff'),
    validate(bulkOrderIdsValidation),
    staffCan('orders:update_status'),
    orderController.bulkDeleteOrders
);
router.post(
    '/bulk/send-message',
    protect,
    restrictTo('superadmin', 'admin', 'staff'),
    validate(bulkSendMessageValidation),
    staffCan('clients:send_email'),
    orderController.bulkSendMessage
);

router.get(
    '/:id',
    protect,
    staffCan('orders:read'),
    orderController.getOrder
);

router.patch(
    '/:id/status',
    protect,
    staffCan('orders:update_status'),
    orderController.updateOrderStatus
);

router.post(
    '/:id/run-module-create',
    protect,
    staffCan('orders:run_module_create'),
    orderController.runModuleCreate
);

export default router;