import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import {
  parseSearchQuery,
  normalizeText,
  transliterateCanonical,
  consonantSkeleton,
  generateQueryVariants,
  computeTitleRelevance,
  deduplicateAndRankResults,
  hasStrongSearchMatches,
} from '../../src/utils/search.util.js';

describe('Smart Search Utilities (Issue #118)', () => {
  describe('parseSearchQuery', () => {
    it('extracts trailing year and parenthesized year', () => {
      expect(parseSearchQuery('dune 2021')).toEqual({
        rawQuery: 'dune 2021',
        cleanQuery: 'dune',
        year: 2021,
      });

      expect(parseSearchQuery('  The Batman (2022) ')).toEqual({
        rawQuery: 'The Batman (2022)',
        cleanQuery: 'The Batman',
        year: 2022,
      });
    });

    it('does not strip years that are the entire title or far-future title numbers', () => {
      expect(parseSearchQuery('1917')).toEqual({
        rawQuery: '1917',
        cleanQuery: '1917',
      });

      expect(parseSearchQuery('Blade Runner 2049')).toEqual({
        rawQuery: 'Blade Runner 2049',
        cleanQuery: 'Blade Runner 2049',
      });
    });

    it('handles empty and whitespace-only queries', () => {
      expect(parseSearchQuery('')).toEqual({ rawQuery: '', cleanQuery: '' });
      expect(parseSearchQuery('   \t\n  ')).toEqual({ rawQuery: '', cleanQuery: '' });
    });
  });

  describe('normalization & transliteration', () => {
    it('strips diacritics and unifies punctuation', () => {
      expect(normalizeText('Amélie')).toBe('amelie');
      expect(normalizeText('Spider-Man: No Way Home')).toBe('spider man no way home');
      expect(normalizeText('Fast & Furious')).toBe('fast and furious');
    });

    it('preserves non-Latin scripts in normalizeText and scores exact matches', () => {
      expect(normalizeText('தசாவதாரம்')).toBe('தசாவதாரம்');
      expect(normalizeText('君の名は。')).toBe('君の名は');
      expect(computeTitleRelevance('தசாவதாரம்', 'தசாவதாரம்')).toBe(1000);
      expect(computeTitleRelevance('君の名は。', '君の名は')).toBe(1000);
    });

    it('normalizes Indian/phonetic transliterations consistently', () => {
      expect(transliterateCanonical('Dasavathaaram')).toBe('dasavataram');
      expect(transliterateCanonical('Dasavatharam')).toBe('dasavataram');
      expect(transliterateCanonical('Dashavatar')).toBe('dasavatar');
      expect(transliterateCanonical('dasavatara')).toBe('dasavatara');

      expect(consonantSkeleton('dasavatara')).toBe('dsvtr');
      expect(consonantSkeleton('Dashavatar')).toBe('dsvtr');
    });

    it('generates bounded fallback query variants for transliterated/long queries', () => {
      const variants = generateQueryVariants('dasavatara');
      expect(variants.length).toBeGreaterThan(0);
      expect(variants.length).toBeLessThanOrEqual(3);
      expect(variants).toContain('dasavathara');
      expect(variants).toContain('dasava');
    });
  });

  describe('computeTitleRelevance', () => {
    it('scores Dasavathaaram and Dashavatar very highly for query "dasavatara"', () => {
      const dasavathaaramScore = computeTitleRelevance('Dasavathaaram', 'dasavatara');
      const dashavatarScore = computeTitleRelevance('Dashavatar', 'dasavatara');
      const unrelatedScore = computeTitleRelevance('Avatar: The Way of Water', 'dasavatara');

      expect(dasavathaaramScore).toBeGreaterThan(450);
      expect(dashavatarScore).toBeGreaterThan(450);
      expect(dasavathaaramScore).toBeGreaterThan(unrelatedScore);
      expect(dashavatarScore).toBeGreaterThan(unrelatedScore);
    });

    it('ranks exact > starts-with > all-words > partial', () => {
      const exact = computeTitleRelevance('Inception', 'inception');
      const startsWith = computeTitleRelevance('Inception: The Cobol Job', 'inception');
      const allWords = computeTitleRelevance('The Inception Effect', 'inception');
      const partial = computeTitleRelevance('Interstellar', 'inception');

      expect(exact).toBeGreaterThan(startsWith);
      expect(startsWith).toBeGreaterThan(allWords);
      expect(allWords).toBeGreaterThan(partial);
    });
  });

  describe('deduplicateAndRankResults', () => {
    it('ranks Dasavathaaram and Dashavatar at the top for "dasavatara" over obscure 0-vote entries', () => {
      const candidates = [
        {
          id: 9001,
          media_type: 'movie',
          title: 'Avatar Tribute Short',
          overview: '',
          poster_path: null,
          vote_count: 0,
          popularity: 0.5,
        },
        {
          id: 19002,
          media_type: 'movie',
          title: 'Dashavatar',
          overview: 'Animated film',
          poster_path: '/dashavatar.jpg',
          vote_count: 12,
          popularity: 3.1,
          release_date: '2008-12-12',
        },
        {
          id: 14510,
          media_type: 'movie',
          title: 'Dasavathaaram',
          original_title: 'தசாவதாரம்',
          overview: 'Kamal Haasan stars in ten roles.',
          poster_path: '/dasavathaaram.jpg',
          vote_count: 85,
          popularity: 12.4,
          release_date: '2008-06-13',
        },
      ];

      const ranked = deduplicateAndRankResults(candidates, 'dasavatara');
      expect(ranked[0].id).toBe(14510);
      expect(ranked[1].id).toBe(19002);
      expect(ranked[2].id).toBe(9001);
    });

    it('uses extracted year to rank matching release at #1', () => {
      const candidates = [
        {
          id: 841,
          media_type: 'movie',
          title: 'Dune',
          overview: '1984 adaptation',
          poster_path: '/dune1984.jpg',
          release_date: '1984-12-14',
          vote_count: 2900,
          popularity: 40,
        },
        {
          id: 438631,
          media_type: 'movie',
          title: 'Dune',
          overview: '2021 adaptation',
          poster_path: '/dune2021.jpg',
          release_date: '2021-09-15',
          vote_count: 11000,
          popularity: 110,
        },
        {
          id: 693134,
          media_type: 'movie',
          title: 'Dune: Part Two',
          overview: '2024 sequel',
          poster_path: '/dune2.jpg',
          release_date: '2024-02-27',
          vote_count: 5500,
          popularity: 150,
        },
      ];

      const ranked = deduplicateAndRankResults(candidates, 'dune 2021');
      expect(ranked[0].id).toBe(438631);
      expect(ranked[1].id).toBe(841);

      const ranked1984 = deduplicateAndRankResults(candidates, 'dune (1984)');
      expect(ranked1984[0].id).toBe(841);
    });

    it('deduplicates by media_type + id without collapsing movie & tv sharing the same numeric id', () => {
      const candidates = [
        { id: 550, media_type: 'movie', title: 'Fight Club', poster_path: '/fc.jpg', vote_count: 25000, popularity: 90 },
        { id: 550, media_type: 'movie', title: 'Fight Club', poster_path: null, vote_count: 0, popularity: 1 },
        { id: 550, media_type: 'tv', name: 'Fight Club Series', poster_path: '/fctv.jpg', vote_count: 20, popularity: 5 },
      ];

      const ranked = deduplicateAndRankResults(candidates, 'fight club');
      expect(ranked).toHaveLength(2);
      expect(ranked[0].media_type).toBe('movie');
      expect(ranked[0].poster_path).toBe('/fc.jpg');
      expect(ranked[1].media_type).toBe('tv');
    });

    it('de-prioritizes person results below matching movie/tv results in multi-search', () => {
      const candidates = [
        { id: 1, media_type: 'person', name: 'Dune', profile_path: '/p.jpg', popularity: 50 },
        { id: 2, media_type: 'movie', title: 'Dune', poster_path: '/m.jpg', vote_count: 5000, popularity: 50 },
      ];

      const ranked = deduplicateAndRankResults(candidates, 'dune');
      expect(ranked[0].media_type).toBe('movie');
    });

    it('matches full rawQuery title for titles ending in a year like "Wonder Woman 1984"', () => {
      const candidates = [
        {
          id: 297762,
          media_type: 'movie',
          title: 'Wonder Woman',
          release_date: '2017-05-30',
          poster_path: '/ww1.jpg',
          vote_count: 19000,
          popularity: 60,
        },
        {
          id: 464052,
          media_type: 'movie',
          title: 'Wonder Woman 1984',
          release_date: '2020-12-16',
          poster_path: '/ww84.jpg',
          vote_count: 8500,
          popularity: 50,
        },
      ];

      // Both score 1000 on title relevance, vs Wonder Woman 1984 losing by 210 points previously
      expect(computeTitleRelevance('Wonder Woman 1984', 'wonder woman 1984')).toBe(1000);
      const ranked = deduplicateAndRankResults(candidates, 'wonder woman 1984');
      expect(ranked).toHaveLength(2);
    });
  });

  describe('hasStrongSearchMatches', () => {
    it('returns false when fewer than 5 results or no strong title match', () => {
      expect(hasStrongSearchMatches([], 'dasavatara')).toBe(false);
      expect(
        hasStrongSearchMatches(
          [{ title: 'Dasavathaaram' }],
          'dasavatara'
        )
      ).toBe(false);
    });

    it('returns true when >= 5 results and a strong match is present', () => {
      const items = [
        { title: 'Inception' },
        { title: 'Inception 2' },
        { title: 'Other 1' },
        { title: 'Other 2' },
        { title: 'Other 3' },
      ];
      expect(hasStrongSearchMatches(items, 'inception')).toBe(true);
    });
  });
});

describe('TMDbService Smart Search Integration (mocked HTTP)', () => {
  beforeEach(() => {
    jest.resetModules();
    process.env.TMDB_API_KEY = 'test-key';
  });

  it('triggers fallback variant search for "dasavatara" when primary query returns empty and surfaces Dasavathaaram', async () => {
    const { default: tmdbService } = await import('../../src/services/tmdb.service.js');

    const mockClient = {
      request: jest.fn(async (config: any) => {
        const q = config?.params?.query;
        if (q === 'dasava' || q === 'dasavathara') {
          return {
            data: {
              page: 1,
              total_pages: 1,
              total_results: 1,
              results: [
                {
                  id: 14510,
                  title: 'Dasavathaaram',
                  original_title: 'தசாவதாரம்',
                  overview: 'Ten avatars.',
                  poster_path: '/dasavathaaram.jpg',
                  release_date: '2008-06-13',
                  vote_count: 85,
                  popularity: 12.4,
                },
              ],
            },
          };
        }
        return {
          data: { page: 1, total_pages: 0, total_results: 0, results: [] },
        };
      }),
    };

    (tmdbService as any).client = mockClient;
    (tmdbService as any).cache.clear();

    const res = await tmdbService.searchMovies('dasavatara', 1);
    expect(res.results.length).toBeGreaterThan(0);
    expect(res.results[0].id).toBe(14510);
    expect((res.results[0] as any).title).toBe('Dasavathaaram');
    expect(mockClient.request).toHaveBeenCalled();
  });

  it('does NOT make extra fallback requests when primary query already has strong matches', async () => {
    const { default: tmdbService } = await import('../../src/services/tmdb.service.js');

    const mockClient = {
      request: jest.fn(async () => ({
        data: {
          page: 1,
          total_pages: 1,
          total_results: 5,
          results: [
            { id: 1, title: 'Inception', poster_path: '/1.jpg', vote_count: 30000, popularity: 100 },
            { id: 2, title: 'Inception: The Cobol Job', poster_path: '/2.jpg', vote_count: 100, popularity: 5 },
            { id: 3, title: 'Inception 3', poster_path: '/3.jpg', vote_count: 10, popularity: 2 },
            { id: 4, title: 'Inception 4', poster_path: '/4.jpg', vote_count: 5, popularity: 1 },
            { id: 5, title: 'Inception 5', poster_path: '/5.jpg', vote_count: 1, popularity: 1 },
          ],
        },
      })),
    };

    (tmdbService as any).client = mockClient;
    (tmdbService as any).cache.clear();

    const res = await tmdbService.searchMulti('inception', 1);
    expect(res.results[0].id).toBe(1);
    expect(mockClient.request).toHaveBeenCalledTimes(1);
  });

  it('returns empty results immediately without HTTP calls for whitespace queries', async () => {
    const { default: tmdbService } = await import('../../src/services/tmdb.service.js');

    const mockClient = { request: jest.fn() };
    (tmdbService as any).client = mockClient;
    (tmdbService as any).cache.clear();

    const res = await tmdbService.searchMovies('   ', 1);
    expect(res).toEqual({ page: 1, results: [], total_pages: 0, total_results: 0 });
    expect(mockClient.request).not.toHaveBeenCalled();
  });

  it('does NOT trigger fallback requests on page > 1 and returns total_pages: 0 when empty', async () => {
    const { default: tmdbService } = await import('../../src/services/tmdb.service.js');

    const mockClient = {
      request: jest.fn(async () => ({
        data: { page: 2, total_pages: 0, total_results: 0, results: [] },
      })),
    };
    (tmdbService as any).client = mockClient;
    (tmdbService as any).cache.clear();

    const res = await tmdbService.searchMovies('dasavatara', 2);
    expect(res).toEqual({ page: 2, results: [], total_pages: 0, total_results: 0 });
    expect(mockClient.request).toHaveBeenCalledTimes(1);
    expect((mockClient.request.mock.calls[0] as any[])[0].params.page).toBe(2);
  });

  it('discoverMedia filters by originalLanguage and avoids double-appending year', async () => {
    const { default: tmdbService } = await import('../../src/services/tmdb.service.js');

    const mockClient = {
      request: jest.fn(async (config: any) => {
        if (config.url === '/search/movie') {
          return {
            data: {
              page: 1,
              total_pages: 1,
              total_results: 2,
              results: [
                { id: 1, title: 'Dune', release_date: '2021-09-15', original_language: 'en', genre_ids: [878], vote_count: 1000, popularity: 50, poster_path: '/1.jpg' },
                { id: 2, title: 'Dune', release_date: '2021-01-01', original_language: 'fr', genre_ids: [878], vote_count: 10, popularity: 5, poster_path: '/2.jpg' },
              ],
            },
          };
        }
        return { data: { page: 1, total_pages: 0, total_results: 0, results: [] } };
      }),
    };
    (tmdbService as any).client = mockClient;
    (tmdbService as any).cache.clear();

    const res = await tmdbService.discoverMedia({
      mediaType: 'movie',
      query: 'dune (2021)',
      year: 2021,
      originalLanguage: 'fr',
    });

    expect(res.results).toHaveLength(1);
    expect(res.results[0].id).toBe(2);
    expect((mockClient.request.mock.calls[0] as any[])[0].params.query).toBe('dune');
  });
});
