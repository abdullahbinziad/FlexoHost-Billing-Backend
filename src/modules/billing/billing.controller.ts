import { Request, Response } from 'express';
import type { AuthRequest } from '../../middlewares/auth';
import ApiError from '../../utils/apiError';
import ApiResponse from '../../utils/apiResponse';
import catchAsync from '../../utils/catchAsync';
import { getEffectiveClientId } from '../client-access-grant/effective-client';
import DomainEvent, { DomainEventStatus } from '../events/domain-event.model';
import { eventBus } from '../events/event-bus';
import Invoice from '../invoice/invoice.model';
import { walletService } from '../wallet/wallet.service';
import ReconciliationIssue from './reconciliation-issue.model';
import { settlementService } from './settlement.service';

const STAFF = ['admin', 'superadmin', 'staff'];

class BillingController {
    /** Own account credit, or a customer's when staff ask with ?clientId= */
    getWallet = catchAsync(async (req: Request, res: Response) => {
        const user = (req as AuthRequest).user!;
        const clientId = STAFF.includes(user.role)
            ? String(req.query.clientId || '')
            : await getEffectiveClientId(req, res, 'invoices');
        if (clientId === null) return;
        if (!/^[a-f\d]{24}$/i.test(clientId)) throw new ApiError(400, 'clientId is required');
        return ApiResponse.ok(res, 'Account credit retrieved', await walletService.getSummary(clientId));
    });

    payFromWallet = catchAsync(async (req: Request, res: Response) => {
        const user = (req as AuthRequest).user!;
        const invoiceId = String(req.body?.invoiceId || '');
        if (!/^[a-f\d]{24}$/i.test(invoiceId)) throw new ApiError(400, 'invoiceId is required');
        if (!STAFF.includes(user.role)) {
            const clientId = await getEffectiveClientId(req, res, 'invoices');
            if (clientId === null) return;
            if (!(await Invoice.exists({ _id: invoiceId, clientId }))) throw new ApiError(404, 'Invoice not found');
        }
        const result = await settlementService.payFromWallet(invoiceId, user._id?.toString());
        return ApiResponse.ok(res, 'Account credit applied', {
            invoiceId,
            status: result.invoice.status,
            applied: result.applied,
            balanceDue: result.invoice.balanceDue,
        });
    });

    listIssues = catchAsync(async (req: Request, res: Response) => {
        const status = req.query.status === 'RESOLVED' ? 'RESOLVED' : 'OPEN';
        const issues = await ReconciliationIssue.find({ status }).sort({ createdAt: -1 }).limit(200).lean();
        return ApiResponse.ok(res, 'Billing check retrieved', issues);
    });

    listEvents = catchAsync(async (req: Request, res: Response) => {
        const status = Object.values(DomainEventStatus).find((value) => value === req.query.status);
        const events = await DomainEvent.find(status ? { status } : { status: { $ne: DomainEventStatus.DONE } })
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();
        return ApiResponse.ok(res, 'Billing events retrieved', events);
    });

    retryEvent = catchAsync(async (req: Request, res: Response) => {
        const event = await eventBus.retry(req.params.eventId);
        if (!event) throw new ApiError(404, 'No failed event with this id');
        return ApiResponse.ok(res, 'Event queued again', event);
    });
}

export default new BillingController();
