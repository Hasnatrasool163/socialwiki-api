const csv = require('csv-parse');
const fs = require('fs');
const path = require('path');
const { S3Client, HeadObjectCommand } = require('@aws-sdk/client-s3');
const ScreenshotUrl = require('../models/ScreenshotUrl');
const ssUrlLogger = require('../config/loggers/ssUrlLogger');

const DEAD_IMPORT_DIR = path.join(__dirname, '../imports/ss_dead_urls/');
const BULK_CHUNK_SIZE = 2000;
const MAX_FILES_PER_CYCLE = 10;
const MIN_FILE_AGE_MS = 10 * 1000;
const VERIFY_CACHE_TTL_MS = 5 * 60 * 1000;

let isRunning = false;
let indexesEnsured = false;
let lastVerifiedKey = '';
let lastVerifiedAt = 0;

const getCategoryWebpMap = () => ({
    '4xx': (process.env.SS_DEAD_WEBP_4XX || '261113222222_4001.webp').trim(),
    '5xx': (process.env.SS_DEAD_WEBP_5XX || '261113222222_4002.webp').trim(),
    dns: (process.env.SS_DEAD_WEBP_DNS || '261113222222_4003.webp').trim(),
    cloudflare: (process.env.SS_DEAD_WEBP_CLOUDFLARE || '261113222222_4004.webp').trim(),
    blocked: (process.env.SS_DEAD_WEBP_BLOCKED || '261113222222_4005.webp').trim()
});

const classifyDeadRecord = (record) => {
    const st = String(record.status || '').trim().toLowerCase();
    const sc = String(record.status_code || '').trim();
    const err = String(record.last_error || '').trim().toLowerCase();

    if (/blacklist|virus|malware|phishing|unsafe|safe_?browsing|blocklist|trojan|spam/.test(err)) {
        return { category: 'blocked', matched: true };
    }
    if (/cloudflare|cf_|cf-|turnstile|ddos_guard|bot_challenge|captcha/.test(err) || (sc === '403' && /cf|challenge/.test(err))) {
        return { category: 'cloudflare', matched: true };
    }
    if (/dns|no_address|nxdomain|name_not_resolved|enotfound|eai_again|getaddrinfo|servfail/.test(err)) {
        return { category: 'dns', matched: true };
    }
    if (/http_4\d\d|not_found|gone|\b404\b|\b410\b/.test(err) || /^4\d\d$/.test(sc)) {
        return { category: '4xx', matched: true };
    }
    if (
        /http_5\d\d|persistent_connect_failure|connect_failure|econnrefused|econnreset|etimedout|timeout|ssl|tls|cert|unreachable|\b500\b|\b502\b|\b503\b|\b504\b/.test(err) ||
        /^5\d\d$/.test(sc)
    ) {
        return { category: '5xx', matched: true };
    }

    return {
        category: '5xx',
        matched: false,
        rawReason: `${st}|${sc}|${err}`
    };
};

const s3Client = (process.env.IDRIVE_ACCESS_KEY_ID && process.env.IDRIVE_SECRET_ACCESS_KEY)
    ? new S3Client({
          endpoint: process.env.IDRIVE_ENDPOINT || 'https://p2b6.ldn.idrivee2-37.com',
          region: process.env.IDRIVE_REGION || 'eu-west-2',
          credentials: {
              accessKeyId: process.env.IDRIVE_ACCESS_KEY_ID,
              secretAccessKey: process.env.IDRIVE_SECRET_ACCESS_KEY
          },
          forcePathStyle: true
      })
    : null;

const trimUrl = (raw) => {
    if (!raw) return '';
    return String(raw)
        .replace(/^\uFEFF/, '')
        .replace(/^(https?:\/\/)/i, '')
        .replace(/^www\./i, '')
        .replace(/^([^/]+).*?$/, '$1')
        .trim()
        .toLowerCase();
};

const ensureDeadImportDir = async () => {
    await fs.promises.mkdir(DEAD_IMPORT_DIR, { recursive: true });
};

const ensureScreenshotIndexes = async () => {
    if (indexesEnsured) return;
    const indexes = await ScreenshotUrl.collection.indexes();
    const imageUniqueIndex = indexes.find(
        (idx) =>
            idx.unique === true &&
            idx.key &&
            idx.key.image === 1 &&
            Object.keys(idx.key).length === 1
    );
    if (imageUniqueIndex) {
        await ScreenshotUrl.collection.dropIndex(imageUniqueIndex.name);
    }
    await ScreenshotUrl.collection.createIndex(
        { url: 1, image: 1 },
        { unique: true, background: true, name: 'url_1_image_1' }
    );
    await ScreenshotUrl.collection.createIndex(
        { image: 1 },
        { background: true, name: 'image_1' }
    );
    indexesEnsured = true;
};

const verifyPlaceholderImages = async (bucket, webpFiles) => {
    const uniqueFiles = [...new Set(webpFiles)].sort();
    const cacheKey = `${bucket}:${uniqueFiles.join(',')}`;
    if (lastVerifiedKey === cacheKey && Date.now() - lastVerifiedAt < VERIFY_CACHE_TTL_MS) {
        return true;
    }
    if (!s3Client) {
        throw new Error('IDRIVE S3 credentials missing; cannot verify dead placeholder images');
    }
    for (const webpFile of uniqueFiles) {
        try {
            await s3Client.send(
                new HeadObjectCommand({
                    Bucket: bucket.toLowerCase(),
                    Key: webpFile
                })
            );
        } catch (err) {
            ssUrlLogger.error(`SS Dead placeholder image check failed for ${bucket}/${webpFile}: ${err.message}`);
            return false;
        }
    }
    lastVerifiedKey = cacheKey;
    lastVerifiedAt = Date.now();
    return true;
};

const flushDeadUrlChunk = async (urls, imagePath) => {
    if (!urls || urls.length === 0) {
        return { upserted: 0, modified: 0, unchanged: 0, errors: 0 };
    }

    const bulkOps = urls.map((url) => ({
        updateOne: {
            filter: { url },
            update: {
                $set: { image: imagePath },
                $setOnInsert: { is_blacklisted: false, is_adult_content: false }
            },
            upsert: true
        }
    }));

    try {
        const result = await ScreenshotUrl.bulkWrite(bulkOps, {
            ordered: false,
            writeConcern: { w: 1 }
        });
        const upserted = result.upsertedCount ?? result.nUpserted ?? 0;
        const modified = result.modifiedCount ?? result.nModified ?? 0;
        const matched = result.matchedCount ?? result.nMatched ?? 0;
        return {
            upserted,
            modified,
            unchanged: Math.max(0, matched - modified),
            errors: 0
        };
    } catch (error) {
        const writeErrors = Array.isArray(error.writeErrors)
            ? error.writeErrors
            : Array.isArray(error.result?.writeErrors)
                ? error.result.writeErrors
                : [];
        const resObj = error.result || {};
        let upserted = resObj.upsertedCount ?? resObj.nUpserted ?? 0;
        let modified = resObj.modifiedCount ?? resObj.nModified ?? 0;
        const matched = resObj.matchedCount ?? resObj.nMatched ?? 0;
        let errors = 0;

        const staleCleanupOps = [];
        for (const we of writeErrors) {
            const code = we.code || we.err?.code || we.errorResponse?.code;
            if (code === 11000) {
                const idx = we.index ?? we.err?.index;
                if (typeof idx === 'number' && urls[idx]) {
                    staleCleanupOps.push({
                        deleteMany: { filter: { url: urls[idx], image: { $ne: imagePath } } }
                    });
                    modified++;
                }
            } else {
                errors++;
            }
        }
        if (staleCleanupOps.length > 0) {
            try {
                await ScreenshotUrl.bulkWrite(staleCleanupOps, { ordered: false });
            } catch {}
        }
        return {
            upserted,
            modified,
            unchanged: Math.max(0, matched - modified),
            errors
        };
    }
};

const archiveCompletedFile = async (filePath) => {
    const dayFolder = `completed_${new Date().toISOString().split('T')[0]}`;
    const destDir = path.join(DEAD_IMPORT_DIR, dayFolder);
    await fs.promises.mkdir(destDir, { recursive: true });
    await fs.promises.rename(filePath, path.join(destDir, path.basename(filePath)));
};

const processDeadCsvFile = async (filePath, bucket, categoryMap) => {
    const filename = path.basename(filePath);
    const seenUrls = new Set();
    const batchesByImage = new Map();
    const countsByCategory = { '4xx': 0, '5xx': 0, dns: 0, cloudflare: 0, blocked: 0 };
    const unknownReasons = new Map();

    let rowsRead = 0;
    let totalUpserted = 0;
    let totalModified = 0;
    let totalUnchanged = 0;
    let totalErrors = 0;

    const flushImageBatch = async (imagePath) => {
        const urls = batchesByImage.get(imagePath);
        if (!urls || urls.length === 0) return;
        batchesByImage.set(imagePath, []);
        const stats = await flushDeadUrlChunk(urls, imagePath);
        totalUpserted += stats.upserted;
        totalModified += stats.modified;
        totalUnchanged += stats.unchanged;
        totalErrors += stats.errors;
    };

    const parser = fs.createReadStream(filePath).pipe(
        csv.parse({
            columns: true,
            skip_empty_lines: true,
            relax_column_count: true,
            trim: true,
            bom: true
        })
    );

    for await (const record of parser) {
        rowsRead++;
        const rawUrl = record.url || record.URL || record.domain || Object.values(record)[0];
        const url = trimUrl(rawUrl);
        if (!url || !url.includes('.') || seenUrls.has(url)) continue;
        seenUrls.add(url);

        const classified = classifyDeadRecord(record);
        countsByCategory[classified.category] = (countsByCategory[classified.category] || 0) + 1;
        if (!classified.matched && classified.rawReason) {
            unknownReasons.set(
                classified.rawReason,
                (unknownReasons.get(classified.rawReason) || 0) + 1
            );
        }

        const webpFile = categoryMap[classified.category] || categoryMap['5xx'];
        const imagePath = `${bucket}/${webpFile}`;
        let list = batchesByImage.get(imagePath);
        if (!list) {
            list = [];
            batchesByImage.set(imagePath, list);
        }
        list.push(url);
        if (list.length >= BULK_CHUNK_SIZE) {
            await flushImageBatch(imagePath);
        }
    }

    for (const imagePath of batchesByImage.keys()) {
        await flushImageBatch(imagePath);
    }

    if (totalErrors === 0) {
        await archiveCompletedFile(filePath);
    }

    const breakdown = Object.entries(countsByCategory)
        .filter(([, count]) => count > 0)
        .map(([cat, count]) => `${cat}=${count}`)
        .join(', ');

    ssUrlLogger.info(
        `[SsDeadImport] ${filename}: rows=${rowsRead}, uniqueUrls=${seenUrls.size}, upserted=${totalUpserted}, modified=${totalModified}, unchanged=${totalUnchanged}, errors=${totalErrors} [${breakdown}]`
    );

    if (unknownReasons.size > 0) {
        const topUnknown = [...unknownReasons.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([reason, count]) => `${reason}:${count}`)
            .join(', ');
        ssUrlLogger.warn(`[SsDeadImport] ${filename} unmatched error types (defaulted to 5xx): ${topUnknown}`);
    }

    return {
        filename,
        rowsRead,
        uniqueUrls: seenUrls.size,
        upserted: totalUpserted,
        modified: totalModified,
        unchanged: totalUnchanged,
        errors: totalErrors,
        countsByCategory
    };
};

const getPendingDeadCsvFiles = async () => {
    await ensureDeadImportDir();
    const entries = await fs.promises.readdir(DEAD_IMPORT_DIR, { withFileTypes: true });
    const now = Date.now();
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.csv')) continue;
        const fullPath = path.join(DEAD_IMPORT_DIR, entry.name);
        try {
            const st = await fs.promises.stat(fullPath);
            if (st.size > 0 && now - st.mtimeMs >= MIN_FILE_AGE_MS) {
                files.push({ name: entry.name, fullPath, mtimeMs: st.mtimeMs });
            }
        } catch {}
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    return files;
};

const runDeadImportCycle = async () => {
    if (isRunning) return;
    isRunning = true;
    try {
        const pending = await getPendingDeadCsvFiles();
        if (pending.length === 0) return;

        const bucket = (process.env.SS_DEAD_BUCKET || 'img17').trim();
        const categoryMap = getCategoryWebpMap();

        const ok = await verifyPlaceholderImages(bucket, Object.values(categoryMap));
        if (!ok) {
            ssUrlLogger.error(`[SsDeadImport] Aborting cycle: one or more category WebP placeholders missing in ${bucket}.`);
            return;
        }

        await ensureScreenshotIndexes();

        const targetFiles = pending.slice(0, MAX_FILES_PER_CYCLE);
        ssUrlLogger.info(
            `[SsDeadImport] Processing ${targetFiles.length}/${pending.length} dead-URL CSV file(s) -> ${bucket}/261113222222_400_<type>.webp`
        );

        let cycleUpserted = 0;
        let cycleModified = 0;
        let cycleUnchanged = 0;
        for (const f of targetFiles) {
            try {
                const res = await processDeadCsvFile(f.fullPath, bucket, categoryMap);
                cycleUpserted += res.upserted;
                cycleModified += res.modified;
                cycleUnchanged += res.unchanged;
            } catch (fileErr) {
                ssUrlLogger.error(`[SsDeadImport] Failed file ${f.name}: ${fileErr.message}`);
            }
        }

        ssUrlLogger.info(
            `[SsDeadImport] Cycle complete (${targetFiles.length} files): upserted=${cycleUpserted}, modified=${cycleModified}, unchanged=${cycleUnchanged}, remainingFiles=${pending.length - targetFiles.length}`
        );
    } catch (err) {
        ssUrlLogger.error(`[SsDeadImport] Cycle error: ${err.message}`);
    } finally {
        isRunning = false;
    }
};

// Check for pending dead-URL CSV batches 15s after boot and every 60s thereafter
setTimeout(() => {
    runDeadImportCycle();
}, 15 * 1000);

setInterval(() => {
    runDeadImportCycle();
}, 60 * 1000);

module.exports = {
    SsDeadImportService: {
        runDeadImportCycle,
        getPendingDeadCsvFiles,
        classifyDeadRecord,
        getCategoryWebpMap
    },
    DEAD_IMPORT_DIR
};
