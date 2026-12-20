import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import http from 'http';
import https from 'https';
import {
  deduplicateAndRankResults,
  generateQueryVariants,
  hasStrongSearchMatches,
  parseSearchQuery,
} from '../utils/search.util.js';
import {
  generateQueryCandidates,
  rankMediaResults,
} from '../utils/smartSearch.js';

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE_URL = 'https://api.tmdb.org/3';
const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p';

export interface TMDbMovie {
  id: number;
  title: string;
  original_title: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  release_date: string;
  vote_average: number;
  vote_count: number;
  popularity: number;
  genre_ids: number[];
  adult: boolean;
  original_language: string;
  video: boolean;
}

export interface TMDbTVShow {
  id: number;
  name: string;
  original_name: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  first_air_date: string;
  vote_average: number;
  vote_count: number;
  popularity: number;
  genre_ids: number[];
  origin_country: string[];
  original_language: string;
}

export interface TMDbSearchResult {
  page: number;
  results: (TMDbMovie | TMDbTVShow)[];
  total_pages: number;
  total_results: number;
  correctedQuery?: string;
  isSmartCorrected?: boolean;
}

export interface TMDbWatchProvider {
  logo_path: string;
  provider_id: number;
  provider_name: string;
  display_priority: number;
}

export interface TMDbWatchProvidersResponse {
  results: Record<string, {
    link?: string;
    flatrate?: TMDbWatchProvider[];
    rent?: TMDbWatchProvider[];
    buy?: TMDbWatchProvider[];
    free?: TMDbWatchProvider[];
  }>;
}

export interface TMDbMovieDetails extends TMDbMovie {
  runtime: number | null;
  genres: { id: number; name: string }[];
  production_companies: { id: number; name: string; logo_path: string | null }[];
  tagline: string;
  status: string;
  budget: number;
  revenue: number;
  imdb_id: string | null;
  "watch/providers"?: TMDbWatchProvidersResponse;
}

export interface TMDbTVShowDetails extends TMDbTVShow {
  episode_run_time: number[];
  genres: { id: number; name: string }[];
  production_companies: { id: number; name: string; logo_path: string | null }[];
  tagline: string;
  status: string;
  number_of_seasons: number;
  number_of_episodes: number;
  "watch/providers"?: TMDbWatchProvidersResponse;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

class TMDbCache {
  private cache = new Map<string, CacheEntry<any>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 3000) {
    this.maxEntries = maxEntries;
  }

  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  set<T>(key: string, data: T, ttlMs: number): void {
    if (this.cache.size >= this.maxEntries) {
      const keysToDelete = Array.from(this.cache.keys()).slice(0, Math.floor(this.maxEntries * 0.2));
      for (const k of keysToDelete) {
        this.cache.delete(k);
      }
    }
    this.cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  }

  clear(): void {
    this.cache.clear();
  }
}

class TMDbService {
  private apiKey: string;
  private client: AxiosInstance;
  private cache = new TMDbCache(3000);
  private inFlightRequests = new Map<string, Promise<any>>();

  constructor() {
    if (!TMDB_API_KEY) {
      if (process.env.NODE_ENV === 'test') {
        this.apiKey = 'mock-tmdb-key-for-test';
      } else {
        throw new Error('TMDB_API_KEY is not defined in environment variables');
      }
    } else {
      this.apiKey = TMDB_API_KEY;
    }

    // Use connection pooling with keepAlive to reuse TCP/TLS connections
    this.client = axios.create({
      baseURL: TMDB_BASE_URL,
      timeout: 4000,
      httpAgent: new http.Agent({ keepAlive: true, maxSockets: 50, keepAliveMsecs: 60000 }),
      httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 50, keepAliveMsecs: 60000 }),
    });
  }

  /**
   * Determine optimal TTL based on TMDb endpoint
   */
  private getTtlForUrl(url: string = ''): number {
    if (url.includes('/trending/')) return 60 * 60 * 1000; // 1 hour
    if (url.includes('/now_playing') || url.includes('/on_the_air') || url.includes('/airing_today')) return 60 * 60 * 1000; // 1 hour
    if (url.includes('/upcoming')) return 2 * 60 * 60 * 1000; // 2 hours
    if (url.includes('/collection/')) return 24 * 60 * 60 * 1000; // 24 hours
    if (url.includes('/recommendations')) return 6 * 60 * 60 * 1000; // 6 hours
    if (url.includes('/search/')) return 15 * 60 * 1000; // 15 mins
    if (url.includes('/discover/')) return 30 * 60 * 1000; // 30 mins
    if (url.includes('/watch/providers')) return 12 * 60 * 60 * 1000; // 12 hours
    if (url.startsWith('/movie/') || url.startsWith('/tv/')) return 24 * 60 * 60 * 1000; // 24 hours
    return 30 * 60 * 1000; // default 30 mins
  }

  /**
   * Internal helper: make a request with automatic caching & retries on transient failures
   */
  private async requestWithRetry<T>(config: AxiosRequestConfig, retries = 1, ttlMs?: number): Promise<T> {
    const queryParams = new URLSearchParams();
    if (config.params) {
      Object.entries(config.params).forEach(([k, v]) => {
        if (v !== undefined && v !== null) queryParams.set(k, String(v));
      });
    }
    const cacheKey = `${config.url || ''}?${queryParams.toString()}`;

    // Return from in-memory cache if valid
    const cached = this.cache.get<T>(cacheKey);
    if (cached !== null) {
      return cached;
    }

    // Single-flight deduplication: reuse ongoing request for the same key
    if (this.inFlightRequests.has(cacheKey)) {
      return this.inFlightRequests.get(cacheKey) as Promise<T>;
    }

    const requestPromise = (async () => {
      try {
        let lastError: Error | null = null;
        for (let attempt = 1; attempt <= retries; attempt++) {
          try {
            const response = await this.client.request<T>({
              ...config,
              params: {
                api_key: this.apiKey,
                ...config.params,
              },
            });
            const data = response.data;
            const effectiveTtl = ttlMs ?? this.getTtlForUrl(config.url);
            this.cache.set(cacheKey, data, effectiveTtl);
            return data;
          } catch (error: any) {
            lastError = error;
            const code = error?.code || error?.cause?.code || '';
            const isRetryable = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ERR_SOCKET_CONNECTION_TIMEOUT'].includes(code)
              || (error?.response?.status === 429)  // rate limited
              || (error?.response?.status >= 500);  // server error

            // Don't retry on 404 Not Found
            if (error?.response?.status === 404) {
              throw error;
            }

            if (isRetryable && attempt < retries) {
              const delay = 1000;
              console.warn(`TMDb request failed (attempt ${attempt}/${retries}, code: ${code}). Retrying in ${delay}ms...`);
              await new Promise(resolve => setTimeout(resolve, delay));
            } else {
              break;
            }
          }
        }
        throw lastError;
      } finally {
        this.inFlightRequests.delete(cacheKey);
      }
    })();

    this.inFlightRequests.set(cacheKey, requestPromise);
    return requestPromise;
  }

  /**
   * Smart search helper: parses year hints, fetches primary TMDb results,
   * expands candidates via transliteration/prefix variants on page 1 when needed,
   * deduplicates, and re-ranks by title relevance + prominence.
   */
  private async smartSearch(
    endpoint: '/search/movie' | '/search/tv' | '/search/multi',
    query: string,
    page: number = 1,
    defaultMediaType?: 'movie' | 'tv'
  ): Promise<TMDbSearchResult> {
    const parsed = parseSearchQuery(query);
    const searchTerm = parsed.cleanQuery || parsed.rawQuery;

    if (!searchTerm) {
      return { page, results: [], total_pages: 0, total_results: 0 };
    }

    const primary = await this.requestWithRetry<TMDbSearchResult>({
      url: endpoint,
      params: { query: searchTerm, page, include_adult: false },
    });

    const candidates: any[] = [...(primary.results || [])];
    let totalPages = primary.total_pages || 0;
    let totalResults = primary.total_results || candidates.length;

    if (page === 1 && !hasStrongSearchMatches(candidates, searchTerm)) {
      const extraRequests: Promise<TMDbSearchResult>[] = [];

      // If a trailing year was stripped (e.g. "Wonder Woman 1984"), also check the raw query
      if (parsed.year && parsed.rawQuery.toLowerCase() !== searchTerm.toLowerCase()) {
        extraRequests.push(
          this.requestWithRetry<TMDbSearchResult>({
            url: endpoint,
            params: { query: parsed.rawQuery, page: 1, include_adult: false },
          })
        );
      }

      // Fetch page 2 of primary query if available to surface popular/exact matches buried on page 2
      if ((primary.total_pages || 0) > 1 && candidates.length > 0) {
        extraRequests.push(
          this.requestWithRetry<TMDbSearchResult>({
            url: endpoint,
            params: { query: searchTerm, page: 2, include_adult: false },
          })
        );
      }

      // Try transliteration / diacritic / prefix variants
      const variants = generateQueryVariants(searchTerm);
      for (const variant of variants) {
        extraRequests.push(
          this.requestWithRetry<TMDbSearchResult>({
            url: endpoint,
            params: { query: variant, page: 1, include_adult: false },
          })
        );
      }

      if (extraRequests.length > 0) {
        const settled = await Promise.allSettled(extraRequests);
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled' && outcome.value?.results) {
            candidates.push(...outcome.value.results);
            if (outcome.value.results.length > 0) {
              totalPages = Math.max(totalPages, outcome.value.total_pages || 1);
            }
            totalResults = Math.max(totalResults, outcome.value.total_results || 0);
          }
        }
      }
    }

    const ranked = deduplicateAndRankResults(candidates, query, defaultMediaType);
    const pageResults = ranked.slice(0, 20);

    return {
      page,
      results: pageResults,
      total_pages: pageResults.length > 0 ? Math.max(1, totalPages) : 0,
      total_results: Math.max(totalResults, ranked.length),
    };
  }

  /**
   * Two-pass smart search: runs direct TMDB search first, falls back to
   * typo/normalization candidates on page 1 when empty, and reranks results.
   */
  private async searchWithSmartFallback(
    url: '/search/movie' | '/search/tv' | '/search/multi',
    query: string,
    page: number = 1,
    defaultMediaType?: 'movie' | 'tv'
  ): Promise<TMDbSearchResult> {
    const clean = query.trim();
    const direct = await this.smartSearch(url, clean, page, defaultMediaType);

    const hasMediaHits = (items: any[] | undefined): boolean => {
      if (!items || items.length === 0) return false;
      if (url !== '/search/multi') return true;
      return items.some((r: any) => !r.media_type || r.media_type === 'movie' || r.media_type === 'tv');
    };

    if (hasMediaHits(direct.results)) {
      return {
        ...direct,
        results: rankMediaResults(clean, direct.results),
        isSmartCorrected: false,
      };
    }

    if (page === 1 && clean.length >= 3) {
      const candidates = generateQueryCandidates(clean);
      for (const candidate of candidates) {
        const retry = await this.smartSearch(url, candidate, page, defaultMediaType);
        if (hasMediaHits(retry.results)) {
          return {
            ...retry,
            results: rankMediaResults(candidate, retry.results),
            correctedQuery: candidate,
            isSmartCorrected: true,
          };
        }
      }
    }

    return {
      ...direct,
      isSmartCorrected: false,
    };
  }

  /**
   * Search for movies by title
   */
  async searchMovies(query: string, page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.searchWithSmartFallback('/search/movie', query, page, 'movie');
    } catch (error) {
      console.error('Error searching movies:', error);
      throw new Error('Failed to search movies from TMDb');
    }
  }

  /**
   * Search for TV shows by title
   */
  async searchTVShows(query: string, page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.searchWithSmartFallback('/search/tv', query, page, 'tv');
    } catch (error) {
      console.error('Error searching TV shows:', error);
      throw new Error('Failed to search TV shows from TMDb');
    }
  }

  /**
   * Search for both movies and TV shows
   */
  async searchMulti(query: string, page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.searchWithSmartFallback('/search/multi', query, page);
    } catch (error) {
      console.error('Error searching multi:', error);
      throw new Error('Failed to search from TMDb');
    }
  }

  /**
   * Find movie or TV show by external ID (e.g. IMDb ID)
   */
  async findByExternalId(externalId: string, source: string = 'imdb_id'): Promise<any> {
    try {
      return await this.requestWithRetry<any>({
        url: `/find/${externalId}`,
        params: { external_source: source },
      });
    } catch (error) {
      console.error('Error finding by external ID:', error);
      return null;
    }
  }

  /**
   * Get movie details by TMDb ID
   */
  async getMovieDetails(movieId: number): Promise<TMDbMovieDetails> {
    const enrichedKey = `enriched:movie:${movieId}`;
    const cached = this.cache.get<TMDbMovieDetails>(enrichedKey);
    if (cached) return cached;

    try {
      const details = await this.requestWithRetry<TMDbMovieDetails>({
        url: `/movie/${movieId}`,
        params: { append_to_response: 'watch/providers,credits,external_ids' },
      });
      if (details) {
        const imdbId = (details as any)?.external_ids?.imdb_id || (details as any)?.imdb_id;
        if (imdbId) {
          try {
            const omdbRes = await axios.get(`https://www.omdbapi.com/?i=${imdbId}&apikey=trilogy`, { timeout: 2500 });
            if (omdbRes.data && omdbRes.data.Response !== 'False') {
              (details as any).awards = omdbRes.data.Awards !== 'N/A' ? omdbRes.data.Awards : null;
              (details as any).critic_ratings = omdbRes.data.Ratings || [];
              (details as any).box_office = omdbRes.data.BoxOffice !== 'N/A' ? omdbRes.data.BoxOffice : null;
            }
          } catch (e) {
            // Silently ignore OMDB timeouts or network glitches
          }
        }
        this.cache.set(enrichedKey, details, 24 * 60 * 60 * 1000);
      }
      return details;
    } catch (error: any) {
      if (error?.response?.status === 404) {
        return null as any;
      }
      console.error('Error getting movie details:', error);
      throw new Error('Failed to get movie details from TMDb');
    }
  }

  /**
   * Get TV show details by TMDb ID
   */
  async getTVShowDetails(tvId: number): Promise<TMDbTVShowDetails> {
    const enrichedKey = `enriched:tv:${tvId}`;
    const cached = this.cache.get<TMDbTVShowDetails>(enrichedKey);
    if (cached) return cached;

    try {
      const details = await this.requestWithRetry<TMDbTVShowDetails>({
        url: `/tv/${tvId}`,
        params: { append_to_response: 'watch/providers,credits,aggregate_credits,external_ids' },
      });
      if (details) {
        const imdbId = (details as any)?.external_ids?.imdb_id;
        if (imdbId) {
          try {
            const omdbRes = await axios.get(`https://www.omdbapi.com/?i=${imdbId}&apikey=trilogy`, { timeout: 2500 });
            if (omdbRes.data && omdbRes.data.Response !== 'False') {
              (details as any).awards = omdbRes.data.Awards !== 'N/A' ? omdbRes.data.Awards : null;
              (details as any).critic_ratings = omdbRes.data.Ratings || [];
            }
          } catch (e) {
            // Silently ignore OMDB timeouts or network glitches
          }
        }
        this.cache.set(enrichedKey, details, 24 * 60 * 60 * 1000);
      }
      return details;
    } catch (error: any) {
      if (error?.response?.status === 404) {
        return null as any;
      }
      console.error('Error getting TV show details:', error);
      throw new Error('Failed to get TV show details from TMDb');
    }
  }

  /**
   * Get lightweight media summary (title, year, poster_path, media_type) without heavy enrichments
   */
  async getMediaSummary(tmdbId: number, mediaType?: 'movie' | 'tv'): Promise<{ title: string; year: string; poster_path: string | null; media_type: 'movie' | 'tv' } | null> {
    const typesToTry: ('movie' | 'tv')[] = mediaType ? [mediaType] : ['movie', 'tv'];
    for (const type of typesToTry) {
      try {
        const data = await this.requestWithRetry<any>({
          url: `/${type}/${tmdbId}`,
        });
        if (data) {
          return {
            title: data.title || data.name || '',
            year: (data.release_date || data.first_air_date || '').slice(0, 4),
            poster_path: data.poster_path || null,
            media_type: type,
          };
        }
      } catch (err: any) {
        if (err?.response?.status === 404) {
          continue;
        }
        console.warn(`Failed to fetch ${type} summary for ID ${tmdbId}:`, err?.message || err);
      }
    }
    return null;
  }

  /**
   * Get TV season details by TV ID and Season Number
   */
  async getTVSeasonDetails(tvId: number, seasonNumber: number): Promise<any> {
    try {
      return await this.requestWithRetry({
        url: `/tv/${tvId}/season/${seasonNumber}`,
      });
    } catch (error: any) {
      if (error?.response?.status === 404) {
        return null;
      }
      console.error(`Error getting TV season details for tvId ${tvId} season ${seasonNumber}:`, error);
      throw new Error('Failed to get TV season details from TMDb');
    }
  }

  /**
   * Get popular movies
   */
  async getPopularMovies(page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.requestWithRetry<TMDbSearchResult>({
        url: '/movie/popular',
        params: { page },
      });
    } catch (error) {
      console.error('Error getting popular movies:', error);
      throw new Error('Failed to get popular movies from TMDb');
    }
  }

  /**
   * Get popular TV shows
   */
  async getPopularTVShows(page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.requestWithRetry<TMDbSearchResult>({
        url: '/tv/popular',
        params: { page },
      });
    } catch (error) {
      console.error('Error getting popular TV shows:', error);
      throw new Error('Failed to get popular TV shows from TMDb');
    }
  }

  /**
   * Get trending movies/TV shows
   */
  async getTrending(mediaType: 'movie' | 'tv' | 'all' = 'all', timeWindow: 'day' | 'week' = 'week'): Promise<TMDbSearchResult> {
    try {
      return await this.requestWithRetry<TMDbSearchResult>({
        url: `/trending/${mediaType}/${timeWindow}`,
      });
    } catch (error) {
      console.error('Error getting trending:', error);
      throw new Error('Failed to get trending from TMDb');
    }
  }

  /**
   * Get movie collection details (franchises / sequels)
   */
  async getCollectionDetails(collectionId: number): Promise<any> {
    try {
      return await this.requestWithRetry({
        url: `/collection/${collectionId}`,
      });
    } catch (error: any) {
      if (error?.response?.status === 404) {
        return null;
      }
      console.error(`Error getting collection ${collectionId}:`, error);
      return null;
    }
  }

  /**
   * Get movies currently playing in theaters
   */
  async getNowPlayingMovies(page: number = 1): Promise<TMDbSearchResult> {
    try {
      const res = await this.requestWithRetry<TMDbSearchResult>({
        url: '/movie/now_playing',
        params: { page },
      });
      return {
        ...res,
        results: (res.results || []).map((r: any) => ({ ...r, media_type: 'movie' })),
      };
    } catch (error) {
      console.error('Error getting now playing movies:', error);
      return { page, results: [], total_pages: 1, total_results: 0 };
    }
  }

  /**
   * Get upcoming movie releases
   */
  async getUpcomingMovies(page: number = 1): Promise<TMDbSearchResult> {
    try {
      const res = await this.requestWithRetry<TMDbSearchResult>({
        url: '/movie/upcoming',
        params: { page },
      });
      return {
        ...res,
        results: (res.results || []).map((r: any) => ({ ...r, media_type: 'movie' })),
      };
    } catch (error) {
      console.error('Error getting upcoming movies:', error);
      return { page, results: [], total_pages: 1, total_results: 0 };
    }
  }

  /**
   * Get TV shows currently on the air
   */
  async getOnTheAirTV(page: number = 1): Promise<TMDbSearchResult> {
    try {
      const res = await this.requestWithRetry<TMDbSearchResult>({
        url: '/tv/on_the_air',
        params: { page },
      });
      return {
        ...res,
        results: (res.results || []).map((r: any) => ({ ...r, media_type: 'tv' })),
      };
    } catch (error) {
      console.error('Error getting on-the-air TV shows:', error);
      return { page, results: [], total_pages: 1, total_results: 0 };
    }
  }

  /**
   * Get globally top-rated movies or TV shows
   */
  async getTopRated(mediaType: 'movie' | 'tv' = 'movie', page: number = 1): Promise<TMDbSearchResult> {
    try {
      const res = await this.requestWithRetry<TMDbSearchResult>({
        url: `/${mediaType}/top_rated`,
        params: { page },
      });
      return {
        ...res,
        results: (res.results || []).map((r: any) => ({ ...r, media_type: mediaType })),
      };
    } catch (error) {
      console.error(`Error getting top rated ${mediaType}:`, error);
      throw new Error(`Failed to get top rated ${mediaType} from TMDb`);
    }
  }

  /**
   * Get movie recommendations based on a specific movie
   */
  async getMovieRecommendations(movieId: number, page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.requestWithRetry<TMDbSearchResult>({
        url: `/movie/${movieId}/recommendations`,
        params: { page },
      });
    } catch (error) {
      console.error('Error getting movie recommendations:', error);
      throw new Error('Failed to get movie recommendations from TMDb');
    }
  }

  /**
   * Get TV show recommendations based on a specific TV show
   */
  async getTVShowRecommendations(tvId: number, page: number = 1): Promise<TMDbSearchResult> {
    try {
      return await this.requestWithRetry<TMDbSearchResult>({
        url: `/tv/${tvId}/recommendations`,
        params: { page },
      });
    } catch (error) {
      console.error('Error getting TV show recommendations:', error);
      throw new Error('Failed to get TV show recommendations from TMDb');
    }
  }

  /**
   * Discover movies by genre (with optional original language filter)
   */
  async discoverMoviesByGenre(genreIds: number[], page: number = 1, originalLanguage?: string): Promise<TMDbSearchResult> {
    try {
      const params: Record<string, any> = {
        with_genres: genreIds.join(','),
        page,
        sort_by: 'popularity.desc',
        'vote_count.gte': originalLanguage && originalLanguage !== 'en' ? 10 : 25,
      };
      if (originalLanguage) {
        params.with_original_language = originalLanguage;
      }
      return await this.requestWithRetry<TMDbSearchResult>({
        url: '/discover/movie',
        params,
      });
    } catch (error) {
      console.error('Error discovering movies by genre:', error);
      throw new Error('Failed to discover movies from TMDb');
    }
  }

  /**
   * Deep Discover for Movies or TV Shows with rich filters
   */
  async discoverMedia(options: {
    mediaType?: 'movie' | 'tv' | 'all';
    year?: number;
    genreId?: number;
    withGenres?: string | number | number[];
    withOriginalLanguage?: string;
    withWatchProviders?: string | number;
    watchRegion?: string;
    sortBy?: string;
    voteCountGte?: number;
    primaryReleaseDateGte?: string;
    primaryReleaseDateLte?: string;
    airDateGte?: string;
    airDateLte?: string;
    page?: number;
    query?: string;
    originalLanguage?: string;
  }): Promise<TMDbSearchResult> {
    const {
      mediaType = 'all',
      year,
      genreId,
      withGenres,
      withOriginalLanguage,
      withWatchProviders,
      watchRegion,
      sortBy = 'popularity.desc',
      voteCountGte = 5,
      primaryReleaseDateGte,
      primaryReleaseDateLte,
      airDateGte,
      airDateLte,
      page = 1,
      query,
      originalLanguage,
    } = options;
    try {
      if (query && query.trim()) {
        const cleanQuery = query.trim();
        const parsedQuery = parseSearchQuery(cleanQuery);
        const effectiveQuery = year ? `${parsedQuery.cleanQuery || cleanQuery} ${year}` : cleanQuery;
        let movies: TMDbMovie[] = [];
        let tvs: TMDbTVShow[] = [];

        if (mediaType === 'movie' || mediaType === 'all') {
          const res = await this.smartSearch('/search/movie', effectiveQuery, page, 'movie');
          movies = (res.results || []).map((m: any) => ({ ...m, media_type: 'movie' }));
        }

        if (mediaType === 'tv' || mediaType === 'all') {
          const res = await this.smartSearch('/search/tv', effectiveQuery, page, 'tv');
          tvs = (res.results || []).map((t: any) => ({ ...t, media_type: 'tv' }));
        }

        let combined: any[] = [...movies, ...tvs];

        // Filter by year if explicitly specified in discover options
        if (year) {
          combined = combined.filter((item: any) => {
            const d = item.release_date || item.first_air_date || '';
            return d.startsWith(String(year));
          });
        }

        // Filter by genre if specified
        if (genreId && genreId > 0) {
          combined = combined.filter((item: any) => item.genre_ids && item.genre_ids.includes(genreId));
        }

        // Filter by original language if specified
        if (originalLanguage) {
          combined = combined.filter((item: any) => item.original_language === originalLanguage);
        }

        // Apply sorting
        if (sortBy === 'primary_release_date.desc' || sortBy === 'release_date.desc') {
          combined.sort((a: any, b: any) => {
            const dateA = new Date(a.release_date || a.first_air_date || 0).getTime();
            const dateB = new Date(b.release_date || b.first_air_date || 0).getTime();
            return dateB - dateA;
          });
        } else if (sortBy === 'vote_average.desc') {
          combined.sort((a: any, b: any) => (b.vote_average || 0) - (a.vote_average || 0));
        } else {
          combined = deduplicateAndRankResults(combined, effectiveQuery);
        }

        return {
          page,
          results: combined,
          total_pages: 1,
          total_results: combined.length,
        };
      }

      // If no query string, call /discover/movie and/or /discover/tv
      let results: any[] = [];
      let totalPages = 1;

      if (mediaType === 'movie' || mediaType === 'all') {
        const params: Record<string, any> = {
          page,
          sort_by: sortBy === 'release_date.desc' ? 'primary_release_date.desc' : sortBy,
          include_adult: false,
          'vote_count.gte': voteCountGte,
        };
        if (year) params.primary_release_year = year;
        if (genreId && genreId > 0) params.with_genres = genreId;
        if (originalLanguage) params.with_original_language = originalLanguage;
        if (withGenres) {
          params.with_genres = Array.isArray(withGenres) ? withGenres.join(',') : withGenres;
        }
        if (withOriginalLanguage) {
          params.with_original_language = withOriginalLanguage;
        }
        if (withWatchProviders) {
          params.with_watch_providers = String(withWatchProviders);
        }
        if (watchRegion) {
          params.watch_region = watchRegion;
        }
        if (primaryReleaseDateGte) {
          params['primary_release_date.gte'] = primaryReleaseDateGte;
        }
        if (primaryReleaseDateLte) {
          params['primary_release_date.lte'] = primaryReleaseDateLte;
        }

        const res = await this.requestWithRetry<TMDbSearchResult>({
          url: '/discover/movie',
          params,
        });
        const m = (res.results || []).map((r: any) => ({ ...r, media_type: 'movie' }));
        results = [...results, ...m];
        totalPages = Math.max(totalPages, res.total_pages || 1);
      }

      if (mediaType === 'tv' || mediaType === 'all') {
        const params: Record<string, any> = {
          page,
          sort_by: sortBy === 'release_date.desc' ? 'first_air_date.desc' : sortBy,
          include_adult: false,
          'vote_count.gte': voteCountGte,
        };
        if (year) params.first_air_date_year = year;
        if (genreId && genreId > 0) params.with_genres = genreId;
        if (originalLanguage) params.with_original_language = originalLanguage;
        if (withGenres) {
          params.with_genres = Array.isArray(withGenres) ? withGenres.join(',') : withGenres;
        }
        if (withOriginalLanguage) {
          params.with_original_language = withOriginalLanguage;
        }
        if (withWatchProviders) {
          params.with_watch_providers = String(withWatchProviders);
        }
        if (watchRegion) {
          params.watch_region = watchRegion;
        }
        if (airDateGte) {
          params['air_date.gte'] = airDateGte;
        }
        if (airDateLte) {
          params['air_date.lte'] = airDateLte;
        }

        const res = await this.requestWithRetry<TMDbSearchResult>({
          url: '/discover/tv',
          params,
        });
        const t = (res.results || []).map((r: any) => ({ ...r, media_type: 'tv' }));
        results = [...results, ...t];
        totalPages = Math.max(totalPages, res.total_pages || 1);
      }

      return {
        page,
        results,
        total_pages: totalPages,
        total_results: results.length,
      };
    } catch (error) {
      console.error('Error in discoverMedia:', error);
      throw new Error('Failed to discover media from TMDb');
    }
  }

  /**
   * Get full image URL from path
   */
  getImageUrl(path: string | null, size: 'w92' | 'w154' | 'w185' | 'w342' | 'w500' | 'w780' | 'original' = 'w500'): string | null {
    if (!path) return null;
    return `${TMDB_IMAGE_BASE_URL}/${size}${path}`;
  }

  /**
   * Get poster URL
   */
  getPosterUrl(path: string | null, size: 'w92' | 'w154' | 'w185' | 'w342' | 'w500' | 'w780' | 'original' = 'w500'): string | null {
    return this.getImageUrl(path, size);
  }

  /**
   * Get backdrop URL
   */
  getBackdropUrl(path: string | null, size: 'w300' | 'w780' | 'w1280' | 'original' = 'w1280'): string | null {
    if (!path) return null;
    return `${TMDB_IMAGE_BASE_URL}/${size}${path}`;
  }
}

export default new TMDbService();
