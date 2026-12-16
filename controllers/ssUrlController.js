const ScreenshotUrl = require("../models/ScreenshotUrl");
const axios = require('axios');
const ssUrlLogger = require("../config/loggers/ssUrlLogger");
const https = require('https');
const { S3Client, HeadObjectCommand } = require('@aws-sdk/client-s3');
require('../services/SsDeadImport.service');

let indexSyncPromise = null;

// S3 Client configuration for IDrive e2 image verification
const endpoint = process.env.IDRIVE_ENDPOINT || 'https://p2b6.ldn.idrivee2-37.com';
const region = process.env.IDRIVE_REGION || 'eu-west-2';
const accessKeyId = process.env.IDRIVE_ACCESS_KEY_ID;
const secretAccessKey = process.env.IDRIVE_SECRET_ACCESS_KEY;

let s3Client = null;
if (accessKeyId && secretAccessKey) {
    s3Client = new S3Client({
        endpoint,
        region,
        credentials: { accessKeyId, secretAccessKey },
        forcePathStyle: true
    });
}

// Create an HTTPS agent for connection pooling
const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 200, // Increased for higher concurrency
    maxFreeSockets: 20,
    timeout: 60000 // 60 seconds socket timeout
});

// Helper function to check image with retries
const checkImageWithRetry = async (url, retries = 3) => {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await axios.head(url, {
                timeout: 15000,
                maxRedirects: 2,
                httpsAgent: httpsAgent,
                validateStatus: function (status) {
                    return status >= 200 && status < 500;
                }
            });
            return response;
        } catch (error) {
            const isLastAttempt = i === retries - 1;
            const shouldRetry = !error.response || (error.response.status >= 500 && error.response.status < 600);

            if (!shouldRetry || isLastAttempt) {
                throw error;
            }
            // Faster backoff for performance: 500ms, 1000ms, 2000ms
            await new Promise(resolve => setTimeout(resolve, 500 * Math.pow(2, i)));
        }
    }
};

// Check if image exists in IDrive e2 or via local Image Bridge
const checkImageExists = async (bucketName, image, retries = 3) => {
    if (s3Client) {
        for (let i = 0; i < retries; i++) {
            try {
                const head = await s3Client.send(new HeadObjectCommand({
                    Bucket: bucketName.toLowerCase(),
                    Key: image
                }));
                return {
                    status: 200,
                    contentType: head.ContentType || 'image/webp'
                };
            } catch (err) {
                const isNotFound = err.name === 'NoSuchKey' || 
                                   err.name === 'NotFound' || 
                                   (err['$metadata'] && err['$metadata'].httpStatusCode === 404);
                if (isNotFound) {
                    return { status: 404, contentType: null };
                }
                if (i === retries - 1) throw err;
                await new Promise(resolve => setTimeout(resolve, 300 * Math.pow(2, i)));
            }
        }
    }

    // Fallback: Check via local Image Bridge route
    const port = process.env.PORT || 5002;
    const bridgeUrl = `http://127.0.0.1:${port}/api/image/${bucketName}/${image}`;
    const response = await checkImageWithRetry(bridgeUrl, retries);
    return {
        status: response.status,
        contentType: response.headers['content-type']
    };
};

const escapeRegex = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let indexesEnsured = false;

const ensureSSUrlIndexes = async () => {
    if (indexesEnsured) {
        return;
    }
    if (indexSyncPromise) {
        return indexSyncPromise;
    }

    indexSyncPromise = (async () => {
        const indexes = await ScreenshotUrl.collection.indexes();
        const imageUniqueIndex = indexes.find(index =>
            index.unique === true &&
            index.key &&
            index.key.image === 1 &&
            Object.keys(index.key).length === 1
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
    })();

    try {
        await indexSyncPromise;
    } finally {
        indexSyncPromise = null;
    }
};

// Verify single WebP image exists in bucket once before bulk upload starts
const verifySSImage = async (req, res) => {
    try {
        const { bucketName, webpFileName, imageName } = req.body || {};
        const cleanBucket = String(bucketName || '').trim();
        const cleanImage = String(webpFileName || imageName || '').trim();

        if (!cleanBucket || !cleanImage) {
            return res.status(400).json({
                exists: false,
                status: 400,
                message: 'Both bucketName and webpFileName are required.'
            });
        }

        const imgCheck = await checkImageExists(cleanBucket, cleanImage);

        if (imgCheck.status === 404) {
            return res.status(200).json({
                exists: false,
                status: 404,
                imagePath: `${cleanBucket}/${cleanImage}`,
                message: `Image "${cleanImage}" was not found in bucket "${cleanBucket}". Bulk upload aborted.`
            });
        }

        const contentType = (imgCheck.contentType || '').toLowerCase();
        const imgExists = imgCheck.status === 200 &&
            (contentType === 'image/webp' || contentType.includes('webp'));

        if (!imgExists) {
            return res.status(200).json({
                exists: false,
                status: imgCheck.status,
                imagePath: `${cleanBucket}/${cleanImage}`,
                message: `File "${cleanBucket}/${cleanImage}" is not a valid WebP image (Status: ${imgCheck.status}, Type: ${contentType || 'unknown'}). Bulk upload aborted.`
            });
        }

        return res.status(200).json({
            exists: true,
            status: 200,
            imagePath: `${cleanBucket}/${cleanImage}`,
            message: `Verified "${cleanBucket}/${cleanImage}" exists in storage.`
        });
    } catch (error) {
        ssUrlLogger.error('Single image verification failed', { reason: error.message });
        return res.status(500).json({
            exists: false,
            status: 500,
            message: `Error checking image in bucket: ${error.message}`
        });
    }
};

// Helper to execute high-speed bulkWrite upserts by URL
const executeBulkUpsert = async (entries, errorMessages) => {
    if (!entries || entries.length === 0) {
        return { success: 0, duplicates: 0, errors: 0 };
    }

    const bulkOps = entries.map(({ url, image }) => ({
        updateOne: {
            filter: { url },
            update: {
                $set: { image },
                $setOnInsert: {
                    is_blacklisted: false,
                    is_adult_content: false
                }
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
        const unchanged = Math.max(0, matched - modified);

        return {
            success: upserted + modified,
            duplicates: unchanged,
            errors: 0
        };
    } catch (error) {
        const isBulkWriteError = error.name === 'BulkWriteError' || error.name === 'MongoBulkWriteError';
        const writeErrors = Array.isArray(error.writeErrors)
            ? error.writeErrors
            : Array.isArray(error.result?.writeErrors)
                ? error.result.writeErrors
                : [];

        const resObj = error.result || {};
        const upserted = resObj.upsertedCount ?? resObj.nUpserted ?? 0;
        const modified = resObj.modifiedCount ?? resObj.nModified ?? 0;
        const matched = resObj.matchedCount ?? resObj.nMatched ?? 0;
        const unchanged = Math.max(0, matched - modified);

        let batchSuccess = upserted + modified;
        let batchDuplicates = unchanged;
        let batchOtherErrors = 0;

        if (isBulkWriteError && writeErrors.length > 0) {
            const staleCleanupOps = [];

            writeErrors.forEach((writeError, idx) => {
                const writeErrorCode = writeError.code
                    || writeError.err?.code
                    || writeError.errorResponse?.code
                    || writeError?.errInfo?.code;
                const writeErrorMessage = writeError.errmsg
                    || writeError.message
                    || writeError.err?.errmsg
                    || writeError.err?.message
                    || writeError.errorResponse?.errmsg
                    || writeError.errorResponse?.message
                    || 'Unknown write error';

                if (writeErrorCode === 11000) {
                    // A document with { url, image } already exists alongside a stale doc for the same url
                    const opIndex = writeError.index ?? writeError.err?.index;
                    if (typeof opIndex === 'number' && entries[opIndex]) {
                        const { url, image } = entries[opIndex];
                        staleCleanupOps.push({
                            deleteMany: {
                                filter: { url, image: { $ne: image } }
                            }
                        });
                        batchSuccess++;
                    } else {
                        batchDuplicates++;
                    }
                } else {
                    batchOtherErrors++;
                    const msg = `DB Error: ${writeErrorMessage}`;
                    errorMessages.push(msg);
                    ssUrlLogger.error('Database Write Error', {
                        reason: msg,
                        writeErrorIndex: idx,
                        writeErrorCode
                    });
                }
            });

            if (staleCleanupOps.length > 0) {
                try {
                    await ScreenshotUrl.bulkWrite(staleCleanupOps, { ordered: false });
                } catch {}
            }
        } else if (error.code === 11000) {
            batchDuplicates += Math.max(1, entries.length - batchSuccess);
        } else {
            batchOtherErrors = Math.max(1, entries.length - batchSuccess - batchDuplicates);
            const msg = `Database error: ${error.message}`;
            errorMessages.push(msg);
            ssUrlLogger.error('Database Fatal Error', {
                reason: msg,
                errorName: error.name,
                errorCode: error.code
            });
        }

        return {
            success: batchSuccess,
            duplicates: batchDuplicates,
            errors: batchOtherErrors
        };
    }
};

const importSSUrl = async (req, res) => {
    try {
        const { chunk, bucketName, webpFileName, skipImageCheck } = req.body;

        if (!chunk || !Array.isArray(chunk) || !bucketName) {
            return res.status(400).json({
                status: 0,
                success: 0,
                errors: 0,
                totalcount: 0,
                notfound: 0,
                duplicates: 0,
                errormessages: 'Invalid request data',
                resultdebug: ''
            });
        }

        // Set a significantly longer timeout for this route
        req.setTimeout(300000); // 5 minutes timeout

        await ensureSSUrlIndexes();

        const cleanBucket = String(bucketName).trim();
        const cleanSingleImage = webpFileName ? String(webpFileName).trim() : '';

        let totalCount = 0;
        let successCount = 0;
        let errorsCount = 0;
        let notFoundCount = 0;
        let notFoundUrls = [];
        let duplicateCount = 0;
        let errorMessages = [];
        let resultDebug = [];

        // ============================================================================
        // MODE 1: Single-Image Bulk Upload Mode (webpFileName provided)
        // Checks the image in the bucket at most ONCE (if not already pre-verified),
        // then performs a fast bulkWrite updateOne upsert for all URLs in the chunk.
        // ============================================================================
        if (cleanSingleImage) {
            const imagePath = `${cleanBucket}/${cleanSingleImage}`;

            if (!skipImageCheck) {
                const imgCheck = await checkImageExists(cleanBucket, cleanSingleImage);
                const contentType = (imgCheck.contentType || '').toLowerCase();
                const imgExists = imgCheck.status === 200 &&
                    (contentType === 'image/webp' || contentType.includes('webp'));

                if (imgCheck.status === 404 || !imgExists) {
                    const abortMsg = imgCheck.status === 404
                        ? `Image not found in storage: ${imagePath}. Bulk upload aborted.`
                        : `Image not a valid WebP image: ${imagePath} (Status: ${imgCheck.status}, Type: ${contentType}). Bulk upload aborted.`;
                    return res.status(404).json({
                        status: 0,
                        success: 0,
                        errors: chunk.length,
                        totalcount: chunk.length,
                        notfound: chunk.length,
                        duplicates: 0,
                        errormessages: abortMsg,
                        resultdebug: abortMsg,
                        notfound_urls: []
                    });
                }
            }

            const entriesToUpsert = [];
            const seenUrlsInChunk = new Set();

            for (let i = 0; i < chunk.length; i++) {
                const csvLine = chunk[i];
                totalCount++;

                const rawUrl = typeof csvLine === 'string' ? csvLine : csvLine?.url;
                const url = rawUrl ? String(rawUrl).trim() : '';

                if (!url) {
                    const msg = 'Line without URL found.';
                    errorMessages.push(msg);
                    errorsCount++;
                    continue;
                }

                if (seenUrlsInChunk.has(url)) {
                    duplicateCount++;
                    continue;
                }
                seenUrlsInChunk.add(url);

                entriesToUpsert.push({
                    url,
                    image: imagePath
                });
            }

            if (entriesToUpsert.length > 0) {
                const writeStats = await executeBulkUpsert(entriesToUpsert, errorMessages);
                successCount += writeStats.success;
                duplicateCount += writeStats.duplicates;
                errorsCount += writeStats.errors;
            }

            return res.json({
                status: (successCount > 0 || duplicateCount > 0) ? 1 : 0,
                success: successCount,
                errors: errorsCount,
                totalcount: totalCount,
                notfound: notFoundCount,
                duplicates: duplicateCount,
                errormessages: errorMessages.join('<br>'),
                resultdebug: resultDebug.join('<br>'),
                notfound_urls: notFoundUrls
            });
        }

        // ============================================================================
        // MODE 2: Per-Row Image Mode (legacy CSV with both 'url' and 'image' columns)
        // ============================================================================
        const entriesToUpsert = [];
        const processedUrlsInChunk = new Set();

        // Optimizing Batch Size for Speed
        const BATCH_SIZE = 50;
        for (let i = 0; i < chunk.length; i += BATCH_SIZE) {
            const batch = chunk.slice(i, i + BATCH_SIZE);

            // Process batch concurrently
            await Promise.all(batch.map(async (csvLine) => {
                totalCount++;

                if (!csvLine.url || !csvLine.image) {
                    const msg = `Line without URL or Image found.`;
                    errorMessages.push(msg);
                    ssUrlLogger.error(msg, { reason: 'Missing Data' });
                    errorsCount++;
                    return;
                }

                const url = csvLine.url.trim();
                const image = csvLine.image.trim();

                if (!url || !image) {
                    const msg = `URL or Image empty: URL: ${url} | Image: ${image}`;
                    errorMessages.push(msg);
                    ssUrlLogger.error(msg, { url, image, reason: 'Empty Data' });
                    errorsCount++;
                    return;
                }

                try {
                    const imagePath = `${cleanBucket}/${image}`;

                    if (processedUrlsInChunk.has(url)) {
                        duplicateCount++;
                        return;
                    }
                    processedUrlsInChunk.add(url);

                    const imgCheck = await checkImageExists(cleanBucket, image);

                    if (imgCheck.status === 404) {
                        notFoundCount++;
                        notFoundUrls.push(url);
                        resultDebug.push(`Image not found in storage: ${cleanBucket}/${image}`);
                        return;
                    }

                    const contentType = (imgCheck.contentType || '').toLowerCase();
                    const imgExists = imgCheck.status === 200 &&
                        (contentType === 'image/webp' || contentType.includes('webp'));

                    if (!imgExists) {
                        notFoundCount++;
                        notFoundUrls.push(url);
                        const msg = `Image not a WebP image or error: ${cleanBucket}/${image} (Status: ${imgCheck.status}, Type: ${contentType})`;
                        resultDebug.push(msg);
                        ssUrlLogger.error(msg, { bucketName: cleanBucket, image, reason: `Invalid Content Type or Status ${imgCheck.status}` });
                        return;
                    }

                    entriesToUpsert.push({
                        url,
                        image: imagePath
                    });

                } catch (error) {
                    let reason = error.message;
                    if (error.code === 'ECONNABORTED') {
                        reason = 'Timeout after retries';
                        errorMessages.push(`Timeout checking image ${image}`);
                    } else {
                        errorMessages.push(`Error checking image ${image}: ${error.message}`);
                    }
                    ssUrlLogger.error('Image check failed', { url, image, reason });
                    errorsCount++;
                }
            }));

            // Upsert batch via bulkWrite
            if (entriesToUpsert.length > 0) {
                const writeStats = await executeBulkUpsert(entriesToUpsert, errorMessages);
                successCount += writeStats.success;
                duplicateCount += writeStats.duplicates;
                errorsCount += writeStats.errors;
                entriesToUpsert.length = 0;
            }

            // Reduced delay for higher throughput
            await new Promise(resolve => setTimeout(resolve, 10));
        }

        // Calculate errors as records that weren't successful, notFound, or duplicates
        const accounted = successCount + notFoundCount + duplicateCount + errorsCount;
        if (accounted < totalCount) {
            errorsCount += (totalCount - accounted);
        }

        return res.json({
            status: (successCount > 0 || duplicateCount > 0) ? 1 : 0,
            success: successCount,
            errors: errorsCount,
            totalcount: totalCount,
            notfound: notFoundCount,
            duplicates: duplicateCount,
            errormessages: errorMessages.join('<br>'),
            resultdebug: resultDebug.join('<br>'),
            notfound_urls: notFoundUrls
        });

    } catch (error) {
        ssUrlLogger.error('Server specific error', { reason: error.message, stack: error.stack });
        console.error('Server error:', error);
        return res.status(500).json({
            status: 0,
            success: 0,
            errors: 1,
            totalcount: 1,
            notfound: 0,
            duplicates: 0,
            errormessages: `Server error: ${error.message}`,
            resultdebug: '',
            notfound_urls: []
        });
    }
}

const totalCount = async (req, res) => {
    try {
        const count = await ScreenshotUrl.estimatedDocumentCount();
        res.json({
            collectionName: 'screenshotUrls',
            totalCount: count,
        });
    } catch (error) {
        ssUrlLogger.error('SS URL count failed', { reason: error.message });
        res.status(500).json({
            collectionName: 'screenshotUrls',
            totalCount: 0,
            error: error.message
        });
    }
}

const searchSSUrls = async (req, res) => {
    const { url = '', image = '', page = 1, limit = 500 } = req.body || {};

    try {
        const query = {};

        if (url && String(url).trim()) {
            query.url = { $regex: escapeRegex(String(url).trim()), $options: 'i' };
        }

        if (image && String(image).trim()) {
            const imgTrim = String(image).trim();
            if (/^img\d+\/?$/i.test(imgTrim)) {
                const lowerPrefix = imgTrim.toLowerCase().endsWith('/') ? imgTrim.toLowerCase() : `${imgTrim.toLowerCase()}/`;
                query.image = { $gte: lowerPrefix, $lt: `${lowerPrefix}\uffff` };
            } else {
                query.image = { $regex: escapeRegex(imgTrim), $options: 'i' };
            }
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(1000, Math.max(1, parseInt(limit, 10) || 500));
        const skip = (pageNum - 1) * limitNum;

        const countPromise = Object.keys(query).length === 0
            ? ScreenshotUrl.estimatedDocumentCount()
            : ScreenshotUrl.countDocuments(query);

        const [total, data] = await Promise.all([
            countPromise,
            ScreenshotUrl.find(query)
                .sort({ _id: 1 })
                .skip(skip)
                .limit(limitNum)
                .select({ _id: 1, url: 1, image: 1 })
                .lean()
        ]);

        return res.status(200).json({
            success: true,
            count: data.length,
            total,
            page: pageNum,
            totalPages: Math.max(1, Math.ceil(total / limitNum)),
            data
        });
    } catch (error) {
        ssUrlLogger.error('SS URL search failed', { reason: error.message, stack: error.stack });
        return res.status(500).json({
            success: false,
            message: 'Search failed',
            error: error.message
        });
    }
}


const dropAll = async (req, res) => {
    try {
        await ScreenshotUrl.deleteMany({});
        res.status(200).json({ message: 'All records deleted successfully' });
    } catch (error) {
        res.status(500).json({ message: 'Error deleting records', error: error.message });
    }
}


module.exports = {
    verifySSImage,
    importSSUrl,
    dropAll,
    totalCount,
    searchSSUrls
}
