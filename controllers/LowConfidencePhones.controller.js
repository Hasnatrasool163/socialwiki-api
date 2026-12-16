const { LowConfidencePhonesService } = require('../services/LowConfidencePhones.service');

const LowConfidencePhonesController = {
  async getProgress(req, res) {
    try {
      return res.json({ success: true, progress: LowConfidencePhonesService.getProgress() });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async startScan(req, res) {
    try {
      const reset = Boolean(req.body && req.body.reset);
      const result = await LowConfidencePhonesService.startScan({ reset });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async stopScan(req, res) {
    try {
      const result = await LowConfidencePhonesService.stopScan();
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async getStats(req, res) {
    try {
      const stats = await LowConfidencePhonesService.getStats();
      return res.json({ success: true, stats });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async getPaginatedReferences(req, res) {
    try {
      const { page = 1, limit = 1, category = 'low_confidence', processed = false, search = '' } = req.query;
      const data = await LowConfidencePhonesService.getPaginatedReferences({
        page: Number(page),
        limit: Number(limit),
        category,
        processed,
        search
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async bulkProcessReferences(req, res) {
    try {
      const { recordIds, action } = req.body;
      if (!Array.isArray(recordIds) || !recordIds.length) {
        return res.status(400).json({ success: false, message: 'recordIds array is required' });
      }
      const result = await LowConfidencePhonesService.bulkProcessReferences({ recordIds, action });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async approveFlaggedDeletion(req, res) {
    try {
      const { category = 'all_flagged' } = req.body || {};
      const result = await LowConfidencePhonesService.approveFlaggedDeletion({ category });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async exportCsv(req, res) {
    try {
      const { category = 'low_confidence', processed = false } = req.query;
      const csv = await LowConfidencePhonesService.exportLowConfidenceCsv({ category, processed });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="low_confidence_phones_${category}.csv"`);
      return res.send(csv);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async getOpenAiStats(req, res) {
    try {
      const stats = await LowConfidencePhonesService.getOpenAiStats();
      return res.json({ success: true, stats });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async resetOpenAiResults(req, res) {
    try {
      const resetPrompt = Boolean(req.body?.resetPrompt);
      const result = await LowConfidencePhonesService.resetOpenAiResults({ resetPrompt });
      return res.json({ success: true, ...result });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async importOpenAiCsv(req, res) {
    try {
      const { rows } = req.body || {};
      if (!Array.isArray(rows) || !rows.length) {
        return res.status(400).json({ success: false, message: 'rows array is required' });
      }
      const result = await LowConfidencePhonesService.importOpenAiCsv({ rows });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async importOpenAiResults(req, res) {
    try {
      const { results, usage } = req.body || {};
      if (!Array.isArray(results) || !results.length) {
        return res.status(400).json({ success: false, message: 'results array is required' });
      }
      const result = await LowConfidencePhonesService.importOpenAiResults({ results, usage });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async previewOpenAiBatch(req, res) {
    try {
      const batchSize = Math.min(2000, Math.max(1, Number(req.query.batchSize || req.body?.batchSize) || 100));
      const customPrompt = String(req.query.customPrompt || req.body?.customPrompt || '');
      const preview = await LowConfidencePhonesService.previewOpenAiBatch({ batchSize, customPrompt });
      return res.json({ success: true, preview });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async saveOpenAiPrompt(req, res) {
    try {
      const { systemPrompt = '', resetToDefault = false } = req.body || {};
      const result = await LowConfidencePhonesService.saveOpenAiPrompt({
        systemPrompt,
        resetToDefault: Boolean(resetToDefault)
      });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async processOpenAiBatch(req, res) {
    try {
      const batchSize = Math.min(2000, Math.max(1, Number(req.body?.batchSize) || 100));
      const customPrompt = String(req.body?.customPrompt || '');
      const result = await LowConfidencePhonesService.processOpenAiBatch({ batchSize, customPrompt });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async getOpenAiResults(req, res) {
    try {
      const { page = 1, limit = 50, filter = 'all', search = '' } = req.query;
      const data = await LowConfidencePhonesService.getOpenAiResults({
        page: Number(page),
        limit: Number(limit),
        filter,
        search
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async applyOpenAiVerdicts(req, res) {
    try {
      const { action, recordIds } = req.body || {};
      const result = await LowConfidencePhonesService.applyOpenAiVerdicts({ action, recordIds });
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  },

  async exportOpenAiData(req, res) {
    try {
      const { filter = 'all', format = 'csv', limit = 50000 } = req.query;
      const parsedLimit = Math.max(1, Math.min(250000, Number(limit) || 50000));
      const { content, filename, contentType } = await LowConfidencePhonesService.exportOpenAiData({
        filter,
        format,
        limit: parsedLimit
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(content);
    } catch (error) {
      return res.status(500).json({ success: false, message: error.message });
    }
  }
};

module.exports = { LowConfidencePhonesController };
