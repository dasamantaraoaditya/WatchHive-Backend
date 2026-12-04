import crypto from 'crypto';
import { db } from '../db/index.js';
import { entries, suggestions, lists, listItems, users } from '../db/schema.js';
import { eq, desc, sql, aliasedTable, and, isNotNull } from 'drizzle-orm';
import tmdbService from './tmdb.service.js';
import { TopGenre, mapToTopGenres } from '../utils/genres.util.js';
import { resolveAvatarUrl } from '../utils/avatar.util.js';
import { config } from '../config.js';
import { yearReviewCache } from '../utils/cache.util.js';

const tmdbGenreAndPosterCache = new Map<string, { genres: TopGenre[]; posterPath: string | null; backdropPath: string | null }>();

export interface YearReviewInfluencer {
    userId: string;
    username: string;
    displayName: string | null;
    profilePictureUrl: string | null;
    suggestedCount: number;
    watchedCount: number;
    conversionRate: number;
    avgRating: number | null;
    trustScore: number;
    badge: string;
    sampleTitles: string[];
    bestPick: {
        tmdbId: number;
        title: string;
        mediaType: 'movie' | 'tv';
        rating: number | null;
        posterPath: string | null;
    } | null;
}

export interface YearReviewGenreStat {
    name: string;
    count: number;
    percentage: number;
    avgRating: number | null;
}

export interface YearReviewFavoriteItem {
    id: string;
    tmdbId: number;
    title: string;
    type: 'MOVIE' | 'TV_SHOW' | 'EPISODE';
    mediaType: 'movie' | 'tv';
    rating: number | null;
    posterPath: string | null;
    backdropPath: string | null;
    review: string | null;
    isRewatch: boolean;
    watchedAt: string;
    releaseYear: string | null;
    suggestedByUsername: string | null;
}

export interface YearReviewData {
    year: number;
    availableYears: number[];
    user: {
        id: string;
        username: string;
        displayName: string | null;
        profilePictureUrl: string | null;
        level: number;
        xp: number;
        watchStreak: number;
    };
    summary: {
        totalWatches: number;
        moviesCount: number;
        tvShowsCount: number;
        rewatchesCount: number;
        ratedCount: number;
        averageRating: number;
        activeMonths: number;
        topMonth: { month: string; count: number } | null;
    };
    influencers: {
        totalSuggestionsReceived: number;
        totalSuggestionsWatched: number;
        mostSuggestedBy: YearReviewInfluencer | null;
        bestSuggester: YearReviewInfluencer | null;
        topInfluencers: YearReviewInfluencer[];
    };
    genres: {
        favoriteGenres: YearReviewGenreStat[];
        allGenres: YearReviewGenreStat[];
    };
    favorites: {
        topRatedOverall: YearReviewFavoriteItem[];
        topMovies: YearReviewFavoriteItem[];
        topShows: YearReviewFavoriteItem[];
    };
    shareToken?: string;
}

/**
 * Generates an HMAC share token scoped to a user + year so private/followers-only users
 * can explicitly share their Year-End Review link with others.
 */
export function createYearReviewShareToken(userId: string, year: number): string {
    const secret = config.jwt.secret || 'watchhive-year-review-fallback';
    return crypto
        .createHmac('sha256', secret)
        .update(`year-review:${userId}:${year}`)
        .digest('base64url')
        .slice(0, 24);
}

export function verifyYearReviewShareToken(userId: string, year: number, token?: string): boolean {
    if (!token || typeof token !== 'string') return false;
    const expected = createYearReviewShareToken(userId, year);
    if (token.length !== expected.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    } catch {
        return false;
    }
}

async function resolveTmdbMetadata(tmdbId: number, type: string): Promise<{
    genres: TopGenre[];
    posterPath: string | null;
    backdropPath: string | null;
}> {
    if (!tmdbId || tmdbId <= 0) {
        return { genres: [], posterPath: null, backdropPath: null };
    }

    const mediaKind = type === 'TV_SHOW' || type === 'EPISODE' ? 'tv' : 'movie';
    const cacheKey = `${mediaKind}-${tmdbId}`;
    const cached = tmdbGenreAndPosterCache.get(cacheKey);
    if (cached) return cached;

    try {
        const details: any = mediaKind === 'tv'
            ? await tmdbService.getTVShowDetails(tmdbId)
            : await tmdbService.getMovieDetails(tmdbId);

        const rawGenres = (details?.genres || []).map((g: any) => g?.name).filter(Boolean);
        const mappedGenres = mapToTopGenres(rawGenres);
        const result = {
            genres: mappedGenres,
            posterPath: details?.poster_path || null,
            backdropPath: details?.backdrop_path || null,
        };
        tmdbGenreAndPosterCache.set(cacheKey, result);
        return result;
    } catch {
        const empty = { genres: [], posterPath: null, backdropPath: null };
        tmdbGenreAndPosterCache.set(cacheKey, empty);
        return empty;
    }
}

/**
 * Resolve metadata in bounded concurrent batches to keep latency sub-second.
 */
async function batchResolveEntriesMetadata<T extends { tmdbId: number; type: string; tags: string[] | null; posterPath: string | null; backdropPath: string | null }>(
    items: T[]
): Promise<Map<string, { genres: TopGenre[]; posterPath: string | null; backdropPath: string | null }>> {
    const out = new Map<string, { genres: TopGenre[]; posterPath: string | null; backdropPath: string | null }>();
    const uniqueKeys = new Map<string, { tmdbId: number; type: string }>();

    for (const item of items) {
        if (!item.tmdbId || item.tmdbId <= 0) continue;
        const kind = item.type === 'TV_SHOW' || item.type === 'EPISODE' ? 'tv' : 'movie';
        const key = `${kind}-${item.tmdbId}`;
        if (!uniqueKeys.has(key)) {
            uniqueKeys.set(key, { tmdbId: item.tmdbId, type: item.type });
        }
    }

    const entriesList = Array.from(uniqueKeys.entries());
    const BATCH_SIZE = 8;
    for (let i = 0; i < entriesList.length; i += BATCH_SIZE) {
        const chunk = entriesList.slice(i, i + BATCH_SIZE);
        await Promise.all(
            chunk.map(async ([key, meta]) => {
                const resolved = await resolveTmdbMetadata(meta.tmdbId, meta.type);
                out.set(key, resolved);
            })
        );
    }

    return out;
}

/**
 * Pure computation helper for unit-testing Year-End Review aggregation logic cleanly.
 */
export function buildYearReviewFromData(params: {
    year: number;
    availableYears: number[];
    user: {
        id: string;
        username: string;
        displayName: string | null;
        profilePictureUrl: string | null;
        level: number;
        xp: number;
        watchStreak: number;
    };
    yearEntries: Array<{
        id: string;
        tmdbId: number;
        title: string;
        type: 'MOVIE' | 'TV_SHOW' | 'EPISODE';
        rating: string | number | null;
        review: string | null;
        tags: string[] | null;
        isRewatch: boolean;
        isWatching: boolean;
        watchedAt: Date | string | null;
        completedAt?: Date | string | null;
        startedAt?: Date | string | null;
        createdAt: Date | string;
        posterPath: string | null;
        backdropPath: string | null;
        suggestedByUserId: string | null;
        suggestor?: {
            id: string;
            username: string;
            displayName: string | null;
            profilePictureUrl: string | null;
        } | null;
        resolvedGenres?: TopGenre[];
    }>;
    yearSuggestions: Array<{
        id: string;
        fromUserId: string;
        tmdbId: number;
        mediaType: string;
        createdAt: Date | string;
        fromUser: {
            id: string;
            username: string;
            displayName: string | null;
            profilePictureUrl: string | null;
        };
    }>;
    yearWatchlistItems: Array<{
        tmdbId: number;
        mediaType: string;
        suggestedByUserId: string | null;
        suggestedByUser?: {
            id: string;
            username: string;
            displayName: string | null;
            profilePictureUrl: string | null;
        } | null;
    }>;
    includeShareToken?: boolean;
}): YearReviewData {
    const { year, availableYears, user, yearEntries, yearSuggestions, yearWatchlistItems, includeShareToken } = params;

    // 1. Summary Metrics
    const moviesCount = yearEntries.filter(e => e.type === 'MOVIE').length;
    const tvShowsCount = yearEntries.filter(e => e.type === 'TV_SHOW' || e.type === 'EPISODE').length;
    const rewatchesCount = yearEntries.filter(e => e.isRewatch).length;

    const numericRatings = yearEntries
        .map(e => (e.rating != null ? parseFloat(String(e.rating)) : NaN))
        .filter(r => !isNaN(r) && r > 0);
    const ratedCount = numericRatings.length;
    const averageRating = ratedCount > 0
        ? Math.round((numericRatings.reduce((a, b) => a + b, 0) / ratedCount) * 10) / 10
        : 0;

    // Active months & peak month
    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthCounts = new Map<number, number>();
    for (const e of yearEntries) {
        const dt = new Date(e.completedAt || e.watchedAt || e.startedAt || e.createdAt);
        if (!isNaN(dt.getTime())) {
            const m = dt.getUTCMonth();
            monthCounts.set(m, (monthCounts.get(m) || 0) + 1);
        }
    }
    let topMonth: { month: string; count: number } | null = null;
    for (const [m, count] of monthCounts.entries()) {
        if (!topMonth || count > topMonth.count) {
            topMonth = { month: MONTH_NAMES[m], count };
        }
    }

    // 2. Top Influencers (Who suggested most & who gave best suggestions)
    interface Accumulator {
        user: { id: string; username: string; displayName: string | null; profilePictureUrl: string | null };
        suggestedKeys: Set<string>;
        watchedKeys: Set<string>;
        ratings: number[];
        titles: Set<string>;
        bestPick: YearReviewInfluencer['bestPick'];
    }

    const influencerMap = new Map<string, Accumulator>();
    const ensureAcc = (u: { id: string; username: string; displayName: string | null; profilePictureUrl: string | null }): Accumulator => {
        if (!influencerMap.has(u.id)) {
            influencerMap.set(u.id, {
                user: u,
                suggestedKeys: new Set<string>(),
                watchedKeys: new Set<string>(),
                ratings: [],
                titles: new Set<string>(),
                bestPick: null,
            });
        }
        return influencerMap.get(u.id)!;
    };

    const mediaKey = (tmdbId: number, typeOrMedia: string) => {
        const kind = String(typeOrMedia).toLowerCase().includes('tv') || typeOrMedia === 'TV_SHOW' || typeOrMedia === 'EPISODE' ? 'tv' : 'movie';
        return `${kind}-${tmdbId}`;
    };

    for (const s of yearSuggestions) {
        if (!s.fromUser || s.fromUserId === user.id) continue;
        const acc = ensureAcc(s.fromUser);
        acc.suggestedKeys.add(mediaKey(s.tmdbId, s.mediaType));
    }

    for (const w of yearWatchlistItems) {
        if (!w.suggestedByUser || !w.suggestedByUserId || w.suggestedByUserId === user.id) continue;
        const acc = ensureAcc(w.suggestedByUser);
        acc.suggestedKeys.add(mediaKey(w.tmdbId, w.mediaType));
    }

    for (const e of yearEntries) {
        if (!e.suggestor || !e.suggestedByUserId || e.suggestedByUserId === user.id) continue;
        const acc = ensureAcc(e.suggestor);
        const key = mediaKey(e.tmdbId, e.type);
        acc.suggestedKeys.add(key);
        acc.watchedKeys.add(key);
        if (e.title) acc.titles.add(e.title);

        const r = e.rating != null ? parseFloat(String(e.rating)) : NaN;
        const validRating = !isNaN(r) && r > 0 ? r : null;
        if (validRating !== null) {
            acc.ratings.push(validRating);
        }

        const currentBestRating = acc.bestPick?.rating ?? -1;
        if (!acc.bestPick || (validRating ?? 0) > currentBestRating) {
            acc.bestPick = {
                tmdbId: e.tmdbId,
                title: e.title,
                mediaType: e.type === 'TV_SHOW' || e.type === 'EPISODE' ? 'tv' : 'movie',
                rating: validRating,
                posterPath: e.posterPath || null,
            };
        }
    }

    const M = averageRating > 0 ? averageRating : 7.5;
    const C = 2;

    const allInfluencers: YearReviewInfluencer[] = Array.from(influencerMap.values()).map((acc) => {
        const suggestedCount = Math.max(acc.suggestedKeys.size, acc.watchedKeys.size);
        const watchedCount = acc.watchedKeys.size;
        const conversionRate = suggestedCount > 0 ? Math.round((watchedCount / suggestedCount) * 100) : 0;
        const rawAvg = acc.ratings.length > 0
            ? Math.round((acc.ratings.reduce((a, b) => a + b, 0) / acc.ratings.length) * 10) / 10
            : null;
        const smoothed = acc.ratings.length > 0
            ? ((watchedCount * (rawAvg || M)) + (C * M)) / (watchedCount + C)
            : M;
        const sampleFactor = Math.min(1, watchedCount / 2);
        const trustScore = Math.round(((0.40 * (conversionRate / 100)) + (0.60 * (smoothed / 10))) * sampleFactor * 100);

        let badge = 'Film Friend';
        if (trustScore >= 75 && watchedCount >= 2) badge = '🏆 Golden Compass';
        else if (rawAvg !== null && rawAvg >= 8.5 && watchedCount >= 1) badge = '🎯 Precision Tastemaker';
        else if (conversionRate >= 60 && watchedCount >= 2) badge = '🤝 Faithful Pitcher';
        else if (suggestedCount >= 3) badge = '✨ Top Recommender';

        return {
            userId: acc.user.id,
            username: acc.user.username,
            displayName: acc.user.displayName,
            profilePictureUrl: resolveAvatarUrl(acc.user.profilePictureUrl),
            suggestedCount,
            watchedCount,
            conversionRate,
            avgRating: rawAvg,
            trustScore,
            badge,
            sampleTitles: Array.from(acc.titles).slice(0, 3),
            bestPick: acc.bestPick,
        };
    });

    const mostSuggestedBy = [...allInfluencers].sort((a, b) => {
        if (b.suggestedCount !== a.suggestedCount) return b.suggestedCount - a.suggestedCount;
        if (b.watchedCount !== a.watchedCount) return b.watchedCount - a.watchedCount;
        return (b.avgRating ?? 0) - (a.avgRating ?? 0);
    })[0] || null;

    const bestSuggester = [...allInfluencers].sort((a, b) => {
        // Prioritize users who had watched suggestions with strong ratings
        const aWatched = a.watchedCount > 0 ? 1 : 0;
        const bWatched = b.watchedCount > 0 ? 1 : 0;
        if (bWatched !== aWatched) return bWatched - aWatched;
        if (b.trustScore !== a.trustScore) return b.trustScore - a.trustScore;
        if ((b.avgRating ?? 0) !== (a.avgRating ?? 0)) return (b.avgRating ?? 0) - (a.avgRating ?? 0);
        return b.watchedCount - a.watchedCount;
    })[0] || null;

    const topInfluencers = [...allInfluencers]
        .sort((a, b) => {
            if (b.trustScore !== a.trustScore) return b.trustScore - a.trustScore;
            return b.suggestedCount - a.suggestedCount;
        })
        .slice(0, 5);

    const totalSuggestionsReceived = allInfluencers.reduce((s, r) => s + r.suggestedCount, 0);
    const totalSuggestionsWatched = allInfluencers.reduce((s, r) => s + r.watchedCount, 0);

    // 3. Genres (Favorite Genres & All Watched Genres)
    const genreAcc = new Map<string, { count: number; ratings: number[] }>();
    let totalGenreAssignments = 0;

    for (const e of yearEntries) {
        const entryGenres = new Set<string>(e.resolvedGenres || []);
        // Also map explicit tags if resolvedGenres wasn't populated
        for (const tg of mapToTopGenres(e.tags)) {
            entryGenres.add(tg);
        }

        const r = e.rating != null ? parseFloat(String(e.rating)) : NaN;
        const validRating = !isNaN(r) && r > 0 ? r : null;

        for (const g of entryGenres) {
            if (!genreAcc.has(g)) {
                genreAcc.set(g, { count: 0, ratings: [] });
            }
            const stat = genreAcc.get(g)!;
            stat.count++;
            totalGenreAssignments++;
            if (validRating !== null) stat.ratings.push(validRating);
        }
    }

    const totalBase = Math.max(yearEntries.length, 1);
    const allGenres: YearReviewGenreStat[] = Array.from(genreAcc.entries())
        .map(([name, stat]) => ({
            name,
            count: stat.count,
            percentage: Math.min(100, Math.round((stat.count / (totalGenreAssignments > 0 ? totalBase : 1)) * 100)),
            avgRating: stat.ratings.length > 0
                ? Math.round((stat.ratings.reduce((a, b) => a + b, 0) / stat.ratings.length) * 10) / 10
                : null,
        }))
        .sort((a, b) => {
            if (b.count !== a.count) return b.count - a.count;
            return (b.avgRating ?? 0) - (a.avgRating ?? 0);
        });

    const favoriteGenres = allGenres.slice(0, 3);

    // 4. Favorite Shows & Movies (Top Rated)
    const mapFavoriteItem = (e: typeof yearEntries[number]): YearReviewFavoriteItem => {
        const r = e.rating != null ? parseFloat(String(e.rating)) : NaN;
        const dt = new Date(e.completedAt || e.watchedAt || e.startedAt || e.createdAt);
        return {
            id: e.id,
            tmdbId: e.tmdbId,
            title: e.title,
            type: e.type,
            mediaType: e.type === 'TV_SHOW' || e.type === 'EPISODE' ? 'tv' : 'movie',
            rating: !isNaN(r) && r > 0 ? parseFloat(r.toFixed(1)) : null,
            posterPath: e.posterPath || null,
            backdropPath: e.backdropPath || null,
            review: e.review ? e.review.trim() : null,
            isRewatch: e.isRewatch,
            watchedAt: !isNaN(dt.getTime()) ? dt.toISOString() : new Date().toISOString(),
            releaseYear: !isNaN(dt.getTime()) ? String(dt.getUTCFullYear()) : null,
            suggestedByUsername: e.suggestor?.username || null,
        };
    };

    const sortedByRating = [...yearEntries].sort((a, b) => {
        const rA = a.rating != null ? parseFloat(String(a.rating)) : 0;
        const rB = b.rating != null ? parseFloat(String(b.rating)) : 0;
        if (rB !== rA) return rB - rA;
        const tA = new Date(a.completedAt || a.watchedAt || a.createdAt).getTime();
        const tB = new Date(b.completedAt || b.watchedAt || b.createdAt).getTime();
        return tB - tA;
    });

    // Deduplicate by tmdbId+mediaType for top lists so rewatches don't repeat the exact same poster twice
    const dedupTop = (list: typeof yearEntries, maxCount: number): YearReviewFavoriteItem[] => {
        const seen = new Set<string>();
        const out: YearReviewFavoriteItem[] = [];
        for (const item of list) {
            const k = `${item.type === 'MOVIE' ? 'movie' : 'tv'}-${item.tmdbId || item.id}`;
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(mapFavoriteItem(item));
            if (out.length >= maxCount) break;
        }
        return out;
    };

    const topRatedOverall = dedupTop(sortedByRating, 6);
    const topMovies = dedupTop(sortedByRating.filter(e => e.type === 'MOVIE'), 5);
    const topShows = dedupTop(sortedByRating.filter(e => e.type === 'TV_SHOW' || e.type === 'EPISODE'), 5);

    return {
        year,
        availableYears,
        user: {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            profilePictureUrl: resolveAvatarUrl(user.profilePictureUrl),
            level: user.level,
            xp: user.xp,
            watchStreak: user.watchStreak,
        },
        summary: {
            totalWatches: yearEntries.length,
            moviesCount,
            tvShowsCount,
            rewatchesCount,
            ratedCount,
            averageRating,
            activeMonths: monthCounts.size,
            topMonth,
        },
        influencers: {
            totalSuggestionsReceived,
            totalSuggestionsWatched,
            mostSuggestedBy,
            bestSuggester,
            topInfluencers,
        },
        genres: {
            favoriteGenres,
            allGenres,
        },
        favorites: {
            topRatedOverall,
            topMovies,
            topShows,
        },
        ...(includeShareToken ? { shareToken: createYearReviewShareToken(user.id, year) } : {}),
    };
}

export async function generateYearReview(
    targetUserId: string,
    requestedYear?: number,
    includeShareToken: boolean = false
): Promise<YearReviewData | null> {
    const currentYear = new Date().getUTCFullYear();
    const year = requestedYear && requestedYear >= 2000 && requestedYear <= currentYear + 1
        ? requestedYear
        : currentYear;

    const cacheKey = `${targetUserId}:${year}:${includeShareToken ? 'owner' : 'public'}`;
    const cached = yearReviewCache.get(cacheKey);
    if (cached) return cached;

    const [userRecord] = await db
        .select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            profilePictureUrl: users.profilePictureUrl,
            level: users.level,
            xp: users.xp,
            watchStreak: users.watchStreak,
        })
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1);

    if (!userRecord) return null;

    const startIso = new Date(Date.UTC(year, 0, 1, 0, 0, 0)).toISOString();
    const endIso = new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0)).toISOString();
    const suggestorAlias = aliasedTable(users, 'suggestor_alias');

    const [rawEntries, rawYears, rawSuggestions, rawWatchlistLists] = await Promise.all([
        db
            .select({
                id: entries.id,
                tmdbId: entries.tmdbId,
                title: entries.title,
                type: entries.type,
                rating: entries.rating,
                review: entries.review,
                tags: entries.tags,
                isRewatch: entries.isRewatch,
                isWatching: entries.isWatching,
                watchedAt: entries.watchedAt,
                completedAt: entries.completedAt,
                startedAt: entries.startedAt,
                createdAt: entries.createdAt,
                posterPath: entries.posterPath,
                backdropPath: entries.backdropPath,
                suggestedByUserId: entries.suggestedByUserId,
                suggestor: {
                    id: suggestorAlias.id,
                    username: suggestorAlias.username,
                    displayName: suggestorAlias.displayName,
                    profilePictureUrl: suggestorAlias.profilePictureUrl,
                },
            })
            .from(entries)
            .leftJoin(suggestorAlias, eq(entries.suggestedByUserId, suggestorAlias.id))
            .where(
                and(
                    eq(entries.userId, targetUserId),
                    sql`COALESCE(${entries.completedAt}, ${entries.watchedAt}, ${entries.startedAt}, ${entries.createdAt}) >= ${startIso}`,
                    sql`COALESCE(${entries.completedAt}, ${entries.watchedAt}, ${entries.startedAt}, ${entries.createdAt}) < ${endIso}`
                )
            )
            .orderBy(desc(sql`COALESCE(${entries.completedAt}, ${entries.watchedAt}, ${entries.startedAt}, ${entries.createdAt})`)),

        db.execute(sql`
            SELECT DISTINCT EXTRACT(YEAR FROM COALESCE(completed_at, watched_at, started_at, created_at))::int AS yr
            FROM entries
            WHERE user_id = ${targetUserId}
            ORDER BY yr DESC
        `),

        db
            .select({
                id: suggestions.id,
                fromUserId: suggestions.fromUserId,
                tmdbId: suggestions.tmdbId,
                mediaType: suggestions.mediaType,
                createdAt: suggestions.createdAt,
                fromUser: {
                    id: users.id,
                    username: users.username,
                    displayName: users.displayName,
                    profilePictureUrl: users.profilePictureUrl,
                },
            })
            .from(suggestions)
            .innerJoin(users, eq(suggestions.fromUserId, users.id))
            .where(
                and(
                    eq(suggestions.toUserId, targetUserId),
                    sql`${suggestions.createdAt} >= ${startIso}`,
                    sql`${suggestions.createdAt} < ${endIso}`
                )
            ),

        db.query.lists.findMany({
            where: eq(lists.userId, targetUserId),
            with: {
                items: {
                    where: isNotNull(listItems.suggestedByUserId),
                    with: {
                        suggestedByUser: {
                            columns: {
                                id: true,
                                username: true,
                                displayName: true,
                                profilePictureUrl: true,
                            },
                        },
                    },
                },
            },
        }).catch(() => []),
    ]);

    const availableYearsSet = new Set<number>([currentYear, year]);
    for (const row of rawYears as any[]) {
        const y = Number(row?.yr);
        if (Number.isInteger(y) && y >= 2000 && y <= currentYear + 1) {
            availableYearsSet.add(y);
        }
    }
    const availableYears = Array.from(availableYearsSet).sort((a, b) => b - a);

    // Filter watchlist items added during this year
    const yearWatchlistItems: Array<{
        tmdbId: number;
        mediaType: string;
        suggestedByUserId: string | null;
        suggestedByUser?: any;
    }> = [];
    for (const lst of rawWatchlistLists || []) {
        for (const item of (lst as any).items || []) {
            const added = item.addedAt ? new Date(item.addedAt) : null;
            if (added && added >= new Date(startIso) && added < new Date(endIso)) {
                yearWatchlistItems.push(item);
            }
        }
    }

    // Resolve TMDb genres & fallback posters in batches
    const metadataMap = await batchResolveEntriesMetadata(rawEntries as any);

    const enrichedEntries = rawEntries.map((e) => {
        const kind = e.type === 'TV_SHOW' || e.type === 'EPISODE' ? 'tv' : 'movie';
        const meta = e.tmdbId > 0 ? metadataMap.get(`${kind}-${e.tmdbId}`) : undefined;

        const combinedGenres = new Set<TopGenre>(meta?.genres || []);
        for (const tagGenre of mapToTopGenres(e.tags)) {
            combinedGenres.add(tagGenre);
        }

        return {
            ...e,
            posterPath: e.posterPath || meta?.posterPath || null,
            backdropPath: e.backdropPath || meta?.backdropPath || null,
            suggestor: e.suggestor?.id ? e.suggestor : null,
            resolvedGenres: Array.from(combinedGenres),
        };
    });

    const result = buildYearReviewFromData({
        year,
        availableYears,
        user: userRecord,
        yearEntries: enrichedEntries,
        yearSuggestions: rawSuggestions,
        yearWatchlistItems,
        includeShareToken,
    });

    yearReviewCache.set(cacheKey, result, 5 * 60 * 1000);
    return result;
}
