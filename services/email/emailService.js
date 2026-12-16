/**
 * emailService.js
 *
 * Transactional email service backed by Resend API and BullMQ retry queue.
 * - Rate limits resends (1 per 60s per address)
 * - BullMQ queue on Redis with automatic exponential backoff retries (3 attempts)
 * - Graceful fallback to immediate direct send if Redis is offline
 */

const { Queue, Worker } = require('bullmq');
const { Resend } = require('resend');
const { getRedisClient, isRedisReady } = require('../../config/redis');
const logger = require('../../config/logger');

const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || 'SocialWiki <noreply@socialwiki.co.uk>';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://socialwiki.co.uk';
const DEFAULT_BILLING_BCC = 'hasnatrasool12@gmail.com';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function resolveBillingBcc(recipientEmail) {
    const raw = (process.env.BILLING_CONFIRMATION_BCC || '').trim() || DEFAULT_BILLING_BCC;
    const recipientLower = String(recipientEmail || '').trim().toLowerCase();
    return raw
        .split(',')
        .map(addr => addr.trim())
        .filter(addr => addr.length > 0 && addr.includes('@') && addr.toLowerCase() !== recipientLower);
}

let resendClient = null;
if (RESEND_API_KEY) {
    resendClient = new Resend(RESEND_API_KEY);
}

// Resend rate limit tracking (1 email per 60s per recipient)
const recentSends = new Map();
setInterval(() => {
    const now = Date.now();
    for (const [email, ts] of recentSends.entries()) {
        if (now - ts > 60000) recentSends.delete(email);
    }
}, 60000);

/**
 * Core send execution
 */
async function sendEmailDirect({ to, bcc, subject, html, text }) {
    const bccList = Array.isArray(bcc)
        ? bcc.map(addr => String(addr || '').trim()).filter(Boolean)
        : (typeof bcc === 'string' && bcc.trim() ? [bcc.trim()] : []);

    if (!resendClient) {
        logger.info(`[Email - DEV LOG] To: ${to}${bccList.length ? ` | BCC: ${bccList.join(', ')}` : ''} | Subject: ${subject}`);
        logger.debug(`[Email - DEV BODY] ${text || html}`);
        return { success: true, mocked: true };
    }

    try {
        const payload = {
            from: EMAIL_FROM,
            to: [to],
            subject,
            html,
            text
        };
        if (bccList.length > 0) {
            payload.bcc = bccList;
        }

        const result = await resendClient.emails.send(payload);
        if (result.error) {
            logger.error(`[Email] Resend API error sending to ${to}: [${result.error.name}] ${result.error.message}`);
            throw new Error(result.error.message);
        }
        logger.info(`[Email] Successfully sent email to ${to}${bccList.length ? ` (bcc: ${bccList.length})` : ''} (id: ${result.data?.id})`);
        return { success: true, id: result.data?.id };
    } catch (err) {
        logger.error(`[Email] Failed to send email to ${to}: ${err.message}`);
        throw err;
    }
}

// Setup BullMQ Queue if Redis is available with maxRetriesPerRequest: null
let emailQueue = null;
let emailWorker = null;

try {
    const redis = getRedisClient();
    if (redis && redis.options && redis.options.maxRetriesPerRequest === null) {
        emailQueue = new Queue('email-delivery', {
            connection: redis,
            defaultJobOptions: {
                attempts: 3,
                backoff: {
                    type: 'exponential',
                    delay: 5000 // 5s, 10s, 20s
                },
                removeOnComplete: true,
                removeOnFail: 100
            }
        });

        emailWorker = new Worker('email-delivery', async (job) => {
            await sendEmailDirect(job.data);
        }, { connection: redis });

        emailWorker.on('failed', (job, err) => {
            logger.error(`[Email Queue] Job ${job?.id} to ${job?.data?.to} failed: ${err.message}`);
        });
    }
} catch (queueErr) {
    emailQueue = null;
    emailWorker = null;
    logger.warn(`[Email Queue] Redis queue init failed (${queueErr.message}); falling back to direct sending.`);
}

/**
 * Dispatches an email job (rate limiting is enforced at controller level via consumeEmailRateLimit)
 */
async function queueEmail({ to, bcc, subject, html, text }) {
    if (emailQueue && emailWorker && isRedisReady()) {
        await emailQueue.add('send', { to, bcc, subject, html, text });
        return { queued: true };
    }

    // Direct send via Resend API
    return sendEmailDirect({ to, bcc, subject, html, text });
}

/**
 * Sends account verification email
 */
async function sendVerificationEmail(email, rawToken) {
    const verifyLink = `${FRONTEND_URL}/?page=play&action=verify-email&token=${rawToken}`;
    const subject = 'Verify your SocialWiki account';
    const html = `
        <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 580px; margin: auto; padding: 28px; border: 1px solid #e6ebf2; border-radius: 12px; background: #ffffff;">
            <h2 style="color: #0b0d12; margin-top: 0; font-size: 20px;">Verify your SocialWiki account</h2>
            <p style="color: #4b5361; line-height: 1.6; font-size: 14px;">Thank you for requesting access to SocialWiki. Please click the button below to verify your email address. This single-use link expires in 24 hours.</p>
            <div style="margin: 24px 0;">
                <a href="${verifyLink}" style="background-color: #3b82f6; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block;">Verify Email Address</a>
            </div>
            <p style="color: #64748b; font-size: 12px; line-height: 1.5;">If the button does not work, copy and paste this link into your browser:<br/><a href="${verifyLink}" style="color: #3b82f6; word-break: break-all;">${verifyLink}</a></p>
            <p style="color: #94a3b8; font-size: 12px; margin-top: 24px; border-top: 1px solid #e6ebf2; padding-top: 16px;">If you did not request this account, you can safely ignore this email.</p>
        </div>
    `;
    const text = `Welcome to SocialWiki! Please verify your email by opening: ${verifyLink} (valid 24 hours).`;
    return queueEmail({ to: email, subject, html, text });
}

/**
 * Sends password reset email
 */
async function sendPasswordResetEmail(email, rawToken) {
    const resetLink = `${FRONTEND_URL}/?page=play&action=reset-password&token=${rawToken}`;
    const subject = 'Reset your SocialWiki password';
    const html = `
        <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 580px; margin: auto; padding: 28px; border: 1px solid #e6ebf2; border-radius: 12px; background: #ffffff;">
            <h2 style="color: #0b0d12; margin-top: 0; font-size: 20px;">Password Reset Request</h2>
            <p style="color: #4b5361; line-height: 1.6; font-size: 14px;">We received a request to reset your SocialWiki password. Click the button below to set a new password. This link is single-use and expires in 1 hour.</p>
            <div style="margin: 24px 0;">
                <a href="${resetLink}" style="background-color: #0b0d12; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block;">Reset Password</a>
            </div>
            <p style="color: #64748b; font-size: 12px; line-height: 1.5;">If the button does not work, copy and paste this link into your browser:<br/><a href="${resetLink}" style="color: #3b82f6; word-break: break-all;">${resetLink}</a></p>
            <p style="color: #94a3b8; font-size: 12px; margin-top: 24px; border-top: 1px solid #e6ebf2; padding-top: 16px;">If you did not make this request, your account is safe and you can ignore this email.</p>
        </div>
    `;
    const text = `Password reset requested for SocialWiki. Reset your password at: ${resetLink} (valid 1 hour).`;
    return queueEmail({ to: email, subject, html, text });
}

/**
 * Sends change email verification link to new email address
 */
async function sendChangeEmailVerification(email, rawToken) {
    const verifyLink = `${FRONTEND_URL}/?page=play&action=verify-email&type=change-email&token=${rawToken}`;
    const subject = 'Confirm your new email address for SocialWiki';
    const html = `
        <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 580px; margin: auto; padding: 28px; border: 1px solid #e6ebf2; border-radius: 12px; background: #ffffff;">
            <h2 style="color: #0b0d12; margin-top: 0; font-size: 20px;">Confirm Email Address Update</h2>
            <p style="color: #4b5361; line-height: 1.6; font-size: 14px;">A request was made to update your SocialWiki email address to this address. Click below to confirm. This link is single-use and expires in 24 hours.</p>
            <div style="margin: 24px 0;">
                <a href="${verifyLink}" style="background-color: #3b82f6; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block;">Confirm Email Change</a>
            </div>
            <p style="color: #64748b; font-size: 12px; line-height: 1.5;">If the button does not work, copy and paste this link into your browser:<br/><a href="${verifyLink}" style="color: #3b82f6; word-break: break-all;">${verifyLink}</a></p>
            <p style="color: #94a3b8; font-size: 12px; margin-top: 24px; border-top: 1px solid #e6ebf2; padding-top: 16px;">If you did not request this change, please contact support immediately.</p>
        </div>
    `;
    const text = `Confirm your new email for SocialWiki: ${verifyLink} (valid 24 hours).`;
    return queueEmail({ to: email, subject, html, text });
}

/**
 * Sends purchase confirmation email after Stripe checkout.session.completed.
 * BCC prefers process.env.BILLING_CONFIRMATION_BCC and falls back to DEFAULT_BILLING_BCC.
 */
async function sendPurchaseConfirmationEmail({
    to,
    itemName,
    amountPaid,
    currency = 'GBP',
    credits = null,
    expiresAt = null,
    billingCycle = null,
    sessionId = '',
    purchasedAt = new Date(),
    isTestMode = false,
}) {
    const billingUrl = `${FRONTEND_URL}/?page=play&view=profile&section=billing`;
    const currUpper = String(currency || 'GBP').toUpperCase();
    const symbol = currUpper === 'GBP' ? '£' : (currUpper === 'USD' ? '$' : (currUpper === 'EUR' ? '€' : `${currUpper} `));
    const formattedAmount = `${symbol}${Number(amountPaid || 0).toFixed(2)} ${currUpper}`;

    const formatDateUk = (d) => {
        try {
            return new Date(d).toLocaleDateString('en-GB', {
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                timeZone: 'UTC',
            });
        } catch {
            return '';
        }
    };

    const dateStr = formatDateUk(purchasedAt);
    const expiryStr = expiresAt ? formatDateUk(expiresAt) : null;
    const subjectPrefix = isTestMode ? '[Test] ' : '';
    const subject = `${subjectPrefix}Order Confirmed — ${itemName}`;

    const rows = [
        { label: 'Item', value: itemName },
        ...(credits ? [{ label: 'Credits Added', value: `${Number(credits).toLocaleString('en-GB')} credits` }] : []),
        ...(expiryStr ? [{ label: 'Valid Until', value: expiryStr }] : []),
        ...(billingCycle ? [{ label: 'Billing', value: billingCycle }] : []),
        { label: 'Amount Paid', value: formattedAmount },
        ...(dateStr ? [{ label: 'Date', value: `${dateStr} (UTC)` }] : []),
        ...(sessionId ? [{ label: 'Reference', value: sessionId }] : []),
    ];

    const rowsHtml = rows.map((row, idx) => {
        const borderTop = idx === 0 ? '' : 'border-top: 1px solid #e6ebf2;';
        return `
            <tr>
                <td style="padding: 10px 0; ${borderTop} color: #64748b; font-size: 13px; width: 38%; vertical-align: top;">${escapeHtml(row.label)}</td>
                <td style="padding: 10px 0; ${borderTop} color: #0b0d12; font-size: 13px; font-weight: 600; text-align: right; word-break: break-all;">${escapeHtml(row.value)}</td>
            </tr>
        `;
    }).join('');

    const testNoticeHtml = isTestMode
        ? `<p style="margin: 0 0 16px; padding: 8px 12px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; color: #92400e; font-size: 12px; font-weight: 600;">Sandbox Test Transaction — No real payment was charged.</p>`
        : '';

    const html = `
        <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 28px; border: 1px solid #e6ebf2; border-radius: 12px; background: #ffffff;">
            <div style="margin-bottom: 20px; border-bottom: 1px solid #e6ebf2; padding-bottom: 14px;">
                <span style="font-size: 15px; font-weight: 700; color: #0b0d12; letter-spacing: -0.01em;">SocialWiki</span>
            </div>
            ${testNoticeHtml}
            <h2 style="color: #0b0d12; margin: 0 0 8px; font-size: 20px; font-weight: 700;">Payment Confirmation</h2>
            <p style="color: #4b5361; line-height: 1.6; font-size: 14px; margin: 0 0 20px;">
                Thank you for your order. Your payment has been received and your SocialWiki account has been updated.
            </p>
            <div style="background: #f8fafc; border: 1px solid #e6ebf2; border-radius: 8px; padding: 4px 16px; margin-bottom: 24px;">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="width: 100%; border-collapse: collapse;">
                    ${rowsHtml}
                </table>
            </div>
            <div style="margin: 24px 0;">
                <a href="${billingUrl}" style="background-color: #0b0d12; color: #ffffff; padding: 11px 22px; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block;">View Account &amp; Billing</a>
            </div>
            <p style="color: #94a3b8; font-size: 12px; line-height: 1.5; margin: 24px 0 0; border-top: 1px solid #e6ebf2; padding-top: 16px;">
                This email confirms your purchase on SocialWiki. If you have any questions regarding your order, please contact support with your reference ID.
            </p>
        </div>
    `;

    const textLines = [
        isTestMode ? '[TEST MODE — No real payment was charged]' : null,
        'SocialWiki — Payment Confirmation',
        '',
        'Thank you for your order. Your payment has been received and your account has been updated.',
        '',
        ...rows.map(r => `${r.label}: ${r.value}`),
        '',
        `View your account & billing: ${billingUrl}`,
    ].filter(line => line !== null);

    const bcc = resolveBillingBcc(to);

    return queueEmail({
        to,
        bcc,
        subject,
        html,
        text: textLines.join('\n'),
    });
}

module.exports = {
    queueEmail,
    sendVerificationEmail,
    sendPasswordResetEmail,
    sendChangeEmailVerification,
    sendPurchaseConfirmationEmail,
};
