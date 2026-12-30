import config from '../../config';
import { decrypt, encrypt, openSecret, sealSecret } from '../encryption';

describe('encryption', () => {
    const original = { jwt: config.jwt.secret, key: config.security.encryptionKey };
    afterEach(() => {
        config.jwt.secret = original.jwt;
        config.security.encryptionKey = original.key;
        config.security.previousEncryptionKeys = [];
    });

    it('still reads values after the JWT secret they were encrypted with is rotated', () => {
        config.security.encryptionKey = '';
        config.jwt.secret = 'old-jwt';
        const stored = encrypt('whm-token');

        config.security.encryptionKey = 'new-key';
        expect(decrypt(stored)).toBe('whm-token');

        config.jwt.secret = 'new-jwt';
        expect(() => decrypt(stored)).toThrow();
        config.security.previousEncryptionKeys = ['old-jwt'];
        expect(decrypt(stored)).toBe('whm-token');
    });

    it('seals secrets and reads older unsealed ones', () => {
        const sealed = sealSecret('EPP-1');
        expect(sealed).not.toContain('EPP-1');
        expect(sealSecret(sealed)).toBe(sealed);
        expect(openSecret(sealed)).toBe('EPP-1');
        expect(openSecret('EPP-1')).toBe('EPP-1');
        expect(openSecret('RVBQLTE=', (raw) => Buffer.from(raw, 'base64').toString())).toBe('EPP-1');
    });
});
