import net from 'node:net';
import type { Request } from 'express';
import rateLimit from 'express-rate-limit';
import { inspectAccessTokenForRateLimit } from '../utils/jwt.util.js';

function stripPortAndPrefix(raw: string): string {
    let val = raw.trim();
    if (!val) return '';
    // Strip IPv6 brackets e.g. [::1]:1234
    if (val.startsWith('[')) {
        const end = val.indexOf(']');
        if (end !== -1) val = val.slice(1, end);
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(val)) {
        // Strip IPv4 :port suffix
        val = val.replace(/:\d+$/, '');
    }
    if (val.startsWith('::ffff:')) {
        val = val.slice(7);
    }
    return net.isIP(val) ? val : '';
}

function isPrivateOrCarrierNatIp(ip: string): boolean {
    if (!ip) return true;
    if (ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
        return true;
    }
    if (!net.isIPv4(ip)) return false;
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
    const [a, b] = parts;
    return (
        a === 10 ||
        a === 127 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) // RFC 6598 CGNAT / Railway internal mesh
    );
}

/**
 * Resolves the real client IP behind multi-hop cloud proxies (Railway Hikari + internal routers).
 * Relies primarily on Express `req.ip` (with `trust proxy = 2`), falling back to the
 * rightmost non-private address if `req.ip` still resolves to an internal/CGNAT proxy hop.
 */
export function resolveRateLimitIp(req: Request): string {
    const cfIp = typeof req.headers['cf-connecting-ip'] === 'string'
        ? stripPortAndPrefix(req.headers['cf-connecting-ip'])
        : '';
    if (cfIp && !isPrivateOrCarrierNatIp(cfIp)) return cfIp;

    const trueClientIp = typeof req.headers['true-client-ip'] === 'string'
        ? stripPortAndPrefix(req.headers['true-client-ip'])
        : '';
    if (trueClientIp && !isPrivateOrCarrierNatIp(trueClientIp)) return trueClientIp;

    const reqIp = req.ip ? stripPortAndPrefix(req.ip) : '';
    if (reqIp && !isPrivateOrCarrierNatIp(reqIp)) return reqIp;

    // Fallback when >2 internal/CGNAT proxy hops leave req.ip pointing at a private hop
    const xForwardedFor = req.headers['x-forwarded-for'];
    const rawXff = Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : (xForwardedFor || '');
    if (rawXff) {
        const candidates = rawXff
            .split(',')
            .map(stripPortAndPrefix)
            .filter(Boolean);
        for (let i = candidates.length - 1; i >= 0; i--) {
            if (!isPrivateOrCarrierNatIp(candidates[i])) {
                return candidates[i];
            }
        }
    }

    const realIp = typeof req.headers['x-real-ip'] === 'string'
        ? stripPortAndPrefix(req.headers['x-real-ip'])
        : '';
    if (realIp) return realIp;

    return reqIp || stripPortAndPrefix(req.socket?.remoteAddress || '') || 'unknown';
}

export function extractAccessTokenFromRequest(req: Request): string {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7).trim();
    }
    const cookieToken = req.cookies?.jwt_access || req.cookies?.accessToken;
    return typeof cookieToken === 'string' ? cookieToken.trim() : '';
}

/**
 * Resolves the rate-limit bucket key for `/api/v1/*`:
 * - Valid non-expired JWTs are keyed per user (`user:<id>`) so shared IPs/NAT/edges
 *   never lock out unrelated users.
 * - Expired signed JWTs and malformed/invalid JWTs are isolated from both healthy
 *   signed-in sessions (`user:<id>`) and anonymous login traffic (`anon:<ip>`).
 */
export function resolveApiRateLimitKey(req: Request): string {
    const ip = resolveRateLimitIp(req);
    const token = extractAccessTokenFromRequest(req);
    if (token) {
        const identity = inspectAccessTokenForRateLimit(token);
        if (identity) {
            return identity.expired
                ? `expired-user:${identity.userId}:${ip}`
                : `user:${identity.userId}`;
        }
        return `invalid-token:${ip}`;
    }
    return `anon:${ip}`;
}

/**
 * General API Rate Limiter
 * Allows 1500 requests per 15 minutes window per resolved user/IP bucket.
 */
export const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 1500,
    keyGenerator: resolveApiRateLimitKey,
    validate: { xForwardedForHeader: false },
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) =>
        process.env.NODE_ENV !== 'production' ||
        req.method === 'OPTIONS' ||
        req.path === '/health',
    message: {
        error: 'Too many requests from this IP, please try again after 15 minutes.',
    },
});

/**
 * Authentication Rate Limiter
 * Allows 20 login/register/OTP attempts per 15 minutes window per resolved client IP.
 */
export const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 20,
    keyGenerator: resolveRateLimitIp,
    validate: { xForwardedForHeader: false },
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV !== 'production',
    message: {
        error: 'Too many authentication attempts. Please try again after 15 minutes.',
    },
});

/**
 * Password Reset Rate Limiter
 * Allows 5 password reset requests per 15 minutes window per resolved client IP.
 */
export const passwordResetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 5,
    keyGenerator: resolveRateLimitIp,
    validate: { xForwardedForHeader: false },
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV !== 'production',
    message: {
        error: 'Too many password reset requests. Please try again after 15 minutes.',
    },
});
