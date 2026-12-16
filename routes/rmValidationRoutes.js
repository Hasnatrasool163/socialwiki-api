/**
 * rmValidationRoutes.js
 * BASE: /api/rm
 *
 * Implements Phase 3: Address Validation & Business Find routes.
 * Guarded with JWT verification and bot protection.
 */

const express = require('express');
const { verifyToken } = require('../middlewares/authmiddleware');
const botProtect = require('../middlewares/botProtect');
const suggestLimiter = require('../middlewares/suggestLimiter');
const searchSessionLimiter = require('../middlewares/searchSessionLimiter');
const {
    getPostcodes,
    getStreets,
    validateAddress,
    locateAddress,
    insideLookup,
    findBusiness,
    getAreas,
    nominatimSearch,
    nominatimReverse,
    checkVatNumber
} = require('../controllers/rmValidationController');

const router = express.Router();

const guard = [verifyToken, botProtect];

// Residential validation flow: Validate Post Code & Street Name
router.get('/postcodes',     ...guard, suggestLimiter, getPostcodes);
router.get('/streets',       ...guard, getStreets);
router.post('/validate',     ...guard, searchSessionLimiter, validateAddress);
router.post('/locate',       ...guard, locateAddress);
router.post('/inside-lookup', ...guard, insideLookup);

// Business find flow: Find a business address (tier-restricted via searchSessionLimiter)
router.get('/business',  ...guard, searchSessionLimiter, findBusiness);
router.get('/areas',     ...guard, suggestLimiter, getAreas);

// Self-hosted UK Nominatim direct search & reverse lookup
router.get('/nominatim-search',  ...guard, nominatimSearch);
router.get('/nominatim-reverse', ...guard, nominatimReverse);

// HMRC UK VAT number verification v2.0
router.post('/vat-check', ...guard, checkVatNumber);
router.get('/vat-check',  ...guard, checkVatNumber);

module.exports = router;
