import { db } from '../db/index.js';
import { users, follows, followRequests, entries, blockedUsers } from '../db/schema.js';
import { eq, and, or, inArray, notInArray, desc, sql } from 'drizzle-orm';
import { resolveAvatarUrl } from '../utils/avatar.util.js';

export interface SuggestedUserResult {
    id: string;
    username: string;
    displayName: string | null;
    profilePictureUrl: string | null;
    bio: string | null;
    isPrivate: boolean;
    privacyLevel: string;
    isFollowing: boolean;
    isRequested: boolean;
    suggestionReason: string;
    mutualFriendsCount: number;
}

interface CandidateScoring {
    userId: string;
    score: number;
    reason: string;
    mutualCount: number;
}

export interface GetSuggestedUsersOptions {
    limit?: number;
    refresh?: boolean;
    excludeIds?: string[];
}

export interface RankCandidatesOptions {
    limit: number;
    refresh: boolean;
    excludeIds?: Set<string>;
    randomFn?: () => number;
}

/**
 * Rank and select friend candidates, prioritizing unseen users when excludeIds are supplied
 * and applying controlled score jitter when refreshing so lists rotate cleanly.
 */
export function rankAndSelectCandidates(
    candidates: CandidateScoring[],
    options: RankCandidatesOptions
): CandidateScoring[] {
    const { limit, refresh, excludeIds, randomFn = Math.random } = options;
    const seenSet = excludeIds ?? new Set<string>();

    const scoreCandidate = (c: CandidateScoring) =>
        refresh ? c.score + randomFn() * 35 : c.score;

    const unseen: Array<{ candidate: CandidateScoring; rankScore: number }> = [];
    const seenFallback: Array<{ candidate: CandidateScoring; rankScore: number }> = [];

    for (const candidate of candidates) {
        const entry = { candidate, rankScore: scoreCandidate(candidate) };
        if (seenSet.has(candidate.userId)) {
            seenFallback.push(entry);
        } else {
            unseen.push(entry);
        }
    }

    unseen.sort((a, b) => b.rankScore - a.rankScore);
    seenFallback.sort((a, b) => b.rankScore - a.rankScore);

    return [...unseen, ...seenFallback]
        .slice(0, limit)
        .map((entry) => entry.candidate);
}

// In-memory cache for suggested users (60-second TTL)
const suggestedUsersCache = new Map<string, { data: SuggestedUserResult[]; expiresAt: number }>();

export const friendRecommendationService = {
    /**
     * Clear cached suggestions for a user (call on follow/unfollow/request/block)
     */
    invalidateCache(userId?: string) {
        if (userId) {
            for (const key of suggestedUsersCache.keys()) {
                if (key === userId || key.startsWith(`${userId}:`)) {
                    suggestedUsersCache.delete(key);
                }
            }
        } else {
            suggestedUsersCache.clear();
        }
    },

    /**
     * Get smart, relevant friend suggestions:
     * 1. Inbound followers (users who follow you)
     * 2. Friends of friends (2nd-degree connections with mutual friend counts)
     * 3. Shared movie/watch taste (users who logged the same movies/shows)
     * 4. Cold-start fallback for new users (top active cinephiles, shared genre preferences)
     */
    async getSuggestedUsers(
        currentId: string,
        limitOrOptions: number | GetSuggestedUsersOptions = 20
    ): Promise<SuggestedUserResult[]> {
        const opts: GetSuggestedUsersOptions =
            typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
        const limit = opts.limit ?? 20;
        const refresh = Boolean(opts.refresh);
        const excludeClientIds = Array.from(
            new Set((opts.excludeIds ?? []).map((id) => id.trim()).filter(Boolean))
        ).slice(0, 200);
        const excludeClientSet = new Set<string>(excludeClientIds);

        const cacheKey = `${currentId}:${limit}`;
        if (!refresh && excludeClientSet.size === 0) {
            const cached = suggestedUsersCache.get(cacheKey);
            if (cached && cached.expiresAt > Date.now()) {
                return cached.data;
            }
        }

        // Step 1: Collect exclusions, inbound followers, user recent entries, and user preferences in parallel
        const [
            followedRows,
            pendingRows,
            blockedRows,
            inboundFollowers,
            userEntries,
            currentUserRows
        ] = await Promise.all([
            db.select({ followingId: follows.followingId })
                .from(follows)
                .where(eq(follows.followerId, currentId)),
            db.select({ recipientId: followRequests.recipientId })
                .from(followRequests)
                .where(and(eq(followRequests.senderId, currentId), eq(followRequests.status, 'pending'))),
            db.select({ blockerId: blockedUsers.blockerId, blockedId: blockedUsers.blockedId })
                .from(blockedUsers)
                .where(or(eq(blockedUsers.blockerId, currentId), eq(blockedUsers.blockedId, currentId))),
            db.select({ followerId: follows.followerId })
                .from(follows)
                .where(eq(follows.followingId, currentId)),
            db.select({ tmdbId: entries.tmdbId })
                .from(entries)
                .where(eq(entries.userId, currentId))
                .limit(100),
            db.select({ preferences: users.preferences })
                .from(users)
                .where(eq(users.id, currentId))
                .limit(1)
        ]);

        const followedIds = new Set(followedRows.map((r) => r.followingId));
        const pendingIds = new Set(pendingRows.map((r) => r.recipientId));
        const blockedIds = new Set(blockedRows.flatMap((r) => [r.blockerId, r.blockedId]));

        const excludeSet = new Set<string>([
            currentId,
            ...followedIds,
            ...pendingIds,
            ...blockedIds,
        ]);

        const candidateMap = new Map<string, CandidateScoring>();

        // Step 2: Inbound Followers (People who already follow the current user)
        for (const { followerId } of inboundFollowers) {
            if (!excludeSet.has(followerId)) {
                candidateMap.set(followerId, {
                    userId: followerId,
                    score: 100,
                    reason: 'Follows you',
                    mutualCount: 0,
                });
            }
        }

        const followedIdsArray = Array.from(followedIds);
        const userTmdbIds = Array.from(new Set(userEntries.map((e) => e.tmdbId)));
        const excludeArray = Array.from(excludeSet);

        // Step 3 & Step 4: Run Friends of Friends and Shared Taste queries concurrently
        const [friendsOfFriends, sharedEntries] = await Promise.all([
            followedIdsArray.length > 0
                ? db
                    .select({
                        candidateId: follows.followingId,
                        friendId: follows.followerId,
                    })
                    .from(follows)
                    .where(inArray(follows.followerId, followedIdsArray))
                : Promise.resolve([]),
            userTmdbIds.length > 0
                ? db
                    .select({
                        candidateId: entries.userId,
                        sharedCount: sql<number>`count(distinct ${entries.tmdbId})`,
                    })
                    .from(entries)
                    .where(
                        excludeArray.length > 0
                            ? and(
                                  inArray(entries.tmdbId, userTmdbIds),
                                  notInArray(entries.userId, excludeArray)
                              )
                            : inArray(entries.tmdbId, userTmdbIds)
                    )
                    .groupBy(entries.userId)
                    .having(sql`count(distinct ${entries.tmdbId}) >= 2`)
                    .orderBy(desc(sql`count(distinct ${entries.tmdbId})`))
                    .limit(30)
                : Promise.resolve([])
        ]);

        // Process Friends of Friends
        if (friendsOfFriends.length > 0) {
            const mutualsMap = new Map<string, string[]>();
            for (const row of friendsOfFriends) {
                if (excludeSet.has(row.candidateId)) continue;
                if (!mutualsMap.has(row.candidateId)) {
                    mutualsMap.set(row.candidateId, []);
                }
                mutualsMap.get(row.candidateId)!.push(row.friendId);
            }

            for (const [candidateId, mutuals] of mutualsMap.entries()) {
                const mCount = mutuals.length;
                const fofScore = 80 + mCount * 15;
                const fofReason = mCount === 1 ? '1 mutual friend' : `${mCount} mutual friends`;

                const existing = candidateMap.get(candidateId);
                if (existing) {
                    existing.score += fofScore;
                    existing.mutualCount = mCount;
                    existing.reason = `${fofReason} • Follows you`;
                } else {
                    candidateMap.set(candidateId, {
                        userId: candidateId,
                        score: fofScore,
                        reason: fofReason,
                        mutualCount: mCount,
                    });
                }
            }
        }

        // Process Shared Movie / Watch Taste
        for (const row of sharedEntries) {
            const countVal = Number(row.sharedCount) || 0;
            const tasteScore = 40 + countVal * 5;
            const existing = candidateMap.get(row.candidateId);
            if (existing) {
                existing.score += tasteScore;
            } else {
                candidateMap.set(row.candidateId, {
                    userId: row.candidateId,
                    score: tasteScore,
                    reason: countVal >= 3 ? `${countVal} shared movies` : 'Shared movie taste',
                    mutualCount: 0,
                });
            }
        }

        // Step 5: Cold-Start / New User Fallback & Pool Expansion (Community Cinephiles & Genre Matches)
        const unseenCandidateCount = Array.from(candidateMap.keys()).filter(
            (id) => !excludeClientSet.has(id)
        ).length;
        const poolTarget =
            refresh || excludeClientSet.size > 0
                ? Math.max(limit * 3, 50)
                : limit;

        if (unseenCandidateCount < limit || candidateMap.size < poolTarget) {
            const currentUser = currentUserRows[0];
            const userPrefs = currentUser?.preferences as any;
            const userGenreIds: number[] = Array.isArray(userPrefs?.genreIds) ? userPrefs.genreIds : [];

            const addCommunityCandidates = (communityUsers: Array<{ id: string; xp: number | null; level: number | null; preferences: unknown }>) => {
                for (const u of communityUsers) {
                    if (candidateMap.has(u.id)) continue;

                    const candidatePrefs = u.preferences as any;
                    const candidateGenreIds: number[] = Array.isArray(candidatePrefs?.genreIds) ? candidatePrefs.genreIds : [];
                    const hasGenreOverlap =
                        userGenreIds.length > 0 &&
                        candidateGenreIds.some((gId) => userGenreIds.includes(gId));

                    let reason = 'Popular Cinephile';
                    let score = 10;

                    if (hasGenreOverlap) {
                        reason = 'Shared genre taste';
                        score = 25;
                    } else if ((u.xp || 0) > 100) {
                        reason = 'Top Reviewer';
                        score = 18;
                    } else if ((u.xp || 0) > 20) {
                        reason = 'Active Cinephile';
                        score = 15;
                    }

                    candidateMap.set(u.id, {
                        userId: u.id,
                        score,
                        reason,
                        mutualCount: 0,
                    });
                }
            };

            const combinedExclude = Array.from(new Set([...excludeArray, ...excludeClientIds]));
            const communityUsers = await db
                .select({
                    id: users.id,
                    xp: users.xp,
                    level: users.level,
                    preferences: users.preferences,
                })
                .from(users)
                .where(combinedExclude.length > 0 ? notInArray(users.id, combinedExclude) : undefined)
                .orderBy(desc(users.xp))
                .limit(Math.min(poolTarget * 2, 120));

            addCommunityCandidates(communityUsers);

            // If platform has fewer unseen candidates than `limit`, backfill from remaining eligible users so refresh cycles cleanly
            if (candidateMap.size < limit && excludeClientIds.length > 0) {
                const fallbackUsers = await db
                    .select({
                        id: users.id,
                        xp: users.xp,
                        level: users.level,
                        preferences: users.preferences,
                    })
                    .from(users)
                    .where(excludeArray.length > 0 ? notInArray(users.id, excludeArray) : undefined)
                    .orderBy(desc(users.xp))
                    .limit(Math.min(poolTarget, 100));

                addCommunityCandidates(fallbackUsers);
            }
        }

        // Step 6: Rank candidates (prioritizing unseen users and applying refresh jitter) and fetch full profile information
        const sortedCandidates = rankAndSelectCandidates(Array.from(candidateMap.values()), {
            limit,
            refresh,
            excludeIds: excludeClientSet,
        });

        if (sortedCandidates.length === 0) {
            return [];
        }

        const candidateIds = sortedCandidates.map((c) => c.userId);
        const userRows = await db
            .select({
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
                bio: users.bio,
                isPrivate: users.isPrivate,
                privacyLevel: users.privacyLevel,
            })
            .from(users)
            .where(inArray(users.id, candidateIds));

        const userRowMap = new Map(userRows.map((u) => [u.id, u]));

        const results: SuggestedUserResult[] = [];
        for (const candidate of sortedCandidates) {
            const user = userRowMap.get(candidate.userId);
            if (!user) continue;

            results.push({
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                profilePictureUrl: resolveAvatarUrl(user.profilePictureUrl),
                bio: user.bio,
                isPrivate: Boolean(user.isPrivate),
                privacyLevel: user.privacyLevel || 'PUBLIC',
                isFollowing: false,
                isRequested: false,
                suggestionReason: candidate.reason,
                mutualFriendsCount: candidate.mutualCount,
            });
        }

        // Cache default (non-refresh, non-excluded) results for 60 seconds
        if (!refresh && excludeClientSet.size === 0) {
            suggestedUsersCache.set(cacheKey, { data: results, expiresAt: Date.now() + 60 * 1000 });
        }

        return results;
    },
};
