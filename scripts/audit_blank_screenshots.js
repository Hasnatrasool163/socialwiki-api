/**
 * Lightweight Background Auditor for Saved Screenshots (Max <512MB RAM)
 * Scans web_postalwiki.screenshot_urls across IDrive e2 S3 buckets (img1..img17),
 * checks each WebP using the upgraded BlankDetector (256x256 normalized sRGB + dominantColorRatio),
 * and appends blank/corrupt/missing URLs to:
 *   - /home/dev/logs/blank_screenshots_review.csv
 *   - /home/dev/logs/blank_urls_only.txt
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const sharp = require('sharp');

// Keep native libvips memory strictly minimal (<50MB native heap)
sharp.cache(false);
sharp.concurrency(1);

const SAMPLE_SIZE = 256;
const LOG_DIR = '/home/dev/logs';
const CSV_PATH = path.join(LOG_DIR, 'blank_screenshots_review.csv');
const TXT_PATH = path.join(LOG_DIR, 'blank_urls_only.txt');
const STATE_PATH = path.join(LOG_DIR, 'blank_audit_state.json');

const BATCH_SIZE = 200;
const CONCURRENCY = 5;

const s3 = new S3Client({
  endpoint: process.env.IDRIVE_ENDPOINT || 'https://p2b6.ldn.idrivee2-37.com',
  region: process.env.IDRIVE_REGION || 'eu-west-2',
  credentials: {
    accessKeyId: process.env.IDRIVE_ACCESS_KEY_ID,
    secretAccessKey: process.env.IDRIVE_SECRET_ACCESS_KEY
  },
  forcePathStyle: true
});

class BlankDetector {
  static async check(buffer, options = {}) {
    const stdevThreshold = options.stdevThreshold ?? 4.0;
    const minKbReview = options.minKbReview ?? 15;
    const dominantThreshold = options.dominantThreshold ?? 0.992;
    const colorTolerance = options.colorTolerance ?? 10;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { isBlank: true, isCorrupt: true, reason: 'empty_buffer', sizeBytes: 0, dominantRatio: 1 };
    }

    const sizeBytes = buffer.length;
    try {
      const pipeline = sharp(buffer)
        .flatten({ background: '#ffffff' })
        .removeAlpha()
        .toColourspace('srgb')
        .resize(SAMPLE_SIZE, SAMPLE_SIZE, { fit: 'fill', kernel: 'nearest' });

      const [stats, { data, info }] = await Promise.all([
        pipeline.clone().stats(),
        pipeline.clone().raw().toBuffer({ resolveWithObject: true })
      ]);

      const [r, g, b] = stats.channels;
      const avgStdev = (r.stdev + g.stdev + b.stdev) / 3;

      const isPureWhite = r.mean > 248 && g.mean > 248 && b.mean > 248 && avgStdev < 6.0;
      const isPureBlack = r.mean < 12 && g.mean < 12 && b.mean < 12 && avgStdev < 6.0;
      const isMonochromatic = r.stdev < stdevThreshold && g.stdev < stdevThreshold && b.stdev < stdevThreshold;

      if (isPureWhite || isPureBlack || isMonochromatic) {
        const reason = isPureWhite ? 'solid_white' : isPureBlack ? 'solid_black' : 'solid_monochromatic';
        return { isBlank: true, isCorrupt: false, reason, sizeBytes, dominantRatio: 1 };
      }

      const dominantRatio = BlankDetector.dominantColorRatio(data, info.channels, colorTolerance);
      if (dominantRatio >= dominantThreshold) {
        return { isBlank: true, isCorrupt: false, reason: 'mostly_uniform', sizeBytes, dominantRatio };
      }

      return { isBlank: false, isCorrupt: false, reason: null, sizeBytes, dominantRatio };
    } catch (err) {
      return { isBlank: true, isCorrupt: true, reason: 'corrupt_image', sizeBytes, dominantRatio: 0 };
    }
  }

  static dominantColorRatio(data, channels, tolerance) {
    const totalPixels = data.length / channels;
    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);

    for (let i = 0; i < data.length; i += channels) {
      histR[data[i]]++;
      histG[data[i + 1]]++;
      histB[data[i + 2]]++;
    }

    const medianOf = (hist) => {
      const half = totalPixels >>> 1;
      let acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > half) return v;
      }
      return 255;
    };

    const refR = medianOf(histR);
    const refG = medianOf(histG);
    const refB = medianOf(histB);

    let matching = 0;
    for (let i = 0; i < data.length; i += channels) {
      if (
        Math.abs(data[i] - refR) <= tolerance &&
        Math.abs(data[i + 1] - refG) <= tolerance &&
        Math.abs(data[i + 2] - refB) <= tolerance
      ) {
        matching++;
      }
    }
    return matching / totalPixels;
  }
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    }
  } catch {}
  return {
    lastId: null,
    scanned: 0,
    validFound: 0,
    blanksFound: 0,
    corruptFound: 0,
    missingFound: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function saveState(state) {
  state.updatedAt = new Date().toISOString();
  const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  state.rssMb = memMb;
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function appendBlankRecord(url, imagePath, reason, sizeBytes, dominantRatio) {
  const ts = new Date().toISOString();
  const kb = ((sizeBytes || 0) / 1024).toFixed(2);
  const ratio = Number(dominantRatio || 0).toFixed(4);
  const safeUrl = String(url || '').replace(/,/g, '');
  const safeImg = String(imagePath || '').replace(/,/g, '');
  fs.appendFileSync(CSV_PATH, `${ts},${safeUrl},${safeImg},${reason},${kb},${ratio}\n`);
  if (safeUrl) {
    fs.appendFileSync(TXT_PATH, `${safeUrl}\n`);
  }
}

async function inspectDocument(doc, state) {
  const url = String(doc.url || '').trim();
  const imagePath = String(doc.image || '').trim();
  if (!imagePath || !imagePath.includes('/')) {
    state.corruptFound++;
    appendBlankRecord(url, imagePath, 'invalid_image_path', 0, 0);
    return;
  }

  const [bucket, ...rest] = imagePath.split('/');
  const key = rest.join('/');
  if (!/^img\d+$/i.test(bucket) || !key) {
    state.corruptFound++;
    appendBlankRecord(url, imagePath, 'invalid_bucket_or_key', 0, 0);
    return;
  }
  if (key.includes('222222_400')) {
    state.validFound++;
    state.scanned++;
    return;
  }

  try {
    const res = await s3.send(new GetObjectCommand({
      Bucket: bucket.toLowerCase(),
      Key: key
    }));
    const buffer = await streamToBuffer(res.Body);
    const result = await BlankDetector.check(buffer);

    if (result.isBlank) {
      if (result.isCorrupt) state.corruptFound++;
      else state.blanksFound++;
      appendBlankRecord(url, imagePath, result.reason, result.sizeBytes, result.dominantRatio);
    } else {
      state.validFound++;
    }
  } catch (err) {
    const isNotFound = err.name === 'NoSuchKey' || err.name === 'NotFound' || (err['$metadata'] && err['$metadata'].httpStatusCode === 404);
    if (isNotFound) {
      state.missingFound++;
      appendBlankRecord(url, imagePath, 's3_not_found_404', 0, 0);
    } else {
      // Transient S3 network error — log to console but do not falsely mark blank
      console.error(`[Audit S3 Transient] ${imagePath}: ${err.message}`);
    }
  } finally {
    state.scanned++;
  }
}

async function main() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  if (!fs.existsSync(CSV_PATH)) {
    fs.writeFileSync(CSV_PATH, 'timestamp,url,image,reason,size_kb,dominant_ratio\n');
  }
  if (!fs.existsSync(TXT_PATH)) {
    fs.writeFileSync(TXT_PATH, '');
  }

  await mongoose.connect(process.env.MONGODB_URI);
  const col = mongoose.connection.db.collection('screenshot_urls');
  const totalDocs = await col.estimatedDocumentCount();
  const state = loadState();

  console.log(`[BlankAuditor] Connected to MongoDB. Total screenshot_urls: ${totalDocs}. Resuming from state:`, state);

  while (true) {
    const query = state.lastId ? { _id: { $gt: new mongoose.Types.ObjectId(state.lastId) } } : {};
    const batch = await col.find(query).sort({ _id: 1 }).limit(BATCH_SIZE).toArray();

    if (batch.length === 0) {
      console.log(`[BlankAuditor] Completed full pass! Scanned=${state.scanned}, Blanks=${state.blanksFound}, Missing404=${state.missingFound}, Corrupt=${state.corruptFound}. Sleeping 10 minutes before checking for new entries...`);
      saveState(state);
      await new Promise(r => setTimeout(r, 600000));
      continue;
    }

    // Process in chunks of CONCURRENCY (5)
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const slice = batch.slice(i, i + CONCURRENCY);
      await Promise.all(slice.map(doc => inspectDocument(doc, state)));
    }

    state.lastId = String(batch[batch.length - 1]._id);
    saveState(state);

    if (state.scanned % 200 === 0) {
      const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
      console.log(`[BlankAuditor Progress] Scanned=${state.scanned}/${totalDocs} | Valid=${state.validFound} | Blanks=${state.blanksFound} | Missing=${state.missingFound} | Corrupt=${state.corruptFound} | RAM=${rssMb}MB`);
    }
  }
}

main().catch(err => {
  console.error('[BlankAuditor Fatal]', err);
  process.exit(1);
});
