import crypto from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

const SENSITIVE_QUERY_KEYS = new Set([
    'token',
    'code',
    'password',
    'secret',
    'apikey',
    'api_key',
    'refresh_token',
    'access_token',
]);

const DEFAULT_SLOW_THRESHOLD_MS = 2000;

export function sanitizeUrlPath(originalUrl: string): string {
    const [pathname, search] = originalUrl.split('?');
    if (!search) return pathname || '/';
    const params = new URLSearchParams(search);
    for (const key of Array.from(params.keys())) {
        if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
            params.set(key, '[REDACTED]');
        }
    }
    const cleanQuery = params.toString();
    return cleanQuery ? `${pathname}?${cleanQuery}` : (pathname || '/');
}

export interface RequestLoggerOptions {
    slowThresholdMs?: number;
    forceEmit?: boolean;
}

/**
 * Lightweight, stateless request-failure and slow-request JSON logger.
 * Skips formatting/logging on healthy fast responses (<400 and <slowThresholdMs)
 * so normal API traffic incurs negligible CPU or memory overhead.
 */
export function createRequestLoggerMiddleware(options: RequestLoggerOptions = {}): RequestHandler {
    const envSlow = Number(process.env.SLOW_REQUEST_THRESHOLD_MS);
    const slowThresholdMs = options.slowThresholdMs ??
        (Number.isFinite(envSlow) && envSlow > 0 ? envSlow : DEFAULT_SLOW_THRESHOLD_MS);

    return (req: Request, res: Response, next: NextFunction): void => {
        const startNs = process.hrtime.bigint();
        const incomingId =
            typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
                ? req.headers['x-request-id'].trim().slice(0, 64)
                : crypto.randomUUID();
        res.setHeader('X-Request-Id', incomingId);

        const originalJson = res.json.bind(res);
        res.json = ((body: unknown) => {
            if (res.statusCode >= 400 && body && typeof body === 'object' && !res.locals.requestError) {
                const record = body as Record<string, unknown>;
                const msg = record.error ?? record.message;
                if (typeof msg === 'string' && msg.trim()) {
                    res.locals.requestError = msg.slice(0, 500);
                }
                if (typeof record.code === 'string' && !res.locals.requestErrorCode) {
                    res.locals.requestErrorCode = record.code.slice(0, 80);
                }
            }
            return originalJson(body);
        }) as typeof res.json;

        res.on('finish', () => {
            const statusCode = res.statusCode;
            const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000));
            const isFail = statusCode >= 400;
            const isSlow = durationMs >= slowThresholdMs;
            const logAll = process.env.REQUEST_LOG_ALL === 'true';

            if (!isFail && !isSlow && !logAll) return;

            const cleanPath = sanitizeUrlPath(req.originalUrl || req.url || '/');
            const pathname = cleanPath.split('?')[0];
            if (pathname === '/health' && !isFail) return;

            if (!options.forceEmit && (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID)) {
                return;
            }

            const routePattern = req.baseUrl
                ? `${req.baseUrl}${req.route?.path ? req.route.path : ''}`
                : (req.route?.path || pathname);
            const edgeTraceHeader = req.headers['x-railway-request-id'] || req.headers['x-hikari-trace'];
            const edgeTrace = typeof edgeTraceHeader === 'string' ? edgeTraceHeader.slice(0, 64) : undefined;
            const rlHeader = res.getHeader('ratelimit');
            const rateLimit = typeof rlHeader === 'string' ? rlHeader.slice(0, 80) : undefined;
            const userId = req.user?.userId || (req.user as { id?: string } | undefined)?.id;
            const errorMessage = typeof res.locals.requestError === 'string' ? res.locals.requestError : undefined;
            const errorCode = typeof res.locals.requestErrorCode === 'string' ? res.locals.requestErrorCode : undefined;

            const level = statusCode >= 500 ? 'error' : (isFail || isSlow ? 'warn' : 'info');
            const payload = JSON.stringify({
                level,
                type: 'http_request',
                timestamp: new Date().toISOString(),
                requestId: incomingId,
                method: req.method,
                route: routePattern,
                path: cleanPath,
                statusCode,
                durationMs,
                ...(userId ? { userId } : {}),
                ...(edgeTrace ? { edgeTrace } : {}),
                ...(rateLimit ? { rateLimit } : {}),
                ...(errorCode ? { errorCode } : {}),
                ...(errorMessage ? { error: errorMessage } : {}),
            });

            if (level === 'error') console.error(payload);
            else if (level === 'warn') console.warn(payload);
            else console.log(payload);
        });

        next();
    };
}

export const requestLoggerMiddleware = createRequestLoggerMiddleware();
