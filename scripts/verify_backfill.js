const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const mongoose = require('mongoose');

async function run() {
    await mongoose.connect(process.env.MONGODB_URI);
    const col = mongoose.connection.collection('company_house');
    
    // Sample high-density postcode
    const sampleHigh = await col.findOne({ 'RegAddress.PostCode': 'HG1 1ND' });
    console.log('SAMPLE_HIGH:', {
        CompanyName: sampleHigh?.CompanyName,
        PostCode: sampleHigh?.RegAddress?.PostCode,
        companies_at_postcode: sampleHigh?.companies_at_postcode
    });

    // Sample 1-company record
    const sampleOne = await col.findOne({ companies_at_postcode: 1 });
    console.log('SAMPLE_ONE:', {
        CompanyName: sampleOne?.CompanyName,
        PostCode: sampleOne?.RegAddress?.PostCode,
        companies_at_postcode: sampleOne?.companies_at_postcode
    });

    const totalPopulated = await col.countDocuments({ companies_at_postcode: { $exists: true } });
    console.log('TOTAL_POPULATED:', totalPopulated);

    const indexes = await col.indexes();
    console.log('INDEXES:', indexes.map(i => i.name));

    await mongoose.disconnect();
    process.exit(0);
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
