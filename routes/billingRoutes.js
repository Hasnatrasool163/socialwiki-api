'use strict';
/**
 * routes/billingRoutes.js
 *
 * IMPORTANT — middleware ordering:
 *
 *   /webhook  uses express.raw() to receive the raw Buffer body.
 *             This MUST be declared before express.json() can process the request,
 *             which is guaranteed because this router is registered in app.js
 *             BEFORE the global app.use(express.json(...)) call.
 *
 *   /checkout uses verifyToken — only authenticated users can initiate a payment.
 *             This prevents anonymous users from probing the catalog on sandbox.
 *
 *   /catalog  uses verifyToken — only authenticated users can see checkout options.
 */

const express  = require('express');
const router   = express.Router();

const { verifyToken }   = require('../middlewares/authmiddleware');
const billingController = require('../controllers/billingController');

// ── Webhook (PUBLIC — Stripe-Signature verified inside the controller) ────────
// express.raw() intercepts the body as a Buffer BEFORE any JSON parser can touch it.
// Stripe signature verification will fail if the body has been parsed to a JS object.
router.post(
    '/webhook',
    express.raw({ type: 'application/json' }),
    billingController.stripeWebhook
);

// ── Catalog: list available products (authenticated) ─────────────────────────
// Used by the in-app checkout test UI and the billing section of the profile page.
// Keeping this auth-gated means anonymous visitors cannot enumerate products.
router.get(
    '/catalog',
    verifyToken,
    billingController.getCatalog
);

// ── Checkout: create a Stripe Hosted Checkout session (authenticated) ─────────
// Body: { priceId?: string, bucket?: string, credits?: number, packQty?: number }
// Returns: { checkoutUrl, sessionId }
router.post(
    '/checkout',
    express.json(),
    verifyToken,
    billingController.createCheckout
);

// ── Confirm Session: verify checkout return and provision immediately (authenticated) ──
router.post(
    '/confirm-session',
    express.json(),
    verifyToken,
    billingController.confirmSession
);

module.exports = router;
