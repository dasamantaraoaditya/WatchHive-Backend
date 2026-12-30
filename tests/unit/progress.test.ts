import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import episodeRoutes from '../../src/routes/episode.routes.js';
import { episodeTrackingService } from '../../src/services/episode-tracking.service.js';
import { generateAccessToken } from '../../src/utils/jwt.util.js';

const testApp = express();
testApp.use(express.json());
testApp.use('/api/v1', episodeRoutes);

describe('Episode Playback Bookmark Progress Route', () => {
    const token = generateAccessToken({ userId: 'user-ep-1', email: 'ep@test.com', isEmailVerified: true });

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('rejects invalid tmdbId and out-of-range progressSeconds', async () => {
        await request(testApp)
            .patch('/api/v1/shows/not-a-number/progress')
            .set('Authorization', `Bearer ${token}`)
            .send({ progressSeconds: 900 })
            .expect(400);

        await request(testApp)
            .patch('/api/v1/shows/1399/progress')
            .set('Authorization', `Bearer ${token}`)
            .send({ seasonNumber: 2, episodeNumber: 4, progressSeconds: -5 })
            .expect(400);
    });

    it('saves episode bookmark timestamp via episodeTrackingService.saveEpisodeBookmark', async () => {
        const spy = jest.spyOn(episodeTrackingService, 'saveEpisodeBookmark').mockResolvedValue({
            tmdbId: 1399,
            title: 'Game of Thrones',
            posterPath: '/got.jpg',
            backdropPath: '/got_bg.jpg',
            currentSeason: 2,
            currentEpisode: 4,
            totalEpisodesWatched: 3,
            totalEpisodesCount: 73,
            progressPercentage: 4,
            pausedAtSeconds: 1695,
            totalRuntimeSeconds: 3300,
            pausedSeason: 2,
            pausedEpisode: 4,
            watchedEpisodes: [],
            nextEpisodeUp: { seasonNumber: 2, episodeNumber: 4 },
        });

        const res = await request(testApp)
            .patch('/api/v1/shows/1399/progress')
            .set('Authorization', `Bearer ${token}`)
            .send({
                seasonNumber: 2,
                episodeNumber: 4,
                progressSeconds: 1695,
                totalRuntimeSeconds: 3300,
            })
            .expect(200);

        expect(spy).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: 'user-ep-1',
                tmdbId: 1399,
                seasonNumber: 2,
                episodeNumber: 4,
                progressSeconds: 1695,
                totalRuntimeSeconds: 3300,
            })
        );
        expect(res.body.success).toBe(true);
        expect(res.body.progress.pausedAtSeconds).toBe(1695);
        expect(res.body.progress.pausedSeason).toBe(2);
        expect(res.body.progress.pausedEpisode).toBe(4);
    });
});
