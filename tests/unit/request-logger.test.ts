/**
 * Lean Request Logger Middleware Unit Tests
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {
    sanitizeUrlPath,
    createRequestLoggerMiddleware,
} from '../../src/middleware/request-logger.middleware.js';
import { errorHandler, AppError } from '../../src/middleware/error.middleware.js';

describe('Lean Request Logger Middleware Tests', () => {
    let errorSpy: jest.SpiedFunction<typeof console.error>;
    let warnSpy: jest.SpiedFunction<typeof console.warn>;
    let logSpy: jest.SpiedFunction<typeof console.log>;

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
        logSpy.mockRestore();
        delete process.env.REQUEST_LOG_ALL;
    });

    it('redacts sensitive query parameters without altering non-sensitive params', () => {
        expect(sanitizeUrlPath('/api/v1/auth/verify?token=secret123&email=user@example.com&code=999999')).toBe(
            '/api/v1/auth/verify?token=%5BREDACTED%5D&email=user%40example.com&code=%5BREDACTED%5D'
        );
        expect(sanitizeUrlPath('/api/v1/feed?page=2')).toBe('/api/v1/feed?page=2');
    });

    it('attaches X-Request-Id and emits nothing for fast healthy 200 responses', async () => {
        const app = express();
        app.use(createRequestLoggerMiddleware({ slowThresholdMs: 2000, forceEmit: true }));
        app.get('/api/v1/ping', (_req, res) => res.json({ ok: true }));
        app.get('/health', (_req, res) => res.json({ status: 'ok' }));

        const pingRes = await request(app).get('/api/v1/ping');
        expect(pingRes.status).toBe(200);
        expect(pingRes.headers['x-request-id']).toBeTruthy();

        const healthRes = await request(app).get('/health');
        expect(healthRes.status).toBe(200);

        expect(errorSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        expect(logSpy).not.toHaveBeenCalled();
    });

    it('logs structured JSON warn for 4xx responses including body error message', async () => {
        const app = express();
        app.use(createRequestLoggerMiddleware({ slowThresholdMs: 2000, forceEmit: true }));
        app.get('/api/v1/lists', (_req, res) => {
            res.status(401).json({ error: 'Invalid or expired token' });
        });

        const res = await request(app).get('/api/v1/lists').set('x-request-id', 'trace-401-abc');
        expect(res.status).toBe(401);
        expect(res.headers['x-request-id']).toBe('trace-401-abc');

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const entry = JSON.parse(String(warnSpy.mock.calls[0][0]));
        expect(entry).toMatchObject({
            level: 'warn',
            type: 'http_request',
            requestId: 'trace-401-abc',
            method: 'GET',
            path: '/api/v1/lists',
            statusCode: 401,
            error: 'Invalid or expired token',
        });
    });

    it('logs structured JSON error for 5xx errors and preserves errorHandler context', async () => {
        const app = express();
        app.use(createRequestLoggerMiddleware({ slowThresholdMs: 2000, forceEmit: true }));
        app.get('/api/v1/boom', (_req, _res, next) => {
            next(new AppError('Database unavailable', 503, 'db_down'));
        });
        app.use(errorHandler);

        const res = await request(app).get('/api/v1/boom');
        expect(res.status).toBe(503);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        const entry = JSON.parse(String(errorSpy.mock.calls[0][0]));
        expect(entry).toMatchObject({
            level: 'error',
            statusCode: 503,
            errorCode: 'db_down',
            error: 'Database unavailable',
        });
    });

    it('logs structured JSON warn for slow requests exceeding threshold', async () => {
        const app = express();
        app.use(createRequestLoggerMiddleware({ slowThresholdMs: 25, forceEmit: true }));
        app.get('/api/v1/slow', async (_req, res) => {
            await new Promise((r) => setTimeout(r, 40));
            res.json({ ok: true });
        });

        const res = await request(app).get('/api/v1/slow');
        expect(res.status).toBe(200);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        const entry = JSON.parse(String(warnSpy.mock.calls[0][0]));
        expect(entry.level).toBe('warn');
        expect(entry.statusCode).toBe(200);
        expect(entry.durationMs).toBeGreaterThanOrEqual(25);
    });
});
