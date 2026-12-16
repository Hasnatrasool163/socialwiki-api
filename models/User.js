const mongoose = require('mongoose');
const authConnection = require('../config/authDb');

const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    email:    { type: String, sparse: true, trim: true, lowercase: true, index: true },
    password: { type: String, required: true },
    role:     { type: String, enum: ['user', 'admin'], default: 'user' },

    // --- Subscription & Entitlement Tiers ---
    level:           { type: String, enum: ['free', 'trial', 'level1', 'level2', 'level2_high', 'level3', 'level4', 'level5', 'level6', 'business', 'admin'], default: 'free' },
    plan:            { type: String, enum: ['pending', 'free', 'trial', 'level1', 'level2', 'level2_high', 'level3', 'level4', 'level5', 'level6', 'paid', 'admin'], default: 'pending' },
    addressTier:     { type: String, enum: ['basic', 'premium'], default: 'basic' },
    addressMode:     { type: String, enum: ['basic', 'premium'], default: 'basic' },
    hasSocialBoltOn: { type: Boolean, default: false },

    // --- Verification & Approval Status ---
    status:          { type: String, enum: ['pending', 'approved', 'suspended', 'rejected'], default: 'pending', index: true },
    isVerified:      { type: Boolean, default: false },
    emailVerified:   { type: Boolean, default: false },
    emailVerifiedAt: { type: Date },
    isApproved:      { type: Boolean, default: false }, // Admin approval for free accounts ('Request Access')
    approvedAt:      { type: Date },
    approvedBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    isBlocked:       { type: Boolean, default: false },
    blockedAt:       { type: Date },
    blockedBy:       { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    blockReason:     { type: String, trim: true },
    tokenRevokedBefore: { type: Date },

    // --- Atomic UTC Quota Counters (1 search = 1 search) ---
    quotaCounters: {
        day: {
            used:    { type: Number, default: 0 },
            resetAt: { type: Date }
        },
        week: {
            used:    { type: Number, default: 0 },
            resetAt: { type: Date }
        },
        month: {
            used:    { type: Number, default: 0 },
            resetAt: { type: Date }
        }
    },

    // --- Wallets & OS GB Fallback (in GBP £) ---
    walletBalance: { type: Number, default: 0 },
    osgbBalance:   { type: Number, default: 0 },
    osgbFallback:  { type: Boolean, default: true },

    // --- Order Page Autofill & REST API Keys ---
    apiKeys: [{
        keyId:          { type: String, required: true },
        name:           { type: String, required: true, trim: true },
        prefix:         { type: String, required: true },
        keyHash:        { type: String, required: true, index: true },
        scope:          { type: String, enum: ['basic_ch', 'premium_ch', 'osm_ch', 'paf_ch', 'address_only', 'full'], default: 'basic_ch' },
        allowedDomains: [{ type: String, trim: true }],
        createdAt:      { type: Date, default: () => new Date() },
        lastUsedAt:     { type: Date, default: null },
        revokedAt:      { type: Date, default: null }
    }],

    // --- PAYG Credit Packs (FIFO Expiring Buckets: osm, paf, google_place, deep_data) ---
    creditPacks: [{
        packId:           { type: String, required: true },
        bucket:           { type: String, enum: ['osm', 'paf', 'google_place', 'deep_data'], required: true },
        initialCredits:   { type: Number, required: true, min: 1 },
        remainingCredits: { type: Number, required: true, min: 0 },
        ratePerCreditGbp: { type: Number, default: 0 },
        amountPaidGbp:    { type: Number, default: 0 },
        purchasedAt:      { type: Date, default: () => new Date() },
        expiresAt:        { type: Date, required: true },
        source:           { type: String, default: 'admin_grant' },
        stripeSessionId:  { type: String, default: null }
    }],

    // --- Community Sandbox One-Off Deep Data Trial Lookups (5 total, never resets) ---
    freeDeepDataRemaining: { type: Number, default: 5, min: 0 },
    freeDeepDataInitial:   { type: Number, default: 5, min: 0 },

    // --- Default Search Data Source Radio Selection ---
    preferredSearchSource: {
        type: String,
        enum: ['osm', 'paf', 'google_place'],
        default: 'osm'
    },

    // --- Box 3: AI Directory 3-Tier Interest Registration ---
    aiDirectoryInterest: {
        registered:      { type: Boolean, default: false },
        tier:            { type: String, default: null },
        registeredAt:    { type: Date, default: null },
        stripeSessionId: { type: String, default: null }
    },

    // --- Stripe Billing (set by webhook service on purchase / subscription) ---
    stripeCustomerId:     { type: String, default: null, index: true },
    stripeSubscriptionId: { type: String, default: null },

    // --- GDPR Account Deletion Request (Queue for Admin, Never Auto-Delete) ---
    deletionRequestedAt: { type: Date, default: null },
    deletionReason:      { type: String, trim: true, default: null },

    // --- Single-Use Hashed Tokens ---
    verificationTokenHash:     { type: String, index: true },
    verificationTokenExpires:  { type: Date },
    resetPasswordTokenHash:    { type: String, index: true },
    resetPasswordTokenExpires: { type: Date },
    pendingEmail:              { type: String, trim: true, lowercase: true },
    pendingEmailTokenHash:     { type: String, index: true },
    pendingEmailTokenExpires:  { type: Date },

    // --- Preferences (Saved in Auth DB) ---
    savedDatabases:        [{ type: String }],
    historyMode:           { type: String, enum: ['all', 'latest'], default: 'latest' },
    contentMaturityFilter: { type: String, enum: ['safe_only', 'safe_mature', 'all'], default: 'safe_mature' },

    // --- Session & Rotation Tracking ---
    refreshTokenFamily: { type: String, index: true },

    // --- Anti-Abuse & Trial Dates ---
    probationUntil:     { type: Date },
    trialStartedAt:     { type: Date, default: () => new Date() },
    trialReactivatedAt: { type: Date },
    reactivationCount:  { type: Number, default: 0 },

    searchCount:     { type: Number, default: 0 },
    searchResetDate: { type: Date, default: () => new Date() },
}, {
    timestamps: true,
    collection: 'users',
});

// Keep legacy & canonical fields synchronized on save
userSchema.pre('save', function (next) {
    if (!this.email && this.username && this.username.includes('@')) {
        this.email = this.username.trim().toLowerCase();
    }
    if (this.isModified('addressMode') && !this.isModified('addressTier')) {
        this.addressTier = this.addressMode;
    } else if (this.isModified('addressTier') && !this.isModified('addressMode')) {
        this.addressMode = this.addressTier;
    } else if (!this.addressMode) {
        this.addressMode = this.addressTier || 'basic';
    }

    if (this.isModified('emailVerified') && !this.isModified('isVerified')) {
        this.isVerified = this.emailVerified;
    } else if (this.isModified('isVerified') && !this.isModified('emailVerified')) {
        this.emailVerified = this.isVerified;
    } else {
        this.emailVerified = Boolean(this.isVerified || this.emailVerified);
        this.isVerified = this.emailVerified;
    }

    if (this.role === 'admin') {
        this.status = 'approved';
        this.isApproved = true;
        this.isVerified = true;
        this.emailVerified = true;
    } else if (this.isBlocked) {
        this.status = this.blockReason === 'rejected' ? 'rejected' : 'suspended';
    } else if (this.isApproved && this.plan !== 'pending') {
        this.status = 'approved';
    } else if (this.status === 'approved' && !this.isBlocked) {
        this.isApproved = true;
        if (this.plan === 'pending') this.plan = this.level || 'free';
    } else {
        this.status = 'pending';
    }
    next();
});

module.exports = authConnection.model('User', userSchema);