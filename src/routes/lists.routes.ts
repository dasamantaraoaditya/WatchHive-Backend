import { Router, Request, Response } from 'express';
import { db } from '../db/index.js';
import { lists, listItems, entries, users, follows, suggestions } from '../db/schema.js';
import { eq, and, desc, asc, or, sql, inArray } from 'drizzle-orm';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.middleware.js';
import tmdbService from '../services/tmdb.service.js';
import { formatUserWithAvatar } from '../utils/avatar.util.js';

const router = Router();

/**
 * Deduplicate list items by tmdbId and enrich them with the owner's local entry
 * plus optional TMDB metadata (title, posterPath, backdropPath, releaseDate, voteAverage).
 */
async function buildEnrichedRankedItems(
    rawItems: Array<{
        id: string;
        listId: string;
        tmdbId: number;
        mediaType: string;
        orderIndex: number;
        addedAt: Date;
    }>,
    ownerUserId: string,
    includeTmdbDetails: boolean
) {
    const uniqueItemsMap = new Map<number, typeof rawItems[0]>();
    (rawItems || []).forEach(item => {
        if (!uniqueItemsMap.has(item.tmdbId)) {
            uniqueItemsMap.set(item.tmdbId, item);
        }
    });
    const uniqueItems = Array.from(uniqueItemsMap.values());

    return Promise.all(
        uniqueItems.map(async (item) => {
            const [localEntry] = await db.select({
                title: entries.title,
                rating: entries.rating,
                review: entries.review,
                tags: entries.tags,
                watchedAt: entries.watchedAt,
                posterPath: entries.posterPath,
                backdropPath: entries.backdropPath,
            }).from(entries).where(
                and(eq(entries.userId, ownerUserId), eq(entries.tmdbId, item.tmdbId))
            ).orderBy(desc(entries.watchedAt)).limit(1);

            let title = localEntry?.title || null;
            let posterPath: string | null = localEntry?.posterPath || null;
            let backdropPath: string | null = localEntry?.backdropPath || null;
            let releaseDate: string | null = null;
            let voteAverage: number | null = null;
            let genres: string[] = [];

            if (includeTmdbDetails) {
                try {
                    const details: any = item.mediaType === 'tv'
                        ? await tmdbService.getTVShowDetails(item.tmdbId)
                        : await tmdbService.getMovieDetails(item.tmdbId);
                    if (details) {
                        title = title || details.title || details.name || null;
                        posterPath = posterPath || details.poster_path || null;
                        backdropPath = backdropPath || details.backdrop_path || null;
                        releaseDate = details.release_date || details.first_air_date || null;
                        voteAverage = details.vote_average ?? null;
                        genres = Array.isArray(details.genres)
                            ? details.genres.slice(0, 2).map((g: any) => g.name).filter(Boolean)
                            : [];
                    }
                } catch (e) {
                    console.error(`Failed to fetch TMDB details for tmdbId ${item.tmdbId}:`, e);
                }
            }

            const localRating = localEntry?.rating != null ? Number(localEntry.rating) : null;
            return {
                ...item,
                title: title || (includeTmdbDetails ? `Media #${item.tmdbId}` : null),
                posterPath,
                backdropPath,
                releaseDate,
                genres,
                localRating,
                voteAverage: localRating ?? voteAverage,
                localReview: localEntry?.review || null,
                tags: localEntry?.tags || [],
                watchedAt: localEntry?.watchedAt || null,
            };
        })
    );
}

// Get (or create) the default "Watchlist"
/**
 * @openapi
 * tags:
 *   name: Lists
 *   description: Custom watchlists and media collections
 */

/**
 * @openapi
 * /api/v1/lists/watchlist:
 *   get:
 *     tags: [Lists]
 *     summary: Get or create default watchlist
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User's watchlist
 */
router.get('/watchlist', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;

        // Try to find a list named "Watchlist" for this user
        let watchlist = await db.query.lists.findFirst({
            where: and(eq(lists.userId, userId), eq(lists.name, 'Watchlist')),
            with: {
                items: {
                    orderBy: desc(listItems.addedAt),
                    with: {
                        suggestedByUser: {
                            columns: {
                                id: true,
                                username: true,
                                displayName: true,
                                profilePictureUrl: true,
                            }
                        }
                    }
                },
            },
        });

        // If not found, create it
        if (!watchlist) {
            const [newList] = await db
                .insert(lists)
                .values({
                    userId,
                    name: 'Watchlist',
                    description: 'Movies and shows I plan to watch',
                    isPublic: true,
                })
                .returning();

            // Return with empty items for consistency
            watchlist = { ...newList, items: [] } as any;
        }

        if (watchlist?.items) {
            const missingTmdbs = Array.from(new Set(
                watchlist.items
                    .filter((item: any) => !item.suggestedByUser && item.tmdbId)
                    .map((item: any) => Number(item.tmdbId))
            ));
            const fallbackMap = new Map<number, any>();
            if (missingTmdbs.length > 0) {
                const matchedSuggestions = await db
                    .select({
                        tmdbId: suggestions.tmdbId,
                        fromUser: {
                            id: users.id,
                            username: users.username,
                            displayName: users.displayName,
                            profilePictureUrl: users.profilePictureUrl,
                        }
                    })
                    .from(suggestions)
                    .innerJoin(users, eq(suggestions.fromUserId, users.id))
                    .where(and(eq(suggestions.toUserId, userId), inArray(suggestions.tmdbId, missingTmdbs)))
                    .orderBy(desc(suggestions.createdAt));

                for (const row of matchedSuggestions) {
                    if (!fallbackMap.has(row.tmdbId) && row.fromUser?.id) {
                        const formatted = formatUserWithAvatar(row.fromUser);
                        if (formatted) fallbackMap.set(row.tmdbId, formatted);
                    }
                }
            }

            watchlist.items = watchlist.items.map((item: any) => {
                const direct = item.suggestedByUser ? formatUserWithAvatar(item.suggestedByUser) : null;
                const resolved = direct || fallbackMap.get(Number(item.tmdbId)) || null;
                return {
                    ...item,
                    suggestedByUserId: item.suggestedByUserId || resolved?.id || null,
                    suggestedByUser: resolved,
                };
            });
        }

        res.json(watchlist);
    } catch (error) {
        console.error('Error fetching watchlist:', error);
        res.status(500).json({ error: 'Failed to fetch watchlist' });
    }
});

// Get public ranking stacks for a specific user (subject to profile privacy settings)
router.get('/user/:userId/rankings', optionalAuthMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { userId: targetIdentifier } = req.params;
        const currentUserId = req.user?.userId;

        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetIdentifier);

        const [targetUser] = await db.select({
            id: users.id,
            isPrivate: users.isPrivate,
            privacyLevel: users.privacyLevel,
            showRankings: users.showRankings,
        }).from(users).where(
            isUuid
                ? or(eq(users.id, targetIdentifier), sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`)
                : sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`
        ).limit(1);

        if (!targetUser) {
            res.status(404).json({ error: 'User not found' });
            return;
        }

        const targetId = targetUser.id;
        const isOwner = Boolean(currentUserId && currentUserId === targetId);

        if (!isOwner && targetUser.showRankings === false) {
            res.json([]);
            return;
        }

        if (!isOwner) {
            const privacyLevel = targetUser.privacyLevel || (targetUser.isPrivate ? 'FOLLOWERS_ONLY' : 'PUBLIC');

            if (privacyLevel === 'PRIVATE') {
                res.status(403).json({ error: 'Private profile' });
                return;
            }

            if (privacyLevel === 'FOLLOWERS_ONLY') {
                if (!currentUserId) {
                    res.status(403).json({ error: 'This profile is private. Please sign in to view rankings.' });
                    return;
                }
                const [follow] = await db.select().from(follows).where(
                    and(eq(follows.followerId, currentUserId), eq(follows.followingId, targetId))
                ).limit(1);

                if (!follow) {
                    res.status(403).json({ error: 'Followers only' });
                    return;
                }
            }
        }

        const rankingLists = await db.query.lists.findMany({
            where: and(
                eq(lists.userId, targetId),
                eq(lists.type, 'RANKING_STACK'),
                ...(isOwner ? [] : [eq(lists.isPublic, true)])
            ),
            with: {
                items: {
                    orderBy: asc(listItems.orderIndex),
                },
            },
            orderBy: desc(lists.updatedAt),
        });

        // Deduplicate & enrich items per list
        const enrichedLists = await Promise.all(
            rankingLists.map(async (list) => {
                const enrichedItems = await buildEnrichedRankedItems(list.items || [], targetId, true);

                return {
                    ...list,
                    items: enrichedItems,
                    itemCount: enrichedItems.length,
                };
            })
        );

        res.json(enrichedLists);
    } catch (error) {
        console.error('Error fetching user rankings:', error);
        res.status(500).json({ error: 'Failed to fetch user rankings' });
    }
});

// Get a single public/shared ranking stack with enriched items & owner profile
router.get('/:listId/public', optionalAuthMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { listId } = req.params;
        const currentUserId = req.user?.userId;

        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listId)) {
            res.status(400).json({ error: 'Invalid list ID' });
            return;
        }

        const list = await db.query.lists.findFirst({
            where: eq(lists.id, listId),
            with: {
                items: {
                    orderBy: asc(listItems.orderIndex),
                },
            },
        });

        if (!list) {
            res.status(404).json({ error: 'Ranking stack not found' });
            return;
        }

        const [owner] = await db.select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            profilePictureUrl: users.profilePictureUrl,
            isPrivate: users.isPrivate,
            privacyLevel: users.privacyLevel,
            showRankings: users.showRankings,
        }).from(users).where(eq(users.id, list.userId)).limit(1);

        if (!owner) {
            res.status(404).json({ error: 'Stack owner not found' });
            return;
        }

        const isOwner = Boolean(currentUserId && currentUserId === owner.id);
        if (!isOwner) {
            if (!list.isPublic || owner.showRankings === false) {
                res.status(403).json({ error: 'This ranking stack is private' });
                return;
            }
            const privacyLevel = owner.privacyLevel || (owner.isPrivate ? 'FOLLOWERS_ONLY' : 'PUBLIC');
            if (privacyLevel === 'PRIVATE') {
                res.status(403).json({ error: 'Private profile' });
                return;
            }
            if (privacyLevel === 'FOLLOWERS_ONLY') {
                if (!currentUserId) {
                    res.status(403).json({ error: 'Followers only. Please sign in to view this stack.' });
                    return;
                }
                const [follow] = await db.select().from(follows).where(
                    and(eq(follows.followerId, currentUserId), eq(follows.followingId, owner.id))
                ).limit(1);
                if (!follow) {
                    res.status(403).json({ error: 'Followers only' });
                    return;
                }
            }
        }

        const enrichedItems = await buildEnrichedRankedItems(list.items || [], owner.id, true);

        res.json({
            list: {
                ...list,
                items: enrichedItems,
                itemCount: enrichedItems.length,
            },
            items: enrichedItems,
            owner: formatUserWithAvatar(owner),
        });
    } catch (error) {
        console.error('Error fetching public ranking stack:', error);
        res.status(500).json({ error: 'Failed to fetch ranking stack' });
    }
});

// Get all lists for the user
router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;
        const userLists = await db.query.lists.findMany({
            where: eq(lists.userId, userId),
            with: {
                items: {
                    columns: {
                        id: true,
                        tmdbId: true,
                        orderIndex: true,
                        mediaType: true,
                        addedAt: true,
                    },
                    orderBy: asc(listItems.orderIndex),
                },
            },
            orderBy: desc(lists.updatedAt),
        });

        const enrichedLists = userLists.map((list) => {
            const seen = new Set<number>();
            const uniqueItems = (list.items || []).filter(item => {
                if (seen.has(item.tmdbId)) return false;
                seen.add(item.tmdbId);
                return true;
            });

            return {
                ...list,
                items: uniqueItems,
                itemCount: uniqueItems.length,
            };
        });

        res.json(enrichedLists);
    } catch (error) {
        console.error('Error fetching lists:', error);
        res.status(500).json({ error: 'Failed to fetch lists' });
    }
});

// Create a new list
router.post('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;
        const { name, description, type, isPublic } = req.body;

        if (!name || typeof name !== 'string' || name.trim().length === 0) {
            res.status(400).json({ error: 'Name is required' });
            return;
        }

        if (name.trim().length > 100) {
            res.status(400).json({ error: 'List name cannot exceed 100 characters' });
            return;
        }

        if (description && typeof description === 'string' && description.length > 1000) {
            res.status(400).json({ error: 'Description cannot exceed 1000 characters' });
            return;
        }

        const [newList] = await db
            .insert(lists)
            .values({
                userId,
                name: name.trim(),
                description: description ? String(description).trim() : null,
                type: type || 'WATCHLIST',
                isPublic: isPublic !== undefined ? isPublic : true,
            })
            .returning();

        res.status(201).json({ ...newList, items: [], itemCount: 0 });
    } catch (error) {
        console.error('Error creating list:', error);
        res.status(500).json({ error: 'Failed to create list' });
    }
});

/**
 * @openapi
 * /api/v1/lists/{listId}/items:
 *   post:
 *     tags: [Lists]
 *     summary: Add item to a list
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: listId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - tmdbId
 *             properties:
 *               tmdbId:
 *                 type: integer
 *               mediaType:
 *                 type: string
 *                 default: movie
 *     responses:
 *       200:
 *         description: Item added
 *       404:
 *         description: List not found
 */
router.post('/:listId/items', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { listId } = req.params;
        const { tmdbId, mediaType } = req.body;
        const userId = req.user!.userId;

        // Verify list ownership
        const [list] = await db
            .select()
            .from(lists)
            .where(eq(lists.id, listId))
            .limit(1);

        if (!list) {
            res.status(404).json({ error: 'List not found' });
            return;
        }

        if (list.userId !== userId) {
            res.status(403).json({ error: 'Unauthorized' });
            return;
        }

        // Check if item already exists in this list
        const [existing] = await db
            .select()
            .from(listItems)
            .where(
                and(
                    eq(listItems.listId, listId),
                    eq(listItems.tmdbId, Number(tmdbId))
                )
            )
            .limit(1);

        if (existing) {
            res.status(400).json({ error: 'Item is already in this stack' });
            return;
        }

        // Get max order index
        const [lastItem] = await db
            .select({ orderIndex: listItems.orderIndex })
            .from(listItems)
            .where(eq(listItems.listId, listId))
            .orderBy(desc(listItems.orderIndex))
            .limit(1);

        let finalSuggestedByUserId = req.body.suggestedByUserId || null;
        if (!finalSuggestedByUserId) {
            const [matchingSuggestion] = await db
                .select({ fromUserId: suggestions.fromUserId })
                .from(suggestions)
                .where(and(eq(suggestions.toUserId, userId), eq(suggestions.tmdbId, Number(tmdbId))))
                .orderBy(desc(suggestions.createdAt))
                .limit(1);
            if (matchingSuggestion) {
                finalSuggestedByUserId = matchingSuggestion.fromUserId;
            }
        }

        const [newItem] = await db
            .insert(listItems)
            .values({
                listId,
                tmdbId: Number(tmdbId),
                mediaType: mediaType || 'movie',
                orderIndex: lastItem ? lastItem.orderIndex + 1 : 0,
                suggestedByUserId: finalSuggestedByUserId,
            })
            .returning();

        const itemWithSuggestor = await db.query.listItems.findFirst({
            where: eq(listItems.id, newItem.id),
            with: {
                suggestedByUser: {
                    columns: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                    }
                }
            }
        });

        const resultItem = (itemWithSuggestor || newItem) as any;
        if (resultItem?.suggestedByUser) {
            resultItem.suggestedByUser = formatUserWithAvatar(resultItem.suggestedByUser);
        }

        res.json(resultItem);
    } catch (error) {
        console.error('Error adding to list:', error);
        res.status(500).json({ error: 'Failed to add item to list' });
    }
});

/**
 * @openapi
 * /api/v1/lists/{listId}/items/{tmdbId}:
 *   delete:
 *     tags: [Lists]
 *     summary: Remove item from a list
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: listId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: tmdbId
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Removed
 */
router.delete('/:listId/items/:tmdbId', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { listId, tmdbId } = req.params;
        const userId = req.user!.userId;

        const [list] = await db
            .select()
            .from(lists)
            .where(eq(lists.id, listId))
            .limit(1);

        if (!list || list.userId !== userId) {
            res.status(403).json({ error: 'Unauthorized' });
            return;
        }

        // Find and delete the item by tmdbId
        const result = await db
            .delete(listItems)
            .where(
                and(
                    eq(listItems.listId, listId),
                    eq(listItems.tmdbId, Number(tmdbId))
                )
            )
            .returning();

        if (result.length === 0) {
            // Idempotent DELETE: item is already not in the list
            res.json({ message: 'Removed' });
            return;
        }

        res.json({ message: 'Removed' });
    } catch (error) {
        console.error('Error removing from list:', error);
        res.status(500).json({ error: 'Failed to remove' });
    }
});

// Reorder items in a list
router.patch('/:listId/reorder', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { listId } = req.params;
        const { items } = req.body; // Array of { tmdbId: number, orderIndex: number }
        const userId = req.user!.userId;

        // Verify ownership
        const [list] = await db.select().from(lists).where(eq(lists.id, listId)).limit(1);
        if (!list || list.userId !== userId) {
            res.status(403).json({ error: 'Unauthorized' });
            return;
        }

        // Update each item's orderIndex
        await db.transaction(async (tx) => {
            for (const item of items) {
                await tx
                    .update(listItems)
                    .set({ orderIndex: item.orderIndex })
                    .where(
                        and(
                            eq(listItems.listId, listId),
                            eq(listItems.tmdbId, item.tmdbId)
                        )
                    );
            }
        });

        res.json({ message: 'Reordered successfully' });
    } catch (error) {
        console.error('Error reordering list:', error);
        res.status(500).json({ error: 'Failed to reorder list' });
    }
});

// Get ranked items with metadata and filters
router.get('/:listId/ranked', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { listId } = req.params;
        const { genre } = req.query;
        const userId = req.user!.userId;

        // Verify ownership (or publicity)
        const [list] = await db.select().from(lists).where(eq(lists.id, listId)).limit(1);
        if (!list) {
            res.status(404).json({ error: 'List not found' });
            return;
        }

        // Support public lists for other users
        if (!list.isPublic && list.userId !== userId) {
            res.status(403).json({ error: 'Unauthorized' });
            return;
        }

        // Fetch list items without raw SQL join duplication
        const rawItems = await db
            .select({
                id: listItems.id,
                listId: listItems.listId,
                tmdbId: listItems.tmdbId,
                mediaType: listItems.mediaType,
                orderIndex: listItems.orderIndex,
                addedAt: listItems.addedAt,
            })
            .from(listItems)
            .where(eq(listItems.listId, listId))
            .orderBy(asc(listItems.orderIndex));

        // Deduplicate listItems by tmdbId and enrich with local entry metadata
        const rankedItems = await buildEnrichedRankedItems(rawItems, list.userId, false);

        // Note: For movies without local entries, frontend will fetch metadata from TMDB.
        // For filtering, if we only have local metadata, we filter here.
        let filteredItems = rankedItems;

        if (genre) {
            filteredItems = filteredItems.filter(item => 
                item.tags?.some(tag => tag.toLowerCase().includes((genre as string).toLowerCase()))
            );
        }

        // If year or language filters are provided, they usually require TMDB data for un-logged movies.
        // For now, we'll return all and let frontend handle secondary filtering OR we could
        // fetch TMDB details for all items here (but that's slow without a cache).
        
        // We'll return the items and the frontend will supplement with TMDB data.
        res.json({
            list,
            items: filteredItems
        });
    } catch (error) {
        console.error('Error fetching ranked list:', error);
        res.status(500).json({ error: 'Failed to fetch ranked list' });
    }
});

// Update list name/details
router.patch('/:listId', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;
        const { listId } = req.params;
        const { name, description, isPublic } = req.body;

        if (name !== undefined) {
            if (typeof name !== 'string' || name.trim().length === 0) {
                res.status(400).json({ error: 'Name cannot be empty' });
                return;
            }
            if (name.trim().length > 100) {
                res.status(400).json({ error: 'List name cannot exceed 100 characters' });
                return;
            }
        }

        if (description !== undefined && description !== null && String(description).length > 1000) {
            res.status(400).json({ error: 'Description cannot exceed 1000 characters' });
            return;
        }

        const list = await db.query.lists.findFirst({
            where: and(eq(lists.id, listId), eq(lists.userId, userId))
        });

        if (!list) {
            res.status(404).json({ error: 'List not found or unauthorized' });
            return;
        }

        const [updatedList] = await db
            .update(lists)
            .set({
                name: name !== undefined ? String(name).trim() : list.name,
                description: description !== undefined ? (description ? String(description).trim() : null) : list.description,
                isPublic: isPublic !== undefined ? isPublic : list.isPublic,
                updatedAt: new Date()
            })
            .where(eq(lists.id, listId))
            .returning();

        res.json(updatedList);
    } catch (error) {
        console.error('Error updating list:', error);
        res.status(500).json({ error: 'Failed to update list' });
    }
});

// Delete a list
router.delete('/:listId', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;
        const { listId } = req.params;

        const list = await db.query.lists.findFirst({
            where: and(eq(lists.id, listId), eq(lists.userId, userId))
        });

        if (!list) {
            res.status(404).json({ error: 'List not found or unauthorized' });
            return;
        }

        if (list.type === 'WATCHLIST' && list.name === 'Watchlist') {
            res.status(400).json({ error: 'Default watchlist cannot be deleted' });
            return;
        }

        await db
            .delete(lists)
            .where(eq(lists.id, listId));

        res.json({ message: 'List deleted successfully' });
    } catch (error) {
        console.error('Error deleting list:', error);
        res.status(500).json({ error: 'Failed to delete list' });
    }
});

export default router;
