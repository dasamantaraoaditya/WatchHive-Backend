import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import swaggerUi from 'swagger-ui-express';
import swaggerSpec from './config/swagger.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import authRoutes from './routes/auth.routes.js';
import entriesRoutes from './routes/entries.js';
import tmdbRoutes from './routes/tmdb.routes.js';
import followsRoutes from './routes/follows.routes.js';
import likesRoutes from './routes/likes.routes.js';
import userRoutes from './routes/user.routes.js';
import feedRoutes from './routes/feed.routes.js';
import commentsRoutes from './routes/comments.routes.js';
import mindlensRoutes from './routes/mindlens.routes.js';
import listRoutes from './routes/lists.routes.js';
import notificationsRoutes from './routes/notifications.routes.js';
import pushRoutes from './routes/push.routes.js';
import statsRoutes from './routes/stats.routes.js';
import suggestionsRoutes from './routes/suggestions.routes.js';
import dataRoutes from './routes/data.routes.js';
import avatarRoutes from './routes/avatar.routes.js';
import reportsRoutes from './routes/reports.routes.js';
import appVersionRoutes from './routes/app-version.routes.js';
import episodeRoutes from './routes/episode.routes.js';
import seoRoutes from './routes/seo.routes.js';
import { apiLimiter } from './middleware/rate-limit.middleware.js';
import { requestLoggerMiddleware } from './middleware/request-logger.middleware.js';
import { emailService } from './services/email.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust reverse proxy hops (Railway Hikari edge + internal router) so req.ip resolves to the real client IP
// instead of grouping all users behind a shared edge POP IP into one rate-limit bucket.
const trustProxySetting = process.env.TRUST_PROXY_HOPS
    ? parseInt(process.env.TRUST_PROXY_HOPS, 10)
    : 2;
app.set('trust proxy', Number.isNaN(trustProxySetting) ? 2 : trustProxySetting);

// Swagger Documentation
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// Security middleware — allow images from same origin, enable HSTS, hide Express fingerprint, and enforce Content Security Policy (CSP)
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: config.nodeEnv === 'production' ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
    hidePoweredBy: true,
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: [
                "'self'",
                "'unsafe-inline'",
                "'unsafe-eval'",
                'https://cdn.tailwindcss.com',
                'https://accounts.google.com',
                'https://apis.google.com',
                'https://va.vercel-scripts.com',
            ],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://fonts.googleapis.com',
                'https://cdn.tailwindcss.com',
            ],
            fontSrc: [
                "'self'",
                'data:',
                'https://fonts.gstatic.com',
            ],
            imgSrc: [
                "'self'",
                'data:',
                'blob:',
                'https://image.tmdb.org',
                'https://*.tmdb.org',
                'https://lh3.googleusercontent.com',
                'https://*.googleusercontent.com',
                'https://watchershive.com',
                'https://*.watchershive.com',
                'https://*.railway.app',
            ],
            connectSrc: [
                "'self'",
                'https://api.themoviedb.org',
                'https://*.themoviedb.org',
                'https://accounts.google.com',
                'https://watchhive-api-production.up.railway.app',
                'https://watchhive-api-staging.up.railway.app',
                'https://watchershive.com',
                'https://*.watchershive.com',
                'https://*.railway.app',
                'https://*.vercel.app',
                'https://va.vercel-scripts.com',
                'https://vitals.vercel-insights.com',
                'http://localhost:*',
                'ws://localhost:*',
            ],
            frameSrc: [
                "'self'",
                'https://accounts.google.com',
                'https://www.youtube.com',
                'https://www.youtube-nocookie.com',
            ],
            objectSrc: ["'none'"],
        },
    },
}));

// Cookie parsing for HttpOnly cookie authentication
app.use(cookieParser());

// CORS — allow both production URL and localhost for development
const allowedOrigins: string[] = [];
if (config.cors.origin) {
    // Support comma-separated origins in FRONTEND_URL
    const origins = config.cors.origin.split(',').map(o => o.trim());
    allowedOrigins.push(...origins);
}
if (config.nodeEnv === 'development') {
    allowedOrigins.push('http://localhost:3000', 'http://localhost:5173');
} else {
    // Also allow the backend's own production URL for Swagger UI and production domains
    allowedOrigins.push(
        'https://watchhive-api-production.up.railway.app',
        'https://watchhive-api-staging.up.railway.app',
        'https://watchershive.com',
        'https://www.watchershive.com',
        'https://watchershive.vercel.app',
        'https://watcherhive.com',
        'https://www.watcherhive.com',
        'https://watchhive-web.vercel.app',
        'https://watchhive-frontend.vercel.app',
        'https://watchhive-staging.vercel.app',
    );
}

// Regex to safely allow only genuine WatchHive preview deployments on Vercel and Railway
const allowedVercelPattern = /^https:\/\/([a-z0-9-]+-)?(watchhive|watchershive)[a-z0-9-]*\.vercel\.app$/i;
const allowedRailwayPattern = /^https:\/\/watchhive-api-(production|staging)\.up\.railway\.app$/i;

app.use(
    cors({
        origin: (origin, callback) => {
            // Allow requests with no origin (mobile apps, curl, etc.)
            if (!origin) return callback(null, true);
            if (
                allowedOrigins.includes(origin) ||
                allowedVercelPattern.test(origin) ||
                allowedRailwayPattern.test(origin)
            ) {
                return callback(null, true);
            }
            return callback(new Error(`CORS: origin ${origin} not allowed`));
        },
        credentials: true,
    })
);

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Stateless request-failure & slow-request JSON logger (zero overhead on healthy fast responses)
app.use(requestLoggerMiddleware);

// Logging
if (config.nodeEnv === 'development') {
    app.use(morgan('dev'));
}

import { checkDbHealth } from './db/index.js';

/**
 * @openapi
 * /health:
 *   get:
 *     tags:
 *       - Health
 *     summary: Check API health status
 *     description: Returns the health status of the API and database connection.
 *     responses:
 *       200:
 *         description: API is healthy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 *                 database:
 *                   type: string
 *                   example: connected
 *                 environment:
 *                   type: string
 *                   example: production
 */
const healthHandler = async (_req: express.Request, res: express.Response) => {
    const isDbHealthy = await checkDbHealth(4000);
    const isEmailConfigured = emailService.isConfigured();
    const cleanStr = (s?: string) => (s ? s.trim().replace(/^["']|["']$/g, '') : '');
    const rKey = cleanStr(config.email.resendApiKey || process.env.RESEND_API_KEY || process.env.RESEND_KEY);
    res.status(isDbHealthy ? 200 : 503).json({
        status: isDbHealthy ? 'ok' : 'error',
        version: '1.0.4-verified-domain',
        database: isDbHealthy ? 'connected' : 'disconnected',
        email: isEmailConfigured ? 'configured' : 'unconfigured',
        emailProvider: rKey ? 'resend' : config.email.smtp.user ? 'smtp' : 'none',
        resendPrefix: rKey ? `${rKey.substring(0, 7)}...` : 'missing',
        emailFrom: config.email.from,
        environment: config.nodeEnv
    });
};

app.get('/health', healthHandler);
app.get('/api/v1/health', healthHandler);

// Serve uploaded files statically
if (config.nodeEnv === 'development') {
    app.use('/uploads', express.static(path.resolve(__dirname, '../uploads')));
}

// Public avatar streaming endpoints
app.use('/api/v1/avatars', avatarRoutes);
app.use('/api/v1/users/avatar', avatarRoutes);
app.use('/avatars', avatarRoutes);

// API Versioning & Response Headers Middleware
app.use('/api/v1', (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader('X-API-Version', '1.0');
    next();
});

// General API rate limiting
app.use('/api/v1', apiLimiter);

// API v1 routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/entries', entriesRoutes);
app.use('/api/v1/tmdb', tmdbRoutes);
app.use('/api/v1/follows', followsRoutes);
app.use('/api/v1/likes', likesRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/feed', feedRoutes);
app.use('/api/v1/comments', commentsRoutes);
app.use('/api/v1/mindlens', mindlensRoutes);
app.use('/api/v1/lists', listRoutes);
app.use('/api/v1/notifications', notificationsRoutes);
app.use('/api/v1/push', pushRoutes);
app.use('/api/v1/stats', statsRoutes);
app.use('/api/v1/suggestions', suggestionsRoutes);
app.use('/api/v1/data', dataRoutes);
app.use('/api/v1/reports', reportsRoutes);
app.use('/api/v1/app', appVersionRoutes);
app.use('/api/v1/seo', seoRoutes);
app.use('/api/v1', episodeRoutes);

// API v2 Scaffolding (Forward-Compatibility Gate)
const v2Router = express.Router();
v2Router.use((_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader('X-API-Version', '2.0');
    next();
});
v2Router.use('/app', appVersionRoutes);
app.use('/api/v2', v2Router);

// 404 handler
app.use(notFoundHandler);

// Error handler (must be last)
app.use(errorHandler);

export default app;
