import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import feedNewsService from '../../src/services/feed-news.service.js';
import tmdbService from '../../src/services/tmdb.service.js';
import { feedNewsCache, invalidateUserCaches } from '../../src/utils/cache.util.js';

function isoDateDaysAgo(days: number): string {
    return new Date(Date.now() - days * 86400000).toISOString().split('T')[0];
}

function isoDateDaysFromNow(days: number): string {
    return new Date(Date.now() + days * 86400000).toISOString().split('T')[0];
}

const TMDB_METHODS = [
    'getTVShowDetails',
    'getMovieDetails',
    'getCollectionDetails',
    'getNowPlayingMovies',
    'getUpcomingMovies',
    'getOnTheAirTV',
    'discoverMedia',
] as const;

function ensureTmdbMethodsExist() {
    for (const method of TMDB_METHODS) {
        if (typeof (tmdbService as any)[method] !== 'function') {
            (tmdbService as any)[method] = async () => ({ results: [] });
        }
    }
}

describe('FeedNewsService Unit Tests', () => {
    const testUserId = 'test-user-news-1';

    beforeEach(() => {
        ensureTmdbMethodsExist();
        invalidateUserCaches(testUserId);
        jest.restoreAllMocks();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('detects NEW_SEASON updates for shows the user watched or is watching', async () => {
        const recentPremier = isoDateDaysAgo(5);

        jest.spyOn(tmdbService, 'getTVShowDetails').mockResolvedValue({
            id: 1399,
            name: 'Severance',
            poster_path: '/sev.jpg',
            backdrop_path: '/sev-bg.jpg',
            overview: 'Work-life memories are surgically divided.',
            vote_average: 8.7,
            first_air_date: '2022-02-18',
            number_of_seasons: 2,
            seasons: [
                { season_number: 1, air_date: '2022-02-18', episode_count: 9 },
                { season_number: 2, air_date: recentPremier, episode_count: 10 },
            ],
        });
        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'discoverMedia').mockResolvedValue({ results: [] });

        const news = await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [
                {
                    tmdbId: 1399,
                    title: 'Severance',
                    type: 'TV_SHOW',
                    isWatching: false,
                    currentSeason: 1,
                    currentEpisode: 9,
                },
            ],
            userPrefs: { genres: [], languages: [] },
        });

        const seasonNews = news.find((n) => n.newsMeta.category === 'NEW_SEASON');
        expect(seasonNews).toBeDefined();
        expect(seasonNews?.type).toBe('NEWS');
        expect(seasonNews?.newsMeta.headline).toContain('Season 2');
        expect(seasonNews?.newsMeta.seasonNumber).toBe(2);
        expect(seasonNews?.data.isWatched).toBe(true);
    });

    it('detects NEW_EPISODE and UPCOMING_EPISODE for currently watching shows', async () => {
        const yesterday = isoDateDaysAgo(1);
        const inThreeDays = isoDateDaysFromNow(3);

        jest.spyOn(tmdbService, 'getTVShowDetails').mockImplementation(async (id: number) => {
            if (id === 60625) {
                return {
                    id: 60625,
                    name: 'The Pitt',
                    poster_path: '/pitt.jpg',
                    backdrop_path: '/pitt-bg.jpg',
                    overview: 'Hospital emergency room drama.',
                    vote_average: 8.4,
                    first_air_date: '2025-01-09',
                    number_of_seasons: 1,
                    seasons: [{ season_number: 1, air_date: '2025-01-09', episode_count: 15 }],
                    last_episode_to_air: {
                        season_number: 1,
                        episode_number: 6,
                        name: 'Shift Six',
                        air_date: yesterday,
                    },
                };
            }
            return {
                id: 60626,
                name: 'Next Air Show',
                poster_path: '/next.jpg',
                backdrop_path: '/next-bg.jpg',
                overview: 'Upcoming episode weekly.',
                vote_average: 8.1,
                first_air_date: '2025-01-01',
                number_of_seasons: 1,
                seasons: [{ season_number: 1, air_date: '2025-01-01', episode_count: 10 }],
                next_episode_to_air: {
                    season_number: 1,
                    episode_number: 7,
                    name: 'Critical Hour',
                    air_date: inThreeDays,
                },
            };
        });
        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'discoverMedia').mockResolvedValue({ results: [] });

        const news = await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [
                {
                    tmdbId: 60625,
                    title: 'The Pitt',
                    type: 'TV_SHOW',
                    isWatching: true,
                    currentSeason: 1,
                    currentEpisode: 5,
                },
                {
                    tmdbId: 60626,
                    title: 'Next Air Show',
                    type: 'TV_SHOW',
                    isWatching: true,
                    currentSeason: 1,
                    currentEpisode: 6,
                },
            ],
            userPrefs: { genres: [], languages: [] },
        });

        const epNews = news.find((n) => n.newsMeta.category === 'NEW_EPISODE');
        const upcomingEpNews = news.find((n) => n.newsMeta.category === 'UPCOMING_EPISODE');
        expect(epNews).toBeDefined();
        expect(epNews?.newsMeta.headline).toContain('S1 E6');
        expect(upcomingEpNews).toBeDefined();
        expect(upcomingEpNews?.newsMeta.headline).toContain('S1 E7');
    });

    it('detects SEQUEL_NEWS from watched movie collection releases', async () => {
        const sequelDate = isoDateDaysFromNow(20);

        jest.spyOn(tmdbService, 'getMovieDetails').mockResolvedValue({
            id: 438631,
            title: 'Dune',
            belongs_to_collection: { id: 726871, name: 'Dune Collection' },
        });
        jest.spyOn(tmdbService, 'getCollectionDetails').mockResolvedValue({
            id: 726871,
            name: 'Dune Collection',
            parts: [
                { id: 438631, title: 'Dune', release_date: '2021-10-22', vote_average: 7.8 },
                {
                    id: 693134,
                    title: 'Dune: Messiah',
                    release_date: sequelDate,
                    poster_path: '/messiah.jpg',
                    backdrop_path: '/messiah-bg.jpg',
                    overview: 'Continuing the epic.',
                    vote_average: 8.5,
                },
            ],
        });
        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'discoverMedia').mockResolvedValue({ results: [] });

        const news = await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [
                {
                    tmdbId: 438631,
                    title: 'Dune',
                    type: 'MOVIE',
                    isWatching: false,
                },
            ],
            userPrefs: { genres: [], languages: [] },
        });

        const sequelNews = news.find((n) => n.newsMeta.category === 'SEQUEL_NEWS');
        expect(sequelNews).toBeDefined();
        expect(sequelNews?.newsMeta.headline).toContain('Dune: Messiah');
        expect(sequelNews?.data.tmdbId).toBe(693134);
    });

    it('surfaces preference-tailored IN_THEATERS & COMING_SOON news matching user language & genre', async () => {
        const today = isoDateDaysAgo(2);
        const upcoming = isoDateDaysFromNow(14);

        const discoverSpy = jest.spyOn(tmdbService, 'discoverMedia').mockImplementation(async (opts: any) => {
            if (opts.mediaType === 'movie' && opts.primaryReleaseDateGte && opts.primaryReleaseDateLte === new Date().toISOString().split('T')[0]) {
                return {
                    results: [
                        { id: 9001, title: 'Kalki 2898 AD: Part 2', release_date: today, overview: 'Telugu Sci-Fi', vote_average: 8.2 },
                    ],
                };
            }
            if (opts.mediaType === 'movie') {
                return {
                    results: [
                        { id: 9002, title: 'Future Horizon', release_date: upcoming, overview: 'Upcoming Sci-Fi', vote_average: 7.9 },
                    ],
                };
            }
            return { results: [] };
        });

        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });

        const news = await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [],
            userPrefs: { languages: ['te'], genres: ['Sci-Fi'] },
        });

        expect(discoverSpy).toHaveBeenCalled();
        const inTheaters = news.find((n) => n.newsMeta.category === 'IN_THEATERS');
        const comingSoon = news.find((n) => n.newsMeta.category === 'COMING_SOON');
        expect(inTheaters?.data.title).toBe('Kalki 2898 AD: Part 2');
        expect(inTheaters?.newsMeta.preferenceTag).toContain('Telugu');
        expect(comingSoon?.data.title).toBe('Future Horizon');
    });

    it('uses optimistic memory cache on repeat calls and clears it via invalidateUserCaches', async () => {
        const tvSpy = jest.spyOn(tmdbService, 'getTVShowDetails').mockResolvedValue({
            id: 100,
            name: 'Cached Show',
            number_of_seasons: 2,
            seasons: [
                { season_number: 1, air_date: '2022-01-01', episode_count: 8 },
                { season_number: 2, air_date: isoDateDaysAgo(3), episode_count: 8 },
            ],
        });
        tvSpy.mockClear();
        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'discoverMedia').mockResolvedValue({ results: [] });

        await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [{ tmdbId: 100, title: 'Cached Show', type: 'TV_SHOW', isWatching: false, currentSeason: 1 }],
            userPrefs: { genres: [], languages: [] },
        });
        expect(tvSpy).toHaveBeenCalledTimes(1);
        expect(feedNewsCache.get(testUserId)).toBeDefined();

        // Second call hits warm memory cache without extra TMDb calls
        await feedNewsService.getPersonalizedNews(testUserId);
        expect(tvSpy).toHaveBeenCalledTimes(1);

        // Cache invalidation removes user cache
        invalidateUserCaches(testUserId);
        expect(feedNewsCache.get(testUserId)).toBeUndefined();
    });

    it('falls back gracefully to global cinema news when personalization exceeds 450ms budget', async () => {
        jest.spyOn(tmdbService, 'getTVShowDetails').mockImplementation(
            () => new Promise((resolve) => setTimeout(() => resolve({ id: 200, name: 'Slow Show', number_of_seasons: 2 }), 650))
        );
        jest.spyOn(tmdbService, 'getNowPlayingMovies').mockResolvedValue({
            results: [{ id: 555, title: 'Global Theater Hit', release_date: isoDateDaysAgo(1), overview: 'Now in cinemas', vote_average: 7.5 }],
        });
        jest.spyOn(tmdbService, 'getUpcomingMovies').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'getOnTheAirTV').mockResolvedValue({ results: [] });
        jest.spyOn(tmdbService, 'discoverMedia').mockResolvedValue({ results: [] });

        const news = await feedNewsService.getPersonalizedNews(testUserId, {
            userEntries: [{ tmdbId: 200, title: 'Slow Show', type: 'TV_SHOW', isWatching: true, currentSeason: 1 }],
            userPrefs: { genres: [], languages: [] },
        });

        expect(news.some((n) => n.data.tmdbId === 555)).toBe(true);
    });
});
