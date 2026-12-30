import type { RegistrarContact } from './registrar/registrar.types';
import type { IDomainContact } from '../services/models/domain-details.model';

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

let countryCodes: Map<string, string> | undefined;

/** Turn "Bangladesh" or "bd" into the ISO code registrars expect. Empty when unknown. */
export function toCountryCode(country: unknown): string {
    const value = clean(country).toLowerCase();
    if (!value) return '';
    if (!countryCodes) {
        countryCodes = new Map();
        const names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
        for (let a = 65; a <= 90; a++) {
            for (let b = 65; b <= 90; b++) {
                const code = String.fromCharCode(a, b);
                const name = names.of(code);
                if (!name) continue;
                countryCodes.set(code.toLowerCase(), code);
                if (!countryCodes.has(name.toLowerCase())) countryCodes.set(name.toLowerCase(), code);
            }
        }
        countryCodes.set('usa', 'US');
        countryCodes.set('uk', 'GB');
    }
    return countryCodes.get(value) ?? '';
}

/** Two-digit calling codes; 1 and 7 are single digit, everything else has three digits. */
const TWO_DIGIT_CALLING_CODES = /^(2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])/;

/** Split a phone number into calling code and national number. Null when it cannot be told apart. */
export function splitPhone(phone: unknown, countryCode: string): { phonecc: string; phonenum: string } | null {
    const raw = clean(phone);
    let digits = raw.replace(/\D/g, '');
    let international = raw.startsWith('+');
    if (!international && digits.startsWith('00')) {
        digits = digits.slice(2);
        international = true;
    }
    if (!international && countryCode === 'BD') {
        // 01XXXXXXXXX, 1XXXXXXXXX or 8801XXXXXXXXX
        const mobile = /^(?:880|0)?(1\d{9})$/.exec(digits);
        return mobile ? { phonecc: '880', phonenum: mobile[1] } : null;
    }
    if (!international || digits.length < 8 || digits.length > 15) return null;
    const length = /^[17]/.test(digits) ? 1 : TWO_DIGIT_CALLING_CODES.test(digits) ? 2 : 3;
    return { phonecc: digits.slice(0, length), phonenum: digits.slice(length).replace(/^0/, '') };
}

/**
 * Registrant details for the domain owner, built from the customer's profile.
 * `missing` lists what the customer still has to fill in; then `contact` is undefined.
 */
export function buildRegistrant(client: any): { contact?: RegistrarContact; missing: string[] } {
    const address = client?.address || {};
    const country = toCountryCode(address.country);
    const phone = splitPhone(client?.phoneNumber, country);
    const contact: RegistrarContact = {
        name: `${clean(client?.firstName)} ${clean(client?.lastName)}`.trim(),
        organization: clean(client?.companyName) || undefined,
        email: clean(client?.contactEmail),
        phonecc: phone?.phonecc,
        phonenum: phone?.phonenum,
        address1: clean(address.street),
        city: clean(address.city),
        state: clean(address.state) || undefined,
        zip: clean(address.postCode),
        country,
    };
    const required: Array<[string, unknown]> = [
        ['name', contact.name],
        ['email', contact.email],
        ['phone', contact.phonenum],
        ['address', contact.address1],
        ['city', contact.city],
        ['postcode', contact.zip],
        ['country', contact.country],
    ];
    const missing = required.filter(([, value]) => !value).map(([label]) => label);
    return missing.length ? { missing } : { contact, missing };
}

/** Contact stored with the domain. Every field is required there, so gaps are written as "N/A". */
export function buildStoredContact(client: any): IDomainContact {
    const address = client?.address || {};
    const orNa = (value: unknown) => clean(value) || 'N/A';
    return {
        firstName: orNa(client?.firstName),
        lastName: orNa(client?.lastName),
        email: orNa(client?.contactEmail),
        phone: orNa(client?.phoneNumber),
        address1: orNa(address.street),
        city: orNa(address.city),
        state: orNa(address.state),
        postcode: orNa(address.postCode),
        country: toCountryCode(address.country) || orNa(address.country),
    };
}
