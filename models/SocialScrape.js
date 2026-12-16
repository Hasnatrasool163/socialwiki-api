// models/SocialScrape.js
const mongoose = require('mongoose');

const socialScrapeSchema = new mongoose.Schema({
  url: { type: String, required: true }, // Remove unique constraint
  date: { type: Date, required: true },
  title: String,
  twitter: String,
  postcode: String,
  email: String,
  phone: [{
    number: { type: String, required: true },
    areaName: String
  }],

  facebook: String,
  youtube: String,
  instagram: String,
  linkedin: String,
  pinterest: String,
  statusCode: String,
  redirect_url: String,
  meta_description: String,
  is_blacklisted: { type: Boolean, default: false },
  is_adult_content: { type: Boolean },
  is_mature: { type: Boolean },

}, { timestamps: true, collection: 'socialscrapes', strict: false, autoIndex: false });

// Add compound unique index on URL + date to allow multiple records with same URL but different dates
socialScrapeSchema.index({ url: 1, date: 1 }, { unique: true, background: true });

// Add index on phone.number for fast search
socialScrapeSchema.index({ 'phone.number': 1 }, { background: true });

socialScrapeSchema.index({ is_blacklisted: 1 }, { background: true });

// Sparse B-Tree indexes for exact-match lookups (keeps indexes tiny & fast)
socialScrapeSchema.index({ email: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ postcode: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ twitter: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ facebook: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ instagram: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ linkedin: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ pinterest: 1 }, { background: true, sparse: true });
socialScrapeSchema.index({ youtube: 1 }, { background: true, sparse: true });

// Unified multi-field text search index (for free-text fallback)
socialScrapeSchema.index(
  {
    url: 'text', email: 'text', postcode: 'text',
    twitter: 'text', facebook: 'text', instagram: 'text',
    linkedin: 'text', pinterest: 'text', youtube: 'text'
  },
  { background: true, name: 'idx_social_search_text' }
);

// Add error handling for duplicate key errors
socialScrapeSchema.post('save', function (error, doc, next) {
  if (error.name === 'MongoError' && error.code === 11000) {
    next(new Error('Duplicate key error'));
  } else {
    next(error);
  }
});

const SocialScrape = mongoose.models.SocialScrape || mongoose.model('SocialScrape', socialScrapeSchema);

module.exports = SocialScrape;