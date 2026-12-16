const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');

const PLACEHOLDER_DIR = path.join(__dirname, '../assets/dead_placeholders');
const BUCKET = (process.env.SS_DEAD_BUCKET || 'img17').trim().toLowerCase();

const FILES = [
    '261113222222_4001.webp',
    '261113222222_4002.webp',
    '261113222222_4003.webp',
    '261113222222_4004.webp',
    '261113222222_4005.webp'
];

const s3 = new S3Client({
    endpoint: process.env.IDRIVE_ENDPOINT || 'https://p2b6.ldn.idrivee2-37.com',
    region: process.env.IDRIVE_REGION || 'eu-west-2',
    credentials: {
        accessKeyId: process.env.IDRIVE_ACCESS_KEY_ID,
        secretAccessKey: process.env.IDRIVE_SECRET_ACCESS_KEY
    },
    forcePathStyle: true
});

async function run() {
    for (const file of FILES) {
        const fullPath = path.join(PLACEHOLDER_DIR, file);
        if (!fs.existsSync(fullPath)) {
            throw new Error(`Missing local file: ${fullPath}`);
        }
        const body = fs.readFileSync(fullPath);
        await s3.send(new PutObjectCommand({
            Bucket: BUCKET,
            Key: file,
            Body: body,
            ContentType: 'image/webp'
        }));
        const head = await s3.send(new HeadObjectCommand({
            Bucket: BUCKET,
            Key: file
        }));
        console.log(`Uploaded & verified: ${BUCKET}/${file} (bytes=${head.ContentLength})`);
    }
}

run().catch((err) => {
    console.error('Upload error:', err);
    process.exit(1);
});
