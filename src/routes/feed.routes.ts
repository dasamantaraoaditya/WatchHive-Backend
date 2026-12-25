import { Router, Request, Response } from 'express';
import { db } from '../db/index.js';
import { users, entries, follows, blockedUsers, entryWatchBuddies, likes, comments } from '../db/schema.js';
import { eq, desc, sql, inArray, and, or, not, aliasedTable } from 'drizzle-orm';
import { authMiddleware } from '../middleware/auth.middleware.js';
import tmdbService from '../services/tmdb.service.js';
import { formatUserWithAvatar } from '../utils/avatar.util.js';
import { feedSuggestionsCache, feedNewsCache } from '../utils/cache.util.js';
import feedNewsService, { FeedNewsFeedItem } from '../services/feed-news.service.js';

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
};

const GENRE_MAP: Record<string, number> = {
    'action': 28,
    'adventure': 12,
    'animation': 16,
    'anime': 16,
    'comedy': 35,
    'crime': 80,
    'documentary': 99,
    'drama': 18,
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

const router = Router();

// In-memory cache for global trending fallback (1 hour TTL)
let globalTrendingFallbackCache: { data: any[]; expiresAt: number } | null = null;

/**
 * @openapi
 * tags:
 *   name: Feed
 *   description: Activity feed and content discovery
 */

/**
 * @openapi
 * /api/v1/feed/trending:
 *   get:
 *     tags: [Feed]
 *     summary: Get top trending topics and entries
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Trending items
 */
router.get('/trending', authMiddleware, async (_req: Request, res: Response): Promise<void> => {
    try {
        // 1. Fetch recent entries with interaction counts (last 30 days)
        const recentEntries = await db.select({
            id: entries.id,
            tmdbId: entries.tmdbId,
            title: entries.title,
            tags: entries.tags,
            likesCount: sql<number>`(SELECT count(*) FROM likes WHERE likes.entry_id = ${entries.id})`.mapWith(Number),
            commentsCount: sql<number>`(SELECT count(*) FROM comments WHERE comments.entry_id = ${entries.id})`.mapWith(Number),
        })
            .from(entries)
            .where(and(sql`${entries.createdAt} > NOW() - INTERVAL '30 days'`, sql`(${entries.postToFeed} IS NOT FALSE)`));

        // 2. Aggregate in memory
        const buzzMap = new Map<number, { title: string, context: string, buzzes: number, tags: string[] }>();

        for (const entry of recentEntries) {
            const current = buzzMap.get(entry.tmdbId) || {
                title: entry.title,
                context: '',
                buzzes: 0,
                tags: entry.tags || []
            };

            // Buzz Score Formula: (Entries x 5) + (Comments x 3) + (Likes x 2)
            const entryBuzz = 5 + ((entry.commentsCount || 0) * 3) + ((entry.likesCount || 0) * 2);
            
            current.buzzes += entryBuzz;
            
            // Generate context from tags
            if (entry.tags && entry.tags.length > 0 && !current.context) {
                current.context = `Trending in ${entry.tags[0]}`;
                current.tags = entry.tags;
            }

            buzzMap.set(entry.tmdbId, current);
        }

        const trending = Array.from(buzzMap.values()).sort((a, b) => b.buzzes - a.buzzes).map(x => ({
            title: x.title,
            context: x.context || 'Trending Movie',
            buzzes: x.buzzes,
        }));

        // 3. Fallback to TMDB if less than 3
        if (trending.length < 3) {
            try {
                const tmdbTrending = await tmdbService.getTrending('all', 'week');
                const fallbackItems = tmdbTrending.results.slice(0, 5).map((r: any) => ({
                    title: r.title || r.name,
                    context: r.media_type === 'tv' ? 'Trending TV Show' : 'Trending Movie',
                    buzzes: Math.floor(r.popularity * 10), // fake buzz metric based on popularity
                }));
                
                // Add TMDB items that aren't already in our trending list
                for (const fallback of fallbackItems) {
                    if (!trending.some(t => t.title === fallback.title)) {
                        trending.push(fallback);
                    }
                }
            } catch (err) {
                console.error("Failed to fetch TMDB fallback for trending", err);
            }
        }

        res.json({ trending: trending.slice(0, 5) });
    } catch (error) {
        console.error('Trending feed error:', error);
        res.status(500).json({ error: 'Failed to fetch trending topics' });
    }
});

/**
 * @openapi
 * /api/v1/feed:
 *   get:
 *     tags: [Feed]
 *     summary: Get mixed activity feed
 *     description: Returns a personalized mix of followed user entries and system suggestions.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: Mixed feed items
 */

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).user.userId;
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const offset = (page - 1) * limit;

        // Kick off discovery suggestions & news immediately on page 1 so they overlap
        // with the feed SQL queries instead of waiting sequentially after entries resolve.
        const earlySuggestionsTask: Promise<any[]> = page > 1
            ? Promise.resolve(feedSuggestionsCache.get(userId) || [])
            : (() => {
                const cachedSuggestions = feedSuggestionsCache.get(userId);
                if (cachedSuggestions) return Promise.resolve(cachedSuggestions);
                return (async () => {
                    try {
                        const [userRecentEntries, userRecordRows, userLoggedEntries] = await Promise.all([
                            db
                                .select({
                                    id: entries.id,
                                    tmdbId: entries.tmdbId,
                                    title: entries.title,
                                    type: entries.type,
                                })
                                .from(entries)
                                .where(eq(entries.userId, userId))
                                .orderBy(desc(sql`COALESCE(${entries.updatedAt}, ${entries.completedAt}, ${entries.startedAt}, ${entries.createdAt}, ${entries.watchedAt})`))
                                .limit(3),
                            db
                                .select({ preferences: users.preferences })
                                .from(users)
                                .where(eq(users.id, userId))
                                .limit(1),
                            db
                                .select({ tmdbId: entries.tmdbId })
                                .from(entries)
                                .where(eq(entries.userId, userId))
                        ]);

                        const userPrefs = (userRecordRows[0]?.preferences as any) || {};
                        const prefLanguages: string[] = Array.isArray(userPrefs.languages) ? userPrefs.languages : [];
                        const prefGenres: string[] = Array.isArray(userPrefs.genres) ? userPrefs.genres : [];

                        const fetchTasks: Promise<any[]>[] = [];

                        if (userRecentEntries.length > 0) {
                            const primaryEntry = userRecentEntries[0];
                            fetchTasks.push(
                                (primaryEntry.type === 'TV_SHOW'
                                    ? tmdbService.getTVShowRecommendations(primaryEntry.tmdbId)
                                    : tmdbService.getMovieRecommendations(primaryEntry.tmdbId)
                                ).then((recs: any) =>
                                    recs?.results?.map((r: any) => ({
                                        ...r,
                                        reason: `Because you watched ${primaryEntry.title}`
                                    })) || []
                                ).catch(() => [])
                            );

                            if (userRecentEntries.length > 1) {
                                const secondaryEntry = userRecentEntries[1];
                                fetchTasks.push(
                                    (secondaryEntry.type === 'TV_SHOW'
                                        ? tmdbService.getTVShowRecommendations(secondaryEntry.tmdbId)
                                        : tmdbService.getMovieRecommendations(secondaryEntry.tmdbId)
                                    ).then((recs: any) =>
                                        recs?.results?.map((r: any) => ({
                                            ...r,
                                            reason: `Because you watched ${secondaryEntry.title}`
                                        })) || []
                                    ).catch(() => [])
                                );
                            }
                        }

                        for (const lang of prefLanguages.slice(0, 3)) {
                            const cleanLang = String(lang).toLowerCase().trim();
                            const label = LANGUAGE_LABELS[cleanLang] || cleanLang.toUpperCase();
                            fetchTasks.push(
                                tmdbService.discoverMedia({
                                    withOriginalLanguage: cleanLang,
                                    sortBy: 'popularity.desc',
                                    page: 1,
                                }).then((res: any) =>
                                    res?.results?.slice(0, 4).map((r: any) => ({
                                        ...r,
                                        reason: `Trending in ${label}`,
                                    })) || []
                                ).catch(() => [])
                            );
                        }

                        for (const genreName of prefGenres.slice(0, 3)) {
                            const cleanGenre = String(genreName).toLowerCase().trim();
                            const genreId = GENRE_MAP[cleanGenre] || (userPrefs.genreIds && userPrefs.genreIds[0]);
                            if (genreId) {
                                fetchTasks.push(
                                    tmdbService.discoverMedia({
                                        genreId,
                                        sortBy: 'popularity.desc',
                                        page: 1,
                                    }).then((res: any) =>
                                        res?.results?.slice(0, 4).map((r: any) => ({
                                            ...r,
                                            reason: `Top Pick in ${genreName}`,
                                        })) || []
                                    ).catch(() => [])
                                );
                            }
                        }

                        fetchTasks.push(
                            tmdbService.getTrending('all', 'week').then((res: any) =>
                                res?.results?.map((r: any) => ({
                                    ...r,
                                    reason: 'Trending this week'
                                })) || []
                            ).catch(() => [])
                        );

                        const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => setTimeout(() => resolve('TIMEOUT'), 400));
                        const raceResult = await Promise.race([Promise.allSettled(fetchTasks), timeoutPromise]);

                        const userWatchedTmdbSet = new Set(userLoggedEntries.map(e => e.tmdbId));
                        const seenIds = new Set<number>();

                        const processCandidates = (rawCandidates: any[]) => {
                            const results: any[] = [];
                            for (const item of rawCandidates) {
                                if (!item || !item.id) continue;
                                if (userWatchedTmdbSet.has(item.id)) continue;
                                if (seenIds.has(item.id)) continue;
                                seenIds.add(item.id);
                                results.push(item);
                            }
                            return results;
                        };

                        if (raceResult !== 'TIMEOUT') {
                            const rawCandidates: any[] = [];
                            for (const res of raceResult) {
                                if (res.status === 'fulfilled' && Array.isArray(res.value)) {
                                    rawCandidates.push(...res.value);
                                }
                            }
                            const built = processCandidates(rawCandidates);
                            feedSuggestionsCache.set(userId, built, 15 * 60 * 1000);
                            return built;
                        } else {
                            let fastFallback: any[];
                            if (globalTrendingFallbackCache && globalTrendingFallbackCache.expiresAt > Date.now()) {
                                fastFallback = globalTrendingFallbackCache.data;
                            } else {
                                const fallback = await tmdbService.getTrending('all', 'week').catch(() => null);
                                const fallbackItems = (fallback?.results || []).map((r: any) => ({ ...r, reason: "Trending Now" }));
                                fastFallback = processCandidates(fallbackItems);
                                globalTrendingFallbackCache = { data: fastFallback, expiresAt: Date.now() + 60 * 60 * 1000 };
                            }

                            Promise.allSettled(fetchTasks).then((tasks) => {
                                const bgCandidates: any[] = [];
                                for (const res of tasks) {
                                    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
                                        bgCandidates.push(...res.value);
                                    }
                                }
                                const bgSuggestions = processCandidates(bgCandidates);
                                if (bgSuggestions.length > 0) {
                                    feedSuggestionsCache.set(userId, bgSuggestions, 15 * 60 * 1000);
                                }
                            }).catch(() => {});

                            return fastFallback;
                        }
                    } catch (err) {
                        console.error('Failed to fetch advanced suggestions', err);
                        return globalTrendingFallbackCache?.data || [];
                    }
                })();
            })();

        const earlyNewsTask: Promise<FeedNewsFeedItem[]> = page > 1
            ? Promise.resolve((feedNewsCache.get(userId) as FeedNewsFeedItem[]) || [])
            : (feedNewsCache.get(userId)
                ? Promise.resolve(feedNewsCache.get(userId) as FeedNewsFeedItem[])
                : feedNewsService.getPersonalizedNews(userId).catch(() => []));

        // 1. Get followed user IDs and blocks concurrently
        const [followList, blocks] = await Promise.all([
            db
                .select({ followingId: follows.followingId })
                .from(follows)
                .where(eq(follows.followerId, userId)),
            db
                .select({
                    blockerId: blockedUsers.blockerId,
                    blockedId: blockedUsers.blockedId,
                })
                .from(blockedUsers)
                .where(
                    or(
                        eq(blockedUsers.blockerId, userId),
                        eq(blockedUsers.blockedId, userId)
                    )
                )
        ]);

        const followedIds = followList.map(f => f.followingId);

        const blockedUserIds = new Set(
            blocks.flatMap(b => [b.blockerId, b.blockedId]).filter(id => id !== userId)
        );

        // Filter followed IDs to exclude blocked users
        const activeFollowedIds = followedIds.filter(id => !blockedUserIds.has(id));

        // Include self in the feed
        const relevantUserIds = [...activeFollowedIds, userId];

        const suggestor = aliasedTable(users, 'suggestor');

        // 2. Fetch Entries (Followed + Self)
        const rawEntries = await db.select({
            id: entries.id,
            userId: entries.userId,
            suggestedByUserId: entries.suggestedByUserId,
            tmdbId: entries.tmdbId,
            title: entries.title,
            type: entries.type,
            watchedAt: entries.watchedAt,
            rating: entries.rating,
            review: entries.review,
            tags: entries.tags,
            isRewatch: entries.isRewatch,
            isWatching: entries.isWatching,
            startedAt: entries.startedAt,
            completedAt: entries.completedAt,
            watchLocation: entries.watchLocation,
            loggedAt: entries.loggedAt,
            createdAt: entries.createdAt,
            updatedAt: entries.updatedAt,
            posterPath: entries.posterPath,
            backdropPath: entries.backdropPath,
            postToFeed: entries.postToFeed,
            user: {
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
                isPrivate: users.isPrivate,
                privacyLevel: users.privacyLevel
            },
            suggestedByUser: {
                id: suggestor.id,
                username: suggestor.username,
                displayName: suggestor.displayName,
                profilePictureUrl: suggestor.profilePictureUrl
            },
            isImported: entries.isImported,
        })
            .from(entries)
            .innerJoin(users, eq(entries.userId, users.id))
            .leftJoin(suggestor, eq(entries.suggestedByUserId, suggestor.id))
            .where(
                and(
                    inArray(entries.userId, relevantUserIds),
                    or(
                        eq(entries.userId, userId),
                        not(eq(users.privacyLevel, 'PRIVATE'))
                    ),
                    // Exclude imported entries and watch history from the community feed
                    sql`(${entries.isImported} IS NOT TRUE)`,
                    sql`(NOT ('imported' = ANY(COALESCE(${entries.tags}, ARRAY[]::text[]))))`,
                    sql`(${entries.postToFeed} IS NOT FALSE)`
                )
            )
            .orderBy(
                desc(
                    sql`COALESCE(${entries.loggedAt}, ${entries.createdAt})`
                )
            )
            .limit(limit)
            .offset(offset);

        // Deduplicate rawEntries by (userId + tmdbId): if a user started watching a title and completed it, keep only the completed/reviewed entry
        const deduplicatedRawEntries = (rawEntries as any[]).filter((e: any, _idx: number, arr: any[]) => {
            if (!e.tmdbId) return true;
            const sameUserTmdbEntries = arr.filter(item => item.tmdbId === e.tmdbId && item.userId === e.userId);
            if (sameUserTmdbEntries.length > 1) {
                const hasCompletedVersion = sameUserTmdbEntries.some(item => item.id !== e.id && (item.rating != null || (item.review && item.review.trim().length > 0) || (!item.isWatching && item.completedAt)));
                if (e.isWatching || (e.rating == null && (!e.review || e.review.trim().length === 0) && hasCompletedVersion)) {
                    return false;
                }
            }
            return true;
        });

        // Sort chronologically by loggedAt timestamp (reflects initial log or completion from currently-watching).
        // Editing/updating an existing entry does NOT bump it to the top.
        const nowMs = Date.now();
        const getEffectiveActivityTime = (item: any): number => {
            const loggedMs = item.loggedAt ? new Date(item.loggedAt).getTime() : 0;
            if (loggedMs > 0 && !isNaN(loggedMs)) {
                return loggedMs > nowMs ? nowMs : loggedMs;
            }
            const createdMs = item.createdAt ? new Date(item.createdAt).getTime() : (item.watchedAt ? new Date(item.watchedAt).getTime() : nowMs);
            const completedMs = item.completedAt ? new Date(item.completedAt).getTime() : 0;

            const isCompletedWatchingUpdate = !item.isWatching &&
                completedMs > 0 &&
                (item.startedAt || (createdMs > 0 && completedMs - createdMs > 2000));

            const raw = isCompletedWatchingUpdate ? completedMs : createdMs;
            if (isNaN(raw)) return nowMs;
            return raw > nowMs ? nowMs : raw;
        };

        const sortedEntries = (deduplicatedRawEntries as any[]).sort((a, b) => {
            return getEffectiveActivityTime(b) - getEffectiveActivityTime(a);
        });

        // 3. Collect overlapped discovery + news results & batch social metadata concurrently
        const candidateTmdbIds = Array.from(new Set(
            sortedEntries.map((e: any) => e.tmdbId)
        )).filter((id): id is number => typeof id === 'number' && id > 0);

        const feedEntryIds = (sortedEntries as any[]).map(e => e.id).filter((id): id is string => typeof id === 'string');

        const watchedTmdbSet = new Set<string>();
        const feedBuddiesMap: Record<string, Array<{ id: string; username: string; displayName: string | null; profilePictureUrl: string | null }>> = {};
        const likesCountMap = new Map<string, number>();
        const commentsCountMap = new Map<string, number>();
        const userLikedSet = new Set<string>();
        const userCommentedSet = new Set<string>();

        const [
            suggestions,
            newsItems,
            matchedWatchedRows,
            buddiesRows,
            likeAggRows,
            commentAggRows,
        ] = await Promise.all([
            earlySuggestionsTask,
            earlyNewsTask,
            candidateTmdbIds.length > 0
                ? db
                    .select({ tmdbId: entries.tmdbId, type: entries.type })
                    .from(entries)
                    .where(and(eq(entries.userId, userId), inArray(entries.tmdbId, candidateTmdbIds)))
                : Promise.resolve([]),
            feedEntryIds.length > 0
                ? db.select({
                    entryId: entryWatchBuddies.entryId,
                    user: {
                        id: users.id,
                        username: users.username,
                        displayName: users.displayName,
                        profilePictureUrl: users.profilePictureUrl,
                    }
                })
                .from(entryWatchBuddies)
                .innerJoin(users, eq(entryWatchBuddies.userId, users.id))
                .where(inArray(entryWatchBuddies.entryId, feedEntryIds))
                .catch((err) => {
                    console.warn('[Feed] Non-blocking watch buddies query warning:', err);
                    return [] as any[];
                })
                : Promise.resolve([]),
            feedEntryIds.length > 0
                ? db
                    .select({
                        entryId: likes.entryId,
                        count: sql<number>`count(*)`.mapWith(Number),
                        isLiked: sql<boolean>`bool_or(${likes.userId} = ${userId})`,
                    })
                    .from(likes)
                    .where(inArray(likes.entryId, feedEntryIds))
                    .groupBy(likes.entryId)
                    .catch(() => [] as any[])
                : Promise.resolve([]),
            feedEntryIds.length > 0
                ? db
                    .select({
                        entryId: comments.entryId,
                        count: sql<number>`count(*)`.mapWith(Number),
                        isCommented: sql<boolean>`bool_or(${comments.userId} = ${userId})`,
                    })
                    .from(comments)
                    .where(inArray(comments.entryId, feedEntryIds))
                    .groupBy(comments.entryId)
                    .catch(() => [] as any[])
                : Promise.resolve([]),
        ]);

        for (const e of matchedWatchedRows as any[]) {
            if (e?.tmdbId) watchedTmdbSet.add(`${e.type}-${e.tmdbId}`);
        }
        for (const b of buddiesRows as any[]) {
            if (!b?.entryId || !b?.user) continue;
            if (!feedBuddiesMap[b.entryId]) feedBuddiesMap[b.entryId] = [];
            const formatted = formatUserWithAvatar(b.user);
            if (formatted) feedBuddiesMap[b.entryId].push(formatted);
        }
        for (const l of likeAggRows as any[]) {
            if (!l?.entryId) continue;
            likesCountMap.set(l.entryId, Number(l.count) || 0);
            if (l.isLiked) userLikedSet.add(l.entryId);
        }
        for (const c of commentAggRows as any[]) {
            if (!c?.entryId) continue;
            commentsCountMap.set(c.entryId, Number(c.count) || 0);
            if (c.isCommented) userCommentedSet.add(c.entryId);
        }

        // 4. Mix Content Strategy
        const TARGET_PAGE_FEED_SIZE = 12;
        const feedItems: any[] = [];

        const mappedEntries = (sortedEntries as any[]).map(entry => {
            // Guard: sanitize any future timestamps that might have been saved in the past
            const now = new Date();
            const nowTime = now.getTime();
            const sanitizedEntry = { ...entry };

            if (sanitizedEntry.startedAt && new Date(sanitizedEntry.startedAt).getTime() > nowTime) {
                sanitizedEntry.startedAt = sanitizedEntry.createdAt && new Date(sanitizedEntry.createdAt).getTime() <= nowTime ? sanitizedEntry.createdAt : now;
            }
            if (sanitizedEntry.completedAt && new Date(sanitizedEntry.completedAt).getTime() > nowTime) {
                sanitizedEntry.completedAt = sanitizedEntry.createdAt && new Date(sanitizedEntry.createdAt).getTime() <= nowTime ? sanitizedEntry.createdAt : now;
            }
            if (sanitizedEntry.watchedAt && new Date(sanitizedEntry.watchedAt).getTime() > nowTime) {
                sanitizedEntry.watchedAt = sanitizedEntry.createdAt && new Date(sanitizedEntry.createdAt).getTime() <= nowTime ? sanitizedEntry.createdAt : now;
            }
            if (sanitizedEntry.updatedAt && new Date(sanitizedEntry.updatedAt).getTime() > nowTime) {
                sanitizedEntry.updatedAt = sanitizedEntry.createdAt && new Date(sanitizedEntry.createdAt).getTime() <= nowTime ? sanitizedEntry.createdAt : now;
            }
            if (sanitizedEntry.loggedAt && new Date(sanitizedEntry.loggedAt).getTime() > nowTime) {
                sanitizedEntry.loggedAt = sanitizedEntry.createdAt && new Date(sanitizedEntry.createdAt).getTime() <= nowTime ? sanitizedEntry.createdAt : now;
            }

            const isCompletedWatchingUpdate = !sanitizedEntry.isWatching &&
                sanitizedEntry.completedAt &&
                (sanitizedEntry.startedAt || (sanitizedEntry.createdAt && new Date(sanitizedEntry.completedAt).getTime() - new Date(sanitizedEntry.createdAt).getTime() > 2000));

            const rawTimestamp = sanitizedEntry.loggedAt || (isCompletedWatchingUpdate
                ? sanitizedEntry.completedAt
                : (sanitizedEntry.createdAt || sanitizedEntry.watchedAt));
            const parsedTs = rawTimestamp ? new Date(rawTimestamp) : now;
            const safeTimestamp = !isNaN(parsedTs.getTime()) && parsedTs.getTime() > nowTime ? now : parsedTs;

            return {
                type: 'ENTRY',
                id: sanitizedEntry.id,
                timestamp: safeTimestamp,
                data: {
                    ...sanitizedEntry,
                    rating: sanitizedEntry.rating ? parseFloat(sanitizedEntry.rating) : null,
                    user: sanitizedEntry.user ? formatUserWithAvatar(sanitizedEntry.user) : sanitizedEntry.user,
                    suggestedByUser: sanitizedEntry.suggestedByUser && sanitizedEntry.suggestedByUser.id ? formatUserWithAvatar(sanitizedEntry.suggestedByUser) : null,
                    watchBuddies: feedBuddiesMap[sanitizedEntry.id] || [],
                    _count: {
                        likes: likesCountMap.get(sanitizedEntry.id) ?? Number(sanitizedEntry.likesCount ?? 0),
                        comments: commentsCountMap.get(sanitizedEntry.id) ?? Number(sanitizedEntry.commentsCount ?? 0),
                    },
                    isLiked: userLikedSet.has(sanitizedEntry.id) || Boolean(sanitizedEntry.isLiked),
                    isCommented: userCommentedSet.has(sanitizedEntry.id) || Boolean(sanitizedEntry.isCommented),
                    isWatched: watchedTmdbSet.has(`${sanitizedEntry.type}-${sanitizedEntry.tmdbId}`)
                }
            };
        });

        if (mappedEntries.length === 0 && page === 1) {
            // New user with 0 entries & 0 follows: Balanced discovery mix (never flood)
            const MAX_EMPTY_NEWS = 4;
            const MAX_EMPTY_SUGGESTIONS = 6;
            const seenTmdbIds = new Set<number>();
            let nIdx = 0;
            let sIdx = 0;
            let addedNews = 0;
            let addedSuggs = 0;

            while (feedItems.length < TARGET_PAGE_FEED_SIZE && (
                (addedNews < MAX_EMPTY_NEWS && nIdx < newsItems.length) ||
                (addedSuggs < MAX_EMPTY_SUGGESTIONS && sIdx < suggestions.length)
            )) {
                // Lead with personalized/trending suggestions, interleave news cleanly
                if (addedSuggs < MAX_EMPTY_SUGGESTIONS && sIdx < suggestions.length) {
                    const item = suggestions[sIdx++];
                    if (item && !seenTmdbIds.has(item.id)) {
                        seenTmdbIds.add(item.id);
                        feedItems.push({
                            type: 'SUGGESTION',
                            id: `suggestion-${item.id}-${page}-${sIdx}`,
                            timestamp: new Date(),
                            data: {
                                ...item,
                                isWatched: false
                            },
                            reason: item.reason || "Trending on WatchHive"
                        });
                        addedSuggs++;
                    }
                }

                if (feedItems.length >= TARGET_PAGE_FEED_SIZE) break;

                if (addedNews < MAX_EMPTY_NEWS && nIdx < newsItems.length) {
                    const news = newsItems[nIdx++];
                    if (news && !seenTmdbIds.has(news.data.tmdbId)) {
                        seenTmdbIds.add(news.data.tmdbId);
                        feedItems.push({
                            ...news,
                            id: `${news.id}-p${page}-${nIdx}`,
                        });
                        addedNews++;
                    }
                }
            }
        } else {
            // User has activity posts: prioritize friends' & personal activity posts at the top,
            // and conservatively interleave alternating NEWS & SUGGESTION cards (max 2 each per page).
            const MAX_NEWS_PER_PAGE = 2;
            const MAX_SUGGESTIONS_PER_PAGE = 2;
            const seenEditorialTmdbIds = new Set<number>();
            let addedNews = 0;
            let addedSuggs = 0;
            let newsCursor = newsItems.length > 0 ? ((page - 1) * MAX_NEWS_PER_PAGE) % newsItems.length : 0;
            let suggCursor = suggestions.length > 0 ? ((page - 1) * MAX_SUGGESTIONS_PER_PAGE) % suggestions.length : 0;
            let newsAttempts = 0;
            let suggAttempts = 0;

            const takeNextNews = (anchorTimestamp?: Date): FeedNewsFeedItem | null => {
                if (addedNews >= MAX_NEWS_PER_PAGE || newsItems.length === 0) return null;
                while (newsAttempts < newsItems.length) {
                    const candidate = newsItems[newsCursor % newsItems.length];
                    newsCursor++;
                    newsAttempts++;
                    if (candidate && !seenEditorialTmdbIds.has(candidate.data.tmdbId)) {
                        seenEditorialTmdbIds.add(candidate.data.tmdbId);
                        addedNews++;
                        return {
                            ...candidate,
                            id: `${candidate.id}-p${page}`,
                            timestamp: anchorTimestamp || candidate.timestamp || new Date(),
                        };
                    }
                }
                return null;
            };

            const takeNextSuggestion = (anchorTimestamp?: Date): any | null => {
                if (addedSuggs >= MAX_SUGGESTIONS_PER_PAGE || suggestions.length === 0) return null;
                while (suggAttempts < suggestions.length) {
                    const sugg = suggestions[suggCursor % suggestions.length];
                    suggCursor++;
                    suggAttempts++;
                    if (sugg && !seenEditorialTmdbIds.has(sugg.id)) {
                        seenEditorialTmdbIds.add(sugg.id);
                        addedSuggs++;
                        return {
                            type: 'SUGGESTION',
                            id: `suggestion-${sugg.id}-p${page}-${suggAttempts}`,
                            timestamp: anchorTimestamp || new Date(),
                            data: {
                                ...sugg,
                                isWatched: false
                            },
                            reason: sugg.reason || "Trending Now"
                        };
                    }
                }
                return null;
            };

            const interleaveInterval = mappedEntries.length <= 3 ? 2 : 3;
            let preferNewsNext = true;

            for (let i = 0; i < mappedEntries.length; i++) {
                feedItems.push(mappedEntries[i]);

                if ((i + 1) % interleaveInterval === 0) {
                    const anchorTs = mappedEntries[i].timestamp || new Date();
                    const picked: any = preferNewsNext
                        ? (takeNextNews(anchorTs) || takeNextSuggestion(anchorTs))
                        : (takeNextSuggestion(anchorTs) || takeNextNews(anchorTs));

                    if (picked) {
                        feedItems.push(picked);
                        preferNewsNext = picked.type !== 'NEWS';
                    }
                }
            }

            // On page 1, if user only has 1-3 entries, append up to the remaining conservative cap
            // (max 2 news + 2 suggestions total, alternating) without flooding the feed.
            if (page === 1 && mappedEntries.length <= 3) {
                while (addedNews < MAX_NEWS_PER_PAGE || addedSuggs < MAX_SUGGESTIONS_PER_PAGE) {
                    const picked: any = preferNewsNext
                        ? (takeNextNews() || takeNextSuggestion())
                        : (takeNextSuggestion() || takeNextNews());
                    if (!picked) break;
                    feedItems.push(picked);
                    preferNewsNext = picked.type !== 'NEWS';
                }
            }
        }

        res.json({
            items: feedItems,
            nextPage: rawEntries.length === limit ? page + 1 : null,
            hasMore: rawEntries.length === limit
        });

    } catch (error) {
        console.error('Feed error:', error);
        res.status(500).json({ error: 'Failed to fetch feed' });
    }
});

export default router;
