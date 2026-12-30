import { Router } from 'express';
import { protect, restrictTo } from '../../middlewares/auth';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';
import { dashboardController } from './dashboard.controller';

const router = Router();
router.use(protect);
router.use(restrictTo('admin', 'staff', 'superadmin'));

router.get('/daily-actions', staffCan('dashboard:daily_actions'), dashboardController.getDailyActions);
router.get('/daily-actions/details', staffCan('dashboard:daily_actions_details'), dashboardController.getDailyActionDetails);

export default router;
