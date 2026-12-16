const express = require('express');
const { AdultKeywordsController } = require('../controllers/AdultKeywords.controller');
const router = express.Router();

// BASE URL: /api/adult-keywords

// Public routes (no auth required)
router.get('/matching-progress', AdultKeywordsController.getMatchingProgress);

// Memory monitoring endpoint (public)
router.get('/memory-status', AdultKeywordsController.getMemoryStatus);

// Protected admin routes
router.post('/start-matching', AdultKeywordsController.startMatching);
router.post('/stop-matching', AdultKeywordsController.stopMatching);

router.get('/stats', AdultKeywordsController.getStats);
router.get('/references', AdultKeywordsController.getReferences);
router.get('/references/paginated', AdultKeywordsController.getPaginatedReferences);

// Bulk action endpoints
router.post('/translate', AdultKeywordsController.translateText);
router.post('/references/bulk-process', AdultKeywordsController.bulkProcessReferences);

// OpenAI Text-Only NSFW / Adult Classification Pipeline
router.get('/openai/stats', AdultKeywordsController.getOpenAiStats);
router.post('/openai/reset-results', AdultKeywordsController.resetOpenAiResults);
router.post('/openai/prompt', AdultKeywordsController.saveOpenAiPrompt);
router.post('/openai/import-csv', AdultKeywordsController.importOpenAiCsv);
router.post('/openai/import-results', AdultKeywordsController.importOpenAiResults);
router.get('/openai/preview', AdultKeywordsController.previewOpenAiBatch);
router.post('/openai/preview', AdultKeywordsController.previewOpenAiBatch);
router.post('/openai/process-batch', AdultKeywordsController.processOpenAiBatch);
router.get('/openai/results', AdultKeywordsController.getOpenAiResults);
router.post('/openai/apply-verdicts', AdultKeywordsController.applyOpenAiVerdicts);
router.get('/openai/export', AdultKeywordsController.exportOpenAiData);

module.exports = router;
