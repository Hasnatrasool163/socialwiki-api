const mongoose = require('mongoose');

const lowConfidencePhoneRefSchema = new mongoose.Schema({
  url: { type: String, required: true, index: true },
  phone: { type: [String], default: [] },
  title: { type: String, default: '' },
  meta_description: { type: String, default: '' },
  keywords: { type: String, default: '' },
  postcode: { type: String, default: '' },
  company_reg: { type: String, default: '' },
  vat_number: { type: String, default: '' },
  category: {
    type: String,
    enum: ['low_confidence', 'foreign_script', 'invalid_prefix'],
    default: 'low_confidence',
    index: true
  },
  flag_reason: { type: String, default: '' },
  processed: { type: Boolean, default: false, index: true },
  action_taken: {
    type: String,
    enum: ['pending', 'kept_high', 'deleted_phone'],
    default: 'pending',
    index: true
  },
  csv_source: { type: String, default: 'global_db_scan' },
  html_lang: { type: String, default: '' },
  currency: { type: String, default: '' },
  ai_status: {
    type: String,
    enum: ['unprocessed', 'completed', 'retry_bad'],
    default: 'unprocessed',
    index: true
  },
  ai_is_uk_site: { type: Boolean, default: null, index: true },
  ai_score: { type: Number, min: 0, max: 10, default: null, index: true },
  ai_tier: { type: String, enum: ['high', 'medium', 'low', null], default: null, index: true },
  ai_confidence_reason: { type: String, default: '' },
  ai_checked_at: { type: Date, default: null },
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now }
});

lowConfidencePhoneRefSchema.index({ category: 1, processed: 1, created_at: -1 });
lowConfidencePhoneRefSchema.index({ category: 1, ai_status: 1, ai_is_uk_site: 1 });
lowConfidencePhoneRefSchema.index({ category: 1, processed: 1, ai_status: 1, ai_is_uk_site: 1 });
lowConfidencePhoneRefSchema.index({ category: 1, processed: 1, ai_status: 1, ai_tier: 1, ai_checked_at: -1 });
lowConfidencePhoneRefSchema.index({ category: 1, processed: 1, ai_status: 1, created_at: 1 });

module.exports = mongoose.model('LowConfidencePhoneReference', lowConfidencePhoneRefSchema);
