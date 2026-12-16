'use strict';
/**
 * services/stripeWebhook.service.js
 *
 * Provisioning logic called ONLY after a Stripe webhook event has been
 * cryptographically verified by constructWebhookEvent().
 *
 * Security invariants:
 * - Credits are granted exclusively here, never from success-redirect URLs.
 * - Every provisioning action is logged to the console (and inherits PM2 log rotation).
 * - On DB errors we return cleanly — Stripe retries the webhook up to 3 days.
 */

const { v4: uuidv4 } = require('uuid');
const User = require('../models/User');
const { sendPurchaseConfirmationEmail } = require('./email/emailService');

const BUCKET_LABELS = {
    osm:          'OSM Street Credits',
    paf:          'OS GB Premium PAF Credits',
    google_place: 'Google Places Credits',
    deep_data:    'Deep Data & Compliance Credits',
};

const AI_TIER_LABELS = {
    basic:    { name: 'AI Directory — Basic',    billingCycle: 'One-off payment' },
    standard: { name: 'AI Directory — Standard', billingCycle: 'Monthly subscription' },
    premium:  { name: 'AI Directory — Premium',  billingCycle: 'Weekly subscription' },
};

function resolveRecipientEmail(user, session) {
    return (
        user.email ||
        session.customer_details?.email ||
        session.customer_email ||
        (user.username && user.username.includes('@') ? user.username : null)
    );
}

/**
 * Handle checkout.session.completed
 *
 * Dispatches to either credit-pack provisioning or AI Directory activation
 * based on the metadata.bucket / metadata.aiTier fields set at session creation.
 *
 * @param {object} session - Stripe Checkout Session object from the webhook event
 */
async function handleCheckoutCompleted(session) {
    const userId       = session.client_reference_id || session.metadata?.userId;
    const bucket       = session.metadata?.bucket       || null;  // 'osm' | 'paf' | 'google_place' | 'deep_data' | ''
    const credits      = parseInt(session.metadata?.credits || '0', 10);
    const aiTier       = session.metadata?.aiTier       || null;  // 'basic' | 'standard' | 'premium' | ''
    const expiryMonths = parseInt(session.metadata?.expiryMonths || '6', 10);

    if (!userId) {
        console.error('[StripeWebhook] checkout.session.completed — missing userId in session metadata', {
            sessionId: session.id,
        });
        return; // non-fatal; Stripe will not retry on our side returning 200
    }

    let user;
    try {
        user = await User.findById(userId);
    } catch (err) {
        console.error('[StripeWebhook] DB error finding user:', userId, err.message);
        throw err; // rethrow → controller returns 500 → Stripe retries
    }

    if (!user) {
        console.error('[StripeWebhook] User not found in DB:', userId, '(session:', session.id, ')');
        return;
    }

    // Store the Stripe customer ID on the user record for future subscription events
    if (session.customer && !user.stripeCustomerId) {
        user.stripeCustomerId = session.customer;
    }

    // ── Credit Pack Provisioning ──────────────────────────────────────────────
    if (bucket && credits > 0) {
        // Idempotency: verify if this exact session was already provisioned
        const alreadyGranted = (user.creditPacks || []).some(
            p => p.stripeSessionId === session.id
        );
        if (alreadyGranted) {
            console.log(`[StripeWebhook] Session ${session.id} was already provisioned for user ${userId}. Skipping duplicate.`);
            return;
        }

        const amountPaid    = (session.amount_total || 0) / 100; // Stripe uses pence → convert to £
        const ratePerCredit = credits > 0 ? parseFloat((amountPaid / credits).toFixed(6)) : 0;

        const expiresAt = new Date();
        expiresAt.setMonth(expiresAt.getMonth() + expiryMonths);

        user.creditPacks.push({
            packId:           uuidv4(),
            bucket,
            initialCredits:   credits,
            remainingCredits: credits,
            ratePerCreditGbp: ratePerCredit,
            amountPaidGbp:    amountPaid,
            purchasedAt:      new Date(),
            expiresAt,
            source:           'stripe_checkout',
            stripeSessionId:  session.id,
        });

        // Upgrade from free/pending → level1 so the user can now consume credits
        if (user.plan === 'free' || user.plan === 'pending') {
            user.plan    = 'level1';
            user.level   = 'level1';
        }
        // Ensure account is approved (they've now paid)
        if (!user.isApproved) {
            user.isApproved = true;
            user.status     = 'approved';
        }

        try {
            await user.save();
            console.log(`[StripeWebhook] ✓ Provisioned ${credits} ${bucket} credits to user ${userId}`, {
                amountPaid, expiresAt, sessionId: session.id,
            });
        } catch (saveErr) {
            console.error('[StripeWebhook] Save error provisioning credits:', saveErr.message);
            throw saveErr;
        }

        // Send purchase confirmation email (non-blocking — provisioning already succeeded)
        const recipientEmail = resolveRecipientEmail(user, session);
        if (recipientEmail) {
            try {
                const bucketName = BUCKET_LABELS[bucket] || `${bucket} Credits`;
                await sendPurchaseConfirmationEmail({
                    to: recipientEmail,
                    itemName: `${bucketName} (${credits.toLocaleString('en-GB')} Credits)`,
                    amountPaid,
                    currency: (session.currency || 'gbp').toUpperCase(),
                    credits,
                    expiresAt,
                    sessionId: session.id,
                    purchasedAt: new Date(),
                    isTestMode: session.livemode === false,
                });
            } catch (emailErr) {
                console.error('[StripeWebhook] Failed to queue purchase confirmation email:', emailErr.message);
            }
        }
        return;
    }

    // ── AI Directory Activation ──────────────────────────────────────────────
    if (aiTier) {
        // Idempotency: verify if this exact session was already processed
        if (user.aiDirectoryInterest?.stripeSessionId === session.id) {
            console.log(`[StripeWebhook] AI Directory session ${session.id} already processed for user ${userId}. Skipping duplicate.`);
            return;
        }

        user.aiDirectoryInterest = {
            registered:      true,
            tier:            aiTier,
            registeredAt:    new Date(),
            stripeSessionId: session.id,
        };

        if (session.subscription) {
            user.stripeSubscriptionId = session.subscription;
        }

        try {
            await user.save();
            console.log(`[StripeWebhook] ✓ AI Directory tier '${aiTier}' activated for user ${userId}`, {
                subscriptionId: session.subscription || null,
                sessionId: session.id,
            });
        } catch (saveErr) {
            console.error('[StripeWebhook] Save error activating AI Directory:', saveErr.message);
            throw saveErr;
        }

        // Send purchase confirmation email (non-blocking — activation already succeeded)
        const recipientEmail = resolveRecipientEmail(user, session);
        if (recipientEmail) {
            try {
                const tierInfo = AI_TIER_LABELS[aiTier] || { name: `AI Directory — ${aiTier}`, billingCycle: 'Plan' };
                const amountPaid = (session.amount_total || 0) / 100;
                await sendPurchaseConfirmationEmail({
                    to: recipientEmail,
                    itemName: tierInfo.name,
                    amountPaid,
                    currency: (session.currency || 'gbp').toUpperCase(),
                    billingCycle: tierInfo.billingCycle,
                    sessionId: session.id,
                    purchasedAt: new Date(),
                    isTestMode: session.livemode === false,
                });
            } catch (emailErr) {
                console.error('[StripeWebhook] Failed to queue AI Directory confirmation email:', emailErr.message);
            }
        }
        return;
    }

    // ── Unrecognised checkout ─────────────────────────────────────────────────
    console.warn('[StripeWebhook] checkout.session.completed — could not determine provisioning action', {
        userId,
        bucket,
        credits,
        aiTier,
        sessionId: session.id,
    });
}

/**
 * Handle customer.subscription.updated / customer.subscription.deleted
 *
 * Revokes AI Directory access when a subscription lapses or is cancelled.
 *
 * @param {object} subscription - Stripe Subscription object
 */
async function handleSubscriptionUpdated(subscription) {
    // We use stripeCustomerId to find the user because subscription.metadata
    // may not have userId (it was set on the checkout session, not the subscription)
    const customerId     = subscription.customer;
    const subscriptionId = subscription.id;
    const status         = subscription.status; // 'active' | 'canceled' | 'past_due' | 'unpaid' etc.

    if (!customerId) {
        console.warn('[StripeWebhook] Subscription event missing customer ID', { subscriptionId });
        return;
    }

    if (status === 'canceled') {
        try {
            const result = await User.findOneAndUpdate(
                { stripeCustomerId: customerId },
                {
                    $set: {
                        'aiDirectoryInterest.registered': false,
                        'aiDirectoryInterest.tier':       null,
                        stripeSubscriptionId:             null,
                    },
                },
                { new: true }
            );
            if (result) {
                console.log(`[StripeWebhook] ✓ AI Directory canceled for Stripe customer ${customerId}`, {
                    userId: result._id, subscriptionId,
                });
            } else {
                console.warn('[StripeWebhook] No user found for Stripe customer:', customerId);
            }
        } catch (err) {
            console.error('[StripeWebhook] Error handling subscription cancellation:', err.message);
            throw err;
        }
    } else {
        // Log but take no action on other status transitions (past_due, trialing, etc.)
        console.log(`[StripeWebhook] Subscription ${subscriptionId} status → '${status}' for customer ${customerId}`);
    }
}

module.exports = { handleCheckoutCompleted, handleSubscriptionUpdated };
