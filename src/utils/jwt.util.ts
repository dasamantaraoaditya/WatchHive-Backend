import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export interface JWTPayload {
    userId: string;
    email: string;
    tokenVersion?: number;
    isEmailVerified?: boolean;
}

export const generateAccessToken = (payload: JWTPayload): string => {
    return jwt.sign(payload, config.jwt.secret, {
        expiresIn: config.jwt.expiresIn as any,
    });
};

export const generateRefreshToken = (payload: JWTPayload): string => {
    return jwt.sign(payload, config.jwt.refreshSecret, {
        expiresIn: config.jwt.refreshExpiresIn as any,
    });
};

export const verifyAccessToken = (token: string): JWTPayload => {
    try {
        return jwt.verify(token, config.jwt.secret) as JWTPayload;
    } catch (error) {
        throw new Error('Invalid or expired access token');
    }
};

export const verifyRefreshToken = (token: string): JWTPayload => {
    try {
        return jwt.verify(token, config.jwt.refreshSecret) as JWTPayload;
    } catch (error) {
        throw new Error('Invalid or expired refresh token');
    }
};

export interface AccessTokenInspection {
    userId: string;
    expired: boolean;
}

/**
 * Cryptographically verifies an access token for rate-limit key attribution.
 * Uses `ignoreExpiration: true` only after verifying the HMAC signature so expired
 * tokens cannot be forged while still isolating looping clients from healthy traffic.
 */
export const inspectAccessTokenForRateLimit = (token: string): AccessTokenInspection | null => {
    try {
        const payload = jwt.verify(token, config.jwt.secret) as JWTPayload;
        return payload?.userId ? { userId: payload.userId, expired: false } : null;
    } catch (error) {
        if (error instanceof jwt.TokenExpiredError) {
            try {
                const payload = jwt.verify(token, config.jwt.secret, {
                    ignoreExpiration: true,
                }) as JWTPayload;
                return payload?.userId ? { userId: payload.userId, expired: true } : null;
            } catch {
                return null;
            }
        }
        return null;
    }
};
