import { describe, it, expect } from '@jest/globals';
import {
    buildYearReviewFromData,
    createYearReviewShareToken,
    verifyYearReviewShareToken,
} from '../src/services/year-review.service.js';

describe('Year-End Review Service', () => {
    it('identifies most frequent suggestor, best quality suggestor, favorite genres, all genres, and top rated shows/movies', () => {
        const result = buildYearReviewFromData({
            year: 2026,
            availableYears: [2026, 2025],
            user: {
                id: 'user-1',
                username: 'aditya',
                displayName: 'Aditya D',
                profilePictureUrl: null,
                level: 10,
                xp: 4200,
                watchStreak: 7,
            },
            yearEntries: [
                {
                    id: 'e1',
                    tmdbId: 693134,
                    title: 'Dune: Part Two',
                    type: 'MOVIE',
                    rating: '9.5',
                    review: 'IMAX triumph',
                    tags: ['Sci-Fi', 'Adventure'],
                    isRewatch: false,
                    isWatching: false,
                    watchedAt: '2026-03-10T18:00:00Z',
                    createdAt: '2026-03-10T18:00:00Z',
                    posterPath: '/dune2.jpg',
                    backdropPath: '/dune2_bg.jpg',
                    suggestedByUserId: 'friend-best',
                    suggestor: {
                        id: 'friend-best',
                        username: 'maya_cinema',
                        displayName: 'Maya Chen',
                        profilePictureUrl: null,
                    },
                    resolvedGenres: ['Sci-Fi', 'Adventure'],
                },
                {
                    id: 'e2',
                    tmdbId: 125988,
                    title: 'Silo',
                    type: 'TV_SHOW',
                    rating: '9.2',
                    review: 'Gripping dystopian mystery',
                    tags: ['Sci-Fi', 'Drama', 'Mystery'],
                    isRewatch: false,
                    isWatching: false,
                    watchedAt: '2026-06-15T18:00:00Z',
                    createdAt: '2026-06-15T18:00:00Z',
                    posterPath: '/silo.jpg',
                    backdropPath: null,
                    suggestedByUserId: 'friend-best',
                    suggestor: {
                        id: 'friend-best',
                        username: 'maya_cinema',
                        displayName: 'Maya Chen',
                        profilePictureUrl: null,
                    },
                    resolvedGenres: ['Sci-Fi', 'Drama', 'Mystery'],
                },
                {
                    id: 'e3',
                    tmdbId: 550,
                    title: 'Fight Club',
                    type: 'MOVIE',
                    rating: '6.0',
                    review: null,
                    tags: ['Thriller'],
                    isRewatch: true,
                    isWatching: false,
                    watchedAt: '2026-06-20T18:00:00Z',
                    createdAt: '2026-06-20T18:00:00Z',
                    posterPath: '/fc.jpg',
                    backdropPath: null,
                    suggestedByUserId: 'friend-freq',
                    suggestor: {
                        id: 'friend-freq',
                        username: 'karan_m',
                        displayName: 'Karan',
                        profilePictureUrl: null,
                    },
                    resolvedGenres: ['Thriller', 'Drama'],
                },
            ],
            yearSuggestions: [
                {
                    id: 's1',
                    fromUserId: 'friend-freq',
                    tmdbId: 101,
                    mediaType: 'movie',
                    createdAt: '2026-02-01T10:00:00Z',
                    fromUser: { id: 'friend-freq', username: 'karan_m', displayName: 'Karan', profilePictureUrl: null },
                },
                {
                    id: 's2',
                    fromUserId: 'friend-freq',
                    tmdbId: 102,
                    mediaType: 'movie',
                    createdAt: '2026-02-02T10:00:00Z',
                    fromUser: { id: 'friend-freq', username: 'karan_m', displayName: 'Karan', profilePictureUrl: null },
                },
                {
                    id: 's3',
                    fromUserId: 'friend-freq',
                    tmdbId: 103,
                    mediaType: 'movie',
                    createdAt: '2026-02-03T10:00:00Z',
                    fromUser: { id: 'friend-freq', username: 'karan_m', displayName: 'Karan', profilePictureUrl: null },
                },
            ],
            yearWatchlistItems: [],
            includeShareToken: true,
        });

        expect(result.year).toBe(2026);
        expect(result.summary.totalWatches).toBe(3);
        expect(result.summary.moviesCount).toBe(2);
        expect(result.summary.tvShowsCount).toBe(1);
        expect(result.summary.rewatchesCount).toBe(1);
        expect(result.summary.averageRating).toBe(8.2);
        expect(result.summary.topMonth).toEqual({ month: 'Jun', count: 2 });

        // Karan sent 4 total suggestions (3 direct + 1 watched), Maya sent 2 watched & rated high
        expect(result.influencers.mostSuggestedBy?.username).toBe('karan_m');
        expect(result.influencers.mostSuggestedBy?.suggestedCount).toBe(4);
        expect(result.influencers.bestSuggester?.username).toBe('maya_cinema');
        expect(result.influencers.bestSuggester?.avgRating).toBe(9.4);
        expect(result.influencers.bestSuggester?.bestPick?.title).toBe('Dune: Part Two');

        // Genres: Sci-Fi (2) & Drama (2) are tied at top, Sci-Fi has higher avgRating (9.4 > 7.6)
        expect(result.genres.favoriteGenres[0].name).toBe('Sci-Fi');
        expect(result.genres.allGenres.map(g => g.name)).toEqual(
            expect.arrayContaining(['Sci-Fi', 'Drama', 'Adventure', 'Mystery', 'Thriller'])
        );

        // Favorites top rated
        expect(result.favorites.topRatedOverall[0].title).toBe('Dune: Part Two');
        expect(result.favorites.topMovies[0].title).toBe('Dune: Part Two');
        expect(result.favorites.topShows[0].title).toBe('Silo');
        expect(result.shareToken).toBeTruthy();
    });

    it('generates and validates HMAC share tokens accurately', () => {
        const token = createYearReviewShareToken('user-abc', 2026);
        expect(verifyYearReviewShareToken('user-abc', 2026, token)).toBe(true);
        expect(verifyYearReviewShareToken('user-abc', 2025, token)).toBe(false);
        expect(verifyYearReviewShareToken('user-xyz', 2026, token)).toBe(false);
        expect(verifyYearReviewShareToken('user-abc', 2026, 'invalid-token')).toBe(false);
    });
});
