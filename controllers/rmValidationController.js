/**
 * rmValidationController.js
 *
 * Implements Phase 3: Address Validation (RM Residential Validation & Business Find)
 * Strictly follows Section 6 rules:
 * - Validation only: Never returns address row lists to customers.
 * - Derived streets via Section 6.2 parser rules.
 * - Negative confirmations are forbidden ("Postcode and street confirmed" on non-match).
 * - Flats/units/suites typed by user.
 * - Business Find: Public business information only (RM premises + Companies House).
 */

const mongoose = require('mongoose');
const { LRUCache } = require('lru-cache');
const PostcodeDistrict = require('../models/PostcodeDistrict');
const NotFoundQueue = require('../models/NotFoundQueue');
const SearchEvent = require('../models/SearchEvent');
const UsageDaily = require('../models/UsageDaily');
const logger = require('../config/logger');
const { getPostcodeCentroid } = require('../services/centroidService');
const { locateAddress, searchNominatim, reverseNominatim } = require('../services/geocoderService');
const hmrcVatService = require('../services/hmrcVatService');
const {
    resolveRequestAddressTier,
    getRmCollection,
    applyNominatimDoorGuard
} = require('../services/rmTierGuard');

// Fixed unit hint labels in priority order (Phase 3 addendum)
const STRUCTURAL_HINT_DEFINITIONS = [
    { label: 'Floor/Level', regex: /\b(?:floor|level|ground\s*floor|[0-9]+(?:st|nd|rd|th)\s*floor|basement)\b/i },
    { label: 'Block',       regex: /\bblock\b/i },
    { label: 'Flat',        regex: /\bflat\b/i },
    { label: 'Apartment',   regex: /\b(?:apartment|apt)\b/i },
    { label: 'Suite',       regex: /\bsuite\b/i },
    { label: 'Unit',        regex: /\bunit\b/i },
    { label: 'Room',        regex: /\broom\b/i },
    { label: 'Studio',      regex: /\bstudio\b/i }
];

function sanitizeInput(str, maxLen = 30) {
    if (!str || typeof str !== 'string') return '';
    return str.replace(/<[^>]*>/g, '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}

function detectUnitHints(rows, streetLower, typedNumber, typedName) {
    const matchedRows = [];
    for (const r of rows) {
        if (!r.address) continue;
        const parsed = parseAddressRow(r.address);
        if (!parsed || !parsed.street || parsed.street.toLowerCase() !== streetLower) continue;

        if (typedNumber) {
            const pNum = (parsed.numberPart || '').toLowerCase();
            const tNum = typedNumber.toLowerCase();
            if (pNum === tNum || pNum.startsWith(tNum)) {
                matchedRows.push(r.address);
                continue;
            }
        }
        if (typedName && parsed.premises && parsed.premises.length > 0) {
            const pStr = parsed.premises.join(' ').toLowerCase();
            if (pStr.includes(typedName.toLowerCase())) {
                matchedRows.push(r.address);
                continue;
            }
        }
    }

    const candidateTexts = matchedRows.length > 0 ? matchedRows : rows.map(r => r.address);
    const joinedText = candidateTexts.join('\n');

    const hints = [];
    for (const item of STRUCTURAL_HINT_DEFINITIONS) {
        if (item.regex.test(joinedText)) {
            hints.push(item.label);
            if (hints.length === 3) break;
        }
    }
    return hints;
}

function detectUnitHintsFromPropPrice(propRows, streetLower, typedNumber, typedName) {
    if (!Array.isArray(propRows) || propRows.length === 0) return [];
    const matchedSaons = [];
    const allSaons = [];

    for (const r of propRows) {
        const saon = (r.saon || '').trim();
        if (!saon) continue;
        allSaons.push(saon);
        const rStreet = (r.street || '').trim().toLowerCase();
        if (streetLower && rStreet && rStreet !== streetLower) continue;

        const paon = (r.paon || '').trim().toLowerCase();
        if (typedNumber && paon && (paon === typedNumber.toLowerCase() || paon.startsWith(typedNumber.toLowerCase()))) {
            matchedSaons.push(saon);
        } else if (typedName && paon && paon.includes(typedName.toLowerCase())) {
            matchedSaons.push(saon);
        }
    }

    const joined = (matchedSaons.length > 0 ? matchedSaons : allSaons).join('\n');
    if (!joined) return [];

    const hints = [];
    for (const item of STRUCTURAL_HINT_DEFINITIONS) {
        if (item.regex.test(joined)) {
            hints.push(item.label);
            if (hints.length === 3) break;
        }
    }
    return hints;
}

// LRU Caches for sub-10ms performance (ALL keys MUST be prefixed with addressTier)
const streetCache = new LRUCache({ max: 5000, ttl: 1000 * 60 * 60 * 24 }); // 24h
const areaCache = new LRUCache({ max: 500, ttl: 1000 * 60 * 60 * 24 });
const probeTracker = new LRUCache({ max: 10000, ttl: 1000 * 60 }); // 1 min per-street probe rate limit
const userValidateTracker = new LRUCache({ max: 10000, ttl: 1000 * 60 }); // 1 min per-user global validation cap
const userNominatimTracker = new LRUCache({ max: 10000, ttl: 1000 * 60 }); // 1 min per-user Nominatim cap
const userInsideLookupTracker = new LRUCache({ max: 10000, ttl: 1000 * 60 }); // 1 min per-user inside-level lookup cap

// Stop words for business search
const BUSINESS_STOP_WORDS = new Set([
    'ltd', 'limited', 'plc', 'llp', 'the', 'and', 'of', 'co', 'company', 'group', 'services', 'uk'
]);

// Business indicator words to retain
const BUSINESS_INDICATORS = [
    'ltd', 'limited', 'llp', 'plc', 'bank', 'surgery', 'centre', 'center', 'shop', 'store',
    'pharmacy', 'cafe', 'café', 'church', 'school', 'hotel', 'pub', 'club', 'garage',
    'salon', 'office', 'dental', 'clinic', 'restaurant', 'bar', 'inn', 'bakery', 'market',
    'solicitors', 'law', 'consulting', 'associates', 'holdings', 'enterprises', 'logistics'
];

// House-style names to drop in business search
const HOUSE_STYLE_SUFFIXES = [
    'cottage', 'lodge', 'villa', 'barn', 'bungalow', 'house', 'court', 'manor', 'hall', 'farm'
];

// Thoroughbred thoroughfare words (Section 6.2, Rule 4)
const THOROUGHFARE_WORDS = new Set([
    'road', 'street', 'avenue', 'lane', 'gardens', 'close', 'drive', 'way',
    'court', 'terrace', 'mews', 'place', 'gate', 'corner', 'row', 'walk',
    'hill', 'green', 'park', 'square', 'crescent', 'grove', 'rise', 'parade',
    'quay', 'wharf', 'fields', 'village', 'mound', 'broadway', 'boulevard',
    'esplanade', 'promenade', 'circus', 'causeway', 'approach', 'chase',
    'common', 'copse', 'croft', 'cross', 'dale', 'dene', 'downs', 'end',
    'estate', 'furlong', 'garth', 'glade', 'glen', 'grange', 'heath',
    'heights', 'hollow', 'kingsway', 'lawn', 'lea', 'link', 'loop', 'mall',
    'mead', 'meadow', 'meadows', 'mount', 'orchard', 'paddock', 'passage',
    'path', 'piazza', 'quadrant', 'queensway', 'reach', 'ridge', 'side',
    'slope', 'spinney', 'steps', 'strand', 'vale', 'view', 'villas',
    'walkway', 'waterside', 'wood', 'woods', 'wynd', 'brae', 'loan',
    'vennel', 'yard', 'market', 'bank', 'bridge', 'wall', 'castlehill',
    'lawnmarket', 'grassmarket', 'canongate', 'cowgate', 'haymarket',
    'piccadilly', 'whitehall', 'cheapside', 'cornhill'
]);

const DIRECTIONAL_WORDS = new Set([
    'north', 'south', 'east', 'west', 'upper', 'lower', 'central', 'inner', 'outer'
]);

const UNIT_WORD_REGEX = /^(?:flat|unit|room|apartment|apt|suite|studio|block)\b(?:\s+[a-z0-9\/-]+)?$/i;
const FLOOR_PART_REGEX = /\b(?:ground\s+floor|first\s+floor|second\s+floor|third\s+floor|fourth\s+floor|[0-9]+(?:st|nd|rd|th)\s+floor|street\s+floor(?:\s+(?:north|south|east|west))?|basement|lower\s+ground\s+floor|upper\s+ground\s+floor|mezzanine|penthouse|annexe|[0-9]\/[a-z]|[a-z]\/[a-z]|[0-9]f[0-9]|pf[0-9]|bf[0-9])$/i;

function hasThoroughfareEnding(part) {
    if (!part) return false;
    const words = part.trim().replace(/[.,]/g, '').split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const last = words[words.length - 1].toLowerCase();
    if (THOROUGHFARE_WORDS.has(last)) return true;
    if (words.length >= 2 && DIRECTIONAL_WORDS.has(last)) {
        const prev = words[words.length - 2].toLowerCase();
        if (THOROUGHFARE_WORDS.has(prev)) return true;
    }
    return false;
}

/**
 * Section 6.2 Address Parser v2
 * Derives street name, candidate street parts, and premises from an address row.
 * Handles:
 * - PO Box anywhere in row
 * - Floor/unit labels anywhere in parts (e.g. "6th Floor", "Street Floor South")
 * - Number ranges with letters on both sides (e.g. "7-21a St. Nicholas Street")
 * - Trailing directionals (e.g. "Marischal Square West")
 * - Multi-part candidate extraction without concatenating house names onto street names
 */
function parseAddressRow(rawAddress, verifiedRoadSet = null) {
    if (!rawAddress || typeof rawAddress !== 'string') return null;
    const rawParts = rawAddress.split(',').map(p => p.trim()).filter(Boolean);
    if (!rawParts.length) return null;

    // Skip PO Box rows anywhere in the address
    if (rawParts.some(p => /\bpo\s*box\b/i.test(p))) return null;

    // Filter out pure unit/floor parts from any position while recording unit prompt
    let detectedUnitPrompt = null;
    const remaining = [];

    for (const p of rawParts) {
        const unitMatch = p.match(/^(flat|unit|room|apartment|apt|suite|studio|block)\b/i);
        if (unitMatch && !hasThoroughfareEnding(p)) {
            if (!detectedUnitPrompt) detectedUnitPrompt = unitMatch[1];
            continue;
        }
        if (FLOOR_PART_REGEX.test(p) && !hasThoroughfareEnding(p)) {
            if (!detectedUnitPrompt) detectedUnitPrompt = p;
            continue;
        }
        // Check inline flat prefix on numbered street part (e.g. "Flat 2 14 High Street")
        const inlineFlat = p.match(/^((?:flat|unit|apt|apartment|room|suite)\s+[0-9a-z\/-]+)\s+(\d+[a-z]?(?:-\d+[a-z]?)?\s+.+)$/i);
        if (inlineFlat) {
            if (!detectedUnitPrompt) detectedUnitPrompt = inlineFlat[1];
            remaining.push(inlineFlat[2]);
            continue;
        }
        remaining.push(p);
    }

    if (!remaining.length) return null;

    // Build candidate parts (with leading numbers extracted where present)
    const parsedParts = remaining.map((part, idx) => {
        // Match leading number or range with optional letters on both sides (e.g. "7-21a", "10a-12b", "101")
        const numMatch = part.match(/^(\d+[a-z]?(?:-\d+[a-z]?)?)\s+(.+)$/i);
        if (numMatch && !/^(?:\d+(?:st|nd|rd|th))$/i.test(numMatch[1])) {
            return {
                idx,
                raw: part,
                numberPart: numMatch[1],
                text: cleanStreetName(numMatch[2]),
                isThoroughfare: hasThoroughfareEnding(numMatch[2])
            };
        }
        return {
            idx,
            raw: part,
            numberPart: null,
            text: cleanStreetName(part),
            isThoroughfare: hasThoroughfareEnding(part)
        };
    });

    // Handle standalone number before comma (e.g. "354, Castlehill")
    for (let i = 0; i < parsedParts.length - 1; i++) {
        const m = parsedParts[i].raw.match(/^(\d+[a-z]?(?:-\d+[a-z]?)?)$/i);
        if (m && !/^(?:\d+(?:st|nd|rd|th))$/i.test(m[1])) {
            parsedParts[i + 1].numberPart = m[1];
            parsedParts.splice(i, 1);
            break;
        }
    }

    const candidates = parsedParts.map(p => p.text).filter(Boolean);

    // If a verifiedRoadSet (normalized OSM road keys for this postcode/outcode) is provided:
    // Prefer candidate carrying the house number that matches OSM, then rightmost candidate matching OSM
    if (verifiedRoadSet && verifiedRoadSet.size > 0) {
        const numberedMatches = parsedParts.filter(p => p.numberPart && verifiedRoadSet.has(p.text.toLowerCase()));
        if (numberedMatches.length > 0) {
            const chosen = numberedMatches[numberedMatches.length - 1];
            return {
                street: chosen.text,
                numberPart: chosen.numberPart,
                premises: parsedParts.slice(0, chosen.idx).map(p => p.raw),
                unitPrompt: detectedUnitPrompt,
                candidates
            };
        }
        const anyMatches = parsedParts.filter(p => verifiedRoadSet.has(p.text.toLowerCase()));
        if (anyMatches.length > 0) {
            const chosen = anyMatches[anyMatches.length - 1];
            const numPart = chosen.numberPart || parsedParts.find(p => p.numberPart)?.numberPart || null;
            return {
                street: chosen.text,
                numberPart: numPart,
                premises: parsedParts.filter(p => p !== chosen).map(p => p.raw),
                unitPrompt: detectedUnitPrompt,
                candidates
            };
        }
    }

    // Rule 3: Anchor on part with leading house number or range
    const numberedIdx = parsedParts.findIndex(p => p.numberPart !== null);
    if (numberedIdx !== -1) {
        const chosen = parsedParts[numberedIdx];
        // If there is a later part that is also a thoroughfare (e.g. "12 Somersby Court, Somersby Street"),
        // keep the numbered part if it's a thoroughfare, otherwise check if a later part is the main street
        return {
            street: chosen.text,
            numberPart: chosen.numberPart,
            premises: parsedParts.slice(0, numberedIdx).map(p => p.raw),
            unitPrompt: detectedUnitPrompt,
            candidates
        };
    }

    // Rule 4: With no number, check parts ending in a thoroughfare word (or directional suffix).
    // When multiple parts end in thoroughfare words (e.g. "Wood Close, Baslow Road" or "Somersby Court, Somersby Street"),
    // prefer the rightmost thoroughfare part as the street and treat earlier parts as building/house names.
    const thoroughfareParts = parsedParts.filter(p => p.isThoroughfare);
    if (thoroughfareParts.length > 0) {
        const chosen = thoroughfareParts[thoroughfareParts.length - 1];
        const chosenPos = parsedParts.indexOf(chosen);
        return {
            street: chosen.text,
            numberPart: null,
            premises: parsedParts.slice(0, chosenPos).map(p => p.raw),
            unitPrompt: detectedUnitPrompt,
            candidates
        };
    }

    // Rule 5: 2 or more parts with no recognized thoroughfare word -> take last part as candidate street/locality
    if (parsedParts.length >= 2) {
        const lastPart = parsedParts[parsedParts.length - 1];
        return {
            street: lastPart.text,
            numberPart: null,
            premises: parsedParts.slice(0, -1).map(p => p.raw),
            unitPrompt: detectedUnitPrompt,
            candidates
        };
    }

    // 1 part: premises/organisation only (street will be inherited from same postcode or centroid reverse geocode)
    return {
        street: null,
        numberPart: null,
        premises: [parsedParts[0].raw],
        unitPrompt: detectedUnitPrompt,
        candidates
    };
}

function cleanStreetName(s) {
    if (!s) return '';
    return s.replace(/\s+/g, ' ').trim();
}

/**
 * Normalise postcode string (handles full postcodes, outcodes e.g. DN41/AL10, and sectors e.g. DN41 7)
 */
function normalizePostcode(raw) {
    if (!raw) return '';
    const s = String(raw).trim().toUpperCase().replace(/[^A-Z0-9\s]/g, '').replace(/\s+/g, ' ');
    if (!s) return '';

    // 1. Full postcode: "DN41 7RU" or "DN417RU" (always ends in digit + 2 letters)
    const fullMatch = s.match(/^([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})$/i);
    if (fullMatch) {
        return `${fullMatch[1]} ${fullMatch[2]}`;
    }

    // 2. Outcode only (2-4 chars, NO space): "DN41", "AL10", "M11", "SW1A", "M1"
    // Checked BEFORE sector rules so "DN41" or "AL10" is never split into "DN4 1" or "AL1 0"
    const outcodeMatch = s.match(/^([A-Z]{1,2}[0-9][A-Z0-9]?)$/i);
    if (outcodeMatch) {
        return outcodeMatch[1];
    }

    // 3. Sector/prefix with explicit space: "DN41 7", "M1 1", "SW1A 1", "DN41 7R", "SW1A 1A"
    const sectorSpaceMatch = s.match(/^([A-Z]{1,2}[0-9][A-Z0-9]?)\s+([0-9][A-Z]?)$/i);
    if (sectorSpaceMatch) {
        return `${sectorSpaceMatch[1]} ${sectorSpaceMatch[2]}`;
    }

    // 4. Partial inward unit without space (outcode + digit + letter, e.g. "M11A" -> "M1 1A", "EH11Y" -> "EH1 1Y", "DN417R" -> "DN41 7R", "SW1A1A" -> "SW1A 1A")
    const partialUnitNoSpaceMatch = s.match(/^([A-Z]{1,2}[0-9][A-Z0-9]?)([0-9][A-Z])$/i);
    if (partialUnitNoSpaceMatch) {
        return `${partialUnitNoSpaceMatch[1]} ${partialUnitNoSpaceMatch[2]}`;
    }

    // 5. Sector without space (5-6 chars: 4-char outcode + 1-2 char inward prefix, e.g. "DN417", "SW1A1", "AL109")
    const sectorNoSpaceMatch = s.match(/^([A-Z]{2}[0-9]{2}|[A-Z]{1,2}[0-9][A-Z])([0-9][A-Z]?)$/i);
    if (sectorNoSpaceMatch) {
        return `${sectorNoSpaceMatch[1]} ${sectorNoSpaceMatch[2]}`;
    }

    return s;
}

/**
 * Log usage session
 */
async function recordUsage(user, type, queryTerm) {
    try {
        // If searchSessionLimiter already attached req.searchUsage, it logs SearchEvent & UsageDaily automatically on res.json()
        const uid = user?.id || user?._id;
        if (!uid || user.role === 'admin') return;
        const today = new Date().toISOString().slice(0, 10);
        await UsageDaily.findOneAndUpdate(
            { userId: uid, date: today },
            {
                $inc: { searchCount: 1 },
                $setOnInsert: { plan: user.plan || user.level || 'free' }
            },
            { upsert: true }
        );
        await SearchEvent.create({
            userId: uid,
            queryType: 'address',
            normalizedQuery: String(queryTerm || '').trim().toLowerCase(),
            datasetsSearched: [type || 'rm_validate'],
            found: true,
            time: new Date()
        });
    } catch (e) {
        logger.error(`Usage recording error: ${e.message}`);
    }
}

// ============================================================================
// 1. GET /api/rm/postcodes?q=
// ============================================================================
const getPostcodes = async (req, res) => {
    try {
        const { addressTier } = await resolveRequestAddressTier(req);
        const rawQ = (req.query.q || '').trim().toUpperCase();
        if (!rawQ) {
            return res.json({ postcodes: [], hint: 'Enter a postcode, for example DN41 7' });
        }

        const normQ = normalizePostcode(rawQ);
        const isFull = /^[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]{2}$/i.test(normQ);
        const isSector = !isFull && /^[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]?$/i.test(normQ);
        const isOutcode = !isFull && !isSector && /^[A-Z]{1,2}[0-9][A-Z0-9]?$/i.test(normQ);
        const isAreaPrefix = !isFull && !isSector && !isOutcode && /^[A-Z]{2}$/i.test(normQ);

        if (!isFull && !isSector && !isOutcode && !isAreaPrefix) {
            return res.json({
                postcodes: [],
                hint: 'Enter a postcode, for example DN41 7 or SW1A 1AA'
            });
        }

        const db = req.app.locals.db || mongoose.connection.db;
        const coll = db.collection('postcode_district');
        const activeFilter = {
            status: { $ne: 'NOT ACTIVE' },
            district: { $exists: true, $nin: ['', 'NOT ACTIVE', null] }
        };

        if (isFull) {
            // 1. Check active postcode_district
            let exactDoc = await coll.findOne({
                postcode: normQ,
                ...activeFilter
            });

            // 2. Fallback: Premium tier may check RM address_master_merged; Basic tier uses OS Code-Point centroid + Nominatim only
            if (!exactDoc) {
                let masterDoc = null;
                if (addressTier === 'premium') {
                    masterDoc = await getRmCollection(db, 'address_master_merged', addressTier).findOne(
                        { postcode: normQ },
                        { projection: { postcode: 1, district: 1 } }
                    );
                }
                if (masterDoc) {
                    exactDoc = { postcode: normQ, district: masterDoc.district || '' };
                } else {
                    const centroid = await getPostcodeCentroid(normQ);
                    if (centroid) {
                        let resolvedTown = '';
                        try {
                            const rev = await reverseNominatim({ lat: centroid.lat, lon: centroid.lon, zoom: 16 });
                            if (rev && rev.address) {
                                resolvedTown = rev.address.city || rev.address.town || rev.address.village || rev.address.county || '';
                            }
                        } catch (_) {}
                        exactDoc = { postcode: normQ, district: resolvedTown };
                    }
                }
            }

            if (!exactDoc) {
                try {
                    await NotFoundQueue.create({
                        type: 'rm_postcode',
                        query: normQ,
                        userId: req.user?._id || null,
                        date: new Date()
                    });
                } catch (_) {}

                return res.status(404).json({
                    postcodes: [],
                    error: 'Postcode not recognised or no longer active',
                    message: 'Postcode not recognised or no longer active'
                });
            }

            return res.json({
                postcodes: [{ postcode: exactDoc.postcode, town: exactDoc.district || '' }],
                truncated: false
            });
        }

        // Prefix range query for sector ("DN41 7"), outcode ("DN41 "), or area prefix ("DN")
        const rangePrefix = isOutcode ? `${normQ} ` : normQ;
        const limit = 120;

        let rows = await coll.find({
            postcode: { $gte: rangePrefix, $lt: `${rangePrefix}\uffff` },
            ...activeFilter
        }).project({ postcode: 1, district: 1, _id: 0 }).sort({ postcode: 1 }).limit(limit + 1).toArray();

        // If outcode with trailing space returned 0 rows (e.g. "SW1" where postcodes are "SW1A 1AA", "SW1E..."), search without trailing space
        if (rows.length === 0 && isOutcode) {
            rows = await coll.find({
                postcode: { $gte: normQ, $lt: `${normQ}\uffff` },
                ...activeFilter
            }).project({ postcode: 1, district: 1, _id: 0 }).sort({ postcode: 1 }).limit(limit + 1).toArray();
        }

        // Fallback if a 2-digit outcode was typed with a space (e.g. "AL1 0" -> "AL10 ")
        if (rows.length === 0 && /^([A-Z]{1,2}[0-9])\s+([0-9])$/i.test(normQ)) {
            const collapsed = normQ.replace(/\s+/g, '');
            const collapsedPrefix = `${collapsed} `;
            rows = await coll.find({
                postcode: { $gte: collapsedPrefix, $lt: `${collapsedPrefix}\uffff` },
                ...activeFilter
            }).project({ postcode: 1, district: 1, _id: 0 }).sort({ postcode: 1 }).limit(limit + 1).toArray();
        }

        // Fallback to postcode_centroids (OS Code-Point Open) if postcode_district had 0 active matches
        if (rows.length === 0 && (isSector || isOutcode)) {
            const centroidDocs = await db.collection('postcode_centroids').find({
                postcode: { $gte: rangePrefix, $lt: `${rangePrefix}\uffff` }
            }).project({ postcode: 1, _id: 0 }).sort({ postcode: 1 }).limit(25).toArray().catch(() => []);
            if (centroidDocs.length > 0) {
                rows = centroidDocs.map(c => ({ postcode: c.postcode, district: '' }));
            }
        }

        const activeRows = rows.filter(r => !r.district || r.district.trim().toUpperCase() !== 'NOT ACTIVE');
        const truncated = activeRows.length > limit;
        const results = (truncated ? activeRows.slice(0, limit) : activeRows).map(r => ({
            postcode: r.postcode,
            town: r.district || ''
        }));

        return res.json({
            postcodes: results,
            truncated
        });
    } catch (err) {
        logger.error(`getPostcodes error: ${err.message}`);
        return res.status(500).json({ error: 'Failed to look up postcodes' });
    }
};

// ============================================================================
// 2. GET /api/rm/streets?postcode=
// ============================================================================
const MAX_STREETS = 200;

function titleCaseStreet(s) {
    if (!s) return '';
    return String(s)
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase()
        .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

const getStreets = async (req, res) => {
    try {
        const { addressTier } = await resolveRequestAddressTier(req);
        const rawPc = (req.query.postcode || '').trim().toUpperCase();
        const pc = normalizePostcode(rawPc);

        if (!pc || pc.length < 2) {
            return res.status(400).json({ error: 'Valid postcode, sector, or outcode is required' });
        }

        // Tier-isolated LRU cache key so Premium RM data can NEVER leak to Basic tier
        const tierCacheKey = `${addressTier}:${pc}`;
        if (streetCache.has(tierCacheKey)) {
            return res.json(streetCache.get(tierCacheKey));
        }

        const db = req.app.locals.db || mongoose.connection.db;
        let effectivePc = pc;
        const isFull = /^[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]{2}$/i.test(effectivePc);

        let town = '';
        const streetSet = new Set();
        const fallbackPremisesSet = new Set();

        if (addressTier === 'premium') {
            // PREMIUM / ADMIN TIER: Full RM address_master_merged via data-layer guard
            const coll = getRmCollection(db, 'address_master_merged', addressTier);

            if (isFull) {
                const rows = await coll.find({ postcode: effectivePc })
                    .project({ address: 1, district: 1, postcode: 1, _id: 0 })
                    .maxTimeMS(500)
                    .toArray();

                for (const row of rows) {
                    if (!town && row.district) town = row.district;
                    if (row.address) {
                        const parsed = parseAddressRow(row.address);
                        if (parsed && parsed.street) {
                            streetSet.add(parsed.street);
                        } else if (parsed && parsed.premises && parsed.premises.length > 0) {
                            fallbackPremisesSet.add(cleanStreetName(parsed.premises.join(', ')));
                        }
                    }
                }

                if (streetSet.size === 0 && fallbackPremisesSet.size > 0) {
                    for (const p of fallbackPremisesSet) streetSet.add(p);
                }
            } else {
                const buildRangePrefix = (code) => (code.includes(' ') ? code : `${code} `);
                let rangePrefix = buildRangePrefix(effectivePc);

                let rows = await coll.find({
                    postcode: { $gte: rangePrefix, $lt: `${rangePrefix}\uffff` }
                })
                    .project({ address: 1, district: 1, postcode: 1, _id: 0 })
                    .maxTimeMS(500)
                    .toArray()
                    .catch(() => []);

                if (rows.length === 0 && !effectivePc.includes(' ')) {
                    rows = await coll.find({
                        postcode: { $gte: effectivePc, $lt: `${effectivePc}\uffff` }
                    })
                        .project({ address: 1, district: 1, postcode: 1, _id: 0 })
                        .maxTimeMS(500)
                        .toArray()
                        .catch(() => []);
                }

                if (rows.length === 0 && /^([A-Z]{1,2}[0-9])\s+([0-9])$/i.test(effectivePc)) {
                    const collapsed = effectivePc.replace(/\s+/g, '');
                    const collapsedPrefix = `${collapsed} `;
                    rows = await coll.find({
                        postcode: { $gte: collapsedPrefix, $lt: `${collapsedPrefix}\uffff` }
                    })
                        .project({ address: 1, district: 1, postcode: 1, _id: 0 })
                        .maxTimeMS(500)
                        .toArray()
                        .catch(() => []);
                    if (rows.length > 0) {
                        effectivePc = collapsed;
                    }
                }

                for (const row of rows) {
                    if (!town && row.district) town = row.district;
                    if (row.address) {
                        const parsed = parseAddressRow(row.address);
                        if (parsed && parsed.street) {
                            streetSet.add(parsed.street);
                        } else if (parsed && parsed.premises && parsed.premises.length > 0) {
                            fallbackPremisesSet.add(cleanStreetName(parsed.premises.join(', ')));
                        }
                    }
                }

                if (streetSet.size === 0 && fallbackPremisesSet.size > 0) {
                    for (const p of fallbackPremisesSet) streetSet.add(p);
                }
            }
        } else {
            // BASIC TIER (OSM + HM Land Registry prop_price OGL only — ZERO RM/PAF reads)
            const propColl = db.collection('prop_price');
            const propQuery = isFull
                ? { postcode: effectivePc }
                : { postcode: { $gte: effectivePc.includes(' ') ? effectivePc : `${effectivePc} `, $lt: `${effectivePc.includes(' ') ? effectivePc : `${effectivePc} `}\uffff` } };

            const propRows = await propColl.find(propQuery)
                .project({ street: 1, town: 1, district: 1, _id: 0 })
                .limit(500)
                .maxTimeMS(400)
                .toArray()
                .catch(() => []);

            const seenStreetLower = new Set();
            for (const pr of propRows) {
                if (!town && (pr.town || pr.district)) {
                    town = titleCaseStreet(pr.town || pr.district);
                }
                if (pr.street && pr.street.trim()) {
                    const cleanSt = titleCaseStreet(pr.street);
                    const key = cleanSt.toLowerCase();
                    if (!seenStreetLower.has(key)) {
                        seenStreetLower.add(key);
                        streetSet.add(cleanSt);
                    }
                }
            }
        }

        const centroid = await getPostcodeCentroid(effectivePc);

        // OSM / Self-hosted UK Nominatim street enrichment (always runs for Basic if < 5 streets or empty, and as fallback for Premium)
        if (streetSet.size === 0 || (addressTier !== 'premium' && streetSet.size < 5)) {
            const seenLower = new Set(Array.from(streetSet).map(s => s.toLowerCase()));
            try {
                const nomHits = await searchNominatim({ postalcode: effectivePc, limit: 15 });
                for (const hit of nomHits || []) {
                    const addr = hit.address || {};
                    const road = addr.road || addr.pedestrian || addr.street || addr.residential || addr.footway || addr.place || '';
                    if (road) {
                        const cleanRoad = cleanStreetName(road);
                        if (cleanRoad && !seenLower.has(cleanRoad.toLowerCase())) {
                            seenLower.add(cleanRoad.toLowerCase());
                            streetSet.add(cleanRoad);
                        }
                    }
                    if (!town) {
                        town = addr.city || addr.town || addr.village || addr.city_district || addr.suburb || addr.county || '';
                    }
                }
            } catch (_) {}

            if (streetSet.size === 0 && centroid) {
                try {
                    const [revStreet, revBuilding] = await Promise.allSettled([
                        reverseNominatim({ lat: centroid.lat, lon: centroid.lon, zoom: 16 }),
                        reverseNominatim({ lat: centroid.lat, lon: centroid.lon, zoom: 17 })
                    ]);

                    for (const resItem of [revStreet, revBuilding]) {
                        if (resItem.status === 'fulfilled' && resItem.value) {
                            const rev = resItem.value;
                            const addr = rev.address || {};
                            const road = addr.road || addr.pedestrian || addr.street || addr.residential || addr.footway || addr.place || '';
                            if (road) {
                                const cleanRoad = cleanStreetName(road);
                                if (cleanRoad && !seenLower.has(cleanRoad.toLowerCase())) {
                                    seenLower.add(cleanRoad.toLowerCase());
                                    streetSet.add(cleanRoad);
                                }
                            }
                            if (!town) {
                                town = addr.city || addr.town || addr.village || addr.city_district || addr.suburb || addr.county || '';
                            }
                        }
                    }
                } catch (_) {}
            }
        }

        let filteredStreets = Array.from(streetSet).filter(Boolean);

        // Verified street filter (sector_streets / street_verification) ONLY runs for Premium tier
        // because those collections were verified from RM streets.
        const hideUnverified = process.env.HIDE_UNVERIFIED_STREETS !== 'false';
        if (addressTier === 'premium' && hideUnverified && filteredStreets.length > 0) {
            try {
                const outcodePart = effectivePc.split(' ')[0].toUpperCase();
                const verColl = getRmCollection(db, 'sector_streets', addressTier);
                const verifiedDocs = await verColl.find({
                    outcode: outcodePart,
                    $or: [{ verified: true }, { unverifiedAllowed: true }]
                }).project({ streetKey: 1, display: 1, _id: 0 }).toArray().catch(() => []);

                if (verifiedDocs && verifiedDocs.length > 0) {
                    const verifiedKeySet = new Set(
                        verifiedDocs.map(d => (d.streetKey || d.display || '').toLowerCase().trim())
                    );
                    const matched = filteredStreets.filter(s => verifiedKeySet.has(s.toLowerCase().trim()));
                    if (matched.length > 0) {
                        filteredStreets = matched;
                    }
                } else {
                    const pilotVerColl = getRmCollection(db, 'street_verification', addressTier);
                    const pilotDocs = await pilotVerColl.find({
                        outcode: outcodePart,
                        found: true
                    }).project({ streetKey: 1, street: 1, _id: 0 }).toArray().catch(() => []);

                    if (pilotDocs && pilotDocs.length > 0) {
                        const pilotKeySet = new Set(
                            pilotDocs.map(d => (d.streetKey || d.street || '').toLowerCase().trim())
                        );
                        const matched = filteredStreets.filter(s => pilotKeySet.has(s.toLowerCase().trim()));
                        if (matched.length > 0) {
                            filteredStreets = matched;
                        }
                    }
                }
            } catch (_) {}
        }

        const allSortedStreets = filteredStreets.sort((a, b) => a.localeCompare(b));
        const truncated = allSortedStreets.length > MAX_STREETS;
        const uniqueStreets = truncated ? allSortedStreets.slice(0, MAX_STREETS) : allSortedStreets;

        const payload = {
            postcode: effectivePc,
            town,
            streets: uniqueStreets,
            truncated,
            hint: truncated
                ? `Showing first ${MAX_STREETS} streets in ${effectivePc} — enter a fuller postcode to narrow down.`
                : null,
            preselect: uniqueStreets.length === 1,
            manualEntry: uniqueStreets.length === 0,
            centroid: centroid ? { lat: centroid.lat, lon: centroid.lon } : null,
            addressTier
        };

        if (uniqueStreets.length > 0) {
            streetCache.set(tierCacheKey, payload);
            if (effectivePc !== pc) streetCache.set(`${addressTier}:${effectivePc}`, payload);
        }

        return res.json(payload);
    } catch (err) {
        logger.error(`getStreets error: ${err.message}`);
        return res.status(500).json({ error: 'Failed to retrieve street names' });
    }
};

// ============================================================================
// 3. POST /api/rm/validate
// ============================================================================
const validateAddress = async (req, res) => {
    try {
        const { addressTier, isAdmin } = await resolveRequestAddressTier(req);
        const { postcode: rawPc, street: rawStreet, number: rawNumber, name: rawName, unit: rawUnit } = req.body || {};
        let pc = normalizePostcode(rawPc);
        const street = cleanStreetName(rawStreet);
        const typedNumber = sanitizeInput(rawNumber);
        const typedName = sanitizeInput(rawName, 60);
        const typedUnit = sanitizeInput(rawUnit, 80)
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .join(', ');

        if (!pc || !street) {
            return res.status(400).json({ error: 'Postcode and street are required for validation' });
        }

        // Strict anti-scraping & enumeration rate limits (Admin bypasses cleanly)
        if (!isAdmin) {
            const actorId = String(req.user?.id || req.user?._id || req.ip);
            const userKey = `val_user_${actorId}`;
            const userCount = (userValidateTracker.get(userKey) || 0) + 1;
            userValidateTracker.set(userKey, userCount);
            if (userCount > 30) {
                logger.warn(`[Anti-Scrape] User ${actorId} exceeded global validation cap (${userCount}/min)`);
                return res.status(429).json({
                    error: 'Too many address validation requests. Please wait a minute before trying again.'
                });
            }

            const probeKey = `${actorId}_${pc}_${street}`;
            const probeCount = (probeTracker.get(probeKey) || 0) + 1;
            probeTracker.set(probeKey, probeCount);
            if (probeCount > 15) {
                logger.warn(`[Suspicious Probe] Excessive number probes on ${pc} ${street} by ${actorId}`);
                return res.status(429).json({
                    error: 'Too many validation requests for this street. Please try again shortly.'
                });
            }
        }

        const db = req.app.locals.db || mongoose.connection.db;
        const isFull = /^[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]{2}$/i.test(pc);

        let town = '';
        let matchedBuilding = null;
        let matchedRangeLabel = null;
        let matchedRowPostcode = null;
        let isMatched = false;
        let unitHints = [];
        const streetLower = street.toLowerCase();

        if (addressTier === 'premium') {
            // PREMIUM / ADMIN TIER: RM address_master_merged via data-layer guard
            const coll = getRmCollection(db, 'address_master_merged', addressTier);
            let rows = [];

            if (isFull) {
                rows = await coll.find({ postcode: pc })
                    .project({ address: 1, district: 1, street: 1, postcode: 1 })
                    .maxTimeMS(500)
                    .toArray();
            } else {
                const rangePrefix = pc.includes(' ') ? pc : `${pc} `;
                rows = await coll.find({
                    postcode: { $gte: rangePrefix, $lt: `${rangePrefix}\uffff` }
                })
                    .project({ address: 1, district: 1, street: 1, postcode: 1 })
                    .limit(2500)
                    .maxTimeMS(500)
                    .toArray();

                if (rows.length === 0 && /^([A-Z]{1,2}[0-9])\s+([0-9])$/i.test(pc)) {
                    const collapsed = pc.replace(/\s+/g, '');
                    const collapsedPrefix = `${collapsed} `;
                    rows = await coll.find({
                        postcode: { $gte: collapsedPrefix, $lt: `${collapsedPrefix}\uffff` }
                    })
                        .project({ address: 1, district: 1, street: 1, postcode: 1 })
                        .limit(2500)
                        .maxTimeMS(500)
                        .toArray();
                    if (rows.length > 0) pc = collapsed;
                }
            }

            town = rows[0]?.district || '';
            if (!town && streetCache.has(`premium:${pc}`)) {
                town = streetCache.get(`premium:${pc}`)?.town || '';
            }

            for (const row of rows) {
                const parsed = parseAddressRow(row.address);
                if (!parsed) continue;

                const candidateStreet = parsed.street || (parsed.premises && parsed.premises.length > 0 ? cleanStreetName(parsed.premises.join(', ')) : null);
                if (!candidateStreet || candidateStreet.toLowerCase() !== streetLower) continue;

                if (!matchedRowPostcode && row.postcode) {
                    matchedRowPostcode = row.postcode;
                }

                if (typedNumber) {
                    const parsedNum = parsed.numberPart || '';
                    if (parsedNum) {
                        const rangeMatch = parsedNum.match(/^(\d+)-(\d+)$/);
                        if (rangeMatch) {
                            const low = parseInt(rangeMatch[1], 10);
                            const high = parseInt(rangeMatch[2], 10);
                            const n = parseInt(typedNumber, 10);
                            if (!isNaN(n) && n >= low && n <= high) {
                                isMatched = true;
                                matchedRangeLabel = parsedNum;
                                if (row.postcode) matchedRowPostcode = row.postcode;
                                if (parsed.street && parsed.premises && parsed.premises.length > 0) {
                                    matchedBuilding = parsed.premises.join(', ');
                                }
                                break;
                            }
                        } else if (parsedNum.toLowerCase() === typedNumber.toLowerCase()) {
                            isMatched = true;
                            matchedRangeLabel = parsedNum;
                            if (row.postcode) matchedRowPostcode = row.postcode;
                            if (parsed.street && parsed.premises && parsed.premises.length > 0) {
                                matchedBuilding = parsed.premises.join(', ');
                            }
                            break;
                        } else if (/^\d+$/.test(typedNumber) && parsedNum.toLowerCase().startsWith(typedNumber.toLowerCase())) {
                            isMatched = true;
                            matchedRangeLabel = parsedNum;
                            if (row.postcode) matchedRowPostcode = row.postcode;
                            if (parsed.street && parsed.premises && parsed.premises.length > 0) {
                                matchedBuilding = parsed.premises.join(', ');
                            }
                            break;
                        }
                    }
                }

                if (typedName && parsed.premises && parsed.premises.length > 0) {
                    const rowPremises = parsed.premises.join(' ').toLowerCase();
                    if (rowPremises === typedName.toLowerCase() || rowPremises.includes(typedName.toLowerCase())) {
                        isMatched = true;
                        if (row.postcode) matchedRowPostcode = row.postcode;
                        if (parsed.street) {
                            matchedBuilding = parsed.premises.join(', ');
                        }
                        if (parsed.numberPart) matchedRangeLabel = parsed.numberPart;
                        break;
                    }
                }
            }

            unitHints = detectUnitHints(rows, streetLower, typedNumber, typedName);
        } else {
            // BASIC TIER (OSM + HM Land Registry prop_price OGL only — ZERO RM DB reads)
            // Accepts typed door number as unverified (never gates/rejects when OSM lacks door-level coverage)
            const propColl = db.collection('prop_price');
            const propQuery = isFull
                ? { postcode: pc }
                : { postcode: { $gte: pc.includes(' ') ? pc : `${pc} `, $lt: `${pc.includes(' ') ? pc : `${pc} `}\uffff` } };

            const propRows = await propColl.find(propQuery)
                .project({ saon: 1, paon: 1, street: 1, town: 1, district: 1, postcode: 1, _id: 0 })
                .limit(500)
                .maxTimeMS(400)
                .toArray()
                .catch(() => []);

            if (propRows.length > 0) {
                const matchedStreetRow = propRows.find(r => (r.street || '').trim().toLowerCase() === streetLower) || propRows[0];
                town = titleCaseStreet(matchedStreetRow.town || matchedStreetRow.district || '');
                if (!isFull && matchedStreetRow.postcode) {
                    matchedRowPostcode = matchedStreetRow.postcode;
                }
            }
            if (!town && streetCache.has(`basic:${pc}`)) {
                town = streetCache.get(`basic:${pc}`)?.town || '';
            }

            unitHints = detectUnitHintsFromPropPrice(propRows, streetLower, typedNumber, typedName);
        }

        const finalPostcode = (!isFull && matchedRowPostcode) ? matchedRowPostcode : pc;

        // Final address assembly (fixed order: unit, building name, number and street, town, postcode)
        // Split/filter empty segments so double commas (,,) can never appear
        const rawLine1Parts = [];
        if (typedUnit) rawLine1Parts.push(typedUnit);
        if (matchedBuilding) {
            rawLine1Parts.push(matchedBuilding);
        } else if (typedName && !typedNumber) {
            rawLine1Parts.push(typedName);
        }

        const streetLine = typedNumber ? `${typedNumber} ${street}` : street;
        rawLine1Parts.push(streetLine);

        const line1Parts = rawLine1Parts
            .flatMap(p => String(p || '').split(','))
            .map(s => s.trim())
            .filter(Boolean);
        const formattedLine1 = line1Parts.join(', ');
        const formattedParts = [formattedLine1, town, finalPostcode]
            .flatMap(p => String(p || '').split(','))
            .map(s => s.trim())
            .filter(Boolean);

        const formattedAddress = {
            line1: formattedLine1,
            line2: '',
            locality: '',
            town,
            postcode: finalPostcode,
            formatted: formattedParts.join(', ')
        };

        // Track userEntered fields
        const userEntered = [];
        if (typedNumber) userEntered.push('number');
        if (typedName) userEntered.push('name');
        if (typedUnit) userEntered.push('unit');

        // Validated booleans per specification (number and unit are unverified/false)
        const validated = {
            postcode: true,
            street: true,
            number: false,
            unit: false
        };

        // Record search session in usage if not already handled by searchSessionLimiter
        if (!req.searchUsage) {
            await recordUsage(req.user, 'rm_validate', `${finalPostcode} ${street}`);
        }

        return res.json({
            status: isMatched ? 'matched' : 'street_confirmed',
            message: 'Postcode and street confirmed',
            validated,
            address: formattedAddress,
            userEntered,
            unitHints,
            buildingName: matchedBuilding || null,
            rangeLabel: matchedRangeLabel || null,
            addressTier
        });
    } catch (err) {
        logger.error(`validateAddress error: ${err.message}`);
        return res.status(500).json({ error: 'Address validation failed' });
    }
};

// ============================================================================
// 3b. POST /api/rm/locate (Server-side geocoding)
// ============================================================================
const locateAddressHandler = async (req, res) => {
    try {
        const { postcode: rawPc, street: rawStreet, number: rawNumber, unit: rawUnit } = req.body || {};
        const pc = normalizePostcode(rawPc);
        if (!pc) {
            return res.status(400).json({ error: 'Valid postcode is required for geocoding' });
        }

        const street = sanitizeInput(rawStreet, 80);
        const number = sanitizeInput(rawNumber, 30);
        const unit = sanitizeInput(rawUnit, 80);

        const result = await locateAddress({ postcode: pc, street, number, unit });
        return res.json(result);
    } catch (err) {
        logger.error(`locateAddressHandler error: ${err.message}`);
        return res.status(500).json({ error: 'Address location failed' });
    }
};

// ============================================================================
// 3c. POST /api/rm/inside-lookup (Phase 2: Manual Door Number -> Inside-Level Hints + Non-PAF Companies)
// ============================================================================
function classifyInsideHint(rawText) {
    const t = String(rawText || '').trim().replace(/\s+/g, ' ');
    if (!t || t.length > 45) return null;
    const clean = titleCaseStreet(t);
    if (/\b(?:floor|level|basement|mezzanine|penthouse|ground)\b/i.test(clean)) {
        return { category: 'Floor/Level', value: clean };
    }
    if (/\b(?:flat|apartment|apt)\b/i.test(clean)) {
        return { category: 'Flat', value: clean };
    }
    if (/\b(?:room|suite|unit|studio|block|office)\b/i.test(clean)) {
        return { category: 'Unit/Suite/Room', value: clean };
    }
    // Plain alphanumeric SAON (e.g. "1A", "2B") from Land Registry prop_price
    if (/^[a-z0-9][a-z0-9\s\/-]{0,12}$/i.test(t)) {
        return { category: 'Flat', value: clean };
    }
    return null;
}

function extractInlineInsideHints(addressLine) {
    if (!addressLine || typeof addressLine !== 'string') return [];
    const parts = addressLine.split(',').map(p => p.trim()).filter(Boolean);
    const found = [];
    for (const part of parts) {
        if (/\b(?:flat|apartment|apt|floor|level|basement|mezzanine|suite|unit|room|studio|block|office)\b/i.test(part)
            && !hasThoroughfareEnding(part)) {
            const c = classifyInsideHint(part);
            if (c) found.push(c);
        }
    }
    return found;
}

function normalizeStreetKey(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/['’`.,-]/g, ' ')
        .replace(/\bst\b/g, 'saint')
        .replace(/\brd\b/g, 'road')
        .replace(/\bave\b/g, 'avenue')
        .replace(/\bln\b/g, 'lane')
        .replace(/\bdr\b/g, 'drive')
        .replace(/\bct\b/g, 'court')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchesDoorToken(text, typedNumber, typedName) {
    if (!text) return false;
    const lower = String(text).trim().toLowerCase();
    if (typedNumber) {
        const numLower = typedNumber.toLowerCase();
        // Exact token match (e.g. "10" matches "10", "10 High St", "10a", "8-12")
        if (lower === numLower) return true;
        const escNum = numLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[\\s,])${escNum}(?:[\\s,a-z]|$)`, 'i').test(lower)) return true;
        const rangeMatch = lower.match(/\b(\d+)\s*-\s*(\d+)\b/);
        if (rangeMatch && /^\d+$/.test(numLower)) {
            const n = parseInt(numLower, 10);
            if (n >= parseInt(rangeMatch[1], 10) && n <= parseInt(rangeMatch[2], 10)) return true;
        }
    }
    if (typedName) {
        const nameLower = typedName.toLowerCase();
        if (lower.includes(nameLower)) return true;
    }
    return false;
}

const insideLookup = async (req, res) => {
    try {
        const { addressTier, isAdmin } = await resolveRequestAddressTier(req);
        const { postcode: rawPc, street: rawStreet, number: rawNumber, name: rawName } = req.body || {};
        const pc = normalizePostcode(rawPc);
        const street = cleanStreetName(rawStreet);
        const typedNumber = sanitizeInput(rawNumber, 20);
        const typedName = sanitizeInput(rawName, 40);

        const hasDoorId = Boolean(typedNumber || typedName);

        // Require at least a postcode (and either a full postcode or street/door)
        if (!pc) {
            return res.json({
                insideOptions: {},
                companies: [],
                skipped: true,
                addressTier
            });
        }

        const isFull = /^[A-Z]{1,2}[0-9][A-Z0-9]?\s+[0-9][A-Z]{2}$/i.test(pc);
        if (!isFull && !street && !hasDoorId) {
            return res.json({
                insideOptions: {},
                companies: [],
                skipped: true,
                addressTier
            });
        }

        // Strict per-user anti-scraping rate limit (Admin bypasses cleanly)
        if (!isAdmin) {
            const actorId = String(req.user?.id || req.user?._id || req.ip);
            const cnt = (userInsideLookupTracker.get(actorId) || 0) + 1;
            userInsideLookupTracker.set(actorId, cnt);
            if (cnt > 25) {
                logger.warn(`[Anti-Scrape] User ${actorId} exceeded inside-lookup cap (${cnt}/min)`);
                return res.status(429).json({
                    error: 'Too many sub-building lookups. Please wait a minute before trying again.',
                    insideOptions: {},
                    companies: []
                });
            }
        }

        const db = req.app.locals.db || mongoose.connection.db;
        const streetNorm = normalizeStreetKey(street);
        const pcFilter = isFull
            ? pc
            : { $gte: pc.includes(' ') ? pc : `${pc} `, $lt: `${pc.includes(' ') ? pc : `${pc} `}\uffff` };

        // Query ONLY clean non-PAF internal collections in parallel (strictly capped + maxTimeMS)
        // Only query prop_price inside-level hints once the user enters a door number/building name
        const [propRows, chRows, scrapeRows, thompsonRows] = await Promise.all([
            // 1. HM Land Registry prop_price (OGL — structured SAON/PAON, best inside-level source)
            (hasDoorId && street)
                ? db.collection('prop_price').find({ postcode: pcFilter })
                    .project({ saon: 1, paon: 1, street: 1, town: 1, postcode: 1, _id: 0 })
                    .limit(400)
                    .maxTimeMS(400)
                    .toArray()
                    .catch(() => [])
                : Promise.resolve([]),

            // 2. Companies House (OGL — full registered company listings)
            db.collection('company_house').find({
                'RegAddress.PostCode': pcFilter,
                CompanyStatus: 'Active'
            })
                .project({
                    CompanyName: 1,
                    CompanyNumber: 1,
                    'RegAddress.AddressLine1': 1,
                    'RegAddress.AddressLine2': 1,
                    'RegAddress.PostTown': 1,
                    'RegAddress.PostCode': 1,
                    companies_at_postcode: 1,
                    _id: 0
                })
                .limit(80)
                .maxTimeMS(400)
                .toArray()
                .catch(() => []),

            // 3. Social Scrapes (Our scraped UK websites at this postcode)
            isFull
                ? db.collection('socialscrapes').find({
                    postcode: pc,
                    is_blacklisted: { $ne: true }
                })
                    .project({ url: 1, title: 1, postcode: 1, phone: 1, email: 1, date: 1, _id: 0 })
                    .limit(25)
                    .maxTimeMS(400)
                    .toArray()
                    .catch(() => [])
                : Promise.resolve([]),

            // 4. Thompson Public Directory
            isFull
                ? db.collection('thompson_import').find({
                    postcode: pc,
                    is_blacklisted: { $ne: true }
                })
                    .project({ company_name: 1, postcode: 1, address_lines: 1, phone: 1, url: 1, _id: 0 })
                    .limit(25)
                    .maxTimeMS(400)
                    .toArray()
                    .catch(() => [])
                : Promise.resolve([])
        ]);

        // 1. Collect inside-level hints grouped by category (Flat, Floor/Level, Unit/Suite/Room)
        const buckets = {
            'Flat': new Map(),
            'Floor/Level': new Map(),
            'Unit/Suite/Room': new Map()
        };

        const addHint = (h) => {
            if (!h || !buckets[h.category]) return;
            const key = h.value.toLowerCase();
            if (!buckets[h.category].has(key)) {
                buckets[h.category].set(key, h.value);
            }
        };

        // Primary source: Land Registry prop_price structured SAON/PAON (handles punctuation differences & swapped PAON/SAON)
        for (const pr of propRows) {
            const rStreetNorm = normalizeStreetKey(pr.street);
            if (rStreetNorm && streetNorm && rStreetNorm !== streetNorm) continue;
            if (matchesDoorToken(pr.paon, typedNumber, typedName)) {
                if (pr.saon && pr.saon.trim()) {
                    addHint(classifyInsideHint(pr.saon));
                }
            } else if (matchesDoorToken(pr.saon, typedNumber, typedName)) {
                if (pr.paon && pr.paon.trim()) {
                    addHint(classifyInsideHint(pr.paon));
                }
            }
        }

        // 2. Collect non-PAF companies/businesses at this building (or postcode) + secondary CH inside hints
        const companies = [];
        const seenCompany = new Set();

        for (const ch of chRows) {
            const name = (ch.CompanyName || '').trim();
            if (!name) continue;
            const reg = ch.RegAddress || {};
            const line1 = reg.AddressLine1 || '';
            const line2 = reg.AddressLine2 || '';
            const fullLine = [line1, line2].filter(Boolean).join(', ');
            const isDoorMatch = hasDoorId ? matchesDoorToken(fullLine, typedNumber, typedName) : false;

            // Secondary inside-level hints from Companies House rows matching this door
            if (isDoorMatch) {
                for (const h of extractInlineInsideHints(fullLine)) {
                    addHint(h);
                }
            }

            // Include Companies House matches at this door, postcode, or street when browsing postcode/street
            const isStreetMatch = Boolean(streetNorm && normalizeStreetKey(fullLine).includes(streetNorm));
            if (isDoorMatch || isFull || isStreetMatch) {
                const key = `${name.toLowerCase()}_${reg.PostCode || pc}`;
                if (!seenCompany.has(key)) {
                    seenCompany.add(key);
                    companies.push({
                        name,
                        companyNumber: ch.CompanyNumber || null,
                        address: fullLine,
                        town: reg.PostTown || '',
                        postcode: reg.PostCode || pc,
                        companiesAtPostcode: typeof ch.companies_at_postcode === 'number' ? ch.companies_at_postcode : null,
                        doorMatch: isDoorMatch,
                        source: 'Companies House'
                    });
                }
            }
        }

        for (const sc of scrapeRows) {
            const domain = (sc.url || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').trim();
            if (!domain) continue;
            const displayName = (sc.title && sc.title.trim().length >= 3 && sc.title.trim().length <= 80)
                ? sc.title.trim()
                : domain;
            const key = `sc_${domain.toLowerCase()}`;
            if (!seenCompany.has(key)) {
                seenCompany.add(key);
                companies.push({
                    name: displayName,
                    url: domain,
                    phone: Array.isArray(sc.phone) && sc.phone[0]?.number ? sc.phone[0].number : null,
                    email: sc.email || null,
                    postcode: sc.postcode || pc,
                    doorMatch: false,
                    source: 'Social Scrapes'
                });
            }
        }

        for (const th of thompsonRows) {
            const name = (th.company_name || '').trim();
            if (!name) continue;
            const addr = Array.isArray(th.address_lines) ? th.address_lines.join(', ') : '';
            const isDoorMatch = matchesDoorToken(addr, typedNumber, typedName);
            const key = `${name.toLowerCase()}_${th.postcode || pc}`;
            if (!seenCompany.has(key)) {
                seenCompany.add(key);
                companies.push({
                    name,
                    address: addr,
                    url: th.url ? th.url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').trim() : null,
                    phone: Array.isArray(th.phone) && th.phone[0]?.number ? th.phone[0].number : null,
                    postcode: th.postcode || pc,
                    doorMatch: isDoorMatch,
                    source: 'Public Directory'
                });
            }
        }

        // Prioritize exact door-level company matches first, cap at 30
        companies.sort((a, b) => {
            if (a.doorMatch && !b.doorMatch) return -1;
            if (!a.doorMatch && b.doorMatch) return 1;
            return a.name.localeCompare(b.name);
        });

        const insideOptions = {};
        for (const [cat, mapVal] of Object.entries(buckets)) {
            if (mapVal.size > 0) {
                insideOptions[cat] = Array.from(mapVal.values())
                    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
                    .slice(0, 150);
            }
        }

        return res.json({
            insideOptions,
            companies: companies.slice(0, 30),
            totalCompanies: companies.length,
            addressTier
        });
    } catch (err) {
        logger.error(`insideLookup error: ${err.message}`);
        return res.status(500).json({ error: 'Inside-level lookup failed', insideOptions: {}, companies: [] });
    }
};

// ============================================================================
// 4. GET /api/rm/business?area=&q= (Hybrid: OSM/Our Non-PAF DBs; RM only on Premium)
// ============================================================================
const findBusiness = async (req, res) => {
    try {
        const { addressTier } = await resolveRequestAddressTier(req);
        const areaRaw = (req.query.area || '').trim().toUpperCase();
        const qRaw = (req.query.q || '').trim();

        if (!areaRaw) {
            return res.json([]);
        }

        if (!qRaw || qRaw.length < 4) {
            return res.json([]);
        }

        // Filter stop words
        const words = qRaw.toLowerCase().split(/\s+/).filter(w => w.length > 0);
        const significantWords = words.filter(w => !BUSINESS_STOP_WORDS.has(w));

        if (!significantWords.length) {
            return res.json([]);
        }

        const db = req.app.locals.db || mongoose.connection.db;
        const chColl = db.collection('company_house');

        const cleanQ = significantWords.join(' ');
        const regexTerm = new RegExp('(^|\\s)' + cleanQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const looseRegex = new RegExp(cleanQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

        // Check if area is postcode area/outcode (e.g. HU, DN41, SW1A) or town (e.g. HULL, GRIMSBY)
        const isPostcodeArea = /^[A-Z]{1,2}$/.test(areaRaw);
        const isPostcodePrefix = isPostcodeArea || /^[A-Z]{1,2}[0-9][A-Z0-9]?$/.test(areaRaw);
        const pcRangeCond = isPostcodeArea
            ? { $gte: `${areaRaw}0`, $lt: `${areaRaw}9\uffff` }
            : { $gte: areaRaw, $lt: `${areaRaw}\uffff` };

        // 1. Query RM search_dictionary ONLY for Premium / Admin tier via data-layer guard
        const premisesPromise = addressTier === 'premium'
            ? getRmCollection(db, 'search_dictionary', addressTier).find({
                type: 'premises',
                ...(isPostcodePrefix
                    ? { postcodes: isPostcodeArea ? { $regex: `^${areaRaw}[0-9]` } : { $gte: areaRaw, $lt: `${areaRaw}\uffff` } }
                    : { town: areaRaw }),
                $or: [
                    { key: { $regex: `^${cleanQ}`, $options: 'i' } },
                    { tokens: { $in: significantWords } },
                    { display: regexTerm }
                ]
            }).limit(50).maxTimeMS(600).project({
                display: 1, street: 1, town: 1, postcodes: 1, _id: 0
            }).toArray().catch(() => [])
            : Promise.resolve([]);

        // 2. Query Companies House (non-PAF OGL)
        const chPromise = chColl.find({
            CompanyStatus: 'Active',
            CompanyName: {
                $regex: regexTerm,
                $not: /^[^a-zA-Z0-9]/
            },
            ...(isPostcodePrefix
                ? { 'RegAddress.PostCode': pcRangeCond }
                : { 'RegAddress.PostTown': areaRaw })
        }).limit(50).maxTimeMS(600).project({
            CompanyName: 1,
            CompanyNumber: 1,
            'RegAddress.AddressLine1': 1,
            'RegAddress.PostTown': 1,
            'RegAddress.PostCode': 1,
            companies_at_postcode: 1,
            _id: 0
        }).toArray().catch(() => []);

        // 3. Query Social Scrapes (our scraped UK websites — indexed by postcode prefix when postcode area/outcode supplied)
        const scrapesPromise = isPostcodePrefix
            ? db.collection('socialscrapes').find({
                postcode: pcRangeCond,
                is_blacklisted: { $ne: true },
                $or: [{ title: looseRegex }, { url: looseRegex }]
            }).limit(25).maxTimeMS(500).project({
                url: 1, title: 1, postcode: 1, phone: 1, email: 1, _id: 0
            }).toArray().catch(() => [])
            : Promise.resolve([]);

        // 4. Query Thompson Public Directory (indexed on company_name & postcode)
        const thompsonPromise = db.collection('thompson_import').find({
            is_blacklisted: { $ne: true },
            company_name: { $regex: regexTerm },
            ...(isPostcodePrefix
                ? { postcode: pcRangeCond }
                : { address_lines: { $regex: new RegExp(areaRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } })
        }).limit(25).maxTimeMS(500).project({
            company_name: 1, postcode: 1, address_lines: 1, phone: 1, url: 1, _id: 0
        }).toArray().catch(() => []);

        // 5. Query Botsol Public Directory (indexed on company_name + postcode)
        const botsolPromise = isPostcodePrefix
            ? db.collection('botsol').find({
                is_blacklisted: { $ne: true },
                postcode: pcRangeCond,
                company_name: { $regex: regexTerm }
            }).limit(20).maxTimeMS(500).project({
                company_name: 1, postcode: 1, address: 1, phone: 1, url: 1, _id: 0
            }).toArray().catch(() => [])
            : Promise.resolve([]);

        const [premisesRows, chRows, scrapeRows, thompsonRows, botsolRows] = await Promise.all([
            premisesPromise,
            chPromise,
            scrapesPromise,
            thompsonPromise,
            botsolPromise
        ]);

        const combined = [];
        const seen = new Set();

        // Format RM premises docs (only populated for Premium/Admin tier)
        for (const p of premisesRows) {
            const name = (p.street || p.display || '').split(',')[0].trim();
            if (!name || name.length < 3) continue;

            const nameLower = name.toLowerCase();
            if (HOUSE_STYLE_SUFFIXES.some(s => nameLower.endsWith(s))) continue;

            const pc = p.postcodes?.[0] || '';
            const key = `${name.toLowerCase()}_${pc}`;

            if (!seen.has(key)) {
                seen.add(key);
                combined.push({
                    name,
                    street: p.street || p.display || '',
                    postcode: pc,
                    town: p.town || areaRaw,
                    source: 'RM'
                });
            }
        }

        // Format CH docs (nested RegAddress in company_house collection — non-PAF OGL)
        for (const ch of chRows) {
            const name = ch.CompanyName || '';
            if (!name || /^[^a-zA-Z0-9]/.test(name)) continue;
            const regAddr = ch.RegAddress || {};
            const pc = regAddr.PostCode || ch['RegAddress.PostCode'] || '';
            const key = `${name.toLowerCase()}_${pc}`;

            if (!seen.has(key)) {
                seen.add(key);
                const countAtPc = typeof ch.companies_at_postcode === 'number' ? ch.companies_at_postcode : null;
                combined.push({
                    name,
                    companyNumber: ch.CompanyNumber || null,
                    street: regAddr.AddressLine1 || ch['RegAddress.AddressLine1'] || '',
                    postcode: pc,
                    town: regAddr.PostTown || ch['RegAddress.PostTown'] || areaRaw,
                    companiesAtPostcode: countAtPc,
                    companies_at_postcode: countAtPc,
                    source: 'Companies House'
                });
            }
        }

        // Format Social Scrapes docs (non-PAF scraped UK sites)
        for (const sc of scrapeRows) {
            const domain = (sc.url || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').trim();
            const name = (sc.title && sc.title.trim().length >= 3 && sc.title.trim().length <= 80)
                ? sc.title.trim()
                : domain;
            if (!name) continue;
            const pc = sc.postcode || '';
            const key = `${name.toLowerCase()}_${pc}`;
            if (!seen.has(key)) {
                seen.add(key);
                combined.push({
                    name,
                    url: domain || null,
                    phone: Array.isArray(sc.phone) && sc.phone[0]?.number ? sc.phone[0].number : null,
                    street: domain || '',
                    postcode: pc,
                    town: areaRaw,
                    source: 'Social Scrapes'
                });
            }
        }

        // Format Thompson Public Directory docs
        for (const th of thompsonRows) {
            const name = (th.company_name || '').trim();
            if (!name) continue;
            const pc = th.postcode || '';
            const key = `${name.toLowerCase()}_${pc}`;
            if (!seen.has(key)) {
                seen.add(key);
                combined.push({
                    name,
                    street: Array.isArray(th.address_lines) ? th.address_lines.join(', ') : '',
                    postcode: pc,
                    town: areaRaw,
                    url: th.url ? th.url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').trim() : null,
                    phone: Array.isArray(th.phone) && th.phone[0]?.number ? th.phone[0].number : null,
                    source: 'Public Directory'
                });
            }
        }

        // Format Botsol Public Directory docs
        for (const bt of botsolRows) {
            const name = (bt.company_name || '').trim();
            if (!name) continue;
            const pc = bt.postcode || '';
            const key = `${name.toLowerCase()}_${pc}`;
            if (!seen.has(key)) {
                seen.add(key);
                combined.push({
                    name,
                    street: bt.address || '',
                    postcode: pc,
                    town: areaRaw,
                    url: bt.url ? bt.url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').trim() : null,
                    phone: Array.isArray(bt.phone) && bt.phone[0]?.number ? bt.phone[0].number : null,
                    source: 'Public Directory'
                });
            }
        }

        // Rank names with business indicators first
        combined.sort((a, b) => {
            const aHasInd = BUSINESS_INDICATORS.some(ind => a.name.toLowerCase().includes(ind));
            const bHasInd = BUSINESS_INDICATORS.some(ind => b.name.toLowerCase().includes(ind));
            if (aHasInd && !bHasInd) return -1;
            if (!aHasInd && bHasInd) return 1;
            return a.name.localeCompare(b.name);
        });

        const results = combined.slice(0, 50);

        if (!results.length) {
            try {
                await NotFoundQueue.create({
                    type: 'rm_business',
                    query: `${areaRaw} ${qRaw}`,
                    userId: req.user?._id || null,
                    date: new Date()
                });
            } catch (_) {}
        }

        await recordUsage(req.user, 'rm_business', `${areaRaw} ${qRaw}`);

        return res.json(results);
    } catch (err) {
        logger.error(`findBusiness error: ${err.message}`);
        return res.status(500).json({ error: 'Business search failed' });
    }
};

// ============================================================================
// 5. GET /api/rm/areas?q= (Autocomplete for Towns / Postcode Areas)
// ============================================================================
const getAreas = async (req, res) => {
    try {
        const { addressTier } = await resolveRequestAddressTier(req);
        const qRaw = (req.query.q || '').trim().toUpperCase();
        if (!qRaw || qRaw.length < 2) return res.json([]);

        const cacheKey = `${addressTier}:${qRaw}`;
        if (areaCache.has(cacheKey)) {
            return res.json(areaCache.get(cacheKey));
        }

        const db = req.app.locals.db || mongoose.connection.db;
        const coll = db.collection('postcode_district');

        // Fast distinct on indexed district
        const towns = await coll.distinct('district', {
            district: { $regex: `^${qRaw}` }
        });

        const results = towns.slice(0, 15).map(t => ({
            area: t,
            type: 'Town'
        }));

        areaCache.set(cacheKey, results);
        return res.json(results);
    } catch (err) {
        logger.error(`getAreas error: ${err.message}`);
        return res.status(500).json({ error: 'Failed to look up areas' });
    }
};

// ============================================================================
// 6. GET /api/rm/nominatim-search (Direct self-hosted Nominatim UK search)
// ============================================================================
const nominatimSearch = async (req, res) => {
    try {
        const { addressTier, isAdmin } = await resolveRequestAddressTier(req);
        const { q, street, city, county, state, country, postalcode, limit } = req.query;
        const hasInput = [q, street, city, county, state, postalcode].some(v => v && String(v).trim().length > 0);
        if (!hasInput) {
            return res.json({ results: [] });
        }

        // Strict per-user anti-scraping cap on Nominatim (Admin bypasses cleanly)
        if (!isAdmin) {
            const actorId = String(req.user?.id || req.user?._id || req.ip);
            const nomCount = (userNominatimTracker.get(actorId) || 0) + 1;
            userNominatimTracker.set(actorId, nomCount);
            if (nomCount > 25) {
                logger.warn(`[Anti-Scrape] User ${actorId} exceeded Nominatim search cap (${nomCount}/min)`);
                return res.status(429).json({
                    error: 'Too many map search requests. Please wait a minute before searching again.',
                    results: []
                });
            }
        }

        const cleanQ = sanitizeInput(q, 160);
        const cleanStreet = sanitizeInput(street, 100);
        const safeLimit = isAdmin ? limit : Math.min(parseInt(limit, 10) || 10, 15);

        const rawResults = await searchNominatim({
            q: cleanQ,
            street: cleanStreet,
            city: sanitizeInput(city, 60),
            county: sanitizeInput(county, 60),
            state: sanitizeInput(state, 60),
            country: sanitizeInput(country || 'United Kingdom', 60),
            postalcode: sanitizeInput(postalcode, 20),
            limit: safeLimit
        });

        // Strict OSM Door-Level Guard: blocks house/building/house_number lists for Basic tier
        const results = applyNominatimDoorGuard(rawResults, {
            q: cleanQ,
            street: cleanStreet,
            addressTier
        });

        return res.json({ results, addressTier });
    } catch (err) {
        logger.error(`nominatimSearch error: ${err.message}`);
        return res.status(500).json({ error: 'Map search failed', results: [] });
    }
};

// ============================================================================
// 7. GET /api/rm/nominatim-reverse (Direct self-hosted Nominatim UK reverse)
// ============================================================================
const nominatimReverse = async (req, res) => {
    try {
        const { addressTier, isAdmin } = await resolveRequestAddressTier(req);
        const lat = parseFloat(req.query.lat);
        const lon = parseFloat(req.query.lon);
        const requestedZoom = parseInt(req.query.zoom, 10) || 18;
        // For Basic tier, cap reverse zoom at 17 (street level) so coordinate sweeps cannot enumerate doors
        const zoom = addressTier === 'premium' ? requestedZoom : Math.min(requestedZoom, 17);

        if (isNaN(lat) || isNaN(lon)) {
            return res.status(400).json({ error: 'Valid latitude and longitude are required' });
        }

        if (!isAdmin) {
            const actorId = String(req.user?.id || req.user?._id || req.ip);
            const nomCount = (userNominatimTracker.get(actorId) || 0) + 1;
            userNominatimTracker.set(actorId, nomCount);
            if (nomCount > 25) {
                logger.warn(`[Anti-Scrape] User ${actorId} exceeded Nominatim reverse cap (${nomCount}/min)`);
                return res.status(429).json({
                    error: 'Too many map reverse requests. Please wait a minute before trying again.'
                });
            }
        }

        const result = await reverseNominatim({ lat, lon, zoom });
        if (result && addressTier !== 'premium' && result.address && result.address.house_number) {
            // Strip door number from Basic reverse lookup response
            const sanitizedAddress = { ...result.address };
            delete sanitizedAddress.house_number;
            return res.json({ result: { ...result, address: sanitizedAddress }, addressTier });
        }
        return res.json({ result, addressTier });
    } catch (err) {
        logger.error(`nominatimReverse error: ${err.message}`);
        return res.status(500).json({ error: 'Reverse lookup failed' });
    }
};

// ============================================================================
// 8. POST /api/rm/vat-check (HMRC Check a UK VAT number v2.0)
// ============================================================================
const checkVatNumber = async (req, res) => {
    try {
        const rawVrn = req.body?.vrn || req.query?.vrn;
        if (!rawVrn || !String(rawVrn).trim()) {
            return res.status(400).json({
                success: false,
                isValid: false,
                error: 'VAT number (VRN) is required'
            });
        }

        const result = await hmrcVatService.lookupVat(rawVrn);
        return res.json(result);
    } catch (err) {
        logger.error(`checkVatNumber error: ${err.message}`);
        return res.status(500).json({
            success: false,
            isValid: false,
            error: 'Failed to process VAT verification request'
        });
    }
};

module.exports = {
    getPostcodes,
    getStreets,
    validateAddress,
    locateAddress: locateAddressHandler,
    insideLookup,
    findBusiness,
    getAreas,
    nominatimSearch,
    nominatimReverse,
    checkVatNumber,
    parseAddressRow,
    cleanStreetName,
    normalizePostcode
};
