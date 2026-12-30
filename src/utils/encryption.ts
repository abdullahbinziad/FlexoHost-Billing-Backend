import crypto from 'crypto';
import config from '../config';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;

function getEncryptionKey(): Buffer {
    const secret =
        (config.security.encryptionKey && config.security.encryptionKey.trim()) ||
        config.jwt.secret ||
        'fallback-do-not-use-in-production';
    if (secret === 'fallback-do-not-use-in-production' && config.env === 'production') {
        throw new Error('ENCRYPTION_KEY or JWT_SECRET must be set in production');
    }
    if (secret === 'fallback-do-not-use-in-production') {
        console.warn('Encryption: set ENCRYPTION_KEY or JWT_SECRET for production');
    }
    return deriveKey(secret);
}

/**
 * Encrypt a string (e.g. WHM API token). Safe for DB storage.
 */
export function encrypt(plainText: string): string {
    if (!plainText) return '';
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

function deriveKey(secret: string): Buffer {
    return crypto.scryptSync(secret, 'whm-token-salt', KEY_LENGTH);
}

/**
 * Keys to try when decrypting: the current key first, then the JWT secret (used before
 * ENCRYPTION_KEY was set) and any ENCRYPTION_KEY_PREVIOUS, so keys can be rotated safely.
 */
function* decryptionKeys(): Generator<Buffer> {
    yield getEncryptionKey();
    if (config.jwt.secret) yield deriveKey(config.jwt.secret);
    for (const secret of config.security.previousEncryptionKeys) yield deriveKey(secret);
}

/**
 * Decrypt a string stored by encrypt().
 */
export function decrypt(cipherText: string): string {
    if (!cipherText) return '';
    const buf = Buffer.from(cipherText, 'base64');
    const iv = buf.subarray(0, IV_LENGTH);
    const authTag = buf.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
    const encrypted = buf.subarray(IV_LENGTH + AUTH_TAG_LENGTH);
    let lastError: unknown;
    for (const key of decryptionKeys()) {
        try {
            const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
            decipher.setAuthTag(authTag);
            return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
        } catch (error) {
            lastError = error; // GCM rejects a wrong key, so trying the next one is safe
        }
    }
    throw lastError;
}

const SEALED_PREFIX = 'enc:v1:';

/** Encrypt a value and mark it, so readers can tell it from older unencrypted data. */
export function sealSecret(value: unknown): string | undefined {
    const plain = typeof value === 'string' ? value.trim() : '';
    if (!plain) return undefined;
    return plain.startsWith(SEALED_PREFIX) ? plain : SEALED_PREFIX + encrypt(plain);
}

/** Read a sealSecret() value. Older values go through `readLegacy` (default: stored as plain text). */
export function openSecret(value: unknown, readLegacy: (raw: string) => string = (raw) => raw): string {
    if (typeof value !== 'string' || !value) return '';
    return value.startsWith(SEALED_PREFIX) ? decrypt(value.slice(SEALED_PREFIX.length)) : readLegacy(value);
}

/**
 * Returns true if the value looks like an encrypted blob (base64 with expected length).
 */
export function isEncrypted(value: string): boolean {
    if (!value || typeof value !== 'string') return false;
    try {
        const buf = Buffer.from(value, 'base64');
        return buf.length >= IV_LENGTH + AUTH_TAG_LENGTH;
    } catch {
        return false;
    }
}
