import SslCommerzPayment from '../gateways/sslcommerz';
import httpCall from '../utils/http.util';
import paymentService from '../payment.service';
import Invoice from '../../invoice/invoice.model';
import {
    assertSameTransaction,
    invoiceIdFromTransactionId,
    isGatewaySuccessStatus,
    pickGatewayTransaction,
    resolvePaidAmount,
} from '../verified-payment.util';

jest.mock('../utils/http.util');
const gatewayHttp = httpCall as jest.MockedFunction<typeof httpCall>;
const INVOICE_ID = '64b000000000000000000001';

describe('payment callback', () => {
    let findInvoice: jest.SpyInstance;

    beforeEach(() => {
        gatewayHttp.mockReset();
        // The rejected-payment branch looks the invoice up for its audit log; keep it off the database.
        const lookup: any = { select: () => ({ lean: async () => null }), then: (done: any) => done(null) };
        findInvoice = jest.spyOn(Invoice, 'findById').mockReturnValue(lookup);
        jest.spyOn(require('../../notification/admin-alert.service').adminAlertService, 'notify').mockResolvedValue(undefined);
        jest.spyOn(require('../../activity-log/activity-log.service'), 'auditLogSafe').mockReturnValue(undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    const forged = { status: 'VALID', tran_id: `TRX_${INVOICE_ID}_1`, value_a: INVOICE_ID, amount: '1000', currency: 'BDT' };

    it('rejects a forged VALID status when the gateway does not know the payment', async () => {
        gatewayHttp.mockResolvedValue({ APIConnect: 'DONE', element: [{ tran_id: forged.tran_id, status: 'INVALID' }] });
        await expect(paymentService.handlePaymentSuccess(forged)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('rejects when the gateway cannot be reached', async () => {
        gatewayHttp.mockRejectedValue(new Error('network'));
        await expect(paymentService.handlePaymentSuccess(forged)).rejects.toMatchObject({ statusCode: 502 });
        await expect(paymentService.handlePaymentSuccess({ ...forged, val_id: 'x' })).rejects.toMatchObject({ statusCode: 502 });
        expect(findInvoice).not.toHaveBeenCalled();
    });

    it('rejects a callback without any gateway reference', async () => {
        await expect(paymentService.handlePaymentSuccess({ status: 'VALID', value_a: INVOICE_ID })).rejects.toMatchObject({ statusCode: 400 });
        expect(gatewayHttp).not.toHaveBeenCalled();
    });

    it('uses the invoice from the verified payment, not from the callback', async () => {
        gatewayHttp.mockResolvedValue({ status: 'VALID', tran_id: forged.tran_id, amount: '10', currency: 'BDT' });
        const other = '64b000000000000000000002';
        await expect(paymentService.handlePaymentSuccess({ ...forged, val_id: 'v', value_a: other })).rejects.toMatchObject({ statusCode: 404 });
        expect(findInvoice).toHaveBeenCalledWith(INVOICE_ID);
    });

    it('does not let val_id override the store credentials', async () => {
        gatewayHttp.mockResolvedValue({});
        await new SslCommerzPayment('mystore', 'pass').validate({ val_id: 'a&store_id=evil&store_passwd=p#' });
        const url = new URL(gatewayHttp.mock.calls[0][0].url);
        expect(url.searchParams.getAll('store_id')).toEqual(['mystore']);
    });
});

describe('verified payment helpers', () => {
    it('accepts only confirmed statuses', () => {
        expect(['VALID', 'validated'].every(isGatewaySuccessStatus)).toBe(true);
        expect(['FAILED', 'PENDING', 'INVALID_TRANSACTION', '', undefined].some(isGatewaySuccessStatus)).toBe(false);
    });

    it('picks the successful attempt', () => {
        expect(pickGatewayTransaction({ element: [{ status: 'FAILED' }, { status: 'VALID', val_id: '2' }] })).toMatchObject({ val_id: '2' });
        expect(pickGatewayTransaction({ element: [] })).toBeNull();
    });

    it('reads the invoice id and guards the transaction id', () => {
        expect(invoiceIdFromTransactionId(`TRX_${INVOICE_ID}_17`)).toBe(INVOICE_ID);
        expect(invoiceIdFromTransactionId('FAKE123')).toBe('');
        expect(() => assertSameTransaction('A', 'B')).toThrow();
        expect(() => assertSameTransaction('A', undefined)).not.toThrow();
    });

    it('uses the requested amount for foreign currency and the BDT amount otherwise', () => {
        const usd = { amount: '1200', currency: 'BDT', currency_type: 'USD', currency_amount: '10.00', store_amount: '1170' };
        expect(resolvePaidAmount(usd, 'USD')).toEqual({ amount: '10.00', currency: 'USD' });
        expect(resolvePaidAmount({ amount: '1000', currency: 'BDT', store_amount: '975' }, 'BDT')).toEqual({ amount: '1000', currency: 'BDT' });
        expect(resolvePaidAmount(usd, 'EUR').currency).toBe('BDT');
    });
});
