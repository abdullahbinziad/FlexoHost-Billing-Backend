import { buildRegistrant, buildStoredContact, splitPhone, toCountryCode } from '../registrant-contact.util';

const client = {
    firstName: 'Rahim',
    lastName: 'Uddin',
    contactEmail: 'rahim@example.com',
    phoneNumber: '01711-223344',
    address: { street: 'Road 1', city: 'Mymensingh', postCode: '2200', country: 'Bangladesh' },
};

describe('domain registrant', () => {
    it('uses the customer profile', () => {
        expect(buildRegistrant(client).contact).toMatchObject({
            name: 'Rahim Uddin', phonecc: '880', phonenum: '1711223344', zip: '2200', country: 'BD',
        });
    });

    it('lists what is missing instead of inventing it', () => {
        const result = buildRegistrant({ ...client, phoneNumber: null, address: { country: 'BD' } });
        expect(result.contact).toBeUndefined();
        expect(result.missing).toEqual(['phone', 'address', 'city', 'postcode']);
        expect(buildStoredContact({ firstName: 'A' }).city).toBe('N/A');
    });

    it('splits phone numbers and resolves countries', () => {
        expect(splitPhone('+8801711223344', 'BD')).toEqual({ phonecc: '880', phonenum: '1711223344' });
        expect(splitPhone('8801711223344', 'BD')).toEqual({ phonecc: '880', phonenum: '1711223344' });
        expect(splitPhone('+1 202 555 0100', 'US')).toEqual({ phonecc: '1', phonenum: '2025550100' });
        expect(splitPhone('+447911123456', 'GB')).toEqual({ phonecc: '44', phonenum: '7911123456' });
        expect(splitPhone('2025550100', 'US')).toBeNull();
        expect([toCountryCode('bd'), toCountryCode('USA'), toCountryCode('Nowhere')]).toEqual(['BD', 'US', '']);
    });
});
