const express = require('express');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const jwt = require('jsonwebtoken');
const ScreenshotUrl = require('../models/ScreenshotUrl');
const router = express.Router();

const endpoint = process.env.IDRIVE_ENDPOINT || 'https://p2b6.ldn.idrivee2-37.com';
const region = process.env.IDRIVE_REGION || 'eu-west-2';
const accessKeyId = process.env.IDRIVE_ACCESS_KEY_ID;
const secretAccessKey = process.env.IDRIVE_SECRET_ACCESS_KEY;
const JWT_SECRET = process.env.JWT_SECRET || 'secret_key_change_in_production';
const LANDING_URL = process.env.FRONTEND_LANDING_URL || 'https://socialwiki.co.uk/#pricing';
const SCREENSHOT_SYNC_KEY = process.env.SCREENSHOT_SYNC_KEY || 'sw_ss_sync_2026_img17';

const s3 = new S3Client({
  endpoint,
  region,
  credentials: { accessKeyId, secretAccessKey },
  forcePathStyle: true
});

// POST /api/image/sync-captured — Automated ingestion from Screenshot VPS into screenshot_urls
router.post('/sync-captured', express.json({ limit: '5mb' }), async (req, res) => {
  const syncKey = req.headers['x-internal-sync-key'];
  if (!syncKey || syncKey !== SCREENSHOT_SYNC_KEY) {
    return res.status(401).json({ error: 'Unauthorized sync key' });
  }

  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (items.length === 0) {
    return res.json({ success: true, upserted: 0, modified: 0 });
  }

  try {
    const ops = [];
    for (const item of items) {
      const cleanUrl = String(item.url || '').trim().replace(/^(https?:\/\/)/i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
      const imagePath = String(item.image || '').trim();
      if (!cleanUrl || !imagePath) continue;

      ops.push({
        updateOne: {
          filter: { url: cleanUrl, image: imagePath },
          update: {
            $set: {
              url: cleanUrl,
              image: imagePath
            },
            $setOnInsert: {
              is_blacklisted: false,
              is_adult_content: false
            }
          },
          upsert: true
        }
      });
    }

    if (ops.length === 0) {
      return res.json({ success: true, upserted: 0, modified: 0 });
    }

    const result = await ScreenshotUrl.bulkWrite(ops, { ordered: false });
    return res.json({
      success: true,
      upserted: result.upsertedCount || 0,
      modified: result.modifiedCount || 0,
      matched: result.matchedCount || 0
    });
  } catch (err) {
    console.error('[ScreenshotSync Error]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/image/delete-captured — Remove rejected/recycled screenshots from screenshot_urls
router.post('/delete-captured', express.json({ limit: '5mb' }), async (req, res) => {
  const syncKey = req.headers['x-internal-sync-key'];
  if (!syncKey || syncKey !== SCREENSHOT_SYNC_KEY) {
    return res.status(401).json({ error: 'Unauthorized sync key' });
  }

  try {
    const urlsArr = Array.isArray(req.body?.urls)
      ? req.body.urls.map(u => String(u || '').trim().replace(/^(https?:\/\/)/i, '').replace(/^www\./i, '').split('/')[0].toLowerCase()).filter(Boolean)
      : [];
    const imagesArr = Array.isArray(req.body?.images)
      ? req.body.images.map(i => String(i || '').trim()).filter(Boolean)
      : [];

    if (urlsArr.length > 0 || imagesArr.length > 0) {
      const orConds = [];
      if (urlsArr.length > 0) orConds.push({ url: { $in: urlsArr } });
      if (imagesArr.length > 0) orConds.push({ image: { $in: imagesArr } });
      const result = await ScreenshotUrl.deleteMany(orConds.length === 1 ? orConds[0] : { $or: orConds });
      return res.json({ success: true, deletedCount: result.deletedCount || 0 });
    }

    const cleanUrl = String(req.body?.url || '').trim().replace(/^(https?:\/\/)/i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
    const imagePath = String(req.body?.image || '').trim();
    if (!cleanUrl && !imagePath) {
      return res.status(400).json({ error: 'url or image required' });
    }

    const filter = {};
    if (cleanUrl) filter.url = cleanUrl;
    if (imagePath) filter.image = imagePath;

    const result = await ScreenshotUrl.deleteMany(filter);
    return res.json({ success: true, deletedCount: result.deletedCount || 0 });
  } catch (err) {
    console.error('[ScreenshotDelete Error]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Auth Guard: Only logged-in users may access screenshot images
// Unauthenticated requests are redirected to the SocialWiki landing page
const requireImageAuth = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const headerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  const token = headerToken || req.query.token || req.query.auth || req.cookies?.token || req.cookies?.jwt || req.cookies?.refreshToken;

  if (!token) {
    res.set({
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    if (req.xhr || req.headers['accept']?.includes('application/json')) {
      return res.status(401).json({ error: 'Authentication required', redirectUrl: LANDING_URL });
    }
    return res.redirect(302, LANDING_URL);
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      if (req.xhr || req.headers['accept']?.includes('application/json')) {
        return res.status(403).json({ error: 'Invalid or expired token', redirectUrl: LANDING_URL });
      }
      return res.redirect(302, LANDING_URL);
    }
    req.user = user;
    next();
  });
};

// GET /api/image/:bucket/:filename (Protected)
router.get('/:bucket/:filename', requireImageAuth, async (req, res) => {
  const { bucket, filename } = req.params;

  // Strict parameter safety
  if (!/^img\d+$/i.test(bucket) || !/^[a-zA-Z0-9_.-]+$/.test(filename)) {
    return res.status(400).json({ error: 'Invalid bucket or filename format' });
  }

  try {
    const cmd = new GetObjectCommand({
      Bucket: bucket.toLowerCase(),
      Key: filename
    });

    const response = await s3.send(cmd);

    // ETag 304 caching check
    if (req.headers['if-none-match'] && req.headers['if-none-match'] === response.ETag) {
      return res.status(304).end();
    }

    res.set({
      'Content-Type': response.ContentType || 'image/webp',
      'Content-Length': response.ContentLength,
      'Cache-Control': 'private, max-age=86400',
      'ETag': response.ETag,
      'Last-Modified': response.LastModified ? response.LastModified.toUTCString() : undefined
    });

    response.Body.pipe(res);
  } catch (err) {
    const isNotFound = err.name === 'NoSuchKey' || 
                       err.name === 'NotFound' || 
                       (err['$metadata'] && err['$metadata'].httpStatusCode === 404);
    if (isNotFound) {
      return res.status(404).json({ error: 'Image not found' });
    }
    console.error('[ImageBridge Error]', bucket, filename, err.message);
    return res.status(502).json({ error: 'Failed to retrieve image from storage' });
  }
});

module.exports = router;
