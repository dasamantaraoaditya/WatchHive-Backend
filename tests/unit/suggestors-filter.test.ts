import { describe, it, expect } from '@jest/globals';
import {
    buildSuggestorsAggregate,
    formatAndSortSuggestors,
} from '../../src/utils/suggestors.util.js';

describe('Suggestors Filter Aggregation (Friends + Past/Unfriended Suggestors)', () => {
    const me = '00000000-0000-4000-8000-000000000001';
    const currentFriend = '00000000-0000-4000-8000-000000000002';
    const friendNoSuggestions = '00000000-0000-4000-8000-000000000003';
    const unfriendedSuggestor = '00000000-0000-4000-8000-000000000004';
    const explicitOther = '00000000-0000-4000-8000-000000000005';

    it('includes current friends/following, preserves unfriended historical suggestors, and avoids misattributing explicit suggestedByUserId', () => {
        const agg = buildSuggestorsAggregate({
            userId: me,
            userEntries: [
                // Entry 101 explicitly attributed to explicitOther even if someone else also suggested 101
                { tmdbId: 101, isWatching: false, suggestedByUserId: explicitOther },
                // Entry 102 logged by unfriendedSuggestor
                { tmdbId: 102, isWatching: true, suggestedByUserId: unfriendedSuggestor },
            ],
            userWatchlistItems: [
                { tmdbId: 201, suggestedByUserId: currentFriend },
            ],
            receivedSuggestions: [
                { fromUserId: unfriendedSuggestor, tmdbId: 101 },
                { fromUserId: currentFriend, tmdbId: 301 },
            ],
            followRelations: [
                { followerId: me, followingId: currentFriend },
                { followerId: friendNoSuggestions, followingId: me },
            ],
        });

        expect(agg.candidateIds).toEqual(
            expect.arrayContaining([
                currentFriend,
                friendNoSuggestions,
                unfriendedSuggestor,
                explicitOther,
            ])
        );

        const formatted = formatAndSortSuggestors(
            [
                { id: currentFriend, username: 'alice', displayName: 'Alice', profilePictureUrl: null },
                { id: friendNoSuggestions, username: 'bob', displayName: 'Bob', profilePictureUrl: null },
                { id: unfriendedSuggestor, username: 'ex_friend', displayName: 'Ex Friend', profilePictureUrl: null },
                { id: explicitOther, username: 'carol', displayName: 'Carol', profilePictureUrl: null },
            ],
            agg,
            (u) => u
        );

        const byId = Object.fromEntries(formatted.map((s) => [s.user.id, s]));

        // Unfriended historical suggestor stays filterable with accurate counts and isFriend: false
        expect(byId[unfriendedSuggestor].isFriend).toBe(false);
        expect(byId[unfriendedSuggestor].counts.watching).toBe(1);
        expect(byId[unfriendedSuggestor].counts.suggestions).toBe(1);
        // Entry 101 had explicit suggestedByUserId = explicitOther, so unfriendedSuggestor must NOT get history credit for 101
        expect(byId[unfriendedSuggestor].counts.history).toBe(0);

        // Explicit suggestor gets history credit for 101
        expect(byId[explicitOther].counts.history).toBe(1);

        // Current friends with 0 suggestions still appear in the filter list
        expect(byId[friendNoSuggestions].isFriend).toBe(true);
        expect(byId[friendNoSuggestions].counts.total).toBe(0);
        // Sorted after users with total > 0
        expect(formatted[formatted.length - 1].user.id).toBe(friendNoSuggestions);
    });
});
