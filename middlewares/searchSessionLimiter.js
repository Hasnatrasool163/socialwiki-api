/**
 * searchSessionLimiter.js
 *
 * Phase 1 Search Quota & Session-Aware Limiter
 * - Employs rate-limiter-flexible with Redis + Memory Insurance Limiter
 * - Implements 30s prefix-match session deduplication (sameSession)
 * - Enforces Level 1, Level 2, Level 2 High, and Free/Trial rules
 * - Asynchronously logs SearchEvent and UsageDaily without blocking DB
 */

const User = require('../models/User');
const {
    consumeUserQuotaAtomic,
    consumeCreditBucketAtomic,
    consumeFreeDeepDataTrialAtomic,
    hasDeepDataSessionConsumed,
    markDeepDataSessionConsumed,
    recordGooglePlacesPlatformUsage,
    evaluateSession,
    isKillSwitchActive,
    logSearchAsync
} = require('../services/limiter/rateLimiterService');
const { getEntitlements } = require('../services/limiter/tierConstants');
const { getRealVisitorIp, evaluateSearchRisk } = require('../services/ip/ipRiskService');

const getDatasetFromPath = (path) => {
    if (path.includes('/api/rm/business')) return 'rm_business';
    if (path.includes('/rm-address') || path.includes('/api/rm')) return 'rm';
    if (path.includes('/prop-price')) return 'prop';
    if (path.includes('/company')) return 'company';
    if (path.includes('/screenshot')) return 'screenshot';
    if (path.includes('/social')) return 'social';
    if (path.includes('/business')) return 'business';
    if (path.includes('/website')) return 'website';
    return 'other';
};

const searchSessionLimiter = async (req, res, next) => {
    try {
        // 1. Admin bypasses all quotas
        if (req.user?.role === 'admin') return next();

        let user = await User.findById(req.user.id);
        if (!user) return res.status(401).json({ success: false, message: 'User not found' });

        let entitlements = getEntitlements(user);

        // 2. Account status / verification checks
        if (entitlements.status === 'suspended' || entitlements.status === 'rejected' || user.isBlocked) {
            return res.status(403).json({
                success: false,
                suspended: true,
                message: 'Your account is currently suspended. Please contact support.'
            });
        }

        if (!entitlements.emailVerified) {
            return res.status(403).json({
                success: false,
                unverified: true,
                message: 'Please verify your email address to run searches.'
            });
        }

        if (entitlements.status === 'pending' || user.plan === 'pending' || !user.isApproved) {
            return res.status(403).json({
                success: false,
                pending: true,
                message: 'Your account is pending administrator approval.'
            });
        }

        const dataset = getDatasetFromPath(req.baseUrl + req.path);

        // 3. Kill switch check
        if (await isKillSwitchActive(dataset)) {
            return res.status(503).json({
                success: false,
                message: 'This search dataset is temporarily unavailable due to scheduled maintenance. Please try again shortly.'
            });
        }

        const plan = user.plan || 'free';
        const level = user.level || 'free';
        const isBasicOrChDataset = dataset === 'rm' || dataset === 'rm_business' || dataset === 'company';

        // 4. Dataset entitlement check via getEntitlements(user)
        // The 5 Deep Data tabs unlock when deepData credits > 0 OR freeDeepDataRemaining > 0 (5 one-off trial lookups)
        if (!isBasicOrChDataset && !entitlements.effectiveSocialAccess) {
            return res.status(403).json({
                success: false,
                upgradeRequired: true,
                lockedTab: dataset,
                freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
                message: 'You have used your 5 one-off Deep Data trial lookups. Buy a Deep Data & Compliance Pack (200 credits for £20) to unlock Property Prices, Websites, Screenshots, Social Scrapes, and Businesses.'
            });
        }

        // 5. IP Risk & Threat Intelligence check
        const visitorIp = getRealVisitorIp(req);
        const riskEval = await evaluateSearchRisk(user, visitorIp.ip);
        if (!riskEval.allow) {
            return res.status(403).json({
                success: false,
                vpnBlocked: true,
                message: riskEval.reason
            });
        }
        req.ipRisk = riskEval.verdict;

        // 6. Lookup session evaluation (sameSession prefix match within 30s -> 1 search = 1 search)
        const rawQuery = (req.query.q || req.query.term || req.query.postcode || req.query.query || req.body?.postcode || '').trim();
        const { isNewSession, sessionId } = await evaluateSession(user._id.toString(), rawQuery);

        req.searchSessionId = sessionId;

        let remainingSearches = entitlements.quotas.day.remaining;
        let resetSeconds = null;
        let updatedQuotas = entitlements.quotas;
        let deductionSource = 'session_dedup';
        let packIdUsed = null;

        // 7A. Deep Data & Compliance Tabs (prop, website, screenshot, social, business)
        // Session-scoped: 1 Deep Data credit (or 1 one-off trial lookup) unlocks all 5 Deep Data tabs for that query session
        if (!isBasicOrChDataset) {
            const alreadyPaidSession = await hasDeepDataSessionConsumed(sessionId);
            if (!alreadyPaidSession) {
                if (entitlements.creditBuckets.deepData.remaining > 0) {
                    const ddRes = await consumeCreditBucketAtomic(user, 'deep_data');
                    if (ddRes.deducted) {
                        user = ddRes.updatedUser;
                        entitlements = getEntitlements(user);
                        deductionSource = 'deep_data_credit';
                        packIdUsed = ddRes.packId;
                        await markDeepDataSessionConsumed(sessionId);
                    }
                } else if (!user.hasSocialBoltOn && entitlements.freeDeepDataRemaining > 0) {
                    const trialRes = await consumeFreeDeepDataTrialAtomic(user);
                    if (trialRes.deducted) {
                        user = trialRes.updatedUser;
                        entitlements = getEntitlements(user);
                        deductionSource = 'free_deep_trial';
                        await markDeepDataSessionConsumed(sessionId);
                    } else {
                        return res.status(403).json({
                            success: false,
                            upgradeRequired: true,
                            lockedTab: dataset,
                            freeDeepDataRemaining: 0,
                            message: 'You have used your 5 one-off Deep Data trial lookups. Buy a Deep Data & Compliance Pack (200 credits for £20) to unlock Property Prices, Websites, Screenshots, Social Scrapes, and Businesses.'
                        });
                    }
                } else if (isNewSession) {
                    // Legacy hasSocialBoltOn fallback
                    const consumed = await consumeUserQuotaAtomic(user);
                    remainingSearches = consumed.remainingSearches;
                    resetSeconds = consumed.resetSeconds;
                    updatedQuotas = consumed.quotas;
                    deductionSource = 'sandbox_quota';
                    await markDeepDataSessionConsumed(sessionId);
                }
            }
        } else if (isNewSession) {
            // 7B. Core Address & Business Tabs (rm, rm_business, company)
            const requestedSource = String(
                req.query.source || req.body?.source || entitlements.preferredSearchSource || 'osm'
            ).toLowerCase();

            let creditConsumed = false;

            if (requestedSource === 'paf' && entitlements.creditBuckets.paf.remaining > 0) {
                const pafRes = await consumeCreditBucketAtomic(user, 'paf');
                if (pafRes.deducted) {
                    user = pafRes.updatedUser;
                    entitlements = getEntitlements(user);
                    creditConsumed = true;
                    deductionSource = 'paf_credit';
                    packIdUsed = pafRes.packId;
                }
            } else if (requestedSource === 'google_place' && entitlements.creditBuckets.googlePlace.remaining > 0) {
                const gpRes = await consumeCreditBucketAtomic(user, 'google_place');
                if (gpRes.deducted) {
                    user = gpRes.updatedUser;
                    entitlements = getEntitlements(user);
                    creditConsumed = true;
                    deductionSource = 'google_place_credit';
                    packIdUsed = gpRes.packId;
                    await recordGooglePlacesPlatformUsage(1);
                }
            } else if (entitlements.creditBuckets.osm.remaining > 0) {
                const osmRes = await consumeCreditBucketAtomic(user, 'osm');
                if (osmRes.deducted) {
                    user = osmRes.updatedUser;
                    entitlements = getEntitlements(user);
                    creditConsumed = true;
                    deductionSource = 'osm_credit';
                    packIdUsed = osmRes.packId;
                }
            }

            // Fallback to Level 0 Community Sandbox quota (15/day, 105/wk, 450/mo on OSM Street & CH)
            if (!creditConsumed) {
                try {
                    const consumed = await consumeUserQuotaAtomic(user);
                    remainingSearches = consumed.remainingSearches;
                    resetSeconds = consumed.resetSeconds;
                    updatedQuotas = consumed.quotas;
                    deductionSource = 'sandbox_quota';
                } catch (rlRejected) {
                    const retryAfter = rlRejected.retryAfter || 3600;
                    res.setHeader('Retry-After', String(retryAfter));
                    return res.status(429).json({
                        success: false,
                        quotaExceeded: true,
                        windowHit: rlRejected.windowHit || 'daily',
                        resetAt: rlRejected.resetAt || null,
                        message: rlRejected.message || `Community Sandbox quota reached (${entitlements.quotas.day.limit}/day). Top up OSM Street or OS GB Premium credits for uncapped lookups.`,
                        plan,
                        level,
                        retryAfter
                    });
                }
            }
        }

        // 8. Attach headers & searchUsage metadata
        if (remainingSearches !== null) {
            res.setHeader('X-Search-Remaining', String(remainingSearches));
            if (resetSeconds) res.setHeader('X-Search-Reset', String(resetSeconds));
        }
        res.setHeader('X-Search-Session-Id', sessionId);

        req.searchUsage = {
            plan,
            level,
            addressMode: entitlements.addressMode,
            addressTier: entitlements.addressTier,
            preferredSearchSource: entitlements.preferredSearchSource,
            hasSocialBoltOn: entitlements.hasSocialBoltOn,
            freeDeepDataRemaining: entitlements.freeDeepDataRemaining,
            freeDeepDataInitial: entitlements.freeDeepDataInitial,
            socialPreviewActive: entitlements.socialPreviewActive,
            sessionDeduplicated: !isNewSession,
            sessionId,
            deductionSource,
            packIdUsed,
            remaining: remainingSearches,
            used: updatedQuotas?.day?.used || 0,
            quotas: updatedQuotas,
            creditBuckets: entitlements.creditBuckets
        };

        // 8. Hook into response finish for async SearchEvent & UsageDaily logging
        const originalJson = res.json.bind(res);
        res.json = function (body) {
            try {
                const results = Array.isArray(body?.data)
                    ? body.data
                    : (Array.isArray(body) ? body : null);
                const isRmConfirmed = Boolean(
                    body && (
                        body.status === 'matched' ||
                        body.status === 'street_confirmed' ||
                        body.validated?.postcode ||
                        body.address?.postcode
                    )
                );
                const count = results
                    ? results.length
                    : (typeof body?.count === 'number'
                        ? body.count
                        : (isRmConfirmed || body?.success ? 1 : 0));
                const found = count > 0;

                const postcodes = [];
                if (results) {
                    for (const item of results) {
                        if (item?.postcode) postcodes.push(item.postcode);
                    }
                } else if (body?.address?.postcode) {
                    postcodes.push(body.address.postcode);
                } else if (body?.postcode) {
                    postcodes.push(body.postcode);
                }

                logSearchAsync({
                    userId: user._id,
                    query: rawQuery,
                    queryType: req.query.postcode ? 'postcode' : (req.query.address ? 'address' : (dataset === 'business' ? 'business' : 'other')),
                    datasetsSearched: [dataset],
                    resultCountPerDataset: { [dataset]: count },
                    totalResults: count,
                    found,
                    sessionId,
                    ip: visitorIp.ip,
                    ipRisk: req.ipRisk,
                    userAgent: req.headers['user-agent'],
                    plan,
                    postcodes
                });
            } catch (_) {}

            return originalJson(body);
        };

        next();
    } catch (err) {
        console.error('[searchSessionLimiter] error:', err.message);
        // Fail closed on insurance error if security requires, or proceed with safety
        next();
    }
};

module.exports = searchSessionLimiter;
