/**
 * services/publicStatsService.js
 *
 * Single source of truth for public dataset totals and 24-hour ingestion growth.
 *
 * Design & Security Guarantees:
 * - Returns ONLY public display counts (never collection names, index specs, storage sizes, or raw errors).
 * - Totals use O(1) estimatedDocumentCount().
 * - Last-24h growth uses primary _id ObjectId timestamp index with maxTimeMS(4000).
 * - 3-tier resilience: Redis hot cache (30m TTL) -> Last-good sync (Redis + memory) -> 1st-sync baseline default.
 * - Single-flight refresh lock prevents thundering-herd DB hits when cache expires.
 */

const mongoose = require('mongoose');
const { ObjectId } = mongoose.Types;
const { getRedisClient, isRedisReady } = require('../config/redis');
const logger = require('../config/logger');

const REDIS_LIVE_KEY = 'public:stats:live:v1';
const REDIS_LAST_GOOD_KEY = 'public:stats:last_good:v1';
const CACHE_TTL_SECONDS = 1800; // 30 minutes
const COUNT_TIMEOUT_MS = 4000;

// 1st-sync validated baseline defaults (2026-11-25 live snapshot)
// Guarantees frontend NEVER receives 0, null, NaN, or dash even on cold boot / DB hiccup.
const BASELINE_STATS = Object.freeze({
    totalRecords: 223202911,
    addedLast24h: 2766135,
    updatedAt: '2026-11-25T10:21:22.000Z',
    datasets: {
        addresses:      { total: 36209075 },
        socialScrapes:  { total: 106172555, addedLast24h: 1954721 },
        websites:       { total: 689657 },
        screenshots:    { total: 41831688,  addedLast24h: 811414 },
        companies:      { total: 5698274 },
        propertyPrices: { total: 31082330 },
        businesses:     { total: 1519332 },
        vat:            { liveApi: true }
    }
});

let memoryLiveStats = null;
let memoryLiveExpiresAt = 0;
let memoryLastGoodStats = null;
let refreshInFlight = null;

function safePositive(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function safeNonNegative(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function sanitizeStats(raw) {
    if (!raw || typeof raw !== 'object' || !raw.datasets) {
        return { ...BASELINE_STATS, datasets: { ...BASELINE_STATS.datasets } };
    }
    const d = raw.datasets;
    const b = BASELINE_STATS.datasets;

    const addresses = safePositive(d.addresses?.total, b.addresses.total);
    const socialScrapes = safePositive(d.socialScrapes?.total, b.socialScrapes.total);
    const websites = safePositive(d.websites?.total, b.websites.total);
    const screenshots = safePositive(d.screenshots?.total, b.screenshots.total);
    const companies = safePositive(d.companies?.total, b.companies.total);
    const propertyPrices = safePositive(d.propertyPrices?.total, b.propertyPrices.total);
    const businesses = safePositive(d.businesses?.total, b.businesses.total);

    const social24h = safeNonNegative(d.socialScrapes?.addedLast24h, b.socialScrapes.addedLast24h);
    const ss24h = safeNonNegative(d.screenshots?.addedLast24h, b.screenshots.addedLast24h);

    const totalRecords =
        addresses + socialScrapes + websites + screenshots + companies + propertyPrices + businesses;
    const addedLast24h = social24h + ss24h;

    return {
        totalRecords,
        addedLast24h,
        updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString(),
        datasets: {
            addresses:      { total: addresses },
            socialScrapes:  { total: socialScrapes, addedLast24h: social24h },
            websites:       { total: websites },
            screenshots:    { total: screenshots, addedLast24h: ss24h },
            companies:      { total: companies },
            propertyPrices: { total: propertyPrices },
            businesses:     { total: businesses },
            vat:            { liveApi: true }
        }
    };
}

async function computeFreshStats(db) {
    if (!db) throw new Error('DB not connected');

    const since24hOid = ObjectId.createFromTime(Math.floor((Date.now() - 86400000) / 1000));

    const safeEstimated = (colName, fallback) =>
        db.collection(colName)
            .estimatedDocumentCount({ maxTimeMS: COUNT_TIMEOUT_MS })
            .then((n) => safePositive(n, fallback))
            .catch(() => fallback);

    const safe24hCount = (colName, fallback) =>
        db.collection(colName)
            .countDocuments({ _id: { $gte: since24hOid } }, { maxTimeMS: COUNT_TIMEOUT_MS })
            .then((n) => safeNonNegative(n, fallback))
            .catch(() => fallback);

    const prev = memoryLastGoodStats || BASELINE_STATS;
    const pd = prev.datasets;

    const [
        addresses,
        socialScrapes,
        websites,
        screenshots,
        companies,
        propertyPrices,
        businesses,
        social24h,
        ss24h
    ] = await Promise.all([
        safeEstimated('address_master_merged', pd.addresses.total),
        safeEstimated('socialscrapes', pd.socialScrapes.total),
        safeEstimated('website_postcode', pd.websites.total),
        safeEstimated('screenshot_urls', pd.screenshots.total),
        safeEstimated('company_house', pd.companies.total),
        safeEstimated('prop_price', pd.propertyPrices.total),
        safeEstimated('botsol', pd.businesses.total),
        safe24hCount('socialscrapes', pd.socialScrapes.addedLast24h),
        safe24hCount('screenshot_urls', pd.screenshots.addedLast24h)
    ]);

    return sanitizeStats({
        updatedAt: new Date().toISOString(),
        datasets: {
            addresses:      { total: addresses },
            socialScrapes:  { total: socialScrapes, addedLast24h: social24h },
            websites:       { total: websites },
            screenshots:    { total: screenshots, addedLast24h: ss24h },
            companies:      { total: companies },
            propertyPrices: { total: propertyPrices },
            businesses:     { total: businesses },
            vat:            { liveApi: true }
        }
    });
}

async function persistStatsToCache(stats) {
    memoryLiveStats = stats;
    memoryLiveExpiresAt = Date.now() + CACHE_TTL_SECONDS * 1000;
    memoryLastGoodStats = stats;

    try {
        const redis = getRedisClient();
        if (isRedisReady() && redis) {
            const payload = JSON.stringify(stats);
            await Promise.all([
                redis.set(REDIS_LIVE_KEY, payload, 'EX', CACHE_TTL_SECONDS),
                redis.set(REDIS_LAST_GOOD_KEY, payload)
            ]);
        }
    } catch (err) {
        logger.warn(`[PublicStats] Redis cache write skipped: ${err.message}`);
    }
}

async function readRedisKey(key) {
    try {
        const redis = getRedisClient();
        if (isRedisReady() && redis) {
            const raw = await redis.get(key);
            if (raw) return sanitizeStats(JSON.parse(raw));
        }
    } catch (_) {}
    return null;
}

async function getPublicStats(db) {
    // 1. Hot in-memory cache (<1ms)
    if (memoryLiveStats && Date.now() < memoryLiveExpiresAt) {
        return memoryLiveStats;
    }

    // 2. Hot Redis cache (<2ms)
    const redisLive = await readRedisKey(REDIS_LIVE_KEY);
    if (redisLive) {
        memoryLiveStats = redisLive;
        memoryLiveExpiresAt = Date.now() + CACHE_TTL_SECONDS * 1000;
        memoryLastGoodStats = redisLive;
        return redisLive;
    }

    // 3. Single-flight live DB refresh
    if (!refreshInFlight) {
        refreshInFlight = computeFreshStats(db)
            .then(async (fresh) => {
                await persistStatsToCache(fresh);
                return fresh;
            })
            .catch(async (err) => {
                logger.warn(`[PublicStats] Live refresh failed, falling back: ${err.message}`);
                const redisLastGood = await readRedisKey(REDIS_LAST_GOOD_KEY);
                return redisLastGood || memoryLastGoodStats || sanitizeStats(BASELINE_STATS);
            })
            .finally(() => {
                refreshInFlight = null;
            });
    }

    // If we already have a last-good snapshot, return it immediately while refresh updates in background
    if (memoryLastGoodStats) {
        return memoryLastGoodStats;
    }

    return await refreshInFlight;
}

module.exports = {
    getPublicStats,
    BASELINE_STATS
};
