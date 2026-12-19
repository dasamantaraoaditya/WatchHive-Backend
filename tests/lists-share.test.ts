/**
 * Lists / Ranking Stack Sharing — Unit Tests
 * Covers: GET /api/v1/lists/:listId/public (validation, privacy, owner preview, enriched output).
 */

import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import jwt from 'jsonwebtoken';

if (process.versions.bun) {
    const { mock } = await import('bun:test');
    (jest as any).unstable_mockModule = (modulePath: string, factory: any) => {
        return mock.module(modulePath, factory);
    };
}

const mockCheckDb = jest.fn<() => Promise<boolean>>();
const mockFindFirstList = jest.fn<() => Promise<any>>();
const mockSelectResult = jest.fn<() => Promise<any[]>>();
const mockTmdbMovie = jest.fn<() => Promise<any>>();
const mockTmdbTv = jest.fn<() => Promise<any>>();

await jest.unstable_mockModule('../src/db/index.js', () => ({
    db: {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn(() => mockSelectResult()),
        query: {
            lists: {
                findFirst: mockFindFirstList,
                findMany: jest.fn().mockResolvedValue([]),
            },
        },
        then: (resolve: any) => Promise.resolve([]).then(resolve),
    },
    checkDbHealth: mockCheckDb,
}));

await jest.unstable_mockModule('../src/config/swagger.js', () => ({ default: {} }));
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

const { default: request } = await import('supertest');
const { default: app } = await import('../src/app.js');

const OWNER_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_USER_ID = '22222222-2222-2222-2222-222222222222';
const STACK_ID = '33333333-3333-3333-3333-333333333333';
const JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

function makeToken(userId: string): string {
    return jwt.sign({ userId, email: 'test@example.com' }, JWT_SECRET, { expiresIn: '1h' });
}

beforeEach(() => {
    jest.clearAllMocks();
    mockCheckDb.mockResolvedValue(true);
});

describe('GET /api/v1/lists/:listId/public', () => {
    it('400 — rejects invalid UUID listId', async () => {
        const res = await request(app).get('/api/v1/lists/not-a-uuid/public');
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Invalid list ID/i);
    });

    it('404 — returns 404 when stack does not exist', async () => {
        mockFindFirstList.mockResolvedValueOnce(null);
        const res = await request(app).get(`/api/v1/lists/${STACK_ID}/public`);
        expect(res.status).toBe(404);
    });

    it('403 — denies anonymous viewer when stack is private', async () => {
        mockFindFirstList.mockResolvedValueOnce({
            id: STACK_ID,
            userId: OWNER_ID,
            name: 'Secret Stack',
            isPublic: false,
            items: [],
        });
        mockSelectResult.mockResolvedValueOnce([
            {
                id: OWNER_ID,
                username: 'animefan',
                displayName: 'Anime Fan',
                profilePictureUrl: null,
                isPrivate: false,
                privacyLevel: 'PUBLIC',
                showRankings: true,
            },
        ]);

        const res = await request(app).get(`/api/v1/lists/${STACK_ID}/public`);
        expect(res.status).toBe(403);
    });

    it('200 — returns enriched public stack & owner profile for anonymous visitor', async () => {
        mockFindFirstList.mockResolvedValueOnce({
            id: STACK_ID,
            userId: OWNER_ID,
            name: 'Top Anime',
            description: 'My all-time favorites',
            type: 'RANKING_STACK',
            isPublic: true,
            items: [
                {
                    id: 'item-1',
                    listId: STACK_ID,
                    tmdbId: 1429,
                    mediaType: 'tv',
                    orderIndex: 0,
                    addedAt: new Date().toISOString(),
                },
            ],
        });
        // Owner lookup
        mockSelectResult
            .mockResolvedValueOnce([
                {
                    id: OWNER_ID,
                    username: 'animefan',
                    displayName: 'Anime Fan',
                    profilePictureUrl: null,
                    isPrivate: false,
                    privacyLevel: 'PUBLIC',
                    showRankings: true,
                },
            ])
            // Local entry lookup for item-1
            .mockResolvedValueOnce([
                {
                    title: 'Attack on Titan',
                    rating: '9.5',
                    review: 'Masterpiece',
                    tags: ['Anime'],
                    watchedAt: new Date().toISOString(),
                    posterPath: '/aot-poster.jpg',
                    backdropPath: '/aot-backdrop.jpg',
                },
            ]);

        mockTmdbTv.mockResolvedValueOnce({
            name: 'Attack on Titan',
            poster_path: '/aot-poster.jpg',
            backdrop_path: '/aot-backdrop.jpg',
            first_air_date: '2013-04-07',
            vote_average: 8.7,
            genres: [{ name: 'Animation' }, { name: 'Action & Adventure' }],
        });

        const res = await request(app).get(`/api/v1/lists/${STACK_ID}/public`);
        expect(res.status).toBe(200);
        expect(res.body.list.name).toBe('Top Anime');
        expect(res.body.owner.username).toBe('animefan');
        expect(res.body.items).toHaveLength(1);
        expect(res.body.items[0].title).toBe('Attack on Titan');
        expect(res.body.items[0].posterPath).toBe('/aot-poster.jpg');
        expect(res.body.items[0].localRating).toBe(9.5);
    });

    it('200 — allows owner to view their own private stack', async () => {
        mockFindFirstList.mockResolvedValueOnce({
            id: STACK_ID,
            userId: OWNER_ID,
            name: 'Draft Top 10',
            type: 'RANKING_STACK',
            isPublic: false,
            items: [],
        });
        mockSelectResult.mockResolvedValueOnce([
            {
                id: OWNER_ID,
                username: 'animefan',
                displayName: 'Anime Fan',
                profilePictureUrl: null,
                isPrivate: true,
                privacyLevel: 'PRIVATE',
                showRankings: false,
            },
        ]);

        const res = await request(app)
            .get(`/api/v1/lists/${STACK_ID}/public`)
            .set('Authorization', `Bearer ${makeToken(OWNER_ID)}`);

        expect(res.status).toBe(200);
        expect(res.body.list.name).toBe('Draft Top 10');
    });

    it('403 — blocks non-follower from FOLLOWERS_ONLY owner', async () => {
        mockFindFirstList.mockResolvedValueOnce({
            id: STACK_ID,
            userId: OWNER_ID,
            name: 'Top Movies',
            type: 'RANKING_STACK',
            isPublic: true,
            items: [],
        });
        mockSelectResult
            .mockResolvedValueOnce([
                {
                    id: OWNER_ID,
                    username: 'cinema',
                    displayName: 'Cinema',
                    profilePictureUrl: null,
                    isPrivate: true,
                    privacyLevel: 'FOLLOWERS_ONLY',
                    showRankings: true,
                },
            ])
            .mockResolvedValueOnce([]); // Not following

        const res = await request(app)
            .get(`/api/v1/lists/${STACK_ID}/public`)
            .set('Authorization', `Bearer ${makeToken(OTHER_USER_ID)}`);

        expect(res.status).toBe(403);
    });
});

afterAll(async () => {
    if (process.versions.bun) {
        const { mock } = await import('bun:test');
        mock.restore();
    }
});
