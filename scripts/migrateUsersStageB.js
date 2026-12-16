#!/usr/bin/env node
/**
 * migrateUsersStageB.js
 *
 * Non-destructive Auth DB user migration script for Stage B.
 * - Default mode is DRY-RUN (pass `--apply` to execute writes).
 * - Creates a JSON backup of all existing `web_postalwiki_auth.users` documents before applying any changes.
 * - Backfills missing `email` from `username`, sets `isVerified: true` / `emailVerified: true` on approved accounts,
 *   backfills `status`, `addressMode`, `addressTier`, `hasSocialBoltOn`, `quotaCounters` (UTC day/week/month),
 *   `walletBalance`, `osgbBalance`, `osgbFallback`, and `createdAt`.
 * - NEVER deletes or modifies legacy records in `web_postalwiki.users`.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const User = require('../models/User');
const authConnection = require('../config/authDb');
const { getTierConfig, getNextUtcResets } = require('../services/limiter/tierConstants');

const isApply = process.argv.includes('--apply');

function maskEmail(str) {
    if (!str) return '(missing)';
    return String(str).replace(/^(..)(.*)(@.*)$/, (_, a, _b, d) => `${a}***${d}`);
}

async function runMigration() {
    console.log('===================================================================');
    console.log(`SocialWiki Stage B Auth DB Migration — Mode: ${isApply ? 'APPLY (LIVE WRITE)' : 'DRY-RUN (READ ONLY)'}`);
    console.log('===================================================================');

    if (authConnection.readyState !== 1) {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Auth DB connection timeout')), 12000);
            authConnection.once('connected', () => { clearTimeout(timer); resolve(); });
            authConnection.once('error', (err) => { clearTimeout(timer); reject(err); });
            if (authConnection.readyState === 1) { clearTimeout(timer); resolve(); }
        });
    }

    const users = await User.find({}).lean();
    console.log(`Found ${users.length} user record(s) in web_postalwiki_auth.users.\n`);

    const now = new Date();
    const { dayResetAt, weekResetAt, monthResetAt } = getNextUtcResets(now);

    const plannedUpdates = [];

    for (const u of users) {
        const $set = {};
        const reasons = [];

        // 1. Backfill missing email from username
        if (!u.email && u.username && u.username.includes('@')) {
            $set.email = u.username.trim().toLowerCase();
            reasons.push(`email: backfilled from username (${maskEmail($set.email)})`);
        }

        // 2. If account is already approved or admin, ensure isVerified & emailVerified & isApproved are true
        if (u.role === 'admin' && !u.isApproved) {
            $set.isApproved = true;
            reasons.push(`isApproved: ${u.isApproved} -> true (admin)`);
        }
        const shouldBeVerified = Boolean(u.isVerified || u.emailVerified || u.isApproved || u.role === 'admin');
        if (u.isVerified !== shouldBeVerified) {
            $set.isVerified = shouldBeVerified;
            reasons.push(`isVerified: ${u.isVerified} -> ${shouldBeVerified}`);
        }
        if (u.emailVerified !== shouldBeVerified) {
            $set.emailVerified = shouldBeVerified;
            reasons.push(`emailVerified: ${u.emailVerified} -> ${shouldBeVerified}`);
        }
        if (shouldBeVerified && !u.emailVerifiedAt) {
            $set.emailVerifiedAt = u.approvedAt || u.createdAt || now;
            reasons.push(`emailVerifiedAt: backfilled`);
        }

        // 3. Backfill canonical status
        let targetStatus = 'pending';
        if (u.role === 'admin') {
            targetStatus = 'approved';
        } else if (u.isBlocked) {
            targetStatus = u.blockReason === 'rejected' ? 'rejected' : 'suspended';
        } else if (u.isApproved && u.plan !== 'pending') {
            targetStatus = 'approved';
        }
        if (u.status !== targetStatus) {
            $set.status = targetStatus;
            reasons.push(`status: ${u.status || '(missing)'} -> ${targetStatus}`);
        }

        // 4. Backfill addressMode / addressTier & hasSocialBoltOn
        const tierCfg = getTierConfig(u.level);
        const targetAddrMode = u.role === 'admin'
            ? 'premium'
            : (u.addressMode || u.addressTier || tierCfg.defaultAddressTier || 'basic');

        if (u.addressMode !== targetAddrMode) {
            $set.addressMode = targetAddrMode;
            reasons.push(`addressMode: ${u.addressMode || '(missing)'} -> ${targetAddrMode}`);
        }
        if (u.addressTier !== targetAddrMode) {
            $set.addressTier = targetAddrMode;
            reasons.push(`addressTier: ${u.addressTier || '(missing)'} -> ${targetAddrMode}`);
        }

        const targetSocial = u.role === 'admin'
            ? true
            : (Boolean(u.hasSocialBoltOn) || Boolean(tierCfg.defaultSocialBoltOn));
        if (u.hasSocialBoltOn !== targetSocial) {
            $set.hasSocialBoltOn = targetSocial;
            reasons.push(`hasSocialBoltOn: ${u.hasSocialBoltOn} -> ${targetSocial}`);
        }

        // 5. Backfill atomic UTC quotaCounters
        if (!u.quotaCounters || !u.quotaCounters.day || !u.quotaCounters.week || !u.quotaCounters.month) {
            $set.quotaCounters = {
                day: {
                    used: u.quotaCounters?.day?.used || 0,
                    resetAt: u.quotaCounters?.day?.resetAt || dayResetAt
                },
                week: {
                    used: u.quotaCounters?.week?.used || 0,
                    resetAt: u.quotaCounters?.week?.resetAt || weekResetAt
                },
                month: {
                    used: u.quotaCounters?.month?.used || 0,
                    resetAt: u.quotaCounters?.month?.resetAt || monthResetAt
                }
            };
            reasons.push('quotaCounters: initialized UTC {day, week, month}');
        }

        // 6. Backfill wallet balances, OS GB fallback & PAYG Credit-Bucket / 5 One-Off Trial fields
        if (typeof u.walletBalance !== 'number') {
            $set.walletBalance = 0;
            reasons.push('walletBalance: 0');
        }
        if (typeof u.osgbBalance !== 'number') {
            $set.osgbBalance = 0;
            reasons.push('osgbBalance: 0');
        }
        if (typeof u.osgbFallback !== 'boolean') {
            $set.osgbFallback = true;
            reasons.push('osgbFallback: true');
        }
        if (typeof u.freeDeepDataRemaining !== 'number') {
            $set.freeDeepDataRemaining = 5;
            reasons.push('freeDeepDataRemaining: 5 (one-off Deep Data trial)');
        }
        if (typeof u.freeDeepDataInitial !== 'number') {
            $set.freeDeepDataInitial = 5;
            reasons.push('freeDeepDataInitial: 5');
        }
        if (!u.preferredSearchSource || !['osm', 'paf', 'google_place'].includes(u.preferredSearchSource)) {
            $set.preferredSearchSource = 'osm';
            reasons.push('preferredSearchSource: osm');
        }
        if (!Array.isArray(u.creditPacks)) {
            $set.creditPacks = [];
            reasons.push('creditPacks: []');
        }

        // 7. Backfill createdAt if missing
        if (!u.createdAt) {
            $set.createdAt = u.trialStartedAt || u.approvedAt || u.searchResetDate || now;
            reasons.push('createdAt: backfilled');
        }

        plannedUpdates.push({
            _id: u._id,
            maskedUser: maskEmail(u.email || u.username),
            role: u.role,
            level: u.level,
            $set,
            reasons
        });
    }

    // Print Summary Table
    for (const item of plannedUpdates) {
        console.log(`User [${item._id}] (${item.maskedUser}) | role=${item.role} | level=${item.level}`);
        if (item.reasons.length === 0) {
            console.log('  -> Already up to date (no changes needed)');
        } else {
            item.reasons.forEach(r => console.log(`  + ${r}`));
        }
        console.log('');
    }

    const toModify = plannedUpdates.filter(p => Object.keys(p.$set).length > 0);
    console.log(`Summary: ${toModify.length} of ${users.length} account(s) require backfill updates.`);

    if (!isApply) {
        console.log('\n[DRY-RUN COMPLETE] No database records were modified. Run with `--apply` to backup and apply.');
        process.exit(0);
    }

    // Backup before applying
    const backupDir = path.join(__dirname, '..', 'logs', 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(backupDir, `auth_users_backup_${stamp}.json`);
    fs.writeFileSync(backupPath, JSON.stringify(users, null, 2), 'utf8');
    console.log(`\n[BACKUP CREATED] Saved full pre-migration snapshot to: ${backupPath}`);

    let modifiedCount = 0;
    for (const item of toModify) {
        const res = await User.updateOne({ _id: item._id }, { $set: item.$set });
        if (res.modifiedCount > 0) modifiedCount++;
    }

    console.log(`[MIGRATION COMPLETE] Successfully updated ${modifiedCount} user record(s).`);
    process.exit(0);
}

runMigration().catch(err => {
    console.error('[MIGRATION ERROR]', err);
    process.exit(1);
});
