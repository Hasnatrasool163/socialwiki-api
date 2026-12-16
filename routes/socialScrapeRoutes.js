const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { SocialScrapeController } = require('../controllers/SocialScrape.controller');
const { BLACKLIST_DIR } = require('../services/SocialScrape.service');
const router = express.Router();

const blacklistStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        fs.mkdirSync(BLACKLIST_DIR, { recursive: true });
        cb(null, BLACKLIST_DIR);
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        const baseName = path
            .basename(file.originalname || 'blacklist.txt', ext)
            .replace(/[^a-zA-Z0-9-_]/g, '_')
            .slice(0, 80);
        const safeExt = ext === '.csv' ? '.csv' : '.txt';
        cb(null, `${baseName || 'blacklist'}_${Date.now()}${safeExt}`);
    }
});

const blacklistUpload = multer({
    storage: blacklistStorage,
    fileFilter: (req, file, cb) => {
        const name = (file.originalname || '').toLowerCase();
        const mime = (file.mimetype || '').toLowerCase();
        if (name.endsWith('.txt') || name.endsWith('.csv') || mime === 'text/plain' || mime.includes('csv')) {
            cb(null, true);
            return;
        }
        cb(new Error('Only .txt or .csv blacklist files are allowed.'));
    },
    limits: {
        files: 1,
        fileSize: 50 * 1024 * 1024
    }
});

// BASE URL: /api/social-scrape

// Public routes (no auth required)
router.get('/import-progress', SocialScrapeController.getImportProgress);
router.get('/blacklist-progress', SocialScrapeController.getBlacklistProgress);
router.get('/phone-progress', SocialScrapeController.getPhoneProgress);
router.get('/blacklisted/count', SocialScrapeController.getBlacklistedCount);

// Protected routes (auth required)
router.post('/import', SocialScrapeController.startImport);
router.post('/stop-import', SocialScrapeController.stopImport);

router.get('/blacklist-files', SocialScrapeController.listBlacklistFiles);
router.post('/upload-blacklist', (req, res, next) => {
    blacklistUpload.single('file')(req, res, (err) => {
        if (err) {
            return res.status(400).json({ success: false, message: err.message || 'Invalid blacklist upload' });
        }
        return next();
    });
}, SocialScrapeController.uploadBlacklistFile);
router.delete('/blacklist-files/:filename', SocialScrapeController.deleteBlacklistFile);
router.post('/update-blacklist', SocialScrapeController.updateBlacklist);

router.post('/update-phone-number', SocialScrapeController.updatePhoneNumber);
router.post('/stop-phone-processing', SocialScrapeController.stopPhoneProcessing);

router.get('/stats', SocialScrapeController.getStats);
router.get('/paginated', SocialScrapeController.getPaginatedSocialScrapes);

module.exports = router;