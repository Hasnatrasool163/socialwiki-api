'use strict';
/**
 * controllers/billingController.js
 *
 * HTTP handlers for Stripe billing.
 *
 * Routes:
 *   GET  /api/billing/catalog   → returns available products (auth required)
 *   POST /api/billing/checkout  → creates a Stripe Hosted Checkout session (auth required)
 *   POST /api/billing/webhook   → Stripe signed webhook (PUBLIC — raw body, no JWT)
 */

const {
    createCheckoutSession,
    retrieveCheckoutSession,
    constructWebhookEvent,
    getPublicCatalog,
} = require('../services/stripe.service');

const {
    handleCheckoutCompleted,
    handleSubscriptionUpdated,
} = require('../services/stripeWebhook.service');

const User = require('../models/User');
const { getEntitlements } = require('../services/limiter/tierConstants');

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/billing/catalog
// Requires: verifyToken (any authenticated user)
//
// Returns the list of available products with their Stripe price IDs.
// Used by the in-app checkout test UI and the billing section of the profile page.
// ─────────────────────────────────────────────────────────────────────────────
exports.getCatalog = (req, res) => {
    try {
        const catalog = getPublicCatalog();
        return res.json({ success: true, catalog });
    } catch (err) {
        console.error('[billingController.getCatalog]', err.message);
        return res.status(500).json({ success: false, message: 'Could not load catalog.' });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/billing/checkout
// Requires: verifyToken (any authenticated user)
// Body: { priceId?: string, bucket?: string, credits?: number, packQty?: number }
//
// Creates a Stripe Hosted Checkout session and returns the redirect URL.
// Accepts either:
// 1. Dynamic slider buckets: { bucket: 'osm', credits: 250 } or { bucket: 'paf', credits: 1000 }
// 2. Dynamic pack steppers: { bucket: 'google_place', packQty: 2 } or { bucket: 'deep_data', packQty: 1 }
// 3. Fixed plans: { priceId: 'price_xxx' } for AI Directory subscriptions/one-off
// ─────────────────────────────────────────────────────────────────────────────
exports.createCheckout = async (req, res) => {
    try {
        const { priceId, bucket, credits, packQty } = req.body || {};

        if (!priceId && !bucket) {
            return res.status(400).json({
                success: false,
                message: 'Either bucket (osm, paf, google_place, deep_data) or priceId is required.',
            });
        }

        const userId = String(req.user.id || req.user._id);
        const dbUser = await User.findById(userId).select('email username').lean();
        const userEmail = dbUser?.email || (dbUser?.username && dbUser.username.includes('@') ? dbUser.username : undefined);

        const { checkoutUrl, sessionId } = await createCheckoutSession({
            priceId,
            bucket,
            credits,
            packQty,
            userId,
            userEmail,
        });

        console.log(`[billingController] Checkout session created: ${sessionId} for user ${userId} (${bucket || priceId})`);

        return res.json({ success: true, checkoutUrl, sessionId });

    } catch (err) {
        const status = err.statusCode || 500;
        console.error('[billingController.createCheckout]', err.message);
        return res.status(status).json({
            success: false,
            message: err.message || 'Failed to create checkout session.',
        });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/billing/confirm-session
// Requires: verifyToken (authenticated user)
// Body: { sessionId: string }
//
// Directly verifies session with Stripe API upon redirect back to the app.
// Ensures instant, synchronous credit provisioning without relying purely
// on webhook delivery timing or configuration.
// ─────────────────────────────────────────────────────────────────────────────
exports.confirmSession = async (req, res) => {
    try {
        const { sessionId } = req.body || {};
        if (!sessionId) {
            return res.status(400).json({ success: false, message: 'sessionId is required.' });
        }

        const userId = String(req.user.id || req.user._id);
        const session = await retrieveCheckoutSession(sessionId);

        const sessionUser = session.client_reference_id || session.metadata?.userId;
        if (sessionUser && sessionUser !== userId) {
            return res.status(403).json({ success: false, message: 'Unauthorized session access.' });
        }

        if (session.payment_status === 'paid' || session.status === 'complete') {
            await handleCheckoutCompleted(session);
        }

        const updatedUser = await User.findById(userId).select('-password');
        const entitlements = getEntitlements(updatedUser);

        return res.json({
            success: true,
            status: session.status,
            paymentStatus: session.payment_status,
            entitlements,
            user: updatedUser,
        });

    } catch (err) {
        console.error('[billingController.confirmSession]', err.message);
        return res.status(500).json({
            success: false,
            message: err.message || 'Failed to confirm checkout session.',
        });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/billing/webhook
// PUBLIC — no JWT. Authentication is via Stripe-Signature header (HMAC-SHA256).
// MUST receive raw Buffer body — the route uses express.raw(), NOT express.json().
//
// Stripe retries on non-2xx responses for up to 3 days with exponential backoff.
// Always return 200 for unrecognised event types so Stripe stops retrying them.
// Return 500 only for transient DB errors so Stripe retries meaningful failures.
// ─────────────────────────────────────────────────────────────────────────────
exports.stripeWebhook = async (req, res) => {
    const sig = req.headers['stripe-signature'];

    if (!sig) {
        console.warn('[billingController.webhook] Missing stripe-signature header');
        return res.status(400).send('Missing stripe-signature header');
    }

    // Step 1: cryptographic signature verification
    let event;
    try {
        event = constructWebhookEvent(req.body, sig);
    } catch (err) {
        console.error('[billingController.webhook] Signature verification failed:', err.message);
        return res.status(400).send(`Webhook signature error: ${err.message}`);
    }

    // Step 2: event dispatch
    try {
        switch (event.type) {
            case 'checkout.session.completed':
                await handleCheckoutCompleted(event.data.object);
                break;

            case 'customer.subscription.updated':
            case 'customer.subscription.deleted':
                await handleSubscriptionUpdated(event.data.object);
                break;

            case 'payment_intent.succeeded':
            case 'payment_intent.payment_failed':
                // Logged for visibility — credit packs are provisioned via checkout.session.completed
                console.log(`[billingController.webhook] Event received: ${event.type} (${event.id})`);
                break;

            default:
                // Unhandled types — return 200 so Stripe stops retrying
                console.log(`[billingController.webhook] Unhandled event type: ${event.type}`);
        }
    } catch (err) {
        // Transient error (e.g., MongoDB timeout) → 500 → Stripe will retry
        console.error('[billingController.webhook] Processing error on event', event.id, ':', err.message);
        return res.status(500).send('Webhook handler error — will retry');
    }

    // Always acknowledge quickly
    return res.json({ received: true });
};
