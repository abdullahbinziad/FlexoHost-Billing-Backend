if (!process.env.MONGODB_URI_TEST) {
    throw new Error('Set MONGODB_URI_TEST to a MongoDB replica set to run the integration tests');
}
Object.assign(process.env, {
    NODE_ENV: 'test',
    JWT_SECRET: 'integration-test-jwt-secret-0123456789',
    JWT_REFRESH_SECRET: 'integration-test-refresh-secret-0123456789',
    ENCRYPTION_KEY: 'integration-test-encryption-key-0123456789',
    SSLCOMMERZ_STORE_ID: 'teststore',
    SSLCOMMERZ_STORE_PASSWORD: 'testpass',
    SMTP_HOST: 'smtp.example.test',
    SMTP_USER: 'test',
    SMTP_PASSWORD: 'test',
    LOG_LEVEL: process.env.LOG_LEVEL || 'error',
});

// Nothing may leave the machine. Gateway answers come from each test.
jest.mock('nodemailer', () => ({
    __esModule: true,
    default: { createTransport: () => ({ sendMail: async () => ({ messageId: 'test' }), verify: async () => true }) },
    createTransport: () => ({ sendMail: async () => ({ messageId: 'test' }), verify: async () => true }),
}));
jest.mock('../../../src/modules/payment/utils/http.util', () => ({ __esModule: true, default: jest.fn() }));
// Printing needs a browser and is not what these tests are about.
jest.mock('../../../src/modules/invoice/pdf/invoice-pdf.service', () => ({
    getInvoicePdfBuffer: async () => Buffer.from('pdf'),
    generateInvoicePdf: async () => Buffer.from('pdf'),
}));
