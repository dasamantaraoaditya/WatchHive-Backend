import { db } from '../db/index.js';
import { entries, lists, listItems, users } from '../db/schema.js';
import { and, desc, eq, inArray } from 'drizzle-orm';
import tmdbService from './tmdb.service.js';
import { feedNewsCache } from '../utils/cache.util.js';

export type FeedNewsCategory =
    | 'NEW_SEASON'
    | 'NEW_EPISODE'
    | 'UPCOMING_EPISODE'
    | 'SEQUEL_NEWS'
    | 'IN_THEATERS'
    | 'COMING_SOON'
    | 'NOW_AIRING';

export interface FeedNewsMeta {
    category: FeedNewsCategory;
    badgeLabel: string;
    headline: string;
    summary: string;
    sourceLabel: string;
    releaseDate: string | null;
    mediaType: 'movie' | 'tv';
    tmdbId: number;
    seasonNumber?: number | null;
    episodeNumber?: number | null;
    preferenceTag?: string | null;
}

export interface FeedNewsFeedItem {
    type: 'NEWS';
    id: string;
    timestamp: Date;
    reason: string;
    newsMeta: FeedNewsMeta;
    data: {
        id: number;
        tmdbId: number;
        title: string;
        name?: string;
        media_type: 'movie' | 'tv';
        type: 'MOVIE' | 'TV_SHOW';
        poster_path: string | null;
        backdrop_path: string | null;
        overview: string | null;
        vote_average: number;
        release_date?: string | null;
        first_air_date?: string | null;
        currentSeason?: number | null;
        currentEpisode?: number | null;
        isWatched: boolean;
        isWatching: boolean;
    };
}

const NEWS_USER_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const GLOBAL_NEWS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

const LANGUAGE_LABELS: Record<string, string> = {
    te: 'Telugu',
    hi: 'Hindi',
    en: 'English',
    ta: 'Tamil',
    ml: 'Malayalam',
    kn: 'Kannada',
    ko: 'Korean',
    ja: 'Japanese / Anime',
    es: 'Spanish',
    fr: 'French',
    de: 'German',
    it: 'Italian',
};

const GENRE_NAME_TO_MOVIE_ID: Record<string, number> = {
    'action': 28,
    'adventure': 12,
    'animation': 16,
    'anime': 16,
    'comedy': 35,
    'crime': 80,
    'documentary': 99,
    'drama': 18,
    'k-drama': 18,
    'kdrama': 18,
    'family': 10751,
    'fantasy': 14,
    'history': 36,
    'horror': 27,
    'music': 10402,
    'mystery': 9648,
    'romance': 10749,
    'sci-fi': 878,
    'science fiction': 878,
    'thriller': 53,
    'war': 10752,
    'western': 37,
};

const GENRE_NAME_TO_TV_ID: Record<string, number> = {
    'action': 10759,
    'adventure': 10759,
    'animation': 16,
    'anime': 16,
    'comedy': 35,
    'crime': 80,
    'documentary': 99,
    'drama': 18,
    'k-drama': 18,
    'kdrama': 18,
    'family': 10751,
    'fantasy': 10765,
    'mystery': 9648,
    'sci-fi': 10765,
    'science fiction': 10765,
    'thriller': 80,
    'war': 10768,
    'western': 37,
};

const LANGUAGE_NAME_TO_CODE: Record<string, string> = {
    'english': 'en',
    'hindi': 'hi',
    'telugu': 'te',
    'tamil': 'ta',
    'malayalam': 'ml',
    'kannada': 'kn',
    'korean': 'ko',
    'japanese': 'ja',
    'spanish': 'es',
    'french': 'fr',
    'german': 'de',
    'italian': 'it',
};

let globalNewsCache: { items: FeedNewsFeedItem[]; expiresAt: number } | null = null;

function toDateStr(date: Date): string {
    return date.toISOString().slice(0, 10);
}

function parseDateSafe(raw?: string | null): Date | null {
    if (!raw) return null;
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
}

function formatShortDate(raw?: string | null): string {
    const d = parseDateSafe(raw);
    if (!d) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function describePastDelta(days: number): string {
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 7) return `${days} days ago`;
    const weeks = Math.round(days / 7);
    return weeks === 1 ? 'last week' : `${weeks} weeks ago`;
}

function describeFutureDelta(days: number): string {
    if (days <= 0) return 'today';
    if (days === 1) return 'tomorrow';
    if (days < 7) return `in ${days} days`;
    return formatShortDate(new Date(Date.now() + days * 86400000).toISOString());
}

function normalizeLanguageCode(lang: string): string | null {
    const clean = lang.trim().toLowerCase();
    if (!clean) return null;
    if (clean.length === 2) return clean;
    return LANGUAGE_NAME_TO_CODE[clean] || null;
}

export interface NewsUserContextInput {
    userEntries?: Array<{
        tmdbId: number;
        title: string;
        type: string;
        isWatching: boolean;
        currentSeason?: number | null;
        currentEpisode?: number | null;
        watchedAt?: Date | null;
        updatedAt?: Date | null;
        createdAt?: Date | null;
    }>;
    userPrefs?: {
        genres?: string[];
        genreIds?: number[];
        languages?: string[];
        streamingPlatforms?: string[];
    };
}

export class FeedNewsService {
    /**
     * Optimistic, cache-first personalized cinema & TV news generator.
     * - Returns cached user news in <1ms if warm (30m TTL).
     * - Otherwise computes personalized watched/watching show updates + preference releases
     *   within a strict 450ms network budget, falling back to shared global cinema news
     *   while warming the personalized cache in the background.
     */
    async getPersonalizedNews(userId: string, contextInput?: NewsUserContextInput): Promise<FeedNewsFeedItem[]> {
        const cached = feedNewsCache.get(userId) as FeedNewsFeedItem[] | undefined;
        if (cached) {
            return cached;
        }

        const buildPromise = this.buildPersonalizedNews(userId, contextInput);
        const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => setTimeout(() => resolve('TIMEOUT'), 450));

        try {
            const race = await Promise.race([buildPromise, timeoutPromise]);
            if (race !== 'TIMEOUT') {
                feedNewsCache.set(userId, race, NEWS_USER_CACHE_TTL_MS);
                return race;
            }

            // Finish building personalized news in background so the next refresh/scroll hits warm cache
            buildPromise
                .then((items) => {
                    if (items.length > 0) {
                        feedNewsCache.set(userId, items, NEWS_USER_CACHE_TTL_MS);
                    }
                })
                .catch(() => {});

            return await this.getGlobalCinemaNews();
        } catch (err) {
            console.warn('[FeedNews] Falling back to global cinema news:', err);
            return await this.getGlobalCinemaNews();
        }
    }

    /**
     * Global release & airing news (shared across all users, cached for 1 hour).
     */
    async getGlobalCinemaNews(): Promise<FeedNewsFeedItem[]> {
        if (globalNewsCache && globalNewsCache.expiresAt > Date.now()) {
            return globalNewsCache.items;
        }

        const now = new Date();
        const [nowPlaying, upcoming, onAir] = await Promise.all([
            tmdbService.getNowPlayingMovies(1).catch(() => ({ results: [] })),
            tmdbService.getUpcomingMovies(1).catch(() => ({ results: [] })),
            tmdbService.getOnTheAirTV(1).catch(() => ({ results: [] })),
        ]);

        const items: FeedNewsFeedItem[] = [];
        const seenTmdb = new Set<string>();

        for (const m of (nowPlaying.results || []).slice(0, 4) as any[]) {
            if (!m?.id || seenTmdb.has(`movie-${m.id}`)) continue;
            seenTmdb.add(`movie-${m.id}`);
            const relDate = m.release_date || null;
            items.push(this.toMovieReleaseNewsItem(m, 'IN_THEATERS', '🗞️ IN THEATERS', 'Now Playing in Cinemas', null, relDate));
        }

        for (const tv of (onAir.results || []).slice(0, 3) as any[]) {
            if (!tv?.id || seenTmdb.has(`tv-${tv.id}`)) continue;
            seenTmdb.add(`tv-${tv.id}`);
            items.push(this.toTvAiringNewsItem(tv, null));
        }

        for (const u of (upcoming.results || []).slice(0, 3) as any[]) {
            if (!u?.id || seenTmdb.has(`movie-${u.id}`)) continue;
            const rel = parseDateSafe(u.release_date);
            if (rel && rel.getTime() < now.getTime() - 86400000) continue;
            seenTmdb.add(`movie-${u.id}`);
            items.push(this.toMovieReleaseNewsItem(u, 'COMING_SOON', '🎞️ COMING SOON', 'Upcoming Release', null, u.release_date || null));
        }

        if (items.length > 0) {
            globalNewsCache = { items, expiresAt: Date.now() + GLOBAL_NEWS_CACHE_TTL_MS };
        }
        return items;
    }

    private async buildPersonalizedNews(userId: string, contextInput?: NewsUserContextInput): Promise<FeedNewsFeedItem[]> {
        let userEntries = contextInput?.userEntries;
        let userPrefs = contextInput?.userPrefs;
        let watchlistTvIds: Array<{ tmdbId: number; mediaType: string | null }> = [];

        if (!userEntries || !userPrefs) {
            const [entryRows, userRows, watchlistListRows] = await Promise.all([
                userEntries
                    ? Promise.resolve(userEntries)
                    : db
                        .select({
                            tmdbId: entries.tmdbId,
                            title: entries.title,
                            type: entries.type,
                            isWatching: entries.isWatching,
                            currentSeason: entries.currentSeason,
                            currentEpisode: entries.currentEpisode,
                            watchedAt: entries.watchedAt,
                            updatedAt: entries.updatedAt,
                            createdAt: entries.createdAt,
                        })
                        .from(entries)
                        .where(eq(entries.userId, userId))
                        .orderBy(desc(entries.updatedAt))
                        .limit(40),
                userPrefs
                    ? Promise.resolve([{ preferences: userPrefs }])
                    : db
                        .select({ preferences: users.preferences })
                        .from(users)
                        .where(eq(users.id, userId))
                        .limit(1),
                db
                    .select({ id: lists.id })
                    .from(lists)
                    .where(and(eq(lists.userId, userId), eq(lists.type, 'WATCHLIST'))),
            ]);

            userEntries = entryRows;
            userPrefs = ((userRows[0]?.preferences as any) || {}) as NonNullable<NewsUserContextInput['userPrefs']>;

            if (watchlistListRows.length > 0) {
                watchlistTvIds = await db
                    .select({ tmdbId: listItems.tmdbId, mediaType: listItems.mediaType })
                    .from(listItems)
                    .where(inArray(listItems.listId, watchlistListRows.map((l) => l.id)))
                    .limit(12);
            }
        }

        const watchedTmdbSet = new Set<number>((userEntries || []).map((e) => e.tmdbId).filter((id) => id > 0));
        const watchingShowIds = new Set<number>(
            (userEntries || [])
                .filter((e) => e.isWatching && (e.type === 'TV_SHOW' || e.type === 'EPISODE') && e.tmdbId > 0)
                .map((e) => e.tmdbId)
        );

        // Select top TV shows user is watching or has watched (plus watchlisted TV shows), max 6 checks (cached 24h in TMDbService)
        const tvCandidatesMap = new Map<number, {
            tmdbId: number;
            title: string;
            isWatching: boolean;
            currentSeason?: number | null;
            currentEpisode?: number | null;
            lastActivity?: Date | null;
        }>();

        for (const e of userEntries || []) {
            if ((e.type === 'TV_SHOW' || e.type === 'EPISODE') && e.tmdbId > 0) {
                const existing = tvCandidatesMap.get(e.tmdbId);
                const activity = e.updatedAt || e.watchedAt || e.createdAt || null;
                if (!existing || (e.isWatching && !existing.isWatching)) {
                    tvCandidatesMap.set(e.tmdbId, {
                        tmdbId: e.tmdbId,
                        title: e.title,
                        isWatching: Boolean(e.isWatching),
                        currentSeason: e.currentSeason,
                        currentEpisode: e.currentEpisode,
                        lastActivity: activity,
                    });
                }
            }
        }
        for (const w of watchlistTvIds) {
            if (w.tmdbId > 0 && (w.mediaType || '').toLowerCase().includes('tv') && !tvCandidatesMap.has(w.tmdbId)) {
                tvCandidatesMap.set(w.tmdbId, {
                    tmdbId: w.tmdbId,
                    title: '',
                    isWatching: false,
                });
            }
        }

        const topTvChecks = Array.from(tvCandidatesMap.values())
            .sort((a, b) => Number(b.isWatching) - Number(a.isWatching))
            .slice(0, 6);

        // Select top 4 watched movies to check for franchise/sequel updates (cached 24h)
        const topMovieChecks = (userEntries || [])
            .filter((e) => e.type === 'MOVIE' && e.tmdbId > 0)
            .slice(0, 4);

        const now = new Date();
        const todayStr = toDateStr(now);
        const past35Str = toDateStr(new Date(now.getTime() - 35 * 86400000));
        const future45Str = toDateStr(new Date(now.getTime() + 45 * 86400000));

        const prefLanguages = Array.isArray(userPrefs?.languages)
            ? userPrefs!.languages.map(normalizeLanguageCode).filter((l): l is string => Boolean(l))
            : [];
        const prefGenres = Array.isArray(userPrefs?.genres) ? userPrefs!.genres : [];

        // Build preference-driven discovery queries (max 2-3 lightweight TMDb discover calls)
        const prefMovieGenreIds = prefGenres
            .map((g) => GENRE_NAME_TO_MOVIE_ID[g.trim().toLowerCase()])
            .filter((id): id is number => Boolean(id));
        const prefTvGenreIds = prefGenres
            .map((g) => GENRE_NAME_TO_TV_ID[g.trim().toLowerCase()])
            .filter((id): id is number => Boolean(id));

        const primaryLang = prefLanguages[0];
        const primaryMovieGenre = prefMovieGenreIds[0] || (Array.isArray(userPrefs?.genreIds) ? userPrefs!.genreIds[0] : undefined);
        const primaryTvGenre = prefTvGenreIds[0];
        const primaryGenreLabel = prefGenres[0] || null;
        const primaryLangLabel = primaryLang ? (LANGUAGE_LABELS[primaryLang] || primaryLang.toUpperCase()) : null;

        const [
            tvDetailsResults,
            movieDetailsResults,
            prefRecentMovies,
            prefUpcomingMovies,
            prefOnAirTv,
            globalFallback,
        ] = await Promise.all([
            Promise.allSettled(
                topTvChecks.map((item) => tmdbService.getTVShowDetails(item.tmdbId).then((details) => ({ item, details })))
            ),
            Promise.allSettled(
                topMovieChecks.map((item) => tmdbService.getMovieDetails(item.tmdbId).then((details) => ({ item, details })))
            ),
            (primaryLang || primaryMovieGenre)
                ? tmdbService.discoverMedia({
                    mediaType: 'movie',
                    withOriginalLanguage: primaryLang,
                    withGenres: primaryMovieGenre,
                    primaryReleaseDateGte: past35Str,
                    primaryReleaseDateLte: todayStr,
                    sortBy: 'popularity.desc',
                    voteCountGte: 5,
                    page: 1,
                }).catch(() => ({ results: [] }))
                : Promise.resolve({ results: [] }),
            (primaryLang || primaryMovieGenre)
                ? tmdbService.discoverMedia({
                    mediaType: 'movie',
                    withOriginalLanguage: primaryLang,
                    withGenres: primaryMovieGenre,
                    primaryReleaseDateGte: todayStr,
                    primaryReleaseDateLte: future45Str,
                    sortBy: 'popularity.desc',
                    voteCountGte: 0,
                    page: 1,
                }).catch(() => ({ results: [] }))
                : Promise.resolve({ results: [] }),
            (primaryLang || primaryTvGenre)
                ? tmdbService.discoverMedia({
                    mediaType: 'tv',
                    withOriginalLanguage: primaryLang,
                    withGenres: primaryTvGenre,
                    airDateGte: past35Str,
                    airDateLte: future45Str,
                    sortBy: 'popularity.desc',
                    voteCountGte: 5,
                    page: 1,
                }).catch(() => ({ results: [] }))
                : Promise.resolve({ results: [] }),
            this.getGlobalCinemaNews(),
        ]);

        const personalWatchUpdates: FeedNewsFeedItem[] = [];
        const franchiseUpdates: FeedNewsFeedItem[] = [];
        const preferenceNews: FeedNewsFeedItem[] = [];
        const seenNewsKeys = new Set<string>();

        // 1. Process TV Show updates (New Season / New Episode / Upcoming Episode)
        for (const res of tvDetailsResults) {
            if (res.status !== 'fulfilled' || !res.value?.details) continue;
            const { item, details } = res.value as { item: (typeof topTvChecks)[number]; details: any };
            const showTitle = details.name || details.original_name || item.title || 'Series';
            const lastEp = details.last_episode_to_air;
            const nextEp = details.next_episode_to_air;
            const totalSeasons = typeof details.number_of_seasons === 'number' ? details.number_of_seasons : 0;

            // 1a. Check if a NEW SEASON is out compared to what the user watched, or aired recently
            const regularSeasons = Array.isArray(details.seasons)
                ? details.seasons.filter((s: any) => typeof s?.season_number === 'number' && s.season_number > 0)
                : [];
            const latestSeason = regularSeasons.length > 0 ? regularSeasons[regularSeasons.length - 1] : null;
            const latestSeasonAirDate = parseDateSafe(latestSeason?.air_date);
            const seasonAgeDays = latestSeasonAirDate
                ? Math.floor((now.getTime() - latestSeasonAirDate.getTime()) / 86400000)
                : null;

            let addedSeasonNews = false;
            if (
                latestSeason &&
                totalSeasons > 0 &&
                ((item.currentSeason != null && totalSeasons > item.currentSeason && latestSeasonAirDate && latestSeasonAirDate.getTime() <= now.getTime()) ||
                    (seasonAgeDays !== null && seasonAgeDays >= 0 && seasonAgeDays <= 60))
            ) {
                const key = `season-${item.tmdbId}-s${latestSeason.season_number}`;
                if (!seenNewsKeys.has(key)) {
                    seenNewsKeys.add(key);
                    addedSeasonNews = true;
                    const trackedNote = item.currentSeason != null
                        ? `You logged Season ${item.currentSeason} — `
                        : (item.isWatching ? "You're watching this series — " : 'Based on your watch history — ');
                    const epCountStr = latestSeason.episode_count ? ` (${latestSeason.episode_count} episodes)` : '';
                    const isRecentRelease = seasonAgeDays !== null && seasonAgeDays <= 30;
                    const headline = isRecentRelease
                        ? `Season ${latestSeason.season_number} of ${showTitle} is out!`
                        : `New Season available: ${showTitle} Season ${latestSeason.season_number}`;

                    personalWatchUpdates.push({
                        type: 'NEWS',
                        id: `news-${key}`,
                        timestamp: latestSeasonAirDate || now,
                        reason: '🆕 New Season Out',
                        newsMeta: {
                            category: 'NEW_SEASON',
                            badgeLabel: '🆕 NEW SEASON',
                            headline,
                            summary: `${trackedNote}Season ${latestSeason.season_number}${epCountStr} is ready to watch${latestSeason.air_date ? ` (premiered ${formatShortDate(latestSeason.air_date)})` : ''}.`,
                            sourceLabel: item.isWatching ? 'Watching Update' : 'Watch History Update',
                            releaseDate: latestSeason.air_date || null,
                            mediaType: 'tv',
                            tmdbId: item.tmdbId,
                            seasonNumber: latestSeason.season_number,
                            episodeNumber: 1,
                        },
                        data: {
                            id: item.tmdbId,
                            tmdbId: item.tmdbId,
                            title: showTitle,
                            name: showTitle,
                            media_type: 'tv',
                            type: 'TV_SHOW',
                            poster_path: details.poster_path || null,
                            backdrop_path: details.backdrop_path || null,
                            overview: details.overview || null,
                            vote_average: details.vote_average || 0,
                            first_air_date: details.first_air_date || null,
                            currentSeason: latestSeason.season_number,
                            isWatched: watchedTmdbSet.has(item.tmdbId),
                            isWatching: watchingShowIds.has(item.tmdbId),
                        },
                    });
                }
            }

            // 1b. Check if a NEW EPISODE recently aired (last 14 days)
            if (lastEp?.air_date && !addedSeasonNews) {
                const airDate = parseDateSafe(lastEp.air_date);
                if (airDate) {
                    const daysSince = Math.floor((now.getTime() - airDate.getTime()) / 86400000);
                    const isAheadOfUser =
                        item.currentSeason == null ||
                        lastEp.season_number > item.currentSeason ||
                        (lastEp.season_number === item.currentSeason &&
                            (item.currentEpisode == null || lastEp.episode_number > item.currentEpisode));

                    if (daysSince >= 0 && daysSince <= 14 && isAheadOfUser) {
                        const key = `ep-${item.tmdbId}-s${lastEp.season_number}e${lastEp.episode_number}`;
                        if (!seenNewsKeys.has(key)) {
                            seenNewsKeys.add(key);
                            const isFinale = String(lastEp.episode_type || '').toLowerCase() === 'finale';
                            const epTag = `S${lastEp.season_number} E${lastEp.episode_number}`;
                            const epName = lastEp.name ? ` "${lastEp.name}"` : '';
                            const progressNote = item.currentSeason != null && item.currentEpisode != null
                                ? `You're at S${item.currentSeason} E${item.currentEpisode} — `
                                : (item.isWatching ? "In your Currently Watching — " : '');

                            personalWatchUpdates.push({
                                type: 'NEWS',
                                id: `news-${key}`,
                                timestamp: airDate,
                                reason: isFinale ? '🔥 Season Finale Out' : '📺 New Episode Out',
                                newsMeta: {
                                    category: 'NEW_EPISODE',
                                    badgeLabel: isFinale ? '🔥 FINALE OUT' : '📺 NEW EPISODE',
                                    headline: `${epTag}${epName} of ${showTitle} is out!`,
                                    summary: `${progressNote}Aired ${describePastDelta(daysSince)}${lastEp.overview ? `. ${lastEp.overview}` : '.'}`,
                                    sourceLabel: item.isWatching ? 'Watching Update' : 'Show Update',
                                    releaseDate: lastEp.air_date,
                                    mediaType: 'tv',
                                    tmdbId: item.tmdbId,
                                    seasonNumber: lastEp.season_number,
                                    episodeNumber: lastEp.episode_number,
                                },
                                data: {
                                    id: item.tmdbId,
                                    tmdbId: item.tmdbId,
                                    title: showTitle,
                                    name: showTitle,
                                    media_type: 'tv',
                                    type: 'TV_SHOW',
                                    poster_path: details.poster_path || null,
                                    backdrop_path: details.backdrop_path || null,
                                    overview: lastEp.overview || details.overview || null,
                                    vote_average: details.vote_average || 0,
                                    first_air_date: details.first_air_date || null,
                                    currentSeason: lastEp.season_number,
                                    currentEpisode: lastEp.episode_number,
                                    isWatched: watchedTmdbSet.has(item.tmdbId),
                                    isWatching: watchingShowIds.has(item.tmdbId),
                                },
                            });
                        }
                    }
                }
            }

            // 1c. Check UPCOMING EPISODE (next 14 days)
            if (nextEp?.air_date && !addedSeasonNews) {
                const nextAirDate = parseDateSafe(nextEp.air_date);
                if (nextAirDate) {
                    const daysUntil = Math.ceil((nextAirDate.getTime() - now.getTime()) / 86400000);
                    if (daysUntil >= 0 && daysUntil <= 14) {
                        const key = `next-${item.tmdbId}-s${nextEp.season_number}e${nextEp.episode_number}`;
                        if (!seenNewsKeys.has(key)) {
                            seenNewsKeys.add(key);
                            const epTag = `S${nextEp.season_number} E${nextEp.episode_number}`;
                            personalWatchUpdates.push({
                                type: 'NEWS',
                                id: `news-${key}`,
                                timestamp: now,
                                reason: '📅 Upcoming Episode',
                                newsMeta: {
                                    category: 'UPCOMING_EPISODE',
                                    badgeLabel: '📅 AIRING SOON',
                                    headline: `${showTitle} ${epTag} drops ${describeFutureDelta(daysUntil)}`,
                                    summary: `Upcoming episode${nextEp.name ? ` "${nextEp.name}"` : ''} airs ${formatShortDate(nextEp.air_date)}.`,
                                    sourceLabel: item.isWatching ? 'Watching Schedule' : 'Show Schedule',
                                    releaseDate: nextEp.air_date,
                                    mediaType: 'tv',
                                    tmdbId: item.tmdbId,
                                    seasonNumber: nextEp.season_number,
                                    episodeNumber: nextEp.episode_number,
                                },
                                data: {
                                    id: item.tmdbId,
                                    tmdbId: item.tmdbId,
                                    title: showTitle,
                                    name: showTitle,
                                    media_type: 'tv',
                                    type: 'TV_SHOW',
                                    poster_path: details.poster_path || null,
                                    backdrop_path: details.backdrop_path || null,
                                    overview: nextEp.overview || details.overview || null,
                                    vote_average: details.vote_average || 0,
                                    first_air_date: details.first_air_date || null,
                                    currentSeason: nextEp.season_number,
                                    currentEpisode: nextEp.episode_number,
                                    isWatched: watchedTmdbSet.has(item.tmdbId),
                                    isWatching: watchingShowIds.has(item.tmdbId),
                                },
                            });
                        }
                    }
                }
            }
        }

        // 2. Process Movie Collection / Sequel News (cached 24h)
        const collectionFetches: Promise<{ watchedTitle: string; collection: any } | null>[] = [];
        const seenCollections = new Set<number>();
        for (const res of movieDetailsResults) {
            if (res.status !== 'fulfilled' || !res.value?.details) continue;
            const { item, details } = res.value as { item: (typeof topMovieChecks)[number]; details: any };
            const colId = details?.belongs_to_collection?.id;
            if (colId && !seenCollections.has(colId)) {
                seenCollections.add(colId);
                collectionFetches.push(
                    tmdbService.getCollectionDetails(colId).then((col) =>
                        col ? { watchedTitle: details.title || item.title, collection: col } : null
                    )
                );
            }
        }

        if (collectionFetches.length > 0) {
            const collectionResults = await Promise.allSettled(collectionFetches.slice(0, 3));
            for (const cRes of collectionResults) {
                if (cRes.status !== 'fulfilled' || !cRes.value?.collection) continue;
                const { watchedTitle, collection } = cRes.value;
                const parts = Array.isArray(collection.parts) ? collection.parts : [];
                for (const part of parts) {
                    if (!part?.id || watchedTmdbSet.has(part.id)) continue;
                    const relDate = parseDateSafe(part.release_date);
                    if (!relDate) continue;
                    const diffDays = Math.floor((relDate.getTime() - now.getTime()) / 86400000);
                    // Newly released (-75..0 days) or upcoming sequel (1..150 days)
                    if (diffDays >= -75 && diffDays <= 150) {
                        const key = `sequel-${part.id}`;
                        if (seenNewsKeys.has(key)) continue;
                        seenNewsKeys.add(key);
                        const isUpcoming = diffDays > 0;
                        franchiseUpdates.push({
                            type: 'NEWS',
                            id: `news-${key}`,
                            timestamp: isUpcoming ? now : relDate,
                            reason: '🎬 Franchise Update',
                            newsMeta: {
                                category: 'SEQUEL_NEWS',
                                badgeLabel: '🎬 FRANCHISE NEWS',
                                headline: isUpcoming
                                    ? `New Sequel Coming: ${part.title} (${formatShortDate(part.release_date)})`
                                    : `New in ${collection.name}: ${part.title} is out!`,
                                summary: `Because you watched ${watchedTitle} — ${part.overview || `the next chapter in ${collection.name}.`}`,
                                sourceLabel: 'Franchise Update',
                                releaseDate: part.release_date,
                                mediaType: 'movie',
                                tmdbId: part.id,
                            },
                            data: {
                                id: part.id,
                                tmdbId: part.id,
                                title: part.title,
                                media_type: 'movie',
                                type: 'MOVIE',
                                poster_path: part.poster_path || null,
                                backdrop_path: part.backdrop_path || collection.backdrop_path || null,
                                overview: part.overview || null,
                                vote_average: part.vote_average || 0,
                                release_date: part.release_date || null,
                                isWatched: false,
                                isWatching: false,
                            },
                        });
                    }
                }
            }
        }

        // 3. Process Preference-Tailored Latest & Upcoming Releases
        const prefDescriptor = [primaryGenreLabel, primaryLangLabel].filter(Boolean).join(' • ') || null;

        for (const m of (prefRecentMovies?.results || []).slice(0, 4) as any[]) {
            if (!m?.id || watchedTmdbSet.has(m.id)) continue;
            const key = `movie-${m.id}`;
            if (seenNewsKeys.has(key) || seenNewsKeys.has(`sequel-${m.id}`)) continue;
            seenNewsKeys.add(key);
            preferenceNews.push(
                this.toMovieReleaseNewsItem(m, 'IN_THEATERS', '🗞️ IN THEATERS', 'Fresh in Your Interests', prefDescriptor, m.release_date || null)
            );
        }

        for (const tv of (prefOnAirTv?.results || []).slice(0, 3) as any[]) {
            if (!tv?.id || watchedTmdbSet.has(tv.id)) continue;
            const key = `tv-${tv.id}`;
            if (seenNewsKeys.has(key)) continue;
            seenNewsKeys.add(key);
            preferenceNews.push(this.toTvAiringNewsItem(tv, prefDescriptor));
        }

        for (const u of (prefUpcomingMovies?.results || []).slice(0, 3) as any[]) {
            if (!u?.id || watchedTmdbSet.has(u.id)) continue;
            const key = `movie-${u.id}`;
            if (seenNewsKeys.has(key) || seenNewsKeys.has(`sequel-${u.id}`)) continue;
            seenNewsKeys.add(key);
            preferenceNews.push(
                this.toMovieReleaseNewsItem(u, 'COMING_SOON', '🎞️ COMING SOON', 'Upcoming Pick for You', prefDescriptor, u.release_date || null)
            );
        }

        // 4. Assemble ordered news pool: personal watch updates -> franchise sequels -> preference releases -> global fallback
        const assembled: FeedNewsFeedItem[] = [];
        const addedIds = new Set<number>();
        const pushUnique = (list: FeedNewsFeedItem[]) => {
            for (const item of list) {
                if (!item.data?.tmdbId || addedIds.has(item.data.tmdbId)) continue;
                addedIds.add(item.data.tmdbId);
                assembled.push(item);
            }
        };

        pushUnique(personalWatchUpdates);
        pushUnique(franchiseUpdates);
        pushUnique(preferenceNews);
        pushUnique(
            globalFallback.filter((g) => !watchedTmdbSet.has(g.data.tmdbId))
        );

        return assembled.slice(0, 14);
    }

    private toMovieReleaseNewsItem(
        m: any,
        category: 'IN_THEATERS' | 'COMING_SOON',
        badgeLabel: string,
        sourceLabel: string,
        prefDescriptor: string | null,
        releaseDate: string | null
    ): FeedNewsFeedItem {
        const title = m.title || m.original_title || 'New Movie';
        const formattedDate = releaseDate ? formatShortDate(releaseDate) : '';
        const headline = category === 'COMING_SOON'
            ? `Arriving ${formattedDate || 'soon'}: ${title}`
            : `Now Playing${prefDescriptor ? ` in ${prefDescriptor}` : ''}: ${title}`;

        const prefText = prefDescriptor ? `Matches your ${prefDescriptor} taste` : 'Latest cinema headline';
        const overviewText = m.overview ? `${prefText}${formattedDate ? ` • Released ${formattedDate}` : ''}. ${m.overview}` : prefText;

        return {
            type: 'NEWS',
            id: `news-${category.toLowerCase()}-${m.id}`,
            timestamp: parseDateSafe(releaseDate) || new Date(),
            reason: prefDescriptor ? `${badgeLabel} • ${prefDescriptor}` : badgeLabel,
            newsMeta: {
                category,
                badgeLabel,
                headline,
                summary: overviewText,
                sourceLabel,
                releaseDate,
                mediaType: 'movie',
                tmdbId: m.id,
                preferenceTag: prefDescriptor,
            },
            data: {
                id: m.id,
                tmdbId: m.id,
                title,
                media_type: 'movie',
                type: 'MOVIE',
                poster_path: m.poster_path || null,
                backdrop_path: m.backdrop_path || null,
                overview: m.overview || null,
                vote_average: m.vote_average || 0,
                release_date: releaseDate,
                isWatched: false,
                isWatching: false,
            },
        };
    }

    private toTvAiringNewsItem(tv: any, prefDescriptor: string | null): FeedNewsFeedItem {
        const title = tv.name || tv.original_name || 'Series';
        const headline = `New Episodes Airing${prefDescriptor ? ` (${prefDescriptor})` : ''}: ${title}`;
        const summary = `${prefDescriptor ? `Matches your ${prefDescriptor} interests • ` : ''}${tv.overview || 'Currently airing weekly episodes.'}`;

        return {
            type: 'NEWS',
            id: `news-airing-${tv.id}`,
            timestamp: new Date(),
            reason: prefDescriptor ? `📡 AIRING NOW • ${prefDescriptor}` : '📡 AIRING NOW',
            newsMeta: {
                category: 'NOW_AIRING',
                badgeLabel: '📡 AIRING NOW',
                headline,
                summary,
                sourceLabel: 'TV On Air',
                releaseDate: tv.first_air_date || null,
                mediaType: 'tv',
                tmdbId: tv.id,
                preferenceTag: prefDescriptor,
            },
            data: {
                id: tv.id,
                tmdbId: tv.id,
                title,
                name: title,
                media_type: 'tv',
                type: 'TV_SHOW',
                poster_path: tv.poster_path || null,
                backdrop_path: tv.backdrop_path || null,
                overview: tv.overview || null,
                vote_average: tv.vote_average || 0,
                first_air_date: tv.first_air_date || null,
                isWatched: false,
                isWatching: false,
            },
        };
    }
}

export const feedNewsService = new FeedNewsService();
export default feedNewsService;
