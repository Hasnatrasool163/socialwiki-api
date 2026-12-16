const express = require('express');
const { LowConfidencePhonesController } = require('../controllers/LowConfidencePhones.controller');
const router = express.Router();

// BASE URL: /api/low-confidence-phones
router.get('/progress', LowConfidencePhonesController.getProgress);
router.post('/start-scan', LowConfidencePhonesController.startScan);
router.post('/stop-scan', LowConfidencePhonesController.stopScan);
router.get('/stats', LowConfidencePhonesController.getStats);
router.get('/references/paginated', LowConfidencePhonesController.getPaginatedReferences);
router.post('/references/bulk-process', LowConfidencePhonesController.bulkProcessReferences);
router.post('/approve-deletion', LowConfidencePhonesController.approveFlaggedDeletion);
router.get('/export-csv', LowConfidencePhonesController.exportCsv);

// OpenAI Text-Only Low Confidence Phones Pipeline
router.get('/openai/stats', LowConfidencePhonesController.getOpenAiStats);
router.post('/openai/reset-results', LowConfidencePhonesController.resetOpenAiResults);
router.post('/openai/prompt', LowConfidencePhonesController.saveOpenAiPrompt);
router.post('/openai/import-csv', LowConfidencePhonesController.importOpenAiCsv);
router.post('/openai/import-results', LowConfidencePhonesController.importOpenAiResults);
router.get('/openai/preview', LowConfidencePhonesController.previewOpenAiBatch);
router.post('/openai/preview', LowConfidencePhonesController.previewOpenAiBatch);
router.post('/openai/process-batch', LowConfidencePhonesController.processOpenAiBatch);
router.get('/openai/results', LowConfidencePhonesController.getOpenAiResults);
router.post('/openai/apply-verdicts', LowConfidencePhonesController.applyOpenAiVerdicts);
router.get('/openai/export', LowConfidencePhonesController.exportOpenAiData);

module.exports = router;
