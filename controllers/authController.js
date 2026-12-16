/**
 * authController.js
 *
 * Phase 2 User Account Controller
 * - argon2id password hashing with legacy migration
 * - Single-use hashed verification & reset tokens
 * - 15-min access tokens & rotating refresh tokens in httpOnly cookies
 * - Reuse detection and instant session family revocation
 * - Disposable email blocking and normalization
 * - Admin approval ('Request Access') retention
 * - User preferences management (Level 2 ticked DBs, history mode)
 */

const crypto = require('crypto');
const User = require('../models/User');
const SearchEvent = require('../models/SearchEvent');
const UsageDaily = require('../models/UsageDaily');
const {
    registerSchema,
    loginSchema,
    verifyEmailSchema,
    resendVerificationSchema,
    requestPasswordResetSchema,
    confirmPasswordResetSchema,
    requestChangeEmailSchema,
    confirmChangeEmailSchema,
    updatePreferencesSchema,
    changePasswordSchema,
    createApiKeySchema,
    requestDeletionSchema
} = require('../validations/authValidation');

const { normalizeEmail, isDisposableEmail } = require('../utils/emailUtils');
const { hashPassword, verifyPassword, generateSecureToken, hashToken } = require('../utils/cryptoUtils');
const {
    createAccessToken,
    createRefreshTokenSession,
    rotateRefreshToken,
    revokeSessionFamily,
    revokeAllUserSessions,
    REFRESH_COOKIE_OPTIONS
} = require('../services/auth/tokenService');
const { sendVerificationEmail, sendPasswordResetEmail, sendChangeEmailVerification } = require('../services/email/emailService');
const { getRealVisitorIp, evaluateAuthRisk } = require('../services/ip/ipRiskService');
const { signupIpLimiter, signupSubnetLimiter, loginIpLimiter, consumeEmailRateLimit } = require('../services/limiter/rateLimiterService');
const { getEntitlements, getNextUtcResets } = require('../services/limiter/tierConstants');
const logger = require('../config/logger');

function escapeCleanString(str, maxLen = 200) {
    if (!str) return '';
    return String(str)
        .replace(/<[^>]*>/g, '')
        .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]))
        .trim()
        .slice(0, maxLen);
}

/**
 * 1. Sign Up (Request Access)
 */
exports.register = async (req, res) => {
    try {
        if (!req.body.email && req.body.username) {
            req.body.email = req.body.username;
        }
        const validated = registerSchema.parse(req.body);
        const normalized = normalizeEmail(validated.email);

        // A. Disposable email check
        if (isDisposableEmail(normalized)) {
            return res.status(400).json({
                success: false,
                message: 'Disposable and temporary email addresses are not permitted. Please use a permanent email address.'
            });
        }

        // B. IP Risk threat check (VPN, Tor, Proxy, Abusers)
        const clientIp = getRealVisitorIp(req);
        const risk = await evaluateAuthRisk(clientIp.ip);
        if (!risk.allow) {
            return res.status(403).json({
                success: false,
                vpnBlocked: true,
                message: risk.reason
            });
        }

        // C. Signup rate limits (5 per IP/day, 15 per /24 subnet/day)
        try {
            await Promise.all([
                signupIpLimiter.consume(clientIp.ip, 1),
                signupSubnetLimiter.consume(clientIp.subnet, 1)
            ]);
        } catch (rlError) {
            return res.status(429).json({
                success: false,
                message: 'Too many account creation requests from your network today. Please try again tomorrow.'
            });
        }

        // D. Check for existing user
        const existing = await User.findOne({ $or: [{ email: normalized }, { username: normalized }] });
        if (existing) {
            return res.status(400).json({
                success: false,
                message: 'An account with this email address already exists.'
            });
        }

        // E. Hash password with argon2id
        const hashedPassword = await hashPassword(validated.password);

        // F. Generate single-use verification token (24-hour expiry)
        const rawToken = generateSecureToken();
        const tokenHash = hashToken(rawToken);
        const tokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const { dayResetAt, weekResetAt, monthResetAt } = getNextUtcResets(new Date());

        const newUser = new User({
            username: validated.username?.trim().toLowerCase() || normalized,
            email: normalized,
            password: hashedPassword,
            role: 'user',
            level: 'free',
            plan: 'pending',        // Requires admin approval ('Request Access')
            status: 'pending',
            addressMode: 'basic',
            addressTier: 'basic',
            hasSocialBoltOn: false,
            isVerified: false,
            emailVerified: false,
            isApproved: false,
            isBlocked: false,
            quotaCounters: {
                day: { used: 0, resetAt: dayResetAt },
                week: { used: 0, resetAt: weekResetAt },
                month: { used: 0, resetAt: monthResetAt }
            },
            walletBalance: 0,
            osgbBalance: 0,
            osgbFallback: true,
            verificationTokenHash: tokenHash,
            verificationTokenExpires: tokenExpires,
            savedDatabases: ['rm', 'company'],
            historyMode: 'latest',
            probationUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            trialStartedAt: new Date()
        });

        await newUser.save();

        // G. Send verification email via queue
        sendVerificationEmail(normalized, rawToken).catch(err => {
            logger.error(`[Signup] Failed to queue verification email: ${err.message}`);
        });

        // H. No tokens issued until email verified
        res.status(201).json({
            success: true,
            pending: true,
            message: 'Account created! Please check your inbox to verify your email address. Once verified, access will be granted by our team.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid registration input.',
                errors: err.errors
            });
        }
        logger.error(`[Signup error] ${err.message}`);
        res.status(500).json({ success: false, message: 'Failed to create account. Please try again later.' });
    }
};

/**
 * 2. Verify Email (Single-use token)
 */
exports.verifyEmail = async (req, res) => {
    try {
        const validated = verifyEmailSchema.parse(req.body);
        const hashed = hashToken(validated.token);

        const user = await User.findOne({
            verificationTokenHash: hashed,
            verificationTokenExpires: { $gt: new Date() }
        });

        if (!user) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired verification link. Please request a new verification link.'
            });
        }

        user.isVerified = true;
        user.emailVerified = true;
        user.emailVerifiedAt = new Date();
        user.verificationTokenHash = undefined;
        user.verificationTokenExpires = undefined;
        await user.save();

        res.json({
            success: true,
            message: 'Your email has been successfully verified! Your account is currently queued for administrator approval.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid verification token.',
                errors: err.errors
            });
        }
        res.status(500).json({ success: false, message: 'Verification failed.' });
    }
};

/**
 * 3. Resend Verification Link (Redis rate limited: 1 per 1 min, max 3 per 12h)
 */
exports.resendVerification = async (req, res) => {
    try {
        const rawEmail = req.body?.email || req.user?.email || req.user?.username;
        const validated = resendVerificationSchema.parse({ ...req.body, email: rawEmail });
        const normalized = normalizeEmail(validated.email);
        const rawTrimmed = validated.email.trim().toLowerCase();

        // Enforce Redis rate limit: 1 per 60s, max 3 per 12h
        try {
            await consumeEmailRateLimit(`verify:${normalized}`);
        } catch (rlErr) {
            if (rlErr.retryAfter) res.setHeader('Retry-After', String(rlErr.retryAfter));
            return res.status(429).json({
                success: false,
                message: rlErr.message,
                retryAfter: rlErr.retryAfter
            });
        }

        const user = await User.findOne({
            $or: [{ email: normalized }, { username: normalized }, { email: rawTrimmed }, { username: rawTrimmed }]
        });

        if (user && !user.isVerified && !user.isBlocked) {
            if (!user.email) user.email = rawTrimmed;
            const rawToken = generateSecureToken();
            user.verificationTokenHash = hashToken(rawToken);
            user.verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await user.save();

            sendVerificationEmail(user.email, rawToken).catch(err => {
                logger.error(`[Resend Verification] Error: ${err.message}`);
            });
        }

        // Generic safe response
        res.json({
            success: true,
            message: 'If an unverified account with that email exists, a verification link has been sent.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Please enter a valid email address.'
            });
        }
        res.status(400).json({ success: false, message: err.message });
    }
};

/**
 * 4. Login (Issues 15m access token & rotating httpOnly refresh token cookie)
 */
exports.login = async (req, res) => {
    try {
        const validated = loginSchema.parse(req.body);
        const normalized = normalizeEmail(validated.username);

        // Find user by email or username (case-insensitive)
        const rawUsername = validated.username.trim();
        let user = await User.findOne({
            $or: [
                { email: normalized },
                { username: normalized },
                { username: rawUsername },
                { username: new RegExp(`^${rawUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }
            ]
        });

        // Fallback: If not found in authConnection, check primary DB users collection for legacy admin accounts
        if (!user) {
            try {
                const mongoose = require('mongoose');
                const legacyDoc = await mongoose.connection.collection('users').findOne({
                    $or: [
                        { email: normalized },
                        { username: normalized },
                        { username: rawUsername }
                    ]
                });
                if (legacyDoc) {
                    user = new User({
                        _id: legacyDoc._id,
                        username: legacyDoc.username,
                        email: legacyDoc.email || (legacyDoc.username.includes('@') ? legacyDoc.username : `${legacyDoc.username}@socialwiki.co.uk`),
                        password: legacyDoc.password,
                        role: legacyDoc.role || 'user',
                        level: legacyDoc.level || (legacyDoc.role === 'admin' ? 'admin' : 'free'),
                        plan: legacyDoc.plan || (legacyDoc.role === 'admin' ? 'admin' : 'free'),
                        isVerified: true,
                        isApproved: true,
                        isBlocked: !!legacyDoc.isBlocked
                    });
                    await user.save().catch((saveErr) => {
                        logger.warn(`[Login] Auto-migration save warning: ${saveErr.message}`);
                    });
                }
            } catch (legacyErr) {
                logger.warn(`[Login] Legacy user fallback check error: ${legacyErr.message}`);
            }
        }

        if (!user) return res.status(400).json({ success: false, message: 'Invalid email or password.' });

        // Non-admin free/unapproved accounts blocked if connecting from abusive / Tor networks
        // Paid accounts (level1..level6, paid) and approved users are not locked out on corporate VPNs
        const isPaidOrApproved = user.role === 'admin'
            || ['level1', 'level2', 'level2_high', 'level3', 'level4', 'level5', 'level6', 'business', 'paid'].includes(user.level)
            || user.isApproved;
        if (!isPaidOrApproved) {
            const clientIp = getRealVisitorIp(req);
            const risk = await evaluateAuthRisk(clientIp.ip);
            if (!risk.allow) {
                return res.status(403).json({
                    success: false,
                    vpnBlocked: true,
                    message: risk.reason
                });
            }
        }

        // Verify password (argon2id with legacy bcrypt check)
        const { isValid, needsRehash } = await verifyPassword(validated.password, user.password);
        if (!isValid) return res.status(400).json({ success: false, message: 'Invalid email or password.' });

        // Backfill missing email on legacy users & upgrade hash if needed
        let shouldSaveUser = false;
        if (!user.email && user.username && user.username.includes('@')) {
            user.email = user.username.trim().toLowerCase();
            shouldSaveUser = true;
        }
        if (needsRehash) {
            try {
                user.password = await hashPassword(validated.password);
                shouldSaveUser = true;
            } catch (rehashErr) {
                logger.warn(`[Login] Password rehash error: ${rehashErr.message}`);
            }
        }
        if (shouldSaveUser) {
            await user.save().catch((saveErr) => {
                logger.warn(`[Login] User update warning: ${saveErr.message}`);
            });
        }

        // Account status checks
        if (user.isBlocked || user.status === 'suspended' || user.status === 'rejected') {
            return res.status(403).json({
                success: false,
                suspended: true,
                message: 'Your account has been suspended or deactivated. Please contact support.'
            });
        }

        const isVerified = user.role === 'admin' || Boolean(user.isVerified || user.emailVerified);
        if (!isVerified) {
            return res.status(403).json({
                success: false,
                unverified: true,
                email: user.email || user.username,
                message: 'Please verify your email address before logging in.'
            });
        }

        if ((user.plan === 'pending' || !user.isApproved || user.status === 'pending') && user.role !== 'admin') {
            return res.status(403).json({
                success: false,
                pending: true,
                email: user.email || user.username,
                message: 'Your account is pending administrator approval. We will notify you as soon as access is granted.'
            });
        }

        // Generate access token & rotating refresh token
        const accessToken = createAccessToken(user);
        const { refreshToken } = await createRefreshTokenSession(user);

        // Set httpOnly secure cookie
        res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTIONS);

        const entitlements = getEntitlements(user);
        res.json({
            success: true,
            token: accessToken,
            accessToken,
            entitlements,
            user: {
                id: user._id,
                email: user.email || user.username,
                username: user.username,
                role: user.role,
                status: entitlements.status,
                level: entitlements.level,
                levelLabel: entitlements.levelLabel,
                plan: user.plan || (user.role === 'admin' ? 'admin' : 'free'),
                addressMode: entitlements.addressMode,
                addressTier: entitlements.addressTier,
                preferredSearchSource: entitlements.preferredSearchSource,
                contentMaturityFilter: entitlements.contentMaturityFilter || user.contentMaturityFilter || 'safe_mature',
                hasSocialBoltOn: entitlements.hasSocialBoltOn,
                freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
                freeDeepDataInitial: entitlements.freeDeepDataInitial,
                socialPreviewActive: entitlements.socialPreviewActive,
                socialPreviewDaysLeft: entitlements.socialPreviewDaysLeft,
                effectiveSocialAccess: entitlements.effectiveSocialAccess,
                accessModeLabel: entitlements.accessModeLabel,
                allowedTabs: entitlements.allowedTabs,
                lockedTabs: entitlements.lockedTabs,
                quotas: entitlements.quotas,
                creditBuckets: entitlements.creditBuckets,
                activeCreditPacks: entitlements.activeCreditPacks,
                aiDirectoryInterest: entitlements.aiDirectoryInterest,
                balances: entitlements.balances,
                emailVerified: entitlements.emailVerified,
                isVerified: entitlements.emailVerified,
                isApproved: user.role === 'admin' ? true : Boolean(user.isApproved),
                savedDatabases: user.savedDatabases || ['rm', 'company'],
                historyMode: user.historyMode || 'latest'
            }
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid login credentials.',
                errors: err.errors
            });
        }
        logger.error(`[Login error] ${err.message} - ${err.stack}`);
        res.status(500).json({
            success: false,
            message: 'Login failed. Please try again later.'
        });
    }
};

/**
 * 5. Refresh Access Token (Rotates refresh token cookie with reuse detection)
 */
exports.refreshToken = async (req, res) => {
    try {
        const oldRefreshToken = req.cookies?.refreshToken;
        if (!oldRefreshToken) {
            return res.status(401).json({ success: false, message: 'No refresh token provided.' });
        }

        const { userId, newRefreshToken } = await rotateRefreshToken(oldRefreshToken);

        const user = await User.findById(userId);
        if (!user || user.isBlocked) {
            return res.status(401).json({ success: false, message: 'User session invalid.' });
        }

        // Issue new access token
        const accessToken = createAccessToken(user);

        // Set newly rotated refresh token cookie
        res.cookie('refreshToken', newRefreshToken, REFRESH_COOKIE_OPTIONS);

        res.json({
            success: true,
            accessToken,
            token: accessToken
        });
    } catch (err) {
        res.clearCookie('refreshToken', REFRESH_COOKIE_OPTIONS);
        res.status(401).json({ success: false, message: err.message });
    }
};

/**
 * 6. Logout
 */
exports.logout = async (req, res) => {
    try {
        const token = req.cookies?.refreshToken;
        if (token) {
            try {
                const jwt = require('jsonwebtoken');
                const decoded = jwt.decode(token);
                if (decoded?.familyId) {
                    await revokeSessionFamily(decoded.familyId);
                }
            } catch (_) {}
        }

        res.clearCookie('refreshToken', REFRESH_COOKIE_OPTIONS);
        res.json({ success: true, message: 'Logged out successfully.' });
    } catch (err) {
        res.clearCookie('refreshToken', REFRESH_COOKIE_OPTIONS);
        res.json({ success: true, message: 'Logged out.' });
    }
};

/**
 * 7. Request Password Reset (Single-use token, 1-hour expiry, Redis rate limited: 1/min, 3/12h)
 */
exports.requestPasswordReset = async (req, res) => {
    try {
        const validated = requestPasswordResetSchema.parse(req.body);
        const normalized = normalizeEmail(validated.email);
        const rawTrimmed = validated.email.trim().toLowerCase();

        // Enforce Redis rate limit: 1 per 60s, max 3 per 12h
        try {
            await consumeEmailRateLimit(`reset:${normalized}`);
        } catch (rlErr) {
            if (rlErr.retryAfter) res.setHeader('Retry-After', String(rlErr.retryAfter));
            return res.status(429).json({
                success: false,
                message: rlErr.message,
                retryAfter: rlErr.retryAfter
            });
        }

        const user = await User.findOne({
            $or: [{ email: normalized }, { username: normalized }, { email: rawTrimmed }, { username: rawTrimmed }]
        });

        if (user && !user.isBlocked) {
            if (!user.email) user.email = rawTrimmed;
            const rawToken = generateSecureToken();
            user.resetPasswordTokenHash = hashToken(rawToken);
            user.resetPasswordTokenExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
            await user.save();

            sendPasswordResetEmail(user.email, rawToken).catch(err => {
                logger.error(`[Password Reset] Queue error: ${err.message}`);
            });
        }

        // Safe generic response
        res.json({
            success: true,
            message: 'If an account with that email exists, password reset instructions have been sent to your inbox.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Please enter a valid email address.'
            });
        }
        res.status(400).json({ success: false, message: err.message });
    }
};

/**
 * 8. Confirm Password Reset (Single-use, revokes all active sessions)
 */
exports.confirmPasswordReset = async (req, res) => {
    try {
        const validated = confirmPasswordResetSchema.parse(req.body);
        const hashed = hashToken(validated.token);

        const user = await User.findOne({
            resetPasswordTokenHash: hashed,
            resetPasswordTokenExpires: { $gt: new Date() }
        });

        if (!user) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired password reset link. Please request a new one.'
            });
        }

        user.password = await hashPassword(validated.newPassword);
        user.resetPasswordTokenHash = undefined;
        user.resetPasswordTokenExpires = undefined;
        await user.save();

        // Security: Revoke all existing sessions across all devices
        await revokeAllUserSessions(user._id.toString());
        res.clearCookie('refreshToken', REFRESH_COOKIE_OPTIONS);

        res.json({
            success: true,
            message: 'Your password has been successfully reset. Please log in with your new password.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid password reset input.',
                errors: err.errors
            });
        }
        res.status(500).json({ success: false, message: 'Password reset failed.' });
    }
};

/**
 * 9. Get User Saved Preferences
 */
exports.getPreferences = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const entitlements = getEntitlements(user);

        res.json({
            success: true,
            level: entitlements.level,
            addressMode: entitlements.addressMode,
            addressTier: entitlements.addressTier,
            preferredSearchSource: entitlements.preferredSearchSource,
            hasSocialBoltOn: entitlements.hasSocialBoltOn,
            freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
            freeDeepDataInitial: entitlements.freeDeepDataInitial,
            creditBuckets: entitlements.creditBuckets,
            aiDirectoryInterest: entitlements.aiDirectoryInterest,
            accessModeLabel: entitlements.accessModeLabel,
            osgbFallback: entitlements.balances.osgbFallback,
            contentMaturityFilter: entitlements.contentMaturityFilter || user.contentMaturityFilter || 'safe_mature',
            savedDatabases: user.savedDatabases || ['rm', 'company'],
            historyMode: user.historyMode || 'latest'
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 10. Update User Saved Preferences (including preferredSearchSource, aiDirectoryTier, osgbFallback)
 * Credit balances and level changes ONLY through billing/admin, never by user input
 */
exports.updatePreferences = async (req, res) => {
    try {
        const validated = updatePreferencesSchema.parse(req.body);
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        if (validated.savedDatabases) user.savedDatabases = validated.savedDatabases;
        if (validated.historyMode) user.historyMode = validated.historyMode;
        if (typeof validated.osgbFallback === 'boolean') user.osgbFallback = validated.osgbFallback;
        if (validated.preferredSearchSource) {
            user.preferredSearchSource = validated.preferredSearchSource;
        }
        if (validated.contentMaturityFilter) {
            user.contentMaturityFilter = validated.contentMaturityFilter;
        }
        if (validated.aiDirectoryTier) {
            const safeTier = escapeCleanString(validated.aiDirectoryTier, 60);
            user.aiDirectoryInterest = {
                registered: true,
                tier: safeTier,
                registeredAt: new Date()
            };
        }

        await user.save();

        res.json({
            success: true,
            message: 'Preferences saved successfully.',
            savedDatabases: user.savedDatabases,
            historyMode: user.historyMode,
            osgbFallback: user.osgbFallback,
            preferredSearchSource: user.preferredSearchSource,
            contentMaturityFilter: user.contentMaturityFilter || 'safe_mature',
            aiDirectoryInterest: user.aiDirectoryInterest
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid preference settings.',
                errors: err.errors
            });
        }
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 11. Current User Info & Full Entitlements (/api/me)
 */
exports.me = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password');
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const entitlements = getEntitlements(user);
        const activeApiKeys = (user.apiKeys || [])
            .filter(k => !k.revokedAt)
            .map(k => ({
                keyId: k.keyId,
                name: k.name,
                prefix: k.prefix,
                scope: k.scope || 'osm_ch',
                allowedDomains: k.allowedDomains || [],
                createdAt: k.createdAt,
                lastUsedAt: k.lastUsedAt
            }));

        res.json({
            success: true,
            entitlements,
            user: {
                id: user._id,
                email: user.email || user.username,
                username: user.username,
                role: user.role,
                status: entitlements.status,
                level: entitlements.level,
                levelLabel: entitlements.levelLabel,
                priceDisplay: entitlements.priceDisplay,
                billingType: entitlements.billingType,
                plan: user.plan || 'free',
                addressMode: entitlements.addressMode,
                addressTier: entitlements.addressTier,
                preferredSearchSource: entitlements.preferredSearchSource,
                contentMaturityFilter: entitlements.contentMaturityFilter || user.contentMaturityFilter || 'safe_mature',
                hasSocialBoltOn: entitlements.hasSocialBoltOn,
                freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
                freeDeepDataInitial: entitlements.freeDeepDataInitial,
                socialPreviewActive: entitlements.socialPreviewActive,
                socialPreviewDaysLeft: entitlements.socialPreviewDaysLeft,
                socialPreviewEndsAt: entitlements.socialPreviewEndsAt,
                effectiveSocialAccess: entitlements.effectiveSocialAccess,
                accessModeLabel: entitlements.accessModeLabel,
                allowedTabs: entitlements.allowedTabs,
                lockedTabs: entitlements.lockedTabs,
                quotas: entitlements.quotas,
                creditBuckets: entitlements.creditBuckets,
                activeCreditPacks: entitlements.activeCreditPacks,
                aiDirectoryInterest: entitlements.aiDirectoryInterest,
                balances: entitlements.balances,
                emailVerified: entitlements.emailVerified,
                isVerified: entitlements.emailVerified,
                emailVerifiedAt: user.emailVerifiedAt || null,
                isApproved: user.role === 'admin' ? true : Boolean(user.isApproved),
                approvedAt: user.approvedAt || null,
                deletionRequestedAt: user.deletionRequestedAt || null,
                apiKeysCount: activeApiKeys.length,
                savedDatabases: user.savedDatabases || ['rm', 'company'],
                historyMode: user.historyMode || 'latest',
                createdAt: user.createdAt
            }
        });
    } catch (err) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
    }
};

/**
 * 12. Request Email Change (Requires password authentication, sends verification to new address)
 */
exports.requestChangeEmail = async (req, res) => {
    try {
        const validated = requestChangeEmailSchema.parse(req.body);
        const normalizedNewEmail = normalizeEmail(validated.newEmail);

        if (isDisposableEmail(normalizedNewEmail)) {
            return res.status(400).json({
                success: false,
                message: 'Disposable and temporary email addresses are not permitted.'
            });
        }

        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        if (user.email === normalizedNewEmail) {
            return res.status(400).json({
                success: false,
                message: 'The new email address cannot be the same as your current email address.'
            });
        }

        // Verify current password
        const { isValid } = await verifyPassword(validated.currentPassword, user.password);
        if (!isValid) {
            return res.status(400).json({ success: false, message: 'Incorrect password.' });
        }

        // Check if new email is already in use by another user
        const existing = await User.findOne({ email: normalizedNewEmail });
        if (existing) {
            return res.status(400).json({
                success: false,
                message: 'This email address is already registered to another account.'
            });
        }

        // Generate single-use verification token (24-hour expiry)
        const rawToken = generateSecureToken();
        user.pendingEmail = normalizedNewEmail;
        user.pendingEmailTokenHash = hashToken(rawToken);
        user.pendingEmailTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await user.save();

        sendChangeEmailVerification(normalizedNewEmail, rawToken).catch(err => {
            logger.error(`[Change Email] Email delivery error: ${err.message}`);
        });

        res.json({
            success: true,
            message: 'A confirmation link has been sent to your new email address. Please click it to confirm the change.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({ success: false, errors: err.errors });
        }
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * 13. Confirm Email Change (Single-use token, updates email and revokes existing sessions)
 */
exports.confirmChangeEmail = async (req, res) => {
    try {
        const validated = confirmChangeEmailSchema.parse(req.body);
        const hashed = hashToken(validated.token);

        const user = await User.findOne({
            pendingEmailTokenHash: hashed,
            pendingEmailTokenExpires: { $gt: new Date() }
        });

        if (!user || !user.pendingEmail) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired email change token. Please request the change again.'
            });
        }

        const newEmail = user.pendingEmail;
        user.email = newEmail;
        user.pendingEmail = undefined;
        user.pendingEmailTokenHash = undefined;
        user.pendingEmailTokenExpires = undefined;
        await user.save();

        // Revoke all existing sessions across devices for safety on email change
        await revokeAllUserSessions(user._id.toString());
        res.clearCookie('refreshToken', REFRESH_COOKIE_OPTIONS);

        res.json({
            success: true,
            message: 'Your email address has been successfully updated. Please log in with your new email.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({ success: false, errors: err.errors });
        }
        res.status(500).json({ success: false, message: 'Email change confirmation failed.' });
    }
};

/**
 * 14. Authenticated Change Password (POST /api/change-password)
 */
exports.changePassword = async (req, res) => {
    try {
        const validated = changePasswordSchema.parse(req.body);
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const { isValid } = await verifyPassword(validated.currentPassword, user.password);
        if (!isValid) {
            return res.status(400).json({ success: false, message: 'Your current password is incorrect.' });
        }

        if (validated.currentPassword === validated.newPassword) {
            return res.status(400).json({ success: false, message: 'New password must be different from your current password.' });
        }

        user.password = await hashPassword(validated.newPassword);
        await user.save();

        res.json({
            success: true,
            message: 'Your password has been updated successfully.'
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid password input.',
                errors: err.errors
            });
        }
        res.status(500).json({ success: false, message: 'Failed to update password.' });
    }
};

/**
 * 15. User Usage Log List (GET /api/usage-log)
 */
exports.getUsageLog = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page || '1', 10));
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '25', 10)));
        const skip = (page - 1) * limit;

        const filter = { userId: req.user.id };
        if (req.query.tab && req.query.tab !== 'all') {
            const safeTab = String(req.query.tab).trim().toLowerCase();
            filter.datasetsSearched = safeTab;
        }

        const [events, total] = await Promise.all([
            SearchEvent.find(filter)
                .sort({ time: -1 })
                .skip(skip)
                .limit(limit)
                .select('time normalizedQuery queryType datasetsSearched totalResults found searchSessionId')
                .lean(),
            SearchEvent.countDocuments(filter)
        ]);

        const user = await User.findById(req.user.id).select('level addressMode addressTier role').lean();
        const isPayg1 = user?.level === 'level1';
        const isPayg2 = user?.level === 'level2';
        const isPremAddr = (user?.addressMode || user?.addressTier) === 'premium';

        // Track which searchSessionIds have already been counted once (oldest event in session consumes 1 quota;
        // subsequent typing refinements in the same 30s session consume 0 quota).
        // Since events are sorted newest-first ({ time: -1 }), the oldest event in each session is the LAST occurrence.
        const sessionLastIndex = new Map();
        events.forEach((e, idx) => {
            if (e.searchSessionId) {
                sessionLastIndex.set(e.searchSessionId, idx);
            }
        });

        const DEEP_DATA_TABS = new Set(['prop', 'website', 'screenshot', 'social', 'business']);

        const logs = events.map((e, idx) => {
            const ds = (e.datasetsSearched && e.datasetsSearched[0]) || e.queryType || 'rm';
            const isAddressLookup = ds.includes('rm') || e.queryType === 'address' || e.queryType === 'postcode';
            const isDeepDataTab = DEEP_DATA_TABS.has(ds);
            const isDeduplicatedSessionRow = Boolean(
                e.searchSessionId && sessionLastIndex.get(e.searchSessionId) !== idx
            );

            let costDisplay = '1 lookup';
            if (isDeduplicatedSessionRow) {
                costDisplay = '0 (same session)';
            } else if (!e.found && isAddressLookup && isPremAddr) {
                costDisplay = '£0.00 (Not found)';
            } else if (isDeepDataTab) {
                costDisplay = '1 Deep Data';
            } else if (isAddressLookup && isPremAddr && user?.role !== 'admin') {
                costDisplay = '1 OS GB credit';
            } else if (isPayg1 || isPayg2) {
                costDisplay = '1 credit';
            }

            return {
                id: e._id,
                timestamp: e.time,
                query: e.normalizedQuery,
                queryType: e.queryType,
                tab: ds,
                totalResults: e.totalResults || 0,
                found: Boolean(e.found),
                status: e.found ? `200 OK (${e.totalResults || 1} matches)` : '404 Not Found',
                cost: costDisplay
            };
        });

        res.json({
            success: true,
            logs,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit) || 1
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load usage log.' });
    }
};

/**
 * 16. Order Page Autofill & REST API Keys: List (GET /api/api-keys)
 */
exports.listApiKeys = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('apiKeys addressMode addressTier hasSocialBoltOn creditPacks').lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const keys = (user.apiKeys || [])
            .filter(k => !k.revokedAt)
            .map(k => ({
                keyId: k.keyId,
                name: k.name,
                prefix: k.prefix,
                scope: k.scope || 'osm_ch',
                allowedDomains: k.allowedDomains || [],
                createdAt: k.createdAt,
                lastUsedAt: k.lastUsedAt
            }));

        res.json({
            success: true,
            keys
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to list API keys.' });
    }
};

/**
 * 17. Order Page Autofill & REST API Keys: Create (POST /api/api-keys)
 */
exports.createApiKey = async (req, res) => {
    try {
        const validated = createApiKeySchema.parse(req.body);
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const activeKeys = (user.apiKeys || []).filter(k => !k.revokedAt);
        if (activeKeys.length >= 10) {
            return res.status(400).json({
                success: false,
                message: 'Maximum of 10 active API keys reached. Please revoke an unused key first.'
            });
        }

        const cleanName = escapeCleanString(validated.name, 80);
        const cleanDomains = (validated.allowedDomains || [])
            .map(d => escapeCleanString(d, 120).toLowerCase())
            .filter(Boolean);

        const rawSecret = `sw_live_${crypto.randomBytes(20).toString('hex')}`;
        const keyId = `key_${crypto.randomBytes(6).toString('hex')}`;
        const prefix = `${rawSecret.slice(0, 12)}...${rawSecret.slice(-4)}`;
        const keyHash = hashToken(rawSecret);

        const entitlements = getEntitlements(user);
        let scope = validated.scope || 'osm_ch';
        if ((scope === 'premium_ch' || scope === 'paf_ch') && entitlements.addressMode !== 'premium' && user.role !== 'admin') {
            scope = 'osm_ch';
        }

        const newKeyEntry = {
            keyId,
            name: cleanName || 'Order Page Autofill Key',
            prefix,
            keyHash,
            scope,
            allowedDomains: cleanDomains,
            createdAt: new Date(),
            lastUsedAt: null,
            revokedAt: null
        };

        user.apiKeys = user.apiKeys || [];
        user.apiKeys.unshift(newKeyEntry);
        await user.save();

        res.status(201).json({
            success: true,
            message: 'API key created. Copy your secret key now — it will not be shown again.',
            secretKey: rawSecret,
            key: {
                keyId: newKeyEntry.keyId,
                name: newKeyEntry.name,
                prefix: newKeyEntry.prefix,
                scope: newKeyEntry.scope,
                allowedDomains: newKeyEntry.allowedDomains,
                createdAt: newKeyEntry.createdAt,
                lastUsedAt: null
            }
        });
    } catch (err) {
        if (err.name === 'ZodError') {
            return res.status(400).json({
                success: false,
                message: err.errors?.[0]?.message || 'Invalid API key parameters.',
                errors: err.errors
            });
        }
        res.status(500).json({ success: false, message: 'Failed to create API key.' });
    }
};

/**
 * 18. Order Page Autofill & REST API Keys: Revoke (DELETE /api/api-keys/:keyId)
 */
exports.revokeApiKey = async (req, res) => {
    try {
        const { keyId } = req.params;
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const target = (user.apiKeys || []).find(k => k.keyId === keyId && !k.revokedAt);
        if (!target) {
            return res.status(404).json({ success: false, message: 'API key not found or already revoked.' });
        }

        target.revokedAt = new Date();
        await user.save();

        res.json({
            success: true,
            message: 'API key revoked immediately.'
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to revoke API key.' });
    }
};

/**
 * 19. UK GDPR Account Data Export (GET /api/account/export)
 */
exports.exportAccountData = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password -verificationTokenHash -resetPasswordTokenHash -pendingEmailTokenHash').lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const [recentSearches, dailyUsage] = await Promise.all([
            SearchEvent.find({ userId: user._id })
                .sort({ time: -1 })
                .limit(200)
                .select('time normalizedQuery queryType datasetsSearched totalResults found -_id')
                .lean(),
            UsageDaily.find({ userId: user._id })
                .sort({ date: -1 })
                .limit(90)
                .select('date plan searchCount rowCount -_id')
                .lean()
        ]);

        const entitlements = getEntitlements(user);

        const archive = {
            exportedAt: new Date().toISOString(),
            platform: 'Social Wiki (socialwiki.co.uk)',
            account: {
                id: user._id,
                email: user.email || user.username,
                username: user.username,
                role: user.role,
                status: entitlements.status,
                emailVerified: entitlements.emailVerified,
                emailVerifiedAt: user.emailVerifiedAt || null,
                approvedAt: user.approvedAt || null,
                createdAt: user.createdAt,
                updatedAt: user.updatedAt
            },
            entitlements: {
                level: entitlements.level,
                levelLabel: entitlements.levelLabel,
                addressMode: entitlements.addressMode,
                preferredSearchSource: entitlements.preferredSearchSource,
                contentMaturityFilter: entitlements.contentMaturityFilter || user.contentMaturityFilter || 'safe_mature',
                hasSocialBoltOn: entitlements.hasSocialBoltOn,
                freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
                freeDeepDataInitial: entitlements.freeDeepDataInitial,
                allowedTabs: entitlements.allowedTabs,
                quotas: entitlements.quotas,
                creditBuckets: entitlements.creditBuckets,
                activeCreditPacks: entitlements.activeCreditPacks,
                aiDirectoryInterest: entitlements.aiDirectoryInterest,
                balances: entitlements.balances
            },
            apiKeys: (user.apiKeys || []).map(k => ({
                keyId: k.keyId,
                name: k.name,
                prefix: k.prefix,
                scope: k.scope,
                allowedDomains: k.allowedDomains,
                createdAt: k.createdAt,
                revokedAt: k.revokedAt
            })),
            dailyUsageHistory: dailyUsage,
            recentSearchEvents: recentSearches
        };

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="socialwiki-account-export-${user._id}.json"`);
        res.send(JSON.stringify(archive, null, 2));
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to export account data.' });
    }
};

/**
 * 20. UK GDPR Account Deletion Request (POST /api/account/delete-request)
 * Records a formal deletion request for admin review (does NOT auto-delete).
 */
exports.requestAccountDeletion = async (req, res) => {
    try {
        const validated = requestDeletionSchema.parse(req.body || {});
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        if (user.role === 'admin') {
            return res.status(400).json({ success: false, message: 'Administrator accounts cannot request deletion.' });
        }

        user.deletionRequestedAt = new Date();
        user.deletionReason = escapeCleanString(validated.reason || 'User requested account deletion', 500);
        await user.save();

        res.json({
            success: true,
            deletionRequestedAt: user.deletionRequestedAt,
            message: 'Your account deletion request has been submitted and queued for administrator review.'
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to submit deletion request.' });
    }
};
