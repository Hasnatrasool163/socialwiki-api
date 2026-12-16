const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { verifyToken } = require('../middlewares/authmiddleware');
const verifyTurnstile = require('../middlewares/turnstileMiddleware');

// 1. Signup / Registration (Protected by Turnstile)
router.post('/signup', verifyTurnstile, authController.register);
router.post('/register', verifyTurnstile, authController.register);
router.post('/auth/register', verifyTurnstile, authController.register);

// 2. Email Verification & Resend
router.post('/verify-email', authController.verifyEmail);
router.post('/auth/verify-email', authController.verifyEmail);
router.post('/resend-verification', verifyTurnstile, authController.resendVerification);
router.post('/auth/resend-verification', verifyTurnstile, authController.resendVerification);

// 3. Login (Protected by Turnstile, sets httpOnly rotating refresh cookie)
router.post('/login', verifyTurnstile, authController.login);
router.post('/auth/login', verifyTurnstile, authController.login);

// 4. Session Refresh & Logout
router.post('/refresh', authController.refreshToken);
router.post('/auth/refresh', authController.refreshToken);
router.post('/logout', authController.logout);
router.post('/auth/logout', authController.logout);

// 5. Password Reset (Single-use hashed token, 1h expiry, Redis rate-limited 1/min, 3/12h)
router.post('/password-reset/request', verifyTurnstile, authController.requestPasswordReset);
router.post('/password-reset/confirm', authController.confirmPasswordReset);
router.post('/forgot-password', verifyTurnstile, authController.requestPasswordReset);
router.post('/reset-password', authController.confirmPasswordReset);
router.post('/auth/forgot-password', verifyTurnstile, authController.requestPasswordReset);
router.post('/auth/reset-password', authController.confirmPasswordReset);

// 6. Email & Password Change (Authenticated)
router.post('/change-email', verifyToken, authController.requestChangeEmail);
router.post('/change-email/confirm', authController.confirmChangeEmail);
router.post('/change-password', verifyToken, authController.changePassword);

// 7. User Preferences (Ticked DBs, history mode, osgbFallback)
router.get('/preferences', verifyToken, authController.getPreferences);
router.put('/preferences', verifyToken, authController.updatePreferences);

// 8. User Profile & Entitlements (/api/me)
router.get('/me', verifyToken, authController.me);

// 9. Usage Log, Order Page Autofill API Keys, and GDPR Data Portability
router.get('/usage-log', verifyToken, authController.getUsageLog);
router.get('/api-keys', verifyToken, authController.listApiKeys);
router.post('/api-keys', verifyToken, authController.createApiKey);
router.delete('/api-keys/:keyId', verifyToken, authController.revokeApiKey);
router.get('/account/export', verifyToken, authController.exportAccountData);
router.post('/account/delete-request', verifyToken, authController.requestAccountDeletion);

module.exports = router;
