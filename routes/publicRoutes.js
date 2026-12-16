const express = require('express');
const mongoose = require('mongoose');
const { SocialScrapeController } = require('../controllers/SocialScrape.controller');
const { getPublicStats, BASELINE_STATS } = require('../services/publicStatsService');
const router = express.Router();

// Public routes that don't require authentication
router.get('/progress', (req, res) => {
    // Set headers for SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    // Call the controller
    SocialScrapeController.getImportProgress(req, res);
});

// Public live dataset totals & 24h growth delta (Redis-cached, zero DB internals exposed)
router.get('/stats', async (req, res) => {
    try {
        const db = req.app.locals.db || mongoose.connection.db;
        const stats = await getPublicStats(db);
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.json(stats);
    } catch (_) {
        res.setHeader('Cache-Control', 'public, max-age=60');
        return res.json(BASELINE_STATS);
    }
});

module.exports = router;