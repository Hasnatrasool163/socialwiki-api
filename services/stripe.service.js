'use strict';
/**
 * services/stripe.service.js
 *
 * Central Stripe SDK wrapper.
 * - Supports both fixed Stripe price IDs (e.g. AI Directory) AND
 *   dynamic slider credit volumes (OSM Street, OS GB PAF, Google Places, Deep Data).
 * - Enforces tiered pricing calculations server-side so clients cannot tamper with amounts.
 */

const Stripe = require('stripe');

if (!process.env.STRIPE_SECRET_KEY) {
    console.warn('[Stripe] WARNING: STRIPE_SECRET_KEY is not set. Billing endpoints will fail at runtime.');
}

const stripe = process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, {
        apiVersion: '2024-11-20.acacia',
        timeout: 10000,
    })
    : null;

/**
 * Server-side Tier Definitions (single source of truth matching pricingConfig.ts)
 */
const OSM_TIERS = [
    { min: 250,   max: 599,      rate: 0.0200 },
    { min: 600,   max: 1999,     rate: 0.0185 },
    { min: 2000,  max: 5499,     rate: 0.0175 },
    { min: 5500,  max: 11999,    rate: 0.0165 },
    { min: 12000, max: Infinity, rate: 0.0155 },
];

const PAF_TIERS = [
    { min: 250,   max: 499,      rate: 0.0728, exactPackPence: 1821  },
    { min: 500,   max: 999,      rate: 0.0681, exactPackPence: 3404  },
    { min: 1000,  max: 4999,     rate: 0.0636, exactPackPence: 6363  },
    { min: 5000,  max: 11999,    rate: 0.0595, exactPackPence: 29733 },
    { min: 12000, max: Infinity, rate: 0.0556, exactPackPence: 66690 },
];

function resolveTier(tiers, qty) {
    for (const t of tiers) {
        if (qty >= t.min && qty <= t.max) return t;
    }
    return tiers[0];
}

function resolveRate(tiers, qty) {
    return resolveTier(tiers, qty).rate;
}

/**
 * Server-side whitelist of fixed price IDs (AI Directory subscriptions & one-off).
 */
const PRICE_CATALOG = {
    'price_1Ueta13PAzfpUjvLkhvVnMy5': {
        mode:   'payment',
        aiTier: 'basic',
        label:  'AI Directory – Basic (£45 one-off)',
    },
    'price_1Ueta43PAzfpUjvLyXFaXUBD': {
        mode:   'subscription',
        aiTier: 'standard',
        label:  'AI Directory – Standard (£75/month)',
    },
    'price_1Ueta73PAzfpUjvLUH3CKBRm': {
        mode:   'subscription',
        aiTier: 'premium',
        label:  'AI Directory – Premium (£125/week)',
    },
    // Also include the legacy fixed packs as aliases (PAF legacy fixed ID retired — uses dynamic PAF_TIERS)
    'price_1UetaG3PAzfpUjvL24SflNat': {
        mode: 'payment', bucket: 'osm', credits: 1000, label: 'OSM Street Pack (1,000 credits)', expiryMonths: 6,
    },
    'price_1UetaA3PAzfpUjvLdFIuekHK': {
        mode: 'payment', bucket: 'google_place', credits: 1000, label: 'Google Places Pack (1,000 credits)', expiryMonths: 6,
    },
    'price_1UetaD3PAzfpUjvLzZ2EoYe9': {
        mode: 'payment', bucket: 'deep_data', credits: 200, label: 'Deep Data & Compliance Pack (200 credits)', expiryMonths: 3,
    },
};

function getPublicCatalog() {
    return Object.entries(PRICE_CATALOG).map(([priceId, item]) => ({
        priceId,
        label:   item.label,
        mode:    item.mode,
        bucket:  item.bucket  || null,
        credits: item.credits || null,
        aiTier:  item.aiTier  || null,
    }));
}

/**
 * Create a Stripe Hosted Checkout Session.
 * Accepts either:
 * 1. Fixed priceId (for AI Directory)
 * 2. Dynamic bucket + credit volume / packQty (for sliders and steppers)
 */
async function createCheckoutSession({
    priceId,
    bucket,
    credits,
    packQty,
    userId,
    userEmail,
    successUrl,
    cancelUrl,
}) {
    if (!stripe) {
        throw Object.assign(new Error('Stripe is not configured on this server.'), { statusCode: 503 });
    }

    const baseSuccessUrl = successUrl || process.env.STRIPE_SUCCESS_URL ||
        'https://socialwiki.co.uk/?page=play&view=profile&section=billing';
    const baseCancelUrl  = cancelUrl  || process.env.STRIPE_CANCEL_URL  ||
        'https://socialwiki.co.uk/?page=play&view=profile&section=billing';

    let lineItems = [];
    let checkoutMode = 'payment';
    let sessionMetadata = {
        userId,
    };

    // ── CASE 1: Dynamic Credit Packs from UI Sliders / Steppers ──────────────
    if (bucket) {
        checkoutMode = 'payment';
        let calculatedCredits = 0;
        let amountInPence = 0;
        let productName = '';
        let productDesc = '';
        let expiryMonths = 6;

        if (bucket === 'osm') {
            const qty = Math.min(50000, Math.max(250, parseInt(credits, 10) || 1000));
            const rate = resolveRate(OSM_TIERS, qty);
            calculatedCredits = qty;
            amountInPence = Math.round(qty * rate * 100);
            expiryMonths = 6;
            productName = `SocialWiki OSM Street (${qty.toLocaleString('en-GB')} Credits)`;
            productDesc = `UK street-level address validation & Companies House. Includes Free OS UPRN. Valid for 6 months. Rate: £${rate.toFixed(4)}/credit.`;
        } else if (bucket === 'paf') {
            const qty = Math.min(50000, Math.max(250, parseInt(credits, 10) || 1000));
            const tier = resolveTier(PAF_TIERS, qty);
            const rate = tier.rate;
            calculatedCredits = qty;
            amountInPence = (typeof tier.exactPackPence === 'number' && qty === tier.min)
                ? tier.exactPackPence
                : Math.round(qty * rate * 100);
            expiryMonths = 12;
            productName = `SocialWiki OS GB Premium PAF (${qty.toLocaleString('en-GB')} Credits)`;
            productDesc = `Ordnance Survey door-level rooftop precision with UPRN. Valid for 12 months. Rate: £${rate.toFixed(4)}/credit.`;
        } else if (bucket === 'google_place') {
            const packs = Math.min(50, Math.max(1, parseInt(packQty, 10) || 1));
            calculatedCredits = packs * 1000;
            amountInPence = packs * 2500; // £25.00 per 1k pack
            expiryMonths = 6;
            productName = `SocialWiki Google Places (${calculatedCredits.toLocaleString('en-GB')} Credits)`;
            productDesc = `${packs} x 1,000-credit pack(s) for Google Places address and venue lookups. Valid for 6 months.`;
        } else if (bucket === 'deep_data') {
            const packs = Math.min(50, Math.max(1, parseInt(packQty, 10) || 1));
            calculatedCredits = packs * 200;
            amountInPence = packs * 2000; // £20.00 per 200 pack
            expiryMonths = 3;
            productName = `SocialWiki Deep Data & Compliance (${calculatedCredits.toLocaleString('en-GB')} Credits)`;
            productDesc = `${packs} x 200-credit pack(s) unlocking Property Prices, Websites, Screenshots, and Social Scrapes. Valid for 3 months.`;
        } else {
            throw Object.assign(new Error(`Invalid credit bucket: ${bucket}`), { statusCode: 400 });
        }

        lineItems = [{
            price_data: {
                currency: 'gbp',
                product_data: {
                    name: productName,
                    description: productDesc,
                },
                unit_amount: amountInPence,
            },
            quantity: 1,
        }];

        sessionMetadata = {
            userId,
            bucket,
            credits: String(calculatedCredits),
            expiryMonths: String(expiryMonths),
        };

    // ── CASE 2: Fixed Price ID (AI Directory or specific price_xxx) ───────────
    } else if (priceId) {
        const item = PRICE_CATALOG[priceId];
        if (!item) {
            throw Object.assign(
                new Error(`Disallowed or unknown price ID: ${priceId}`),
                { statusCode: 400 }
            );
        }

        checkoutMode = item.mode;
        lineItems = [{ price: priceId, quantity: 1 }];
        sessionMetadata = {
            userId,
            priceId,
            bucket:       item.bucket       || '',
            credits:      item.credits      ? String(item.credits) : '',
            aiTier:       item.aiTier       || '',
            expiryMonths: item.expiryMonths ? String(item.expiryMonths) : '',
        };
    } else {
        throw Object.assign(new Error('Either bucket or priceId must be provided.'), { statusCode: 400 });
    }

    const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: lineItems,
        mode: checkoutMode,
        customer_email: userEmail || undefined,
        client_reference_id: userId,
        metadata: sessionMetadata,
        success_url: `${baseSuccessUrl}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url:  baseCancelUrl,
        allow_promotion_codes: true,
    });

    return { checkoutUrl: session.url, sessionId: session.id };
}

function constructWebhookEvent(rawBody, signature) {
    if (!stripe) {
        throw Object.assign(new Error('Stripe is not configured on this server.'), { statusCode: 503 });
    }
    if (!process.env.STRIPE_WEBHOOK_SECRET) {
        throw Object.assign(new Error('STRIPE_WEBHOOK_SECRET is not set.'), { statusCode: 500 });
    }
    return stripe.webhooks.constructEvent(
        rawBody,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET
    );
}

async function retrieveCheckoutSession(sessionId) {
    if (!stripe) {
        throw Object.assign(new Error('Stripe is not configured on this server.'), { statusCode: 503 });
    }
    return stripe.checkout.sessions.retrieve(sessionId);
}

module.exports = { createCheckoutSession, retrieveCheckoutSession, constructWebhookEvent, getPublicCatalog, PRICE_CATALOG };
