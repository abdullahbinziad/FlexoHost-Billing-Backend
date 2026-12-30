import { Router, type Request, type Response } from 'express';
import { protect, restrictTo } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/requirePermission';
import { validate } from '../../middlewares/validate';
import ApiResponse from '../../utils/apiResponse';
import catchAsync from '../../utils/catchAsync';
import { body } from 'express-validator';
import { serverGroupService } from './server-group.service';

const router = Router();

const validateGroup = validate([
    body('name').optional().isString(),
    body('fillType').optional().isIn(['least-full', 'fill-until-full']),
    body('servers').optional().isArray(),
    body('servers.*').isMongoId(),
]);

router.use(protect, restrictTo('admin', 'superadmin'));

router.get('/', requirePermission('servers:list'), catchAsync(async (_req: Request, res: Response) => {
    ApiResponse.success(res, 200, 'Server groups retrieved', await serverGroupService.list());
}));

router.post('/', requirePermission('servers:update'), validateGroup, catchAsync(async (req: Request, res: Response) => {
    ApiResponse.created(res, 'Server group created', await serverGroupService.create(req.body));
}));

router.put('/:id', requirePermission('servers:update'), validateGroup, catchAsync(async (req: Request, res: Response) => {
    ApiResponse.success(res, 200, 'Server group updated', await serverGroupService.update(req.params.id, req.body));
}));

router.delete('/:id', requirePermission('servers:update'), catchAsync(async (req: Request, res: Response) => {
    await serverGroupService.remove(req.params.id);
    ApiResponse.success(res, 200, 'Server group deleted', null);
}));

export default router;
