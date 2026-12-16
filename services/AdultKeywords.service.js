// services/AdultKeywords.service.js
const csv = require('csv-parse');
const fs = require('fs');
const path = require('path');
const SocialScrape = require('../models/SocialScrape');
const AdultKeywordsReference = require('../models/AdultKeywordsReference');
const { adultKeywords_exact_match, adultKeywords_contains } = require('../utils/adult_keywords');
const adultKeywordsLogger = require('../config/loggers/adultKeywordsLogger');
const { isValidDomain } = require('../utils/helpers');

const MATCH_DIR = path.join(__dirname, '../imports/social_scrape_match_adult_keywords/');
const BATCH_SIZE = 1000; // Reduced from 2000 for 4GB VPS
const MEMORY_THRESHOLD = 0.8; // 80% memory usage threshold

// Progress tracker
const matchingProgressTracker = {
    currentFile: null,
    processed: 0,
    exactMatches: 0,
    containsMatches: 0,
    updatedRecords: 0,
    createdReferences: 0,
    errors: [],
    isComplete: false,
    isRunning: false
};

// Memory-efficient URL tracking: only track current file, clear after each file
let currentFileProcessedUrls = new Set();
let currentFileExactMatches = 0;
let currentFileContainsMatches = 0;

// Clear current file tracking
const clearCurrentFileTracking = () => {
    currentFileProcessedUrls.clear();
    currentFileExactMatches = 0;
    currentFileContainsMatches = 0;
};

// Move completed file to completed_date folder
const moveCompletedFile = async (filePath, filename) => {
    try {
        const completedDir = path.join(MATCH_DIR, 'completed_' + new Date().toISOString().split('T')[0]);

        // Create completed directory if it doesn't exist
        await fs.promises.mkdir(completedDir, { recursive: true });

        const sourcePath = filePath;
        const destinationPath = path.join(completedDir, filename);

        // Move the file
        await fs.promises.rename(sourcePath, destinationPath);

        adultKeywordsLogger.info(`Moved completed file ${filename} to ${completedDir}`);

    } catch (error) {
        adultKeywordsLogger.error(`Error moving completed file ${filename}:`, error);
        // Don't throw error - file processing was successful, just couldn't move it
    }
};

// Clean up old completed folders (keep only last 7 days)
const cleanupOldCompletedFolders = async () => {
    try {
        const matchDir = await fs.promises.readdir(MATCH_DIR);
        const completedFolders = matchDir.filter(item =>
            item.startsWith('completed_') &&
            fs.statSync(path.join(MATCH_DIR, item)).isDirectory()
        );

        if (completedFolders.length > 7) {
            // Sort by date (oldest first) and remove oldest ones
            const sortedFolders = completedFolders.sort();
            const foldersToRemove = sortedFolders.slice(0, completedFolders.length - 7);

            for (const folder of foldersToRemove) {
                const folderPath = path.join(MATCH_DIR, folder);
                await fs.promises.rm(folderPath, { recursive: true, force: true });
                adultKeywordsLogger.info(`Cleaned up old completed folder: ${folder}`);
            }
        }
    } catch (error) {
        adultKeywordsLogger.error('Error cleaning up old completed folders:', error);
        // Don't throw error - this is cleanup, not critical
    }
};

// Get completed files statistics
const getCompletedFilesStats = async () => {
    try {
        const matchDir = await fs.promises.readdir(MATCH_DIR);
        const completedFolders = matchDir.filter(item =>
            item.startsWith('completed_') &&
            fs.statSync(path.join(MATCH_DIR, item)).isDirectory()
        );

        let totalCompletedFiles = 0;
        const folderStats = [];

        for (const folder of completedFolders) {
            const folderPath = path.join(MATCH_DIR, folder);
            const files = await fs.promises.readdir(folderPath);
            const csvFiles = files.filter(file => file.endsWith('.csv'));
            totalCompletedFiles += csvFiles.length;

            folderStats.push({
                folder,
                fileCount: csvFiles.length,
                files: csvFiles
            });
        }

        return {
            totalCompletedFolders: completedFolders.length,
            totalCompletedFiles,
            folderStats
        };
    } catch (error) {
        adultKeywordsLogger.error('Error getting completed files stats:', error);
        return {
            totalCompletedFolders: 0,
            totalCompletedFiles: 0,
            folderStats: []
        };
    }
};

// Utility Functions
const ensureMatchDirectory = async () => {
    try {
        await fs.promises.mkdir(MATCH_DIR, { recursive: true });
    } catch (error) {
        adultKeywordsLogger.error('Error creating match directory:', error);
        throw new Error('Failed to create match directory');
    }
};

const resetMatchingProgress = () => {
    matchingProgressTracker.currentFile = null;
    matchingProgressTracker.processed = 0;
    matchingProgressTracker.exactMatches = 0;
    matchingProgressTracker.containsMatches = 0;
    matchingProgressTracker.updatedRecords = 0;
    matchingProgressTracker.createdReferences = 0;
    matchingProgressTracker.errors = [];
    matchingProgressTracker.isComplete = false;
    matchingProgressTracker.isRunning = false;

    // Clear URL tracking for new process
    currentFileProcessedUrls.clear();
    currentFileExactMatches = 0;
    currentFileContainsMatches = 0;

    adultKeywordsLogger.info('Reset adult keywords matching progress tracker');
};

const setMatchingRunning = (running) => {
    matchingProgressTracker.isRunning = running;
    adultKeywordsLogger.info(`Set adult keywords matching running status to: ${running}`);
};

const getMatchingFiles = async () => {
    try {
        await ensureMatchDirectory();
        const files = await fs.promises.readdir(MATCH_DIR);
        return files.filter(file => file.endsWith('.csv'));
    } catch (error) {
        adultKeywordsLogger.error('Error reading match directory:', error);
        throw error;
    }
};

// Process a single record based on CODE
const processRecord = (record) => {
    try {
        const trimUrl = (url) => {
            if (!url) return '';
            return url
                .replace(/^(https?:\/\/)/i, '')
                .replace(/^www\./i, '')
                .replace(/^([^/]+).*?$/, '$1');
        };

        const cleanText = (text) => {
            if (!text) return '';
            return text.replace(/[\x00-\x1F\x7F-\x9F]/g, '')
                .replace(/\s+/g, ' ')
                .trim()
                .substring(0, 400);
        };

        // Get the URL from the first column
        const url = Object.values(record)[0];

        // Skip if URL is not a valid domain
        if (!isValidDomain(url)) {
            return null;
        }

        // Skip records with error or no data
        if (record.RESULT === 'Fetch error or no data found' || record.RESULT === 'not required') {
            const hasOtherData = Object.entries(record).some(([key, value]) =>
                key !== 'RESULT' && value && value.trim() !== ''
            );
            if (!hasOtherData) {
                return null;
            }
        }

        // Process the record based on CODE
        const processedRecord = {
            url: trimUrl(url),
            title: '',
            meta_description: '',
            keywords: ''
        };

        switch (record.CODE) {
            case '[TI]':
                processedRecord.title = cleanText(record.RESULT);
                break;
            case '[MD]':
                processedRecord.meta_description = cleanText(record.RESULT);
                break;
            case '[KW]':
                processedRecord.keywords = cleanText(record.RESULT);
                break;
        }

        return processedRecord;
    } catch (error) {
        adultKeywordsLogger.error(`Error processing record: ${error.message}`);
        return null;
    }
};

// Merge multiple records for the same URL
const mergeRecordsForSameUrl = (docs, filename) => {
    if (docs.length === 1) {
        return { ...docs[0], csv_source: filename };
    }

    const mergedDoc = {
        url: docs[0].url,
        title: '',
        meta_description: '',
        keywords: '',
        csv_source: filename
    };

    // Merge all fields from all records, taking the first non-empty value
    for (const doc of docs) {
        if (doc.title && !mergedDoc.title) mergedDoc.title = doc.title;
        if (doc.meta_description && !mergedDoc.meta_description) mergedDoc.meta_description = doc.meta_description;
        if (doc.keywords && !mergedDoc.keywords) mergedDoc.keywords = doc.keywords;
    }

    return mergedDoc;
};

// Check if text contains exact adult keywords
const checkExactMatch = (text) => {
    if (!text) return null;
    const lowerText = text.toLowerCase();
    const matches = [];

    for (const keyword of adultKeywords_exact_match) {
        const lowerKeyword = keyword.toLowerCase();

        if (lowerText.includes(lowerKeyword)) {
            const regex = new RegExp(`\\b${lowerKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
            if (regex.test(text)) {
                matches.push(keyword);
            }
        }
    }
    // checker for checkExactMatch 
    // If only one match found and it's "models", "massage", "exotic", or "adult", ignore it
    if (matches.length === 1) {
        const lowerMatch = matches[0].toLowerCase();
        if (lowerMatch === 'models' || lowerMatch === 'massage' || lowerMatch === 'exotic' || lowerMatch === 'adult') {
            return null;
        }
    }

    // Return the first match if any valid matches found
    return matches.length > 0 ? matches[0] : null;
};

// Check if text contains any adult keywords from contains list
const checkContainsMatch = (text) => {
    if (!text) return [];
    const lowerText = text.toLowerCase();
    const matches = [];

    for (const keyword of adultKeywords_contains) {
        const lowerKeyword = keyword.toLowerCase();

        if (lowerText.includes(lowerKeyword)) {
            const regex = new RegExp(`\\b${lowerKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
            if (regex.test(text)) {
                matches.push(keyword);
            }
        }

    }

    // checker for 
    // If only one match found and it's "models", "massage", "exotic", or "adult", ignore it
    if (matches.length === 1) {
        const lowerMatch = matches[0].toLowerCase();
        if (lowerMatch === 'models' || lowerMatch === 'massage' || lowerMatch === 'exotic' || lowerMatch === 'adult') {
            return [];
        }
    }

    return matches;
};

// Process batch of records - Core Logic
const processBatch = async (records, filename) => {
    try {
        if (!records || records.length === 0) return;

        // Memory check for VPS constraints
        const memUsage = process.memoryUsage();
        const memoryUsagePercent = memUsage.heapUsed / memUsage.heapTotal;

        if (memoryUsagePercent > MEMORY_THRESHOLD) {
            adultKeywordsLogger.warn(`High memory usage detected: ${Math.round(memoryUsagePercent * 100)}%. Forcing garbage collection.`);
            if (global.gc) {
                global.gc();
            }
        }

        // Records parameter is already an array of processed records from processFile
        const processedRecords = records;

        if (processedRecords.length === 0) return;

        // Group records by URL
        const urlMap = new Map();
        for (const record of processedRecords) {
            if (!urlMap.has(record.url)) {
                urlMap.set(record.url, []);
            }
            urlMap.get(record.url).push(record);
        }

        // Merge records for same URL
        const mergedRecords = [];
        for (const [url, docs] of urlMap) {
            const mergedDoc = mergeRecordsForSameUrl(docs, filename);
            mergedRecords.push(mergedDoc);
        }

        // Clear memory
        urlMap.clear();

        if (mergedRecords.length === 0) return;

        // Bulk lookup existing social scrape records
        const urls = mergedRecords.map(record => record.url);
        const existingSocialScrapeRecords = await SocialScrape.find({ url: { $in: urls } }).lean();
        const socialScrapeMap = new Map();
        existingSocialScrapeRecords.forEach(record => {
            socialScrapeMap.set(record.url, record);
        });

        // Process records according to your logic
        const exactMatchUpdates = [];
        const containsMatchReferences = [];

        // Track URLs that have been processed in this batch to avoid duplicate logging
        const processedUrlsInBatch = new Set();

        for (const record of mergedRecords) {
            const { url, title, meta_description, keywords } = record;

            // Skip if not in social scrape database
            if (!socialScrapeMap.has(url)) {
                continue;
            }

            // Check for exact matches first
            const titleExact = checkExactMatch(title);
            const descExact = checkExactMatch(meta_description);
            const keywordsExact = checkExactMatch(keywords);

            if (titleExact || descExact || keywordsExact) {
                // Exact match found - update social scrape record
                if (!processedUrlsInBatch.has(url) && !currentFileProcessedUrls.has(url)) {
                    processedUrlsInBatch.add(url);
                    currentFileProcessedUrls.add(url);
                    currentFileExactMatches++;
                }

                exactMatchUpdates.push({
                    updateOne: {
                        filter: { url: url },
                        update: {
                            $set: {
                                title: "Possible 18+ content – text / image removed",
                                meta_description: "Possible 18+ content – text / image removed",
                                is_adult_content: true
                            }
                        }
                    }
                });

                matchingProgressTracker.exactMatches++;
                matchingProgressTracker.updatedRecords++;
            } else {
                // Check for contains matches
                const titleContains = checkContainsMatch(title);
                const descContains = checkContainsMatch(meta_description);
                const keywordsContains = checkContainsMatch(keywords);

                if (titleContains.length > 0 || descContains.length > 0 || keywordsContains.length > 0) {
                    const allMatches = [...new Set([...titleContains, ...descContains, ...keywordsContains])];

                    if (!processedUrlsInBatch.has(url) && !currentFileProcessedUrls.has(url)) {
                        processedUrlsInBatch.add(url);
                        currentFileProcessedUrls.add(url);
                        currentFileContainsMatches++;
                    }

                    // Create reference data
                    const referenceData = {
                        url,
                        matched_keywords: allMatches,
                        match_type: 'contains',
                        csv_source: filename
                    };

                    if (titleContains.length > 0) referenceData.title = title;
                    if (descContains.length > 0) referenceData.meta_description = meta_description;
                    if (keywordsContains.length > 0) referenceData.keywords = keywords;

                    containsMatchReferences.push(referenceData);
                    matchingProgressTracker.containsMatches++;
                }
            }

            matchingProgressTracker.processed++;
        }

        // Execute bulk operations
        let updatedCount = 0;
        let referenceCount = 0;

        // Bulk update social scrape records for exact matches
        if (exactMatchUpdates.length > 0) {
            try {
                const updateResult = await SocialScrape.bulkWrite(exactMatchUpdates, {
                    ordered: false,
                    writeConcern: { w: 1 }
                });
                updatedCount = updateResult.modifiedCount;
            } catch (error) {
                adultKeywordsLogger.error('Error in bulk update of social scrape records:', error);
                // Fallback to individual updates
                for (const update of exactMatchUpdates) {
                    try {
                        await SocialScrape.updateOne(update.updateOne.filter, update.updateOne.update);
                        updatedCount++;
                    } catch (individualError) {
                        adultKeywordsLogger.error(`Individual update failed for URL: ${update.updateOne.filter.url}`, individualError);
                    }
                }
            }
        }

        // Bulk insert/update adult keywords references for contains matches
        if (containsMatchReferences.length > 0) {
            try {
                const referenceResult = await AdultKeywordsReference.bulkWrite(containsMatchReferences.map(ref => ({
                    updateOne: {
                        filter: { url: ref.url },
                        update: {
                            $set: {
                                ...ref,
                                updated_at: new Date()
                            }
                        },
                        upsert: true
                    }
                })), {
                    ordered: false,
                    writeConcern: { w: 1 }
                });
                referenceCount = referenceResult.upsertedCount + referenceResult.modifiedCount;
                matchingProgressTracker.createdReferences += referenceResult.upsertedCount;
            } catch (error) {
                adultKeywordsLogger.error('Error in bulk processing of adult keywords references:', error);
                // Fallback to individual operations
                for (const ref of containsMatchReferences) {
                    try {
                        await AdultKeywordsReference.updateOne(
                            { url: ref.url },
                            { $set: { ...ref, updated_at: new Date() } },
                            { upsert: true }
                        );
                        referenceCount++;
                        matchingProgressTracker.createdReferences++;
                    } catch (individualError) {
                        adultKeywordsLogger.error(`Individual reference operation failed for URL: ${ref.url}`, individualError);
                    }
                }
            }
        }

        // Clear memory
        exactMatchUpdates.length = 0;
        containsMatchReferences.length = 0;
        mergedRecords.length = 0;

        // Log batch results (essential for monitoring progress)
        adultKeywordsLogger.info(`Batch: ${processedRecords.length} records, ${updatedCount} updated, ${referenceCount} references`);

    } catch (error) {
        adultKeywordsLogger.error(`Error processing batch from ${filename}:`, error);
        matchingProgressTracker.errors.push({
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
};

// Process CSV file
const processFile = async (filePath) => {
    try {
        const filename = path.basename(filePath);

        // Clear tracking for new file
        clearCurrentFileTracking();

        matchingProgressTracker.currentFile = filename;

        let processed = 0;
        let currentBatch = [];
        let skippedLines = 0;

        // Reset progress for new file
        matchingProgressTracker.processed = 0;
        matchingProgressTracker.exactMatches = 0;
        matchingProgressTracker.containsMatches = 0;
        matchingProgressTracker.updatedRecords = 0;
        matchingProgressTracker.createdReferences = 0;
        matchingProgressTracker.errors = [];

        return new Promise((resolve, reject) => {
            const parser = csv.parse({
                columns: true,
                skip_empty_lines: true,
                relax_column_count: true,
                relax_quotes: true,
                highWaterMark: 1024 * 1024
            });

            // Add timeout to prevent infinite processing
            const processingTimeout = setTimeout(() => {
                adultKeywordsLogger.error(`Processing timeout for ${filename} after 30 minutes`);
                reject(new Error(`Processing timeout for ${filename}`));
            }, 30 * 60 * 1000);

            parser.on('readable', async () => {
                let record;

                while ((record = parser.read()) !== null) {
                    try {
                        // Skip status code records that don't contain content we need
                        if (record.CODE === '[SC]' || record.CODE === '[EM]' || record.CODE === '[FB]' || record.CODE === '[LK]' || record.CODE === '[TW]' || record.CODE === '[YT]') {
                            continue;
                        }

                        const processedRecord = processRecord(record);
                        if (processedRecord) {
                            currentBatch.push(processedRecord);
                            processed++;
                            matchingProgressTracker.processed = processed;

                            // Progress logging for large files (every 10,000 records)
                            if (processed % 10000 === 0) {
                                adultKeywordsLogger.info(`Progress: ${filename} - ${processed} records processed`);
                            }

                            // Process batch immediately when we have enough records
                            if (currentBatch.length >= BATCH_SIZE) {
                                // Process the current batch and clear it
                                await processBatch([...currentBatch], filename);
                                currentBatch = [];
                            }
                        }
                    } catch (error) {
                        skippedLines++;
                        matchingProgressTracker.errors.push({
                            filename,
                            error: `Skipped malformed line: ${error.message}`
                        });
                    }
                }
            });

            parser.on('end', async () => {
                try {
                    clearTimeout(processingTimeout);

                    // Process remaining records in the final batch
                    if (currentBatch.length > 0) {
                        await processBatch([...currentBatch], filename);
                    }

                    // Memory cleanup after file processing
                    if (global.gc) {
                        global.gc();
                    }

                    // Clear current file tracking to free memory
                    clearCurrentFileTracking();

                    // Log file completion with unique matches summary
                    const uniqueExactMatches = currentFileExactMatches;
                    const uniqueContainsMatches = currentFileContainsMatches;

                    adultKeywordsLogger.info(`Completed: ${filename} - ${processed} records, ${skippedLines} skipped, ${uniqueExactMatches} unique exact matches, ${uniqueContainsMatches} unique contains matches`);

                    // Move completed file to completed_date folder
                    await moveCompletedFile(filePath, filename);

                    resolve({ filename, processed });
                } catch (error) {
                    clearTimeout(processingTimeout);
                    reject(error);
                }
            });

            parser.on('error', (error) => {
                clearTimeout(processingTimeout);
                const errorMessage = `CSV parsing error: ${error.message}`;
                adultKeywordsLogger.error(`Error in ${filename}: ${errorMessage}`);
                skippedLines++;
                matchingProgressTracker.errors.push({
                    filename,
                    error: errorMessage
                });
            });

            fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })
                .pipe(parser);
        });

    } catch (error) {
        adultKeywordsLogger.error(`Error processing file ${filePath}:`, error);
        throw error;
    }
};

// Start adult keywords matching process
const startMatching = async () => {
    try {
        if (matchingProgressTracker.isRunning) {
            throw new Error('Adult keywords matching is already running. Please wait for it to complete.');
        }

        const files = await getMatchingFiles();

        if (files.length === 0) {
            throw new Error('No CSV files found in match_adult_keywords directory');
        }

        // Clean up old completed folders before starting
        await cleanupOldCompletedFolders();

        resetMatchingProgress();
        setMatchingRunning(true);

        adultKeywordsLogger.info('Starting adult keywords matching', {
            filesCount: files.length,
            files: files,
            batchSize: BATCH_SIZE
        });

        processFiles(files).catch(error => {
            console.error('Error processing files for adult keywords matching:', error);
            setMatchingRunning(false);
        });

        return {
            success: true,
            message: 'Adult keywords matching started',
            files: files
        };
    } catch (error) {
        adultKeywordsLogger.error('Error starting adult keywords matching:', error);
        throw error;
    }
};

// Stop adult keywords matching process
const stopMatching = async () => {
    try {
        if (!matchingProgressTracker.isRunning) {
            return {
                success: false,
                message: 'Adult keywords matching is not currently running'
            };
        }

        setMatchingRunning(false);
        matchingProgressTracker.isComplete = true;

        adultKeywordsLogger.info('Adult keywords matching stopped by user');

        return {
            success: true,
            message: 'Adult keywords matching stopped successfully'
        };
    } catch (error) {
        adultKeywordsLogger.error('Error stopping adult keywords matching:', error);
        throw error;
    }
};

// Process multiple files
const processFiles = async (files) => {
    try {
        adultKeywordsLogger.info(`Processing ${files.length} files for adult keywords matching`);

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            try {
                adultKeywordsLogger.info(`File ${i + 1}/${files.length}: ${file}`);

                const filePath = path.join(MATCH_DIR, file);
                await processFile(filePath);

                adultKeywordsLogger.info(`Completed file ${i + 1}/${files.length}: ${file}`);

                if (!matchingProgressTracker.isRunning) {
                    adultKeywordsLogger.info('Adult keywords matching was stopped, stopping file processing');
                    break;
                }
            } catch (error) {
                adultKeywordsLogger.error(`Error processing file ${i + 1}/${files.length} (${file}):`, error);
                matchingProgressTracker.errors.push({
                    error: error.message,
                    file: file,
                    timestamp: new Date().toISOString()
                });
                continue;
            }
        }

        // Mark overall matching as complete
        matchingProgressTracker.isComplete = true;
        matchingProgressTracker.currentFile = null;
        setMatchingRunning(false);

        // Log completion summary
        adultKeywordsLogger.info('Adult keywords matching completed', {
            filesProcessed: files.length,
            exactMatches: matchingProgressTracker.exactMatches,
            containsMatches: matchingProgressTracker.containsMatches,
            updatedRecords: matchingProgressTracker.updatedRecords,
            createdReferences: matchingProgressTracker.createdReferences,
            errors: matchingProgressTracker.errors.length
        });

    } catch (error) {
        adultKeywordsLogger.error('Error in processFiles for adult keywords matching:', error);
        matchingProgressTracker.errors.push({
            error: error.message,
            timestamp: new Date().toISOString()
        });
        setMatchingRunning(false);
        throw error;
    }
};

// Get matching progress
const getMatchingProgress = () => {
    return { ...matchingProgressTracker };
};

// Get statistics
const getStats = async () => {
    try {
        const totalReferences = await AdultKeywordsReference.countDocuments();
        const unprocessedReferences = await AdultKeywordsReference.countDocuments({ processed: false });
        const exactMatches = await AdultKeywordsReference.countDocuments({ match_type: 'exact' });
        const containsMatches = await AdultKeywordsReference.countDocuments({ match_type: 'contains' });

        return {
            totalReferences,
            unprocessedReferences,
            exactMatches,
            containsMatches,
            currentProgress: matchingProgressTracker
        };
    } catch (error) {
        adultKeywordsLogger.error('Error getting adult keywords stats:', error);
        throw error;
    }
};

// Get all references
const getReferences = async () => {
    try {
        return await AdultKeywordsReference.find().sort({ created_at: -1 });
    } catch (error) {
        adultKeywordsLogger.error('Error getting adult keywords references:', error);
        throw error;
    }
};

// Get paginated references
const getPaginatedReferences = async (page = 1, limit = 50, matchType = null, processed = null) => {
    try {
        const skip = (page - 1) * limit;
        const filter = {};

        if (matchType) {
            filter.match_type = matchType;
        }

        if (processed !== null) {
            filter.processed = processed;
        }

        const references = await AdultKeywordsReference.find(filter)
            .sort({ created_at: -1 })
            .skip(skip)
            .limit(limit);

        const total = await AdultKeywordsReference.countDocuments(filter);

        return {
            references,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit)
            }
        };
    } catch (error) {
        adultKeywordsLogger.error('Error getting paginated adult keywords references:', error);
        throw error;
    }
};

// Bulk process references
const bulkProcessReferences = async (recordIds, isAdultContent) => {
    try {
        adultKeywordsLogger.info('Starting bulk process for references', {
            recordCount: recordIds.length,
            isAdultContent: isAdultContent
        });

        let processed = 0;
        let updated = 0;

        const references = await AdultKeywordsReference.find({ _id: { $in: recordIds } });

        if (references.length === 0) {
            throw new Error('No references found with the provided IDs');
        }

        const processedUrls = [];

        for (const reference of references) {
            try {
                if (isAdultContent) {
                    const updateResult = await SocialScrape.updateMany(
                        { url: reference.url },
                        {
                            $set: {
                                title: "Possible 18+ content – text / image removed",
                                meta_description: "Possible 18+ content – text / image removed",
                                is_adult_content: true
                            }
                        }
                    );

                    if (updateResult.modifiedCount > 0) {
                        updated++;
                    }
                }

                await AdultKeywordsReference.updateOne(
                    { _id: reference._id },
                    {
                        $set: {
                            processed: true,
                            processed_at: new Date(),
                            updated_at: new Date()
                        }
                    }
                );

                processedUrls.push(reference.url);
                processed++;
            } catch (error) {
                adultKeywordsLogger.error(`Error processing reference ${reference._id}:`, error);
            }
        }

        adultKeywordsLogger.info('Completed bulk process for references', {
            totalRecords: recordIds.length,
            processed: processed,
            updated: updated,
            isAdultContent: isAdultContent,
            processedUrls: processedUrls // Log all processed URLs here
        });

        return {
            message: `Successfully processed ${processed} references${isAdultContent ? ` and updated ${updated} social scrape records` : ''}`,
            processed: processed,
            updated: updated
        };

    } catch (error) {
        adultKeywordsLogger.error('Error in bulk process references:', error);
        throw error;
    }
};

// ============================================================================
// OpenAI Text-Only NSFW / Adult Classification Pipeline (gpt-6-luna)
// ============================================================================

const OPENAI_USAGE_FILE = '/home/dev/logs/adult_keywords_openai_usage.json';

const getUnprocessedOpenAiFilter = () => ({
    processed: false,
    $or: [{ ai_status: 'unprocessed' }, { ai_status: { $exists: false } }, { ai_status: null }]
});

const getDefaultOpenAiPrompt = () => (
    'Analyze the provided website URL, Title, Description, Keywords, and Matched Keywords to rate content maturity / NSFW risk on a strict integer scale from 0 to 10:\n' +
    '* 0 to 3: Safe for Work (normal commercial, news, educational, or false-positive substring match).\n' +
    '* 4 to 7: Borderline / Gray Area (dating, swimwear/lingerie retail, adult health, or unclear mature themes).\n' +
    '* 8 to 10: High NSFW / Adult Only (erotica, explicit sexual services, escort, pornography, 18+ adult entertainment).\n' +
    'Output strictly valid JSON: { "results": [ { "url": string, "score": integer } ] }\n' +
    'Do not include markdown, explanations, or extra fields.'
);

/** Cast 0-10 integer/string score ("8" or "8/10") and map into safe / borderline / nsfw tier. */
const parseNsfwScoreAndTier = (item) => {
    if (!item || typeof item !== 'object') return null;
    const raw = item.score ?? item.nsfw_score ?? item.ai_score ?? item.rating;
    if (raw === null || raw === undefined || raw === '') return null;
    let num = typeof raw === 'number' ? raw : parseInt(String(raw).trim().split('/')[0], 10);
    if (!Number.isFinite(num) || Number.isNaN(num)) return null;
    num = Math.round(num);
    if (num < 0 || num > 10) return null;
    const tier = num >= 8 ? 'nsfw' : num >= 4 ? 'borderline' : 'safe';
    return { score: num, tier };
};

const cleanRecordForOpenAi = (r) => {
    const item = { url: r.url };
    if (r.title) item.title = String(r.title).trim().slice(0, 180);
    const desc = r.meta_description || r.meta_desc || '';
    if (desc) item.meta_desc = String(desc).trim().slice(0, 250);
    const matched = Array.isArray(r.matched_keywords)
        ? r.matched_keywords.join(', ')
        : String(r.matched_keywords || '').trim();
    if (matched) item.matched_keywords = matched.slice(0, 100);
    if (r.keywords) item.keywords = String(r.keywords).trim().slice(0, 150);
    return item;
};

const loadOpenAiUsageState = () => {
    try {
        if (fs.existsSync(OPENAI_USAGE_FILE)) {
            return JSON.parse(fs.readFileSync(OPENAI_USAGE_FILE, 'utf8'));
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
};

const saveOpenAiUsageState = (state) => {
    try {
        const dir = path.dirname(OPENAI_USAGE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(OPENAI_USAGE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch {}
};

const getActiveOpenAiPrompt = (overridePrompt) => {
    const defaultPrompt = getDefaultOpenAiPrompt();
    if (overridePrompt && String(overridePrompt).trim()) {
        return String(overridePrompt).trim();
    }
    const state = loadOpenAiUsageState();
    if (state.customPrompt && String(state.customPrompt).trim()) {
        return String(state.customPrompt).trim();
    }
    return defaultPrompt;
};

const saveOpenAiPrompt = async ({ systemPrompt, resetToDefault = false }) => {
    const state = loadOpenAiUsageState();
    const defaultPrompt = getDefaultOpenAiPrompt();
    if (resetToDefault || !systemPrompt || String(systemPrompt).trim() === defaultPrompt) {
        state.customPrompt = null;
    } else {
        state.customPrompt = String(systemPrompt).trim();
    }
    saveOpenAiUsageState(state);
    return {
        success: true,
        systemPrompt: state.customPrompt || defaultPrompt,
        defaultSystemPrompt: defaultPrompt,
        isCustomPrompt: Boolean(state.customPrompt),
        message: resetToDefault ? 'Restored default NSFW system prompt.' : 'Saved custom NSFW system prompt.'
    };
};

const getOpenAiStats = async () => {
    const [
        unprocessedCount,
        aiNsfwCount,
        aiBorderlineCount,
        aiSafeCount,
        retryBadCount,
        totalAiCompleted
    ] = await Promise.all([
        AdultKeywordsReference.countDocuments(getUnprocessedOpenAiFilter()),
        AdultKeywordsReference.countDocuments({ processed: false, ai_status: 'completed', ai_tier: 'nsfw' }),
        AdultKeywordsReference.countDocuments({ processed: false, ai_status: 'completed', ai_tier: 'borderline' }),
        AdultKeywordsReference.countDocuments({ processed: false, ai_status: 'completed', ai_tier: 'safe' }),
        AdultKeywordsReference.countDocuments({ ai_status: 'retry_bad' }),
        AdultKeywordsReference.countDocuments({ ai_status: 'completed' })
    ]);

    const usage = loadOpenAiUsageState();
    const defaultSystemPrompt = getDefaultOpenAiPrompt();
    const systemPrompt = usage.customPrompt && String(usage.customPrompt).trim()
        ? String(usage.customPrompt).trim()
        : defaultSystemPrompt;

    return {
        unprocessedCount,
        aiNsfwCount,
        aiBorderlineCount,
        aiSafeCount,
        retryBadCount,
        totalAiCompleted,
        usage,
        systemPrompt,
        defaultSystemPrompt,
        isCustomPrompt: Boolean(usage.customPrompt && String(usage.customPrompt).trim())
    };
};

const resetOpenAiResults = async ({ resetPrompt = false } = {}) => {
    const now = new Date();
    const res = await AdultKeywordsReference.updateMany(
        {
            $or: [
                { ai_status: { $in: ['completed', 'retry_bad'] } },
                { ai_score: { $ne: null } },
                { ai_checked_at: { $ne: null } }
            ]
        },
        {
            $set: {
                ai_status: 'unprocessed',
                ai_score: null,
                ai_tier: null,
                ai_confidence_reason: '',
                ai_checked_at: null,
                processed: false,
                processed_at: null,
                action_taken: 'pending',
                updated_at: now
            }
        }
    );

    const state = loadOpenAiUsageState();
    state.totalPromptTokens = 0;
    state.totalCompletionTokens = 0;
    state.totalCostUsd = 0;
    state.batchesRun = 0;
    state.lastRunAt = null;
    state.syncedBatches = [];
    if (resetPrompt) {
        state.customPrompt = null;
    }
    saveOpenAiUsageState(state);

    return {
        success: true,
        resetCount: res.modifiedCount || 0,
        message: `Cleared ${res.modifiedCount || 0} NSFW AI test result(s) back to Pending Queue.`
    };
};

const importOpenAiCsv = async ({ rows }) => {
    const ops = [];
    const now = new Date();
    for (const r of rows) {
        const url = String(r.url || r.domain || '').trim();
        if (!url) continue;

        const title = String(r.title || '').trim();
        const metaDesc = String(r.meta_desc || r.meta_description || '').trim();
        const keywords = String(r.keywords || '').trim();
        const rawMatched = String(r.matched_keywords || '').trim();
        const matchedArr = rawMatched
            ? rawMatched.split(/[;,]/).map((k) => k.trim()).filter(Boolean)
            : [];

        ops.push({
            updateOne: {
                filter: { url },
                update: {
                    $set: {
                        ...(title ? { title } : {}),
                        ...(metaDesc ? { meta_description: metaDesc } : {}),
                        ...(keywords ? { keywords } : {}),
                        ...(matchedArr.length ? { matched_keywords: matchedArr } : {}),
                        updated_at: now
                    },
                    $setOnInsert: {
                        match_type: r.match_type === 'exact' ? 'exact' : 'contains',
                        csv_source: 'manual_openai_csv',
                        processed: false,
                        action_taken: 'pending',
                        ai_status: 'unprocessed',
                        created_at: now
                    }
                },
                upsert: true
            }
        });
    }

    if (!ops.length) {
        return { success: true, upserted: 0, modified: 0 };
    }

    const res = await AdultKeywordsReference.bulkWrite(ops, { ordered: false });
    return {
        success: true,
        upserted: res.upsertedCount || 0,
        modified: res.modifiedCount || 0,
        matched: res.matchedCount || 0
    };
};

const importOpenAiResults = async ({ results, usage }) => {
    if (!Array.isArray(results) || !results.length) {
        return { success: true, updatedCount: 0, nsfwCount: 0, borderlineCount: 0, safeCount: 0, retryCount: 0 };
    }

    const now = new Date();
    const ops = [];
    let nsfwCount = 0;
    let borderlineCount = 0;
    let safeCount = 0;
    let retryCount = 0;

    for (const item of results) {
        const url = String(item.url || item.domain || '').trim();
        if (!url) continue;

        const parsed = parseNsfwScoreAndTier(item);
        if (parsed) {
            if (parsed.tier === 'nsfw') nsfwCount++;
            else if (parsed.tier === 'borderline') borderlineCount++;
            else safeCount++;

            ops.push({
                updateMany: {
                    filter: { url },
                    update: {
                        $set: {
                            ai_status: 'completed',
                            ai_score: parsed.score,
                            ai_tier: parsed.tier,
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
                updateMany: {
                    filter: { url },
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
        await AdultKeywordsReference.bulkWrite(ops, { ordered: false });
    }

    let addedCostUsd = 0;
    let addedTokens = 0;
    let usageAlreadyRecorded = false;
    if (usage && (Number(usage.promptTokens) > 0 || Number(usage.completionTokens) > 0)) {
        const pTok = Math.max(0, Number(usage.promptTokens) || 0);
        const cTok = Math.max(0, Number(usage.completionTokens) || 0);
        const batchKey = usage.batchKey ? String(usage.batchKey) : '';
        const usageState = loadOpenAiUsageState();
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
            saveOpenAiUsageState(usageState);
        }
    }

    return {
        success: true,
        updatedCount: ops.length,
        nsfwCount,
        borderlineCount,
        safeCount,
        retryCount,
        addedTokens,
        addedCostUsd,
        usageAlreadyRecorded,
        message: `Synced ${ops.length} NSFW AI result(s): ${nsfwCount} NSFW (8-10), ${borderlineCount} Borderline (4-7), ${safeCount} Safe (0-3), ${retryCount} Retry.`
    };
};

const previewOpenAiBatch = async ({ batchSize = 100, customPrompt = '' }) => {
    const records = await AdultKeywordsReference.find(getUnprocessedOpenAiFilter())
        .sort({ created_at: 1 })
        .limit(batchSize)
        .lean();

    const activePrompt = getActiveOpenAiPrompt(customPrompt);
    const promptTokenPerCall = Math.ceil(activePrompt.length / 3.8);
    const cleanedItems = records.map((r) => cleanRecordForOpenAi(r));
    const jsonString = JSON.stringify(cleanedItems);
    const estInputTokens = Math.ceil(jsonString.length / 3.8) + Math.ceil(cleanedItems.length / 25) * promptTokenPerCall;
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
};

const callOpenAiChatMini = async (batchItems, customPrompt = '') => {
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

    let systemPrompt = getActiveOpenAiPrompt(customPrompt);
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
};

const processOpenAiBatch = async ({ batchSize = 100, customPrompt = '' }) => {
    const records = await AdultKeywordsReference.find(getUnprocessedOpenAiFilter())
        .sort({ created_at: 1 })
        .limit(batchSize)
        .lean();

    if (!records.length) {
        return {
            success: true,
            processedCount: 0,
            nsfwCount: 0,
            borderlineCount: 0,
            safeCount: 0,
            retryBadCount: 0,
            promptTokens: 0,
            completionTokens: 0,
            costUsd: 0,
            message: 'No unprocessed records remaining in the NSFW AI queue.'
        };
    }

    const CHUNK_SIZE = 25;
    let promptTokens = 0;
    let completionTokens = 0;
    let nsfwCount = 0;
    let borderlineCount = 0;
    let safeCount = 0;
    let retryBadCount = 0;
    const bulkOps = [];
    const now = new Date();

    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
        const slice = records.slice(i, i + CHUNK_SIZE);
        const cleanedSlice = slice.map((r) => cleanRecordForOpenAi(r));

        try {
            const { usage, results } = await callOpenAiChatMini(cleanedSlice, customPrompt);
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
                const parsed = parseNsfwScoreAndTier(verdict);

                if (parsed) {
                    if (parsed.tier === 'nsfw') nsfwCount++;
                    else if (parsed.tier === 'borderline') borderlineCount++;
                    else safeCount++;

                    bulkOps.push({
                        updateOne: {
                            filter: { _id: rec._id },
                            update: {
                                $set: {
                                    ai_status: 'completed',
                                    ai_score: parsed.score,
                                    ai_tier: parsed.tier,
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
        await AdultKeywordsReference.bulkWrite(bulkOps, { ordered: false });
    }

    const costUsd = (promptTokens / 1_000_000) * 0.15 + (completionTokens / 1_000_000) * 0.60;
    const usageState = loadOpenAiUsageState();
    usageState.totalPromptTokens = (usageState.totalPromptTokens || 0) + promptTokens;
    usageState.totalCompletionTokens = (usageState.totalCompletionTokens || 0) + completionTokens;
    usageState.totalCostUsd = Number(((usageState.totalCostUsd || 0) + costUsd).toFixed(6));
    usageState.batchesRun = (usageState.batchesRun || 0) + 1;
    usageState.lastRunAt = now.toISOString();
    saveOpenAiUsageState(usageState);

    return {
        success: true,
        processedCount: records.length,
        nsfwCount,
        borderlineCount,
        safeCount,
        retryBadCount,
        promptTokens,
        completionTokens,
        costUsd: Number(costUsd.toFixed(6)),
        message: `Processed ${records.length} records: ${nsfwCount} NSFW (8-10), ${borderlineCount} Borderline (4-7), ${safeCount} Safe (0-3), ${retryBadCount} Retry ($${costUsd.toFixed(5)} USD).`
    };
};

const buildOpenAiFilterQuery = (filter, { includeProcessed = false } = {}) => {
    const query = {};
    if (filter === 'ai_nsfw') {
        if (!includeProcessed) query.processed = false;
        query.ai_status = 'completed';
        query.ai_tier = 'nsfw';
    } else if (filter === 'ai_borderline') {
        if (!includeProcessed) query.processed = false;
        query.ai_status = 'completed';
        query.ai_tier = 'borderline';
    } else if (filter === 'ai_safe') {
        if (!includeProcessed) query.processed = false;
        query.ai_status = 'completed';
        query.ai_tier = 'safe';
    } else if (filter === 'retry_bad') {
        query.ai_status = 'retry_bad';
    } else if (filter === 'unprocessed') {
        return getUnprocessedOpenAiFilter();
    } else {
        query.ai_status = { $in: ['completed', 'retry_bad'] };
    }
    return query;
};

const getOpenAiResults = async ({ page = 1, limit = 50, filter = 'all_checked', search = '' }) => {
    const query = buildOpenAiFilterQuery(filter);

    if (search && String(search).trim()) {
        const q = String(search).trim();
        const searchOr = [
            { url: { $regex: q, $options: 'i' } },
            { title: { $regex: q, $options: 'i' } },
            { matched_keywords: { $regex: q, $options: 'i' } },
            { keywords: { $regex: q, $options: 'i' } }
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
        AdultKeywordsReference.find(query)
            .sort({ ai_checked_at: -1, created_at: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        AdultKeywordsReference.countDocuments(query)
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
};

const applyOpenAiVerdicts = async ({ action, recordIds }) => {
    const now = new Date();
    const hasRecordIds = Array.isArray(recordIds) && recordIds.length > 0;

    // 1) Staged Move between AI NSFW / Borderline / Safe (does NOT touch SocialScrape)
    const moveTierMap = {
        move_to_nsfw: 'nsfw',
        move_to_borderline: 'borderline',
        move_to_safe: 'safe'
    };
    if (moveTierMap[action]) {
        if (!hasRecordIds) {
            throw new Error('recordIds array is required to move records between NSFW tiers.');
        }
        const targetTier = moveTierMap[action];
        const res = await AdultKeywordsReference.updateMany(
            { _id: { $in: recordIds } },
            {
                $set: {
                    ai_status: 'completed',
                    ai_tier: targetTier,
                    processed: false,
                    processed_at: null,
                    action_taken: 'pending',
                    updated_at: now
                }
            }
        );
        const label = targetTier === 'nsfw' ? 'AI NSFW' : targetTier === 'borderline' ? 'AI Borderline' : 'AI Safe';
        return {
            success: true,
            updatedCount: res.modifiedCount || 0,
            message: `Moved ${res.modifiedCount || 0} record(s) to ${label}.`
        };
    }

    // 1b) Flag staged AI Borderline (4-7) records as Mature in SocialScrape (preserves title, meta_description, keywords, tags)
    if (action === 'mark_mature_borderline') {
        const filter = {
            processed: false,
            ai_status: 'completed',
            ai_tier: 'borderline'
        };
        if (hasRecordIds) filter._id = { $in: recordIds };

        let count = 0;
        const BATCH = 2000;
        while (true) {
            const batch = await AdultKeywordsReference.find(filter).limit(BATCH).select('_id url').lean();
            if (!batch.length) break;
            const urls = batch.map((b) => b.url);
            const ids = batch.map((b) => b._id);

            await SocialScrape.updateMany(
                { url: { $in: urls } },
                {
                    $set: {
                        is_mature: true
                    }
                }
            );
            await AdultKeywordsReference.updateMany(
                { _id: { $in: ids } },
                { $set: { processed: true, processed_at: now, action_taken: 'marked_mature', updated_at: now } }
            );
            count += batch.length;
        }

        return {
            success: true,
            updatedCount: count,
            message: `Flagged ${count} AI BORDERLINE record(s) as Mature in SocialScrape (title, meta, and tags preserved).`
        };
    }

    // 2) Flag staged AI NSFW (8-10) or Borderline (4-7) records as Adult Content in SocialScrape
    const markAdultTierMap = {
        mark_adult_nsfw: 'nsfw',
        mark_adult_borderline: 'borderline'
    };
    if (markAdultTierMap[action]) {
        const targetTier = markAdultTierMap[action];
        const filter = {
            processed: false,
            ai_status: 'completed',
            ai_tier: targetTier
        };
        if (hasRecordIds) filter._id = { $in: recordIds };

        let count = 0;
        const BATCH = 2000;
        while (true) {
            const batch = await AdultKeywordsReference.find(filter).limit(BATCH).select('_id url').lean();
            if (!batch.length) break;
            const urls = batch.map((b) => b.url);
            const ids = batch.map((b) => b._id);

            await SocialScrape.updateMany(
                { url: { $in: urls } },
                {
                    $set: {
                        title: 'Possible 18+ content – text / image removed',
                        meta_description: 'Possible 18+ content – text / image removed',
                        is_adult_content: true
                    }
                }
            );
            await AdultKeywordsReference.updateMany(
                { _id: { $in: ids } },
                { $set: { processed: true, processed_at: now, action_taken: 'marked_adult', updated_at: now } }
            );
            count += batch.length;
        }

        return {
            success: true,
            updatedCount: count,
            message: `Flagged ${count} AI ${targetTier.toUpperCase()} record(s) as 18+ Adult Content in SocialScrape.`
        };
    }

    // 3) Dismiss staged AI Safe (0-3) records as non-adult (does NOT censor SocialScrape)
    if (action === 'dismiss_safe') {
        const filter = {
            processed: false,
            ai_status: 'completed',
            ai_tier: 'safe'
        };
        if (hasRecordIds) filter._id = { $in: recordIds };

        const res = await AdultKeywordsReference.updateMany(
            filter,
            { $set: { processed: true, processed_at: now, action_taken: 'marked_safe', updated_at: now } }
        );

        return {
            success: true,
            updatedCount: res.modifiedCount || 0,
            message: `Approved ${res.modifiedCount || 0} AI Safe (0-3) record(s) as clean (no SocialScrape changes).`
        };
    }

    if (action === 'requeue_retry_bad') {
        const filter = { ai_status: 'retry_bad' };
        if (hasRecordIds) filter._id = { $in: recordIds };
        const res = await AdultKeywordsReference.updateMany(
            filter,
            {
                $set: {
                    ai_status: 'unprocessed',
                    ai_score: null,
                    ai_tier: null,
                    ai_confidence_reason: '',
                    ai_checked_at: null,
                    processed: false,
                    processed_at: null,
                    action_taken: 'pending',
                    updated_at: now
                }
            }
        );
        return {
            success: true,
            updatedCount: res.modifiedCount || 0,
            message: `Re-queued ${res.modifiedCount || 0} record(s) from Retry/Bad list back to Pending NSFW queue.`
        };
    }

    if (action === 'delete_retry_bad') {
        const filter = { ai_status: 'retry_bad' };
        if (hasRecordIds) filter._id = { $in: recordIds };
        const res = await AdultKeywordsReference.deleteMany(filter);
        return {
            success: true,
            updatedCount: res.deletedCount || 0,
            message: `Removed ${res.deletedCount || 0} Retry/Bad record(s) from the NSFW queue.`
        };
    }

    throw new Error('Unsupported action');
};

const exportOpenAiData = async ({ filter = 'all_checked', format = 'csv', limit = 50000 }) => {
    const query = buildOpenAiFilterQuery(filter, { includeProcessed: true });

    const sort = filter === 'unprocessed' ? { created_at: 1 } : { ai_checked_at: -1, created_at: 1 };
    const rows = await AdultKeywordsReference.find(query)
        .sort(sort)
        .limit(limit)
        .lean();

    if (format === 'jsonl') {
        const CHUNK = 25;
        const jsonlLines = [];
        let systemPrompt = getActiveOpenAiPrompt();
        if (!/json/i.test(systemPrompt)) {
            systemPrompt += '\nOutput strictly valid JSON: { "results": [ { "url": string, "score": integer } ] }';
        }
        const modelName = 'gpt-6-luna';
        const isReasoningModel = /gpt-6|o1|o3/i.test(modelName);
        for (let i = 0; i < rows.length; i += CHUNK) {
            const slice = rows.slice(i, i + CHUNK).map((r) => cleanRecordForOpenAi(r));
            const bodyObj = {
                model: modelName,
                max_completion_tokens: Math.min(4000, Math.max(1200, slice.length * 100)),
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: JSON.stringify(slice) }
                ]
            };
            if (!isReasoningModel) {
                bodyObj.temperature = 0;
            }
            const reqObj = {
                custom_id: `batch_nsfw_adult_${i / CHUNK + 1}`,
                method: 'POST',
                url: '/v1/chat/completions',
                body: bodyObj
            };
            jsonlLines.push(JSON.stringify(reqObj));
        }
        return {
            content: jsonlLines.join('\n'),
            filename: `openai_batch_nsfw_adult_${rows.length}.jsonl`,
            contentType: 'application/jsonl; charset=utf-8'
        };
    }

    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvLines = ['url,matched_keywords,ai_score,ai_tier,ai_status,title,meta_desc,keywords,checked_at'];
    for (const r of rows) {
        csvLines.push(
            [
                esc(r.url),
                esc((r.matched_keywords || []).join('; ')),
                esc(r.ai_score ?? ''),
                esc(r.ai_tier || ''),
                esc(r.ai_status || 'unprocessed'),
                esc(r.title || ''),
                esc(r.meta_description || ''),
                esc(r.keywords || ''),
                esc(r.ai_checked_at ? new Date(r.ai_checked_at).toISOString() : '')
            ].join(',')
        );
    }
    return {
        content: csvLines.join('\n'),
        filename: `nsfw_adult_openai_${filter}.csv`,
        contentType: 'text/csv; charset=utf-8'
    };
};

module.exports = {
    AdultKeywordsService: {
        startMatching,
        stopMatching,
        getMatchingProgress,
        getStats,
        getReferences,
        getPaginatedReferences,
        bulkProcessReferences,
        getCompletedFilesStats,
        getOpenAiStats,
        resetOpenAiResults,
        saveOpenAiPrompt,
        importOpenAiCsv,
        importOpenAiResults,
        previewOpenAiBatch,
        processOpenAiBatch,
        getOpenAiResults,
        applyOpenAiVerdicts,
        exportOpenAiData
    },
    matchingProgressTracker,
    resetMatchingProgress,
    setMatchingRunning,
    checkExactMatch,
    checkContainsMatch
};