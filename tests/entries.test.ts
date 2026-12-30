/**
 * Entries Routes — Unit Tests
 * Uses jest.unstable_mockModule (ESM-native) + dynamic import for correct hoisting.
 * Covers: auth middleware guard + all input validation rules.
 */

import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import jwt from 'jsonwebtoken';

if (process.versions.bun) {
    const { mock } = await import('bun:test');
    (jest as any).unstable_mockModule = (modulePath: string, factory: any) => {
        return mock.module(modulePath, factory);
    };
}

// ─── Mock functions ───────────────────────────────────────────────────────────

const mockCheckDb = jest.fn<() => Promise<boolean>>();
const mockAwardXp = jest.fn();
const mockTmdbMovie = jest.fn();
const mockTmdbTv = jest.fn();

// ─── ESM module mocks ─────────────────────────────────────────────────────────

await jest.unstable_mockModule('../src/db/index.js', () => ({
    db: {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: jest.fn(() => ({
            offset: jest.fn().mockReturnThis(),
            then: (resolve: any) => Promise.resolve([]).then(resolve),
        })),
        orderBy: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        onConflictDoNothing: jest.fn().mockResolvedValue([]),
        returning: jest.fn().mockResolvedValue([{ id: 'mock-id' }]),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
        query: { entries: { findFirst: jest.fn() } },
        then: (resolve: any) => Promise.resolve([]).then(resolve),
    },
    checkDbHealth: mockCheckDb,
}));

await jest.unstable_mockModule('../src/config/swagger.js', () => ({ default: {} }));

await jest.unstable_mockModule('../src/services/xp.service.js', () => ({
    xpService: {
        awardXp: mockAwardXp,
        updateStreakAndCheckBadges: jest.fn<() => Promise<any>>().mockResolvedValue(undefined),
    },
    XpAction: { LOG_WATCH: 'LOG_WATCH', WRITE_REVIEW: 'WRITE_REVIEW' },
}));

await jest.unstable_mockModule('../src/services/tmdb.service.js', () => ({
    default: { getMovieDetails: mockTmdbMovie, getTVShowDetails: mockTmdbTv },
}));

await jest.unstable_mockModule('../src/services/auth.service.js', () => ({
    authService: { register: jest.fn(), login: jest.fn(), refresh: jest.fn(), changePassword: jest.fn() },
    getFullAuthUser: jest.fn(),
    getActiveTokenVersion: jest.fn().mockResolvedValue(1),
}));

const { googleAuthService } = await import('../src/services/google-auth.service.js');
(googleAuthService as any).loginOrRegister = jest.fn();

await jest.unstable_mockModule('../src/services/notification.service.js', () => ({
    notificationService: { createNotification: jest.fn(), getNotifications: jest.fn(), markAsRead: jest.fn(), markAllAsRead: jest.fn(), getUnreadCount: jest.fn() },
    default: { createNotification: jest.fn(), getNotifications: jest.fn(), markAsRead: jest.fn(), markAllAsRead: jest.fn(), getUnreadCount: jest.fn() },
}));

// ─── Dynamic imports after mocks ─────────────────────────────────────────────

const { default: request } = await import('supertest');
const { default: app } = await import('../src/app.js');
const { db } = await import('../src/db/index.js');

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TEST_USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const VALID_UUID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function makeToken(userId = TEST_USER_ID): string {
    return jwt.sign({ userId, email: 'test@example.com' }, JWT_SECRET, { expiresIn: '1h' });
}

const authHeader = `Bearer ${makeToken()}`;

beforeEach(() => {
    jest.clearAllMocks();
    mockCheckDb.mockResolvedValue(true);
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Auth middleware — entries routes', () => {
    it('401 — GET /entries without token', async () => {
        const res = await request(app).get('/api/v1/entries');
        expect(res.status).toBe(401);
        expect(res.body.error).toMatch(/token/i);
    });

    it('401 — POST /entries without token', async () => {
        const res = await request(app).post('/api/v1/entries').send({});
        expect(res.status).toBe(401);
    });

    it('401 — GET /entries with malformed token', async () => {
        const res = await request(app)
            .get('/api/v1/entries')
            .set('Authorization', 'Bearer this.is.not.valid');
        expect(res.status).toBe(401);
        expect(res.body.error).toMatch(/invalid|expired/i);
    });

    it('401 — DELETE /entries/:id without token', async () => {
        const res = await request(app).delete(`/api/v1/entries/${VALID_UUID}`);
        expect(res.status).toBe(401);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/v1/entries — input validation', () => {
    it('400 — missing required field: title', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, type: 'MOVIE' });

        expect(res.status).toBe(400);
        expect(res.body.errors).toBeDefined();
    });

    it('400 — missing required field: type', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test Movie' });

        expect(res.status).toBe(400);
    });

    it('400 — missing required field: tmdbId', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ title: 'Test Movie', type: 'MOVIE' });

        expect(res.status).toBe(400);
    });

    it('400 — invalid entry type (not MOVIE | TV_SHOW | EPISODE)', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'ANIME' });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('Invalid entry type');
        expect(res.body.details).toBeDefined();
        expect(res.body.errors).toBeDefined();
    });

    it('normalizes lowercase type ("movie" / "tv") on POST /entries', async () => {
        const movieRes = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Fight Club', type: 'movie' });
        expect(movieRes.status).not.toBe(400);

        const tvRes = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 1396, title: 'Breaking Bad', type: 'tv' });
        expect(tvRes.status).not.toBe(400);
    });

    it('400 — rating above max (> 10)', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', rating: 11 });

        expect(res.status).toBe(400);
    });

    it('403 — blocks movie logging if user email is not verified', async () => {
        const unverifiedToken = jwt.sign(
            { userId: TEST_USER_ID, email: 'test@example.com', isEmailVerified: false },
            JWT_SECRET,
            { expiresIn: '1h' }
        );
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', `Bearer ${unverifiedToken}`)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', watchedAt: new Date().toISOString() });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('email_verification_required');
    });

    it('400 — rating below min (< 0)', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', rating: -1 });

        expect(res.status).toBe(400);
    });

    it('400 — invalid watchedAt date string', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', watchedAt: 'not-a-date' });

        expect(res.status).toBe(400);
    });

    it('400 — tags must be an array, not a string', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', tags: 'action' });

        expect(res.status).toBe(400);
    });

    it('400 — tmdbId must be an integer, not a string', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 'abc', title: 'Test', type: 'MOVIE' });

        expect(res.status).toBe(400);
    });

    it('400 — isRewatch must be boolean', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({ tmdbId: 550, title: 'Test', type: 'MOVIE', isRewatch: 'yes' });

        expect(res.status).toBe(400);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('GET /api/v1/entries/:id — param validation', () => {
    it('400 — rejects non-UUID id param', async () => {
        const res = await request(app)
            .get('/api/v1/entries/not-a-uuid')
            .set('Authorization', authHeader);

        expect(res.status).toBe(400);
    });

    it('400 — rejects numeric id param', async () => {
        const res = await request(app)
            .get('/api/v1/entries/12345')
            .set('Authorization', authHeader);

        expect(res.status).toBe(400);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('PUT /api/v1/entries/:id — param & body validation', () => {
    it('400 — rejects non-UUID id param', async () => {
        const res = await request(app)
            .put('/api/v1/entries/not-a-uuid')
            .set('Authorization', authHeader)
            .send({ title: 'Updated' });

        expect(res.status).toBe(400);
    });

    it('400 — rejects empty title string (whitespace only)', async () => {
        const res = await request(app)
            .put(`/api/v1/entries/${VALID_UUID}`)
            .set('Authorization', authHeader)
            .send({ title: '   ' });

        expect(res.status).toBe(400);
    });

    it('400 — rejects invalid type on update', async () => {
        const res = await request(app)
            .put(`/api/v1/entries/${VALID_UUID}`)
            .set('Authorization', authHeader)
            .send({ type: 'CARTOON' });

        expect(res.status).toBe(400);
    });

    it('400 — rejects rating > 10 on update', async () => {
        const res = await request(app)
            .put(`/api/v1/entries/${VALID_UUID}`)
            .set('Authorization', authHeader)
            .send({ rating: 11 });

        expect(res.status).toBe(400);
    });

    it('accepts nullable and empty-string watchedAt on update', async () => {
        const REAL_UUID = 'c7b5a886-3538-4e1b-b72e-d0a473216834';
        const res = await request(app)
            .put(`/api/v1/entries/${REAL_UUID}`)
            .set('Authorization', authHeader)
            .send({ watchedAt: null, rating: null, review: null, tags: null });

        // Status 404 means validation passed and handler proceeded to db lookup (mocked db has no entry)
        expect(res.status).not.toBe(400);

        const emptyDateRes = await request(app)
            .put(`/api/v1/entries/${REAL_UUID}`)
            .set('Authorization', authHeader)
            .send({ watchedAt: '', startedAt: '', completedAt: '' });
        expect(emptyDateRes.status).not.toBe(400);
    });

    it('accepts valid ISO date strings for watchedAt and completedAt on update without error', async () => {
        const REAL_UUID = 'c7b5a886-3538-4e1b-b72e-d0a473216834';
        const res = await request(app)
            .put(`/api/v1/entries/${REAL_UUID}`)
            .set('Authorization', authHeader)
            .send({
                watchedAt: '2026-11-22T17:27:11.258Z',
                completedAt: '2026-11-22T17:27:11.258Z',
                isWatching: false,
                rating: 8.5,
                review: 'Great show!'
            });

        expect(res.status).not.toBe(400);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('DELETE /api/v1/entries/:id — param validation', () => {
    it('400 — rejects non-UUID id param', async () => {
        const res = await request(app)
            .delete('/api/v1/entries/bad-id')
            .set('Authorization', authHeader);

        expect(res.status).toBe(400);
    });

    it('400 — rejects numeric id param', async () => {
        const res = await request(app)
            .delete('/api/v1/entries/99999')
            .set('Authorization', authHeader);

        expect(res.status).toBe(400);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('GET /api/v1/entries/media/:tmdbId/social — validation & auth', () => {
    it('401 — rejects unauthenticated request', async () => {
        const res = await request(app).get('/api/v1/entries/media/550/social');
        expect(res.status).toBe(401);
    });

    it('400 — rejects non-numeric tmdbId param', async () => {
        const res = await request(app)
            .get('/api/v1/entries/media/not-a-number/social')
            .set('Authorization', authHeader);

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Invalid TMDb ID/i);
    });

    it('200 — returns userEntry and friendsEntries structure successfully', async () => {
        const res = await request(app)
            .get('/api/v1/entries/media/550/social')
            .set('Authorization', authHeader);

        expect(res.status).toBe(200);
        expect(res.body).toHaveProperty('userEntry');
        expect(res.body).toHaveProperty('friendsEntries');
        expect(Array.isArray(res.body.friendsEntries)).toBe(true);
    });

    it('accepts watchBuddyIds on entry creation without crashing', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({
                tmdbId: 550,
                title: 'Fight Club',
                type: 'MOVIE',
                rating: 9,
                watchBuddyIds: ['550e8400-e29b-41d4-a716-446655440001']
            });

        expect(res.status).not.toBe(500);
    });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('loggedAt auto-timestamp, unspecifiedDate, and sort options', () => {
    it('accepts sortBy=loggedAt in GET /api/v1/entries without error', async () => {
        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const res = await request(app)
            .get('/api/v1/entries?sortBy=loggedAt&order=desc')
            .set('Authorization', authHeader);

        expect(res.status).toBe(200);
        expect(db.orderBy).toHaveBeenCalled();
    });

    it('accepts sortBy=createdAt, sortBy=watchedAt, and sortBy=completedAt in GET /api/v1/entries without error', async () => {
        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const res = await request(app)
            .get('/api/v1/entries?sortBy=createdAt&order=asc')
            .set('Authorization', authHeader);

        expect(res.status).toBe(200);
        expect(db.orderBy).toHaveBeenCalled();

        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const completedDescRes = await request(app)
            .get('/api/v1/entries?sortBy=completedAt&order=desc')
            .set('Authorization', authHeader);

        expect(completedDescRes.status).toBe(200);

        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const completedAscRes = await request(app)
            .get('/api/v1/entries?sortBy=completedAt&order=asc')
            .set('Authorization', authHeader);

        expect(completedAscRes.status).toBe(200);
    });

    it('sets loggedAt automatically and keeps watchedAt & completedAt null when unspecifiedDate is true', async () => {
        const res = await request(app)
            .post('/api/v1/entries')
            .set('Authorization', authHeader)
            .send({
                tmdbId: 550,
                title: 'Fight Club',
                type: 'MOVIE',
                watchedAt: null,
                unspecifiedDate: true,
                rating: 8.5,
            });

        expect(res.status).not.toBe(500);
        const valuesCalls = (db.values as jest.Mock).mock.calls;
        if (valuesCalls.length > 0) {
            const insertedPayload = valuesCalls[0][0] as any;
            expect(insertedPayload.watchedAt).toBeNull();
            expect(insertedPayload.completedAt).toBeNull();
            expect(insertedPayload.loggedAt).toBeInstanceOf(Date);
        }
    });

    it('accepts suggestedByUserId=any, valid UUID, and invalid UUID safely on GET /api/v1/entries', async () => {
        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const anyRes = await request(app)
            .get('/api/v1/entries?suggestedByUserId=any')
            .set('Authorization', authHeader);
        expect(anyRes.status).toBe(200);

        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const uuidRes = await request(app)
            .get('/api/v1/entries?suggestedByUserId=11111111-1111-4111-8111-111111111111')
            .set('Authorization', authHeader);
        expect(uuidRes.status).toBe(200);

        (db.where as jest.Mock)
            .mockImplementationOnce(() => db)
            .mockImplementationOnce(() => Promise.resolve([{ total: 0 }]));

        const invalidRes = await request(app)
            .get('/api/v1/entries?suggestedByUserId=not-a-uuid')
            .set('Authorization', authHeader);
        expect(invalidRes.status).toBe(200);
    });

    it('validates and updates playback progress via PATCH /api/v1/entries/:id/progress', async () => {
        const unauthRes = await request(app)
            .patch('/api/v1/entries/11111111-1111-4111-8111-111111111111/progress')
            .send({ progressSeconds: 2400 });
        expect(unauthRes.status).toBe(401);

        const badIdRes = await request(app)
            .patch('/api/v1/entries/not-a-uuid/progress')
            .set('Authorization', authHeader)
            .send({ progressSeconds: 2400 });
        expect(badIdRes.status).toBe(400);

        const outOfRangeRes = await request(app)
            .patch('/api/v1/entries/11111111-1111-4111-8111-111111111111/progress')
            .set('Authorization', authHeader)
            .send({ progressSeconds: -10 });
        expect(outOfRangeRes.status).toBe(400);

        (db.limit as jest.Mock).mockResolvedValueOnce([{ id: '11111111-1111-4111-8111-111111111111', userId: 'test-user-id-1' }]);
        (db.returning as jest.Mock).mockResolvedValueOnce([
            {
                id: '11111111-1111-4111-8111-111111111111',
                tmdbId: 550,
                title: 'Fight Club',
                type: 'MOVIE',
                isWatching: true,
                progressSeconds: 2520,
                totalRuntimeSeconds: 8340,
                currentSeason: null,
                currentEpisode: null,
                updatedAt: new Date().toISOString(),
            },
        ]);

        const okRes = await request(app)
            .patch('/api/v1/entries/11111111-1111-4111-8111-111111111111/progress')
            .set('Authorization', authHeader)
            .send({ progressSeconds: 2520, totalRuntimeSeconds: 8340 });

        expect(okRes.status).toBe(200);
        expect(okRes.body.entry.progressSeconds).toBe(2520);
        expect(okRes.body.entry.totalRuntimeSeconds).toBe(8340);
    });

    afterAll(async () => {
        if (process.versions.bun) {
            const { mock } = await import('bun:test');
            mock.restore();
        }
    });
});
