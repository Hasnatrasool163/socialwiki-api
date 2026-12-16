const fs = require('fs');
const path = require('path');
const SocialScrape = require('../models/SocialScrape');
const LowConfidencePhoneReference = require('../models/LowConfidencePhoneReference');

const STATE_FILE = '/home/dev/logs/low_phones_scan_state.json';

// Non-UK / Non-Latin script detector (Chinese/CJK, Bengali, Devanagari/Indic, Cyrillic, Arabic, Hebrew, Thai, Hangul, CJK brackets)
const NON_UK_SCRIPT_RE = /[\u0370-\u03FF\u0400-\u04FF\u0530-\u058F\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u10FF\u1780-\u17FF\u3010\u3011\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

function hasNonUkScript(text) {
  if (!text) return false;
  return NON_UK_SCRIPT_RE.test(String(text));
}

function hasForeignCountryPrefix(raw) {
  if (!raw) return false;
  const s = String(raw).trim().replace(/^'+/, '');
  // Check explicit +XX or [+XX] or (+XX)
  const mPlus = s.match(/^[\[\(\s]*\+\s*(\d{1,4})/);
  if (mPlus) {
    if (!mPlus[1].startsWith('44')) return true;
  }
  // Check explicit 00XX international prefix
  const mZero = s.match(/^[\[\(\s]*00\s*(\d{1,4})/);
  if (mZero) {
    if (!mZero[1].startsWith('44')) return true;
  }
  return false;
}

function isValidUkPhone(raw) {
  if (!raw || hasForeignCountryPrefix(raw)) return false;
  let rawStr = String(raw).trim().replace(/^'+/, '');
  rawStr = rawStr.replace(/^\[\+44\]\s*/i, '+44');
  rawStr = rawStr.replace(/\(0\)/g, '');
  let s = rawStr.replace(/[^\d+]/g, '');

  if (s.includes('+') && !s.startsWith('+44')) return false;

  if (s.startsWith('+440')) s = '0' + s.slice(4);
  else if (s.startsWith('00440')) s = '0' + s.slice(5);
  else if (s.startsWith('+44')) s = '0' + s.slice(3);
  else if (s.startsWith('0044')) s = '0' + s.slice(4);
  else if (s.startsWith('440') && (s.length === 12 || s.length === 13)) s = '0' + s.slice(3);
  else if (s.startsWith('44') && (s.length === 11 || s.length === 12)) s = '0' + s.slice(2);

  if (!s.startsWith('0') || !/^\d+$/.test(s)) return false;
  if (/^0(\d)\1{8,9}$/.test(s)) return false;

  const l = s.length;
  const p3 = s.slice(0, 3);
  const p4 = s.slice(0, 4);

  if (['020', '023', '024', '028', '029'].includes(p3)) return l === 11;
  if (s.startsWith('01')) {
    if (s[2] === '0') return false;
    if (s.startsWith('011')) return l === 11 && '345678'.includes(s[3]);
    return l === 10 || l === 11;
  }
  if (['030', '033', '034', '037'].includes(p3)) return l === 11;
  if (s.startsWith('07')) {
    if ('3456789'.includes(s[2])) return l === 11;
    return false;
  }
  if (s.startsWith('0800')) return l === 10 || l === 11;
  if (s.startsWith('0808') || ['0843', '0844', '0845', '0870', '0871', '0872'].includes(p4)) return l === 11;

  return false;
}

function hasUk44Prefix(raw) {
  if (!raw || hasForeignCountryPrefix(raw)) return false;
  let s = String(raw).trim().replace(/^'+/, '');
  s = s.replace(/^\[\+44\]\s*/i, '+44');
  s = s.replace(/\(0\)/g, '');
  s = s.replace(/[^\d+]/g, '');

  let hasPrefix = false;
  if (s.startsWith('+44') || s.startsWith('0044')) hasPrefix = true;
  else if (s.startsWith('44') && [11, 12, 13].includes(s.length)) hasPrefix = true;

  return hasPrefix && isValidUkPhone(raw);
}

function extractPhoneStrings(phoneArr) {
  if (!Array.isArray(phoneArr)) return [];
  return phoneArr
    .map(p => (typeof p === 'object' && p !== null ? (p.number || p.phone || '') : String(p || '')))
    .map(s => String(s).trim())
    .filter(Boolean);
}

function evaluateRecordPhoneConfidence(doc) {
  const url = String(doc.url || '').trim().toLowerCase();
  const phones = extractPhoneStrings(doc.phone);
  if (phones.length === 0) return { tier: 'NONE', phones: [] };

  const isDotUk = url.endsWith('.uk');
  const hasPostcode = Boolean(doc.postcode && String(doc.postcode).trim());
  const hasCrOrVat = Boolean(
    (doc.company_reg && String(doc.company_reg).trim()) ||
    (doc.vat_number && String(doc.vat_number).trim())
  );
  const title = String(doc.title || '');
  const metaDesc = String(doc.meta_description || '');
  const keywords = String(doc.keywords || '');

  // 1. Check Non-UK Script (Chinese, Bengali, Cyrillic, Arabic, etc.)
  if (!isDotUk && !hasPostcode && !hasCrOrVat && (hasNonUkScript(title) || hasNonUkScript(metaDesc) || hasNonUkScript(keywords))) {
    return {
      tier: 'FLAGGED_DELETE',
      category: 'foreign_script',
      reason: 'Non-UK script characters in title/meta',
      phones
    };
  }

  // 2. Check if any phone has a foreign country code (+31, +1, etc.) or all phones fail Ofcom UK validation
  const hasForeignCC = phones.some(p => hasForeignCountryPrefix(p));
  const validUkPhones = phones.filter(p => isValidUkPhone(p));

  if (hasForeignCC || validUkPhones.length === 0) {
    return {
      tier: 'FLAGGED_DELETE',
      category: 'invalid_prefix',
      reason: hasForeignCC ? 'Foreign country code prefix (not +44)' : 'Does not match Ofcom UK phone format',
      phones
    };
  }

  // 3. Check HIGH confidence
  const any44 = validUkPhones.some(p => hasUk44Prefix(p));
  if (any44 || (hasPostcode && isDotUk) || hasCrOrVat || doc.confidence_score === 'HIGH') {
    return { tier: 'HIGH', phones };
  }

  // 4. Check MEDIUM confidence
  if (hasPostcode || isDotUk || doc.confidence_score === 'MEDIUM') {
    return { tier: 'MEDIUM', phones };
  }

  // 5. Phone number ONLY -> LOW confidence
  return {
    tier: 'LOW',
    category: 'low_confidence',
    reason: 'Phone number only (no +44 prefix, no postcode, not .uk, no Company Reg/VAT)',
    phones
  };
}

let scanProgress = {
  isRunning: false,
  isComplete: false,
  shouldStop: false,
  lastId: null,
  total: 0,
  processed: 0,
  withPhonesScanned: 0,
  highCount: 0,
  mediumCount: 0,
  lowConfidenceCount: 0,
  foreignScriptCount: 0,
  invalidPrefixCount: 0,
  startedAt: null,
  updatedAt: null,
  errors: []
};

function loadSavedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (saved) {
        scanProgress = {
          ...scanProgress,
          ...saved,
          isRunning: false,
          shouldStop: false
        };
      }
    }
  } catch (e) {}
}
loadSavedState();

function saveState() {
  try {
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(scanProgress, null, 2), 'utf8');
  } catch (e) {}
}

let indexesEnsured = false;
async function ensureIndexes() {
  if (indexesEnsured) return;
  try {
    await Promise.all([
      LowConfidencePhoneReference.collection.createIndex({ url: 1 }, { background: true }),
      LowConfidencePhoneReference.collection.createIndex({ category: 1, processed: 1, created_at: -1 }, { background: true }),
      LowConfidencePhoneReference.collection.createIndex({ category: 1, processed: 1, updated_at: -1 }, { background: true }),
      LowConfidencePhoneReference.collection.createIndex({ action_taken: 1 }, { background: true })
    ]);
    indexesEnsured = true;
  } catch (e) {}
}

async function runScanLoop() {
  try {
    const mongoose = require('mongoose');
    await ensureIndexes();
    const totalEst = await SocialScrape.estimatedDocumentCount();
    scanProgress.total = totalEst;
    if (!scanProgress.startedAt) scanProgress.startedAt = new Date().toISOString();
    saveState();

    const BATCH_SIZE = 2500;
    let consecutiveErrors = 0;

    while (!scanProgress.shouldStop) {
      try {
        const query = scanProgress.lastId
          ? { _id: { $lt: new mongoose.Types.ObjectId(String(scanProgress.lastId)) } }
          : {};

        const docs = await SocialScrape.find(query)
          .sort({ _id: -1 })
          .limit(BATCH_SIZE)
          .select('url phone postcode company_reg vat_number confidence_score title meta_description keywords')
          .lean();

        if (!docs || docs.length === 0) {
          const finalTotal = await SocialScrape.estimatedDocumentCount();
          scanProgress.total = finalTotal;
          scanProgress.processed = finalTotal;
          scanProgress.isComplete = true;
          scanProgress.isRunning = false;
          scanProgress.updatedAt = new Date().toISOString();
          saveState();
          break;
        }

        const refOps = [];
        let batchProcessed = 0;
        let batchWithPhones = 0;
        let batchHigh = 0;
        let batchMedium = 0;
        let batchLow = 0;
        let batchForeignScript = 0;
        let batchInvalidPrefix = 0;

        for (const doc of docs) {
          batchProcessed++;
          const phones = extractPhoneStrings(doc.phone);
          if (phones.length === 0) continue;

          batchWithPhones++;
          const res = evaluateRecordPhoneConfidence(doc);

          if (res.tier === 'HIGH') {
            batchHigh++;
          } else if (res.tier === 'MEDIUM') {
            batchMedium++;
          } else if (res.tier === 'LOW' || res.tier === 'FLAGGED_DELETE') {
            if (res.category === 'low_confidence') batchLow++;
            else if (res.category === 'foreign_script') batchForeignScript++;
            else if (res.category === 'invalid_prefix') batchInvalidPrefix++;

            refOps.push({
              updateOne: {
                filter: { url: doc.url },
                update: {
                  $set: {
                    url: doc.url,
                    phone: phones,
                    title: doc.title || '',
                    meta_description: doc.meta_description || '',
                    keywords: doc.keywords || '',
                    postcode: doc.postcode || '',
                    company_reg: doc.company_reg || '',
                    vat_number: doc.vat_number || '',
                    category: res.category,
                    flag_reason: res.reason,
                    updated_at: new Date()
                  },
                  $setOnInsert: {
                    processed: false,
                    action_taken: 'pending',
                    csv_source: 'global_db_scan',
                    ai_status: 'unprocessed',
                    created_at: new Date()
                  }
                },
                upsert: true
              }
            });
          }
        }

        if (refOps.length > 0) {
          await LowConfidencePhoneReference.bulkWrite(refOps, { ordered: false, writeConcern: { w: 1 } });
        }

        scanProgress.processed += batchProcessed;
        scanProgress.withPhonesScanned += batchWithPhones;
        scanProgress.highCount += batchHigh;
        scanProgress.mediumCount += batchMedium;
        scanProgress.lowConfidenceCount += batchLow;
        scanProgress.foreignScriptCount += batchForeignScript;
        scanProgress.invalidPrefixCount += batchInvalidPrefix;
        if (scanProgress.processed > scanProgress.total) {
          scanProgress.total = scanProgress.processed;
        }
        scanProgress.lastId = String(docs[docs.length - 1]._id);
        scanProgress.updatedAt = new Date().toISOString();
        scanProgress.errors = [];
        consecutiveErrors = 0;
        saveState();
      } catch (batchErr) {
        consecutiveErrors++;
        scanProgress.errors = [{
          error: batchErr.message,
          timestamp: new Date().toISOString()
        }];
        saveState();
        if (consecutiveErrors >= 10) {
          scanProgress.isRunning = false;
          saveState();
          break;
        }
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  } catch (err) {
    scanProgress.errors.push({
      error: err.message,
      timestamp: new Date().toISOString()
    });
    scanProgress.isRunning = false;
    saveState();
  }
}

const LowConfidencePhonesService = {
  hasNonUkScript,
  hasForeignCountryPrefix,
  isValidUkPhone,
  hasUk44Prefix,
  extractPhoneStrings,
  evaluateRecordPhoneConfidence,

  getProgress() {
    return scanProgress;
  },

  async startScan({ reset = false } = {}) {
    if (scanProgress.isRunning) {
      return { success: true, message: 'Global phone scan is already running', progress: scanProgress };
    }
    if (reset) {
      await LowConfidencePhoneReference.deleteMany({ processed: false });
      scanProgress = {
        isRunning: true,
        isComplete: false,
        shouldStop: false,
        lastId: null,
        total: 0,
        processed: 0,
        withPhonesScanned: 0,
        highCount: 0,
        mediumCount: 0,
        lowConfidenceCount: 0,
        foreignScriptCount: 0,
        invalidPrefixCount: 0,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        errors: []
      };
    } else {
      scanProgress.isRunning = true;
      scanProgress.isComplete = false;
      scanProgress.shouldStop = false;
    }
    saveState();
    setImmediate(() => runScanLoop());
    return { success: true, message: 'Global database phone scan started', progress: scanProgress };
  },

  async stopScan() {
    scanProgress.shouldStop = true;
    scanProgress.isRunning = false;
    saveState();
    return { success: true, message: 'Global database phone scan paused', progress: scanProgress };
  },

  async getStats() {
    const [
      liveTotalEst,
      pendingLow,
      pendingForeignScript,
      pendingInvalidPrefix,
      totalLow,
      totalForeignScript,
      totalInvalidPrefix,
      keptHigh,
      deletedPhones,
      sampleForeignScript,
      sampleInvalidPrefix
    ] = await Promise.all([
      SocialScrape.estimatedDocumentCount(),
      LowConfidencePhoneReference.countDocuments({ category: 'low_confidence', processed: false }),
      LowConfidencePhoneReference.countDocuments({ category: 'foreign_script', processed: false }),
      LowConfidencePhoneReference.countDocuments({ category: 'invalid_prefix', processed: false }),
      LowConfidencePhoneReference.countDocuments({ category: 'low_confidence' }),
      LowConfidencePhoneReference.countDocuments({ category: 'foreign_script' }),
      LowConfidencePhoneReference.countDocuments({ category: 'invalid_prefix' }),
      LowConfidencePhoneReference.countDocuments({ action_taken: 'kept_high' }),
      LowConfidencePhoneReference.countDocuments({ action_taken: 'deleted_phone' }),
      LowConfidencePhoneReference.find({ category: 'foreign_script', processed: false })
        .sort({ updated_at: -1 })
        .limit(10)
        .select('url phone title meta_description flag_reason')
        .lean(),
      LowConfidencePhoneReference.find({ category: 'invalid_prefix', processed: false })
        .sort({ updated_at: -1 })
        .limit(10)
        .select('url phone title meta_description flag_reason')
        .lean()
    ]);

    if (scanProgress.isComplete) {
      let stateChanged = false;
      if (scanProgress.total !== liveTotalEst || scanProgress.processed !== liveTotalEst) {
        scanProgress.total = liveTotalEst;
        scanProgress.processed = liveTotalEst;
        stateChanged = true;
      }
      if (
        scanProgress.lowConfidenceCount !== totalLow ||
        scanProgress.foreignScriptCount !== totalForeignScript ||
        scanProgress.invalidPrefixCount !== totalInvalidPrefix
      ) {
        scanProgress.lowConfidenceCount = totalLow;
        scanProgress.foreignScriptCount = totalForeignScript;
        scanProgress.invalidPrefixCount = totalInvalidPrefix;
        stateChanged = true;
      }
      const exactPhonesScanned =
        (scanProgress.highCount || 0) +
        (scanProgress.mediumCount || 0) +
        (scanProgress.lowConfidenceCount || 0) +
        (scanProgress.foreignScriptCount || 0) +
        (scanProgress.invalidPrefixCount || 0);
      if (scanProgress.withPhonesScanned !== exactPhonesScanned) {
        scanProgress.withPhonesScanned = exactPhonesScanned;
        stateChanged = true;
      }
      if (stateChanged) {
        saveState();
      }
    }

    return {
      pendingLow,
      pendingForeignScript,
      pendingInvalidPrefix,
      totalPendingDeletionApproval: pendingForeignScript + pendingInvalidPrefix,
      keptHigh,
      deletedPhones,
      sampleForeignScript,
      sampleInvalidPrefix,
      progress: scanProgress
    };
  },

  async getPaginatedReferences({ page = 1, limit = 1, category = 'low_confidence', processed = false, search = '' }) {
    const filter = {};
    if (category && category !== 'all') filter.category = category;
    if (processed !== undefined && processed !== null && processed !== 'all') {
      filter.processed = processed === true || processed === 'true';
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      filter.$or = [
        { url: { $regex: q, $options: 'i' } },
        { phone: { $regex: q, $options: 'i' } },
        { title: { $regex: q, $options: 'i' } }
      ];
    }

    const skip = (page - 1) * limit;
    const [references, total] = await Promise.all([
      LowConfidencePhoneReference.find(filter)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      LowConfidencePhoneReference.countDocuments(filter)
    ]);

    return {
      references,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / limit) || 1
      }
    };
  },

  async bulkProcessReferences({ recordIds, action }) {
    const records = await LowConfidencePhoneReference.find({ _id: { $in: recordIds } }).lean();
    if (!records.length) {
      return { success: true, updated: 0, message: 'No matching records found' };
    }

    const urls = records.map(r => r.url);
    if (action === 'keep') {
      await SocialScrape.updateMany(
        { url: { $in: urls } },
        { $set: { confidence_score: 'HIGH' } }
      );
      await LowConfidencePhoneReference.updateMany(
        { _id: { $in: recordIds } },
        { $set: { processed: true, action_taken: 'kept_high', updated_at: new Date() } }
      );
      return {
        success: true,
        updated: records.length,
        message: `Approved ${records.length} record(s) as HIGH confidence.`
      };
    } else if (action === 'delete') {
      await SocialScrape.updateMany(
        { url: { $in: urls } },
        { $set: { phone: [] } }
      );
      await LowConfidencePhoneReference.updateMany(
        { _id: { $in: recordIds } },
        { $set: { processed: true, action_taken: 'deleted_phone', updated_at: new Date() } }
      );
      return {
        success: true,
        updated: records.length,
        message: `Deleted phone numbers from ${records.length} record(s).`
      };
    }
    throw new Error('Invalid action. Must be keep or delete.');
  },

  async approveFlaggedDeletion({ category }) {
    const filter = { processed: false };
    if (category === 'foreign_script' || category === 'invalid_prefix') {
      filter.category = category;
    } else if (category === 'all_flagged') {
      filter.category = { $in: ['foreign_script', 'invalid_prefix'] };
    } else {
      throw new Error('Invalid deletion category');
    }

    let totalDeleted = 0;
    const BATCH = 2000;
    while (true) {
      const batch = await LowConfidencePhoneReference.find(filter).limit(BATCH).select('_id url').lean();
      if (!batch.length) break;

      const urls = batch.map(b => b.url);
      const ids = batch.map(b => b._id);

      await SocialScrape.updateMany(
        { url: { $in: urls } },
        { $set: { phone: [] } }
      );
      await LowConfidencePhoneReference.updateMany(
        { _id: { $in: ids } },
        { $set: { processed: true, action_taken: 'deleted_phone', updated_at: new Date() } }
      );
      totalDeleted += batch.length;
    }

    return {
      success: true,
      deletedCount: totalDeleted,
      message: `Approved and deleted phone numbers from ${totalDeleted} flagged domain(s) in SocialScrape.`
    };
  },

  async exportLowConfidenceCsv({ category = 'low_confidence', processed = false }) {
    const filter = { category };
    if (processed !== 'all') {
      filter.processed = processed === true || processed === 'true';
    }
    const rows = await LowConfidencePhoneReference.find(filter)
      .sort({ created_at: -1 })
      .limit(100000)
      .lean();

    const esc = (v) => {
      const s = String(v || '').replace(/"/g, '""');
      return `"${s}"`;
    };

    const lines = ['url,phones,category,flag_reason,title,meta_description,created_at'];
    for (const r of rows) {
      lines.push([
        esc(r.url),
        esc((r.phone || []).join('; ')),
        esc(r.category),
        esc(r.flag_reason),
        esc(r.title),
        esc(r.meta_description),
        esc(r.created_at ? new Date(r.created_at).toISOString() : '')
      ].join(','));
    }
    return lines.join('\n');
  },

  // ============================================================================
  // OpenAI Text-Only Low Confidence Phones Pipeline (gpt-6-luna)
  // ============================================================================

  getDefaultOpenAiPrompt() {
    return (
      'Analyze the provided business details or URL to determine its geographic and operational origin.\n' +
      'Provide a strict confidence rating between 0 and 10 on whether this is a legitimate UK-based website or UK-registered business, where:\n' +
      '* 10 means 100% confidence it is an active, verified UK site/business.\n' +
      '* 0 means 100% confidence it has no operational or legal presence in the UK.\n' +
      'Output strictly valid JSON: { "results": [ { "url": string, "score": integer } ] }\n' +
      'Do not include markdown, explanations, or extra fields.'
    );
  },

  /** Parse numeric 0-10 score (including string-formatted ints like "8" or "8/10") and map to tier. */
  parseAiScoreAndTier(item) {
    if (!item || typeof item !== 'object') return null;
    const raw = item.score ?? item.uk_score ?? item.ai_score ?? item.rating;
    if (raw === null || raw === undefined || raw === '') return null;
    let num = typeof raw === 'number' ? raw : parseInt(String(raw).trim().split('/')[0], 10);
    if (!Number.isFinite(num) || Number.isNaN(num)) return null;
    num = Math.round(num);
    if (num < 0 || num > 10) return null;
    const tier = num >= 8 ? 'high' : num >= 4 ? 'medium' : 'low';
    return { score: num, tier };
  },

  cleanRecordForOpenAi(r) {
    const item = { url: r.url };
    const phonesStr = Array.isArray(r.phone) ? r.phone.join('; ') : String(r.phones || r.phone || '').trim();
    if (phonesStr) item.phones = phonesStr;
    if (r.html_lang && r.html_lang !== 'unspecified') item.html_lang = r.html_lang;
    if (r.currency) item.currency = r.currency;
    if (r.postcode) item.postcode = r.postcode;
    if (r.title) item.title = String(r.title).slice(0, 180);
    const desc = r.meta_description || r.meta_desc || '';
    if (desc) item.meta_desc = String(desc).slice(0, 250);
    return item;
  },

  loadOpenAiUsageState() {
    const usageFile = '/home/dev/logs/low_phones_openai_usage.json';
    try {
      if (fs.existsSync(usageFile)) {
        return JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      }
    } catch {}
    return {
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalCostUsd: 0,
      batchesRun: 0,
      lastRunAt: null,
      customPrompt: null
    };
  },

  saveOpenAiUsageState(state) {
    const usageFile = '/home/dev/logs/low_phones_openai_usage.json';
    try {
      const dir = path.dirname(usageFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(usageFile, JSON.stringify(state, null, 2), 'utf8');
    } catch {}
  },

  getActiveOpenAiPrompt(overridePrompt) {
    const defaultPrompt = this.getDefaultOpenAiPrompt();
    if (overridePrompt && String(overridePrompt).trim()) {
      return String(overridePrompt).trim();
    }
    const state = this.loadOpenAiUsageState();
    if (state.customPrompt && String(state.customPrompt).trim()) {
      return String(state.customPrompt).trim();
    }
    return defaultPrompt;
  },

  async saveOpenAiPrompt({ systemPrompt, resetToDefault = false }) {
    const state = this.loadOpenAiUsageState();
    const defaultPrompt = this.getDefaultOpenAiPrompt();
    if (resetToDefault || !systemPrompt || String(systemPrompt).trim() === defaultPrompt) {
      state.customPrompt = null;
    } else {
      state.customPrompt = String(systemPrompt).trim();
    }
    this.saveOpenAiUsageState(state);
    return {
      success: true,
      systemPrompt: state.customPrompt || defaultPrompt,
      defaultSystemPrompt: defaultPrompt,
      isCustomPrompt: Boolean(state.customPrompt),
      message: resetToDefault ? 'Restored default system prompt.' : 'Saved custom system prompt.'
    };
  },

  async getOpenAiStats() {
    const unprocessedFilter = {
      category: 'low_confidence',
      processed: false,
      ai_status: 'unprocessed'
    };

    const [
      unprocessedCount,
      aiHighCount,
      aiMediumCount,
      aiLowCount,
      retryBadCount,
      totalAiCompleted
    ] = await Promise.all([
      LowConfidencePhoneReference.countDocuments(unprocessedFilter),
      LowConfidencePhoneReference.countDocuments({
        category: 'low_confidence',
        processed: false,
        ai_status: 'completed',
        ai_tier: 'high'
      }),
      LowConfidencePhoneReference.countDocuments({
        category: 'low_confidence',
        processed: false,
        ai_status: 'completed',
        ai_tier: 'medium'
      }),
      LowConfidencePhoneReference.countDocuments({
        category: 'low_confidence',
        processed: false,
        ai_status: 'completed',
        ai_tier: 'low'
      }),
      LowConfidencePhoneReference.countDocuments({
        category: 'low_confidence',
        ai_status: 'retry_bad'
      }),
      LowConfidencePhoneReference.countDocuments({
        category: 'low_confidence',
        ai_status: 'completed'
      })
    ]);

    const usage = this.loadOpenAiUsageState();
    const defaultSystemPrompt = this.getDefaultOpenAiPrompt();
    const systemPrompt = usage.customPrompt && String(usage.customPrompt).trim()
      ? String(usage.customPrompt).trim()
      : defaultSystemPrompt;

    return {
      unprocessedCount,
      aiHighCount,
      aiMediumCount,
      aiLowCount,
      retryBadCount,
      totalAiCompleted,
      usage,
      systemPrompt,
      defaultSystemPrompt,
      isCustomPrompt: Boolean(usage.customPrompt && String(usage.customPrompt).trim())
    };
  },

  async resetOpenAiResults({ resetPrompt = false } = {}) {
    const now = new Date();
    const res = await LowConfidencePhoneReference.updateMany(
      {
        category: 'low_confidence',
        $or: [
          { ai_status: { $in: ['completed', 'retry_bad'] } },
          { ai_score: { $ne: null } },
          { ai_checked_at: { $ne: null } }
        ]
      },
      {
        $set: {
          ai_status: 'unprocessed',
          ai_is_uk_site: null,
          ai_score: null,
          ai_tier: null,
          ai_confidence_reason: '',
          ai_checked_at: null,
          processed: false,
          action_taken: 'pending',
          updated_at: now
        }
      }
    );

    const state = this.loadOpenAiUsageState();
    state.totalPromptTokens = 0;
    state.totalCompletionTokens = 0;
    state.totalCostUsd = 0;
    state.batchesRun = 0;
    state.lastRunAt = null;
    state.syncedBatches = [];
    if (resetPrompt) {
      state.customPrompt = null;
    }
    this.saveOpenAiUsageState(state);

    return {
      success: true,
      resetCount: res.modifiedCount || 0,
      message: `Cleared ${res.modifiedCount || 0} AI test result(s) back to Pending Queue.`
    };
  },

  async importOpenAiCsv({ rows }) {
    const ops = [];
    for (const r of rows) {
      const url = String(r.url || r.domain || '').trim();
      if (!url) continue;

      const rawPhone = String(r.phones || r.phone || '').trim();
      const phoneArr = rawPhone
        ? rawPhone.split(/[;,]/).map((p) => p.trim()).filter(Boolean)
        : [];
      const htmlLang = String(r.html_lang || '').trim();
      const currency = String(r.currency || '').trim();
      const title = String(r.title || '').trim();
      const metaDesc = String(r.meta_desc || r.meta_description || '').trim();

      ops.push({
        updateOne: {
          filter: { url, category: 'low_confidence' },
          update: {
            $set: {
              ...(phoneArr.length ? { phone: phoneArr } : {}),
              ...(htmlLang ? { html_lang: htmlLang } : {}),
              ...(currency ? { currency } : {}),
              ...(title ? { title } : {}),
              ...(metaDesc ? { meta_description: metaDesc } : {}),
              updated_at: new Date()
            },
            $setOnInsert: {
              flag_reason: 'Imported from MASTER_low_confidence_phones CSV',
              processed: false,
              action_taken: 'pending',
              ai_status: 'unprocessed',
              csv_source: 'master_low_confidence_csv',
              created_at: new Date()
            }
          },
          upsert: true
        }
      });
    }

    if (!ops.length) {
      return { success: true, upserted: 0, modified: 0 };
    }

    const res = await LowConfidencePhoneReference.bulkWrite(ops, { ordered: false });
    return {
      success: true,
      upserted: res.upsertedCount || 0,
      modified: res.modifiedCount || 0,
      matched: res.matchedCount || 0
    };
  },

  async importOpenAiResults({ results, usage }) {
    if (!Array.isArray(results) || !results.length) {
      return { success: true, updatedCount: 0, highCount: 0, mediumCount: 0, lowCount: 0, retryCount: 0 };
    }

    const now = new Date();
    const ops = [];
    let highCount = 0;
    let mediumCount = 0;
    let lowCount = 0;
    let retryCount = 0;

    for (const item of results) {
      const url = String(item.url || item.domain || '').trim();
      if (!url) continue;

      const parsed = this.parseAiScoreAndTier(item);
      if (parsed) {
        if (parsed.tier === 'high') highCount++;
        else if (parsed.tier === 'medium') mediumCount++;
        else lowCount++;

        ops.push({
          updateOne: {
            filter: { url, category: 'low_confidence' },
            update: {
              $set: {
                ai_status: 'completed',
                ai_score: parsed.score,
                ai_tier: parsed.tier,
                ai_is_uk_site: parsed.tier === 'high' ? true : parsed.tier === 'low' ? false : null,
                ai_confidence_reason: '',
                ai_checked_at: now,
                updated_at: now
              }
            }
          }
        });
      } else {
        retryCount++;
        ops.push({
          updateOne: {
            filter: { url, category: 'low_confidence' },
            update: {
              $set: {
                ai_status: 'retry_bad',
                ai_score: null,
                ai_tier: null,
                ai_confidence_reason: 'Missing or invalid 0-10 score',
                ai_checked_at: now,
                updated_at: now
              }
            }
          }
        });
      }
    }

    if (ops.length > 0) {
      await LowConfidencePhoneReference.bulkWrite(ops, { ordered: false });
    }

    let addedCostUsd = 0;
    let addedTokens = 0;
    let usageAlreadyRecorded = false;
    if (usage && (Number(usage.promptTokens) > 0 || Number(usage.completionTokens) > 0)) {
      const pTok = Math.max(0, Number(usage.promptTokens) || 0);
      const cTok = Math.max(0, Number(usage.completionTokens) || 0);
      const batchKey = usage.batchKey ? String(usage.batchKey) : '';
      const usageState = this.loadOpenAiUsageState();
      const syncedBatches = Array.isArray(usageState.syncedBatches) ? usageState.syncedBatches : [];

      if (batchKey && syncedBatches.includes(batchKey)) {
        usageAlreadyRecorded = true;
      } else {
        const discount = usage.isBatchApi === false ? 1 : 0.5;
        addedCostUsd = Number((((pTok / 1_000_000) * 0.15 + (cTok / 1_000_000) * 0.60) * discount).toFixed(6));
        addedTokens = pTok + cTok;
        usageState.totalPromptTokens = (usageState.totalPromptTokens || 0) + pTok;
        usageState.totalCompletionTokens = (usageState.totalCompletionTokens || 0) + cTok;
        usageState.totalCostUsd = Number(((usageState.totalCostUsd || 0) + addedCostUsd).toFixed(6));
        usageState.batchesRun = (usageState.batchesRun || 0) + 1;
        usageState.lastRunAt = now.toISOString();
        if (batchKey) {
          usageState.syncedBatches = [...syncedBatches.slice(-199), batchKey];
        }
        this.saveOpenAiUsageState(usageState);
      }
    }

    return {
      success: true,
      updatedCount: ops.length,
      highCount,
      mediumCount,
      lowCount,
      retryCount,
      addedTokens,
      addedCostUsd,
      usageAlreadyRecorded,
      message: `Synced ${ops.length} AI result(s): ${highCount} High (8-10), ${mediumCount} Medium (4-7), ${lowCount} Low (0-3), ${retryCount} Retry.`
    };
  },

  async previewOpenAiBatch({ batchSize = 100, customPrompt = '' }) {
    const unprocessedFilter = {
      category: 'low_confidence',
      processed: false,
      ai_status: 'unprocessed'
    };

    const records = await LowConfidencePhoneReference.find(unprocessedFilter)
      .sort({ created_at: 1 })
      .limit(batchSize)
      .lean();

    const activePrompt = this.getActiveOpenAiPrompt(customPrompt);
    const promptTokenPerCall = Math.ceil(activePrompt.length / 3.8);
    const cleanedItems = records.map((r) => this.cleanRecordForOpenAi(r));
    const jsonString = JSON.stringify(cleanedItems);
    const estInputTokens = Math.ceil(jsonString.length / 3.8) + Math.ceil(cleanedItems.length / 25) * promptTokenPerCall;
    // Ultra-minimal {"url":"...","score":8} averages ~11 output tokens per URL
    const estOutputTokens = cleanedItems.length * 11;

    const liveCostUsd = (estInputTokens / 1_000_000) * 0.15 + (estOutputTokens / 1_000_000) * 0.60;
    const batchApiCostUsd = liveCostUsd * 0.5;

    return {
      count: cleanedItems.length,
      sampleCleaned: cleanedItems.slice(0, 15),
      activePrompt,
      estInputTokens,
      estOutputTokens,
      estTotalTokens: estInputTokens + estOutputTokens,
      liveCostUsd: Number(liveCostUsd.toFixed(6)),
      batchApiCostUsd: Number(batchApiCostUsd.toFixed(6))
    };
  },

  async callOpenAiChatMini(batchItems, customPrompt = '') {
    const https = require('https');
    let apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      try {
        const envPath = path.join(__dirname, '../.env');
        if (fs.existsSync(envPath)) {
          const envContent = fs.readFileSync(envPath, 'utf8');
          const match = envContent.match(/^OPENAI_API_KEY=(.+)$/m);
          if (match) {
            apiKey = match[1].trim();
            process.env.OPENAI_API_KEY = apiKey;
          }
        }
      } catch {}
    }
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured in the server environment.');
    }

    let systemPrompt = this.getActiveOpenAiPrompt(customPrompt);
    if (!/json/i.test(systemPrompt)) {
      systemPrompt += '\nOutput strictly valid JSON: { "results": [ { "url": string, "score": integer } ] }';
    }

    const modelName = 'gpt-6-luna';
    const isReasoningModel = /gpt-6|o1|o3/i.test(modelName);
    const payloadObj = {
      model: modelName,
      max_completion_tokens: Math.min(4000, Math.max(1200, batchItems.length * 100)),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(batchItems) }
      ]
    };
    if (!isReasoningModel) {
      payloadObj.temperature = 0;
    }
    const payload = JSON.stringify(payloadObj);

    return new Promise((resolve, reject) => {
      const req = https.request(
        'https://api.openai.com/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: `Bearer ${apiKey}`
          },
          timeout: 60000
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              if (res.statusCode !== 200) {
                return reject(new Error(parsed?.error?.message || `OpenAI HTTP ${res.statusCode}`));
              }
              const content = JSON.parse(parsed.choices[0].message.content);
              const results = Array.isArray(content)
                ? content
                : Array.isArray(content.results)
                  ? content.results
                  : [];
              resolve({
                usage: parsed.usage || {},
                results
              });
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('OpenAI request timeout'));
      });
      req.write(Buffer.from(payload, 'utf8'));
      req.end();
    });
  },

  async processOpenAiBatch({ batchSize = 100, customPrompt = '' }) {
    const unprocessedFilter = {
      category: 'low_confidence',
      processed: false,
      ai_status: 'unprocessed'
    };

    const records = await LowConfidencePhoneReference.find(unprocessedFilter)
      .sort({ created_at: 1 })
      .limit(batchSize)
      .lean();

    if (!records.length) {
      return {
        success: true,
        processedCount: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        retryBadCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        message: 'No unprocessed records remaining in the Low Confidence queue.'
      };
    }

    const CHUNK_SIZE = 25;
    let promptTokens = 0;
    let completionTokens = 0;
    let highCount = 0;
    let mediumCount = 0;
    let lowCount = 0;
    let retryBadCount = 0;
    const bulkOps = [];
    const now = new Date();

    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const slice = records.slice(i, i + CHUNK_SIZE);
      const cleanedSlice = slice.map((r) => this.cleanRecordForOpenAi(r));

      try {
        const { usage, results } = await this.callOpenAiChatMini(cleanedSlice, customPrompt);
        promptTokens += usage.prompt_tokens || 0;
        completionTokens += usage.completion_tokens || 0;

        const mapByUrl = new Map();
        for (const item of results) {
          if (item && item.url) {
            mapByUrl.set(String(item.url).trim().toLowerCase(), item);
          }
        }

        for (const rec of slice) {
          const key = String(rec.url || '').trim().toLowerCase();
          const verdict = mapByUrl.get(key);
          const parsed = this.parseAiScoreAndTier(verdict);

          if (parsed) {
            if (parsed.tier === 'high') highCount++;
            else if (parsed.tier === 'medium') mediumCount++;
            else lowCount++;

            bulkOps.push({
              updateOne: {
                filter: { _id: rec._id },
                update: {
                  $set: {
                    ai_status: 'completed',
                    ai_score: parsed.score,
                    ai_tier: parsed.tier,
                    ai_is_uk_site: parsed.tier === 'high' ? true : parsed.tier === 'low' ? false : null,
                    ai_confidence_reason: '',
                    ai_checked_at: now,
                    updated_at: now
                  }
                }
              }
            });
          } else {
            retryBadCount++;
            bulkOps.push({
              updateOne: {
                filter: { _id: rec._id },
                update: {
                  $set: {
                    ai_status: 'retry_bad',
                    ai_score: null,
                    ai_tier: null,
                    ai_confidence_reason: 'Missing or invalid 0-10 score from model',
                    ai_checked_at: now,
                    updated_at: now
                  }
                }
              }
            });
          }
        }
      } catch (err) {
        for (const rec of slice) {
          retryBadCount++;
          bulkOps.push({
            updateOne: {
              filter: { _id: rec._id },
              update: {
                $set: {
                  ai_status: 'retry_bad',
                  ai_score: null,
                  ai_tier: null,
                  ai_confidence_reason: `API Error: ${err.message}`,
                  ai_checked_at: now,
                  updated_at: now
                }
              }
            }
          });
        }
      }
    }

    if (bulkOps.length > 0) {
      await LowConfidencePhoneReference.bulkWrite(bulkOps, { ordered: false });
    }

    const costUsd = (promptTokens / 1_000_000) * 0.15 + (completionTokens / 1_000_000) * 0.60;
    const usageState = this.loadOpenAiUsageState();
    usageState.totalPromptTokens = (usageState.totalPromptTokens || 0) + promptTokens;
    usageState.totalCompletionTokens = (usageState.totalCompletionTokens || 0) + completionTokens;
    usageState.totalCostUsd = Number(((usageState.totalCostUsd || 0) + costUsd).toFixed(6));
    usageState.batchesRun = (usageState.batchesRun || 0) + 1;
    usageState.lastRunAt = now.toISOString();
    this.saveOpenAiUsageState(usageState);

    return {
      success: true,
      processedCount: records.length,
      highCount,
      mediumCount,
      lowCount,
      retryBadCount,
      promptTokens,
      completionTokens,
      costUsd: Number(costUsd.toFixed(6)),
      message: `Processed ${records.length} records: ${highCount} High (8-10), ${mediumCount} Medium (4-7), ${lowCount} Low (0-3), ${retryBadCount} Retry ($${costUsd.toFixed(5)} USD).`
    };
  },

  buildOpenAiFilterQuery(filter, { includeProcessed = false } = {}) {
    const query = { category: 'low_confidence' };
    if (filter === 'ai_high' || filter === 'uk_true') {
      if (!includeProcessed) query.processed = false;
      query.ai_status = 'completed';
      query.ai_tier = 'high';
    } else if (filter === 'ai_medium') {
      if (!includeProcessed) query.processed = false;
      query.ai_status = 'completed';
      query.ai_tier = 'medium';
    } else if (filter === 'ai_low' || filter === 'uk_false') {
      if (!includeProcessed) query.processed = false;
      query.ai_status = 'completed';
      query.ai_tier = 'low';
    } else if (filter === 'retry_bad') {
      query.ai_status = 'retry_bad';
    } else if (filter === 'unprocessed') {
      query.processed = false;
      query.ai_status = 'unprocessed';
    } else {
      query.ai_status = { $in: ['completed', 'retry_bad'] };
    }
    return query;
  },

  async getOpenAiResults({ page = 1, limit = 50, filter = 'all_checked', search = '' }) {
    const query = this.buildOpenAiFilterQuery(filter);

    if (search && String(search).trim()) {
      const q = String(search).trim();
      const searchOr = [
        { url: { $regex: q, $options: 'i' } },
        { phone: { $regex: q, $options: 'i' } },
        { title: { $regex: q, $options: 'i' } }
      ];
      if (/^\d{1,2}$/.test(q) && Number(q) >= 0 && Number(q) <= 10) {
        searchOr.push({ ai_score: Number(q) });
      }
      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchOr }];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    const skip = (page - 1) * limit;
    const [records, total] = await Promise.all([
      LowConfidencePhoneReference.find(query)
        .sort({ ai_checked_at: -1, created_at: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      LowConfidencePhoneReference.countDocuments(query)
    ]);

    return {
      records,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        pages: Math.ceil(total / limit) || 1
      }
    };
  },

  async applyOpenAiVerdicts({ action, recordIds }) {
    const now = new Date();
    const hasRecordIds = Array.isArray(recordIds) && recordIds.length > 0;

    // 1) Staged Move between AI High / Medium / Low (manual gray-area triage, does NOT touch SocialScrape)
    const moveTierMap = {
      move_to_high: 'high',
      move_to_medium: 'medium',
      move_to_low: 'low'
    };
    if (moveTierMap[action]) {
      if (!hasRecordIds) {
        throw new Error('recordIds array is required to move records between AI tiers.');
      }
      const targetTier = moveTierMap[action];
      const res = await LowConfidencePhoneReference.updateMany(
        { _id: { $in: recordIds }, category: 'low_confidence' },
        {
          $set: {
            ai_status: 'completed',
            ai_tier: targetTier,
            ai_is_uk_site: targetTier === 'high' ? true : targetTier === 'low' ? false : null,
            processed: false,
            action_taken: 'pending',
            updated_at: now
          }
        }
      );
      return {
        success: true,
        updatedCount: res.modifiedCount || 0,
        message: `Moved ${res.modifiedCount || 0} record(s) to AI ${targetTier.charAt(0).toUpperCase() + targetTier.slice(1)}.`
      };
    }

    // 2) Approve staged AI High / Medium records into SocialScrape (confidence_score: 'HIGH')
    const approveTierMap = {
      approve_high: 'high',
      approve_all_uk: 'high',
      approve_medium: 'medium'
    };
    if (approveTierMap[action]) {
      const targetTier = approveTierMap[action];
      const filter = {
        category: 'low_confidence',
        processed: false,
        ai_status: 'completed',
        ai_tier: targetTier
      };
      if (hasRecordIds) filter._id = { $in: recordIds };

      let count = 0;
      const BATCH = 2000;
      while (true) {
        const batch = await LowConfidencePhoneReference.find(filter).limit(BATCH).select('_id url').lean();
        if (!batch.length) break;
        const urls = batch.map((b) => b.url);
        const ids = batch.map((b) => b._id);

        await SocialScrape.updateMany({ url: { $in: urls } }, { $set: { confidence_score: 'HIGH' } });
        await LowConfidencePhoneReference.updateMany(
          { _id: { $in: ids } },
          { $set: { processed: true, action_taken: 'kept_high', updated_at: now } }
        );
        count += batch.length;
      }

      return {
        success: true,
        updatedCount: count,
        message: `Approved ${count} AI ${targetTier.toUpperCase()} record(s) as HIGH confidence in SocialScrape.`
      };
    }

    // 3) Delete phones from staged AI Low (0-3) records in SocialScrape
    if (action === 'delete_low_phones' || action === 'delete_all_non_uk') {
      const filter = {
        category: 'low_confidence',
        processed: false,
        ai_status: 'completed',
        ai_tier: 'low'
      };
      if (hasRecordIds) filter._id = { $in: recordIds };

      let count = 0;
      const BATCH = 2000;
      while (true) {
        const batch = await LowConfidencePhoneReference.find(filter).limit(BATCH).select('_id url').lean();
        if (!batch.length) break;
        const urls = batch.map((b) => b.url);
        const ids = batch.map((b) => b._id);

        await SocialScrape.updateMany({ url: { $in: urls } }, { $set: { phone: [] } });
        await LowConfidencePhoneReference.updateMany(
          { _id: { $in: ids } },
          { $set: { processed: true, action_taken: 'deleted_phone', updated_at: now } }
        );
        count += batch.length;
      }

      return {
        success: true,
        updatedCount: count,
        message: `Deleted phone numbers from ${count} AI Low (0-3) record(s) in SocialScrape.`
      };
    }

    if (action === 'requeue_retry_bad') {
      const filter = { category: 'low_confidence', ai_status: 'retry_bad' };
      if (hasRecordIds) filter._id = { $in: recordIds };
      const res = await LowConfidencePhoneReference.updateMany(
        filter,
        {
          $set: {
            ai_status: 'unprocessed',
            ai_is_uk_site: null,
            ai_score: null,
            ai_tier: null,
            ai_confidence_reason: '',
            ai_checked_at: null,
            processed: false,
            updated_at: now
          }
        }
      );
      return {
        success: true,
        updatedCount: res.modifiedCount || 0,
        message: `Re-queued ${res.modifiedCount || 0} record(s) from Retry/Bad list back to pending OpenAI queue.`
      };
    }

    if (action === 'delete_retry_bad') {
      const filter = { category: 'low_confidence', ai_status: 'retry_bad' };
      if (hasRecordIds) filter._id = { $in: recordIds };
      const batch = await LowConfidencePhoneReference.find(filter).select('_id url').lean();
      if (batch.length) {
        const urls = batch.map((b) => b.url);
        const ids = batch.map((b) => b._id);
        await SocialScrape.updateMany({ url: { $in: urls } }, { $set: { phone: [] } });
        await LowConfidencePhoneReference.deleteMany({ _id: { $in: ids } });
      }
      return {
        success: true,
        updatedCount: batch.length,
        message: `Deleted ${batch.length} Retry/Bad record(s) and cleared their phones.`
      };
    }

    throw new Error('Unsupported action');
  },

  async exportOpenAiData({ filter = 'all_checked', format = 'csv', limit = 50000 }) {
    const query = this.buildOpenAiFilterQuery(filter, { includeProcessed: true });

    const sort = filter === 'unprocessed' ? { created_at: 1 } : { ai_checked_at: -1, created_at: 1 };
    const rows = await LowConfidencePhoneReference.find(query)
      .sort(sort)
      .limit(limit)
      .lean();

    if (format === 'jsonl') {
      // Export OpenAI Batch API (-50% overnight) .jsonl format (grouped 25 URLs per request for extra token savings)
      const CHUNK = 25;
      const jsonlLines = [];
      let systemPrompt = this.getActiveOpenAiPrompt();
      if (!/json/i.test(systemPrompt)) {
        systemPrompt += '\nOutput strictly valid JSON: { "results": [ { "url": string, "score": integer } ] }';
      }
      const modelName = 'gpt-6-luna';
      const isReasoningModel = /gpt-6|o1|o3/i.test(modelName);
      for (let i = 0; i < rows.length; i += CHUNK) {
        const slice = rows.slice(i, i + CHUNK).map((r) => this.cleanRecordForOpenAi(r));
        const bodyObj = {
          model: modelName,
          max_completion_tokens: Math.min(4000, Math.max(1200, slice.length * 100)),
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: systemPrompt
            },
            {
              role: 'user',
              content: JSON.stringify(slice)
            }
          ]
        };
        if (!isReasoningModel) {
          bodyObj.temperature = 0;
        }
        const reqObj = {
          custom_id: `batch_low_phones_${i / CHUNK + 1}`,
          method: 'POST',
          url: '/v1/chat/completions',
          body: bodyObj
        };
        jsonlLines.push(JSON.stringify(reqObj));
      }
      return {
        content: jsonlLines.join('\n'),
        filename: `openai_batch_low_phones_${rows.length}.jsonl`,
        contentType: 'application/jsonl; charset=utf-8'
      };
    }

    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvLines = ['url,phones,ai_score,ai_tier,ai_status,html_lang,currency,title,meta_desc,checked_at'];
    for (const r of rows) {
      csvLines.push(
        [
          esc(r.url),
          esc((r.phone || []).join('; ')),
          esc(r.ai_score ?? ''),
          esc(r.ai_tier || ''),
          esc(r.ai_status || 'unprocessed'),
          esc(r.html_lang || ''),
          esc(r.currency || ''),
          esc(r.title || ''),
          esc(r.meta_description || ''),
          esc(r.ai_checked_at ? new Date(r.ai_checked_at).toISOString() : '')
        ].join(',')
      );
    }

    return {
      content: csvLines.join('\n'),
      filename: `low_phones_openai_${filter}.csv`,
      contentType: 'text/csv; charset=utf-8'
    };
  }
};

setTimeout(() => {
  LowConfidencePhonesService.getStats().catch(() => {});
}, 3000);

module.exports = {
  LowConfidencePhonesService,
  hasNonUkScript,
  hasForeignCountryPrefix,
  isValidUkPhone,
  hasUk44Prefix,
  evaluateRecordPhoneConfidence
};
