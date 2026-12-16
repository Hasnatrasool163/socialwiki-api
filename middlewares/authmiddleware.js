const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { getRedisClient, isRedisReady } = require('../config/redis');
const User = require('../models/User');

function extractHostname(headerVal) {
    if (!headerVal || typeof headerVal !== 'string') return '';
    try {
        const u = new URL(headerVal);
        return u.hostname.toLowerCase();
    } catch {
        return headerVal.toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    }
}

function isDomainAllowed(hostname, allowedDomains) {
    if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) return true;
    // If no Origin/Referer header is present (e.g., server-to-server or cURL test), allow unless strict browser origin is sent
    if (!hostname) return true;
    // Always allow socialwiki.co.uk own domains
    if (hostname === 'socialwiki.co.uk' || hostname.endsWith('.socialwiki.co.uk')) return true;

    return allowedDomains.some((pattern) => {
        const p = String(pattern || '').trim().toLowerCase();
        if (!p || p === '*') return true;
        if (p.startsWith('*.')) {
            const suffix = p.slice(1); // '.example.co.uk'
            return hostname.endsWith(suffix) || hostname === p.slice(2);
        }
        return hostname === p;
    });
}

exports.verifyToken = async (req, res, next) => {
    try {
        const authHeader = req.headers['authorization'];
        const xApiKey = req.headers['x-api-key'];
        const bearerToken = authHeader && authHeader.startsWith('Bearer ')
            ? authHeader.slice(7).trim()
            : (authHeader && authHeader.split(' ')[1]);

        const candidateKey = xApiKey
            ? String(xApiKey).trim()
            : (bearerToken && bearerToken.startsWith('sw_live_') ? bearerToken : null);

        // ── 1. Order Page Autofill API Key Authentication (X-API-Key: sw_live_...) ──
        if (candidateKey && candidateKey.startsWith('sw_live_')) {
            const keyHash = crypto.createHash('sha256').update(candidateKey).digest('hex');
            const user = await User.findOne({
                apiKeys: {
                    $elemMatch: {
                        keyHash,
                        revokedAt: null
                    }
                }
            });

            if (!user) {
                return res.status(401).json({
                    success: false,
                    message: 'Invalid or revoked API key.'
                });
            }

            if (user.isBlocked || user.status === 'suspended' || user.status === 'rejected') {
                return res.status(403).json({
                    success: false,
                    message: 'Account associated with this API key is suspended.'
                });
            }

            const matchedKey = (user.apiKeys || []).find(
                (k) => k.keyHash === keyHash && !k.revokedAt
            );
            if (!matchedKey) {
                return res.status(401).json({
                    success: false,
                    message: 'Invalid or revoked API key.'
                });
            }

            // Domain allow-list enforcement when Origin/Referer is sent by browser checkout page
            const originHost = extractHostname(req.headers['origin'] || req.headers['referer']);
            if (!isDomainAllowed(originHost, matchedKey.allowedDomains)) {
                return res.status(403).json({
                    success: false,
                    message: `API key is restricted and not authorized for domain "${originHost}".`
                });
            }

            // Endpoint scope enforcement: Order Page Autofill keys are strictly scoped to
            // Address Validation (/api/rm/*) and Companies House (/api/search/company), plus /api/search/usage
            const fullPath = `${req.baseUrl || ''}${req.path || ''}`.toLowerCase();
            const isRmEndpoint = fullPath.includes('/api/rm');
            const isChEndpoint = fullPath.includes('/api/search/company');
            const isUsageEndpoint = fullPath.includes('/api/search/usage');

            if (!isRmEndpoint && !isChEndpoint && !isUsageEndpoint) {
                return res.status(403).json({
                    success: false,
                    message: 'Order Page Autofill API keys are scoped strictly to UK Address Validation (/api/rm/validate) and Companies House (/api/search/company).'
                });
            }

            if (matchedKey.scope === 'address_only' && isChEndpoint) {
                return res.status(403).json({
                    success: false,
                    message: 'This API key is scoped to Address Validation only (address_only) and does not include Companies House.'
                });
            }

            // Update lastUsedAt non-blockingly
            User.updateOne(
                { _id: user._id, 'apiKeys.keyId': matchedKey.keyId },
                { $set: { 'apiKeys.$.lastUsedAt': new Date() } }
            ).catch(() => {});

            req.user = {
                id: user._id.toString(),
                _id: user._id,
                username: user.username,
                email: user.email || user.username,
                role: user.role,
                level: user.level,
                plan: user.plan,
                addressMode: (matchedKey.scope === 'premium_ch' || matchedKey.scope === 'paf_ch')
                    ? 'premium'
                    : (user.addressMode || user.addressTier || 'basic'),
                apiKeyScope: matchedKey.scope,
                apiKeyId: matchedKey.keyId,
                contentMaturityFilter: user.contentMaturityFilter || 'safe_mature'
            };
            req.apiKey = matchedKey;
            return next();
        }

        // ── 2. Standard JWT Bearer / Cookie Authentication ──
        const token = bearerToken || req.query?.token || req.cookies?.token;
        if (!token) return res.status(401).json({ message: 'No token provided' });

        jwt.verify(token, process.env.JWT_SECRET || 'secret_key_change_in_production', async (err, user) => {
            if (err) return res.status(403).json({ message: 'Invalid token' });

            try {
                // Instant Redis kill-switch check
                const redis = getRedisClient();
                if (isRedisReady() && redis && user?.id) {
                    const isRevoked = await redis.get(`revoked_user:${user.id}`);
                    if (isRevoked === '1') {
                        return res.status(401).json({ message: 'Session has been revoked. Please log in again.' });
                    }
                }
            } catch (_) {}

            req.user = user;
            next();
        });
    } catch (error) {
        return res.status(401).json({ message: 'Unauthorized' });
    }
};
