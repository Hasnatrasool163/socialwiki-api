const { RateLimiterRedis, RateLimiterMemory } = require('rate-limiter-flexible');
const { getRedisClient, isRedisReady } = require('../../config/redis');
const logger = require('../../config/logger');
const SearchEvent = require('../../models/SearchEvent');
const NotFoundQueue = require('../../models/NotFoundQueue');
const UsageDaily = require('../../models/UsageDaily');

const PM2_WORKERS = parseInt(process.env.PM2_INSTANCES || process.env.WEB_CONCURRENCY || '1', 10);

// In-memory fallback session cache if Redis is unavailable
const memorySessions = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of memorySessions.entries()) {
        if (now - v.ts > 30000) memorySessions.delete(k);
    }
}, 30000);

/**
 * Factory helper: Creates a RateLimiterRedis backed by a RateLimiterMemory insurance limiter
 */
function createLimiterPair(keyPrefix, points, durationSecs, blockDurationSecs = 0) {
    const memoryPoints = Math.max(1, Math.floor(points / PM2_WORKERS));
    const memoryLimiter = new RateLimiterMemory({
        keyPrefix: `${keyPrefix}_mem`,
        points: memoryPoints,
        duration: durationSecs,
        blockDuration: blockDurationSecs
    });

    const redis = getRedisClient();
    if (!redis) {
        return memoryLimiter;
    }

    return new RateLimiterRedis({
        storeClient: redis,
        keyPrefix: `${keyPrefix}_redis`,
        points,
        duration: durationSecs,
        blockDuration: blockDurationSecs,
        insuranceLimiter: memoryLimiter
    });
}

// ---------------------------------------------------------------------------
// 1. Suggest Limiters (30 per 10s, 600 per hour)
// ---------------------------------------------------------------------------
const suggest10sLimiter = createLimiterPair('rl_sug_10s', 30, 10, 10);
const suggestHourLimiter = createLimiterPair('rl_sug_1h', 600, 3600, 3600);

// ---------------------------------------------------------------------------
// 2. Tier Search Limiters
// ---------------------------------------------------------------------------
// Free Basic (RM + CH): 15/day (8 weeks validity)
const freeBasicDailyLimiter = createLimiterPair('rl_free_basic_day', 15, 86400);

// Free Advanced (Multi-DB preview): 15/day (1 week validity)
const freeAdvancedDailyLimiter = createLimiterPair('rl_free_adv_day', 15, 86400);

// Level 1: 1,000/month, fair-use 100/day, 400/week
const level1DailyLimiter = createLimiterPair('rl_l1_day', 100, 86400);
const level1WeeklyLimiter = createLimiterPair('rl_l1_week', 400, 7 * 86400);
const level1MonthlyLimiter = createLimiterPair('rl_l1_month', 1000, 30 * 86400);

// Level 2: 5,000/month, fair-use 300/day
const level2DailyLimiter = createLimiterPair('rl_l2_day', 300, 86400);
const level2MonthlyLimiter = createLimiterPair('rl_l2_month', 5000, 30 * 86400);

// Level 2 High (Legacy): 3,000/month, fair-use 300/day
const level2HighDailyLimiter = createLimiterPair('rl_l2h_day', 300, 86400);
const level2HighMonthlyLimiter = createLimiterPair('rl_l2h_month', 3000, 30 * 86400);

// Level 3 & Level 5: 15,000/month, fair-use 500/day
const level3DailyLimiter = createLimiterPair('rl_l3_day', 500, 86400);
const level3MonthlyLimiter = createLimiterPair('rl_l3_month', 15000, 30 * 86400);
const level5DailyLimiter = createLimiterPair('rl_l5_day', 500, 86400);
const level5MonthlyLimiter = createLimiterPair('rl_l5_month', 15000, 30 * 86400);

// Level 4 & Level 6: 60,000/month, fair-use 2,000/day
const level4DailyLimiter = createLimiterPair('rl_l4_day', 2000, 86400);
const level4MonthlyLimiter = createLimiterPair('rl_l4_month', 60000, 30 * 86400);
const level6DailyLimiter = createLimiterPair('rl_l6_day', 2000, 86400);
const level6MonthlyLimiter = createLimiterPair('rl_l6_month', 60000, 30 * 86400);

// Paid / Legacy default: 500/day
const paidDailyLimiter = createLimiterPair('rl_paid_day', parseInt(process.env.PAID_DAILY_LIMIT || '500', 10), 86400);

// ---------------------------------------------------------------------------
// 3. Signup & Auth Abuse Limiters (Max 5/day per IP, 15/day per /24 subnet)
// ---------------------------------------------------------------------------
const signupIpLimiter = createLimiterPair('rl_sign_ip', 5, 86400);
const signupSubnetLimiter = createLimiterPair('rl_sign_sub', 15, 86400);
const loginIpLimiter = createLimiterPair('rl_login_ip', 20, 300); // 20 attempts per 5m per IP

// Email verification resend & password reset rate limiters:
// 1 request per 60 seconds AND max 3 requests per 12 hours (43,200 seconds)
const email1mLimiter = createLimiterPair('rl_email_1m', 1, 60, 60);
const email12hLimiter = createLimiterPair('rl_email_12h', 3, 12 * 3600, 12 * 3600);

async function consumeEmailRateLimit(identifier) {
    const key = String(identifier || '').trim().toLowerCase();
    if (!key) return;
    try {
        await email1mLimiter.consume(key, 1);
    } catch (rl1m) {
        const waitSecs = Math.max(1, Math.ceil((rl1m.msBeforeNext || 60000) / 1000));
        const err = new Error(`Please wait ${waitSecs} seconds before requesting another email.`);
        err.statusCode = 429;
        err.retryAfter = waitSecs;
        throw err;
    }

    try {
        await email12hLimiter.consume(key, 1);
    } catch (rl12h) {
        const waitMins = Math.max(1, Math.ceil((rl12h.msBeforeNext || 43200000) / 60000));
        const err = new Error(`Maximum of 3 email requests reached for a 12-hour window. Please try again in ${waitMins} minutes.`);
        err.statusCode = 429;
        err.retryAfter = waitMins * 60;
        throw err;
    }
}

/**
 * Atomic UTC Quota Counter Enforcement (day, week, month) in Auth DB
 * 1 search = 1 search regardless of datasets covered.
 * Automatically resets expired day (00:00 UTC), week (Mon 00:00 UTC), or month (1st 00:00 UTC) windows.
 */
const User = require('../../models/User');
const { getTierConfig, getNextUtcResets } = require('./tierConstants');

async function consumeUserQuotaAtomic(userDoc) {
    const now = new Date();
    const nowMs = now.getTime();
    const tierCfg = getTierConfig(userDoc.level);
    const { dayResetAt, weekResetAt, monthResetAt } = getNextUtcResets(now);

    const dayLimit = tierCfg.dailySearchLimit || 15;
    const weekLimit = tierCfg.weeklySearchLimit || (dayLimit * 7);
    const monthLimit = tierCfg.monthlySearchLimit || 450;

    const qc = userDoc.quotaCounters || {};
    const dayExpired = !qc.day?.resetAt || new Date(qc.day.resetAt).getTime() <= nowMs;
    const weekExpired = !qc.week?.resetAt || new Date(qc.week.resetAt).getTime() <= nowMs;
    const monthExpired = !qc.month?.resetAt || new Date(qc.month.resetAt).getTime() <= nowMs;

    // Reset any expired windows atomically first
    if (dayExpired || weekExpired || monthExpired) {
        const resetSet = {};
        if (dayExpired) {
            resetSet['quotaCounters.day.used'] = 0;
            resetSet['quotaCounters.day.resetAt'] = dayResetAt;
        }
        if (weekExpired) {
            resetSet['quotaCounters.week.used'] = 0;
            resetSet['quotaCounters.week.resetAt'] = weekResetAt;
        }
        if (monthExpired) {
            resetSet['quotaCounters.month.used'] = 0;
            resetSet['quotaCounters.month.resetAt'] = monthResetAt;
        }
        await User.updateOne({ _id: userDoc._id }, { $set: resetSet });
    }

    // Atomic conditional increment: only increments if day < dayLimit, week < weekLimit, month < monthLimit
    const updatedUser = await User.findOneAndUpdate(
        {
            _id: userDoc._id,
            'quotaCounters.day.used': { $lt: dayLimit },
            'quotaCounters.week.used': { $lt: weekLimit },
            'quotaCounters.month.used': { $lt: monthLimit }
        },
        {
            $inc: {
                'quotaCounters.day.used': 1,
                'quotaCounters.week.used': 1,
                'quotaCounters.month.used': 1,
                searchCount: 1
            }
        },
        { new: true, projection: { quotaCounters: 1, level: 1, plan: 1 } }
    ).lean();

    if (!updatedUser) {
        // Determine which window was exceeded for a clear message
        const current = await User.findById(userDoc._id).select('quotaCounters level plan').lean();
        const cDay = current?.quotaCounters?.day?.used || 0;
        const cWeek = current?.quotaCounters?.week?.used || 0;
        const cMonth = current?.quotaCounters?.month?.used || 0;

        let windowHit = 'daily';
        let resetAt = current?.quotaCounters?.day?.resetAt || dayResetAt;
        if (cMonth >= monthLimit) {
            windowHit = 'monthly';
            resetAt = current?.quotaCounters?.month?.resetAt || monthResetAt;
        } else if (cWeek >= weekLimit) {
            windowHit = 'weekly';
            resetAt = current?.quotaCounters?.week?.resetAt || weekResetAt;
        }

        const retryAfter = Math.max(60, Math.ceil((new Date(resetAt).getTime() - nowMs) / 1000));
        const err = new Error(`Search ${windowHit} quota limit reached for your plan (${userDoc.level || 'free'}). Resets at ${new Date(resetAt).toISOString()}.`);
        err.statusCode = 429;
        err.retryAfter = retryAfter;
        err.windowHit = windowHit;
        err.resetAt = new Date(resetAt).toISOString();
        throw err;
    }

    const uQc = updatedUser.quotaCounters;
    const remDay = Math.max(0, dayLimit - (uQc?.day?.used || 0));
    const remWeek = Math.max(0, weekLimit - (uQc?.week?.used || 0));
    const remMonth = Math.max(0, monthLimit - (uQc?.month?.used || 0));

    return {
        remainingSearches: Math.min(remDay, remWeek, remMonth),
        resetSeconds: Math.max(1, Math.ceil((new Date(uQc?.day?.resetAt || dayResetAt).getTime() - nowMs) / 1000)),
        quotas: {
            day: { used: uQc.day.used, limit: dayLimit, remaining: remDay, resetAt: new Date(uQc.day.resetAt).toISOString() },
            week: { used: uQc.week.used, limit: weekLimit, remaining: remWeek, resetAt: new Date(uQc.week.resetAt).toISOString() },
            month: { used: uQc.month.used, limit: monthLimit, remaining: remMonth, resetAt: new Date(uQc.month.resetAt).toISOString() }
        }
    };
}

// ---------------------------------------------------------------------------
// 4. Lookup Session Matcher
// ---------------------------------------------------------------------------
const sameSession = (prev, q, now) => {
    if (!prev || !prev.q || !q) return false;
    const isWithin30s = now - prev.ts < 30000;
    const queryNormalized = q.trim().toLowerCase();
    const prevNormalized = prev.q.trim().toLowerCase();
    const isPrefixExtensionOrReduction =
        queryNormalized.startsWith(prevNormalized) || prevNormalized.startsWith(queryNormalized);
    return isWithin30s && isPrefixExtensionOrReduction;
};

/**
 * Track session state. Returns whether this query consumes 1 search quota.
 */
async function evaluateSession(userId, rawQuery) {
    const now = Date.now();
    const redis = getRedisClient();
    const sessionKey = `sess:${userId}`;

    let prev = null;
    if (isRedisReady() && redis) {
        try {
            const raw = await redis.get(sessionKey);
            if (raw) prev = JSON.parse(raw);
        } catch (e) {
            prev = memorySessions.get(userId) || null;
        }
    } else {
        prev = memorySessions.get(userId) || null;
    }

    if (sameSession(prev, rawQuery, now)) {
        // Same session: refresh timestamp and keep session ID, 0 quota consumed
        const updated = { id: prev.id, q: rawQuery, ts: now };
        if (isRedisReady() && redis) {
            try {
                await redis.set(sessionKey, JSON.stringify(updated), 'EX', 30);
            } catch (_) {}
        }
        memorySessions.set(userId, updated);
        return { isNewSession: false, sessionId: prev.id };
    }

    // New session: generate ID and consume 1 quota
    const newSessionId = `s_${now}_${Math.random().toString(36).slice(2, 8)}`;
    const newSession = { id: newSessionId, q: rawQuery, ts: now };

    if (isRedisReady() && redis) {
        try {
            await redis.set(sessionKey, JSON.stringify(newSession), 'EX', 30);
        } catch (_) {}
    }
    memorySessions.set(userId, newSession);
    return { isNewSession: true, sessionId: newSessionId };
}

/**
 * Check kill switch status
 */
async function isKillSwitchActive(dataset = null) {
    if (process.env.KILL_SWITCH_ACTIVE === 'true') return true;
    const redis = getRedisClient();
    if (!isRedisReady() || !redis) return false;
    try {
        const globalSwitch = await redis.get('kill_switch:all');
        if (globalSwitch === '1') return true;
        if (dataset) {
            const datasetSwitch = await redis.get(`kill_switch:${dataset}`);
            if (datasetSwitch === '1') return true;
        }
    } catch (_) {}
    return false;
}

/**
 * Asynchronous logger to SearchEvent and UsageDaily (Never blocks request response)
 */
function logSearchAsync(payload) {
    setImmediate(async () => {
        try {
            const {
                userId,
                query,
                queryType,
                datasetsSearched,
                resultCountPerDataset,
                totalResults,
                found,
                sessionId,
                ip,
                userAgent,
                plan,
                postcodes = []
            } = payload;

            // 1. Record raw event with 90-day TTL in auth DB
            await SearchEvent.create({
                userId,
                time: new Date(),
                normalizedQuery: (query || '').trim().toLowerCase(),
                queryType: queryType || 'other',
                datasetsSearched: datasetsSearched || [],
                resultCountPerDataset: resultCountPerDataset || {},
                totalResults: totalResults || 0,
                found: !!found,
                searchSessionId: sessionId,
                ip,
                ipRisk: payload.ipRisk,
                userAgent
            }).catch(err => logger.error(`[SearchEvent] write failed: ${err.message}`));

            // 2. Queue not-found searches for review
            if (!found && query && (queryType === 'postcode' || queryType === 'address' || queryType === 'business')) {
                const normalized = query.trim().toUpperCase();
                await NotFoundQueue.findOneAndUpdate(
                    { normalizedQuery: normalized },
                    {
                        $inc: { count: 1 },
                        $set: { lastSeen: new Date(), queryType },
                        $setOnInsert: { firstSeen: new Date(), status: 'new' },
                        $addToSet: { sampleUserIds: userId }
                    },
                    { upsert: true }
                ).catch(err => logger.error(`[NotFoundQueue] write failed: ${err.message}`));
            }

            // 3. Roll up into UsageDaily in auth DB
            if (userId) {
                const dateKey = new Date().toISOString().slice(0, 10);
                const safePostcodes = (postcodes || []).slice(0, 50);
                await UsageDaily.findOneAndUpdate(
                    { userId, date: dateKey },
                    {
                        $inc: { searchCount: 1, rowCount: totalResults || 0, distinctPostcodeCount: safePostcodes.length },
                        $setOnInsert: { plan: plan || 'free' },
                        $addToSet: { distinctPostcodes: { $each: safePostcodes } }
                    },
                    { upsert: true }
                ).catch(err => logger.error(`[UsageDaily] rollup failed: ${err.message}`));

                // Enforce 500-entry max cap on distinctPostcodes
                await UsageDaily.updateOne(
                    { userId, date: dateKey, 'distinctPostcodes.500': { $exists: true } },
                    { $push: { distinctPostcodes: { $each: [], $slice: 500 } } }
                ).catch(() => {});
            }
        } catch (err) {
            logger.error(`[RateLimiterService] logSearchAsync error: ${err.message}`);
        }
    });
}

// ---------------------------------------------------------------------------
// 5. FIFO Credit-Bucket Deduction & One-Off 5 Deep Data Trial Engine
// ---------------------------------------------------------------------------
const memoryDeepDataSessions = new Map();
const memoryGooglePlacesMonthly = new Map();

/**
 * Checks if a searchSessionId has already paid 1 Deep Data credit (or 1 trial lookup)
 * so switching across the 5 Deep Data tabs for the same query costs 0 extra credits.
 */
async function hasDeepDataSessionConsumed(sessionId) {
    if (!sessionId) return false;
    const redis = getRedisClient();
    const key = `dd_sess:${sessionId}`;
    if (isRedisReady() && redis) {
        try {
            const val = await redis.get(key);
            if (val === '1') return true;
        } catch (_) {}
    }
    const memTs = memoryDeepDataSessions.get(sessionId);
    if (memTs && (Date.now() - memTs < 300000)) return true;
    return false;
}

async function markDeepDataSessionConsumed(sessionId) {
    if (!sessionId) return;
    const redis = getRedisClient();
    const key = `dd_sess:${sessionId}`;
    if (isRedisReady() && redis) {
        try {
            await redis.set(key, '1', 'EX', 300); // 5-minute window for tab switching on same session
        } catch (_) {}
    }
    memoryDeepDataSessions.set(sessionId, Date.now());
}

/**
 * Atomically deducts 1 credit from the user's oldest non-expired pack (FIFO) in `bucketName`.
 * bucketName: 'osm' | 'paf' | 'google_place' | 'deep_data'
 */
async function consumeCreditBucketAtomic(userDoc, bucketName) {
    const nowMs = Date.now();
    const rawPacks = Array.isArray(userDoc?.creditPacks) ? userDoc.creditPacks : [];
    const eligible = rawPacks
        .filter((p) => p && p.bucket === bucketName && Number(p.remainingCredits) > 0 && p.expiresAt && new Date(p.expiresAt).getTime() > nowMs)
        .sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime());

    if (eligible.length === 0) {
        return { deducted: false, bucket: bucketName, packId: null, updatedUser: null };
    }

    // Try FIFO packs in order in case of concurrent requests
    for (const targetPack of eligible) {
        const updatedUser = await User.findOneAndUpdate(
            {
                _id: userDoc._id,
                creditPacks: {
                    $elemMatch: {
                        packId: targetPack.packId,
                        bucket: bucketName,
                        remainingCredits: { $gt: 0 },
                        expiresAt: { $gt: new Date(nowMs) }
                    }
                }
            },
            {
                $inc: {
                    'creditPacks.$.remainingCredits': -1,
                    searchCount: 1
                }
            },
            { new: true }
        );

        if (updatedUser) {
            return {
                deducted: true,
                bucket: bucketName,
                packId: targetPack.packId,
                updatedUser
            };
        }
    }

    return { deducted: false, bucket: bucketName, packId: null, updatedUser: null };
}

/**
 * Atomically deducts 1 lookup from the user's one-off 5 Free Sandbox Deep Data trial lookups (`freeDeepDataRemaining`).
 * Never resets.
 */
async function consumeFreeDeepDataTrialAtomic(userDoc) {
    // If legacy user document doesn't have freeDeepDataRemaining persisted yet, backfill 5 first
    if (typeof userDoc.freeDeepDataRemaining !== 'number') {
        await User.updateOne(
            { _id: userDoc._id, freeDeepDataRemaining: { $exists: false } },
            { $set: { freeDeepDataRemaining: 5, freeDeepDataInitial: 5 } }
        );
    }

    const updatedUser = await User.findOneAndUpdate(
        {
            _id: userDoc._id,
            freeDeepDataRemaining: { $gt: 0 }
        },
        {
            $inc: {
                freeDeepDataRemaining: -1,
                searchCount: 1
            }
        },
        { new: true }
    );

    if (!updatedUser) {
        return { deducted: false, remainingTrial: 0, updatedUser: null };
    }

    return {
        deducted: true,
        remainingTrial: updatedUser.freeDeepDataRemaining,
        updatedUser
    };
}

/**
 * Tracks global platform Google Places API calls per calendar month (UTC)
 * and logs/triggers an internal admin warning when approaching 45,000 / month.
 */
const GOOGLE_PLACES_WARN_LIMIT = 40000;
const GOOGLE_PLACES_ALERT_LIMIT = 45000;

async function recordGooglePlacesPlatformUsage(incrementBy = 1) {
    const monthKey = new Date().toISOString().slice(0, 7); // 'YYYY-MM'
    const redisKey = `platform:google_places:${monthKey}`;
    const redis = getRedisClient();
    let currentCount = 0;

    if (isRedisReady() && redis) {
        try {
            currentCount = await redis.incrby(redisKey, incrementBy);
            if (currentCount === incrementBy) {
                await redis.expire(redisKey, 45 * 86400); // 45 days retention
            }
        } catch (_) {
            currentCount = (memoryGooglePlacesMonthly.get(monthKey) || 0) + incrementBy;
            memoryGooglePlacesMonthly.set(monthKey, currentCount);
        }
    } else {
        currentCount = (memoryGooglePlacesMonthly.get(monthKey) || 0) + incrementBy;
        memoryGooglePlacesMonthly.set(monthKey, currentCount);
    }

    if (currentCount >= GOOGLE_PLACES_ALERT_LIMIT) {
        logger.error(`[PLATFORM ALERT] Google Places monthly usage for ${monthKey} has reached ${currentCount} / ${GOOGLE_PLACES_ALERT_LIMIT} calls (tier threshold)!`);
    } else if (currentCount >= GOOGLE_PLACES_WARN_LIMIT && currentCount % 500 === 0) {
        logger.warn(`[PLATFORM WARNING] Google Places monthly usage for ${monthKey} is approaching 45,000 limit (${currentCount} / ${GOOGLE_PLACES_ALERT_LIMIT}).`);
    }

    return {
        month: monthKey,
        used: currentCount,
        limit: GOOGLE_PLACES_ALERT_LIMIT,
        warnThreshold: GOOGLE_PLACES_WARN_LIMIT,
        alertThreshold: GOOGLE_PLACES_ALERT_LIMIT,
        isWarning: currentCount >= GOOGLE_PLACES_WARN_LIMIT,
        isCritical: currentCount >= GOOGLE_PLACES_ALERT_LIMIT,
        status: currentCount >= GOOGLE_PLACES_ALERT_LIMIT ? 'alert' : currentCount >= GOOGLE_PLACES_WARN_LIMIT ? 'warning' : 'healthy'
    };
}

async function getGooglePlacesPlatformUsage() {
    const monthKey = new Date().toISOString().slice(0, 7);
    const redisKey = `platform:google_places:${monthKey}`;
    const redis = getRedisClient();
    let currentCount = 0;

    if (isRedisReady() && redis) {
        try {
            const raw = await redis.get(redisKey);
            currentCount = raw ? parseInt(raw, 10) || 0 : 0;
        } catch (_) {
            currentCount = memoryGooglePlacesMonthly.get(monthKey) || 0;
        }
    } else {
        currentCount = memoryGooglePlacesMonthly.get(monthKey) || 0;
    }

    return {
        month: monthKey,
        used: currentCount,
        limit: GOOGLE_PLACES_ALERT_LIMIT,
        warnThreshold: GOOGLE_PLACES_WARN_LIMIT,
        alertThreshold: GOOGLE_PLACES_ALERT_LIMIT,
        isWarning: currentCount >= GOOGLE_PLACES_WARN_LIMIT,
        isCritical: currentCount >= GOOGLE_PLACES_ALERT_LIMIT,
        status: currentCount >= GOOGLE_PLACES_ALERT_LIMIT ? 'alert' : currentCount >= GOOGLE_PLACES_WARN_LIMIT ? 'warning' : 'healthy'
    };
}

module.exports = {
    suggest10sLimiter,
    suggestHourLimiter,
    freeBasicDailyLimiter,
    freeAdvancedDailyLimiter,
    level1DailyLimiter,
    level1WeeklyLimiter,
    level1MonthlyLimiter,
    level2DailyLimiter,
    level2MonthlyLimiter,
    level2HighDailyLimiter,
    level2HighMonthlyLimiter,
    level3DailyLimiter,
    level3MonthlyLimiter,
    level4DailyLimiter,
    level4MonthlyLimiter,
    level5DailyLimiter,
    level5MonthlyLimiter,
    level6DailyLimiter,
    level6MonthlyLimiter,
    paidDailyLimiter,
    signupIpLimiter,
    signupSubnetLimiter,
    loginIpLimiter,
    email1mLimiter,
    email12hLimiter,
    consumeEmailRateLimit,
    consumeUserQuotaAtomic,
    consumeCreditBucketAtomic,
    consumeFreeDeepDataTrialAtomic,
    hasDeepDataSessionConsumed,
    markDeepDataSessionConsumed,
    recordGooglePlacesPlatformUsage,
    getGooglePlacesPlatformUsage,
    evaluateSession,
    isKillSwitchActive,
    logSearchAsync
};
