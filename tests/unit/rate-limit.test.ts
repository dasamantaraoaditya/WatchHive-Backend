import { describe, it, expect } from '@jest/globals';
import jwt from 'jsonwebtoken';
import type { Request } from 'express';
import { config } from '../../src/config.js';
import {
    resolveApiRateLimitKey,
    resolveRateLimitIp,
} from '../../src/middleware/rate-limit.middleware.js';

function mockReq(overrides: Partial<Request> = {}): Request {
    return {
        ip: '',
        headers: {},
        cookies: {},
        socket: { remoteAddress: '' } as any,
        ...overrides,
    } as Request;
}

describe('Rate limit client IP resolution', () => {
    it('prefers req.ip when Express trust proxy resolves a public client IP', () => {
        const req = mockReq({
            ip: '::ffff:203.0.113.42',
            headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.42' },
        });
        expect(resolveRateLimitIp(req)).toBe('203.0.113.42');
    });

    it('falls back to rightmost public X-Forwarded-For IP when req.ip is a private/CGNAT Railway hop', () => {
        const req = mockReq({
            ip: '100.64.12.5',
            headers: { 'x-forwarded-for': '198.51.100.17, 100.64.12.5, 10.0.0.4' },
        });
        expect(resolveRateLimitIp(req)).toBe('198.51.100.17');
    });

    it('uses cf-connecting-ip when present and public', () => {
        const req = mockReq({
            ip: '100.64.0.1',
            headers: { 'cf-connecting-ip': '203.0.113.99:443' },
        });
        expect(resolveRateLimitIp(req)).toBe('203.0.113.99');
    });
});

describe('API rate-limit key isolation', () => {
    it('keys valid authenticated Bearer JWT requests by userId', () => {
        const token = jwt.sign(
            { userId: 'user-123', email: 'u@example.com' },
            config.jwt.secret,
            { expiresIn: '1h' }
        );
        const req = mockReq({
            ip: '203.0.113.42',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(resolveApiRateLimitKey(req)).toBe('user:user-123');
    });

    it('keys valid authenticated cookie JWT requests by userId', () => {
        const token = jwt.sign(
            { userId: 'cookie-user', email: 'c@example.com' },
            config.jwt.secret,
            { expiresIn: '1h' }
        );
        const req = mockReq({
            ip: '203.0.113.42',
            cookies: { jwt_access: token },
        });
        expect(resolveApiRateLimitKey(req)).toBe('user:cookie-user');
    });

    it('isolates expired signed tokens from both active user sessions and anonymous IP buckets', () => {
        const expiredToken = jwt.sign(
            { userId: 'user-123', email: 'u@example.com', exp: Math.floor(Date.now() / 1000) - 60 },
            config.jwt.secret
        );
        const req = mockReq({
            ip: '203.0.113.42',
            headers: { authorization: `Bearer ${expiredToken}` },
        });
        expect(resolveApiRateLimitKey(req)).toBe('expired-user:user-123:203.0.113.42');
    });

    it('isolates malformed or forged tokens into invalid-token IP bucket', () => {
        const forgedToken = jwt.sign(
            { userId: 'victim-user', email: 'v@example.com' },
            'wrong-secret',
            { expiresIn: '1h' }
        );
        const req = mockReq({
            ip: '203.0.113.42',
            headers: { authorization: `Bearer ${forgedToken}` },
        });
        expect(resolveApiRateLimitKey(req)).toBe('invalid-token:203.0.113.42');
    });

    it('keys unauthenticated requests by anon:ip', () => {
        const req = mockReq({ ip: '203.0.113.42' });
        expect(resolveApiRateLimitKey(req)).toBe('anon:203.0.113.42');
    });
});
