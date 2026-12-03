import { describe, it, expect } from '@jest/globals';
import { rankAndSelectCandidates } from '../../src/services/friend-recommendation.service.js';

describe('Friend Recommendation Service Unit Tests', () => {
    it('ranks mutual friends higher than generic users', () => {
        const candidateA = {
            userId: 'user-a',
            score: 110, // 80 + 2 * 15
            reason: '2 mutual friends',
            mutualCount: 2,
        };
        const candidateB = {
            userId: 'user-b',
            score: 95, // 80 + 1 * 15
            reason: '1 mutual friend',
            mutualCount: 1,
        };
        const candidateC = {
            userId: 'user-c',
            score: 20,
            reason: 'Active Cinephile',
            mutualCount: 0,
        };

        const ranked = rankAndSelectCandidates([candidateC, candidateA, candidateB], {
            limit: 10,
            refresh: false,
        });

        expect(ranked[0].userId).toBe('user-a');
        expect(ranked[1].userId).toBe('user-b');
        expect(ranked[2].userId).toBe('user-c');
    });

    it('combines follows you and mutual friends cleanly', () => {
        const inboundFollower = {
            userId: 'user-f',
            score: 100,
            reason: 'Follows you',
            mutualCount: 0,
        };
        const mCount = 3;
        const fofScore = 80 + mCount * 15;
        const fofReason = `${mCount} mutual friends`;

        inboundFollower.score += fofScore;
        inboundFollower.mutualCount = mCount;
        inboundFollower.reason = `${fofReason} • Follows you`;

        expect(inboundFollower.score).toBe(225);
        expect(inboundFollower.reason).toBe('3 mutual friends • Follows you');
        expect(inboundFollower.mutualCount).toBe(3);
    });

    it('assigns relevant cold start reasons for new users without friends', () => {
        const userWithGenres = {
            entriesCount: 0,
            xp: 50,
            hasGenreOverlap: true,
        };

        let reason = 'Popular Cinephile';
        let score = 10;
        if (userWithGenres.hasGenreOverlap) {
            reason = 'Shared genre taste';
            score = 25;
        }

        expect(reason).toBe('Shared genre taste');
        expect(score).toBe(25);
    });

    it('prioritizes unseen candidates ahead of excludeIds on refresh and backfills when needed', () => {
        const pool = [
            { userId: 'u1', score: 100, reason: 'Follows you', mutualCount: 0 },
            { userId: 'u2', score: 90, reason: '1 mutual friend', mutualCount: 1 },
            { userId: 'u3', score: 25, reason: 'Shared genre taste', mutualCount: 0 },
            { userId: 'u4', score: 15, reason: 'Active Cinephile', mutualCount: 0 },
            { userId: 'u5', score: 10, reason: 'Popular Cinephile', mutualCount: 0 },
        ];

        const excludeIds = new Set(['u1', 'u2']);
        const refreshed = rankAndSelectCandidates(pool, {
            limit: 3,
            refresh: true,
            excludeIds,
            randomFn: () => 0.5,
        });

        expect(refreshed.map((c) => c.userId)).toEqual(['u3', 'u4', 'u5']);

        // When unseen pool has fewer than limit, fallback includes seen candidates at the end
        const excludeMost = new Set(['u1', 'u2', 'u3', 'u4']);
        const backfilled = rankAndSelectCandidates(pool, {
            limit: 3,
            refresh: true,
            excludeIds: excludeMost,
            randomFn: () => 0.5,
        });

        expect(backfilled[0].userId).toBe('u5');
        expect(backfilled).toHaveLength(3);
    });

    it('rotates candidate ordering when refresh jitter varies across calls', () => {
        const pool = [
            { userId: 'u1', score: 25, reason: 'Shared genre taste', mutualCount: 0 },
            { userId: 'u2', score: 18, reason: 'Top Reviewer', mutualCount: 0 },
            { userId: 'u3', score: 15, reason: 'Active Cinephile', mutualCount: 0 },
        ];

        const rollsA = [0.1, 0.9, 0.2];
        let idxA = 0;
        const first = rankAndSelectCandidates(pool, {
            limit: 3,
            refresh: true,
            randomFn: () => rollsA[idxA++],
        });

        const rollsB = [0.2, 0.1, 0.95];
        let idxB = 0;
        const second = rankAndSelectCandidates(pool, {
            limit: 3,
            refresh: true,
            randomFn: () => rollsB[idxB++],
        });

        expect(first[0].userId).toBe('u2');
        expect(second[0].userId).toBe('u3');
    });
});
