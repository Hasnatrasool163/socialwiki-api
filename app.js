const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const authRoutes    = require('./routes/authRoutes');
const billingRoutes = require('./routes/billingRoutes');
const ssUrlRoutes = require('./routes/ssUrlRoutes');
const publicRoutes = require('./routes/publicRoutes');
const botsolRoutes = require('./routes/botsolRoutes');
const { verifyToken } = require('./middlewares/authmiddleware');
const { authorizeRoles } = require('./middlewares/rolemiddleware');
const { getCollectionStats } = require('./controllers/collectionController');
const socialScrapeRoutes = require('./routes/socialScrapeRoutes');
const adultKeywordsRoutes = require('./routes/adultKeywordsRoutes');
const companyHouseRoutes = require('./routes/companyHouseRoutes');
const postcodeDistrictRoutes = require('./routes/postcodeDistrictRoutes');
const reportRoutes = require('./routes/reportRoutes');
const rmAddressRoutes = require('./routes/rmAddressRoutes');
const propPriceRoutes = require('./routes/propPriceRoutes');
const rmAddressEditRoutes = require('./routes/rmAddressEditRoutes');
const rmAddressAiRoutes = require('./routes/rmAddressAiRoutes');
const rmAddressPrecheckRoutes = require('./routes/rmAddressPrecheckRoutes');
const rmAddressCheckedRoutes = require('./routes/rmAddressCheckedRoutes');
const searchRoutes = require('./routes/searchRoutes');
const rmValidationRoutes = require('./routes/rmValidationRoutes');
const adminUsersRoutes = require('./routes/adminUsersRoutes');
const imageRoutes = require('./routes/imageRoutes');
const lowConfidencePhonesRoutes = require('./routes/lowConfidencePhonesRoutes');

const app = express();

// Trust proxy (Cloudflare / Nginx reverse proxies)
app.set('trust proxy', true);

// Extract real visitor IP (Cloudflare CF-Connecting-IP -> X-Forwarded-For -> socket)
app.use((req, res, next) => {
    const cfIp = req.headers['cf-connecting-ip'];
    const xff = req.headers['x-forwarded-for'];
    req.realIp = cfIp || (xff ? xff.split(',')[0].trim() : req.socket.remoteAddress);
    next();
});

// CORS configuration - Applied FIRST so all endpoints (including /api/billing preflight OPTIONS) pass
const corsOptions = {
    origin: [
        'http://localhost:5173',
        'http://localhost:5174',
        'https://socialwiki.co.uk',
        'https://www.socialwiki.co.uk',
        'https://admin.socialwiki.co.uk',
        'https://admin.postalwiki.co.uk',
        'https://api.postalwiki.co.uk',
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'x-api-key', 'X-Requested-With', 'Accept', 'Origin'],
    exposedHeaders: ['Content-Range', 'X-Content-Range'],
    credentials: true,
    preflightContinue: false,
    optionsSuccessStatus: 204,
    maxAge: 86400 // 24 hours
};

// Apply CORS middleware
app.use(cors(corsOptions));

// Handle preflight requests explicitly
app.options('*', cors(corsOptions));

// Billing routes — registered BEFORE express.json() so /webhook can intercept the raw Buffer
app.use('/api/billing', billingRoutes);

// Body parser & Cookies
app.use(express.json({ limit: '50mb' }));
app.use(cookieParser());

// Health check endpoint (public, no auth required)
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'OK',
        message: 'API is running successfully',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: process.env.npm_package_version || '1.0.0',
        environment: process.env.NODE_ENV || 'development',
        port: process.env.PORT || 'Not specified'
    });
});

// API status endpoint with more detailed info
app.get('/api/status', (req, res) => {
    res.status(200).json({
        status: 'OK',
        message: 'PostalWiki Admin API is operational',
        timestamp: new Date().toISOString(),
        uptime: `${Math.floor(process.uptime())} seconds`,
        memory: {
            used: `${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)} MB`,
            total: `${Math.round(process.memoryUsage().heapTotal / 1024 / 1024)} MB`
        },
        version: '1.0.0',
        environment: process.env.NODE_ENV || 'development'
    });
});

// Add timeout handling
app.use((req, res, next) => {
    res.setTimeout(300000, () => { // 5 minutes timeout
        console.error('Request timeout');
        res.status(504).send('Request timeout');
    });
    next();
});

// Public routes (no auth required)
app.use('/api/public', publicRoutes);
app.use('/api/image', imageRoutes);
app.use('/api', authRoutes);

// Protected routes
app.get('/api/stats', verifyToken, authorizeRoles('admin'), getCollectionStats);
app.use('/api/ss-url', verifyToken, authorizeRoles('admin'), ssUrlRoutes);
app.use('/api/social-scrape', verifyToken, authorizeRoles('admin'), socialScrapeRoutes);
app.use('/api/botsol', verifyToken, authorizeRoles('admin'), botsolRoutes);
app.use('/api/adult-keywords', verifyToken, authorizeRoles('admin'), adultKeywordsRoutes);
app.use('/api/company-house', verifyToken, authorizeRoles('admin'), companyHouseRoutes);
app.use('/api/postcode-district', verifyToken, authorizeRoles('admin'), postcodeDistrictRoutes);
app.use('/api/reports', verifyToken, authorizeRoles('admin'), reportRoutes);
app.use('/api/prop-price', verifyToken, authorizeRoles('admin'), propPriceRoutes);
app.use('/api/low-confidence-phones', verifyToken, authorizeRoles('admin'), lowConfidencePhonesRoutes);

app.use('/api/rm-address/edit', verifyToken, authorizeRoles('admin'), rmAddressEditRoutes);
app.use('/api/rm-address/ai', rmAddressAiRoutes);
app.use('/api/rm-address/precheck', rmAddressPrecheckRoutes);
app.use('/api/rm-address/checked', rmAddressCheckedRoutes);
app.use('/api/rm-address', rmAddressRoutes);

// Phase 3: RM Validation & Business Find
app.use('/api/rm', rmValidationRoutes);

// Public search routes (JWT-authenticated, rate-limited — guards inside searchRoutes)
app.use('/api/search', searchRoutes);


// Admin Users management routes
app.use('/api/admin/users', adminUsersRoutes);

app.get('/admin', verifyToken, authorizeRoles('admin'), (req, res) => {
    res.json({ message: 'Welcome admin!' });
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error('Error details:', {
        message: err.message,
        stack: err.stack,
        url: req.url,
        method: req.method,
        body: req.body
    });

    if (err.message.includes('CORS')) {
        return res.status(403).json({
            status: 'error',
            message: err.message
        });
    }

    res.status(500).json({
        status: 'error',
        message: 'Something went wrong!',
        error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
});

module.exports = app;
