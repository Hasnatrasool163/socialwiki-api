/**
 * rmTierGuard.js
 *
 * Central data-layer & tier-enforcement guard for Royal Mail (PAF) vs Basic (OSM + Internal) access.
 *
 * Security & Compliance Invariants:
 * 1. Fail-closed: Missing, unknown, or non-premium tier ALWAYS resolves to 'basic'.
 * 2. Admin accounts (role/level/plan === 'admin') always resolve to 'premium' with zero rate-limit restrictions.
 * 3. Data-layer enforcement: Every RM collection read (address_master_merged, search_dictionary)
 *    MUST go through getRmCollection(db, name, addressTier), which throws if addressTier !== 'premium'.
 * 4. Strict Nominatim door-level guard: Blocks sequential house/building/house_number listings for basic tier.
 */

const { LRUCache } = require('lru-cache');
const User = require('../models/User');
const { resolveUserEntitlements } = require('./limiter/tierConstants');

const RM_PROTECTED_COLLECTIONS = new Set([
    'address_master_merged',
    'search_dictionary',
    'sector_streets',
    'street_verification'
]);

// Short 60s entitlement cache keyed by userId so autocomplete endpoints stay sub-5ms
const entitlementCache = new LRUCache({
    max: 5000,
    ttl: 1000 * 60 // 60 seconds
});

/**
 * Resolve addressTier ('basic' | 'premium') and isAdmin flag for an authenticated request.
 * Fail-closed: always defaults to 'basic' if user cannot be verified as premium/admin.
 */
async function resolveRequestAddressTier(req) {
    const tokenUser = req?.user;
    if (!tokenUser) {
        return { addressTier: 'basic', isAdmin: false, hasSocialBoltOn: false };
    }

    // Admin always has unrestricted premium access without extra DB round-trip
    if (tokenUser.role === 'admin' || tokenUser.level === 'admin' || tokenUser.plan === 'admin') {
        return { addressTier: 'premium', isAdmin: true, hasSocialBoltOn: true };
    }

    const userId = String(tokenUser.id || tokenUser._id || '');
    if (!userId) {
        return { addressTier: 'basic', isAdmin: false, hasSocialBoltOn: false };
    }

    const cached = entitlementCache.get(userId);
    if (cached) {
        return cached;
    }

    try {
        const dbUser = await User.findById(userId)
            .select('role level plan addressTier hasSocialBoltOn')
            .lean();

        if (!dbUser) {
            return { addressTier: 'basic', isAdmin: false, hasSocialBoltOn: false };
        }

        const isAdmin = dbUser.role === 'admin' || dbUser.level === 'admin' || dbUser.plan === 'admin';
        const entitlements = resolveUserEntitlements(dbUser);
        const resolved = {
            addressTier: isAdmin || entitlements.addressTier === 'premium' ? 'premium' : 'basic',
            isAdmin,
            hasSocialBoltOn: isAdmin || Boolean(entitlements.hasSocialBoltOn)
        };

        entitlementCache.set(userId, resolved);
        return resolved;
    } catch (_) {
        // Fail-closed on DB errors
        return { addressTier: 'basic', isAdmin: false, hasSocialBoltOn: false };
    }
}

/**
 * Data-layer guard for Royal Mail / PAF-derived collections.
 * Throws immediately if addressTier is not 'premium'.
 */
function getRmCollection(db, collectionName, addressTier) {
    if (addressTier !== 'premium') {
        const err = new Error(`RM_TIER_FORBIDDEN: Basic tier is not permitted to access '${collectionName}'`);
        err.code = 'RM_TIER_FORBIDDEN';
        err.statusCode = 403;
        throw err;
    }
    if (!db) {
        throw new Error('Database connection unavailable');
    }
    return db.collection(collectionName);
}

/**
 * Detect whether the user explicitly typed a house/door number in a Nominatim query
 * (ignoring digits that belong to a UK postcode like SW1A 2AA or DN41 7).
 */
function queryHasUserHouseNumber(q = '', street = '') {
    const combined = `${street || ''} ${q || ''}`.trim();
    if (!combined) return false;

    // Strip UK full postcodes, sectors, and outcodes before checking for house numbers
    const withoutPostcodes = combined
        .replace(/\b[A-Z]{1,2}[0-9][A-Z0-9]?\s*[0-9][A-Z]{2}\b/gi, ' ')
        .replace(/\b[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]?\b/gi, ' ')
        .replace(/\b[A-Z]{1,2}[0-9][A-Z0-9]?\b/gi, ' ')
        .trim();

    if (!withoutPostcodes) return false;

    // Match explicit house number or range (e.g., "10", "57A", "12-14"), excluding ordinals like "1st" / "2nd"
    return /(?:^|[\s,])(\d+[a-z]?(?:-\d+[a-z]?)?)(?=\s+[a-z]|$)/i.test(withoutPostcodes)
        && !/^\d+(?:st|nd|rd|th)\b/i.test(withoutPostcodes);
}

const DOOR_LEVEL_TYPES = new Set([
    'house',
    'building',
    'house_number',
    'residential',
    'apartments',
    'terrace',
    'detached',
    'semidetached_house'
]);

function isDoorLevelNominatimHit(hit) {
    if (!hit || typeof hit !== 'object') return false;
    const addrType = String(hit.addresstype || '').toLowerCase();
    const hitType = String(hit.type || '').toLowerCase();
    const hitCategory = String(hit.category || '').toLowerCase();
    const hasHouseNumber = Boolean(hit.address && hit.address.house_number);

    if (hasHouseNumber) return true;
    if (addrType === 'house' || addrType === 'building' || addrType === 'house_number') return true;
    if (hitCategory === 'place' && hitType === 'house') return true;
    if (hitCategory === 'building' && DOOR_LEVEL_TYPES.has(hitType)) return true;
    return false;
}

/**
 * Strict Door-Level Guard for Nominatim search results on the Basic (OSM) tier:
 * - If user did NOT type a house number: block ALL door-level hits (house, building, house_number)
 *   so OSM can never return sequential door lists (e.g. 1, 2, 3, 4, 5 High Street).
 * - If user DID type a house number: allow at most ONE door-level hit (no multi-door enumeration).
 * - Premium & Admin tiers pass through unmodified.
 */
function applyNominatimDoorGuard(results, { q = '', street = '', addressTier = 'basic' } = {}) {
    if (!Array.isArray(results) || results.length === 0) return [];
    if (addressTier === 'premium') return results;

    const userTypedNumber = queryHasUserHouseNumber(q, street);

    if (!userTypedNumber) {
        // Street/locality/postcode/POI level only — block all door-level nodes
        return results.filter(hit => !isDoorLevelNominatimHit(hit));
    }

    // User typed a specific door number: allow at most 1 door-level hit alongside non-door context hits
    let doorHitKept = false;
    const filtered = [];
    for (const hit of results) {
        if (isDoorLevelNominatimHit(hit)) {
            if (!doorHitKept) {
                doorHitKept = true;
                filtered.push(hit);
            }
        } else {
            filtered.push(hit);
        }
    }
    return filtered;
}

/**
 * Invalidate cached entitlement for a user (call if admin updates user tier)
 */
function clearEntitlementCache(userId) {
    if (userId) entitlementCache.delete(String(userId));
}

module.exports = {
    RM_PROTECTED_COLLECTIONS,
    resolveRequestAddressTier,
    getRmCollection,
    queryHasUserHouseNumber,
    isDoorLevelNominatimHit,
    applyNominatimDoorGuard,
    clearEntitlementCache
};
