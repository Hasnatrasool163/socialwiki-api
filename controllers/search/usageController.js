/**
 * usageController.js
 * Returns remaining and used search quota for the authenticated user.
 */

const User = require('../../models/User');
const { getEntitlements } = require('../../services/limiter/tierConstants');

const getUsage = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password').lean();
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        const entitlements = getEntitlements(user);
        const isAdmin = user.role === 'admin' || user.plan === 'admin';

        return res.json({
            success: true,
            plan: user.plan,
            level: entitlements.level,
            used: entitlements.quotas.day.used,
            limit: isAdmin ? null : entitlements.quotas.day.limit,
            remaining: isAdmin ? null : entitlements.quotas.day.remaining,
            resetAt: entitlements.quotas.day.resetAt,
            quotas: entitlements.quotas,
            entitlements
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};

module.exports = {
    getUsage,
};
