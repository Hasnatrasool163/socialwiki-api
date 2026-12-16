/**
 * tierConstants.js
 * 
 * Single source of truth for subscription levels, plan identifiers,
 * rate limits, quotas, address tiers (Basic / Premium), and Social Bolt-On entitlements.
 * Shared between rate limiters, admin controllers, and frontend reference views.
 */

const TIER_CONSTANTS = {
    free: {
        level: 'free',
        plan: 'free',
        label: 'Free — Community Sandbox',
        priceDisplay: '£0 / Free forever',
        billingType: 'Free Tier',
        dailySearchLimit: 15,
        weeklySearchLimit: 105,
        monthlySearchLimit: 450,
        rmTrialWeeks: 8,
        advTrialWeeks: 1,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: false,
        description: '15 lookups/day (~450/mo) — Basic UK Address + Companies House (8w), 1w Social preview',
        datasets: [
            'UK Address Validation (RM)',
            'Companies House (CH) — Name & Registered Address',
            'Postcode Centroid & Map Pin View',
            'Limited Multi-DB Preview (First 7 days)'
        ],
        badgeVariant: 'secondary'
    },
    level1: {
        level: 'level1',
        plan: 'level1',
        label: 'Level 1 — PAYG Starter',
        priceDisplay: '£0.04 / lookup',
        billingType: 'Pre-Paid Balance',
        dailySearchLimit: 100,
        weeklySearchLimit: 400,
        monthlySearchLimit: 1000,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: false,
        description: 'Up to 1,000 lookups/month (100/day fair-use) — Basic Address + Companies House',
        datasets: [
            'UK Address Validation (RM)',
            'Companies House (CH) — Name & Registered Address',
            'Single Street & House Validation',
            'Optional: Enable + Social Bolt-On'
        ],
        badgeVariant: 'emerald'
    },
    level2: {
        level: 'level2',
        plan: 'level2',
        label: 'Level 2 — PAYG Pro',
        priceDisplay: '£0.025 / lookup',
        billingType: 'Pre-Paid Balance',
        dailySearchLimit: 300,
        weeklySearchLimit: 1500,
        monthlySearchLimit: 5000,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: false,
        description: 'Up to 5,000 lookups/month (300/day fair-use) — Basic Address + Companies House',
        datasets: [
            'UK Address Validation (RM)',
            'Companies House (CH) — Name & Registered Address',
            'Higher Concurrent API Burst Limits',
            'Optional: Enable + Social Bolt-On'
        ],
        badgeVariant: 'blue'
    },
    level3: {
        level: 'level3',
        plan: 'level3',
        label: 'Level 3 — Scale Subscription',
        priceDisplay: '£39 / month',
        billingType: 'Monthly Subscription',
        dailySearchLimit: 500,
        weeklySearchLimit: 3500,
        monthlySearchLimit: 15000,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: false,
        description: 'Up to 15,000 requests/month (500/day fair-use) — Address + Companies House',
        datasets: [
            'UK Address Validation (RM)',
            'Companies House (CH) — Name & Registered Address',
            'Sub-5ms Self-Hosted UK Geocoding',
            'Optional: Enable + Social Bolt-On'
        ],
        badgeVariant: 'indigo'
    },
    level4: {
        level: 'level4',
        plan: 'level4',
        label: 'Level 4 — Enterprise Scale',
        priceDisplay: '£119 / month',
        billingType: 'Monthly Subscription',
        dailySearchLimit: 2000,
        weeklySearchLimit: 14000,
        monthlySearchLimit: 60000,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: false,
        description: 'Up to 60,000 requests/month (2,000/day fair-use) — High-Velocity Address + CH',
        datasets: [
            'UK Address Validation (RM)',
            'Companies House (CH) — Name & Registered Address',
            'Uncapped Concurrency on Dedicated Workers',
            'Optional: Enable + Social Bolt-On'
        ],
        badgeVariant: 'amber'
    },
    level5: {
        level: 'level5',
        plan: 'level5',
        label: 'Level 5 — Unified Growth (Address + Social)',
        priceDisplay: '£79 / month',
        billingType: 'Monthly Subscription',
        dailySearchLimit: 500,
        weeklySearchLimit: 3500,
        monthlySearchLimit: 15000,
        defaultAddressTier: 'basic',
        defaultSocialBoltOn: true,
        description: 'Up to 15,000 requests/month across Address + Companies House + Social Footprints',
        datasets: [
            'UK Address Validation (RM) & Companies House (CH)',
            'Social Bolt-On Included (www XREF Cascade)',
            'Social Scrapes & Public Handles',
            'Located Businesses & Websites by Postcode',
            'Screenshots & Property Prices'
        ],
        badgeVariant: 'blue'
    },
    level6: {
        level: 'level6',
        plan: 'paid',
        label: 'Level 6 — Unified Enterprise (Address + Social)',
        priceDisplay: '£199 / month',
        billingType: 'Monthly Subscription',
        dailySearchLimit: 2000,
        weeklySearchLimit: 14000,
        monthlySearchLimit: 60000,
        defaultAddressTier: 'premium',
        defaultSocialBoltOn: true,
        description: 'Up to 60,000 requests/month — Door-Level Address + CH + Full Social Intelligence',
        datasets: [
            'UK Address Validation (Basic & Premium) + Companies House (CH)',
            'Social Bolt-On Included (Full www XREF Cascade)',
            'Social Scrapes, Located Businesses, Websites & Screenshots',
            'Property Prices & Custom Batch Enrichment'
        ],
        badgeVariant: 'purple'
    }
};

// Legacy level fallbacks so existing accounts on trial / level2_high / business resolve cleanly
const LEGACY_TIER_FALLBACKS = {
    trial: {
        ...TIER_CONSTANTS.free,
        level: 'free',
        plan: 'trial',
        label: 'Free Trial'
    },
    level2_high: {
        ...TIER_CONSTANTS.level2,
        level: 'level2_high',
        plan: 'level2_high',
        label: 'Level 2 High (Legacy 3,000/mo)',
        dailySearchLimit: 300,
        weeklySearchLimit: 2100,
        monthlySearchLimit: 3000,
        defaultSocialBoltOn: true
    },
    business: {
        ...TIER_CONSTANTS.level6,
        level: 'business',
        plan: 'paid',
        label: 'Business (Legacy Enterprise)',
        dailySearchLimit: 500,
        weeklySearchLimit: 3500,
        monthlySearchLimit: 15000,
        defaultSocialBoltOn: true
    },
    admin: {
        ...TIER_CONSTANTS.level6,
        level: 'admin',
        plan: 'admin',
        label: 'Administrator (Unrestricted)',
        dailySearchLimit: 999999,
        weeklySearchLimit: 999999,
        monthlySearchLimit: 999999,
        defaultAddressTier: 'premium',
        defaultSocialBoltOn: true
    }
};

const ACCESS_MODES = [
    {
        id: 'basic',
        label: 'Basic (Address + CH)',
        addressTier: 'basic',
        hasSocialBoltOn: false,
        description: 'Postcode & Street confirmation (RM) + Companies House (Name & Registered Address). Order-page autofill eligible.'
    },
    {
        id: 'basic_social',
        label: 'Basic + Social Bolt-On',
        addressTier: 'basic',
        hasSocialBoltOn: true,
        description: 'Basic Address + Companies House + Full www Social XREF Cascade (Businesses, Social Scrapes, Websites, Screenshots, Property Prices).'
    },
    {
        id: 'premium',
        label: 'Premium (OS GB Door-Level + CH)',
        addressTier: 'premium',
        hasSocialBoltOn: false,
        description: 'OS GB AddressBase door-level precision + Basic RM + Companies House (Name & Registered Address). Order-page autofill eligible.'
    },
    {
        id: 'premium_social',
        label: 'Premium + Social Bolt-On',
        addressTier: 'premium',
        hasSocialBoltOn: true,
        description: 'OS GB Door-Level Address + Companies House + Full www Social XREF Cascade across all datasets.'
    }
];

/**
 * Mapping table from level selection to { level, plan, defaultAddressTier, defaultSocialBoltOn }
 * Admin is explicitly omitted (cannot assign admin role or tier via level change).
 */
const LEVEL_PLAN_MAPPING = {
    free:        { level: 'free',        plan: 'free',        addressTier: 'basic',   hasSocialBoltOn: false },
    trial:       { level: 'free',        plan: 'trial',       addressTier: 'basic',   hasSocialBoltOn: false },
    level1:      { level: 'level1',      plan: 'level1',      addressTier: 'basic',   hasSocialBoltOn: false },
    level2:      { level: 'level2',      plan: 'level2',      addressTier: 'basic',   hasSocialBoltOn: false },
    level3:      { level: 'level3',      plan: 'level3',      addressTier: 'basic',   hasSocialBoltOn: false },
    level4:      { level: 'level4',      plan: 'level4',      addressTier: 'basic',   hasSocialBoltOn: false },
    level5:      { level: 'level5',      plan: 'level5',      addressTier: 'basic',   hasSocialBoltOn: true  },
    level6:      { level: 'level6',      plan: 'paid',        addressTier: 'premium', hasSocialBoltOn: true  },
    level2_high: { level: 'level2_high', plan: 'level2_high', addressTier: 'basic',   hasSocialBoltOn: true  },
    business:    { level: 'business',    plan: 'paid',        addressTier: 'premium', hasSocialBoltOn: true  }
};

const ALL_LOOKUP_TABS = ['rm', 'company', 'prop', 'website', 'screenshot', 'social', 'business'];
const CORE_LOOKUP_TABS = ['rm', 'company'];
const SOCIAL_BOLT_ON_TABS = ['prop', 'website', 'screenshot', 'social', 'business'];
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function getTierConfig(level) {
    return TIER_CONSTANTS[level] || LEGACY_TIER_FALLBACKS[level] || TIER_CONSTANTS.free;
}

/**
 * Compute next UTC reset timestamps for day (00:00 UTC), week (Monday 00:00 UTC), and month (1st 00:00 UTC)
 */
function getNextUtcResets(nowDate = new Date()) {
    const now = new Date(nowDate);

    // Next 00:00:00 UTC
    const nextDay = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1,
        0, 0, 0, 0
    ));

    // Next Monday 00:00:00 UTC (getUTCDay: 0=Sun, 1=Mon, ..., 6=Sat)
    const dayOfWeek = now.getUTCDay();
    const daysUntilMonday = dayOfWeek === 0 ? 1 : (8 - dayOfWeek);
    const nextWeek = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + daysUntilMonday,
        0, 0, 0, 0
    ));

    // 1st of next month 00:00:00 UTC
    const nextMonth = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth() + 1,
        1,
        0, 0, 0, 0
    ));

    return {
        dayResetAt: nextDay,
        weekResetAt: nextWeek,
        monthResetAt: nextMonth,
        timezone: 'UTC'
    };
}

/**
 * Normalizes a user's quotaCounters against the current UTC time without mutating DB
 */
function resolveQuotaSnapshot(user, now = new Date()) {
    const isAdmin = user?.role === 'admin' || user?.level === 'admin' || user?.plan === 'admin';
    const tierCfg = getTierConfig(isAdmin ? 'admin' : user?.level);
    const { dayResetAt, weekResetAt, monthResetAt, timezone } = getNextUtcResets(now);
    const qc = user?.quotaCounters || {};
    const nowMs = now.getTime();

    const dayExpired = !qc.day?.resetAt || new Date(qc.day.resetAt).getTime() <= nowMs;
    const weekExpired = !qc.week?.resetAt || new Date(qc.week.resetAt).getTime() <= nowMs;
    const monthExpired = !qc.month?.resetAt || new Date(qc.month.resetAt).getTime() <= nowMs;

    const dayUsed = dayExpired ? 0 : (qc.day?.used || 0);
    const weekUsed = weekExpired ? 0 : (qc.week?.used || 0);
    const monthUsed = monthExpired ? 0 : (qc.month?.used || 0);

    const dayLimit = tierCfg.dailySearchLimit || 15;
    const weekLimit = tierCfg.weeklySearchLimit || (dayLimit * 7);
    const monthLimit = tierCfg.monthlySearchLimit || 450;

    return {
        timezone,
        day: {
            used: dayUsed,
            limit: dayLimit,
            remaining: Math.max(0, dayLimit - dayUsed),
            resetAt: (dayExpired ? dayResetAt : new Date(qc.day.resetAt)).toISOString()
        },
        week: {
            used: weekUsed,
            limit: weekLimit,
            remaining: Math.max(0, weekLimit - weekUsed),
            resetAt: (weekExpired ? weekResetAt : new Date(qc.week.resetAt)).toISOString()
        },
        month: {
            used: monthUsed,
            limit: monthLimit,
            remaining: Math.max(0, monthLimit - monthUsed),
            resetAt: (monthExpired ? monthResetAt : new Date(qc.month.resetAt)).toISOString()
        }
    };
}

const CREDIT_PACK_CONFIG = {
    osm: {
        bucket: 'osm',
        label: 'OSM Street',
        validityMonths: 6,
        minCredits: 250,
        maxSliderCredits: 20000,
        tiers: [
            { min: 250,   max: 599,      label: '250–599',      rate: 0.0200, fromGbp: 5   },
            { min: 600,   max: 1999,     label: '600–1,999',    rate: 0.0185, fromGbp: 11  },
            { min: 2000,  max: 5499,     label: '2,000–5,499',  rate: 0.0175, fromGbp: 35  },
            { min: 5500,  max: 11999,    label: '5,500–11,999', rate: 0.0165, fromGbp: 91  },
            { min: 12000, max: Infinity, label: '12,000+',      rate: 0.0155, fromGbp: 186 }
        ]
    },
    paf: {
        bucket: 'paf',
        label: 'OS GB Premium (PAF Door)',
        validityMonths: 12,
        minCredits: 250,
        maxSliderCredits: 20000,
        tiers: [
            { min: 250,   max: 499,      label: '250–499',      rate: 0.0728, fromGbp: 18.21  },
            { min: 500,   max: 999,      label: '500–999',      rate: 0.0681, fromGbp: 34.04  },
            { min: 1000,  max: 4999,     label: '1,000–4,999',  rate: 0.0636, fromGbp: 63.63  },
            { min: 5000,  max: 11999,    label: '5,000–11,999', rate: 0.0595, fromGbp: 297.33 },
            { min: 12000, max: Infinity, label: '12,000+',      rate: 0.0556, fromGbp: 666.90 }
        ]
    },
    google_place: {
        bucket: 'google_place',
        label: 'Google Place',
        validityMonths: 6,
        packSize: 1000,
        packPriceGbp: 25,
        ratePerCreditGbp: 0.0250,
        platformMonthlyAlertLimit: 45000
    },
    deep_data: {
        bucket: 'deep_data',
        label: 'Deep Data & Compliance',
        validityMonths: 3,
        packSize: 200,
        packPriceGbp: 20,
        ratePerCreditGbp: 0.1000,
        freeSandboxOneOffTrialLookups: 5
    },
    ai_directory: {
        tiers: [
            { id: 'basic',    label: 'Basic',    priceGbp: 45,  cadence: 'One-Time', features: ['One-time Score Report and Summary', 'No Badge Included'] },
            { id: 'standard', label: 'Standard', priceGbp: 75,  cadence: 'Monthly',  features: ['Monthly Score Report', 'Live API Badge', 'Vision Proof Console (TBC)', 'Live Authority Overrides (TBC)'] },
            { id: 'premium',  label: 'Premium',  priceGbp: 125, cadence: 'Weekly',   features: ['Weekly Score Report', 'Live API Badge', 'Vision Proof Console + Priority Sync (TBC)', 'Instant Multi-LLM Authority Overrides (TBC)', 'Dedicated Schema & Compliance Feed (TBC)'] }
        ]
    }
};

/**
 * Resolves a user's 4 FIFO credit buckets (osm, paf, googlePlace, deepData)
 * filtering out expired or 0-balance packs and sorting oldest expiresAt first (FIFO).
 */
function resolveCreditBuckets(user, now = new Date()) {
    const nowMs = now.getTime();
    const rawPacks = Array.isArray(user?.creditPacks) ? user.creditPacks : [];

    // Filter non-expired packs with > 0 remainingCredits and sort FIFO (earliest expiresAt first)
    const activePacks = rawPacks
        .filter((p) => p && Number(p.remainingCredits) > 0 && p.expiresAt && new Date(p.expiresAt).getTime() > nowMs)
        .sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime());

    const buildBucketSummary = (bucketName, validityLabel) => {
        const matching = activePacks.filter((p) => p.bucket === bucketName);
        const remaining = matching.reduce((sum, p) => sum + Number(p.remainingCredits || 0), 0);
        const purchased = matching.reduce((sum, p) => sum + Number(p.initialCredits || 0), 0);
        const nextExpiry = matching.length > 0 ? new Date(matching[0].expiresAt).toISOString() : null;
        return {
            bucket: bucketName,
            remaining,
            purchased,
            expiresAt: nextExpiry,
            validity: validityLabel,
            activePackCount: matching.length
        };
    };

    const osm = buildBucketSummary('osm', '6 months');
    const paf = buildBucketSummary('paf', '12 months');
    const googlePlace = buildBucketSummary('google_place', '6 months');
    const deepData = buildBucketSummary('deep_data', '3 months');

    // Track which pack is first in FIFO queue per bucket
    const firstPackByBucket = new Set();
    const formattedPacks = activePacks.map((p) => {
        const isFirst = !firstPackByBucket.has(p.bucket);
        if (isFirst) firstPackByBucket.add(p.bucket);
        return {
            packId: p.packId,
            bucket: p.bucket,
            bucketLabel: CREDIT_PACK_CONFIG[p.bucket]?.label || p.bucket,
            remainingCredits: Number(p.remainingCredits || 0),
            initialCredits: Number(p.initialCredits || 0),
            ratePerCreditGbp: Number(p.ratePerCreditGbp || 0),
            amountPaidGbp: Number(p.amountPaidGbp || 0),
            purchasedAt: p.purchasedAt ? new Date(p.purchasedAt).toISOString() : null,
            expiresAt: new Date(p.expiresAt).toISOString(),
            fifoStatus: isFirst ? 'Draining First (FIFO)' : 'Queued (Next in FIFO)'
        };
    });

    return {
        buckets: {
            osm,
            paf,
            googlePlace,
            deepData,
            totalRemaining: osm.remaining + paf.remaining + googlePlace.remaining + deepData.remaining
        },
        activeCreditPacks: formattedPacks
    };
}

/**
 * Single source of truth helper `getEntitlements(user)` used by API middleware and returned from GET /api/me
 */
function getEntitlements(user) {
    const now = new Date();
    const quotas = resolveQuotaSnapshot(user, now);
    const { buckets: creditBuckets, activeCreditPacks } = resolveCreditBuckets(user, now);

    if (!user) {
        return {
            level: 'free',
            levelLabel: TIER_CONSTANTS.free.label,
            priceDisplay: TIER_CONSTANTS.free.priceDisplay,
            billingType: TIER_CONSTANTS.free.billingType,
            status: 'pending',
            emailVerified: false,
            addressMode: 'basic',
            addressTier: 'basic',
            preferredSearchSource: 'osm',
            contentMaturityFilter: 'safe_mature',
            hasSocialBoltOn: false,
            freeDeepDataRemaining: 0,
            freeDeepDataInitial: 5,
            socialPreviewActive: false,
            socialPreviewDaysLeft: 0,
            socialPreviewEndsAt: null,
            effectiveSocialAccess: false,
            accessModeLabel: 'Community Sandbox (OSM Street)',
            allowedTabs: CORE_LOOKUP_TABS,
            lockedTabs: SOCIAL_BOLT_ON_TABS,
            quotas,
            creditBuckets,
            activeCreditPacks,
            aiDirectoryInterest: { registered: false, tier: null, registeredAt: null },
            balances: {
                walletBalance: 0,
                osgbBalance: 0,
                osgbFallback: true
            }
        };
    }

    const isAdmin = user.role === 'admin' || user.level === 'admin' || user.plan === 'admin';
    const rawLevel = isAdmin ? 'level6' : (user.level || 'free');
    const tierCfg = getTierConfig(rawLevel);

    const rawAddr = user.addressMode || user.addressTier;
    const hasPafCredits = creditBuckets.paf.remaining > 0;
    const addressMode = isAdmin || hasPafCredits || rawAddr === 'premium' || tierCfg.defaultAddressTier === 'premium'
        ? 'premium'
        : 'basic';

    const hasSocialBoltOn = isAdmin
        || creditBuckets.deepData.remaining > 0
        || Boolean(user.hasSocialBoltOn)
        || Boolean(tierCfg.defaultSocialBoltOn);

    // One-off 5 Deep Data trial lookups (replaces old 7-day timer)
    const freeDeepDataInitial = typeof user.freeDeepDataInitial === 'number' ? user.freeDeepDataInitial : 5;
    const freeDeepDataRemaining = isAdmin
        ? 5
        : (typeof user.freeDeepDataRemaining === 'number'
            ? Math.max(0, user.freeDeepDataRemaining)
            : 5);

    const socialPreviewActive = Boolean(!isAdmin && !hasSocialBoltOn && freeDeepDataRemaining > 0);
    const effectiveSocialAccess = Boolean(isAdmin || hasSocialBoltOn || freeDeepDataRemaining > 0);

    const allowedTabs = effectiveSocialAccess ? [...ALL_LOOKUP_TABS] : [...CORE_LOOKUP_TABS];
    const lockedTabs = effectiveSocialAccess ? [] : [...SOCIAL_BOLT_ON_TABS];

    const preferredSearchSource = ['osm', 'paf', 'google_place'].includes(user.preferredSearchSource)
        ? user.preferredSearchSource
        : 'osm';

    const contentMaturityFilter = ['safe_only', 'safe_mature', 'all'].includes(user.contentMaturityFilter)
        ? user.contentMaturityFilter
        : 'safe_mature';

    let accessModeLabel = 'Community Sandbox (OSM Street)';
    if (isAdmin) {
        accessModeLabel = 'OS GB Premium + Deep Data (Admin)';
    } else if (creditBuckets.totalRemaining > 0) {
        const parts = [];
        if (creditBuckets.paf.remaining > 0) parts.push('OS GB Premium (PAF Door)');
        else if (creditBuckets.osm.remaining > 0) parts.push('OSM Street');
        else parts.push('Community Sandbox');
        if (creditBuckets.deepData.remaining > 0) parts.push('Deep Data');
        else if (freeDeepDataRemaining > 0) parts.push(`${freeDeepDataRemaining} Trial Left`);
        accessModeLabel = parts.join(' + ');
    } else if (hasSocialBoltOn) {
        const baseLabel = addressMode === 'premium' ? 'OS GB Premium (PAF Door)' : 'OSM Street';
        accessModeLabel = `${baseLabel} + Deep Data`;
    } else if (freeDeepDataRemaining > 0) {
        accessModeLabel = `OSM Street (${freeDeepDataRemaining}/5 Deep Data Trial)`;
    }

    const emailVerified = isAdmin ? true : Boolean(user.emailVerified || user.isVerified);
    let status = user.status;
    if (isAdmin) {
        status = 'approved';
    } else if (user.isBlocked) {
        status = user.blockReason === 'rejected' ? 'rejected' : 'suspended';
    } else if (user.isApproved && user.plan !== 'pending') {
        status = 'approved';
    } else if (!status) {
        status = 'pending';
    }

    const levelLabel = isAdmin
        ? 'Administrator (Unrestricted)'
        : (creditBuckets.totalRemaining > 0
            ? 'PAYG Credit Packs'
            : tierCfg.label);

    return {
        level: isAdmin ? 'admin' : (user.level || 'free'),
        levelLabel,
        priceDisplay: creditBuckets.totalRemaining > 0 ? 'Pay-As-You-Go Credits' : tierCfg.priceDisplay,
        billingType: creditBuckets.totalRemaining > 0 ? 'FIFO Credit Packs' : tierCfg.billingType,
        status,
        emailVerified,
        addressMode,
        addressTier: addressMode,
        preferredSearchSource,
        contentMaturityFilter,
        hasSocialBoltOn,
        freeDeepDataRemaining,
        freeDeepDataInitial,
        socialPreviewActive,
        isInFreeSocialPreview: socialPreviewActive,
        socialPreviewDaysLeft: freeDeepDataRemaining,
        socialPreviewEndsAt: null,
        effectiveSocialAccess,
        accessModeLabel,
        allowedTabs,
        lockedTabs,
        quotas,
        creditBuckets,
        activeCreditPacks,
        aiDirectoryInterest: user.aiDirectoryInterest || { registered: false, tier: null, registeredAt: null },
        balances: {
            walletBalance: Number(user.walletBalance || 0),
            osgbBalance: Number(user.osgbBalance || 0),
            osgbFallback: user.osgbFallback !== false
        }
    };
}

function resolveUserEntitlements(user) {
    return getEntitlements(user);
}

module.exports = {
    TIER_CONSTANTS,
    LEGACY_TIER_FALLBACKS,
    ACCESS_MODES,
    LEVEL_PLAN_MAPPING,
    CREDIT_PACK_CONFIG,
    ALL_LOOKUP_TABS,
    CORE_LOOKUP_TABS,
    SOCIAL_BOLT_ON_TABS,
    getTierConfig,
    getNextUtcResets,
    resolveQuotaSnapshot,
    resolveCreditBuckets,
    getEntitlements,
    resolveUserEntitlements
};
