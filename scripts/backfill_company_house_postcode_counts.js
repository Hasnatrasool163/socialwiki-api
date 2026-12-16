// scripts/backfill_company_house_postcode_counts.js
// Safe, read-streamed backfill for companies_at_postcode on live company_house collection.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');

const BATCH_SIZE = 5000;

async function run() {
    const mongoUri = process.env.MONGODB_URI;
    if (!mongoUri) {
        console.error('Missing MONGODB_URI');
        process.exit(1);
    }

    console.log('Connecting to MongoDB...');
    await mongoose.connect(mongoUri);
    const col = mongoose.connection.collection('company_house');

    const totalDocs = await col.estimatedDocumentCount();
    console.log(`Total documents in company_house: ${totalDocs.toLocaleString()}`);

    console.log('Step 1: Streaming postcodes to compute counts in memory...');
    const postcodeCounts = new Map();
    let scanned = 0;

    const cursor = col.find(
        { 'RegAddress.PostCode': { $exists: true, $ne: '' } },
        { projection: { 'RegAddress.PostCode': 1 } }
    ).batchSize(10000);

    for await (const doc of cursor) {
        scanned++;
        const rawPc = doc.RegAddress?.PostCode;
        if (rawPc) {
            const pc = String(rawPc).trim().toUpperCase();
            if (pc) {
                postcodeCounts.set(pc, (postcodeCounts.get(pc) || 0) + 1);
            }
        }
        if (scanned % 500000 === 0) {
            console.log(`Scanned ${scanned.toLocaleString()} / ${totalDocs.toLocaleString()} documents... (Unique postcodes: ${postcodeCounts.size.toLocaleString()})`);
        }
    }

    console.log(`Step 1 Complete: Scanned ${scanned.toLocaleString()} documents. Found ${postcodeCounts.size.toLocaleString()} unique postcodes.`);

    console.log('Step 2: Updating postcodes with company count > 1 in bulk...');
    const multiCompanyPostcodes = [];
    for (const [pc, count] of postcodeCounts.entries()) {
        if (count > 1) {
            multiCompanyPostcodes.push({ pc, count });
        }
    }

    console.log(`Postcodes with 2+ companies: ${multiCompanyPostcodes.length.toLocaleString()}`);

    let updatedPostcodes = 0;
    let bulkOps = [];

    for (let i = 0; i < multiCompanyPostcodes.length; i++) {
        const item = multiCompanyPostcodes[i];
        bulkOps.push({
            updateMany: {
                filter: { 'RegAddress.PostCode': item.pc },
                update: { $set: { companies_at_postcode: item.count } }
            }
        });

        if (bulkOps.length >= BATCH_SIZE || i === multiCompanyPostcodes.length - 1) {
            await col.bulkWrite(bulkOps, { ordered: false });
            updatedPostcodes += bulkOps.length;
            bulkOps = [];
            console.log(`Updated ${updatedPostcodes.toLocaleString()} / ${multiCompanyPostcodes.length.toLocaleString()} high-density postcodes...`);
        }
    }

    console.log('Step 3: Setting default count = 1 for remaining single-company records...');
    const singleResult = await col.updateMany(
        { companies_at_postcode: { $exists: false } },
        { $set: { companies_at_postcode: 1 } }
    );
    console.log(`Assigned default 1 to ${singleResult.modifiedCount.toLocaleString()} remaining documents.`);

    console.log('Step 4: Ensuring index on companies_at_postcode...');
    await col.createIndex({ companies_at_postcode: -1 }, { background: true });
    console.log('Index created successfully!');

    console.log('Backfill complete!');
    await mongoose.disconnect();
    process.exit(0);
}

run().catch((err) => {
    console.error('Backfill error:', err);
    process.exit(1);
});
