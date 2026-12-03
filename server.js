/**
 * server.js — Cyber Agent Pro V10.1 (Modular Meta-Learning Production Bootstrap)
 * Loads environment, security middleware (CORS, RateLimit, Auth), shared context,
 * mounts all modular route groups, and starts the HTTP server.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { createAuthMiddleware } = require('./middleware/auth');

// Global crash guards
process.on('uncaughtException', (err) => {
    console.error(`💥 [CRITICAL SERVER ERROR] Uncaught Exception: ${err.message}`);
    if (err.stack) console.error(err.stack);
});

process.on('unhandledRejection', (reason) => {
    console.error('💥 [CRITICAL SERVER ERROR] Unhandled Promise Rejection:', reason);
});

// Load .env before initializing context/services
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
            const firstEqual = trimmed.indexOf('=');
            if (firstEqual > 0) {
                const key = trimmed.slice(0, firstEqual).trim();
                const val = trimmed.slice(firstEqual + 1).trim().replace(/^["']|["']$/g, '');
                if (!(key in process.env)) {
                    process.env[key] = val;
                }
            }
        }
    });
}

// Shared runtime context & route modules
const ctx = require('./services/server_context');
const { registerFileRoutes } = require('./routes/files');
const { registerMediaRoutes } = require('./routes/media');
const { registerWebRoutes } = require('./routes/web');
const { registerMemoryRoutes } = require('./routes/memory');
const { registerTaskRoutes } = require('./routes/tasks');
const { registerAiStudioRoutes } = require('./routes/ai_studio');
const { registerAgentRoutes } = require('./routes/agent');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// CORS — localhost-only
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
            callback(null, true);
        } else {
            callback(new Error('CORS: Origin không được phép'));
        }
    },
    credentials: true
}));

// Rate Limiter Middleware
const HEAVY_API_PATHS = ['/api/custom-ai-chat', '/api/browse-web', '/api/fetch-webpage', '/api/generate-image', '/api/export-design'];
app.use('/api', (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const isHeavy = HEAVY_API_PATHS.some(p => req.path === p.replace('/api', '') || req.path.startsWith(p.replace('/api', '') + '/'));
    const isLocalhost = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.includes('127.0.0.1');
    const limit = isLocalhost ? 2000 : (isHeavy ? 15 : 300);
    if (!ctx.rateLimiter.check(`${ip}:${isHeavy ? 'heavy' : 'normal'}`, limit, 60000)) {
        return res.status(429).json({
            success: false,
            error: `Rate limit vượt quá: Tối đa ${limit} request/phút. Vui lòng thử lại sau.`
        });
    }
    next();
});

// Auth Middleware & static public/
app.use('/api', createAuthMiddleware(process.env.AGENT_SECRET_KEY));
app.use(express.static(path.join(__dirname, 'public')));

// Mount modular route groups
registerAiStudioRoutes(app, ctx);
registerFileRoutes(app, ctx);
registerMediaRoutes(app, ctx);
registerWebRoutes(app, ctx);
registerMemoryRoutes(app, ctx);
registerTaskRoutes(app, ctx);
registerAgentRoutes(app, ctx);

// Start HTTP Server
const PORT = ctx.PORT;
const serverInstance = app.listen(PORT, '127.0.0.1', () => {
    console.log('===============================================================');
    console.log('🔥 CYBER AGENT PRO V10.1 + LEVEL 7 // AUTONOMOUS SELF-EVOLVING ENGINE');
    console.log(`🌐 Máy chủ: http://localhost:${PORT}`);
    console.log(`🧠 Kho trí nhớ: ${ctx.EXPERIENCES_FILE}`);
    console.log(`🔐 Bảo mật: Auth=${!!process.env.AGENT_SECRET_KEY ? 'ON' : 'OFF (localhost-only)'}, RateLimit=ON, CORS=restricted`);
    console.log('🛡️  Path Guard=ON, CMD Blacklist=ON, HITL Gate=ON, PromptSanitizer=ON');
    console.log('🚀 V2 Endpoints: /api/v2/execute, /api/v2/sessions/:id, /api/v2/approvals/pending, /api/harness/*, /api/evolution/*');
    console.log('===============================================================');

    // Phase 1 & 11: Resume interrupted background Harness² & Cyber WorkManager jobs cleanly on startup
    if (typeof ctx.recoverWorkJobs === 'function') {
        setTimeout(() => { ctx.recoverWorkJobs(); }, 1000).unref();
    }
    if (typeof ctx.recoverHarnessJobs === 'function') {
        setTimeout(() => { ctx.recoverHarnessJobs(); }, 1500).unref();
    }
});

if (serverInstance) {
    serverInstance.requestTimeout = 0;
    serverInstance.headersTimeout = 600000;
    serverInstance.keepAliveTimeout = 600000;
}

// Graceful Shutdown (Phase 11): Flush active Harness optimization checkpoints & close HTTP server cleanly
let _shuttingDown = false;
async function gracefulShutdown(signalName) {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log(`🛑 [Server] Received ${signalName}. Draining background Harness jobs & closing gracefully...`);
    try {
        if (typeof ctx.shutdownHarness === 'function') {
            await ctx.shutdownHarness();
        }
    } catch (_) {}
    if (serverInstance) {
        serverInstance.close(() => {
            process.exit(0);
        });
        setTimeout(() => process.exit(0), 5000).unref();
    } else {
        process.exit(0);
    }
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
