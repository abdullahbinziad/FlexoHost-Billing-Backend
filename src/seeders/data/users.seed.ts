import crypto from 'crypto';
import { USER_ROLES } from '../../modules/user/user.const';

/**
 * Passwords are never stored in the code. Set SEED_*_PASSWORD, or a random one is generated and
 * printed once by the seeder. Demo accounts are only created outside production.
 */
const seedPassword = (envName: string): string => process.env[envName] || crypto.randomBytes(12).toString('base64url');

const adminUsers = [
    {
        firstName: 'Super',
        lastName: 'Admin',
        email: process.env.SEED_SUPERADMIN_EMAIL || 'superadmin@gmail.com',
        password: seedPassword('SEED_SUPERADMIN_PASSWORD'),
        role: USER_ROLES.SUPERADMIN,
        verified: true,
        active: true,
        phone: '+1234567888',
        address: {
            street: '1 Super Admin Lane',
            city: 'Admin City',
            state: 'Admin State',
            country: 'USA',
            postCode: '00001',
        },
    },
    {
        firstName: 'Admin',
        lastName: 'User',
        email: process.env.SEED_ADMIN_EMAIL || 'admin@gmail.com',
        password: seedPassword('SEED_ADMIN_PASSWORD'),
        role: USER_ROLES.ADMIN,
        verified: true,
        active: true,
        phone: '+1234567890',
        address: {
            street: '123 Admin Street',
            city: 'Admin City',
            state: 'Admin State',
            country: 'USA',
            postCode: '12345',
        },
    },
];

const demoUsers = [
    {
        firstName: 'Moderator',
        lastName: 'User',
        email: 'moderator@example.com',
        password: seedPassword('SEED_DEMO_PASSWORD'),
        role: USER_ROLES.MODERATOR,
        verified: true,
        active: true,
        phone: '+1234567891',
        address: {
            street: '456 Moderator Avenue',
            city: 'Moderator City',
            state: 'Moderator State',
            country: 'USA',
            postCode: '23456',
        },
    },
    {
        firstName: 'Test',
        lastName: 'User',
        email: 'user@example.com',
        password: seedPassword('SEED_DEMO_PASSWORD'),
        role: USER_ROLES.USER,
        verified: true,
        active: true,
        phone: '+1234567892',
        address: {
            street: '789 User Boulevard',
            city: 'User City',
            state: 'User State',
            country: 'USA',
            postCode: '34567',
        },
    },
    {
        firstName: 'John',
        lastName: 'Doe',
        email: 'john.doe@example.com',
        password: seedPassword('SEED_DEMO_PASSWORD'),
        role: USER_ROLES.USER,
        verified: false,
        active: true,
        phone: '+1234567893',
    },
    {
        firstName: 'Jane',
        lastName: 'Smith',
        email: 'jane.smith@example.com',
        password: seedPassword('SEED_DEMO_PASSWORD'),
        role: USER_ROLES.USER,
        verified: true,
        active: true,
        phone: '+1234567894',
    },
];

export const defaultUsers =
    process.env.NODE_ENV === 'production' ? adminUsers : [...adminUsers, ...demoUsers];
