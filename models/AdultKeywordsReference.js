// models/AdultKeywordsReference.js
const mongoose = require('mongoose');

const adultKeywordsReferenceSchema = new mongoose.Schema({
  url: { type: String, required: true },
  title: String,
  meta_description: String,
  keywords: String,
  matched_keywords: [String], // Array of keywords that matched
  match_type: {
    type: String,
    enum: ['exact', 'contains'],
    required: true
  },
  csv_source: String, // Source CSV file name
  processed: { type: Boolean, default: false },
  processed_at: Date,
  action_taken: {
    type: String,
    enum: ['pending', 'marked_adult', 'marked_mature', 'marked_safe', 'deleted_retry', null],
    default: 'pending'
  },
  ai_status: {
    type: String,
    enum: ['unprocessed', 'completed', 'retry_bad'],
    default: 'unprocessed'
  },
  ai_score: { type: Number, min: 0, max: 10, default: null },
  ai_tier: {
    type: String,
    enum: ['safe', 'borderline', 'nsfw', null],
    default: null
  },
  ai_confidence_reason: { type: String, default: '' },
  ai_checked_at: { type: Date, default: null },
  created_at: { type: Date, default: Date.now }
}, { timestamps: true, collection: 'adultkeywordsreferences' });

// Add indexes for better performance
adultKeywordsReferenceSchema.index({ url: 1 }, { background: true });
adultKeywordsReferenceSchema.index({ match_type: 1 }, { background: true });
adultKeywordsReferenceSchema.index({ processed: 1 }, { background: true });
adultKeywordsReferenceSchema.index({ created_at: -1 }, { background: true });
adultKeywordsReferenceSchema.index(
  { processed: 1, ai_status: 1, ai_tier: 1, ai_checked_at: -1 },
  { background: true }
);

const AdultKeywordsReference = mongoose.model('AdultKeywordsReference', adultKeywordsReferenceSchema);

module.exports = AdultKeywordsReference;