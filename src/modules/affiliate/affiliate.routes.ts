import { Router } from 'express';
import { protect, restrictTo } from '../../middlewares/auth';
import { requireStaffPermission as staffCan } from '../../middlewares/requireStaffPermission';
import { validate } from '../../middlewares/validate';
import { affiliateController } from './affiliate.controller';
import {
    createAffiliatePayoutRequestValidation,
    redeemAffiliateCreditValidation,
    reviewAffiliatePayoutValidation,
    updateAffiliateClientSettingsValidation,
    updateAffiliateClientStatusValidation,
    updateAffiliateDefaultSettingsValidation,
    updateClientAffiliateReferralCodeValidation,
    updateMyAffiliateReferralCodeValidation,
} from './affiliate.validation';

const router = Router();

router.use(protect);

router.post(
    '/enroll',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    affiliateController.enroll
);
router.get(
    '/me',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    affiliateController.getMyDashboard
);
router.patch(
    '/me/referral-code',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    validate(updateMyAffiliateReferralCodeValidation),
    affiliateController.updateMyReferralCode
);
router.post(
    '/me/referral-code/regenerate',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    affiliateController.regenerateMyReferralCode
);
router.post(
    '/me/redeem-credit',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    validate(redeemAffiliateCreditValidation),
    affiliateController.redeemToCredit
);
router.post(
    '/me/payout-requests',
    restrictTo('client', 'user', 'admin', 'staff', 'superadmin'),
    validate(createAffiliatePayoutRequestValidation),
    affiliateController.requestPayout
);

router.get(
    '/admin/dashboard',
    restrictTo('superadmin', 'admin', 'staff'),
    staffCan('affiliates:dashboard'),
    affiliateController.getAdminDashboard
);
router.get(
    '/admin/clients/:clientId',
    restrictTo('superadmin', 'admin', 'staff'),
    staffCan('affiliates:client_read'),
    affiliateController.getAdminClientAffiliate
);
router.post(
    '/admin/clients/:clientId/enroll',
    restrictTo('superadmin', 'admin', 'staff'),
    staffCan('affiliates:client_enroll'),
    affiliateController.enrollClientAffiliate
);
router.patch(
    '/admin/settings',
    restrictTo('superadmin', 'admin', 'staff'),
    validate(updateAffiliateDefaultSettingsValidation),
    staffCan('affiliates:settings_update'),
    affiliateController.updateDefaultSettings
);
router.patch(
    '/admin/clients/:clientId/settings',
    restrictTo('superadmin', 'admin', 'staff'),
    validate(updateAffiliateClientSettingsValidation),
    staffCan('affiliates:client_settings_update'),
    affiliateController.updateClientAffiliateSettings
);
router.patch(
    '/admin/clients/:clientId/status',
    restrictTo('superadmin', 'admin', 'staff'),
    validate(updateAffiliateClientStatusValidation),
    staffCan('affiliates:client_status_update'),
    affiliateController.updateClientAffiliateStatus
);
router.patch(
    '/admin/clients/:clientId/referral-code',
    restrictTo('superadmin', 'admin', 'staff'),
    validate(updateClientAffiliateReferralCodeValidation),
    staffCan('affiliates:client_settings_update'),
    affiliateController.updateClientAffiliateReferralCode
);
router.post(
    '/admin/clients/:clientId/referral-code/regenerate',
    restrictTo('superadmin', 'admin', 'staff'),
    staffCan('affiliates:client_settings_update'),
    affiliateController.regenerateClientAffiliateReferralCode
);
router.patch(
    '/admin/payout-requests/:id',
    restrictTo('superadmin', 'admin', 'staff'),
    validate(reviewAffiliatePayoutValidation),
    staffCan('affiliates:payout_review'),
    affiliateController.reviewPayoutRequest
);

export default router;
