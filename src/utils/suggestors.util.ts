export interface SuggestorEntryInput {
    tmdbId: number;
    isWatching: boolean;
    suggestedByUserId: string | null;
}

export interface SuggestorWatchlistInput {
    tmdbId: number;
    suggestedByUserId: string | null;
}

export interface SuggestorReceivedInput {
    fromUserId: string;
    tmdbId: number;
}

export interface SuggestorFollowInput {
    followerId: string;
    followingId: string;
}

export interface SuggestorUserRecord {
    id: string;
    username: string;
    displayName: string | null;
    profilePictureUrl: string | null;
}

export interface SuggestorOutputItem {
    user: SuggestorUserRecord;
    isFollowing: boolean;
    isFriend: boolean;
    counts: {
        watching: number;
        history: number;
        watchlist: number;
        suggestions: number;
        total: number;
    };
}

/**
 * Computes smart "Suggested By" filter options by unioning:
 *  1) Users who have suggested content across Entries, Watchlist, or Suggestions
 *     (including users who later unfriended/unfollowed so historical filters still work).
 *  2) All users currently followed by or friends with the signed-in user.
 */
export function buildSuggestorsAggregate(params: {
    userId: string;
    userEntries: SuggestorEntryInput[];
    userWatchlistItems: SuggestorWatchlistInput[];
    receivedSuggestions: SuggestorReceivedInput[];
    followRelations: SuggestorFollowInput[];
}) {
    const { userId, userEntries, userWatchlistItems, receivedSuggestions, followRelations } = params;

    const watchingTmdbs = new Set<number>();
    const historyTmdbs = new Set<number>();
    const watchlistTmdbs = new Set<number>();

    const explicitWatchingByTmdb = new Map<number, string>();
    const explicitHistoryByTmdb = new Map<number, string>();
    const explicitWatchlistByTmdb = new Map<number, string>();

    type SuggestorBuckets = {
        watching: Set<number>;
        history: Set<number>;
        watchlist: Set<number>;
        suggestions: Set<number>;
    };

    const bySuggestor = new Map<string, SuggestorBuckets>();
    const ensureBuckets = (suggestorId: string): SuggestorBuckets => {
        let b = bySuggestor.get(suggestorId);
        if (!b) {
            b = {
                watching: new Set<number>(),
                history: new Set<number>(),
                watchlist: new Set<number>(),
                suggestions: new Set<number>(),
            };
            bySuggestor.set(suggestorId, b);
        }
        return b;
    };

    for (const e of userEntries) {
        if (e.isWatching) watchingTmdbs.add(e.tmdbId);
        else historyTmdbs.add(e.tmdbId);

        if (e.suggestedByUserId && e.suggestedByUserId !== userId) {
            const buckets = ensureBuckets(e.suggestedByUserId);
            if (e.isWatching) {
                buckets.watching.add(e.tmdbId);
                if (!explicitWatchingByTmdb.has(e.tmdbId)) {
                    explicitWatchingByTmdb.set(e.tmdbId, e.suggestedByUserId);
                }
            } else {
                buckets.history.add(e.tmdbId);
                if (!explicitHistoryByTmdb.has(e.tmdbId)) {
                    explicitHistoryByTmdb.set(e.tmdbId, e.suggestedByUserId);
                }
            }
        }
    }

    for (const item of userWatchlistItems) {
        watchlistTmdbs.add(item.tmdbId);
        if (item.suggestedByUserId && item.suggestedByUserId !== userId) {
            ensureBuckets(item.suggestedByUserId).watchlist.add(item.tmdbId);
            if (!explicitWatchlistByTmdb.has(item.tmdbId)) {
                explicitWatchlistByTmdb.set(item.tmdbId, item.suggestedByUserId);
            }
        }
    }

    for (const s of receivedSuggestions) {
        if (!s.fromUserId || s.fromUserId === userId) continue;
        const buckets = ensureBuckets(s.fromUserId);
        buckets.suggestions.add(s.tmdbId);

        // Only attribute fallback suggestion onto watching/history/watchlist when
        // no explicit different suggestedByUserId is stored on that item.
        const explicitWatching = explicitWatchingByTmdb.get(s.tmdbId);
        if (watchingTmdbs.has(s.tmdbId) && (!explicitWatching || explicitWatching === s.fromUserId)) {
            buckets.watching.add(s.tmdbId);
        }
        const explicitHistory = explicitHistoryByTmdb.get(s.tmdbId);
        if (historyTmdbs.has(s.tmdbId) && (!explicitHistory || explicitHistory === s.fromUserId)) {
            buckets.history.add(s.tmdbId);
        }
        const explicitWatchlist = explicitWatchlistByTmdb.get(s.tmdbId);
        if (watchlistTmdbs.has(s.tmdbId) && (!explicitWatchlist || explicitWatchlist === s.fromUserId)) {
            buckets.watchlist.add(s.tmdbId);
        }
    }

    const followingIds = new Set<string>();
    const followerIds = new Set<string>();
    for (const rel of followRelations) {
        if (rel.followerId === userId && rel.followingId && rel.followingId !== userId) {
            followingIds.add(rel.followingId);
            ensureBuckets(rel.followingId);
        }
        if (rel.followingId === userId && rel.followerId && rel.followerId !== userId) {
            followerIds.add(rel.followerId);
            ensureBuckets(rel.followerId);
        }
    }

    return {
        candidateIds: Array.from(bySuggestor.keys()),
        bySuggestor,
        followingIds,
        followerIds,
    };
}

export function formatAndSortSuggestors(
    suggestorUsers: SuggestorUserRecord[],
    aggregate: ReturnType<typeof buildSuggestorsAggregate>,
    formatUser: (u: SuggestorUserRecord) => SuggestorUserRecord | null
): SuggestorOutputItem[] {
    return suggestorUsers
        .map((u) => {
            const formatted = formatUser(u);
            if (!formatted) return null;
            const buckets = aggregate.bySuggestor.get(u.id);
            const watching = buckets?.watching.size ?? 0;
            const history = buckets?.history.size ?? 0;
            const watchlist = buckets?.watchlist.size ?? 0;
            const suggestionsCount = buckets?.suggestions.size ?? 0;
            const unionTotal = buckets
                ? new Set<number>([
                    ...buckets.watching,
                    ...buckets.history,
                    ...buckets.watchlist,
                    ...buckets.suggestions,
                ]).size
                : 0;

            const isFollowing = aggregate.followingIds.has(u.id);
            const isFriend = isFollowing || aggregate.followerIds.has(u.id);

            return {
                user: formatted,
                isFollowing,
                isFriend,
                counts: {
                    watching,
                    history,
                    watchlist,
                    suggestions: suggestionsCount,
                    total: unionTotal,
                },
            };
        })
        .filter((item): item is SuggestorOutputItem => item !== null)
        .sort((a, b) => {
            if (b.counts.total !== a.counts.total) {
                return b.counts.total - a.counts.total;
            }
            if (a.isFollowing !== b.isFollowing) {
                return a.isFollowing ? -1 : 1;
            }
            const nameA = (a.user.displayName || a.user.username || '').toLowerCase();
            const nameB = (b.user.displayName || b.user.username || '').toLowerCase();
            return nameA.localeCompare(nameB);
        });
}
