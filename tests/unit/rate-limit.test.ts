import { describe, it, expect } from '@jest/globals';
import type { Request } from 'express';
import { resolveRateLimitIp } from '../../src/middleware/rate-limit.middleware.js';

function mockReq(overrides: Partial<Request> = {}): Request {
    return {
        ip: '',
        headers: {},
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
